import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { ClientRequest } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { parseServerConnections } from "./server-connections.js";

const domain = "model.example.test";
const pin = "8.8.8.8";
const schema = { type: "string", minBytes: 1, maxBytes: 128 };
const get = { method: "GET", response: schema };
const post = { method: "POST", request: { type: "boolean" }, response: schema };
const config = { catalogId: "model", protocolVersion: 2, url: `https://${domain}/state`, addresses: [pin],
  secretRef: "model.key", methods: [get, post], maxBytes: 128, timeoutMs: 2000 };

test("server catalog binds exact endpoint, pins, limits, methods and schemas to approval", () => {
  const parse = (change = {}) => parseServerConnections(JSON.stringify([{ ...config, ...change }]));
  for (const change of [{ catalogId: "https:x" }, { url: "http://model.example.test/" }, { url: `${config.url}?x` },
    { secretRef: "../other" }, { secret: "inline" }, { protocolVersion: 0 }, { methods: [] }, { methods: [get, get] },
    { methods: [{ ...get, method: "DELETE" }] }, { methods: [{ ...post, request: {} }] }, { methods: [{ ...get, headers: {} }] },
    { maxBytes: 0 }, { maxBytes: 1e9 }, { timeoutMs: 2 ** 31 }, { timeoutMs: 0 }, { addresses: [] },
    ...["localhost", "127.0.0.1", "10.1.1.1", "169.254.169.254", "::ffff:127.0.0.1", "fc00::1", "2002::1",
      "2001:db8::1", "64:ff9b::1", "200::1", "0200::1"].map(ip => ({ addresses: [pin, ip] }))]) {
    assert.throws(() => parse(change), /^Error: Invalid ROOM_PLUGIN_SERVER_CONNECTIONS$/);
  }
  assert.throws(() => parseServerConnections(JSON.stringify([config, config])));
  const fingerprint = (change = {}) => parse(change).targets[0].targetFingerprint;
  for (const change of [{ url: `${config.url}/new` }, { secretRef: "other" }, { addresses: ["2606:4700:4700::1111"] },
    { methods: [get] }, { methods: [{ ...get, response: { type: "boolean" } }, post] }, { maxBytes: 100 }, { timeoutMs: 100 }]) {
    assert.notEqual(fingerprint(change), fingerprint());
  }
});

test("server HTTPS verifies DNS, peer and certificate before sending; rotates secrets and bounds JSON and time", async t => {
  const dir = await mkdtemp(join(tmpdir(), "plugin-https-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = (name: string) => join(dir, name);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", `/CN=${domain}`, "-addext", `subjectAltName=DNS:${domain}`, "-keyout", "tls.key", "-out", "cert.pem"],
  { cwd: dir, stdio: "ignore" });
  const cert = await readFile(file("cert.pem"));
  let token = randomBytes(24).toString("hex");
  let mode = "ok";
  const calls: boolean[] = [];
  const server = createServer({ cert, key: await readFile(file("tls.key")) }, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push(req.headers.authorization === `Bearer ${token}` && req.url === "/state"
      && req.headers.host === `${domain}:${port}` && (req.method === "GET" ? !body : req.method === "POST" && body === "true"));
    res.setHeader("Content-Type", "application/json");
    if (mode === "redirect") res.writeHead(307, { Location: `https://${domain}:${port}/other` });
    if (mode === "hang") return;
    if (mode === "oversized") res.write(" ".repeat(config.maxBytes));
    res.end(mode === "invalid" ? "true" : JSON.stringify(mode === "echo" ? token : "ok"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const catalog = (change = {}) => parseServerConnections(JSON.stringify([{ ...config,
    url: `https://${domain}:${port}/state`, ...change }]), dir);
  const target = catalog();
  const ref = { ...target.targets[0], logicalName: "state", kind: "external-api", access: "write" } as const;
  const path = file(config.secretRef);
  await assert.rejects(target.checkSecrets(), /Invalid ROOM_PLUGIN_SERVER_CONNECTIONS secret/);
  await symlink(file("cert.pem"), path);
  await assert.rejects(target.checkSecrets());
  await rm(path);
  await writeFile(path, "invalid\nheader");
  await assert.rejects(target.checkSecrets());
  await writeFile(path, token + "\n");
  await target.checkSecrets();

  // Only the test socket goes to loopback. Keep the actual handshake, SNI, hostname and CA checks.
  let answers = [pin], peer = pin, trusted = true;
  const lookups = t.mock.method(dns, "lookup", async () => answers.map(address => ({ address, family: 4 })));
  const connect = tls.connect;
  let onTlsError: (() => void) | undefined;
  const sockets = t.mock.method(tls, "connect", (options: tls.ConnectionOptions) => {
    if (options.host !== pin || options.port !== port || !options.rejectUnauthorized) throw Error();
    const socket = connect({ ...options, host: "127.0.0.1", ca: trusted ? cert : [] });
    if (onTlsError) socket.once("error", onTlsError);
    Object.defineProperty(socket, "remoteAddress", { get: () => peer });
    return socket;
  });
  const logs = ["error", "warn", "log", "info", "debug"].map(name =>
    t.mock.method(console, name as "log", () => {}));
  for (const change of [{ catalogId: "unknown" }, { protocolVersion: 1 }, { kind: "public-data" as const },
    { targetFingerprint: "0".repeat(64) }]) {
    await assert.rejects(target.call({ ...ref, ...change }, "GET"), /plugin_connection_denied/);
  }
  await assert.rejects(target.call({ ...ref, access: "read" }, "POST", true), /plugin_connection_denied/);
  await assert.rejects(target.call(ref, "POST", "true"), /plugin_connection_failed/);
  await assert.rejects(target.call(ref, "GET", {}), /plugin_connection_failed/);
  assert.equal(lookups.mock.callCount(), 0);
  for (answers of [[], [pin, "127.0.0.1"], ["1.1.1.1"]]) {
    await assert.rejects(target.call(ref, "GET"), /plugin_connection_failed/);
  }
  assert.equal(sockets.mock.callCount(), 0);
  answers = [pin];
  peer = "1.1.1.1";
  await assert.rejects(target.call(ref, "GET"), /plugin_connection_failed/);
  peer = pin;
  trusted = false;
  await assert.rejects(target.call(ref, "GET"), /plugin_connection_failed/);
  // Reach the deadline before the timer callback, on DNS completion, TLS error or socket assignment.
  let now = 0;
  const time = t.mock.method(performance, "now", () => now);
  const beforeDns = sockets.mock.callCount();
  for (const fail of [false, true]) {
    now = 0;
    lookups.mock.mockImplementationOnce(async () => {
      now = config.timeoutMs;
      if (fail) throw Error();
      return [{ address: pin, family: 4 }];
    });
    await assert.rejects(target.call(ref, "GET"), /plugin_connection_timeout/);
    assert.equal(sockets.mock.callCount(), beforeDns);
  }
  now = 0;
  onTlsError = () => { now = config.timeoutMs; };
  await assert.rejects(target.call(ref, "GET"), /plugin_connection_timeout/);
  onTlsError = undefined;
  trusted = true;
  now = 0;
  const onSocket = ClientRequest.prototype.onSocket;
  const assignment = t.mock.method(ClientRequest.prototype, "onSocket", function (this: ClientRequest, socket: tls.TLSSocket) {
    this.once("socket", () => { now = config.timeoutMs; });
    onSocket.call(this, socket);
  });
  await assert.rejects(target.call(ref, "POST", true), /plugin_connection_timeout/);
  assignment.mock.restore();
  time.mock.restore();
  assert.equal(now, config.timeoutMs);
  assert.equal(calls.length, 0);
  const wrong = catalog({ url: `https://other.example.test:${port}/state` });
  await assert.rejects(wrong.call({ ...ref, ...wrong.targets[0] }, "GET"), /plugin_connection_failed/);
  assert.equal(calls.length, 0);
  assert.equal(await target.call(ref, "GET"), "ok");
  token = randomBytes(24).toString("hex");
  await writeFile(file("next"), token);
  await rename(file("next"), path);
  assert.equal(await target.call(ref, "POST", true), "ok");
  for (mode of ["redirect", "invalid", "oversized", "echo"]) {
    await assert.rejects(target.call(ref, "GET"), /^Error: plugin_connection_failed$/);
  }
  assert.deepEqual(calls, Array(6).fill(true));
  mode = "hang";
  const short = catalog({ timeoutMs: 150 });
  await assert.rejects(short.call({ ...ref, ...short.targets[0] }, "GET"), /plugin_connection_timeout/);
  assert.equal(calls.length, 7);
  assert.ok(logs.every(log => !log.mock.callCount()));
});

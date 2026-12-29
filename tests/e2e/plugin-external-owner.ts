import { execFileSync, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { motionReader, ownerConnection } from "../../apps/api/src/plugins/external-catalog.test-helper";

type Counts = { reads: number; posts: number; actions: number; recovered: number };
type Read = { generation: number; seq: number; referenceTimeMs: number; receivedAt: number };

export async function startExternalOwner(bytes: Buffer, rules: Buffer, cleanup: Array<() => Promise<unknown>>) {
  const home = await mkdtemp(join(tmpdir(), "plugin-owner-"));
  cleanup.unshift(() => rm(home, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=model.example.test", "-addext", "subjectAltName=DNS:model.example.test", "-keyout", "tls.key", "-out", "cert.pem"],
  { cwd: home, stdio: "ignore" });
  await writeFile(join(home, "model.key"), randomBytes(24).toString("hex"), { mode: 0o600 });
  const model = join(home, "model.mjs");
  await writeFile(model, rules);
  const child = fork(resolve("apps/api/dist/plugins/external-owner.test-helper.js"),
    [pathToFileURL(model).href], { cwd: home, env: {}, execArgv: [] });
  cleanup.unshift(async () => {
    if (child.exitCode !== null || child.signalCode) return;
    const closed = once(child, "exit");
    child.kill();
    await closed;
  });
  const [{ port }] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
  const reads: Read[] = [];
  child.on("message", ({ scope, seq, referenceTimeMs }) => {
    if (scope) reads.push({ generation: scope.generation, seq, referenceTimeMs, receivedAt: performance.now() });
  });
  async function send(input: string | object): Promise<Counts> {
    // A read notification and the reply can arrive in the same IPC batch.
    const messages = on(child, "message", { signal: AbortSignal.timeout(5000), close: ["exit"] });
    child.send(input);
    for await (const [result] of messages) {
      if (!result.scope) return result;
    }
    throw new Error("External owner exited before replying");
  }
  const { manifest } = JSON.parse(bytes.toString());
  const [channel] = manifest.channels;
  await send({ sdkApiVersion: manifest.sdkApiVersion, kind: "snapshot", direction: "host->client", channel: channel.name,
    schemaVersion: channel.publicSnapshot.schemaVersion, epoch: 1, revision: 0,
    protocolVersion: channel.protocolVersion, stateVersion: channel.stateVersion });
  const { entry, properties } = ownerConnection("8.8.8.8", port, {
    snapshot: channel.publicSnapshot.schema, command: channel.commands[0].payloadSchema
  });
  entry.maxBytes = 16384;
  if (manifest.capabilities.some((req: { capability: string }) => req.capability === "motion.stream.read")) {
    const { response, motion } = motionReader(properties, Number.MAX_SAFE_INTEGER);
    Object.assign(entry.methods[0], { response, motion: { ...motion, upAxis: "Y", metresPerUnit: 1 } });
  }
  return {
    reads, inspect: () => send("inspect"), loseReply: () => send("after"),
    api: {
      ROOM_PLUGIN_SERVER_CONNECTIONS: JSON.stringify([entry]), TEST_OWNER_DIRECTORY: home,
      NODE_EXTRA_CA_CERTS: join(home, "cert.pem"),
      NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/e2e/plugin-owner-network.mjs")).href}`
    }
  };
}

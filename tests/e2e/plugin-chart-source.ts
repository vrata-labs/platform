import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { connect } from "node:tls";
import { once } from "node:events";

const host = "prices.example.test";
const other = "other.example.test";
type Mode = "ok" | "redirect" | "cors" | "invalid" | "pending";
type Prices = { gold: number[]; silver: number[] };
type RequestRecord = { mode: Mode; at: number; exact: boolean; browser: boolean; privateHeaders: boolean; closedAt?: number; aborted?: boolean };

const defaultPrices: Prices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };

export async function chartSource(home: string, options?: { periodMs?: number }) {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: home, stdio: "ignore" });
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Chart test CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${host}`, "-keyout", "server.key", "-out", "server.csr");
  await writeFile(join(home, "extensions"), `subjectAltName=DNS:${host},DNS:${other}\nextendedKeyUsage=serverAuth\n`);
  openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "1", "-extfile", "extensions", "-out", "server.pem");
  const db = join(home, ".pki/nssdb");
  await mkdir(db, { recursive: true });
  const nss = (...args: string[]) => execFileSync("certutil", ["-d", `sql:${db}`, ...args], { cwd: home, stdio: "ignore" });
  nss("-N", "--empty-password");
  nss("-A", "-n", "Chart test CA", "-t", "C,,", "-i", "ca.pem");

  let mode: Mode = "ok", origin = "";
  let prices: Prices | (() => Prices | Promise<Prices>) = defaultPrices;
  const requests: RequestRecord[] = [];
  const ca = await readFile(join(home, "ca.pem"));
  const server = createServer({ key: await readFile(join(home, "server.key")), cert: Buffer.concat([await readFile(join(home, "server.pem")), ca]) },
    async (req, res) => {
      const h = req.headers;
      const record: RequestRecord = { mode, at: performance.now(), exact: req.method === "GET" && req.url === "/prices" && h.host === `${host}:${port}`,
        browser: !!origin && h.origin === origin && h["sec-fetch-mode"] === "cors" && h["sec-fetch-site"] === "cross-site",
        privateHeaders: ["authorization", "cookie", "referer", "proxy-authorization", "content-length", "transfer-encoding"].some(k => k in h) };
      requests.push(record);
      res.once("close", () => { record.closedAt = performance.now(); record.aborted = !res.writableEnded; });
      if (mode === "pending") return;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json");
      if (mode !== "cors") res.setHeader("Access-Control-Allow-Origin", "*");
      if (mode === "redirect" && req.url === "/prices") res.writeHead(302, { Location: "/redirected" });
      const body = mode === "invalid" ? { gold: [7, 12, 8, 11], silver: [2, 6, 3, "bad"] }
        : typeof prices === "function" ? await prices() : prices;
      res.end(JSON.stringify(body));
    });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const close = () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  };
  try {
    for (const servername of [host, other]) {
      const socket = connect({ host: "127.0.0.1", port, servername, ca, rejectUnauthorized: true });
      try { await once(socket, "secureConnect"); }
      finally { socket.destroy(); }
    }
  } catch (error) { await close(); throw error; }
  const series = { type: "array", minItems: 2, maxItems: 16, items: { type: "number", minimum: 0, maximum: 1000 } };
  const input = {
    catalogId: "metals", url: `https://${host}:${port}/prices`, protocolVersion: 1, maxBytes: 512, periodMs: options?.periodMs ?? 1500,
    schema: { type: "object", properties: { gold: series, silver: series }, required: ["gold", "silver"] }
  };
  return {
    input, requests, close, otherUrl: `https://${other}:${port}/prices`,
    resolver: `--host-resolver-rules=MAP ${host} 127.0.0.1, MAP ${other} 127.0.0.1`,
    setOrigin(value: string) { origin = value; },
    respond(value: Mode) { mode = value; },
    setPrices(value: typeof prices) { prices = value; }
  };
}

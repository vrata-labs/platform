import dns from "node:dns/promises";
import { once } from "node:events";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import tls from "node:tls";
import { parseRoomPluginDataValue, ROOM_PLUGIN_LIMITS, validateRoomPluginDataValue } from "@vrata/room-plugin-sdk";
import type { ServerConnection } from "./server-connections.js";

async function readKey(directory: string, name: string) {
  const file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > ROOM_PLUGIN_LIMITS.configStringBytes) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes);
    const value = bytes.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
    if (bytesRead !== stat.size || !/^[A-Za-z0-9._~+/-]+=*$/.test(value)) throw Error();
    return value;
  } finally { await file.close(); }
}

export async function checkConnectionKey(directory: string, name: string) {
  await readKey(directory, name);
}

async function responseBytes(response: IncomingMessage, maxBytes: number) {
  if (response.statusCode !== 200 || response.headers["content-encoding"]
    || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers["content-type"] ?? "")
    || Number(response.headers["content-length"]) > maxBytes) throw Error();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxBytes) throw Error();
    chunks.push(chunk);
  }
  if (!response.complete) throw Error();
  return Buffer.concat(chunks, size);
}

export interface ConnectionContext {
  signal: AbortSignal;
  scope: import("./external-reader.js").ExternalRead["scope"];
  beforeSend?: () => Promise<() => void>;
}

export async function exchange(entry: ServerConnection, directory: string, policy: ServerConnection["methods"][number],
  payload: unknown, signal: AbortSignal, checkDeadline: () => void, context?: ConnectionContext) {
  const scope = context?.scope;
  const { maxBytes } = entry;
  if (policy.method === "GET" && payload !== undefined) throw Error();
  const body = policy.method === "POST"
    ? Buffer.from(JSON.stringify(validateRoomPluginDataValue(policy.request, payload, { maxBytes }))) : undefined;
  if (body && body.length > maxBytes) throw Error();
  const url = new URL(entry.url);
  const answers = await dns.lookup(url.hostname, { all: true });
  checkDeadline();
  if (!answers.length || answers.some(answer => !entry.addresses.includes(answer.address))) throw Error();
  const port = Number(url.port || 443);
  const host = answers[0].address;
  // Connect once by numeric address. SNI and certificate verification use the approved DNS name.
  const socket = tls.connect({ host, port, servername: url.hostname, rejectUnauthorized: true });
  signal.addEventListener("abort", () => socket.destroy(), { once: true });
  socket.on("error", () => {}); // Also cover disconnects while the key file is being read.
  try {
    await once(socket, "secureConnect", { signal });
    checkDeadline();
    if (!socket.authorized || socket.remoteAddress !== host || socket.remotePort !== port) throw Error();
    const key = await readKey(directory, entry.secretRef);
    checkDeadline();
    if (socket.destroyed) throw Error();
    // HTTP framing on the verified TLS socket only. No pool, proxy, redirects or retries.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ createConnection: () => socket, method: policy.method, path: url.pathname, signal,
        headers: { Host: url.host, Accept: "application/json", Connection: "close",
          ...(scope ? { "X-Vrata-Scope": Buffer.from(JSON.stringify(scope)).toString("base64url") } : {}),
          ...(body ? { "Content-Type": "application/json", "Content-Length": body.length } : {}) } }, resolve);
      req.on("error", reject);
      req.on("upgrade", () => reject(Error()));
      // Node assigns the socket on the next tick. Do not queue bytes before that point.
      req.once("socket", async assigned => {
        try {
          if (assigned !== socket || socket.destroyed) throw Error();
          checkDeadline();
          const commitSend = context?.beforeSend && await context.beforeSend();
          if (socket.destroyed || req.destroyed) throw Error();
          req.setHeader("Authorization", `Bearer ${key}`);
          checkDeadline();
          commitSend?.();
          req.end(body);
        } catch (error) {
          req.destroy();
          reject(error);
        }
      });
    });
    const result = parseRoomPluginDataValue(policy.response, await responseBytes(response, maxBytes), { maxBytes });
    if (JSON.stringify(result).includes(key)) throw Error();
    checkDeadline();
    return result;
  } finally { socket.destroy(); }
}

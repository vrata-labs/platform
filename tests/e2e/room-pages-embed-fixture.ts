import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";

type Account = { subject: string };
type CabinetSession = { id: string; account: string };
type PageSession = { token: string; expiresAt: string };

const cabinetScriptPath = resolve("tests/e2e/room-pages-embed-cabinet.js");

const allowedRoutes: Array<[string, RegExp]> = [
  ["GET", /^\/admin$/], ["PATCH", /^\/admin\/page$/], ["POST", /^\/admin\/page\/images$/],
  ["GET", /^\/page\/images\/[A-Za-z0-9_-]+$/],
  ["GET", /^\/admin\/scene-versions$/], ["POST", /^\/admin\/scene-versions$/], ["PATCH", /^\/admin\/scene-binding$/],
  ["POST", /^\/admin\/controls$/], ["GET", /^\/monitor$/],
  ["GET", /^\/admin\/read-keys$/], ["POST", /^\/admin\/read-keys$/], ["DELETE", /^\/admin\/read-keys\/[A-Za-z0-9_-]+$/],
  ["GET", /^\/admin\/plugins\/packages$/], ["POST", /^\/admin\/plugins\/packages$/],
  ["DELETE", /^\/admin\/plugins\/packages\/[A-Za-z0-9-]+$/],
  ["PUT", /^\/admin\/plugins\/bindings\/[a-z0-9.-]+$/], ["DELETE", /^\/admin\/plugins\/bindings\/[a-z0-9.-]+$/]
];

async function bodyBytes(request: IncomingMessage): Promise<Buffer | undefined> {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 55 * 1024 * 1024) throw Object.assign(new Error("cabinet_body_too_large"), { status: 413 });
    chunks.push(bytes);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export async function startRoomPagesEmbedHost(options: {
  platformOrigin: string;
  tenantId: string;
  accounts: Record<string, Account>;
  sign(claims: Record<string, unknown>): string;
  assetRoot?: string;
}) {
  const assetRoot = options.assetRoot ?? resolve("apps/runtime-web/dist");
  const sessions = new Map<string, CabinetSession>();
  const pageSessions = new Map<string, PageSession>();
  let pageCodeCalls = 0;
  const forbiddenPaths: string[] = [];
  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      const status = typeof error?.status === "number" ? error.status : 500;
      if (!response.headersSent) response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      if (!response.writableEnded) response.end(JSON.stringify({ error: status === 500 ? "cabinet_unavailable" : error.message }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  function send(response: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string> = {}) {
    response.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers });
    response.end(body);
  }
  function session(request: IncomingMessage): CabinetSession | null {
    const cookies = Object.fromEntries((request.headers.cookie ?? "").split(/;\s*/).filter(Boolean).map(item => {
      const index = item.indexOf("="); return [item.slice(0, index), item.slice(index + 1)];
    }));
    const id = cookies.cabinet_session;
    return id ? sessions.get(id) ?? null : null;
  }
  function requireSession(request: IncomingMessage): CabinetSession {
    const current = session(request);
    if (!current) throw Object.assign(new Error("cabinet_authentication_required"), { status: 401 });
    return current;
  }
  async function pageSession(current: CabinetSession, roomId: string): Promise<string> {
    const key = `${current.id}:${roomId}`;
    const saved = pageSessions.get(key);
    if (saved && Date.parse(saved.expiresAt) > Date.now() + 5000) return saved.token;
    const account = options.accounts[current.account];
    if (!account) throw Object.assign(new Error("cabinet_authentication_required"), { status: 401 });
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    pageCodeCalls++;
    const codeResponse = await fetch(`${options.platformOrigin}/integration/v1/tenants/${options.tenantId}/rooms/${roomId}/page-codes`, {
      method: "POST",
      headers: { authorization: `Bearer ${options.sign({ sub: account.subject, roomPage: {
        version: "room-pages-v1", tenantId: options.tenantId, roomId, returnTarget: "embedded", audience: "manager", challenge
      } })}`, "idempotency-key": randomUUID(), "content-type": "application/json" },
      body: "{}"
    });
    if (!codeResponse.ok) throw Object.assign(new Error("room_not_found"), { status: codeResponse.status });
    const { code } = await codeResponse.json() as { code: string };
    const exchanged = await fetch(`${options.platformOrigin}/api/v1/rooms/${roomId}/page-session`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, verifier, returnTarget: "embedded" })
    });
    if (!exchanged.ok) throw Object.assign(new Error("room_not_found"), { status: exchanged.status });
    const value = await exchanged.json() as PageSession;
    pageSessions.set(key, value);
    return value.token;
  }
  function cabinetPage(roomId: string): string {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="cabinet-room-id" content="${roomId}"><title>Test cabinet</title>
<link rel="stylesheet" href="/cabinet/assets/room-page-admin-v1.css"></head><body>
<header><h1>Test cabinet</h1><button id="mount-second" type="button">Mount second panel</button>
<button id="unmount-panel" type="button">Unmount panel</button></header>
<main><div id="room-panel"></div><div id="secondary-panel"></div></main>
<script type="module" src="/cabinet/assets/cabinet.js"></script></body></html>`;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", origin);
    if (url.pathname === "/cabinet/login" && request.method === "GET") {
      const account = url.searchParams.get("account") ?? "";
      const returnPath = url.searchParams.get("return") ?? "/cabinet";
      if (!options.accounts[account] || !/^\/cabinet\/rooms\/[A-Za-z0-9-]+$/.test(returnPath)) {
        return send(response, 400, "invalid cabinet login", "text/plain");
      }
      const id = randomBytes(32).toString("base64url");
      sessions.set(id, { id, account });
      return send(response, 303, "", "text/plain", {
        location: returnPath,
        "set-cookie": `cabinet_session=${id}; HttpOnly; SameSite=Strict; Path=/cabinet`
      });
    }
    if (url.pathname === "/cabinet/assets/room-page-admin-v1.js" && request.method === "GET") {
      return send(response, 200, await readFile(resolve(assetRoot, "room-page-admin-v1.js")), "text/javascript");
    }
    if (url.pathname === "/cabinet/assets/room-page-admin-v1.css" && request.method === "GET") {
      return send(response, 200, await readFile(resolve(assetRoot, "room-page-admin-v1.css")), "text/css");
    }
    if (url.pathname === "/cabinet/assets/cabinet.js" && request.method === "GET") {
      return send(response, 200, await readFile(cabinetScriptPath), "text/javascript");
    }
    const roomPage = /^\/cabinet\/rooms\/([A-Za-z0-9-]+)(\/about|\/enter)?$/.exec(url.pathname);
    if (roomPage && request.method === "GET") {
      const current = session(request);
      if (!current) return send(response, 303, "", "text/plain", { location: `/cabinet/login?account=owner&return=${encodeURIComponent(url.pathname)}` });
      if (roomPage[2]) return send(response, 200, `<!doctype html><h1>Cabinet ${roomPage[2] === "/about" ? "card" : "entry"}</h1>`, "text/html");
      return send(response, 200, cabinetPage(roomPage[1]!), "text/html");
    }
    const proxy = /^\/cabinet\/rooms\/([A-Za-z0-9-]+)\/page-api(\/.*)$/.exec(url.pathname);
    if (proxy) {
      const [, roomId, suffix] = proxy;
      const allowed = allowedRoutes.some(([method, pattern]) => method === request.method && pattern.test(suffix!));
      if (!allowed) {
        forbiddenPaths.push(suffix!);
        return send(response, 404, JSON.stringify({ error: "cabinet_route_forbidden" }), "application/json");
      }
      const current = requireSession(request);
      if (request.method !== "GET") {
        if (request.headers.origin !== origin || request.headers["x-cabinet-request"] !== "room-pages-v1") {
          return send(response, 403, JSON.stringify({ error: "cabinet_origin_forbidden" }), "application/json");
        }
      }
      const token = await pageSession(current, roomId!);
      const body = await bodyBytes(request);
      const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: request.headers.accept ?? "*/*" };
      if (request.headers["content-type"]) headers["content-type"] = request.headers["content-type"];
      const upstream = await fetch(`${options.platformOrigin}/api/v1/rooms/${roomId}${url.pathname.slice(proxy[0].length - suffix!.length)}${url.search}`, {
        method: request.method, headers, body, redirect: "manual"
      });
      const replyHeaders: Record<string, string> = {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "no-store"
      };
      response.writeHead(upstream.status, replyHeaders);
      response.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }
    return send(response, 404, "not found", "text/plain");
  }

  return {
    origin,
    pageCodeCalls: () => pageCodeCalls,
    forbiddenPaths: () => [...forbiddenPaths],
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
}

import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";

import { isHostControlsEnabled } from "./feature-flags.js";
import { json } from "./http-responses.js";
import { validId } from "./identity/authority.js";
import { parseBody } from "./request-body.js";
import type { RoomPageSource, Storage } from "./storage-contracts.js";
import { isPublicPageRoomEligible } from "./storage-room-records.js";

export const ROOM_PAGE_ROUTE = /^\/api\/v1\/rooms\/([^/]+)\/(page|page-session|admin)$/;
const ROOM_NOT_FOUND = { error: "room_not_found" };
const PAGE_UNAVAILABLE = { error: "room_page_unavailable" };
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function decodeRoomId(encoded: string): string | null {
  try {
    const roomId = decodeURIComponent(encoded);
    return validId(roomId) ? roomId : null;
  } catch {
    return null;
  }
}

function browserOriginAllowed(request: IncomingMessage, write: boolean): boolean {
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return false;
  const origin = request.headers.origin;
  // Non-browser clients can send an explicit credential without browser headers.
  if (origin === undefined) return !write || site === undefined;
  try {
    const configured = process.env.RUNTIME_BASE_URL;
    if (configured) return origin === new URL(configured).origin;
    // Unconfigured development uses loopback. Do not trust forwarded host/protocol headers.
    const local = new URL(`http://${request.headers.host}`);
    return ["localhost", "127.0.0.1", "[::1]"].includes(local.hostname) && origin === local.origin;
  } catch {
    return false;
  }
}

function pageTokenHash(request: IncomingMessage): string | undefined {
  const match = /^Bearer (rp1\.[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "");
  return match && browserOriginAllowed(request, false) ? hashToken(match[1]!) : undefined;
}

function entryStatus(room: RoomPageSource): "ready" | "restricted" | "unavailable" | "ended" {
  if (room.disabled) return "unavailable";
  const sessionControlApplies = room.identityBound || isHostControlsEnabled();
  if (sessionControlApplies && room.ended) return "ended";
  if (!room.guestAllowed || (sessionControlApplies && room.locked)) return "restricted";
  return "ready";
}

function sendCard(response: ServerResponse, roomId: string, room: RoomPageSource, verified: boolean): boolean {
  const joinUrl = `/rooms/${encodeURIComponent(roomId)}`;
  const publicEligible = isPublicPageRoomEligible(room.roomType, room.roomVisibility);
  if (!room.settings) {
    if (!publicEligible || room.roomVisibility !== "public" || !room.guestAllowed || room.disabled) return false;
    json(response, 200, { name: room.name, joinUrl });
    return true;
  }
  if (!verified && (!publicEligible || room.settings.visibility !== "public")) return false;
  const status = entryStatus(room);
  json(response, 200, {
    name: room.name,
    description: room.settings.description,
    status,
    joinUrl: status === "ready" || status === "restricted" ? joinUrl : null,
    images: []
  });
  return true;
}

async function exchangePageSession(request: IncomingMessage, response: ServerResponse, storage: Storage, roomId: string,
  getSecret: () => string): Promise<void> {
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return json(response, 400, { error: "invalid_page_session_request" });
  }
  const body = await parseBody<{ identityCredential?: unknown }>(request).catch(() => null);
  if (typeof body?.identityCredential !== "string" || body.identityCredential.length > 4096) {
    return json(response, 400, { error: "invalid_page_session_request" });
  }
  const room = await storage.readRoomPageSource(roomId);
  if (!room || room.managed || await storage.identityProtocol.minimum() < 2) return json(response, 404, ROOM_NOT_FOUND);
  const proof = createRoomIdentityCodec(getSecret()).verify(body.identityCredential, { tenantId: room.tenantId, roomId });
  if (!proof) return json(response, 404, ROOM_NOT_FOUND);
  const token = `rp1.${randomBytes(32).toString("base64url")}`;
  const expiresAt = await storage.roomPageSessions.issue(proof, hashToken(token));
  if (!expiresAt || expiresAt * 1000 <= Date.now()) return json(response, 404, ROOM_NOT_FOUND);
  json(response, 201, { token, expiresAt: new Date(expiresAt * 1000).toISOString() });
}

export async function serveRoomPageRoute(request: IncomingMessage, response: ServerResponse, storage: Promise<Storage>,
  route: RegExpExecArray, getSecret: () => string): Promise<boolean> {
  const [, encodedRoomId, operation] = route;
  const write = operation === "page-session";
  if (write ? request.method !== "POST" && request.method !== "DELETE" : request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  const roomId = decodeRoomId(encodedRoomId!);
  response.setHeader("x-robots-tag", "noindex");
  if (write && !browserOriginAllowed(request, true)) {
    json(response, 403, { error: "page_origin_forbidden" });
    return true;
  }
  const tokenHash = pageTokenHash(request);
  try {
    const store = await storage;
    if (roomId && write && request.method === "DELETE") {
      if (tokenHash) await store.roomPageSessions.revoke(roomId, tokenHash);
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
    } else if (roomId && write) {
      await exchangePageSession(request, response, store, roomId, getSecret);
    } else if (roomId && operation === "page") {
      const room = await store.readRoomPageSource(roomId);
      if (room && !room.managed && sendCard(response, roomId, room, false)) return true;
      if (tokenHash && room?.settings && !room.managed) {
        await store.roomPageSessions.read(roomId, tokenHash, current => sendCard(response, roomId, current, true));
      }
    } else if (roomId && tokenHash && operation === "admin") {
      await store.roomPageSessions.read(roomId, tokenHash, (room, role) => {
        if (role !== "viewer") json(response, 200, { name: room.name, role });
      });
    }
    if (!response.headersSent) json(response, 404, ROOM_NOT_FOUND);
  } catch (error) {
    if (!response.headersSent && !response.destroyed) json(response, 503, PAGE_UNAVAILABLE);
    else if (!response.destroyed && !response.writableEnded) throw error;
  }
  return true;
}

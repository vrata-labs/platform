import type { IncomingMessage, ServerResponse } from "node:http";

import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";

import { isHostControlsEnabled, isPortalManagedDeployment } from "./feature-flags.js";
import { json } from "./http-responses.js";
import { validId } from "./identity/authority.js";
import { isPageReturnTarget, PAGE_VERIFIER_PATTERN, pageSecret, pageSecretHash, pageVerifierChallenge, PORTAL_PAGE_CODE_PATTERN,
  portalPageLoginConfig, portalPageRuntimeOrigin, ROOM_PAGES_EXTENSION, roomPageReturnUrl } from "./portal-page-login.js";
import { parseBody } from "./request-body.js";
import type { RoomPageAuthority } from "./room-page-authority.js";
import type { RoomPageSource, Storage } from "./storage-contracts.js";
import { isPublicPageRoomEligible } from "./storage-room-records.js";

export const ROOM_PAGE_ROUTE = /^\/api\/v1\/rooms\/([^/]+)\/(page|page-session|page-login|admin)$/;
const ROOM_NOT_FOUND = { error: "room_not_found" };
const PAGE_UNAVAILABLE = { error: "room_page_unavailable" };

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

function pageCredential(request: IncomingMessage) {
  const match = /^Bearer ((rp1|rp1p)\.[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "");
  if (!match || !browserOriginAllowed(request, false)) return null;
  return { hash: pageSecretHash(match[1]!), portal: match[2]!.toLowerCase() === "rp1p" };
}

function entryStatus(room: RoomPageSource): "ready" | "restricted" | "unavailable" | "ended" {
  if (room.disabled) return "unavailable";
  const sessionControlApplies = room.managed || room.identityBound || isHostControlsEnabled();
  if (sessionControlApplies && room.ended) return "ended";
  if (room.managed || !room.guestAllowed || (sessionControlApplies && room.locked)) return "restricted";
  return "ready";
}

function sendCard(response: ServerResponse, roomId: string, room: RoomPageSource, verified: boolean): boolean {
  const joinUrl = `/rooms/${encodeURIComponent(roomId)}`;
  const publicEligible = isPublicPageRoomEligible(room.roomType, room.roomVisibility);
  if (!room.settings) {
    const legacyVisible = publicEligible && room.roomVisibility === "public" && room.guestAllowed && !room.disabled;
    if (room.managed ? !verified : !legacyVisible) return false;
    json(response, 200, { name: room.name, joinUrl: room.managed ? null : joinUrl });
    return true;
  }
  if (!verified && (room.managed || !publicEligible || room.settings.visibility !== "public")) return false;
  const status = entryStatus(room);
  json(response, 200, {
    name: room.name,
    description: room.settings.description,
    status,
    joinUrl: !room.managed && (status === "ready" || status === "restricted") ? joinUrl : null,
    images: []
  });
  return true;
}

function startPortalPageLogin(url: URL, response: ServerResponse, roomId: string): void {
  const config = isPortalManagedDeployment() ? portalPageLoginConfig() : null;
  if (!config) return json(response, 404, ROOM_NOT_FOUND);
  const target = url.searchParams.get("returnTarget");
  const challenge = url.searchParams.get("challenge");
  if ((target !== "about" && target !== "admin") || !challenge || !PAGE_VERIFIER_PATTERN.test(challenge)
    || url.searchParams.size !== 2) return json(response, 400, { error: "invalid_page_session_request" });
  // Deliberately independent of room existence or the current user's access.
  const { login, origin } = config;
  login.search = new URLSearchParams({ version: ROOM_PAGES_EXTENSION, roomId, returnTarget: target, challenge,
    returnUrl: roomPageReturnUrl(origin, roomId, target).href }).toString();
  response.writeHead(303, { location: login.href, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  response.end();
}

async function exchangePageSession(request: IncomingMessage, response: ServerResponse, storage: Storage, roomId: string,
  getSecret: () => string): Promise<void> {
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return json(response, 400, { error: "invalid_page_session_request" });
  }
  const body = await parseBody<{ identityCredential?: unknown; code?: unknown; verifier?: unknown;
    returnTarget?: unknown }>(request).catch(() => null);
  if (body && typeof body === "object" && "code" in body) {
    const { code, verifier, returnTarget } = body;
    if (typeof code !== "string" || !PORTAL_PAGE_CODE_PATTERN.test(code) || typeof verifier !== "string"
      || !PAGE_VERIFIER_PATTERN.test(verifier) || !isPageReturnTarget(returnTarget) || Object.keys(body).length !== 3) {
      return json(response, 400, { error: "invalid_page_session_request" });
    }
    const origin = isPortalManagedDeployment() && portalPageRuntimeOrigin();
    if (!origin || !storage.managedRoomPageSessions || await storage.identityProtocol.minimum() < 2) return json(response, 404, ROOM_NOT_FOUND);
    const token = pageSecret("rp1p");
    const expiresAt = await storage.managedRoomPageSessions.exchange({ roomId, origin, returnTarget, codeHash: pageSecretHash(code),
      challenge: pageVerifierChallenge(verifier), tokenHash: pageSecretHash(token) });
    return expiresAt ? json(response, 201, { token, expiresAt: expiresAt.toISOString() }) : json(response, 404, ROOM_NOT_FOUND);
  }
  if (typeof body?.identityCredential !== "string" || body.identityCredential.length > 4096) {
    return json(response, 400, { error: "invalid_page_session_request" });
  }
  const room = await storage.readRoomPageSource(roomId);
  if (!room || room.managed || await storage.identityProtocol.minimum() < 2) return json(response, 404, ROOM_NOT_FOUND);
  const proof = createRoomIdentityCodec(getSecret()).verify(body.identityCredential, { tenantId: room.tenantId, roomId });
  if (!proof) return json(response, 404, ROOM_NOT_FOUND);
  const token = pageSecret("rp1");
  const expiresAt = await storage.roomPageSessions.issue(proof, pageSecretHash(token));
  if (!expiresAt || expiresAt * 1000 <= Date.now()) return json(response, 404, ROOM_NOT_FOUND);
  json(response, 201, { token, expiresAt: new Date(expiresAt * 1000).toISOString() });
}

export async function serveRoomPageRoute(request: IncomingMessage, response: ServerResponse, storage: Promise<Storage>,
  url: URL, route: RegExpExecArray, getSecret: () => string): Promise<boolean> {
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
  const credential = pageCredential(request);
  try {
    if (roomId && operation === "page-login") {
      startPortalPageLogin(url, response, roomId);
      return true;
    }
    const store = await storage;
    const portal = credential?.portal && isPortalManagedDeployment() ? store.managedRoomPageSessions : undefined;
    const readPage = async (id: string, release: (room: RoomPageSource, role: RoomPageAuthority["role"]) => void) => {
      if (!credential) return;
      if (!credential.portal) {
        await store.roomPageSessions.read(id, credential.hash, release);
      } else {
        const origin = portal && portalPageRuntimeOrigin();
        if (portal && origin) await portal.read(id, credential.hash, origin, release);
      }
    };
    if (roomId && write && request.method === "DELETE") {
      if (credential?.portal) await portal?.revoke(roomId, credential.hash);
      else if (credential) await store.roomPageSessions.revoke(roomId, credential.hash);
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
    } else if (roomId && write) {
      await exchangePageSession(request, response, store, roomId, getSecret);
    } else if (roomId && operation === "page") {
      const room = await store.readRoomPageSource(roomId);
      if (room && !room.managed && sendCard(response, roomId, room, false)) return true;
      if (room && (credential?.portal ? room.managed : room.settings && !room.managed)) {
        await readPage(roomId, current => sendCard(response, roomId, current, true));
      }
    } else if (roomId && operation === "admin") {
      await readPage(roomId, (room, role) => {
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

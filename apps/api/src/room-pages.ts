import type { IncomingMessage, ServerResponse } from "node:http";

import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";

import { isHostControlsEnabled, isPortalManagedDeployment } from "./feature-flags.js";
import { json } from "./http-responses.js";
import { validCounter, validId } from "./identity/authority.js";
import { IdentityStorageError } from "./identity/contracts.js";
import { createRoomIdentityService } from "./identity/service.js";
import { isPageReturnTarget, PAGE_VERIFIER_PATTERN, pageSecret, pageSecretHash, pageVerifierChallenge, PORTAL_PAGE_CODE_PATTERN,
  portalPageEntryUrl, portalPageLoginConfig, portalPageRuntimeOrigin, ROOM_PAGES_EXTENSION, roomPageReturnUrl } from "./portal-page-login.js";
import { parseBody } from "./request-body.js";
import type { RoomPageAuthority } from "./room-page-authority.js";
import { PageImageUploadError, parsePageImageEdits, receivePageImage, validPageImageId, type RoomPageImage } from "./room-page-images.js";
import type { RoomPageSettingsPatch, RoomPageSource, Storage } from "./storage-contracts.js";
import { canEditRoomPage, canPublishRoomPage, canReadRoomCard, currentPageSettings, MAX_PAGE_DESCRIPTION_LENGTH } from "./storage-room-page-settings.js";

export const ROOM_PAGE_ROUTE = /^\/api\/v1\/rooms\/([^/]+)\/(page|presence-summary|page-session|page-login|page-entry|admin|admin\/page|admin\/page\/images|page\/images\/([^/]+))$/;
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

function pageImages(roomId: string, images: RoomPageImage[]) {
  const path = `/api/v1/rooms/${encodeURIComponent(roomId)}/page/images/`;
  return images.map(({ id, alt }) => ({ id, alt, url: `${path}${id}` }));
}

function sendCard(response: ServerResponse, roomId: string, room: RoomPageSource): void {
  const joinUrl = `/rooms/${encodeURIComponent(roomId)}`;
  const status = entryStatus(room);
  const canEnter = status === "ready" || status === "restricted";
  const portalEntry = room.managed && canEnter && portalPageEntryUrl() ? { portalEntryAvailable: true } : {};
  if (!room.settings) {
    json(response, 200, { name: room.name, joinUrl: room.managed ? null : joinUrl, ...portalEntry });
    return;
  }
  json(response, 200, {
    name: room.name,
    description: room.settings.description,
    status,
    joinUrl: !room.managed && canEnter ? joinUrl : null,
    ...portalEntry,
    images: pageImages(roomId, room.images).map(({ alt, url }) => ({ alt, url })),
    ...(room.presence ? { presence: room.presence } : {})
  });
}

async function readSettingsPatch(request: IncomingMessage): Promise<RoomPageSettingsPatch | null> {
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return null;
  const body = await parseBody<Record<string, unknown>>(request).catch(() => null);
  if (!body || typeof body !== "object" || !validCounter(body.expectedRevision)) return null;
  const patch: RoomPageSettingsPatch = { expectedRevision: body.expectedRevision };
  for (const [field, value] of Object.entries(body)) {
    switch (field) {
      case "expectedRevision":
        break;
      case "description":
        if (typeof value !== "string" || value.length > MAX_PAGE_DESCRIPTION_LENGTH
          || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\p{Surrogate}]/u.test(value)) return null;
        patch.description = value;
        break;
      case "visibility":
        if (value !== "public" && value !== "authenticated") return null;
        patch.visibility = value;
        break;
      case "showCount":
      case "showNames":
        if (typeof value !== "boolean") return null;
        patch[field] = value;
        break;
      case "images": {
        const images = parsePageImageEdits(value);
        if (!images) return null;
        patch.images = images;
        break;
      }
      default:
        return null;
    }
  }
  return Object.keys(patch).length > 1 ? patch : null;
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
    returnTarget?: unknown; recoveryCredential?: unknown }>(request).catch(() => null);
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
  if (body && typeof body === "object" && "recoveryCredential" in body) {
    if (Object.keys(body).length !== 1 || typeof body.recoveryCredential !== "string"
      || !/^rr2\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(body.recoveryCredential)) {
      return json(response, 400, { error: "invalid_page_session_request" });
    }
    const room = await storage.readRoomPageSource(roomId);
    if (!room || room.managed || await storage.identityProtocol.minimum() < 2) return json(response, 404, ROOM_NOT_FOUND);
    const service = createRoomIdentityService(storage.roomIdentities, getSecret(), Date.now, { identityLifetimeSeconds: 86_400 });
    try {
      const restored = await service.redeemRecovery(body.recoveryCredential, { tenantId: room.tenantId, roomId });
      return json(response, 200, { identityCredential: restored.credential });
    } catch (error) {
      if (error instanceof IdentityStorageError) return json(response, 404, ROOM_NOT_FOUND);
      throw error;
    }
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
  url: URL, route: RegExpExecArray, getSecret: () => string, logEvent: (event: Record<string, unknown>) => void): Promise<boolean> {
  const [, encodedRoomId, operation, imageId] = route;
  const sessionOperation = operation === "page-session";
  const entryOperation = operation === "page-entry";
  const settingsOperation = operation === "admin/page";
  const uploadOperation = operation === "admin/page/images";
  const write = sessionOperation || entryOperation || settingsOperation || uploadOperation;
  const allowedMethods = sessionOperation ? ["POST", "DELETE"] : entryOperation || uploadOperation ? ["POST"]
    : settingsOperation ? ["PATCH"] : ["GET", "HEAD"];
  if (!allowedMethods.includes(request.method ?? "")) return false;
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
    const readPage = async (id: string, release: (room: RoomPageSource, role: RoomPageAuthority["role"]) => void, withPresence = false) => {
      if (!credential) return;
      if (!credential.portal) {
        await store.roomPageSessions.read(id, credential.hash, release, withPresence);
      } else {
        const origin = portal && portalPageRuntimeOrigin();
        if (portal && origin) await portal.read(id, credential.hash, origin, release, withPresence);
      }
    };
    if (operation === "page" || operation === "admin") {
      const login = isPortalManagedDeployment() ? (portalPageLoginConfig() ? "portal" : "unavailable")
        : await store.identityProtocol.minimum() >= 2 ? "local" : "unavailable";
      response.setHeader("x-vrata-page-login", login);
    }
    if (roomId && sessionOperation && request.method === "DELETE") {
      if (credential?.portal) await portal?.revoke(roomId, credential.hash);
      else if (credential) await store.roomPageSessions.revoke(roomId, credential.hash);
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
    } else if (roomId && sessionOperation) {
      await exchangePageSession(request, response, store, roomId, getSecret);
    } else if (roomId && entryOperation) {
      const destination = portal && portalPageEntryUrl();
      if (destination) {
        await readPage(roomId, room => {
          if (!room.managed || room.disabled || room.ended) return;
          const lang = url.searchParams.get("lang") === "ru" ? "ru" : "en";
          // The portal resolves the account or guest itself and applies its ordinary admission policy.
          destination.search = new URLSearchParams({ version: ROOM_PAGES_EXTENSION, roomId, lang }).toString();
          json(response, 200, { entryUrl: destination.href });
        });
      }
    } else if (roomId && (operation === "page" || operation === "presence-summary")) {
      const send = (room: RoomPageSource, verified: boolean) => {
        if (!canReadRoomCard(room, verified)) return;
        if (operation === "page") sendCard(response, roomId, room);
        else json(response, 200, room.presence ?? {});
      };
      const withPresence = request.method === "GET";
      await store.readPublicRoomPage(roomId, withPresence, room => send(room, false));
      if (!response.headersSent) await readPage(roomId, room => send(room, true), withPresence);
    } else if (roomId && validPageImageId(imageId)) {
      const release = (bytes: Buffer) => {
        response.writeHead(200, {
          "content-type": "image/webp", "content-length": bytes.length, "cache-control": "no-store",
          "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer"
        });
        response.end(request.method === "HEAD" ? undefined : bytes);
      };
      await store.readPublicRoomPageImage(roomId, imageId, release);
      if (!response.headersSent && credential) {
        if (!credential.portal) await store.roomPageSessions.readImage(roomId, credential.hash, imageId, release);
        else {
          const origin = portal && portalPageRuntimeOrigin();
          if (portal && origin) await portal.readImage(roomId, credential.hash, origin, imageId, release);
        }
      }
    } else if (roomId && operation === "admin") {
      await readPage(roomId, (room, role) => {
        if (role === "viewer") return;
        const page = canEditRoomPage(roomId, room) ? {
          ...currentPageSettings(room), images: pageImages(roomId, room.images),
          allowedVisibilities: canPublishRoomPage(room) ? ["public", "authenticated"] : ["authenticated"]
        } : null;
        json(response, 200, { name: room.name, role, capabilities: page ? ["page:write"] : [], page });
      });
    } else if (roomId && (settingsOperation || uploadOperation) && credential) {
      if (uploadOperation) {
        let editable = false;
        await readPage(roomId, (room, role) => {
          editable = role !== "viewer" && canEditRoomPage(roomId, room);
        });
        if (!editable) {
          json(response, 404, ROOM_NOT_FOUND);
          return true;
        }
      }
      const revision = url.searchParams.get("expectedRevision");
      const patch = uploadOperation
        ? (url.searchParams.size === 1 && revision !== null && /^\d{1,10}$/.test(revision) && validCounter(Number(revision))
          ? { expectedRevision: Number(revision) } : null)
        : await readSettingsPatch(request);
      if (!patch) {
        json(response, 400, { error: "invalid_room_page_settings" });
        return true;
      }
      const upload = uploadOperation ? await receivePageImage(request) : undefined;
      const origin = portal && portalPageRuntimeOrigin();
      const result = credential.portal
        ? (portal && origin ? await portal.updateSettings(roomId, credential.hash, origin, patch, upload) : null)
        : await store.roomPageSessions.updateSettings(roomId, credential.hash, patch, upload);
      if (result?.kind === "updated") {
        logEvent({ service: "api", event: uploadOperation ? "room_page_image_added" : "room_page_settings_updated", roomId, actorId: result.actorId,
          revision: result.settings.revision, result: "allowed" });
        json(response, uploadOperation ? 201 : 200, result.gallery
          ? { ...result.settings, images: pageImages(roomId, result.gallery.images) } : result.settings);
      } else if (result?.kind === "unchanged") {
        json(response, 200, { ...result.settings, images: pageImages(roomId, result.images) });
      } else if (result?.kind === "conflict") {
        json(response, 409, { error: "room_page_revision_conflict" });
      } else if (result?.kind === "publication_forbidden") {
        json(response, 403, { error: "room_page_publication_forbidden" });
      } else if (result?.kind === "gallery_full" || result?.kind === "unknown_image") {
        json(response, 422, { error: result.kind === "gallery_full" ? "room_page_gallery_full" : "unknown_room_page_image" });
      }
    }
    if (!response.headersSent) json(response, 404, ROOM_NOT_FOUND);
  } catch (error) {
    if (error instanceof PageImageUploadError && !response.headersSent && !response.destroyed) {
      if (!request.complete) response.setHeader("connection", "close");
      json(response, error.status, { error: error.code });
    } else if (!response.headersSent && !response.destroyed) json(response, 503, PAGE_UNAVAILABLE);
    else if (!response.destroyed && !response.writableEnded) throw error;
  }
  return true;
}

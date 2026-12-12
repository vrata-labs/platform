import type { IncomingMessage, ServerResponse } from "node:http";

import { ROOM_READ_SCOPES, type RoomReadScope } from "@vrata/shared-types";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";

import { isPortalManagedDeployment } from "./feature-flags.js";
import { json } from "./http-responses.js";
import { validCounter, validId } from "./identity/authority.js";
import { IdentityStorageError } from "./identity/contracts.js";
import { lifecycleV2Error } from "./identity/http-lifecycle.js";
import { RoomAdministratorNotFound } from "./identity/room-administrators.js";
import { createRoomIdentityService } from "./identity/service.js";
import { isPageReturnTarget, PAGE_VERIFIER_PATTERN, pageSecret, pageSecretHash, pageVerifierChallenge, PORTAL_PAGE_CODE_PATTERN,
  portalPageEntryUrl, portalPageLoginConfig, portalPageRuntimeOrigin, ROOM_PAGES_EXTENSION, roomPageReturnUrl } from "./portal-page-login.js";
import { parseBody } from "./request-body.js";
import type { RoomPageAuthority } from "./room-page-authority.js";
import { applyPageControls, parsePageControlCommand, readPageControls, type PageControlCommand, type PageControlEffect,
  type PageControlsContext } from "./room-page-controls.js";
import { PageImageUploadError, parsePageImageEdits, receivePageImage, validPageImageId, type RoomPageImage } from "./room-page-images.js";
import { serveRoomSceneLibrary } from "./room-page-scene-library.js";
import { bindRoomScene } from "./room-page-scene-binding.js";
import { canUseRoomReadKeys, entryStatus, roomMonitor, type ExternalRead, type PageObservation } from "./room-monitor.js";
import type { RoomPageSettingsPatch, RoomPageSource, Storage } from "./storage-contracts.js";
import { MAX_READ_KEY_LIFETIME_SECONDS, type ReadKeyCommand } from "./storage-room-read-keys.js";
import { canEditRoomPage, canPublishRoomPage, canReadRoomCard, currentPageSettings, MAX_PAGE_DESCRIPTION_LENGTH } from "./storage-room-page-settings.js";

export const ROOM_PAGE_ROUTE = /^\/api\/v1\/rooms\/([^/]+)\/(page|presence-summary|monitor|page-session|page-login|page-entry|admin|admin\/controls|admin\/page|admin\/page\/images|page\/images\/([^/]+)|admin\/read-keys(?:\/([^/]+))?|admin\/scene-versions|admin\/scene-binding)$/;
const ROOM_NOT_FOUND = { error: "room_not_found" };
const PAGE_UNAVAILABLE = { error: "room_page_unavailable" };
const READ_KEY_PREFIX = /^Bearer[ \t]+rk1\./i;
const READ_KEY_BEARER = /^Bearer +(rk1\.[A-Za-z0-9_-]{43})$/i;

export function hasRoomReadCredential(request: IncomingMessage): boolean {
  return READ_KEY_PREFIX.test(request.headers.authorization ?? "");
}

function decodeRoomId(encoded: string): string | null {
  try {
    const roomId = decodeURIComponent(encoded);
    return validId(roomId) ? roomId : null;
  } catch {
    return null;
  }
}

export function browserOriginAllowed(request: IncomingMessage, write: boolean): boolean {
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

export function pageCredential(request: IncomingMessage) {
  const match = /^Bearer ((rp1|rp1p)\.[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "");
  if (!match || !browserOriginAllowed(request, false)) return null;
  return { hash: pageSecretHash(match[1]!), portal: match[2]!.toLowerCase() === "rp1p" };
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
    json(response, 200, { name: room.name, joinUrl: room.managed ? null : joinUrl, ...portalEntry,
      ...(room.managed && !canEnter ? { status } : {}) });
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

function sendPageImage(request: IncomingMessage, response: ServerResponse, bytes: Buffer): void {
  response.writeHead(200, {
    "content-type": "image/webp", "content-length": bytes.length, "cache-control": "no-store",
    "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer"
  });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

function readKeyUnauthorized(response: ServerResponse): void {
  response.setHeader("www-authenticate", 'Bearer realm="room-read"');
  json(response, 401, { error: "room_read_unauthorized" });
}

async function serveExternalRoomRead(request: IncomingMessage, response: ServerResponse, store: Storage,
  roomId: string | null, read: ExternalRead): Promise<void> {
  const token = READ_KEY_BEARER.exec(request.headers.authorization ?? "")?.[1];
  if (!token || !roomId || !browserOriginAllowed(request, false)) return readKeyUnauthorized(response);
  const result = await store.roomReadKeys.read(roomId, pageSecretHash(token), read, (room, selection, image) => {
    if (image) sendPageImage(request, response, image);
    else if (read.operation === "page") sendCard(response, roomId, room);
    else if (read.operation === "monitor") json(response, 200, roomMonitor(roomId, room, selection.count, !read.head));
    else json(response, 200, room.presence ?? {});
  });
  if (result === "unauthorized") readKeyUnauthorized(response);
  else if (result === "forbidden") json(response, 403, { error: "room_read_scope_forbidden" });
  else if (result === "hidden") json(response, 404, ROOM_NOT_FOUND);
  else if (typeof result === "object") {
    response.setHeader("retry-after", String(result.retryAfter));
    json(response, 429, { error: "room_read_rate_limited" });
  }
}

async function readKeyCommand(request: IncomingMessage, keyId: string | undefined): Promise<ReadKeyCommand | null> {
  if (request.method === "GET") return { type: "list" };
  if (request.method === "DELETE") return validPageImageId(keyId) ? { type: "revoke", id: keyId } : null;
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return null;
  const body = await parseBody<{ scopes?: unknown; expiresInSeconds?: unknown }>(request).catch(() => null);
  if (!body || Object.keys(body).length !== 2) return null;
  const { scopes, expiresInSeconds } = body;
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > ROOM_READ_SCOPES.length ||
    new Set(scopes).size !== scopes.length || !scopes.every(scope => ROOM_READ_SCOPES.includes(scope)) ||
    !validCounter(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_READ_KEY_LIFETIME_SECONDS) return null;
  return { type: "issue", scopes: scopes as RoomReadScope[], expiresInSeconds };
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
  url: URL, route: RegExpExecArray, getSecret: () => string, logEvent: (event: Record<string, unknown>) => void,
  controls: PageControlsContext & { committed(roomId: string, command: PageControlCommand): void }): Promise<boolean> {
  const [, encodedRoomId, operation, imageId, keyId] = route;
  const sessionOperation = operation === "page-session";
  const entryOperation = operation === "page-entry";
  const settingsOperation = operation === "admin/page";
  const uploadOperation = operation === "admin/page/images";
  const keysOperation = operation?.startsWith("admin/read-keys");
  const controlOperation = operation === "admin/controls";
  const sceneLibrary = operation === "admin/scene-versions";
  const sceneBinding = operation === "admin/scene-binding";
  const write = sessionOperation || entryOperation || settingsOperation || uploadOperation || controlOperation
    || sceneBinding || ((keysOperation || sceneLibrary) && request.method !== "GET");
  const allowedMethods = sessionOperation ? ["POST", "DELETE"] : entryOperation || uploadOperation || controlOperation ? ["POST"]
    : settingsOperation || sceneBinding ? ["PATCH"] : keysOperation || sceneLibrary ? (keyId ? ["DELETE"] : ["GET", "POST"]) : ["GET", "HEAD"];
  if (!allowedMethods.includes(request.method ?? "")) return false;
  const roomId = decodeRoomId(encodedRoomId!);
  response.setHeader("x-robots-tag", "noindex");
  if (write && !browserOriginAllowed(request, true)) {
    json(response, 403, { error: "page_origin_forbidden" });
    return true;
  }
  const credential = pageCredential(request);
  const external = hasRoomReadCredential(request);
  const monitorOperation = operation === "monitor";
  try {
    if (roomId && operation === "page-login") {
      startPortalPageLogin(url, response, roomId);
      return true;
    }
    const store = await storage;
    const portal = credential?.portal && isPortalManagedDeployment() ? store.managedRoomPageSessions : undefined;
    const withControls = <T>(id: string, mutation: boolean, effect: PageControlEffect<T>): Promise<T | null> => {
      if (!credential) return Promise.resolve(null);
      if (!credential.portal) return store.roomPageSessions.withControls(id, credential.hash, mutation, effect);
      const origin = portal && portalPageRuntimeOrigin();
      return portal && origin ? portal.withControls(id, credential.hash, origin, mutation, effect) : Promise.resolve(null);
    };
    const readPage = async (id: string, release: (room: RoomPageSource, role: RoomPageAuthority["role"]) => void, observation: PageObservation = false) => {
      if (!credential) return;
      if (!credential.portal) {
        await store.roomPageSessions.read(id, credential.hash, release, observation);
      } else {
        const origin = portal && portalPageRuntimeOrigin();
        if (portal && origin) await portal.read(id, credential.hash, origin, release, observation);
      }
    };
    if (operation === "page" || operation === "admin") {
      const login = isPortalManagedDeployment() ? (portalPageLoginConfig() ? "portal" : "unavailable")
        : await store.identityProtocol.minimum() >= 2 ? "local" : "unavailable";
      response.setHeader("x-vrata-page-login", login);
    }
    if (external) {
      const head = request.method === "HEAD";
      if (operation === "page" || operation === "presence-summary" || operation === "monitor") {
        await serveExternalRoomRead(request, response, store, roomId, { operation, head });
      } else if (validPageImageId(imageId)) {
        await serveExternalRoomRead(request, response, store, roomId, { operation: "image", imageId, head });
      } else json(response, 404, ROOM_NOT_FOUND);
    } else if (monitorOperation) {
      if (!credential) readKeyUnauthorized(response);
      else if (roomId) await readPage(roomId, (room, role) => {
        if (role !== "viewer") json(response, 200, roomMonitor(roomId, room, true, request.method === "GET"));
      }, request.method === "GET" ? "monitor" : false);
    } else if (keysOperation && roomId && credential) {
      const command = await readKeyCommand(request, keyId);
      if (!command) {
        json(response, 400, { error: "invalid_room_read_key" });
        return true;
      }
      const origin = portal && portalPageRuntimeOrigin();
      const result = credential.portal
        ? (portal && origin ? await portal.manageReadKeys(roomId, credential.hash, origin, command) : null)
        : await store.roomPageSessions.manageReadKeys(roomId, credential.hash, command);
      if (result?.type === "issued") {
        logEvent({ service: "api", event: "room_read_key_issued", roomId, actorId: result.actorId,
          keyId: result.key.id, scopes: result.key.scopes });
        json(response, 201, result.key);
      } else if (result?.type === "list") json(response, 200, { items: result.items });
      else if (result?.type === "revoked") {
        logEvent({ service: "api", event: "room_read_key_revoked", roomId, actorId: result.actorId, keyId });
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
      } else if (result?.type === "limit") json(response, 409, { error: "room_read_key_limit" });
    } else if (roomId && sessionOperation && request.method === "DELETE") {
      if (credential?.portal) await portal?.revoke(roomId, credential.hash);
      else if (credential) await store.roomPageSessions.revoke(roomId, credential.hash);
      response.writeHead(204, { "cache-control": "no-store" });
      response.end();
    } else if (roomId && sessionOperation) {
      await exchangePageSession(request, response, store, roomId, getSecret);
    } else if (roomId && entryOperation) {
      const destination = isPortalManagedDeployment() && portalPageEntryUrl();
      if (destination) {
        const releaseEntry = (room: RoomPageSource) => {
          const status = entryStatus(room);
          if (!room.managed || (status !== "ready" && status !== "restricted")) return;
          const lang = url.searchParams.get("lang") === "ru" ? "ru" : "en";
          // The portal resolves the account or guest itself and applies its ordinary admission policy.
          destination.search = new URLSearchParams({ version: ROOM_PAGES_EXTENSION, roomId, lang }).toString();
          json(response, 200, { entryUrl: destination.href });
        };
        await store.readPublicRoomPage(roomId, false, releaseEntry);
        if (!response.headersSent) await readPage(roomId, releaseEntry);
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
      const release = (bytes: Buffer) => sendPageImage(request, response, bytes);
      await store.readPublicRoomPageImage(roomId, imageId, release);
      if (!response.headersSent && credential) {
        if (!credential.portal) await store.roomPageSessions.readImage(roomId, credential.hash, imageId, release);
        else {
          const origin = portal && portalPageRuntimeOrigin();
          if (portal && origin) await portal.readImage(roomId, credential.hash, origin, imageId, release);
        }
      }
    } else if (roomId && operation === "admin") {
      await withControls(roomId, false, async (scoped, room, { role, ...actor }, assertCurrent) => {
        const roomControls = request.method === "HEAD" ? undefined : await readPageControls(scoped, roomId, room, { role, ...actor });
        const page = canEditRoomPage(roomId, room) ? {
          ...currentPageSettings(room), images: pageImages(roomId, room.images),
          allowedVisibilities: canPublishRoomPage(room) ? ["public", "authenticated"] : ["authenticated"]
        } : null;
        const pluginsWrite = !room.disabled && !room.ended && !room.managedPageReadOnly;
        const capabilities = [...(page ? ["page:write"] : []), "monitor:read", ...(pluginsWrite ? ["plugins:write"] : [])];
        if (role === "owner" && canUseRoomReadKeys(room)) capabilities.push("read-keys:write");
        assertCurrent();
        json(response, 200, { name: room.name, role, capabilities, page, roomControls });
      });
    } else if (roomId && sceneLibrary && credential) {
      await serveRoomSceneLibrary(request, response, url, roomId, (mutation, effect) => withControls(roomId, mutation, effect), logEvent);
    } else if (roomId && sceneBinding && credential) {
      await bindRoomScene(request, response, url, roomId, store, (mutation, effect) => withControls(roomId, mutation, effect), logEvent);
    } else if (roomId && controlOperation && credential) {
      const command = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() === "application/json" && url.search === ""
        ? parsePageControlCommand(await parseBody<unknown>(request).catch(() => null)) : null;
      if (!command) {
        json(response, 400, { error: "invalid_room_control" });
        return true;
      }
      const result = await withControls(roomId, true, async (scoped, page, actor, assertCurrent) => {
        const outcome = await applyPageControls(scoped, roomId, page, actor, command, controls, assertCurrent);
        if (outcome) await scoped.recordPageChange(roomId, "room-controls", "updated");
        return outcome;
      });
      if (result) {
        controls.committed(roomId, command);
        logEvent({ service: "api", event: "room_page_control", action: command.type, roomId, actorId: result.actorId, result: "allowed" });
        if (result.inviteLink) {
          await withControls(roomId, false, async (_scoped, _page, _actor, assertCurrent) => {
            assertCurrent();
            json(response, 201, { inviteLink: result.inviteLink, expiresAt: result.expiresAt });
          });
        } else {
          response.writeHead(204, { "cache-control": "no-store" });
          response.end();
        }
      }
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
    if (!response.headersSent && !response.destroyed) {
      if (sceneLibrary && write && !request.complete) response.setHeader("connection", "close");
      json(response, 404, ROOM_NOT_FOUND);
    }
  } catch (error) {
    const controlError = (controlOperation || sceneLibrary || sceneBinding || settingsOperation || uploadOperation || keysOperation
      || operation === "admin") && (lifecycleV2Error(error)
      || (error instanceof RoomAdministratorNotFound ? { status: 404, error: error.code } : null)
      || (error instanceof Error && error.message === "waiting_decision_finalized" ? { status: 409, error: error.message } : null));
    if (controlError && !response.headersSent && !response.destroyed) {
      json(response, controlError.status, { error: controlError.error });
    } else if (error instanceof PageImageUploadError && !response.headersSent && !response.destroyed) {
      if (!request.complete) response.setHeader("connection", "close");
      json(response, error.status, { error: error.code });
    } else if (!response.headersSent && !response.destroyed) {
      if (external || monitorOperation || keysOperation) response.setHeader("retry-after", "5");
      json(response, 503, PAGE_UNAVAILABLE);
    }
    else if (!response.destroyed && !response.writableEnded) throw error;
  }
  return true;
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { ROOM_PLUGIN_EXTERNAL_ACCEPT, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_SHARED_ACCEPT } from "@vrata/room-plugin-sdk";
import type { Storage } from "../storage-contracts.js";
import { isRoomStateRealtimeEnabled } from "../feature-flags.js";
import { json } from "../http-responses.js";
import { releaseFencedResponse } from "../identity/response-release.js";
import { browserOriginAllowed, pageCredential } from "../room-pages.js";
import { RoomPluginAccessError, type RoomPluginAuthorActor } from "./access-contracts.js";
import type { RoomPluginBlobStorage } from "./blob-storage.js";
import { ROOM_PLUGIN_BINDING_HTTP_BYTES, parseRoomPluginBindingHttpBody, parseRoomPluginUnbindHttpBody,
  roomPluginLibraryHttpDto, roomPluginPackageHttpDto, roomPluginRuntimeHttpDto } from "./http-dto.js";
import { RoomPluginHttpError, roomPluginHttpError } from "./http-errors.js";
import { loadPluginScene } from "./local-binding.js";
import { ROOM_PLUGIN_STORAGE_LIMITS } from "./policy.js";
import { createRoomPluginHttpPackageService, releasePackagePart } from "./package-http-service.js";
import { readRoomPluginRequestBytes, RoomPluginRequestBodyError } from "./request-body.js";

// Only the deterministic hash of the extracted envelope is cached. Never cache a ticket or a grant.
const clientHashes = new Map<string, string>();

export interface RoomPluginHttpDependencies {
  roomExecutionGeneration?: () => Promise<string | null | undefined>;
  storage: Storage;
  getBlobs: () => RoomPluginBlobStorage;
  /** Parent verifies the current RS2 MAC/session deadline or explicit platform administrator header. */
  resolveActor: (request: IncomingMessage, roomId: string) => Promise<RoomPluginAuthorActor>;
  logEvent?: (event: Record<string, unknown>) => void;
}

function assertHeaders(request: IncomingMessage, pageRoute: boolean): void {
  const authorization = request.headers.authorization, admin = request.headers["x-vrata-admin-token"];
  for (const name of ["authorization", "x-vrata-admin-token", "origin"]) {
    if (request.rawHeaders.filter((_, index) => index % 2 === 0 && request.rawHeaders[index].toLowerCase() === name).length > 1) {
      throw new RoomPluginHttpError(400, "plugin_invalid_request");
    }
  }
  if (authorization !== undefined && admin !== undefined) throw new RoomPluginHttpError(400, "plugin_invalid_request");
  if (pageRoute) {
    const write = request.method !== "GET" && request.method !== "HEAD";
    if (write && !browserOriginAllowed(request, true)) throw new RoomPluginHttpError(403, "plugin_request_forbidden");
    if (admin !== undefined || !pageCredential(request)) throw new RoomPluginHttpError(401, "identity_required");
    return;
  }
  if (authorization !== undefined && (typeof authorization !== "string" || authorization.length > 4103
    // RFC authentication schemes are case-insensitive; the RS2 prefix and credential bytes are not.
    || !/^[Bb][Ee][Aa][Rr][Ee][Rr] rs2\.[A-Za-z0-9_-]{1,3000}\.[A-Za-z0-9_-]{43}$/.test(authorization))) {
    throw new RoomPluginHttpError(401, "identity_required");
  }
  if (admin !== undefined && (typeof admin !== "string" || !admin || admin.length > 4096 || /[\s,]/.test(admin))) {
    throw new RoomPluginHttpError(401, "identity_required");
  }
  if (authorization === undefined && admin === undefined) throw new RoomPluginHttpError(401, "identity_required");
  const origin = request.headers.origin, allowed = process.env.API_CORS_ORIGIN;
  // Only configured origins are trusted; never derive authority from the caller's Host header.
  if (origin !== undefined && (typeof origin !== "string" || origin === "null" || origin.length > 2048
    || allowed && allowed !== "*" && origin !== allowed)) throw new RoomPluginHttpError(403, "plugin_request_forbidden");
}
function segment(encoded: string, kind: "room" | "package" | "plugin"): string {
  let value: string;
  try { value = decodeURIComponent(encoded); } catch { throw new RoomPluginHttpError(400, "plugin_invalid_request"); }
  if (!value || Buffer.byteLength(value) > 512 || /[\u0000-\u001f\u007f/\\]/.test(value)
    || kind === "package" && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
    || kind === "plugin" && (value.length > 64 || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(value))) {
    throw new RoomPluginHttpError(400, "plugin_invalid_request");
  }
  return value;
}

export async function handleRoomPluginHttp(request: IncomingMessage, response: ServerResponse, url: URL,
  deps: RoomPluginHttpDependencies): Promise<boolean> {
  const roomFamily = /^\/api\/rooms\/([^/]+)\/plugins(?:\/(.*))?$/.exec(url.pathname);
  const pageFamily = /^\/api\/v1\/rooms\/([^/]+)\/admin\/plugins(?:\/(.*))?$/.exec(url.pathname);
  const family = roomFamily ?? pageFamily;
  if (!family) return false;
  const pageRoute = pageFamily !== null;
  let released = false;
  let audit: { roomId: string; actorId: string; action: string } | undefined;
  const logMutation = (result: string, version?: string, artifactSha256?: string) => {
    if (!audit) return;
    deps.logEvent?.({ service: "api", event: "room_page_plugin_changed", ...audit, result, version, artifactSha256 });
    audit = undefined;
  };
  const send = (status: number, body: unknown) => { json(response, status, body); released = true; };
  const fenced = async (run: (release: () => void) => Promise<void>, sendResponse: () => void) => {
    await releaseFencedResponse({ run, send: sendResponse, onReleased: () => { released = true; }, onDenied: () => {} });
  };
  try {
    // Mandatory shared protocol plumbing. Floor 1 does not resolve actors, credentials, metadata or blobs.
    const minimum = await deps.storage.identityProtocol.minimum();
    if (!Number.isSafeInteger(minimum) || minimum < 1) throw new Error("invalid_identity_protocol");
    if (minimum < 2) throw new RoomPluginAccessError("plugin_identity_not_active");
    const route = family[2] ?? "";
    const packageRoute = /^packages\/([^/]+)(\/content)?$/.exec(route);
    const bindingRoute = /^bindings\/([^/]+)$/.exec(route);
    if (route !== "packages" && route !== "runtime" && !packageRoute && !bindingRoute) return false;
    // Page credentials manage metadata only; runtime snapshots and source bytes stay on RS2 routes.
    if (pageRoute && (route === "runtime" || packageRoute?.[2] === "/content")) throw new RoomPluginHttpError(404, "room_not_found");
    assertHeaders(request, pageRoute);
    const roomId = segment(family[1], "room");
    const actor = await deps.resolveActor(request, roomId);
    const actorRoom = actor.actorType === "room-session" ? actor.proof.roomId : actor.scope.roomId;
    if (actorRoom !== roomId || pageRoute !== (actor.actorType === "page-session")
      || !pageRoute && (actor.actorType === "administrator") !== (request.headers["x-vrata-admin-token"] !== undefined)) {
      throw new RoomPluginHttpError(401, "identity_required");
    }
    // Runtime and source bytes require an actual session, never an administrator author override.
    const runtimeRoute = route === "runtime" || packageRoute?.[2] === "/content";
    if (runtimeRoute && actor.actorType !== "room-session") throw new RoomPluginHttpError(401, "identity_required");
    // Upload and cleanup opt into v2 independently of metadata reads.
    const clientQuery = packageRoute?.[2] && request.method === "GET"
      ? /^\?schemaVersion=2&bindingId=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})&generation=([1-9][0-9]*)$/.exec(url.search) : null;
    // Older v2 hosts reject unknown snapshot fields, including inputs for a different plugin.
    const withPublicInputs = request.method === "GET" && route === "runtime" && url.search === "?schemaVersion=2&publicInputs=1";
    const profile = (!runtimeRoute || withPublicInputs) && request.headers.accept;
    const withExternal = profile === ROOM_PLUGIN_EXTERNAL_ACCEPT;
    const withShared = withExternal || profile === ROOM_PLUGIN_SHARED_ACCEPT;
    const requestedFormat = (): 1 | 2 => {
      if (!url.search) return 1;
      if (withPublicInputs || clientQuery && Number.isSafeInteger(Number(clientQuery[2]))) return 2;
      if (request.method === "DELETE" && bindingRoute && url.search === "?schemaVersion=2") return 2;
      if (request.method === "POST" && route === "packages" && url.search === "?schemaVersion=2") return 2;
      if (request.method === "DELETE" && packageRoute && !packageRoute[2] && url.search === "?schemaVersion=2") return 2;
      if (request.method === "GET" && (route === "packages" || route === "runtime")) {
        if (url.search === "?schemaVersion=1") return 1;
        if (url.search === "?schemaVersion=2") return 2;
      }
      throw new RoomPluginHttpError(400, "plugin_invalid_request");
    };
    const access = deps.storage.roomPluginAccess;
    const service = createRoomPluginHttpPackageService(access, deps.getBlobs);
    if (runtimeRoute) {
      if (request.method !== "GET") throw new RoomPluginHttpError(405, "plugin_method_not_allowed");
      if (actor.actorType !== "room-session") throw new RoomPluginHttpError(401, "identity_required");
      const format = requestedFormat();
      const runtime = access.runtime(actor, format === 2 ? await loadPluginScene(deps.storage, roomId) ?? null : undefined);
      if (route === "runtime") {
        let body: unknown;
        // A cold hash requires private I/O outside the transaction. Re-admit the entire snapshot afterwards.
        const missing: Array<() => Promise<void>> = [];
        const snapshotResponse = (prepare: boolean) => fenced(release => runtime.releaseSnapshot(snapshot => {
          if (prepare && format === 2 && snapshot.local) {
            for (const binding of snapshot.bindings) {
              if (!withPublicInputs && binding.descriptor?.capabilities.includes("data.public.read")) continue;
              if (!snapshot.local.has(binding.packageId) || clientHashes.has(binding.artifactSha256)) continue;
              missing.push(async () => {
                const reader = runtime.client!(binding.bindingId, binding.generation);
                await releasePackagePart(reader, deps.getBlobs, binding.packageId, 2, (part, pkg) => {
                  if (clientHashes.size >= ROOM_PLUGIN_STORAGE_LIMITS.cachedClientHashes) clientHashes.delete(clientHashes.keys().next().value!);
                  clientHashes.set(pkg.artifactSha256, part.clientPartSha256);
                });
              });
            }
            if (missing.length) return;
          }
          body = roomPluginRuntimeHttpDto(roomId, snapshot, format, clientHashes, withPublicInputs, withShared, withExternal);
          release();
        }, withShared, withExternal), () => send(200, body));
        await snapshotResponse(true);
        if (missing.length) {
          await Promise.allSettled(missing.map(read => read()));
          await snapshotResponse(false);
        }
      } else {
        const packageId = segment(packageRoute![1], "package");
        const deliver = (bytes: Uint8Array, value: { packageId: string; artifactSha256: string }): undefined => {
          response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.byteLength),
            "content-disposition": `attachment; filename="${value.packageId}.vrata-plugin.json"`,
            "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'; base-uri 'none'",
            "cross-origin-resource-policy": "same-origin", "cache-control": "no-store", "referrer-policy": "no-referrer",
            "x-artifact-sha256": value.artifactSha256, "etag": `"${value.artifactSha256}"`,
            "access-control-allow-origin": process.env.API_CORS_ORIGIN ?? "*" });
          response.end(Buffer.from(bytes)); released = true;
        };
        if (clientQuery) {
          if (!runtime.client) throw new RoomPluginAccessError("plugin_content_not_bound");
          const reader = runtime.client(clientQuery[1], Number(clientQuery[2]));
          await releasePackagePart(reader, deps.getBlobs, packageId, 2, (part, pkg) => deliver(part.bytes, { ...pkg, artifactSha256: part.clientPartSha256 }));
        } else await service.releaseContent(runtime, packageId, deliver);
      }
      return true;
    }
    const author = access.author(actor, { shared: withShared, external: withExternal });
    const actorId = await author.authorize(); // Guests fail before body validation, Acorn parsing or config/secret reads.
    const auditAction = (action: string) => {
      if (pageRoute && actorId) audit = { roomId, actorId, action };
    };
    const format = requestedFormat();
    const roomGeneration = () => withShared && isRoomStateRealtimeEnabled()
      ? deps.roomExecutionGeneration?.().catch(() => undefined) : undefined;
    const ack = async (status: number, body: unknown) => {
      // Ignore fresh library metadata: only the known own result may be acknowledged after live authorization.
      await fenced(release => author.releaseLibrary(() => { release(); }), () => send(status, body));
    };
    if (route === "packages" && request.method === "GET") {
      let body: unknown;
      const scene = format === 2 ? await loadPluginScene(deps.storage, roomId) : undefined;
      const generation = format === 2 ? await roomGeneration() : undefined;
      await fenced(release => author.releaseLibrary(library => { body = roomPluginLibraryHttpDto(library, format); release(); }, scene, generation), () => send(200, body));
    } else if (route === "packages" && request.method === "POST") {
      auditAction("upload");
      const bytes = await readRoomPluginRequestBytes(request, ROOM_PLUGIN_LIMITS.artifactBytes);
      const value = await service.savePackage(author, bytes, format);
      logMutation("recorded", value.version, value.artifactSha256);
      await ack(201, { package: roomPluginPackageHttpDto(value) });
    } else if (packageRoute && !packageRoute[2] && request.method === "DELETE") {
      auditAction("delete-package");
      const packageId = segment(packageRoute[1], "package");
      const value = await service.deletePackage(author, packageId, format);
      logMutation("deleted", value.version, value.artifactSha256);
      await ack(200, { deleted: true, packageId });
    } else if (bindingRoute && request.method === "PUT") {
      auditAction("save-binding");
      const pluginId = segment(bindingRoute[1], "plugin");
      const body = parseRoomPluginBindingHttpBody(await readRoomPluginRequestBytes(request, ROOM_PLUGIN_BINDING_HTTP_BYTES));
      const result = await author.putBinding(pluginId, body.input, body.expectedRevision,
        body.input.choice ? await loadPluginScene(deps.storage, roomId) : undefined,
        body.input.choice?.channels ? await roomGeneration() : undefined);
      logMutation("saved", body.input.version, body.input.artifactSha256);
      await ack(200, { ok: true, revision: result.revision });
    } else if (bindingRoute && request.method === "DELETE") {
      auditAction("delete-binding");
      const pluginId = segment(bindingRoute[1], "plugin");
      const expectedRevision = parseRoomPluginUnbindHttpBody(await readRoomPluginRequestBytes(request, 128));
      const result = await author.removeBinding(pluginId, expectedRevision, format);
      logMutation(result.previous ? "deleted" : "unchanged", result.previous?.version, result.previous?.artifactSha256);
      await ack(200, { ok: true, revision: result.revision });
    } else throw new RoomPluginHttpError(405, "plugin_method_not_allowed");
    return true;
  } catch (error) {
    // The parent owns global metrics/error handling for a COMMIT failure after synchronous release.
    if (released || response.headersSent || response.writableEnded) throw error;
    if (error instanceof RoomPluginRequestBodyError) {
      response.setHeader("connection", "close");
      response.once("finish", () => { request.destroy(); });
    }
    const failure = roomPluginHttpError(error);
    logMutation(failure.body.error);
    send(failure.status, failure.body);
    return true;
  }
}

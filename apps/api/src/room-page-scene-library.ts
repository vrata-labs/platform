import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";

import { inspectRoomSceneZip } from "@vrata/asset-pipeline";
import { MAX_ROOM_SCENE_LIBRARY_BYTES, MAX_ROOM_SCENE_ZIP_BYTES, ROOM_SCENE_HASH_PATTERN, ROOM_SCENE_VERSION_PATTERN,
  roomSceneHashFromManifestPath, type RoomSceneLibrary, type RoomSceneVersion } from "@vrata/shared-types";
import { referenceTemplateContract } from "@vrata/templates";
import sharp from "sharp";

import { json } from "./http-responses.js";
import { readBoundedUpload } from "./request-body.js";
import type { PageControlEffect } from "./room-page-controls.js";
import { privateSceneStatus, publishedPrivateScene, readSceneBinding } from "./room-page-scene-binding.js";
import { activeRoomSceneHash } from "./room-scene-files.js";
import { referenceSceneLocked } from "./room-template-policy.js";
import type { PrivateSceneVersion } from "./private-scene-release.js";
import type { RoomPageSource, RoomRecord } from "./storage-contracts.js";
import { canEditRoomPage } from "./storage-room-page-settings.js";
import { existingSceneUpload, type PersonalSceneStorageLimits, type StoredRoomSceneVersion } from "./storage-room-scene-library.js";

const MAX_PARALLEL_UPLOADS = 2;
const UPLOAD_TIMEOUT_MS = 90_000;
let uploads = 0;
const uploadingRooms = new Set<string>();
let publicPersonalUploads = 0;
export type SceneLibraryAuthority = <T>(write: boolean, effect: PageControlEffect<T>) => Promise<T | null>;

async function validateSceneImage(path: string, bytes: Buffer): Promise<void> {
  try {
    const source = sharp(bytes, { limitInputPixels: 16_000_000, failOn: "warning" });
    const { format, pages } = await source.metadata();
    const extension = extname(path).slice(1).toLowerCase();
    if (format !== (extension === "jpg" ? "jpeg" : extension) || (pages ?? 1) !== 1) throw new Error("invalid_image_format");
    await source.stats();
  } catch {
    throw new Error("invalid_room_scene_image");
  }
}

function libraryPolicy(roomId: string, page: RoomPageSource, room: RoomRecord | null) {
  const custom = room?.managed?.kind === "custom";
  const templateSurfaces = Boolean(room?.templateSnapshot.assetLock);
  return { custom, templateSurfaces, uploadAllowed: !!room && !referenceSceneLocked(room)
    && canEditRoomPage(roomId, page) && (!page.managed || custom) };
}

function isPersonalReferenceRoom(room: RoomRecord): boolean {
  return room.roomType === "personal" && !room.managed && !!referenceTemplateContract(room.templateSnapshot);
}

function storageLimit(variable: string, defaultBytes: number): number {
  const configured = process.env[variable]?.trim();
  const limit = configured ? Number(configured) : defaultBytes;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("invalid_personal_scene_storage_limit");
  return limit;
}

function personalSceneStorageLimits(room: RoomRecord): PersonalSceneStorageLimits | undefined {
  if (!isPersonalReferenceRoom(room)) return undefined;
  const installation = storageLimit("ROOM_PERSONAL_SCENE_STORAGE_BYTES", MAX_ROOM_SCENE_LIBRARY_BYTES);
  const publicRooms = storageLimit("ROOM_PUBLIC_PERSONAL_SCENE_STORAGE_BYTES", Math.floor(installation / 2));
  if (publicRooms > installation) throw new Error("invalid_personal_scene_storage_limit");
  return {
    publicRooms,
    tenantRooms: installation - publicRooms,
    tenant: storageLimit("ROOM_PERSONAL_SCENE_TENANT_STORAGE_BYTES", 3 * MAX_ROOM_SCENE_ZIP_BYTES),
    room: storageLimit("ROOM_PERSONAL_SCENE_ROOM_STORAGE_BYTES", 2 * MAX_ROOM_SCENE_ZIP_BYTES)
  };
}

function publicVersion(item: StoredRoomSceneVersion, room: RoomRecord, active: PrivateSceneVersion | null): RoomSceneVersion {
  return { ...item, status: privateSceneStatus(room, active, item) };
}

export async function serveRoomSceneLibrary(request: IncomingMessage, response: ServerResponse, url: URL, roomId: string,
  authorize: SceneLibraryAuthority,
  logEvent: (event: Record<string, unknown>) => void): Promise<void> {
  if (request.method === "DELETE") {
    const hash = url.searchParams.get("archiveSha256");
    const revision = url.searchParams.get("expectedRevision");
    if (url.searchParams.size !== 2 || !hash || !ROOM_SCENE_HASH_PATTERN.test(hash)
      || !revision || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(revision)) {
      return json(response, 400, { error: "invalid_room_scene_version" });
    }
    const result = await authorize(true, async (storage, page, actor, assertCurrent) => {
      const room = await storage.getRoom(roomId);
      assertCurrent();
      if (!room || room.managed || !libraryPolicy(roomId, page, room).uploadAllowed) return { status: 403 } as const;
      if (hash === activeRoomSceneHash(room) || hash === roomSceneHashFromManifestPath(roomId, room.originalScene?.url)) {
        return { status: 409 } as const;
      }
      if (revision !== await storage.roomSceneRevision(roomId)
        && (await storage.listRoomSceneVersions(roomId, page.tenantId)).some(item => item.archiveSha256 === hash)) {
        return { status: 409, conflict: true } as const;
      }
      assertCurrent();
      const removed = await storage.deleteRoomSceneVersion(roomId, page.tenantId, hash);
      if (removed === null) return { status: 409 } as const;
      await storage.recordPageChange(roomId, "scene-version", removed ? "updated" : "unchanged");
      return { status: 204, removed, actorId: "proof" in actor ? actor.proof.identityId : actor.accountSubject } as const;
    });
    if (!result) return;
    if (result.status === 403) return json(response, 403, { error: "room_scene_delete_forbidden" });
    if (result.status === 409) return json(response, 409, {
      error: "conflict" in result ? "room_scene_binding_conflict" : "room_scene_version_in_use"
    });
    logEvent({ service: "api", event: "room_scene_version_delete", roomId, actorId: result.actorId, archiveSha256: hash,
      result: result.removed ? "removed" : "unchanged" });
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }
  const access = await authorize(false, async (storage, page, _actor, assertCurrent) => {
    const room = await storage.getRoom(roomId);
    if (!room) return null;
    const policy = libraryPolicy(roomId, page, room);
    const items = await storage.listRoomSceneVersions(roomId, page.tenantId);
    if (request.method === "GET") {
      const { binding, catalog, privateScene } = await readSceneBinding(storage, page, room, items);
      const result: RoomSceneLibrary = {
        uploadAllowed: policy.uploadAllowed,
        ...(policy.uploadAllowed && !room.managed ? { canDeleteUnused: true } : {}),
        items: items.map(item => publicVersion(item, room, privateScene)), binding, catalog
      };
      assertCurrent();
      json(response, 200, result);
      return null;
    }
    const publicPersonal = policy.uploadAllowed && isPersonalReferenceRoom(room)
      && !await storage.usesPersonalSceneTenantQuota(roomId, page.tenantId);
    assertCurrent();
    return { ...policy, items, tenantId: page.tenantId, publicPersonal };
  });
  if (!access) return;
  const reject = (status: number, error: string) => {
    if (!request.complete) response.setHeader("connection", "close");
    json(response, status, { error });
  };
  if (!access.uploadAllowed) return reject(403, "room_scene_upload_forbidden");
  const version = url.searchParams.get("version");
  if (url.searchParams.size !== 1 || !version || !ROOM_SCENE_VERSION_PATTERN.test(version)) {
    return reject(400, "invalid_room_scene_version");
  }
  if (!["application/zip", "application/x-zip-compressed"].includes(request.headers["content-type"] ?? "")) {
    return reject(415, "expected_room_scene_zip");
  }
  if (Number(request.headers["content-length"]) > MAX_ROOM_SCENE_ZIP_BYTES) return reject(413, "room_scene_zip_too_large");
  // Keep one of the replica's slots available to rooms outside the public personal pool.
  if (uploads >= MAX_PARALLEL_UPLOADS || uploadingRooms.has(roomId)
    || access.publicPersonal && publicPersonalUploads >= MAX_PARALLEL_UPLOADS - 1) {
    return reject(503, "room_scene_upload_busy");
  }
  uploads++;
  uploadingRooms.add(roomId);
  if (access.publicPersonal) publicPersonalUploads++;
  try {
    const archive = await readBoundedUpload(request, MAX_ROOM_SCENE_ZIP_BYTES, UPLOAD_TIMEOUT_MS, status =>
      new RoomSceneUploadError(status));
    const item = { version, archiveSha256: createHash("sha256").update(archive).digest("hex"), sizeBytes: archive.length };
    const finishUpload = (validatedWarnings: string[] | undefined) => authorize(true, async (storage, page, actor, assertCurrent) => {
      const room = await storage.getRoom(roomId);
      const policy = libraryPolicy(roomId, page, room);
      assertCurrent();
      if (!room || !policy.uploadAllowed || page.tenantId !== access.tenantId || policy.custom !== access.custom
        || policy.templateSurfaces !== access.templateSurfaces) return null;
      const outcome = validatedWarnings === undefined
        ? existingSceneUpload(await storage.listRoomSceneVersions(roomId, page.tenantId), item)
        : await storage.saveRoomSceneVersion(roomId, page.tenantId, { ...item, warnings: validatedWarnings }, archive, assertCurrent, personalSceneStorageLimits(room));
      if (!outcome) return "validate" as const;
      const version = "version" in outcome ? publicVersion(outcome.version, room, await publishedPrivateScene(storage, room)) : null;
      await storage.recordPageChange(roomId, "scene-version", outcome.kind === "created" ? "updated"
        : outcome.kind === "conflict" ? "conflict" : outcome.kind === "quota" ? "rejected" : "unchanged");
      return { outcome, version, actorId: "proof" in actor ? actor.proof.identityId : actor.accountSubject };
    });
    // A concurrent delete can make an apparent repeat, conflict or quota rejection saveable.
    // If so, release the lock for ZIP validation and recheck authority and storage on save.
    let result = existingSceneUpload(access.items, item) ? await finishUpload(undefined) : "validate";
    if (result === "validate") {
      const issues = await inspectRoomSceneZip(archive, access.custom, validateSceneImage, access.templateSurfaces);
      const errors = issues.filter(entry => entry.severity === "error");
      if (errors.length > 0) {
        return json(response, 422, { error: "room_scene_validation_failed", issues: [...new Set(errors.map(entry => entry.code))].slice(0, 20) });
      }
      const warnings = [...new Set(issues.map(entry => entry.code))].slice(0, 20);
      result = await finishUpload(warnings);
    }
    if (!result || result === "validate") return;
    const { outcome, actorId } = result;
    logEvent({ service: "api", event: "room_scene_version_upload", roomId, actorId, version, result: outcome.kind });
    if (outcome.kind === "conflict") return reject(409, "room_scene_version_conflict");
    if (outcome.kind === "quota") return reject(409, "room_scene_library_full");
    json(response, outcome.kind === "created" ? 201 : 200, result.version);
  } catch (error) {
    if (!(error instanceof RoomSceneUploadError)) throw error;
    if (!response.destroyed) reject(error.status, error.status === 413 ? "room_scene_zip_too_large"
      : error.status === 408 ? "room_scene_upload_timeout" : "incomplete_room_scene_upload");
  } finally {
    uploads--;
    uploadingRooms.delete(roomId);
    if (access.publicPersonal) publicPersonalUploads--;
  }
}

class RoomSceneUploadError extends Error {
  constructor(readonly status: 400 | 408 | 413) { super("room_scene_upload_failed"); }
}

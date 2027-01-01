import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { catalogSceneModelPath, isCatalogSceneModel, readRoomSceneFile } from "@vrata/asset-pipeline";
import {
  assertTemplateSceneSurfaces, parseSceneBundleManifest, ROOM_SCENE_HASH_PATTERN, ROOM_SCENE_VERSION_PATTERN, roomSceneHashFromManifestPath, roomSceneManifestPath,
  type ActiveRoomScene, type ChangeRoomScene, type RoomSceneBinding, type RoomSceneChoice, type RoomSceneVersion, type RoomTemplateAssetLock
} from "@vrata/shared-types";
import { referenceTemplateContract } from "@vrata/templates";

import { json } from "./http-responses.js";
import {
  matchesPrivateSceneRelease, preparePrivateScene, privateSceneApproval, privateSceneStore, readPrivateSceneFile,
  type PrivateSceneApproval, type PrivateSceneVersion
} from "./private-scene-release.js";
import { parseBody } from "./request-body.js";
import type { PageControlStorage } from "./room-page-controls.js";
import type { SceneLibraryAuthority } from "./room-page-scene-library.js";
import { activeRoomSceneHash, readVerifiedSceneArchive } from "./room-scene-files.js";
import { referenceSceneLocked } from "./room-template-policy.js";
import { fetchSceneManifest, resolveSceneMediaSurfaceUrl } from "./scene-media-surfaces.js";
import type { SceneBundleRecord } from "./scene-bundle-storage.js";
import type { RoomPageSource, RoomRecord, Storage } from "./storage-contracts.js";
import { canEditRoomPage } from "./storage-room-page-settings.js";
import type { StoredRoomSceneVersion } from "./storage-room-scene-library.js";

function catalogChoice({ bundleId, version }: SceneBundleRecord): Extract<RoomSceneChoice, { source: "catalog" }> {
  return { source: "catalog", bundleId, version };
}

function matchingApproval(room: RoomRecord, active: PrivateSceneVersion | null,
  item: StoredRoomSceneVersion): PrivateSceneApproval | null {
  const approval = privateSceneApproval();
  return active && approval?.roomId === room.roomId && approval.ownerSubject === room.managed?.ownerSubject &&
    matchesPrivateSceneRelease(approval, { ...item, tenantId: room.tenantId, bundleId: active.bundleId }) ? approval : null;
}

function isPrivateSceneItem(active: PrivateSceneVersion | null, item: StoredRoomSceneVersion): boolean {
  return active?.archiveSha256 === item.archiveSha256 && active.version === item.version;
}

export function privateSceneStatus(room: RoomRecord, active: PrivateSceneVersion | null,
  item: StoredRoomSceneVersion): RoomSceneVersion["status"] {
  if (room.managed?.kind !== "custom") return "validated";
  if (isPrivateSceneItem(active, item)) return "connected";
  return matchingApproval(room, active, item) ? "approved" : "pending-approval";
}

export async function publishedPrivateScene(storage: PageControlStorage, room: RoomRecord) {
  const id = room.managed?.publishedVersionId;
  return room.managed?.kind === "custom" && id ? storage.getPrivateSceneVersion(room.tenantId, id) : null;
}

function selectedRoomScene(room: RoomRecord, catalog: SceneBundleRecord[]): ActiveRoomScene {
  const hash = activeRoomSceneHash(room);
  if (hash) return { source: "library", archiveSha256: hash };
  const boundCatalog = catalog.find(item => item.publicUrl === room.sceneBundleUrl);
  if (boundCatalog) return catalogChoice(boundCatalog);
  return room.sceneBundleUrl || room.managed?.publishedVersionId ? { source: "legacy" } : null;
}

function originalSceneOption(room: RoomRecord): Pick<RoomSceneBinding, "canRestoreOriginal" | "originalArchiveSha256"> {
  if (!room.originalScene && !room.referenceSceneArchiveUrl) return {};
  const hash = roomSceneHashFromManifestPath(room.roomId, room.originalScene?.url);
  return { canRestoreOriginal: true, ...(hash ? { originalArchiveSha256: hash } : {}) };
}

export async function readSceneBinding(storage: PageControlStorage, page: RoomPageSource, room: RoomRecord,
  items?: StoredRoomSceneVersion[]) {
  const custom = room.managed?.kind === "custom";
  const privateScene = await publishedPrivateScene(storage, room);
  const privateItems = custom ? items ?? await storage.listRoomSceneVersions(room.roomId, room.tenantId) : [];
  const restriction: RoomSceneBinding["restriction"] = referenceSceneLocked(room) ? "reference-template"
    : custom && (!privateScene || room.managed?.status !== "active") ? "room-unavailable"
    : page.managed && !custom ? "managed"
    : !canEditRoomPage(room.roomId, page) ? "room-unavailable" : null;
  const catalog = restriction || custom || referenceTemplateContract(room.templateSnapshot) ? [] : await storage.listSceneBundles(true);
  const urlCounts = new Map<string, number>();
  for (const item of catalog) urlCounts.set(item.publicUrl, (urlCounts.get(item.publicUrl) ?? 0) + 1);
  const identifiable = catalog.filter(item => urlCounts.get(item.publicUrl) === 1);
  const privateHash = privateItems.find(item => isPrivateSceneItem(privateScene, item))?.archiveSha256;
  return {
    binding: {
      revision: await storage.roomSceneRevision(room.roomId),
      active: privateHash ? { source: "library" as const, archiveSha256: privateHash } : selectedRoomScene(room, identifiable),
      restriction,
      ...(!restriction ? originalSceneOption(room) : {})
    },
    catalog: identifiable.filter(item => item.status !== "cleanup-ready").map(catalogChoice),
    records: identifiable, allCatalog: catalog, privateScene, privateItems
  };
}

function record(input: unknown): Record<string, unknown> | null {
  return typeof input === "object" && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function choice(input: unknown): RoomSceneChoice | null {
  const value = record(input);
  if (value?.source === "library" && Object.keys(value).length === 2
    && typeof value.archiveSha256 === "string" && ROOM_SCENE_HASH_PATTERN.test(value.archiveSha256)) {
    return { source: "library", archiveSha256: value.archiveSha256 };
  }
  if (value?.source === "catalog" && Object.keys(value).length === 3 && typeof value.bundleId === "string"
    && ROOM_SCENE_VERSION_PATTERN.test(value.bundleId) && typeof value.version === "string" && ROOM_SCENE_VERSION_PATTERN.test(value.version)) {
    return { source: "catalog", bundleId: value.bundleId, version: value.version };
  }
  return null;
}

function change(input: unknown): ChangeRoomScene | null {
  const value = record(input);
  if (!value || Object.keys(value).length !== 3 || typeof value.expectedRevision !== "string"
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.expectedRevision)) return null;
  const expected = record(value.expectedActive);
  const selection = record(value.target);
  const target = selection?.source === "original" && Object.keys(selection).length === 1
    ? { source: "original" } as const : choice(selection);
  const expectedActive = expected?.source === "legacy" && Object.keys(expected).length === 1 ? { source: "legacy" } as const
    : choice(value.expectedActive);
  if (!target || (!expectedActive && value.expectedActive !== null)) return null;
  return { expectedRevision: value.expectedRevision, expectedActive, target };
}

function selectedCatalog(records: SceneBundleRecord[], choice: Extract<RoomSceneChoice, { source: "catalog" }>) {
  return records.find(item => item.bundleId === choice.bundleId && item.version === choice.version && item.status !== "cleanup-ready");
}

const MAX_CATALOG_MODEL_BYTES = 128 * 1024 * 1024;
// One large archive or remote model check per replica, outside the room lock.
const SCENE_CHECK_RETRY_AFTER_SECONDS = 5;
let checkingStoredScene = false;

type SceneCheck = { status: "readable"; mediaSurfaces?: unknown[] } | { status: "unavailable" };

async function fetchStoredSceneFile(url: URL, signal: AbortSignal, allowed?: (target: URL) => boolean): Promise<Response> {
  if (url.protocol === "data:" && (!allowed || allowed(url))) return fetch(url, { signal });
  const origin = url.origin;
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin || url.username || url.password
      || (allowed && !allowed(url))) break;
    const response = await fetch(url, { redirect: "manual", signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) break;
    url = new URL(location, url);
  }
  throw new Error("invalid_scene_redirect");
}

async function checkStoredScene(request: IncomingMessage, storedUrl: string, verifyModel: boolean,
  lock?: RoomTemplateAssetLock, legacy = false): Promise<SceneCheck> {
  const url = resolveSceneMediaSurfaceUrl(storedUrl, `http://127.0.0.1:${request.socket.localPort}`);
  if (!(url instanceof URL) || (!legacy && url.protocol === "data:") || url.username || url.password) return { status: "unavailable" };
  try {
    const deadline = AbortSignal.timeout(15_000);
    const read = await fetchSceneManifest(url, (_input, options) =>
      fetchStoredSceneFile(url, options?.signal ? AbortSignal.any([deadline, options.signal]) : deadline), lock?.sceneManifest.sha256);
    if (read.kind !== "loaded") return { status: "unavailable" };
    const manifest = parseSceneBundleManifest(read.manifest, !!lock);
    const checked: SceneCheck = { status: "readable", mediaSurfaces: Array.isArray(read.manifest.mediaSurfaces) ? read.manifest.mediaSurfaces : undefined };
    if (!verifyModel) return checked;
    const path = lock || legacy ? manifest.glbPath : catalogSceneModelPath(read.manifest);
    if (!path) return { status: "unavailable" };
    const assetUrl = new URL(path, read.url);
    const inline = legacy && assetUrl.protocol === "data:";
    if (!inline && !/\.(?:glb|gltf|fbx)$/i.test(assetUrl.pathname)) return { status: "unavailable" };
    const base = legacy ? null : new URL("./", read.url).href;
    const modelBudget = { bytes: lock?.sceneAsset.sizeBytes ?? MAX_CATALOG_MODEL_BYTES, files: 64 };
    const allowed = (target: URL) => inline ? target.protocol === "data:"
      : target.origin === read.url.origin && (!base || target.href.startsWith(base) && !/[?#]/.test(target.href));
    const readAsset = async (target: URL, budget: typeof modelBudget) => {
      if (budget.files-- <= 0) throw new Error("invalid_catalog_resource");
      const asset = await fetchStoredSceneFile(target, deadline, allowed);
      if (asset.status !== 200 || !asset.body || Number(asset.headers.get("content-length")) > budget.bytes) {
        await asset.body?.cancel();
        throw new Error("catalog_resource_unavailable");
      }
      const reader = asset.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          size += chunk.value.byteLength;
          budget.bytes -= chunk.value.byteLength;
          if (budget.bytes < 0) {
            await reader.cancel();
            throw new Error("catalog_resource_too_large");
          }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      return { bytes: Buffer.concat(chunks, size), url: asset.url || target.href };
    };
    const model = await readAsset(assetUrl, modelBudget);
    const inlineGlb = inline && model.bytes.subarray(0, 4).toString("ascii") === "glTF";
    const modelPath = inlineGlb ? "scene.glb" : inline ? "scene.gltf" : assetUrl.pathname;
    if (lock) {
      return createHash("sha256").update(model.bytes).digest("hex") === lock.sceneAsset.sha256
        ? checked : { status: "unavailable" };
    }
    const relocatedGltf = !inline && /\.gltf$/i.test(modelPath)
      && new URL("./", model.url).href !== new URL("./", assetUrl).href;
    const validate = (resourceBase: string) => {
      // Count the model in each attempt without carrying over the other base's dependencies.
      const budget = { ...modelBudget };
      return isCatalogSceneModel(modelPath, model.bytes,
        async uri => (await readAsset(new URL(uri, resourceBase), budget)).bytes, read.manifest);
    };
    // Older browser loaders resolved dependencies relative to the requested glTF URL.
    const valid = await validate(relocatedGltf ? model.url : assetUrl.href)
      || (relocatedGltf && await validate(assetUrl.href));
    return valid ? checked : { status: "unavailable" };
  } catch { return { status: "unavailable" }; }
}

class PrivateSceneConflict extends Error {}

async function prepareRoomPrivateScene(approval: PrivateSceneApproval, archive: Buffer) {
  const store = privateSceneStore();
  const version = await preparePrivateScene(approval, archive, randomUUID(), store);
  // Verify the exact bytes that the protected runtime route will read before changing the room.
  for (const file of version.files) await readPrivateSceneFile(version, file, store);
  return version;
}

export async function bindRoomScene(request: IncomingMessage, response: ServerResponse, url: URL, roomId: string,
  store: Storage, authorize: SceneLibraryAuthority, logEvent: (event: Record<string, unknown>) => void): Promise<void> {
  const command = url.search === "" && request.headers["content-type"]?.split(";", 1)[0]?.trim() === "application/json"
    ? change(await parseBody<unknown>(request).catch(() => null)) : null;
  if (!command) return json(response, 400, { error: "invalid_room_scene_binding" });
  const { target, expectedActive, expectedRevision } = command;
  const sameBinding = (binding: RoomSceneBinding) =>
    binding.revision === expectedRevision && JSON.stringify(binding.active) === JSON.stringify(expectedActive);
  const denied = (status: number, error: string) => ({ status, error });
  const notApproved = () => denied(403, "room_scene_approval_required");
  const reject = async ({ status, error }: ReturnType<typeof denied>) => {
    const recorded = await authorize(true, async (storage, _page, _actor, assertCurrent) => {
      assertCurrent();
      await storage.recordPageChange(roomId, "scene-binding", status === 409 ? "conflict" : "rejected");
      return true;
    });
    if (recorded) json(response, status, { error });
  };

  const selection = await authorize(false, async (storage, page, _actor, assertCurrent) => {
    const room = await storage.getRoom(roomId);
    if (!room) return null;
    const { binding, records, allCatalog, privateScene, privateItems } = await readSceneBinding(storage, page, room);
    assertCurrent();
    if (binding.restriction) return denied(403, "room_scene_binding_forbidden");
    if (!sameBinding(binding)) return denied(409, "room_scene_binding_conflict");
    const item = target.source === "library" ? privateItems.find(item => item.archiveSha256 === target.archiveSha256) : undefined;
    const approval = item && matchingApproval(room, privateScene, item);
    if (privateScene && !approval) return notApproved();
    if (target.source === "catalog") {
      const catalog = selectedCatalog(records, target);
      if (!catalog) return denied(422, "room_scene_version_unavailable");
      return { room, catalog, approval, nextUrl: catalog.publicUrl };
    }
    const originalUrl = target.source === "original" ? room.originalScene?.url : null;
    const originals = originalUrl ? allCatalog.filter(item => item.publicUrl === originalUrl) : [];
    const catalog = originals.find(item => item.status !== "cleanup-ready");
    if (originals.length && !catalog) return denied(422, "room_scene_version_unavailable");
    return { room, catalog, approval,
      nextUrl: target.source === "library" ? roomSceneManifestPath(roomId, target.archiveSha256) : null };
  });
  if (!selection) return;
  if ("error" in selection) return reject(selection);
  const { room, catalog, approval, nextUrl } = selection;
  const template = referenceTemplateContract(room.templateSnapshot);
  const originalUrl = target.source === "original"
    ? template && room.referenceSceneArchiveUrl ? room.sceneBundleUrl : room.originalScene?.url
    : undefined;
  // Read bytes outside the authority lock; the write phase reacquires the lock and compares both preconditions.
  const archiveHash = target.source === "original"
    ? roomSceneHashFromManifestPath(roomId, originalUrl)
    : target.source === "library" ? target.archiveSha256 : null;
  const modelUrl = catalog?.publicUrl ?? (archiveHash ? undefined : originalUrl);
  // The first choice in a retained room must not save an original that this API cannot restore.
  const firstOriginalUrl = target.source !== "original" && !template && !room.managed && !room.originalScene
    && room.sceneBundleUrl !== nextUrl ? room.sceneBundleUrl : undefined;
  const firstOriginalHash = roomSceneHashFromManifestPath(roomId, firstOriginalUrl);
  let templateMediaSurfaces: unknown[] | undefined;
  let prepared: PrivateSceneVersion | null = null;
  if (archiveHash || modelUrl || firstOriginalUrl) {
    if (checkingStoredScene) {
      // A busy check does not change the last outcome shown in the monitor.
      response.setHeader("retry-after", String(SCENE_CHECK_RETRY_AFTER_SECONDS));
      return json(response, 503, { error: "room_scene_check_busy" });
    }
    checkingStoredScene = true;
    try {
      const archive = archiveHash ? await readVerifiedSceneArchive(store, room, archiveHash) : null;
      const manifest = archive && readRoomSceneFile(archive, "scene.json");
      if (archiveHash && !manifest) {
        return reject(denied(422, "room_scene_version_unavailable"));
      }
      if (manifest) {
        try {
          const scene = parseSceneBundleManifest(JSON.parse(manifest.toString("utf8")), !!template);
          if (template && !approval) {
            const { mediaSurfaces } = scene;
            // A declared replacement plane must match the room-wide media policy.
            if (mediaSurfaces !== undefined) assertTemplateSceneSurfaces(template.defaults.surfaces, mediaSurfaces, true);
            else if (room.referenceSceneSurfaces) templateMediaSurfaces = room.referenceSceneSurfaces;
            else {
              if (!room.sceneBundleUrl) return reject(denied(503, "room_scene_unavailable"));
              const check = await checkStoredScene(request, room.sceneBundleUrl, false, template.assetLock);
              if (check.status !== "readable") return reject(denied(503, "room_scene_unavailable"));
              assertTemplateSceneSurfaces(template.defaults.surfaces, check.mediaSurfaces as Parameters<typeof assertTemplateSceneSurfaces>[1]);
              templateMediaSurfaces = check.mediaSurfaces;
            }
          }
        } catch { return reject(denied(422, "room_scene_version_unavailable")); }
      }
      if (firstOriginalHash) {
        const saved = await readVerifiedSceneArchive(store, room, firstOriginalHash);
        const savedManifest = saved && readRoomSceneFile(saved, "scene.json");
        try {
          if (!savedManifest) return reject(denied(503, "room_scene_unavailable"));
          parseSceneBundleManifest(JSON.parse(savedManifest.toString("utf8")));
        } catch { return reject(denied(503, "room_scene_unavailable")); }
      } else if (firstOriginalUrl &&
          (await checkStoredScene(request, firstOriginalUrl, true, undefined, true)).status !== "readable") {
        return reject(denied(503, "room_scene_unavailable"));
      }
      if (modelUrl) {
        const check = await checkStoredScene(request, modelUrl, true, template?.assetLock, target.source === "original");
        if (check.status !== "readable") return reject(denied(503, "room_scene_unavailable"));
      }
      if (approval && archive) prepared = await prepareRoomPrivateScene(approval, archive).catch(() => null);
      if (approval && !prepared) return reject(denied(503, "room_scene_unavailable"));
    } finally { checkingStoredScene = false; }
  }
  const outcome = await authorize(true, async (storage, page, actor, assertCurrent) => {
    const current = await storage.getRoom(roomId);
    if (!current) return null;
    const { binding, records, privateScene, privateItems } = await readSceneBinding(storage, page, current);
    assertCurrent();
    if (binding.restriction) return denied(403, "room_scene_binding_forbidden");
    if (!sameBinding(binding) || room.tenantId !== current.tenantId) return denied(409, "room_scene_binding_conflict");
    const actorId = "proof" in actor ? actor.proof.identityId : actor.accountSubject;
    if (privateScene && prepared) {
      const item = privateItems.find(item => item.archiveSha256 === prepared.archiveSha256);
      if (!item) return notApproved();
      const currentApproval = matchingApproval(current, privateScene, item);
      if (!currentApproval || !matchesPrivateSceneRelease(currentApproval, prepared)) return notApproved();
      if (isPrivateSceneItem(privateScene, item)) {
        await storage.recordPageChange(roomId, "scene-binding", "unchanged");
        return { binding, actorId, changed: false };
      }
      const version = await storage.registerPrivateSceneVersion(prepared);
      assertCurrent();
      if (!version || !matchesPrivateSceneRelease(currentApproval, version) ||
          !await storage.publishPrivateScene(roomId, version.bundleVersionId, privateScene.bundleVersionId, randomUUID())) {
        // A failed publish must roll back a new version registration with the binding update.
        throw new PrivateSceneConflict();
      }
      await storage.recordPageChange(roomId, "scene-binding", "updated");
      return { binding: { ...binding, active: { source: "library" as const, archiveSha256: prepared.archiveSha256 },
        revision: await storage.roomSceneRevision(roomId) }, actorId, changed: true };
    }
    if (privateScene || prepared) return denied(409, "room_scene_binding_conflict");
    if (catalog) {
      const choice = catalogChoice(catalog);
      const selected = selectedCatalog(await storage.listSceneBundleVersions(catalog.bundleId, catalog.version), choice);
      if ((target.source === "catalog" && !selectedCatalog(records, choice)) || !selected
        || selected.publicUrl !== catalog.publicUrl || selected.checksum !== catalog.checksum) {
        return denied(409, "room_scene_binding_conflict");
      }
    }
    const updated = await storage.setRoomSceneBundleUrl(current.tenantId, roomId, nextUrl, {
      revision: expectedRevision, assertCurrent, templateMediaSurfaces
    });
    if (!updated) return denied(409, "room_scene_binding_conflict");
    const revision = await storage.roomSceneRevision(roomId);
    const changed = revision !== binding.revision;
    await storage.recordPageChange(roomId, "scene-binding", changed ? "updated" : "unchanged");
    const nextBinding: RoomSceneBinding = {
      revision, active: selectedRoomScene(updated, records), restriction: null,
      ...originalSceneOption(updated)
    };
    return { binding: nextBinding, actorId, changed };
  }).catch(error => {
    if (error instanceof PrivateSceneConflict || (prepared && error?.code === "23505")) {
      return denied(409, "room_scene_binding_conflict");
    }
    throw error;
  });
  if (!outcome) return;
  if ("error" in outcome) return reject(outcome);
  logEvent({ service: "api", event: "room_scene_binding", roomId, actorId: outcome.actorId, target,
    result: outcome.changed ? "updated" : "unchanged" });
  json(response, 200, outcome.binding);
}

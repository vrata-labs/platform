import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeSceneBundleRelativePath, readRoomSceneFile } from "@vrata/asset-pipeline";
import {
  ROOM_SCENE_HASH_PATTERN, ROOM_SCENE_VERSION_PATTERN, roomSceneManifestPath,
  type ActiveRoomScene, type ChangeRoomScene, type RoomSceneBinding, type RoomSceneChoice
} from "@vrata/shared-types";
import { referenceTemplateContract } from "@vrata/templates";

import { json } from "./http-responses.js";
import { parseBody } from "./request-body.js";
import type { PageControlStorage } from "./room-page-controls.js";
import type { SceneLibraryAuthority } from "./room-page-scene-library.js";
import { activeRoomSceneHash, readVerifiedSceneArchive } from "./room-scene-files.js";
import { fetchSceneManifest, resolveSceneMediaSurfaceUrl } from "./scene-media-surfaces.js";
import type { SceneBundleRecord } from "./scene-bundle-storage.js";
import type { RoomPageSource, RoomRecord, Storage } from "./storage-contracts.js";
import { canEditRoomPage } from "./storage-room-page-settings.js";

function catalogChoice({ bundleId, version }: SceneBundleRecord): Extract<RoomSceneChoice, { source: "catalog" }> {
  return { source: "catalog", bundleId, version };
}

export async function readSceneBinding(storage: PageControlStorage, page: RoomPageSource, room: RoomRecord) {
  const restriction: RoomSceneBinding["restriction"] = referenceTemplateContract(room.templateSnapshot) ? "reference-template"
    : page.managed ? "managed"
    : !canEditRoomPage(room.roomId, page) ? "room-unavailable" : null;
  const catalog = restriction ? [] : await storage.listSceneBundles(true);
  const urlCounts = new Map<string, number>();
  for (const item of catalog) urlCounts.set(item.publicUrl, (urlCounts.get(item.publicUrl) ?? 0) + 1);
  const identifiable = catalog.filter(item => urlCounts.get(item.publicUrl) === 1);
  const boundCatalog = identifiable.find(item => item.publicUrl === room.sceneBundleUrl);
  const hash = activeRoomSceneHash(room);
  const active: ActiveRoomScene = hash ? { source: "library", archiveSha256: hash }
    : boundCatalog ? catalogChoice(boundCatalog)
    : room.sceneBundleUrl || room.managed?.publishedVersionId ? { source: "legacy" } : null;
  return {
    binding: { revision: await storage.roomSceneRevision(room.roomId), active, restriction },
    catalog: identifiable.filter(item => item.status !== "cleanup-ready").map(catalogChoice),
    records: identifiable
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
  const target = choice(value.target);
  const expectedActive = expected?.source === "legacy" && Object.keys(expected).length === 1 ? { source: "legacy" } as const
    : choice(value.expectedActive);
  if (!target || (!expectedActive && value.expectedActive !== null)) return null;
  return { expectedRevision: value.expectedRevision, expectedActive, target };
}

function selectedCatalog(records: SceneBundleRecord[], choice: Extract<RoomSceneChoice, { source: "catalog" }>) {
  return records.find(item => item.bundleId === choice.bundleId && item.version === choice.version && item.status !== "cleanup-ready");
}

async function catalogReadable(request: IncomingMessage, entry: SceneBundleRecord): Promise<boolean> {
  const url = resolveSceneMediaSurfaceUrl(entry.publicUrl, `http://127.0.0.1:${request.socket.localPort}`);
  if (!(url instanceof URL) || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
  const read = await fetchSceneManifest(url, (input, options) => fetch(input, { ...options, redirect: "error" }));
  if (read.kind !== "loaded" || typeof read.manifest.glbPath !== "string") return false;
  const path = normalizeSceneBundleRelativePath(read.manifest.glbPath);
  if (!path || !/\.(glb|gltf|fbx)$/i.test(path)) return false;
  const base = new URL("./", url).href;
  try {
    const assetUrl = new URL(path, base);
    if (!assetUrl.href.startsWith(base) || assetUrl.search || assetUrl.hash) return false;
    const asset = await fetch(assetUrl, {
      headers: { range: "bytes=0-0" }, redirect: "error", signal: AbortSignal.timeout(2000)
    });
    await asset.body?.cancel();
    return asset.status === 200 || asset.status === 206;
  } catch { return false; }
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

  const selection = await authorize(false, async (storage, page, _actor, assertCurrent) => {
    const room = await storage.getRoom(roomId);
    if (!room) return null;
    const { binding, records } = await readSceneBinding(storage, page, room);
    assertCurrent();
    if (binding.restriction) return denied(403, "room_scene_binding_forbidden");
    if (!sameBinding(binding)) return denied(409, "room_scene_binding_conflict");
    const catalog = target.source === "catalog" ? selectedCatalog(records, target) : undefined;
    if (target.source === "catalog" && !catalog) return denied(422, "room_scene_version_unavailable");
    return { room, catalog };
  });
  if (!selection) return;
  if ("error" in selection) return json(response, selection.status, { error: selection.error });
  const { room, catalog } = selection;
  // Read bytes outside the authority lock; the write phase reacquires the lock and compares both preconditions.
  const archive = target.source === "library" ? await readVerifiedSceneArchive(store, room, target.archiveSha256) : null;
  if (target.source === "library" && (!archive || !readRoomSceneFile(archive, "scene.json"))) {
    return json(response, 422, { error: "room_scene_version_unavailable" });
  }
  if (catalog && !await catalogReadable(request, catalog)) return json(response, 503, { error: "room_scene_unavailable" });
  const nextUrl = target.source === "library" ? roomSceneManifestPath(roomId, target.archiveSha256) : catalog!.publicUrl;
  const outcome = await authorize(true, async (storage, page, actor, assertCurrent) => {
    const current = await storage.getRoom(roomId);
    if (!current) return null;
    const { binding, records } = await readSceneBinding(storage, page, current);
    assertCurrent();
    if (binding.restriction) return denied(403, "room_scene_binding_forbidden");
    if (!sameBinding(binding) || room.tenantId !== current.tenantId) return denied(409, "room_scene_binding_conflict");
    if (target.source === "catalog") {
      const selected = selectedCatalog(await storage.listSceneBundleVersions(target.bundleId, target.version), target);
      if (!selectedCatalog(records, target) || !selected || selected.publicUrl !== nextUrl || selected.checksum !== catalog!.checksum) {
        return denied(409, "room_scene_binding_conflict");
      }
    }
    const changed = current.sceneBundleUrl !== nextUrl;
    const updated = await storage.setRoomSceneBundleUrl(current.tenantId, roomId, nextUrl, { revision: expectedRevision, assertCurrent });
    if (!updated) return denied(409, "room_scene_binding_conflict");
    return { binding: { ...binding, active: target, revision: await storage.roomSceneRevision(roomId) },
      actorId: "proof" in actor ? actor.proof.identityId : actor.accountSubject, changed };
  });
  if (!outcome) return;
  if ("error" in outcome) return json(response, outcome.status, { error: outcome.error });
  logEvent({ service: "api", event: "room_scene_binding", roomId, actorId: outcome.actorId, target,
    result: outcome.changed ? "updated" : "unchanged" });
  json(response, 200, outcome.binding);
}

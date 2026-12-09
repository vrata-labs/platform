import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import { finished } from "node:stream/promises";
import { readRoomSceneFile } from "@vrata/asset-pipeline";
import { roomSceneHashFromManifestPath } from "@vrata/shared-types";
import { referenceTemplateContract } from "@vrata/templates";

import { ManagedRoomAccessBlocked, resolveRoomRequestV2 } from "./identity/http-authority.js";
import { IdentityStorageError } from "./identity/contracts.js";
import { IdentityBoundaryError } from "./identity/legacy-boundary.js";
import { json } from "./http-responses.js";
import { isRoomDisabled } from "./room-session-control.js";
import { loadSceneMediaSurfaces } from "./scene-media-surfaces.js";
import type { RoomRecord, Storage } from "./storage-contracts.js";

export const ROOM_SCENE_FILES_ROUTE = /^\/api\/rooms\/([^/]+)\/scene-files(?:\/([a-f0-9]{64})\/([a-zA-Z0-9._/-]{1,240}))?$/;
const fileContentTypes: Record<string, string> = {
  ".glb": "model/gltf-binary", ".jpeg": "image/jpeg", ".jpg": "image/jpeg",
  ".png": "image/png", ".webp": "image/webp", ".wav": "audio/wav"
};
let inFlight = 0;

export function activeRoomSceneHash(room: RoomRecord): string | null {
  return room.managed || referenceTemplateContract(room.templateSnapshot) ? null
    : roomSceneHashFromManifestPath(room.roomId, room.sceneBundleUrl);
}

export async function readVerifiedSceneArchive(storage: Pick<Storage, "readRoomSceneArchive">, room: RoomRecord, hash: string): Promise<Buffer | null> {
  const archive = await storage.readRoomSceneArchive(room.roomId, room.tenantId, hash);
  if (archive && createHash("sha256").update(archive).digest("hex") !== hash) throw new Error("room_scene_archive_mismatch");
  return archive;
}

export function loadBoundSceneMediaSurfaces(storage: Storage, room: RoomRecord, localOrigin: string) {
  const hash = activeRoomSceneHash(room);
  return hash ? loadSceneMediaSurfaces(room.sceneBundleUrl, localOrigin, async () => {
    const archive = await readVerifiedSceneArchive(storage, room, hash);
    const manifest = archive && readRoomSceneFile(archive, "scene.json");
    return manifest ? new Response(new Uint8Array(manifest)) : new Response(null, { status: 404 });
  }) : loadSceneMediaSurfaces(room.sceneBundleUrl, localOrigin);
}

export async function serveRoomSceneFile(request: IncomingMessage, response: ServerResponse, storage: Storage,
  route: RegExpExecArray, token: string | null, secret: string): Promise<void> {
  const deny = () => json(response, 404, { error: "room_not_found" });
  const [, encodedRoom, hash, path] = route;
  const type = path === "scene.json" ? "application/json" : path && fileContentTypes[extname(path).toLowerCase()];
  if (!hash || !path || !type || !["GET", "HEAD"].includes(request.method ?? "") || !token?.startsWith("rs2.")) return deny();
  let roomId: string;
  try { roomId = decodeURIComponent(encodedRoom!); } catch { return deny(); }
  if (encodedRoom !== encodeURIComponent(roomId)) return deny();
  const active = (room: RoomRecord | null) => room && !isRoomDisabled(room) && activeRoomSceneHash(room) === hash;
  try {
    if (await storage.identityProtocol.minimum() !== 2) return deny();
    const session = await resolveRoomRequestV2({ storage, secret, token, expectedRoomId: roomId });
    if (!session || !session.permissions.includes("room.join") || !active(session.room)) return deny();
    if (inFlight >= 4) {
      response.setHeader("retry-after", "1");
      return json(response, 503, { error: "room_scene_unavailable" });
    }
    inFlight++;
    try {
      const archive = await readVerifiedSceneArchive(storage, session.room, hash);
      const bytes = archive && readRoomSceneFile(archive, path);
      if (!bytes) return deny();
      await storage.withRoomIdentityEffect({ ...session.identity, expiresAtSeconds: session.expiresAtSeconds, permission: "room.join" },
        async scoped => {
          if (!active(await scoped.getRoom(roomId))) return deny();
          scoped.releaseResponse(() => {
            response.writeHead(200, {
              "content-type": type, "content-length": bytes.length, "cache-control": "private, no-store",
              "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin"
            });
            response.end(request.method === "HEAD" ? undefined : bytes);
          });
        });
    } finally {
      // The identity fence covers queuing the response, not the lifetime of its socket buffer.
      if (response.writableEnded && !response.writableFinished && !response.destroyed) {
        const deadline = setTimeout(() => response.destroy(), 30_000);
        try { await finished(response, { cleanup: true }); }
        catch { /* The transfer was interrupted; response bytes can no longer be written. */ }
        finally { clearTimeout(deadline); }
      }
      inFlight--;
    }
  } catch (error) {
    if (response.headersSent) return;
    if (error instanceof IdentityStorageError || error instanceof IdentityBoundaryError || error instanceof ManagedRoomAccessBlocked) return deny();
    json(response, 503, { error: "room_scene_unavailable" });
  }
}

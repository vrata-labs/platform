import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import { finished } from "node:stream/promises";
import { readRoomSceneFile } from "@vrata/asset-pipeline";
import { roomSceneHashFromManifestPath, roomSceneManifestPath } from "@vrata/shared-types";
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
// Each slot keeps one decoded file in memory until its socket has drained.
const MAX_IN_FLIGHT = 4;
// One participant or one room cannot hold every process slot with slow reads;
// the client retries busy answers, so parallel texture requests still finish.
const MAX_IN_FLIGHT_PER_PARTICIPANT = 2;
const MAX_IN_FLIGHT_PER_ROOM = 3;
// A transfer may take 30 s plus the time to send its bytes at 256 KiB/s (about 2 Mbit/s).
const TRANSFER_GRACE_MS = 30_000;
const MIN_TRANSFER_BYTES_PER_SECOND = 256 * 1024;
let inFlight = 0;
const roomTransfers = new Map<string, number>();
const participantTransfers = new Map<string, number>();

function adjust(counts: Map<string, number>, key: string, delta: number): void {
  const next = (counts.get(key) ?? 0) + delta;
  if (next > 0) counts.set(key, next);
  else counts.delete(key);
}

export function roomSceneTransferDeadlineMs(bytes: number): number {
  return TRANSFER_GRACE_MS + Math.ceil(bytes * 1000 / MIN_TRANSFER_BYTES_PER_SECOND);
}

export function activeRoomSceneHash(room: RoomRecord): string | null {
  if (room.managed || room.sharedDemo) return null;
  return roomSceneHashFromManifestPath(room.roomId, referenceTemplateContract(room.templateSnapshot)
    ? room.referenceSceneArchiveUrl : room.sceneBundleUrl);
}

export async function readVerifiedSceneArchive(storage: Pick<Storage, "readRoomSceneArchive">, room: RoomRecord, hash: string): Promise<Buffer | null> {
  const archive = await storage.readRoomSceneArchive(room.roomId, room.tenantId, hash);
  if (archive && createHash("sha256").update(archive).digest("hex") !== hash) throw new Error("room_scene_archive_mismatch");
  return archive;
}

export function loadBoundSceneMediaSurfaces(storage: Storage, room: RoomRecord, localOrigin: string) {
  const hash = activeRoomSceneHash(room);
  return hash ? loadSceneMediaSurfaces(roomSceneManifestPath(room.roomId, hash), localOrigin, async () => {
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
    const roomKey = session.room.roomId;
    const participantKey = JSON.stringify([roomKey, session.identity.participantId]);
    if (inFlight >= MAX_IN_FLIGHT || (roomTransfers.get(roomKey) ?? 0) >= MAX_IN_FLIGHT_PER_ROOM
      || (participantTransfers.get(participantKey) ?? 0) >= MAX_IN_FLIGHT_PER_PARTICIPANT) {
      response.setHeader("retry-after", "1");
      return json(response, 503, { error: "room_scene_unavailable" });
    }
    inFlight++;
    adjust(roomTransfers, roomKey, 1);
    adjust(participantTransfers, participantKey, 1);
    let sentBytes = 0;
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
            if (request.method !== "HEAD") sentBytes = bytes.length;
            response.end(request.method === "HEAD" ? undefined : bytes);
          });
        });
    } finally {
      // The identity fence covers queuing the response, not the lifetime of its socket buffer.
      // The deadline grows with the file so that slower links can still finish a large model.
      if (response.writableEnded && !response.writableFinished && !response.destroyed) {
        const deadline = setTimeout(() => response.destroy(), roomSceneTransferDeadlineMs(sentBytes));
        try { await finished(response, { cleanup: true }); }
        catch { /* The transfer was interrupted; response bytes can no longer be written. */ }
        finally { clearTimeout(deadline); }
      }
      inFlight--;
      adjust(roomTransfers, roomKey, -1);
      adjust(participantTransfers, participantKey, -1);
    }
  } catch (error) {
    if (response.headersSent) return;
    if (error instanceof IdentityStorageError || error instanceof IdentityBoundaryError || error instanceof ManagedRoomAccessBlocked) return deny();
    json(response, 503, { error: "room_scene_unavailable" });
  }
}

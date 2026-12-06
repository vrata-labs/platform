import { MAX_ROOM_SCENE_LIBRARY_BYTES, MAX_ROOM_SCENE_VERSIONS, type RoomSceneVersion } from "@vrata/shared-types";
import type { Pool, PoolClient } from "pg";

export type StoredRoomSceneVersion = Omit<RoomSceneVersion, "status">;
type SceneUploadIdentity = Omit<StoredRoomSceneVersion, "warnings">;
export type SceneUploadResult =
  | { kind: "created" | "unchanged"; version: StoredRoomSceneVersion }
  | { kind: "conflict" }
  | { kind: "quota" };

export interface RoomSceneLibraryStorage {
  listRoomSceneVersions(roomId: string, tenantId: string): Promise<StoredRoomSceneVersion[]>;
  readRoomSceneArchive(roomId: string, tenantId: string, archiveSha256: string): Promise<Buffer | null>;
  roomSceneRevision(roomId: string): Promise<string>;
  saveRoomSceneVersion(roomId: string, tenantId: string, version: StoredRoomSceneVersion, archive: Buffer,
    assertCurrent: () => void): Promise<SceneUploadResult>;
}

export function existingSceneUpload(items: StoredRoomSceneVersion[], input: SceneUploadIdentity): SceneUploadResult | null {
  const sameVersion = items.find(item => item.version === input.version);
  if (sameVersion && sameVersion.archiveSha256 !== input.archiveSha256) return { kind: "conflict" };
  const sameArchive = sameVersion ?? items.find(item => item.archiveSha256 === input.archiveSha256);
  if (sameArchive) return { kind: "unchanged", version: sameArchive };
  if (items.length >= MAX_ROOM_SCENE_VERSIONS
    || items.reduce((total, item) => total + item.sizeBytes, input.sizeBytes) > MAX_ROOM_SCENE_LIBRARY_BYTES) {
    return { kind: "quota" };
  }
  return null;
}

export function createMemoryRoomSceneLibrary() {
  const byRoom = new Map<string, { tenantId: string; versions: { metadata: StoredRoomSceneVersion; archive: Buffer }[] }>();
  const revisions = new Map<string, string>();
  const items = (roomId: string, tenantId: string) => {
    const room = byRoom.get(roomId);
    return room?.tenantId === tenantId ? room.versions : [];
  };
  return {
    async listRoomSceneVersions(roomId, tenantId) {
      return items(roomId, tenantId).map(({ metadata }) => metadata);
    },
    async readRoomSceneArchive(roomId, tenantId, archiveSha256) {
      return items(roomId, tenantId).find(item => item.metadata.archiveSha256 === archiveSha256)?.archive ?? null;
    },
    versionOf(roomId: string, tenantId: string, archiveSha256: string): string | null {
      return items(roomId, tenantId).find(item => item.metadata.archiveSha256 === archiveSha256)?.metadata.version ?? null;
    },
    roomSceneRevision(roomId) {
      const revision = revisions.get(roomId) ?? crypto.randomUUID();
      revisions.set(roomId, revision);
      return revision;
    },
    changeBinding(roomId: string) {
      revisions.set(roomId, crypto.randomUUID());
    },
    async saveRoomSceneVersion(roomId, tenantId, version, archive, assertCurrent) {
      assertCurrent();
      const current = items(roomId, tenantId);
      const existing = existingSceneUpload(current.map(({ metadata }) => metadata), version);
      if (existing) return existing;
      byRoom.set(roomId, { tenantId, versions: [{ metadata: version, archive }, ...current] });
      return { kind: "created", version };
    },
    deleteRoom(roomId: string) {
      byRoom.delete(roomId);
      revisions.delete(roomId);
    }
  } satisfies Omit<RoomSceneLibraryStorage, "roomSceneRevision"> & {
    roomSceneRevision(roomId: string): string;
    deleteRoom(roomId: string): void;
    changeBinding(roomId: string): void;
    versionOf(roomId: string, tenantId: string, archiveSha256: string): string | null;
  };
}

export async function readPostgresRoomSceneArchive(client: Pool | PoolClient, roomId: string, tenantId: string, archiveSha256: string) {
  const result = await client.query<{ archive: Buffer }>(`
    select archive from room_scene_versions where room_id=$1 and tenant_id=$2 and archive_sha256=$3`, [roomId, tenantId, archiveSha256]);
  return result.rows[0]?.archive ?? null;
}

// The caller holds the page authority fence and, for writes, the room's write lock.
export function postgresRoomSceneLibrary(client: PoolClient): RoomSceneLibraryStorage {
  async function listRoomSceneVersions(roomId: string, tenantId: string) {
    const result = await client.query<StoredRoomSceneVersion>(`
      select version, archive_sha256 as "archiveSha256", size_bytes as "sizeBytes", warnings
      from room_scene_versions where room_id=$1 and tenant_id=$2 order by uploaded_at desc, version`, [roomId, tenantId]);
    return result.rows;
  }
  return {
    listRoomSceneVersions,
    readRoomSceneArchive: (roomId, tenantId, hash) => readPostgresRoomSceneArchive(client, roomId, tenantId, hash),
    async roomSceneRevision(roomId) {
      const result = await client.query<{ revision: string }>("select scene_binding_revision as revision from rooms where room_id=$1", [roomId]);
      return result.rows[0]!.revision;
    },
    async saveRoomSceneVersion(roomId, tenantId, version, archive, assertCurrent) {
      const existing = existingSceneUpload(await listRoomSceneVersions(roomId, tenantId), version);
      assertCurrent();
      if (existing) return existing;
      await client.query(`
        insert into room_scene_versions (room_id, tenant_id, version, archive_sha256, size_bytes, warnings, archive)
        values ($1,$2,$3,$4,$5,$6,$7)`,
      [roomId, tenantId, version.version, version.archiveSha256, version.sizeBytes, version.warnings, archive]);
      return { kind: "created", version };
    }
  };
}

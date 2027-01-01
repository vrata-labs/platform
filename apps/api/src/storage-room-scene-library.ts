import { MAX_ROOM_SCENE_LIBRARY_BYTES, MAX_ROOM_SCENE_VERSIONS, type RoomSceneVersion } from "@vrata/shared-types";
import type { Pool, PoolClient } from "pg";

export type StoredRoomSceneVersion = Omit<RoomSceneVersion, "status">;
type SceneUploadIdentity = Omit<StoredRoomSceneVersion, "warnings">;
export type PersonalSceneStorageLimits = { publicRooms: number; tenantRooms: number; tenant: number; room: number };
export type SceneUploadResult =
  | { kind: "created" | "unchanged"; version: StoredRoomSceneVersion }
  | { kind: "conflict" }
  | { kind: "quota" };

export interface RoomSceneLibraryStorage {
  listRoomSceneVersions(roomId: string, tenantId: string): Promise<StoredRoomSceneVersion[]>;
  usesPersonalSceneTenantQuota(roomId: string, tenantId: string): Promise<boolean>;
  roomSceneRevision(roomId: string): Promise<string>;
  saveRoomSceneVersion(roomId: string, tenantId: string, version: StoredRoomSceneVersion, archive: Buffer,
    assertCurrent: () => void, limits?: PersonalSceneStorageLimits): Promise<SceneUploadResult>;
  deleteRoomSceneVersion(roomId: string, tenantId: string, archiveSha256: string): Promise<boolean | null>;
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
  const byRoom = new Map<string, { tenantId: string; personalQuota: boolean; versions: { metadata: StoredRoomSceneVersion; archive: Buffer }[] }>();
  const tenantQuotaRooms = new Set<string>();
  const revisions = new Map<string, string>();
  const items = (roomId: string, tenantId: string) => {
    const room = byRoom.get(roomId);
    return room?.tenantId === tenantId ? room.versions : [];
  };
  return {
    useTenantQuota(roomId: string) { tenantQuotaRooms.add(roomId); },
    async usesPersonalSceneTenantQuota(roomId: string) { return tenantQuotaRooms.has(roomId); },
    async listRoomSceneVersions(roomId, tenantId) {
      return items(roomId, tenantId).map(({ metadata }) => metadata);
    },
    async readRoomSceneArchive(roomId: string, tenantId: string, archiveSha256: string) {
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
    async saveRoomSceneVersion(roomId, tenantId, version, archive, assertCurrent, limits) {
      assertCurrent();
      const current = items(roomId, tenantId);
      const existing = existingSceneUpload(current.map(({ metadata }) => metadata), version);
      if (existing) return existing;
      if (limits) {
        const usesTenantQuota = tenantQuotaRooms.has(roomId);
        let total = version.sizeBytes;
        let tenantTotal = version.sizeBytes;
        for (const [id, room] of byRoom) {
          if (!room.personalQuota || tenantQuotaRooms.has(id) !== usesTenantQuota) continue;
          for (const item of room.versions) {
            total += item.metadata.sizeBytes;
            if (room.tenantId === tenantId) tenantTotal += item.metadata.sizeBytes;
          }
        }
        const roomTotal = current.reduce((sum, item) => sum + item.metadata.sizeBytes, version.sizeBytes);
        const sharedLimit = usesTenantQuota ? limits.tenantRooms : limits.publicRooms;
        if (total > sharedLimit || tenantTotal > limits.tenant || roomTotal > limits.room) return { kind: "quota" };
      }
      byRoom.set(roomId, { tenantId, personalQuota: !!limits,
        versions: [{ metadata: version, archive }, ...current] });
      return { kind: "created", version };
    },
    async deleteRoomSceneVersion(roomId, tenantId, archiveSha256) {
      const current = items(roomId, tenantId);
      const index = current.findIndex(item => item.metadata.archiveSha256 === archiveSha256);
      if (index < 0) return false;
      current.splice(index, 1);
      revisions.set(roomId, crypto.randomUUID());
      return true;
    },
    deleteRoom(roomId: string) {
      byRoom.delete(roomId);
      tenantQuotaRooms.delete(roomId);
      revisions.delete(roomId);
    }
  } satisfies Omit<RoomSceneLibraryStorage, "roomSceneRevision"> & {
    readRoomSceneArchive(roomId: string, tenantId: string, archiveSha256: string): Promise<Buffer | null>;
    roomSceneRevision(roomId: string): string;
    deleteRoom(roomId: string): void;
    changeBinding(roomId: string): void;
    versionOf(roomId: string, tenantId: string, archiveSha256: string): string | null;
    useTenantQuota(roomId: string): void;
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
  async function usesPersonalSceneTenantQuota(roomId: string, tenantId: string) {
    const { rows: [room] } = await client.query<{ personal_scene_tenant_quota: boolean }>(
      "select personal_scene_tenant_quota from rooms where room_id = $1 and tenant_id = $2", [roomId, tenantId]);
    return room?.personal_scene_tenant_quota === true;
  }
  return {
    listRoomSceneVersions,
    usesPersonalSceneTenantQuota,
    async roomSceneRevision(roomId) {
      const result = await client.query<{ revision: string }>("select scene_binding_revision as revision from rooms where room_id=$1", [roomId]);
      return result.rows[0]!.revision;
    },
    async saveRoomSceneVersion(roomId, tenantId, version, archive, assertCurrent, limits) {
      const current = await listRoomSceneVersions(roomId, tenantId);
      const existing = existingSceneUpload(current, version);
      assertCurrent();
      if (existing) return existing;
      if (limits) {
        if (current.reduce((sum, item) => sum + item.sizeBytes, version.sizeBytes) > limits.room) return { kind: "quota" };
        // Per-room write fences do not serialize uploads to different personal rooms.
        await client.query("select pg_advisory_xact_lock(hashtextextended('vrata:personal-reference-scene-storage:' || current_schema(), 0))");
        const usesTenantQuota = await usesPersonalSceneTenantQuota(roomId, tenantId);
        const { rows: [total] } = await client.query<{ fits: boolean }>(`
          select coalesce(sum(v.size_bytes), 0) + $1 <= $2
            and coalesce(sum(v.size_bytes) filter (where v.tenant_id = $3), 0) + $1 <= $4 as fits
          from room_scene_versions v join rooms r on r.room_id = v.room_id and r.tenant_id = v.tenant_id
          where r.room_type = 'personal' and r.template_snapshot ? 'assetLock' and r.personal_scene_tenant_quota = $5`,
        [version.sizeBytes, usesTenantQuota ? limits.tenantRooms : limits.publicRooms, tenantId, limits.tenant, usesTenantQuota]);
        assertCurrent();
        if (!total?.fits) return { kind: "quota" };
      }
      await client.query(`
        insert into room_scene_versions (room_id, tenant_id, version, archive_sha256, size_bytes, warnings, archive)
        values ($1,$2,$3,$4,$5,$6,$7)`,
      [roomId, tenantId, version.version, version.archiveSha256, version.sizeBytes, version.warnings, archive]);
      return { kind: "created", version };
    },
    async deleteRoomSceneVersion(roomId, tenantId, archiveSha256) {
      const result = await client.query(`
        with removed as (
          delete from room_scene_versions where room_id = $1 and tenant_id = $2 and archive_sha256 = $3 returning room_id
        )
        update rooms set scene_binding_revision = gen_random_uuid() where room_id in (select room_id from removed)`,
      [roomId, tenantId, archiveSha256]);
      return !!result.rowCount;
    }
  };
}

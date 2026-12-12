import type { RoomIdentityCredential, RoomIdentityProof } from "@vrata/shared-types/identity-credential";
import type { Pool, PoolClient } from "pg";
import type { RoomMonitorChange } from "@vrata/shared-types";

import { roomFenceTransaction } from "./identity/fence-transaction.js";
import { loadPostgresRoomPageAuthority } from "./identity/postgres.js";
import { fail } from "./identity/authority.js";
import { canUseRoomReadKeys, type PageObservation } from "./room-monitor.js";
import type { RoomPageAuthority } from "./room-page-authority.js";
import { IdentityStorageError } from "./identity/contracts.js";
import { RoomPluginAccessError, type RoomPluginPageSessionActor } from "./plugins/access-contracts.js";
import type { PageControlEffect, PageControlStorage } from "./room-page-controls.js";
import type { NormalizedPageImage } from "./room-page-images.js";
import type { RoomPageSettings, RoomPageSettingsPatch, RoomPageSource } from "./storage-contracts.js";
import { monitorPageChange, saveMonitorChange } from "./storage-room-monitor.js";
import { managePostgresRoomReadKeys, type AuthorizedReadKeyResult, type ReadKeyCommand, type ReadKeyResult } from "./storage-room-read-keys.js";
import { canReadRoomPageImages, prepareRoomPageSettings, readRoomPageImage, saveRoomPageSettings,
  type GalleryChange, type PageSettingsResult } from "./storage-room-page-settings.js";

type RoomPageRole = RoomPageAuthority["role"];
type PageSession = RoomIdentityProof & RoomPageAuthority & { expiresAtSeconds: number };
type ReleasePage = (room: RoomPageSource, role: RoomPageRole) => void;

export interface RoomPageSessions {
  issue(proof: RoomIdentityCredential, tokenHash: string): Promise<number | null>;
  /** Delivers the response synchronously while the current authority and session are still protected. */
  read(roomId: string, tokenHash: string, release: ReleasePage, observe?: PageObservation): Promise<boolean>;
  readImage(roomId: string, tokenHash: string, imageId: string, release: (bytes: Buffer) => void): Promise<void>;
  updateSettings(roomId: string, tokenHash: string, patch: RoomPageSettingsPatch, upload?: NormalizedPageImage): Promise<PageSettingsResult | null>;
  revoke(roomId: string, tokenHash: string): Promise<void>;
  manageReadKeys(roomId: string, tokenHash: string, command: ReadKeyCommand): Promise<AuthorizedReadKeyResult | null>;
  withControls<T>(roomId: string, tokenHash: string, write: boolean, effect: PageControlEffect<T>): Promise<T | null>;
}

const SESSION_LIFETIME_SECONDS = 600;
const MAX_SESSIONS_PER_IDENTITY = 16;

function createSession(proof: RoomIdentityCredential, authority: RoomPageAuthority | null, now: number): PageSession | null {
  const { tenantId, roomId, identityId, participantId, authEpoch } = proof;
  const expiresAtSeconds = Math.min(proof.expiresAtSeconds, Math.floor(now / 1000) + SESSION_LIFETIME_SECONDS);
  return authority && expiresAtSeconds * 1000 > now
    ? { tenantId, roomId, identityId, participantId, authEpoch, ...authority, expiresAtSeconds } : null;
}

function sessionIsCurrent(session: PageSession, current: RoomPageAuthority | null, now: number): boolean {
  return !!current && now < session.expiresAtSeconds * 1000
    && (session.role === "viewer" || (session.role === current.role && session.assignmentId === current.assignmentId));
}

export interface RoomPagePluginAccess { actorId: string; assertCurrent(): void }
const pagePluginInactive = (): never => { throw new IdentityStorageError("identity_not_active"); };
const pagePluginExpired = (): never => { throw new IdentityStorageError("identity_session_expired"); };

/** Called by the plugin repository on its already-held parent room fence. */
export async function assertPostgresRoomPagePluginAuthor(client: PoolClient, actor: RoomPluginPageSessionActor,
  source: (client: PoolClient, roomId: string) => Promise<RoomPageSource | null>, now: () => number): Promise<RoomPagePluginAccess> {
  if (actor.actorType !== "page-session" || actor.portal || actor.origin !== null) throw new IdentityStorageError("identity_forbidden");
  const { rows: [session] } = await client.query<PageSession>(`select tenant_id as "tenantId", room_id as "roomId",
    identity_id as "identityId", participant_id as "participantId", auth_epoch as "authEpoch",
    role, assignment_id as "assignmentId", expires_at_seconds::double precision as "expiresAtSeconds"
    from room_page_sessions where room_id=$1 and token_hash=$2 for share`, [actor.scope.roomId, actor.tokenHash]);
  if (!session || session.tenantId !== actor.scope.tenantId || session.roomId !== actor.scope.roomId) return pagePluginInactive();
  if (session.expiresAtSeconds * 1000 <= now()) return pagePluginExpired();
  const room = await source(client, actor.scope.roomId);
  if (!room || room.managed) return pagePluginInactive();
  const current = await loadPostgresRoomPageAuthority(client, session);
  if (!sessionIsCurrent(session, current, now())) return pagePluginInactive();
  if (session.role === "viewer") throw new RoomPluginAccessError("plugin_author_forbidden");
  return { actorId: session.identityId, assertCurrent: () => { if (session.expiresAtSeconds * 1000 <= now()) pagePluginExpired(); } };
}

export function createMemoryRoomPageSessions(source: (roomId: string) => RoomPageSource | null,
  authority: (proof: RoomIdentityProof) => RoomPageAuthority | null, now: () => number,
  save: (roomId: string, settings: RoomPageSettings, gallery?: GalleryChange) => void,
  image: (roomId: string, imageId: string) => Buffer | undefined,
  observePage: (roomId: string, room: RoomPageSource, observation: PageObservation) => RoomPageSource,
  manageKeys: (roomId: string, command: ReadKeyCommand) => ReadKeyResult,
  recordChange: (roomId: string, change: RoomMonitorChange) => void, controls: PageControlStorage) {
  const byRoom = new Map<string, Map<string, PageSession>>();
  function authorized(roomId: string, tokenHash: string) {
    const session = byRoom.get(roomId)?.get(tokenHash);
    if (!session || session.expiresAtSeconds * 1000 <= now()) return null;
    const room = source(roomId);
    return room && !room.managed && sessionIsCurrent(session, authority(session), now()) ? { room, session } : null;
  }
  return {
    async issue(proof, tokenHash) {
      const room = source(proof.roomId);
      if (!room || room.managed) return null;
      const current = authority(proof);
      const at = now();
      const session = createSession(proof, current, at);
      if (!session) return null;
      const sessions = byRoom.get(proof.roomId) ?? new Map<string, PageSession>();
      const sameIdentity: string[] = [];
      for (const [hash, old] of sessions) {
        if (old.expiresAtSeconds * 1000 <= at) sessions.delete(hash);
        else if (old.identityId === proof.identityId) sameIdentity.push(hash);
      }
      const excess = Math.max(0, sameIdentity.length + 1 - MAX_SESSIONS_PER_IDENTITY);
      for (const hash of sameIdentity.slice(0, excess)) sessions.delete(hash);
      sessions.set(tokenHash, session);
      byRoom.set(proof.roomId, sessions);
      return session.expiresAtSeconds;
    },
    async read(roomId, tokenHash, release, observation = false) {
      const access = authorized(roomId, tokenHash);
      if (!access) return false;
      release(observePage(roomId, access.room, access.session.role === "viewer" && observation === "monitor" ? false : observation),
        access.session.role);
      return true;
    },
    async readImage(roomId, tokenHash, imageId, release) {
      const access = authorized(roomId, tokenHash);
      if (!access || !canReadRoomPageImages(access.room, true)) return;
      const bytes = image(roomId, imageId);
      if (bytes) release(bytes);
    },
    async updateSettings(roomId, tokenHash, patch, upload?: NormalizedPageImage) {
      // No await between checking the live room/authority and writing to the map.
      const access = authorized(roomId, tokenHash);
      if (!access || access.session.role === "viewer") return null;
      const result = prepareRoomPageSettings(roomId, access.room, patch, access.session.identityId, upload);
      if (result?.kind === "updated") save(roomId, result.settings, result.gallery);
      if (result) recordChange(roomId, monitorPageChange(result, Boolean(upload), now()));
      return result;
    },
    async manageReadKeys(roomId, tokenHash, command) {
      const access = authorized(roomId, tokenHash);
      if (access?.session.role !== "owner" || !canUseRoomReadKeys(access.room)) return null;
      return { ...manageKeys(roomId, command), actorId: access.session.identityId };
    },
    async withControls<T>(roomId: string, tokenHash: string, write: boolean, effect: PageControlEffect<T>) {
      const access = authorized(roomId, tokenHash);
      if (!access || access.session.role === "viewer") return null;
      const assertCurrent = () => {
        const fresh = authorized(roomId, tokenHash);
        if (!fresh) fail("room_not_found");
        if (write && (access.room.ended !== fresh.room.ended || access.room.disabled !== fresh.room.disabled
          || access.room.roomVisibility !== fresh.room.roomVisibility)) fail("authority_conflict");
      };
      return effect(controls, access.room, { role: access.session.role, proof: access.session, expiresAtSeconds: access.session.expiresAtSeconds },
        assertCurrent);
    },
    assertPluginAuthor(actor: RoomPluginPageSessionActor) {
      if (actor.actorType !== "page-session" || actor.portal || actor.origin !== null) throw new IdentityStorageError("identity_forbidden");
      const access = authorized(actor.scope.roomId, actor.tokenHash);
      if (!access) throw new IdentityStorageError("identity_not_active");
      if (access.session.tenantId !== actor.scope.tenantId) pagePluginInactive();
      if (access.session.role === "viewer") throw new RoomPluginAccessError("plugin_author_forbidden");
      if (access.room.disabled || access.room.ended) fail("room_blocked");
      return access.session.identityId;
    },
    async revoke(roomId, tokenHash) { byRoom.get(roomId)?.delete(tokenHash); },
    revokeOwner(roomId: string, identityId: string) {
      const sessions = byRoom.get(roomId);
      for (const [hash, session] of sessions ?? []) {
        if (session.role === "owner" && session.identityId === identityId) sessions?.delete(hash);
      }
    },
    deleteRoom(roomId: string) { byRoom.delete(roomId); }
  } satisfies RoomPageSessions & {
    deleteRoom(roomId: string): void;
    revokeOwner(roomId: string, identityId: string): void;
    assertPluginAuthor(actor: RoomPluginPageSessionActor): string;
  };
}

export function createPostgresRoomPageSessions(pool: Pool, source: (client: PoolClient, roomId: string) => Promise<RoomPageSource | null>,
  now: () => number, observePage: PostgresPageObserver, controls: (client: PoolClient) => PageControlStorage): RoomPageSessions {
  function authorized<T>(roomId: string, tokenHash: string, write: boolean,
    effect: (client: PoolClient, room: RoomPageSource, session: PageSession, checkAlive: () => void) => T | Promise<T>): Promise<T | null> {
    return roomFenceTransaction(pool, {}, async (client, checkAlive) => {
      const locked = await client.query(`select 1 from rooms where room_id=$1 ${write ? "for no key update" : "for share"}`, [roomId]);
      if (!locked.rowCount) return null;
      const { rows: [session] } = await client.query<PageSession>(`select tenant_id as "tenantId", room_id as "roomId",
        identity_id as "identityId", participant_id as "participantId", auth_epoch as "authEpoch",
        role, assignment_id as "assignmentId", expires_at_seconds::double precision as "expiresAtSeconds"
        from room_page_sessions where room_id=$1 and token_hash=$2 for share`, [roomId, tokenHash]);
      if (!session || session.expiresAtSeconds * 1000 <= now() || (write && session.role === "viewer")) return null;
      const room = await source(client, roomId);
      if (!room || room.managed) return null;
      const current = await loadPostgresRoomPageAuthority(client, session);
      checkAlive();
      if (!sessionIsCurrent(session, current, now())) return null;
      const result = await effect(client, room, session, checkAlive);
      if (write && session.expiresAtSeconds * 1000 <= now()) fail("identity_session_expired");
      return result;
    });
  }
  return {
    issue(proof, tokenHash) {
      return roomFenceTransaction(pool, {}, async client => {
        // Same parent lock as identity changes; it also serializes the per-identity session limit.
        const locked = await client.query("select 1 from rooms where room_id=$1 and tenant_id=$2 for no key update",
          [proof.roomId, proof.tenantId]);
        if (!locked.rowCount || (await source(client, proof.roomId))?.managed !== false) return null;
        const current = await loadPostgresRoomPageAuthority(client, proof);
        const at = now();
        const session = createSession(proof, current, at);
        if (!session) return null;
        await client.query("delete from room_page_sessions where room_id=$1 and expires_at_seconds <= $2", [proof.roomId, Math.floor(at / 1000)]);
        await client.query(`delete from room_page_sessions where token_hash in (
          select token_hash from room_page_sessions where room_id=$1 and identity_id=$2
          order by issued_at desc, token_hash offset $3
        )`, [proof.roomId, proof.identityId, MAX_SESSIONS_PER_IDENTITY - 1]);
        await client.query(`insert into room_page_sessions
          (token_hash, tenant_id, room_id, identity_id, participant_id, auth_epoch, role, assignment_id, expires_at_seconds)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [tokenHash, session.tenantId, session.roomId, session.identityId,
          session.participantId, session.authEpoch, session.role, session.assignmentId, session.expiresAtSeconds]);
        return session.expiresAtSeconds;
      });
    },
    async read(roomId, tokenHash, release, observation = false) {
      return (await authorized(roomId, tokenHash, false, async (client, room, session, checkAlive) => {
        const current = await observePage(client, roomId, room, session.role === "viewer" && observation === "monitor" ? false : observation);
        checkAlive();
        if (session.expiresAtSeconds * 1000 <= now()) return false;
        release(current, session.role);
        return true;
      })) ?? false;
    },
    async readImage(roomId, tokenHash, imageId, release) {
      await authorized(roomId, tokenHash, false, async (client, room, session) => {
        if (!canReadRoomPageImages(room, true)) return;
        const bytes = await readRoomPageImage(client, roomId, imageId);
        if (bytes && session.expiresAtSeconds * 1000 > now()) release(bytes);
      });
    },
    updateSettings(roomId, tokenHash, patch, upload) {
      return authorized(roomId, tokenHash, true, async (client, room, session) => {
        const result = prepareRoomPageSettings(roomId, room, patch, session.identityId, upload);
        if (result?.kind === "updated") await saveRoomPageSettings(client, roomId, result.settings, result.gallery);
        if (result) await saveMonitorChange(client, roomId, monitorPageChange(result, Boolean(upload), now()));
        return result;
      });
    },
    manageReadKeys(roomId, tokenHash, command) {
      return authorized(roomId, tokenHash, command.type !== "list", async (client, room, session) => {
        if (session.role !== "owner" || !canUseRoomReadKeys(room)) return null;
        return { ...await managePostgresRoomReadKeys(client, roomId, command, now()), actorId: session.identityId };
      });
    },
    withControls(roomId, tokenHash, write, effect) {
      return authorized(roomId, tokenHash, write, async (client, room, session, checkAlive) => {
        if (session.role === "viewer") return null;
        const protocol = await client.query("select minimum_protocol from room_identity_protocol_policy where singleton for share");
        if (protocol.rows[0]?.minimum_protocol !== 2) return null;
        const assertCurrent = () => {
          checkAlive();
          if (session.expiresAtSeconds * 1000 <= now()) fail("identity_session_expired");
        };
        assertCurrent();
        return effect(controls(client), room, { role: session.role, proof: session, expiresAtSeconds: session.expiresAtSeconds }, assertCurrent);
      });
    },
    async revoke(roomId, tokenHash) {
      await pool.query("delete from room_page_sessions where room_id=$1 and token_hash=$2", [roomId, tokenHash]);
    }
  };
}

export type PostgresPageObserver = (client: PoolClient, roomId: string, room: RoomPageSource, observation: PageObservation) => Promise<RoomPageSource>;

import type { RoomIdentityCredential, RoomIdentityProof } from "@vrata/shared-types/identity-credential";
import type { Pool, PoolClient } from "pg";

import { roomFenceTransaction } from "./identity/fence-transaction.js";
import { loadPostgresRoomPageAuthority } from "./identity/postgres.js";
import type { RoomPageAuthority } from "./room-page-authority.js";
import type { RoomPageSource } from "./storage-contracts.js";

type RoomPageRole = RoomPageAuthority["role"];
type PageSession = RoomIdentityProof & RoomPageAuthority & { expiresAtSeconds: number };
type ReleasePage = (room: RoomPageSource, role: RoomPageRole) => void;

export interface RoomPageSessions {
  issue(proof: RoomIdentityCredential, tokenHash: string): Promise<number | null>;
  /** Delivers the response synchronously while the current authority and session are still protected. */
  read(roomId: string, tokenHash: string, release: ReleasePage): Promise<boolean>;
  revoke(roomId: string, tokenHash: string): Promise<void>;
}

const SESSION_LIFETIME_SECONDS = 600;
const MAX_SESSIONS_PER_IDENTITY = 16;

function createSession(proof: RoomIdentityCredential, authority: RoomPageAuthority | null, now: number): PageSession | null {
  const { tenantId, roomId, identityId, participantId, authEpoch } = proof;
  const expiresAtSeconds = Math.min(proof.expiresAtSeconds, Math.floor(now / 1000) + SESSION_LIFETIME_SECONDS);
  return authority && expiresAtSeconds * 1000 > now
    ? { tenantId, roomId, identityId, participantId, authEpoch, ...authority, expiresAtSeconds } : null;
}

function releaseSession(session: PageSession, room: RoomPageSource, current: RoomPageAuthority | null, now: number, release: ReleasePage): boolean {
  if (!current || now >= session.expiresAtSeconds * 1000) return false;
  if (session.role !== "viewer" && (session.role !== current.role || session.assignmentId !== current.assignmentId)) return false;
  release(room, session.role);
  return true;
}

export function createMemoryRoomPageSessions(source: (roomId: string) => RoomPageSource | null,
  authority: (proof: RoomIdentityProof) => RoomPageAuthority | null, now: () => number) {
  const byRoom = new Map<string, Map<string, PageSession>>();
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
    async read(roomId, tokenHash, release) {
      const session = byRoom.get(roomId)?.get(tokenHash);
      if (!session || session.expiresAtSeconds * 1000 <= now()) return false;
      const room = source(roomId);
      return !!room && !room.managed && releaseSession(session, room, authority(session), now(), release);
    },
    async revoke(roomId, tokenHash) { byRoom.get(roomId)?.delete(tokenHash); },
    deleteRoom(roomId: string) { byRoom.delete(roomId); }
  } satisfies RoomPageSessions & { deleteRoom(roomId: string): void };
}

export function createPostgresRoomPageSessions(pool: Pool, source: (client: PoolClient, roomId: string) => Promise<RoomPageSource | null>,
  now: () => number): RoomPageSessions {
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
    read(roomId, tokenHash, release) {
      return roomFenceTransaction(pool, {}, async (client, checkAlive) => {
        const locked = await client.query("select 1 from rooms where room_id=$1 for share", [roomId]);
        if (!locked.rowCount) return false;
        const { rows: [session] } = await client.query<PageSession>(`select tenant_id as "tenantId", room_id as "roomId",
          identity_id as "identityId", participant_id as "participantId", auth_epoch as "authEpoch",
          role, assignment_id as "assignmentId", expires_at_seconds::double precision as "expiresAtSeconds"
          from room_page_sessions where room_id=$1 and token_hash=$2 for share`, [roomId, tokenHash]);
        if (!session || session.expiresAtSeconds * 1000 <= now()) return false;
        const room = await source(client, roomId);
        if (!room || room.managed) return false;
        const current = await loadPostgresRoomPageAuthority(client, session);
        checkAlive();
        return releaseSession(session, room, current, now(), release);
      });
    },
    async revoke(roomId, tokenHash) {
      await pool.query("delete from room_page_sessions where room_id=$1 and token_hash=$2", [roomId, tokenHash]);
    }
  };
}

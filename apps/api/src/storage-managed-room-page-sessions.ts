import type { Pool, PoolClient } from "pg";

import { roomFenceTransaction } from "./identity/fence-transaction.js";
import { fail } from "./identity/authority.js";
import { IdentityStorageError } from "./identity/contracts.js";
import { RoomPluginAccessError, type RoomPluginPageSessionActor } from "./plugins/access-contracts.js";
import type { RoomPagePluginAccess } from "./storage-room-page-sessions.js";
import type { PageReturnTarget } from "./portal-page-login.js";
import { canUseRoomReadKeys, type PageObservation } from "./room-monitor.js";
import type { RoomPageAuthority } from "./room-page-authority.js";
import type { PageControlEffect, PageControlStorage } from "./room-page-controls.js";
import type { NormalizedPageImage } from "./room-page-images.js";
import type { RoomPageSettingsPatch, RoomPageSource } from "./storage-contracts.js";
import { activeAssignmentId } from "./storage-managed-room-administrators.js";
import { monitorPageChange, saveMonitorChange } from "./storage-room-monitor.js";
import { managePostgresRoomReadKeys, type AuthorizedReadKeyResult, type ReadKeyCommand } from "./storage-room-read-keys.js";
import type { PostgresPageObserver } from "./storage-room-page-sessions.js";
import { canReadRoomPageImages, prepareRoomPageSettings, readRoomPageImage, saveRoomPageSettings,
  type PageSettingsResult } from "./storage-room-page-settings.js";

type Role = RoomPageAuthority["role"];
type PageAccess = { tenantId: string; roomId: string; principal: string; accountSubject: string; assignmentId: string | null };
type Recipient = { returnTarget: PageReturnTarget; origin: string };
type IssueInput = PageAccess & Recipient & { audience: "viewer" | "manager"; challenge: string; codeHash: string };
type Credential = PageAccess & Recipient & { role: Role; challenge: string | null; expiresAt: Date };

const CODE_LIFETIME_MS = 120_000;
const SESSION_LIFETIME_MS = 600_000;
const MAX_CREDENTIALS_PER_ACCOUNT = 16;

export interface ManagedRoomPageSessions {
  issue(input: IssueInput): Promise<Date | null>;
  exchange(input: Recipient & { roomId: string; codeHash: string; challenge: string; tokenHash: string }): Promise<Date | null>;
  read(roomId: string, tokenHash: string, origin: string, release: (room: RoomPageSource, role: Role) => void,
    observation?: PageObservation): Promise<void>;
  readImage(roomId: string, tokenHash: string, origin: string, imageId: string, release: (bytes: Buffer) => void): Promise<void>;
  updateSettings(roomId: string, tokenHash: string, origin: string, patch: RoomPageSettingsPatch, upload?: NormalizedPageImage): Promise<PageSettingsResult | null>;
  revoke(roomId: string, tokenHash: string): Promise<void>;
  manageReadKeys(roomId: string, tokenHash: string, origin: string, command: ReadKeyCommand): Promise<AuthorizedReadKeyResult | null>;
  withControls<T>(roomId: string, tokenHash: string, origin: string, write: boolean, effect: PageControlEffect<T>): Promise<T | null>;
}

async function lockRoom(client: PoolClient, roomId: string, write: boolean): Promise<boolean> {
  // Roster changes lock rooms before integration_rooms; keep that order on every path.
  const result = await client.query(`select 1 from rooms where room_id=$1 ${write ? "for no key update" : "for share"}`, [roomId]);
  return result.rowCount === 1;
}

async function pageAuthority(client: PoolClient, access: PageAccess, audience: IssueInput["audience"], write = false) {
  const { rows: [room] } = await client.query<{
    kind: string; status: string; owner_subject: string | null; room_type: string | null; cutoff: Date; published: boolean;
  }>(`
    select m.kind, m.status, m.owner_subject, r.room_type, m.access_until + m.grace_seconds * interval '1 second' as cutoff,
           coalesce(v.published, false) as published
    from integration_rooms m
    join rooms r on r.room_id=m.room_id and r.tenant_id=m.tenant_id
    join integration_tenants t on t.tenant_id=m.tenant_id and t.managed_by=m.managed_by
    left join integration_private_room_versions v on v.room_id=m.room_id and v.tenant_id=m.tenant_id
    where m.room_id=$1 and m.tenant_id=$2 and m.managed_by=$3
    ${write ? "for no key update of m" : "for share of m"}`, [access.roomId, access.tenantId, access.principal]);
  if (!room || (room.status !== "active" && room.status !== "paused") || (room.kind === "custom" && !room.published)) return null;

  let role: Role;
  if (audience === "viewer") {
    // The portal asserts explicit per-room viewing permission only for reference rooms with a shared audience.
    if (room.kind !== "reference" || room.room_type !== "standard") return null;
    role = "viewer";
  } else if (access.assignmentId === null && room.owner_subject === access.accountSubject && room.kind !== "demo-instance") {
    role = "owner";
  } else if (room.kind === "custom" && access.assignmentId && room.owner_subject !== access.accountSubject
    && await activeAssignmentId(client, access) === access.assignmentId) {
    role = "administrator";
  } else {
    return null;
  }
  return { role, paused: room.status === "paused", cutoff: room.cutoff };
}

async function readCredential(client: PoolClient, roomId: string, hash: string): Promise<Credential | undefined> {
  const result = await client.query<Credential>(`select room_id as "roomId", tenant_id as "tenantId", principal,
    subject as "accountSubject", role, assignment_id as "assignmentId", challenge, return_target as "returnTarget",
    origin, expires_at as "expiresAt"
    from managed_room_page_credentials where room_id=$1 and credential_hash=$2 for share`, [roomId, hash]);
  return result.rows[0];
}

/** Managed delivery, exact assignment and expiry are revalidated on the plugin transaction's own connection. */
export async function assertPostgresManagedRoomPagePluginAuthor(client: PoolClient, actor: RoomPluginPageSessionActor,
  source: (client: PoolClient, roomId: string) => Promise<RoomPageSource | null>, now: () => number,
  write: boolean): Promise<RoomPagePluginAccess> {
  if (actor.actorType !== "page-session" || !actor.portal || !actor.origin) throw new IdentityStorageError("identity_forbidden");
  const session = await readCredential(client, actor.scope.roomId, actor.tokenHash);
  if (!session || session.tenantId !== actor.scope.tenantId || session.roomId !== actor.scope.roomId
    || session.challenge !== null || session.origin !== actor.origin) throw new IdentityStorageError("identity_not_active");
  if (session.expiresAt.getTime() <= now()) throw new IdentityStorageError("identity_session_expired");
  const authority = await pageAuthority(client, session, session.role === "viewer" ? "viewer" : "manager", write);
  if (authority?.role !== session.role) throw new IdentityStorageError("identity_not_active");
  if (session.role === "viewer") throw new RoomPluginAccessError("plugin_author_forbidden");
  const room = await source(client, actor.scope.roomId);
  if (!room?.managed) throw new IdentityStorageError("identity_not_active");
  const assertCurrent = () => {
    const at = now();
    if (session.expiresAt.getTime() <= at) throw new IdentityStorageError("identity_session_expired");
    if (authority.paused || authority.cutoff.getTime() <= at) throw new IdentityStorageError("room_blocked");
  };
  assertCurrent();
  return { actorId: session.accountSubject, assertCurrent };
}

export function createPostgresManagedRoomPageSessions(pool: Pool,
  source: (client: PoolClient, roomId: string) => Promise<RoomPageSource | null>, now: () => number,
  observePage: PostgresPageObserver, controls: (client: PoolClient, roomId: string, tenantId: string) => PageControlStorage): ManagedRoomPageSessions {
  function authorized<T>(roomId: string, tokenHash: string, origin: string, write: boolean,
    effect: (client: PoolClient, room: RoomPageSource, session: Credential, checkAlive: () => void, cutoff: number) => T | Promise<T>): Promise<T | null> {
    return roomFenceTransaction(pool, {}, async (client, checkAlive) => {
      if (!await lockRoom(client, roomId, write)) return null;
      const session = await readCredential(client, roomId, tokenHash);
      if (!session || session.challenge !== null || session.origin !== origin || session.expiresAt.getTime() <= now()
        || (write && session.role === "viewer")) return null;
      const authority = await pageAuthority(client, session, session.role === "viewer" ? "viewer" : "manager", write);
      if (authority?.role !== session.role) return null;
      const room = await source(client, roomId);
      checkAlive();
      const at = now();
      if (!room?.managed || session.expiresAt.getTime() <= at) return null;
      const endedAccess = authority.cutoff.getTime() <= at;
      const result = await effect(client,
        { ...room, disabled: room.disabled || authority.paused, ended: room.ended || endedAccess, managedPageReadOnly: endedAccess },
        session, checkAlive, authority.cutoff.getTime());
      if (write) {
        const finishedAt = now();
        if (session.expiresAt.getTime() <= finishedAt) fail("identity_session_expired");
        if (!endedAccess && authority.cutoff.getTime() <= finishedAt) fail("room_blocked");
      }
      return result;
    });
  }
  return {
    issue(input) {
      return roomFenceTransaction(pool, {}, async client => {
        if (!await lockRoom(client, input.roomId, true)) return null;
        const authority = await pageAuthority(client, input, input.audience);
        if (!authority) return null;
        const issuedAt = now();
        const expiresAt = new Date(issuedAt + CODE_LIFETIME_MS);
        await client.query("delete from managed_room_page_credentials where room_id=$1 and expires_at <= $2", [input.roomId, new Date(issuedAt)]);
        await client.query(`delete from managed_room_page_credentials where credential_hash in (
          select credential_hash from managed_room_page_credentials where room_id=$1 and subject=$2
          order by issued_at desc, credential_hash offset $3
        )`, [input.roomId, input.accountSubject, MAX_CREDENTIALS_PER_ACCOUNT - 1]);
        await client.query(`insert into managed_room_page_credentials
          (credential_hash, room_id, tenant_id, principal, subject, role, assignment_id, challenge, return_target, origin, expires_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [input.codeHash, input.roomId, input.tenantId, input.principal,
          input.accountSubject, authority.role, input.assignmentId, input.challenge, input.returnTarget, input.origin, expiresAt]);
        return expiresAt;
      });
    },
    exchange(input) {
      return roomFenceTransaction(pool, {}, async client => {
        if (!await lockRoom(client, input.roomId, true)) return null;
        const code = await readCredential(client, input.roomId, input.codeHash);
        if (!code || code.challenge !== input.challenge || code.returnTarget !== input.returnTarget || code.origin !== input.origin
          || code.expiresAt.getTime() <= now()) return null;
        const authority = await pageAuthority(client, code, code.role === "viewer" ? "viewer" : "manager");
        const at = now();
        if (authority?.role !== code.role || code.expiresAt.getTime() <= at) return null;
        const expiresAt = new Date(at + SESSION_LIFETIME_MS);
        await client.query(`update managed_room_page_credentials
          set credential_hash=$2, challenge=null, expires_at=$3, issued_at=clock_timestamp() where credential_hash=$1`,
        [input.codeHash, input.tokenHash, expiresAt]);
        return expiresAt;
      });
    },
    async read(roomId, tokenHash, origin, release, observation = false) {
      await authorized(roomId, tokenHash, origin, false, async (client, room, session, checkAlive) => {
        const current = await observePage(client, roomId, room, session.role === "viewer" && observation === "monitor" ? false : observation);
        checkAlive();
        if (session.expiresAt.getTime() > now()) release(current, session.role);
      });
    },
    async readImage(roomId, tokenHash, origin, imageId, release) {
      await authorized(roomId, tokenHash, origin, false, async (client, room, session) => {
        if (!canReadRoomPageImages(room, true)) return;
        const bytes = await readRoomPageImage(client, roomId, imageId);
        if (bytes && session.expiresAt.getTime() > now()) release(bytes);
      });
    },
    updateSettings(roomId, tokenHash, origin, patch, upload) {
      return authorized(roomId, tokenHash, origin, true, async (client, room, session) => {
        const result = prepareRoomPageSettings(roomId, room, patch, session.accountSubject, upload);
        if (result?.kind === "updated") await saveRoomPageSettings(client, roomId, result.settings, result.gallery);
        if (result) await saveMonitorChange(client, roomId, monitorPageChange(result, Boolean(upload), now()));
        return result;
      });
    },
    manageReadKeys(roomId, tokenHash, origin, command) {
      return authorized(roomId, tokenHash, origin, command.type !== "list", async (client, room, session) => {
        if (session.role !== "owner" || !canUseRoomReadKeys(room)) return null;
        return { ...await managePostgresRoomReadKeys(client, roomId, command, now()), actorId: session.accountSubject };
      });
    },
    withControls(roomId, tokenHash, origin, write, effect) {
      return authorized(roomId, tokenHash, origin, write, async (client, room, session, checkAlive, cutoff) => {
        if (session.role === "viewer") return null;
        const protocol = await client.query("select minimum_protocol from room_identity_protocol_policy where singleton for share");
        if (protocol.rows[0]?.minimum_protocol !== 2) return null;
        const assertCurrent = () => {
          checkAlive();
          const at = now();
          if (session.expiresAt.getTime() <= at) fail("identity_session_expired");
          if (write && cutoff <= at) fail("room_blocked");
        };
        assertCurrent();
        return effect(controls(client, roomId, session.tenantId), room, { role: session.role, accountSubject: session.accountSubject }, assertCurrent);
      });
    },
    async revoke(roomId, tokenHash) {
      await pool.query("delete from managed_room_page_credentials where room_id=$1 and credential_hash=$2 and challenge is null", [roomId, tokenHash]);
    }
  };
}

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { RoomIdentityProof, RoomIdentityScope } from "./identity/contracts.js";
import { roomFenceTransaction } from "./identity/fence-transaction.js";
import { provisionPostgresStandaloneAdministrator, readPostgresRoomAdministratorRevision, revokePostgresAdministratorIdentities,
  standaloneStandardRoomSql } from "./identity/postgres.js";
import { UUID_PATTERN } from "./room-input.js";
import type { IntegrationOperationWriter } from "./storage-contracts.js";
import type { OperatorRoster, OperatorTarget, RosterResult } from "./storage-managed-room-administrators.js";

type StandaloneTarget = OperatorTarget & { kind: "standalone-standard" };
interface AssignmentRow {
  assignment_id: string;
  subject: string;
  assigned_at: Date;
  revoked_at: Date | null;
  identity_id: string;
  participant_id: string;
  auth_epoch: number;
  identity_active: boolean;
}

export type StandaloneEntryConsumption =
  | { ok: true; proof: RoomIdentityProof; assignmentId: string; returnContext: unknown; releaseUse: () => Promise<void> }
  | { ok: false; code: "grant_invalid" | "grant_revoked" | "room_closed" };

// For existing standalone rooms the persisted room key is also the external address.
export const standaloneTargetSlugSql = `case when r.room_id ~ '${UUID_PATTERN.source}' then null else r.room_id end`;
export const standaloneV2TargetSql = `(${standaloneStandardRoomSql})
  and exists (select 1 from room_identity_protocol_policy where singleton and minimum_protocol >= 2)`;
export const standaloneRoomEndedSql = `nullif(coalesce(a.lifecycle,r.session_control)->>'endedAt','') is not null`;

/** Caller holds the room fence. Recheck eligibility after acquiring it. */
export async function readStandaloneOperatorTarget(client: PoolClient, { tenantId, roomId }: RoomIdentityScope) {
  const { rows: [room] } = await client.query<{ externalSlug: string | null; closed: boolean; locked: boolean }>(`
    select ${standaloneTargetSlugSql} as "externalSlug",
      (r.status <> 'active' or r.disabled_at is not null or ${standaloneRoomEndedSql}) as closed,
      (nullif(coalesce(a.lifecycle,r.session_control)->>'lockedAt','') is not null) as locked
    from rooms r left join room_identity_authority_v2 a using (tenant_id,room_id)
    where r.tenant_id=$1 and r.room_id=$2 and ${standaloneV2TargetSql}`, [tenantId, roomId]);
  return room;
}

const assignmentItem = (row: AssignmentRow) => ({
  assignmentId: row.assignment_id, subject: row.subject, assignedAt: row.assigned_at.toISOString()
});

async function findAssignment(client: PoolClient, scope: RoomIdentityScope,
  filter: { subject?: string; assignmentId?: string }, lock: boolean): Promise<AssignmentRow | undefined> {
  const { rows: [assignment] } = await client.query<AssignmentRow>(`
    select a.assignment_id, a.subject, a.assigned_at, a.revoked_at, i.identity_id, i.participant_id, i.auth_epoch,
      (i.revoked_at is null and i.base_role='member'
        and i.provenance @> jsonb_build_object('kind','standalone-room-administrator','subject',a.subject,'assignmentId',a.assignment_id::text)
        and not coalesce(authority.lifecycle->'removedParticipants' ? i.participant_id,false)) as identity_active
    from room_administrator_assignments_v2 a
    join room_identities_v2 i using (tenant_id,room_id,identity_id)
    left join room_identity_authority_v2 authority using (tenant_id,room_id)
    where a.tenant_id=$1 and a.room_id=$2 and a.subject is not null and ($3::text is null or a.subject=$3)
      and (case when $4::uuid is null then a.revoked_at is null else a.assignment_id=$4 end)
    ${lock ? "for update of a" : ""}`, [scope.tenantId, scope.roomId, filter.subject ?? null, filter.assignmentId ?? null]);
  return assignment;
}

export function standaloneOperatorRoster(client: PoolClient, target: StandaloneTarget,
  room: { closed: boolean; locked: boolean }, subject: string, write: boolean, operations: IntegrationOperationWriter): OperatorRoster {
  const { tenantId, roomId } = target;
  const scope = [tenantId, roomId];
  const assignment = (assignmentId?: string) => findAssignment(client, target, { subject, assignmentId }, write);
  return {
    target,
    operations,
    async accessBlock() { return room.closed ? "room_closed" : null; },
    async execute(command): Promise<RosterResult> {
      const current = await readPostgresRoomAdministratorRevision(client, target);
      if (current !== command.expectedRevision) return { type: "revision_mismatch", revision: current };
      if (command.type === "assign") {
        const existing = await assignment();
        if (existing) return { type: "assign", revision: current, assignment: assignmentItem(existing), created: false };
        if (!command.displayName) throw new Error("standalone_administrator_name_required");
        const assignmentId = randomUUID();
        const identity = await provisionPostgresStandaloneAdministrator(client, target, { subject, assignmentId, displayName: command.displayName });
        await client.query(`insert into room_administrator_assignments_v2
          (tenant_id,room_id,assignment_id,identity_id,assigned_at,subject,revision) values ($1,$2,$3,$4,$5,$6,$7)`,
        [...scope, assignmentId, identity.identityId, identity.createdAt, subject, current + 1]);
        return { type: "assign", revision: current + 1, assignment: { assignmentId, subject, assignedAt: identity.createdAt }, created: true };
      }
      const existing = await assignment(command.assignmentId);
      if (!existing) return { type: "room_administrator_assignment_not_found" };
      if (existing.revoked_at) return { type: "revoke", assignmentId: command.assignmentId,
        revision: current, revokedAt: existing.revoked_at.toISOString() };
      const { rows: [revoked] } = await client.query<{ revoked_at: Date }>(`update room_administrator_assignments_v2
        set revoked_at=clock_timestamp(),revision=$4 where tenant_id=$1 and room_id=$2 and assignment_id=$3 returning revoked_at`,
      [...scope, command.assignmentId, current + 1]);
      const revokedAt = revoked.revoked_at.toISOString();
      await revokePostgresAdministratorIdentities(client, target, "standalone-room-administrator", command.assignmentId, revokedAt);
      return { type: "revoke", assignmentId: command.assignmentId, revision: current + 1, revokedAt };
    },
    async read(assignmentId) {
      const row = await assignment(assignmentId);
      if (!row) return null;
      return { ...target, ...assignmentItem(row), identityId: row.identity_id, participantId: row.participant_id,
        state: row.revoked_at ? "revoked" : "active", revokedAt: row.revoked_at?.toISOString() ?? null,
        revision: await readPostgresRoomAdministratorRevision(client, target) };
    },
    async entryBlock(assignmentId) {
      const row = await assignment(assignmentId);
      if (!row || row.revoked_at || !row.identity_active) return "room_administrator_assignment_not_found";
      return room.locked ? "room_closed" : null;
    },
    async issue(input, assignmentId) {
      // The assignment is locked by entryBlock before this insert.
      const { rowCount } = await client.query(`insert into room_administrator_entry_grants_v2
        (grant_id,tenant_id,room_id,assignment_id,code_hash,created_at,expires_at,return_context)
        select $1,$2,$3,$4,$5,statement_timestamp(),$6,$7 where $6::timestamptz > statement_timestamp()`,
      [input.grantId, tenantId, roomId, assignmentId, input.codeHash, input.expiresAt, input.returnContext ?? null]);
      return rowCount ? { grantId: input.grantId, roomId, subject, role: "member", purpose: "visit", maxUses: 1,
        usedCount: 0, expiresAt: input.expiresAt, revokedAt: null, revision: 1 } : "access_expired";
    }
  };
}

export function createStandaloneEntryStorage(pool: Pool) {
  /** Rooms → assignment → grant. The initial grant lookup is only a key lookup under the room lock. */
  const withEntry = <T>(scope: RoomIdentityScope, codeHash: string,
    effect: (client: PoolClient, assignment: AssignmentRow, grantId: string, room: { closed: boolean; locked: boolean }) => Promise<T>) =>
    roomFenceTransaction(pool, {}, async client => {
      const args = [scope.tenantId, scope.roomId];
      const held = await client.query("select 1 from rooms where tenant_id=$1 and room_id=$2 for update", args);
      if (!held.rowCount) return { ok: false, code: "grant_invalid" } as const;
      const target = await readStandaloneOperatorTarget(client, scope);
      if (!target) return { ok: false, code: "grant_invalid" } as const;
      const { rows: [key] } = await client.query<{ assignment_id: string; grant_id: string }>(`select assignment_id,grant_id
        from room_administrator_entry_grants_v2 where tenant_id=$1 and room_id=$2 and code_hash=$3`, [...args, codeHash]);
      if (!key) return { ok: false, code: "grant_invalid" } as const;
      const assignment = await findAssignment(client, scope, { assignmentId: key.assignment_id }, true);
      if (!assignment || assignment.revoked_at || !assignment.identity_active) return { ok: false, code: "grant_revoked" } as const;
      return effect(client, assignment, key.grant_id, target);
    });
  return {
    consume(scope: RoomIdentityScope, codeHash: string): Promise<StandaloneEntryConsumption> {
      const attemptId = randomUUID();
      const releaseUse = async () => {
        await withEntry(scope, codeHash, async (client, _assignment, grantId) => {
          await client.query(`update room_administrator_entry_grants_v2 set used_count=0, consume_attempt_id=null
            where grant_id=$1 and consume_attempt_id=$2 and used_count=1`, [grantId, attemptId]);
        });
      };
      let allocated = false;
      return withEntry(scope, codeHash, async (client, assignment, grantId, room): Promise<StandaloneEntryConsumption> => {
        if (room.closed || room.locked) return { ok: false, code: "room_closed" };
        const { rows: [grant] } = await client.query<{ return_context: unknown }>(`update room_administrator_entry_grants_v2
          set used_count=1, consume_attempt_id=$2 where grant_id=$1 and used_count=0 and expires_at>clock_timestamp()
          returning return_context`, [grantId, attemptId]);
        if (!grant) return { ok: false, code: "grant_invalid" };
        allocated = true;
        return {
          ok: true, assignmentId: assignment.assignment_id, returnContext: grant.return_context, releaseUse,
          proof: { ...scope, identityId: assignment.identity_id, participantId: assignment.participant_id, authEpoch: assignment.auth_epoch }
        };
      }).catch(async error => {
        if (allocated) await releaseUse().catch(() => undefined);
        throw error;
      });
    }
  };
}

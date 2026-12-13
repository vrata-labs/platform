import type { Pool, PoolClient } from "pg";
import { isRoomAdministratorAssignmentId } from "@vrata/shared-types";
import { assertActorSession, fail } from "./authority.js";
import { roomFenceTransaction } from "./fence-transaction.js";
import { loadPostgresRoomOwner, readPostgresRoomAdministratorRevision } from "./postgres.js";
import {
  assertRoomAdministratorOwner, assignRoomAdministrator, checkRosterRevision, revokeRoomAdministrator,
  roomAdministratorItem, roomAdministratorTarget,
  type RoomAdministratorAssignment, type RoomAdministratorResult, type RoomAdministratorStorage
} from "./room-administrators.js";

interface AssignmentRow {
  assignment_id: string;
  identity_id: string;
  assigned_at: Date;
  revoked_at: Date | null;
}

function readAssignment(row: AssignmentRow): RoomAdministratorAssignment {
  return { assignmentId: row.assignment_id, identityId: row.identity_id,
    assignedAt: row.assigned_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null };
}

export function createPostgresRoomAdministrators(pool: Pool, now: () => number, fencedClient?: PoolClient): RoomAdministratorStorage {
  return {
    execute(owner, command) {
      const { tenantId, roomId } = owner.proof;
      const scope = [tenantId, roomId];
      const execute = async (client: PoolClient): Promise<RoomAdministratorResult> => {
        // Same parent lock as identity changes; writers also exclude delegated effects
        // that hold the parent's SHARE fence.
        if (!fencedClient) {
          const held = await client.query(command.type === "list"
            ? "select 1 from rooms where tenant_id=$1 and room_id=$2 for share"
            : "select 1 from rooms where tenant_id=$1 and room_id=$2 for update", scope);
          if (!held.rowCount) fail("room_not_found");
        }
        const state = await loadPostgresRoomOwner(client, owner.proof, command.type === "assign" ? command.participantId : undefined);
        assertRoomAdministratorOwner(state, owner, now());
        const revision = await readPostgresRoomAdministratorRevision(client, owner.proof);
        if (command.type === "list") {
          const { rows } = await client.query<AssignmentRow & { participant_id: string; display_name: string }>(`
            select a.assignment_id,a.identity_id,a.assigned_at,a.revoked_at,i.participant_id,i.display_name
            from room_administrator_assignments_v2 a join room_identities_v2 i using (tenant_id,room_id,identity_id)
            where a.tenant_id=$1 and a.room_id=$2 and a.subject is null and a.revoked_at is null order by a.assigned_at,a.assignment_id`, scope);
          const items = rows.map(row => roomAdministratorItem(readAssignment(row), { participantId: row.participant_id, displayName: row.display_name }));
          return { type: "list", revision, items };
        }
        checkRosterRevision(revision, command.expectedRevision);
        if (command.type === "assign") {
          const target = roomAdministratorTarget(state, command.participantId);
          if (target.provenance.kind === "standalone-room-administrator") fail("identity_forbidden");
          const { rows: [existing] } = await client.query<AssignmentRow>(`select assignment_id,identity_id,assigned_at,revoked_at
            from room_administrator_assignments_v2 where tenant_id=$1 and room_id=$2 and identity_id=$3 and revoked_at is null`,
          [...scope, target.identityId]);
          const { record, result } = assignRoomAdministrator(existing && readAssignment(existing), target, revision, now());
          if (result.changed) {
            await client.query(`insert into room_administrator_assignments_v2
              (tenant_id,room_id,assignment_id,identity_id,assigned_at,revision) values ($1,$2,$3,$4,$5,$6)`,
            [...scope, record.assignmentId, record.identityId, record.assignedAt, result.revision]);
          }
          return result;
        }
        if (!isRoomAdministratorAssignmentId(command.assignmentId)) fail("invalid_identity_input");
        const { rows: [existing] } = await client.query<AssignmentRow>(`select assignment_id,identity_id,assigned_at,revoked_at
          from room_administrator_assignments_v2 where tenant_id=$1 and room_id=$2 and assignment_id=$3 and subject is null`,
        [...scope, command.assignmentId]);
        const { record, result } = revokeRoomAdministrator(existing && readAssignment(existing), revision, now());
        if (result.changed) {
          await client.query(`update room_administrator_assignments_v2 set revoked_at=$4,revision=$5
            where tenant_id=$1 and room_id=$2 and assignment_id=$3`, [...scope, record.assignmentId, record.revokedAt, result.revision]);
        }
        return result;
      };
      return fencedClient ? execute(fencedClient)
        : roomFenceTransaction(pool, {}, execute, () => { assertActorSession(owner, now()); return undefined; });
    }
  };
}

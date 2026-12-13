import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { roomFenceTransaction } from "./identity/fence-transaction.js";
import { revokePostgresAdministratorIdentities } from "./identity/postgres.js";
import type { PrivateRoomGuestAccess } from "./private-room-guest-access.js";
import type { IntegrationOperationWriter, IntegrationStore, ManagedRoomBlockReason, ManagedRoomGrantInput, ManagedRoomGrantIssueResult, ManagedRoomGrantRecord, RoomRecord } from "./storage-contracts.js";
import { PostgresIntegrationOperations } from "./storage-integration-operations.js";
import { insertManagedRoomGrant, managedRoomAccessBlockSql } from "./storage-managed-rooms.js";
import { createStandaloneEntryStorage, readStandaloneOperatorTarget, standaloneOperatorRoster, standaloneRoomEndedSql,
  standaloneTargetSlugSql, standaloneV2TargetSql } from "./storage-standalone-room-administrators.js";

export type ManagedRosterCommand =
  | { type: "list" }
  | { type: "assign"; subject: string; expectedRevision: number }
  | { type: "revoke"; assignmentId: string; expectedRevision: number };

export type ManagedRoomAdministratorMutation = Exclude<ManagedRosterCommand, { type: "list" }>;

interface AssignmentItem {
  assignmentId: string;
  subject: string;
  assignedAt: string;
}

export type RosterResult =
  | { type: "list"; revision: number; items: AssignmentItem[] }
  | { type: "assign"; revision: number; assignment: AssignmentItem; created: boolean }
  | { type: "revoke"; revision: number; assignmentId: string; revokedAt: string }
  | { type: "revision_mismatch"; revision: number }
  | { type: "room_administrator_assignment_not_found" };

interface AdministrationScope {
  tenantId: string;
  roomId: string;
  principal: string;
  accountSubject: string;
}

interface OwnerRoster {
  execute(): Promise<RosterResult>;
  operations: IntegrationOperationWriter;
}

export type AccountAdministratorTargetKind = "custom" | "demo-instance" | "standalone-standard";
interface OperatorScope extends AdministrationScope {
  kind: AccountAdministratorTargetKind;
  kid: string;
}

const operatorFixturePermitted = (keyParam: string) => `not exists (
  select 1 from integration_tenants fixture where fixture.tenant_id=r.tenant_id
    and fixture.account_admin_fixture_key_id <> ${keyParam})`;

export interface OperatorTarget {
  tenantId: string;
  roomId: string;
  kind: AccountAdministratorTargetKind;
  externalSlug: string | null;
}

export type AdministratorEntryMetadata = Pick<ManagedRoomGrantRecord,
  "grantId" | "roomId" | "role" | "subject" | "purpose" | "maxUses" | "usedCount" | "expiresAt" | "revokedAt" | "revision">;
export interface OperatorRoster {
  target: OperatorTarget;
  operations: IntegrationOperationWriter;
  accessBlock(): Promise<ManagedRoomBlockReason | null>;
  execute(command: { type: "assign"; expectedRevision: number; displayName?: string } | Extract<ManagedRosterCommand, { type: "revoke" }>): Promise<RosterResult>;
  read(assignmentId: string): Promise<(OperatorTarget & AssignmentItem & {
    state: "active" | "revoked"; revokedAt: string | null; revision: number;
    identityId?: string; participantId?: string;
  }) | null>;
  entryBlock(assignmentId: string): Promise<"room_administrator_assignment_not_found" | "scene_not_published" | "room_closed" | null>;
  issue(input: GrantInput, assignmentId: string): Promise<AdministratorEntryMetadata | Exclude<ManagedRoomGrantIssueResult, ManagedRoomGrantRecord>>;
}

type ScopedResult<T> = { value: T } | "room_not_found" | "room_administrator_forbidden";
type UpdateGuestAccessResult = ReturnType<IntegrationStore["updateManagedRoomAccess"]>;
type GrantInput = Pick<ManagedRoomGrantInput, "grantId" | "codeHash" | "expiresAt" | "returnContext" | "operationId">;

interface RoomAdministration {
  room: RoomRecord;
  assignmentId: string | null;
  operations: IntegrationOperationWriter;
  updateGuestAccess(revision: number, guestAccess: PrivateRoomGuestAccess, operationId: string): UpdateGuestAccessResult;
  issueGuestInvite(input: GrantInput & { expectedRoomRevision: number }): Promise<ManagedRoomGrantIssueResult>;
}

export interface ManagedRoomAdministratorStorage {
  readonly standaloneEntries: ReturnType<typeof createStandaloneEntryStorage>;
  withOwnerRoster<T>(scope: AdministrationScope, command: ManagedRosterCommand, call: (roster: OwnerRoster) => Promise<T>): Promise<ScopedResult<T>>;
  listOperatorTargets(operator: { principal: string; kid: string }): Promise<Array<OperatorTarget & { revision: number }>>;
  withOperatorRoster<T>(scope: OperatorScope, write: boolean, call: (roster: OperatorRoster) => Promise<T>): Promise<{ value: T } | "room_not_found">;
  withEntryAssignment<T>(scope: AdministrationScope, assignmentId: string, call: (entry: {
    operations: IntegrationOperationWriter;
    issue(input: GrantInput): Promise<ManagedRoomGrantIssueResult>;
  }) => Promise<T>): Promise<ScopedResult<T> | "scene_not_published">;
  withAdministration<T>(scope: AdministrationScope, options: { write?: boolean; expectedAssignmentId?: string | null },
    call: (administration: RoomAdministration) => Promise<T>): Promise<ScopedResult<T>>;
}

interface AssignmentRow {
  assignment_id: string;
  subject: string;
  assigned_at: Date;
}

function assignmentItem(row: AssignmentRow): AssignmentItem {
  return { assignmentId: row.assignment_id, subject: row.subject, assignedAt: row.assigned_at.toISOString() };
}

function operationWriter(client: PoolClient): IntegrationOperationWriter {
  const operations = new PostgresIntegrationOperations(client);
  return {
    beginIntegrationOperation: input => operations.begin(input),
    claimIntegrationOperation: (id, lease) => operations.claim(id, lease),
    completeIntegrationOperation: (id, outcome) => operations.complete(id, outcome),
    releaseIntegrationOperation: id => operations.release(id)
  };
}

async function lockAddressedRoom(client: PoolClient, scope: AdministrationScope, write: boolean) {
  const { rows: [room] } = await client.query<{ owner_subject: string }>(`
    select m.owner_subject from integration_rooms m
    join integration_tenants t on t.tenant_id = m.tenant_id and t.managed_by = m.managed_by
    join rooms r on r.room_id = m.room_id and r.tenant_id = m.tenant_id
    where m.tenant_id = $1 and m.room_id = $2 and m.managed_by = $3 and m.kind = 'custom' and m.owner_subject is not null
    ${write ? "for no key update of m" : "for share of m"}`, [scope.tenantId, scope.roomId, scope.principal]);
  return room;
}

async function lockRoomForWrite(client: PoolClient, scope: AdministrationScope) {
  // Identity transitions and effects fence on rooms; managed grant issue
  // and consumption fence on integration_rooms. Writers of both lock rooms first.
  return (await client.query("select 1 from rooms where tenant_id=$1 and room_id=$2 for update",
    [scope.tenantId, scope.roomId])).rowCount === 1;
}

export async function activeAssignmentId(client: PoolClient, scope: Pick<AdministrationScope, "roomId" | "accountSubject">): Promise<string | null> {
  const { rows: [active] } = await client.query<{ assignment_id: string }>(`select assignment_id from integration_room_administrators
    where room_id=$1 and subject=$2 and revoked_at is null`, [scope.roomId, scope.accountSubject]);
  return active?.assignment_id ?? null;
}

async function rosterRevision(client: PoolClient, roomId: string): Promise<number> {
  const { rows: [{ revision }] } = await client.query<{ revision: number }>(`
    select coalesce(max(revision), 0) as revision from integration_room_administrators where room_id = $1`, [roomId]);
  return revision;
}

/** Caller holds the room and integration fences and has verified the current owner. */
export function executeManagedOwnerRoster(client: PoolClient, scope: Pick<AdministrationScope, "tenantId" | "roomId">,
  command: ManagedRosterCommand): Promise<RosterResult> {
  return executeManagedRoster(client, scope, command);
}

async function executeManagedRoster(client: PoolClient, scope: Pick<AdministrationScope, "tenantId" | "roomId">,
  command: ManagedRosterCommand, revokeSubject: string | null = null): Promise<RosterResult> {
  const { roomId } = scope;
  const revision = await rosterRevision(client, roomId);
  if (command.type === "list") {
    const { rows } = await client.query<AssignmentRow>(`
      select assignment_id, subject, assigned_at from integration_room_administrators
      where room_id = $1 and revoked_at is null order by assigned_at, assignment_id`, [roomId]);
    return { type: "list", revision, items: rows.map(assignmentItem) };
  }
  if (revision !== command.expectedRevision) return { type: "revision_mismatch", revision };
  if (command.type === "assign") {
    const { rows: [existing] } = await client.query<AssignmentRow>(`
      select assignment_id, subject, assigned_at from integration_room_administrators
      where room_id = $1 and subject = $2 and revoked_at is null`, [roomId, command.subject]);
    if (existing) return { type: "assign", revision, assignment: assignmentItem(existing), created: false };
    const { rows: [created] } = await client.query<AssignmentRow>(`
      insert into integration_room_administrators (room_id, assignment_id, subject, revision)
      values ($1, $2, $3, $4) returning assignment_id, subject, assigned_at`,
    [roomId, randomUUID(), command.subject, revision + 1]);
    return { type: "assign", revision: revision + 1, assignment: assignmentItem(created), created: true };
  }
  const { rows: [existing] } = await client.query<{ revoked_at: Date | null }>(`
    select revoked_at from integration_room_administrators
    where room_id = $1 and assignment_id = $2 and ($3::text is null or subject = $3)`, [roomId, command.assignmentId, revokeSubject]);
  if (!existing) return { type: "room_administrator_assignment_not_found" };
  if (existing.revoked_at) {
    return { type: "revoke", revision, assignmentId: command.assignmentId, revokedAt: existing.revoked_at.toISOString() };
  }
  const { rows: [revoked] } = await client.query<{ revoked_at: Date }>(`
    update integration_room_administrators set revoked_at = clock_timestamp(), revision = $3
    where room_id = $1 and assignment_id = $2 returning revoked_at`, [roomId, command.assignmentId, revision + 1]);
  const revokedAt = revoked.revoked_at.toISOString();
  await revokePostgresAdministratorIdentities(client, scope, "managed-room-administrator", command.assignmentId, revokedAt);
  return { type: "revoke", revision: revision + 1, assignmentId: command.assignmentId, revokedAt };
}

export function createPostgresManagedRoomAdministrators(pool: Pool, storage: {
  getRoom(client: PoolClient, roomId: string): Promise<RoomRecord | null>;
  updateGuestAccess(client: PoolClient, roomId: string, revision: number, guestAccess: PrivateRoomGuestAccess,
    operationId: string): UpdateGuestAccessResult;
}): ManagedRoomAdministratorStorage {
  return {
    standaloneEntries: createStandaloneEntryStorage(pool),
    withOwnerRoster(scope, command, call) {
      return roomFenceTransaction(pool, {}, async client => {
        const write = command.type !== "list";
        if (write && !await lockRoomForWrite(client, scope)) return "room_not_found";
        const room = await lockAddressedRoom(client, scope, write);
        if (!room) return "room_not_found";
        if (room.owner_subject !== scope.accountSubject) return "room_administrator_forbidden";
        // Commit the roster and its saved response together, including on an uncertain commit or a retry.
        const value = await call({
          execute: () => executeManagedOwnerRoster(client, scope, command),
          operations: operationWriter(client)
        });
        return { value };
      });
    },
    async listOperatorTargets({ principal, kid }) {
      // One statement gives the worker a single snapshot of current targets and their roster revisions.
      const { rows } = await pool.query<OperatorTarget & { revision: number }>(`
        select ir.tenant_id as "tenantId", ir.room_id as "roomId", ir.kind, null as "externalSlug",
          coalesce((select max(a.revision) from integration_room_administrators a where a.room_id=ir.room_id), 0) as revision
        from integration_rooms ir
        join rooms r on r.room_id=ir.room_id and r.tenant_id=ir.tenant_id
        join integration_tenants t on t.tenant_id=ir.tenant_id and t.managed_by=ir.managed_by
        where ir.managed_by=$1 and ir.kind in ('custom', 'demo-instance')
          and ir.status='active' and ir.access_until + ir.grace_seconds * interval '1 second' > statement_timestamp()
          and ${operatorFixturePermitted("$2")}
        union all
        select r.tenant_id, r.room_id, 'standalone-standard', ${standaloneTargetSlugSql},
          coalesce((select max(roster.revision) from room_administrator_assignments_v2 roster
            where roster.tenant_id=r.tenant_id and roster.room_id=r.room_id), 0)
        from rooms r left join room_identity_authority_v2 a using (tenant_id,room_id)
        where ${standaloneV2TargetSql} and r.status='active' and r.disabled_at is null and not (${standaloneRoomEndedSql})
          and ${operatorFixturePermitted("$2")}
        order by "tenantId", "roomId"`, [principal, kid]);
      return rows;
    },
    withOperatorRoster(scope, write, call) {
      const { tenantId, roomId, kind, principal, kid, accountSubject } = scope;
      return roomFenceTransaction(pool, {}, async client => {
        const parent = await client.query(`select 1 from rooms r where r.tenant_id=$1 and r.room_id=$2
          and ${operatorFixturePermitted("$3")} ${write ? "for update" : "for share"}`, [tenantId, roomId, kid]);
        if (!parent.rowCount) return "room_not_found";
        if (kind === "standalone-standard") {
          const room = await readStandaloneOperatorTarget(client, scope);
          if (!room) return "room_not_found";
          return { value: await call(standaloneOperatorRoster(client, { tenantId, roomId, kind, externalSlug: room.externalSlug },
            room, accountSubject, write, operationWriter(client))) };
        }
        const target = await client.query(`select 1 from integration_rooms ir
          join integration_tenants t on t.tenant_id=ir.tenant_id and t.managed_by=ir.managed_by
          where ir.tenant_id=$1 and ir.room_id=$2 and ir.managed_by=$3 and ir.kind=$4 and ir.kind in ('custom', 'demo-instance')
          ${write ? "for no key update of ir" : "for share of ir"}`, [tenantId, roomId, principal, kind]);
        if (!target.rowCount) return "room_not_found";
        return { value: await call({
          target: { tenantId, roomId, kind, externalSlug: null },
          operations: operationWriter(client),
          async accessBlock() {
            const { rows: [room] } = await client.query<{ block: ManagedRoomBlockReason | null }>(
              `select ${managedRoomAccessBlockSql} as block from integration_rooms ir where ir.room_id=$1`, [roomId]);
            return room.block;
          },
          execute: command => executeManagedRoster(client, scope,
            command.type === "assign" ? { ...command, subject: accountSubject } : command, accountSubject),
          async read(assignmentId) {
            const { rows: [assignment] } = await client.query<AssignmentRow & { revoked_at: Date | null }>(`
              select assignment_id, subject, assigned_at, revoked_at from integration_room_administrators
              where room_id=$1 and assignment_id=$2 and subject=$3`, [roomId, assignmentId, accountSubject]);
            if (!assignment) return null;
            return { tenantId, roomId, kind, externalSlug: null, ...assignmentItem(assignment),
              state: assignment.revoked_at ? "revoked" : "active", revokedAt: assignment.revoked_at?.toISOString() ?? null,
              revision: await rosterRevision(client, roomId) };
          },
          async entryBlock(assignmentId) {
            if (await activeAssignmentId(client, scope) !== assignmentId) return "room_administrator_assignment_not_found";
            if (kind === "custom" && !(await client.query(
              "select 1 from integration_private_room_versions where room_id=$1 and published", [roomId])).rowCount) return "scene_not_published";
            return null;
          },
          issue: (input, assignmentId) => insertManagedRoomGrant(client, { ...input, roomId, subject: accountSubject,
            role: "member", purpose: "visit", maxUses: 1 }, assignmentId)
        }) };
      });
    },
    withEntryAssignment(scope, assignmentId, call) {
      return roomFenceTransaction(pool, {}, async client => {
        const room = await lockAddressedRoom(client, scope, true);
        if (!room) return "room_not_found";
        if (await activeAssignmentId(client, scope) !== assignmentId) return "room_administrator_forbidden";
        const published = await client.query("select 1 from integration_private_room_versions where room_id=$1 and published", [scope.roomId]);
        if (!published.rowCount) return "scene_not_published";
        return { value: await call({
          operations: operationWriter(client),
          issue: input => insertManagedRoomGrant(client, { ...input, roomId: scope.roomId, subject: scope.accountSubject,
            role: "member", purpose: "visit", maxUses: 1 }, assignmentId)
        }) };
      });
    },
    withAdministration(scope, options, call) {
      return roomFenceTransaction(pool, {}, async client => {
        const { roomId, accountSubject } = scope;
        if (options.write && !await lockRoomForWrite(client, scope)) return "room_not_found";
        const addressed = await lockAddressedRoom(client, scope, options.write === true);
        if (!addressed) return "room_not_found";
        const owner = addressed.owner_subject === accountSubject;
        const assignmentId = owner ? null : await activeAssignmentId(client, scope);
        if ((!owner && !assignmentId) || (options.expectedAssignmentId !== undefined && options.expectedAssignmentId !== assignmentId)) {
          return "room_administrator_forbidden";
        }
        const room = await storage.getRoom(client, roomId);
        if (!room?.managed) return "room_not_found";
        // Check authority before any saved reply, and keep it through the effect and saved result.
        return { value: await call({
          room, assignmentId, operations: operationWriter(client),
          updateGuestAccess: (revision, guestAccess, operationId) => storage.updateGuestAccess(client, roomId, revision, guestAccess, operationId),
          issueGuestInvite: input => insertManagedRoomGrant(client, { ...input, roomId, role: "guest", purpose: "invite", maxUses: 1 })
        }) };
      });
    }
  };
}

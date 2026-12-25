import type { Pool, PoolClient } from "pg";
import { privateRoomGuestGrantActive, type PrivateRoomGuestAccess } from "../private-room-guest-access.js";
import type { ManagedRoomKind, ManagedRoomGrantRecord } from "../storage-contracts.js";
import { IdentityStorageError, isAssignmentOnlyAdministratorIdentity, type IdentityPersistence, type IdentitySelection, type IdentityTransaction, type RoomIdentityPending, type RoomIdentityProof, type RoomIdentityRecord, type RoomIdentityRecovery, type RoomIdentityScope } from "./contracts.js";
import { createRoomIdentityStorage, emptyIdentityAuthority, provisionStandaloneAdministrator, revokeIdentityInTransaction } from "./store.js";
import { defaultSessionControl } from "../storage-room-records.js";
import { mapRoomInviteRow, mapWaitingRoomRequestRow } from "../storage-row-mappers.js";
import { assertMemoryEffect, type RoomEffectGuard, type RoomEffectActor } from "./effect-write-guard.js";
import { resolveRoomPageAuthority } from "../room-page-authority.js";
import { supportsStandardRoomOwner } from "./authority.js";
import { RoomFenceUnavailable } from "./fence-transaction.js";
import { insertSharedDemoVisit, loadSharedDemoVisits, reserveSharedDemoVisit } from "../shared-demo-rooms.js";

/** Caller holds the parent room fence. */
export async function loadPostgresRoomPageAuthority(client: PoolClient, proof: RoomIdentityProof) {
  return resolveRoomPageAuthority(await load(client, proof,
    { identityIds: [proof.identityId], pageAdministrators: true }, false, new Date().toISOString()), proof);
}

const iso = (date: Date | string) => new Date(date).toISOString();
const nullableIso = (date: Date | string | null) => date === null ? null : iso(date);
export const standaloneStandardRoomSql = `r.room_type='standard'
  and not exists (select 1 from integration_rooms m where m.room_id=r.room_id)
  and not exists (select 1 from shared_demo_rooms d where d.room_id=r.room_id)`;

/** Caller holds the room write lock and saves the assignment in the same transaction. */
export async function provisionPostgresStandaloneAdministrator(client: PoolClient, scope: RoomIdentityScope,
  input: Parameters<typeof provisionStandaloneAdministrator>[1]): Promise<RoomIdentityRecord> {
  const nowMs = Date.now();
  const state = await load(client, scope, { admissionCount: true }, false, new Date(nowMs).toISOString());
  if (!state) throw new IdentityStorageError("room_not_found");
  const identity = provisionStandaloneAdministrator(state, input, nowMs);
  await saveIdentity(client, identity);
  return identity;
}

/** Caller holds the parent-room share lock. No second pool client is acquired. */
export function loadPostgresRoomOwner(client: PoolClient, proof: RoomIdentityScope & { identityId: string }, participantId?: string): Promise<IdentityTransaction | null> {
  return load(client, proof, { identityIds: [proof.identityId], participantId }, false, new Date().toISOString());
}

export async function readPostgresRoomAdministratorRevision(client: PoolClient, scope: RoomIdentityScope): Promise<number> {
  const { rows: [{ revision }] } = await client.query<{ revision: number }>(`select coalesce(max(revision),0) as revision
    from room_administrator_assignments_v2 where tenant_id=$1 and room_id=$2`, [scope.tenantId, scope.roomId]);
  return revision;
}

/** Caller uses a consistent read snapshot or already holds the room fence. */
export async function loadPostgresRoomAdministratorAssignments(client: PoolClient, scope: RoomIdentityScope, identityIds: readonly string[] | null): Promise<Map<string, string>> {
  const { rows } = await client.query<{ identity_id: string; assignment_id: string }>(`select a.identity_id,a.assignment_id
    from room_administrator_assignments_v2 a join rooms r using (tenant_id,room_id)
    where a.tenant_id=$1 and a.room_id=$2 and ($3::text[] is null or a.identity_id=any($3))
    and a.revoked_at is null and not exists (select 1 from integration_rooms where room_id=$2)
    and (a.subject is null or (r.room_type='standard' and exists (
      select 1 from room_identities_v2 i where i.tenant_id=a.tenant_id and i.room_id=a.room_id and i.identity_id=a.identity_id
        and i.provenance->>'kind'='standalone-room-administrator' and i.provenance->>'subject'=a.subject
        and i.provenance->>'assignmentId'=a.assignment_id::text)))`,
  [scope.tenantId, scope.roomId, identityIds]);
  return new Map(rows.map(row => [row.identity_id, row.assignment_id]));
}

async function loadManagedRoomAdministratorAssignments(client: PoolClient, scope: RoomIdentityScope,
  identityIds: readonly string[] | null, includeIndependentAccounts: boolean): Promise<Map<string, string>> {
  const { rows } = await client.query<{ identity_id: string; assignment_id: string }>(`
    select i.identity_id, a.assignment_id from room_identities_v2 i
    join integration_room_administrators a on a.room_id = i.room_id and a.subject = i.provenance->>'subject' and a.revoked_at is null
    join integration_grants g on g.room_id = i.room_id and g.tenant_id = i.tenant_id
      and g.grant_id::text = i.provenance->>'grantId' and g.subject = a.subject
    where i.tenant_id = $1 and i.room_id = $2 and i.revoked_at is null and g.revoked_at is null
      and ($3::text[] is null or i.identity_id = any($3))
      and (($4 and i.provenance->>'kind' = 'grant' and g.administrator_assignment_id is null)
         or (i.provenance->>'kind' in ('managed-room-administrator', 'operator-custom-room-administrator')
           and g.administrator_assignment_id = a.assignment_id
          and i.provenance->>'assignmentId' = a.assignment_id::text))`,
  [scope.tenantId, scope.roomId, identityIds, includeIndependentAccounts]);
  return new Map(rows.map(row => [row.identity_id, row.assignment_id]));
}

/** Revoke assignment-only identities in the roster transaction. Ordinary account
 * identities and their authority slots do not depend on the assignment. */
export async function revokePostgresAdministratorIdentities(client: PoolClient, scope: RoomIdentityScope,
  kind: "managed-room-administrator" | "standalone-room-administrator", assignmentId: string, revokedAt: string) {
  const kinds = kind === "managed-room-administrator" ? [kind, "operator-custom-room-administrator"] : [kind];
  const { rows } = await client.query<{ identity_id: string }>(`select identity_id from room_identities_v2
    where tenant_id=$1 and room_id=$2 and revoked_at is null and provenance->>'kind'=any($3::text[])
      and provenance->>'assignmentId'=$4`, [scope.tenantId, scope.roomId, kinds, assignmentId]);
  if (!rows.length) return;
  const state = await load(client, scope, { identityIds: rows.map(row => row.identity_id) }, false, revokedAt);
  if (!state) throw new IdentityStorageError("room_not_found");
  for (const identity of state.identities.values()) revokeIdentityInTransaction(state, identity, identity.authEpoch, revokedAt);
  // The media reconciler evicts this lineage without retiring the room of independent participants.
  state.requestManagedMediaRotation = false;
  await save(client, state);
}

/** Caller already holds the room fence on this same connection. The clock is read after the awaited load. */
export async function assertPostgresEffect(client: PoolClient, guard: RoomEffectGuard, now: () => number = Date.now,
  options: { pollingRead?: boolean; serverAdmission?: boolean } = {}): Promise<RoomEffectActor> {
  const state = await load(client, guard, { identityIds: [guard.identityId],
    roomAdministrators: guard.roomAdministratorAssignmentId !== undefined || guard.expectNoRoomAdministratorAssignment,
    serverIdentityId: options.serverAdmission ? guard.identityId : undefined,
    checkManagedAccess: options.pollingRead ? "nowait" : true }, false, new Date().toISOString());
  if (!state || state.minimumProtocol < 2) throw new IdentityStorageError("room_not_found");
  return assertMemoryEffect(state, guard, now());
}

async function load(client: PoolClient, scope: RoomIdentityScope, selection: IdentitySelection & { serverIdentityId?: string },
  lock: boolean, currentAt: string): Promise<IdentityTransaction | null> {
  const binding = await client.query(`select r.tenant_id, r.room_id, room_type, owner_participant_id, visibility, guest_allowed, r.status, disabled_at, session_control,
    r.xmin::text as media_observation_version, media_incarnation, d.enabled as shared_demo_enabled,
    (${standaloneStandardRoomSql}) as standalone_standard,
    (exists (select 1 from integration_rooms m where m.room_id=r.room_id)
      or (r.room_type='standard' and exists (select 1 from integration_tenants t where t.tenant_id=r.tenant_id))) as managed,
    (select m.kind from integration_rooms m where m.room_id=r.room_id and m.tenant_id=r.tenant_id
      and (m.kind='demo-instance' or (m.kind='custom' and m.owner_subject is not null))) as managed_roster_kind
    from rooms r left join shared_demo_rooms d on d.room_id=r.room_id
    where r.tenant_id = $1 and r.room_id = $2 ${lock ? "for update of r" : ""}`, [scope.tenantId, scope.roomId]);
  const room = binding.rows[0];
  if (!room) return null;
  const protocol = (await client.query(`select minimum_protocol from room_identity_protocol_policy where singleton=true ${lock ? "for share" : ""}`)).rows[0];
  if (!protocol || !Number.isSafeInteger(protocol.minimum_protocol)) throw new Error("identity_protocol_policy_missing");
  const rawPending = selection.pendingId ? (await client.query(`select * from room_identity_pending_v2 where tenant_id=$1 and room_id=$2 and pending_id=$3`,
    [scope.tenantId, scope.roomId, selection.pendingId])).rows[0] : null;
  const pending: RoomIdentityPending | null = rawPending ? {
    tenantId: rawPending.tenant_id, roomId: rawPending.room_id, pendingId: rawPending.pending_id,
    inviteId: rawPending.invite_id, requestId: rawPending.request_id, participantId: rawPending.participant_id,
    displayName: rawPending.display_name, secretHash: rawPending.secret_hash, createdAt: iso(rawPending.created_at),
    expiresAt: iso(rawPending.expires_at), activatedAt: nullableIso(rawPending.activated_at)
  } : null;
  const rawInvite = selection.inviteTokenHash || pending ? (await client.query(`select invite_id, room_id, token_hash, role, protocol_version, waiting_room_enabled,
    created_at, expires_at, revoked_at, created_by, revoked_by from room_invites where room_id=$1
    and ${selection.inviteTokenHash ? "token_hash" : "invite_id"}=$2 ${lock ? "for share" : ""}`,
  [scope.roomId, selection.inviteTokenHash ?? pending?.inviteId])).rows[0] : null;
  const rawWaiting = pending ? (await client.query(`select * from room_waiting_requests where room_id=$1 and request_id=$2 ${lock ? "for share" : ""}`,
    [scope.roomId, pending.requestId])).rows[0] : null;
  const open = rawInvite && selection.inviteTokenHash ? (await client.query(`select count(*) filter (where activated_at is null and expires_at>$4)::integer as room,
    count(*) filter (where invite_id=$3 and activated_at is null and expires_at>$4)::integer as invite,
    count(*)::integer as lifetime_room from room_identity_pending_v2
    where tenant_id=$1 and room_id=$2`,
  [scope.tenantId, scope.roomId, rawInvite.invite_id, currentAt])).rows[0] : null;
  const authority = (await client.query(`select * from room_identity_authority_v2 where tenant_id=$1 and room_id=$2`, [scope.tenantId, scope.roomId])).rows[0];
  const lifecycle = authority?.lifecycle ?? room.session_control;
  const sharedDemo: IdentityTransaction["sharedDemo"] = room.shared_demo_enabled === null ? undefined : {
    // Each new visit gets its own participant ID, so codec 2 can retire it without an auth epoch.
    canAdmit: room.shared_demo_enabled && protocol.minimum_protocol >= 2 && !room.managed && room.room_type === "standard"
      && room.visibility === "unlisted" && !room.guest_allowed && room.status === "active" && !room.disabled_at
      && !lifecycle?.lockedAt && !lifecycle?.endedAt
  };
  if (sharedDemo?.canAdmit && lock && selection.admitPublicGuest) {
    sharedDemo.initialUntilMs = await reserveSharedDemoVisit(client, scope.roomId);
  }
  const raw = selection.recoveryId ? (await client.query(`select * from room_identity_recoveries_v2 where tenant_id=$1 and room_id=$2 and recovery_id=$3`, [scope.tenantId, scope.roomId, selection.recoveryId])).rows[0] : null;
  const recovery: RoomIdentityRecovery | null = raw ? {
    tenantId: raw.tenant_id, roomId: raw.room_id, recoveryId: raw.recovery_id,
    targetParticipantId: raw.target_participant_id, targetIdentityId: raw.target_identity_id, targetRole: raw.target_role,
    expectedAuthEpoch: raw.expected_auth_epoch, expectedAuthorityRevision: raw.expected_authority_revision,
    secretHash: raw.secret_hash, issuedBy: raw.issued_by, createdAt: iso(raw.created_at), expiresAt: iso(raw.expires_at), consumedAt: nullableIso(raw.consumed_at)
  } : null;
  const identityV2 = protocol.minimum_protocol >= 2;
  const personalV2 = identityV2 && room.room_type === "personal";
  const standardPageRoster = selection.pageAdministrators && identityV2 && !sharedDemo
    && supportsStandardRoomOwner({ roomId: scope.roomId, roomType: room.room_type }, room.managed);
  const managedCustom = room.managed_roster_kind === "custom";
  const managedRoster = identityV2 && (managedCustom || room.managed_roster_kind === "demo-instance");
  const accountRoster = managedRoster || identityV2 && room.standalone_standard;
  const loadAssignments = managedRoster
    ? (db: PoolClient, room: RoomIdentityScope, ids: readonly string[] | null) => loadManagedRoomAdministratorAssignments(db, room, ids, managedCustom)
    : loadPostgresRoomAdministratorAssignments;
  const selectedAdministrators = (selection.screenPublishers && (personalV2 || accountRoster))
    || (selection.administratorTargets && (personalV2 || standardPageRoster || accountRoster))
    ? await loadAssignments(client, scope, null) : undefined;
  const ids = [...(selection.identityIds ?? []), ...(recovery?.targetIdentityId ? [recovery.targetIdentityId] : []),
    ...(selectedAdministrators?.keys() ?? []),
    ...(selection.screenPublishers || selection.authoritySlots ? [authority?.host_identity_id, authority?.presenter_identity_id].filter((id): id is string => typeof id === "string") : []),
    ...(selection.authoritySlots && typeof authority?.owner_identity_id === "string" ? [authority.owner_identity_id] : [])];
  const participantId = selection.participantId ?? recovery?.targetParticipantId ?? null;
  const participantIds = [...(selection.participantIds ?? [])];
  const accountSubject = selection.accountSubject ?? null;
  const rows = !sharedDemo && (ids.length || participantId !== null || participantIds.length || accountSubject !== null) ? (await client.query(`select * from room_identities_v2
    where tenant_id=$1 and room_id=$2 and (identity_id=any($3::text[]) or participant_id=$4 or participant_id=any($5::text[])
      or (provenance->>'subject' = $6 and (provenance->>'kind' = 'grant'
         or (provenance->>'kind' in ('managed-room-administrator', 'operator-custom-room-administrator')
           and provenance->>'assignmentId' = $7))))`,
   [scope.tenantId, scope.roomId, ids, participantId, participantIds, accountSubject, selection.managedAdministratorAssignmentId ?? null])).rows : [];
  const identities = sharedDemo?.canAdmit && (ids.length || participantId !== null || participantIds.length)
    ? await loadSharedDemoVisits(client, scope, ids, participantId === null ? participantIds : [...participantIds, participantId])
    : new Map<string, RoomIdentityRecord>(rows.map(row => [row.identity_id, {
    tenantId: row.tenant_id, roomId: row.room_id, identityId: row.identity_id, participantId: row.participant_id,
    authEpoch: row.auth_epoch, baseRole: row.base_role, provenance: row.provenance, displayName: row.display_name,
    createdAt: iso(row.created_at), revokedAt: nullableIso(row.revoked_at)
  }]));
  const assignmentOnly = accountRoster && [...identities.values()].some(isAssignmentOnlyAdministratorIdentity);
  // Effects already hold a parent-room lock; transitions acquire it in load.
  // Access settings can change independently of that lock.
  const checkManagedAccess = (selection.serverIdentityId !== undefined && room.managed
    || managedRoster && (managedCustom && selection.roomAdministrators || assignmentOnly)) && selection.checkManagedAccess;
  const managedAccess = checkManagedAccess
    ? (await client.query<{ status: string; cutoff: Date; owner_subject: string | null; kind: ManagedRoomKind; guest_access: PrivateRoomGuestAccess }>(
      `select status, owner_subject, kind, guest_access, access_until + grace_seconds * interval '1 second' as cutoff
        from integration_rooms where room_id=$1 and tenant_id=$2 for share${checkManagedAccess === "nowait" ? " nowait" : ""}`,
      [scope.roomId, scope.tenantId])).rows[0]
    : undefined;
  if (checkManagedAccess && !managedAccess) throw new IdentityStorageError("room_blocked");
  const provenance = selection.serverIdentityId && identities.get(selection.serverIdentityId)?.provenance;
  if (managedAccess?.kind === "custom" && provenance && provenance.kind === "grant" && provenance.role === "guest") {
    // The room and its access mode are pinned. A grant can be withdrawn before the
    // enforcer revokes the identity, so pin the guest grant through release as well.
    const { rows: [grant] } = await client.query<Pick<ManagedRoomGrantRecord, "role" | "purpose" | "tenantId" | "roomId" | "revokedAt">
      & { publishedVersionId: string }>(`select g.role, g.purpose, g.tenant_id as "tenantId", g.room_id as "roomId",
        g.revoked_at::text as "revokedAt", v.version_id::text as "publishedVersionId"
        from integration_grants g join integration_private_room_versions v using (tenant_id, room_id)
        where g.grant_id=$1 and g.room_id=$2 and g.tenant_id=$3 and v.published for share of g, v`,
      [provenance.grantId, scope.roomId, scope.tenantId]);
    if (!privateRoomGuestGrantActive({ tenantId: scope.tenantId, roomId: scope.roomId, roomType: room.room_type,
      managed: { kind: managedAccess.kind, guestAccess: managedAccess.guest_access,
        ownerSubject: managedAccess.owner_subject, publishedVersionId: grant?.publishedVersionId } }, grant ?? null)) {
      throw new IdentityStorageError("identity_forbidden");
    }
  }
  const roomAdministratorAssignments = selectedAdministrators ?? (((selection.roomAdministrators || selection.pageAdministrators) && personalV2
    || standardPageRoster || assignmentOnly) && identities.size
    ? await loadAssignments(client, scope, [...identities.keys()]) : undefined);
  const roomAdministratorRevision = selection.roomAdministratorRevision && (personalV2 || standardPageRoster || managedRoster || assignmentOnly)
    ? (managedRoster
      ? (await client.query<{ revision: number }>("select coalesce(max(revision),0) as revision from integration_room_administrators where room_id=$1",
        [scope.roomId])).rows[0].revision
      : await readPostgresRoomAdministratorRevision(client, scope))
    : undefined;
  const managedAdministratorAdmission = managedRoster && selection.managedAdministratorAssignmentId !== undefined
    ? (await client.query<{ kind: "custom" | "demo-instance" }>(`select m.kind from integration_room_administrators a
        join integration_rooms m using (room_id)
        where a.room_id=$1 and a.subject=$2 and a.assignment_id=$3 and a.revoked_at is null
          and m.status='active' and m.access_until + m.grace_seconds * interval '1 second' > clock_timestamp()
          and (m.kind='demo-instance' or (m.kind='custom' and exists (
            select 1 from integration_private_room_versions v where v.room_id=a.room_id and v.published)))
        for share of m`,
      [scope.roomId, accountSubject, selection.managedAdministratorAssignmentId])).rows[0]?.kind
    : undefined;
  const identityCount = selection.admissionCount && !sharedDemo ? (await client.query(`select count(*)::integer as total from room_identities_v2
    where tenant_id=$1 and room_id=$2`, [scope.tenantId, scope.roomId])).rows[0]?.total as number : null;
  return {
    roomObservationVersion: `pg:${room.media_observation_version}`,
    mediaIncarnation: room.media_incarnation,
    minimumProtocol: protocol.minimum_protocol,
    roomManaged: room.managed || Boolean(sharedDemo),
    sharedDemo,
    standaloneStandard: room.standalone_standard,
    room: { tenantId: room.tenant_id, roomId: room.room_id, roomType: room.room_type, ownerParticipantId: room.owner_participant_id,
      visibility: room.visibility, guestAllowed: room.guest_allowed,
      status: room.status, disabledAt: nullableIso(room.disabled_at), sessionControl: room.session_control },
    authority: authority ? { tenantId: authority.tenant_id, roomId: authority.room_id, revision: authority.revision, lifecycle: authority.lifecycle,
      hostIdentityId: authority.host_identity_id, ownerIdentityId: authority.owner_identity_id, presenterIdentityId: authority.presenter_identity_id } : emptyIdentityAuthority(scope, room.session_control),
    identities, roomAdministratorAssignments, roomAdministratorRevision, managedAdministratorAdmission,
    managedAccess: managedAccess ? { status: managedAccess.status, cutoffMs: managedAccess.cutoff.getTime(),
      ownerSubject: managedAccess.owner_subject ?? undefined } : undefined,
    identityCount, recovery, invite: rawInvite ? mapRoomInviteRow(rawInvite) : null,
    pending, waitingRequest: rawWaiting ? mapWaitingRoomRequestRow(rawWaiting) : null, waitingRequestNew: false,
    pendingCapacity: open ? { room: open.room, invite: open.invite, lifetimeRoom: open.lifetime_room } : null
  };
}

async function saveIdentity(client: PoolClient, identity: RoomIdentityRecord): Promise<void> {
  await client.query(`insert into room_identities_v2 (tenant_id,room_id,identity_id,participant_id,display_name,base_role,provenance,auth_epoch,created_at,revoked_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (tenant_id,room_id,identity_id)
    do update set auth_epoch=excluded.auth_epoch, revoked_at=excluded.revoked_at`, [identity.tenantId, identity.roomId, identity.identityId,
    identity.participantId, identity.displayName, identity.baseRole, JSON.stringify(identity.provenance), identity.authEpoch, identity.createdAt, identity.revokedAt]);
}

async function save(client: PoolClient, state: IdentityTransaction): Promise<void> {
  if (state.sharedDemo) {
    const visit = state.identities.values().next().value;
    if (state.sharedDemo.initialUntilMs === undefined || state.identities.size !== 1 || !visit
      || visit.baseRole !== "guest" || visit.provenance.kind !== "guest") throw new IdentityStorageError("identity_forbidden");
    await insertSharedDemoVisit(client, visit, state.sharedDemo.initialUntilMs);
    return;
  }
  // Canonicalise legacy defaults before installing the v2 authority boundary.
  // Later name/theme edits must not appear to mutate lifecycle merely because
  // the pre-migration JSON omitted nullable keys.
  if (state.minimumProtocol < 2) {
    await client.query(`update rooms set session_control=$3::jsonb where tenant_id=$1 and room_id=$2
      and not exists (select 1 from room_identity_authority_v2 where tenant_id=$1 and room_id=$2)`,
    [state.room.tenantId, state.room.roomId, JSON.stringify(defaultSessionControl(state.room.sessionControl))]);
  }
  for (const identity of state.identities.values()) await saveIdentity(client, identity);
  if (state.requestManagedMediaRotation) {
    // Removing access and retiring already-issued media credentials must commit together.
    await client.query("update integration_rooms set rotate_requested_at=clock_timestamp() where room_id=$1 and tenant_id=$2",
      [state.room.roomId, state.room.tenantId]);
  }
  const a = state.authority;
  await client.query(`insert into room_identity_authority_v2 (tenant_id,room_id,revision,host_identity_id,owner_identity_id,presenter_identity_id,lifecycle)
    values ($1,$2,$3,$4,$5,$6,$7::jsonb) on conflict (tenant_id,room_id) do update set revision=excluded.revision,
    host_identity_id=excluded.host_identity_id,owner_identity_id=excluded.owner_identity_id,presenter_identity_id=excluded.presenter_identity_id,lifecycle=excluded.lifecycle`,
  [a.tenantId, a.roomId, a.revision, a.hostIdentityId, a.ownerIdentityId, a.presenterIdentityId, JSON.stringify(a.lifecycle)]);
  const r = state.recovery;
  if (r) await client.query(`insert into room_identity_recoveries_v2 (tenant_id,room_id,recovery_id,target_participant_id,target_identity_id,target_role,
    expected_auth_epoch,expected_authority_revision,secret_hash,issued_by,created_at,expires_at,consumed_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) on conflict (tenant_id,room_id,recovery_id) do update set consumed_at=excluded.consumed_at`,
  [r.tenantId, r.roomId, r.recoveryId, r.targetParticipantId, r.targetIdentityId, r.targetRole, r.expectedAuthEpoch,
    r.expectedAuthorityRevision, r.secretHash, r.issuedBy, r.createdAt, r.expiresAt, r.consumedAt]);
  const w = state.waitingRequest;
  if (state.waitingRequestNew && w) await client.query(`insert into room_waiting_requests
    (request_id, room_id, invite_id, participant_id, display_name, status, created_at)
    values ($1,$2,$3,$4,$5,$6,$7)`, [w.requestId, w.roomId, w.inviteId, w.participantId, w.displayName, w.status, w.createdAt]);
  const pending = state.pending;
  if (pending) await client.query(`insert into room_identity_pending_v2
    (tenant_id,room_id,pending_id,invite_id,request_id,participant_id,display_name,secret_hash,created_at,expires_at,activated_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    on conflict (tenant_id,room_id,pending_id) do update set activated_at=excluded.activated_at`,
  [pending.tenantId, pending.roomId, pending.pendingId, pending.inviteId, pending.requestId, pending.participantId,
    pending.displayName, pending.secretHash, pending.createdAt, pending.expiresAt, pending.activatedAt]);
}

export function createPostgresRoomIdentities(pool: Pool, now = Date.now, fencedClient?: PoolClient) {
  async function transaction(scope: RoomIdentityScope, selection: IdentitySelection): Promise<IdentityTransaction | null>;
  async function transaction<T>(scope: RoomIdentityScope, selection: IdentitySelection, apply: (state: IdentityTransaction) => T): Promise<T>;
  async function transaction<T>(scope: RoomIdentityScope, selection: IdentitySelection, apply?: (state: IdentityTransaction) => T): Promise<T | IdentityTransaction | null> {
    if (fencedClient) {
      const state = await load(fencedClient, scope, selection, false, new Date(now()).toISOString());
      if (!apply) return state;
      if (!state) throw new IdentityStorageError("room_not_found");
      const result = apply(state);
      await save(fencedClient, state);
      return result;
    }
    const client = await pool.connect();
    let failedConnection: Error | undefined;
    // pg emits connection errors separately from rejecting the active query.
    const onError = (error: Error) => { failedConnection ??= error; };
    client.on("error", onError);
    try {
      await client.query(apply ? "begin" : "begin isolation level repeatable read read only");
      // Every writer locks the parent room first. Role transfer, recovery,
      // revocation and room deletion therefore have one serialisation point.
      const state = await load(client, scope, selection, Boolean(apply), new Date(now()).toISOString());
      if (!state && apply) throw new IdentityStorageError("room_not_found");
      const result = apply && state ? apply(state) : state;
      if (apply && state) await save(client, state);
      await client.query("commit");
      return result;
    } catch (error) {
      if (!failedConnection) await client.query("rollback").catch(onError);
      if (failedConnection) {
        if (!apply) throw new RoomFenceUnavailable(failedConnection);
        throw failedConnection;
      }
      if ((error as { code?: string })?.code === "23505") throw new IdentityStorageError("identity_conflict");
      throw error;
    } finally {
      client.release(failedConnection);
      client.off("error", onError);
    }
  }
  const persistence: IdentityPersistence = {
    read: (scope, selection) => transaction(scope, selection),
    transact: (scope, selection, apply) => transaction(scope, selection, apply)
  };
  return createRoomIdentityStorage(persistence, now);
}

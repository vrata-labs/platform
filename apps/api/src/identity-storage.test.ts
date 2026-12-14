import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { MemoryStorage, PostgresStorage, type Storage } from "./storage.js";
import { createRoomIdentityService } from "./identity/service.js";
import { IdentityStorageError, type RoomIdentityScope, type RoomIdentityProof } from "./identity/contracts.js";
import { pathToFileURL } from "node:url";

const secret = "test-only-identity-root-secret-32-bytes-minimum";
const admin = { actorType: "admin-token", actorId: "verified-platform-admin", role: "admin" } as const;
const code = (expected: string) => (error: unknown) => error instanceof IdentityStorageError && error.code === expected;

async function fixture(t: TestContext, backend: "memory" | "postgres") {
  let time = Date.now();
  const now = () => time;
  let storage: Storage;
  let pool: Pool | undefined;
  if (backend === "postgres") {
    assert.ok(process.env.VRATA_TEST_POSTGRES_URL, "CI identity contracts require real PostgreSQL");
    const schema = `identity_${randomUUID().replaceAll("-", "")}`;
    const adminPool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL });
    await adminPool.query(`create schema "${schema}"`);
    pool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL, max: 12, options: `-c search_path=${schema},public` });
    t.after(async () => { await pool!.end(); await adminPool.query(`drop schema "${schema}" cascade`); await adminPool.end(); });
    const postgres = new PostgresStorage(pool, now);
    await postgres.init();
    storage = postgres;
  } else storage = new MemoryStorage(now);
  // Schema setup takes several seconds on CI; align the injected clock before
  // issuing a short-lived invitation with real HTTP/storage issuance checks.
  time = Math.max(time, Date.now());
  const ids = storage.roomIdentities;
  const service = createRoomIdentityService(ids, secret, now);
  const makeRoom = async (personal = false, legacyId?: string, legacyHost = true) => {
    const roomId = randomUUID();
    const legacy = legacyId ?? `legacy-${randomUUID()}`;
    const room = await storage.createRoom({ roomId, tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Identity contracts",
      roomType: personal ? "personal" : "standard", ownerParticipantId: personal ? legacy : null,
      sessionControl: { hostParticipantId: legacyHost ? legacy : null } });
    return { scope: { roomId, tenantId: room.tenantId }, legacy };
  };
  const create = async (scope: RoomIdentityScope, role: "guest" | "member" | "host" = "member") => {
    // Internal fixture seeding only: public issuance uses the locked admit or
    // one-time recovery paths and never accepts caller-supplied provenance.
    const identity = await ids.create({ ...scope, displayName: "Identity fixture", baseRole: role === "guest" ? "guest" : "member",
      provenance: role === "guest" ? { kind: "guest" } : { kind: "invite", inviteId: "server-validated-invite", role } });
    return { identity, credential: createRoomIdentityCodec(secret).sign(identity, { nowSeconds: Math.floor(now() / 1000) }) };
  };
  const issueRecovery = (scope: RoomIdentityScope, participantId: string, role: "host" | "owner" = "host") => service.issueRecovery({
    ...scope, issuer: admin, targetRole: role, targetParticipantId: participantId, expiresAt: new Date(now() + 60_000).toISOString()
  });
  const issueV2Invite = (scope: RoomIdentityScope, role: "guest" | "member" | "presenter" | "host",
    input: { waitingRoomEnabled?: boolean; expiresInMs?: number } = {}) => storage.createRoomInviteV2({
    roomId: scope.roomId, tokenHash: randomBytes(32).toString("base64url"), role,
    waitingRoomEnabled: input.waitingRoomEnabled ?? false,
    expiresAt: new Date(now() + (input.expiresInMs ?? 60_000)).toISOString(), actor: admin
  });
  const mutationProof = (identity: RoomIdentityProof) => ({ ...identity, expiresAtSeconds: Math.floor(now() / 1000) + 900 });
  return { storage, ids, service, pool, now, mutationProof, advance: (ms: number) => { time += ms; }, makeRoom, create, issueRecovery, issueV2Invite };
}

for (const backend of ["memory", "postgres"] as const) {

  test(`${backend}: identity, authority and one-time recovery contract`, {
    skip: backend === "postgres" && !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI,
    timeout: 180_000
  }, async t => {
    const f = await fixture(t, backend);

    await t.test("two concurrent, conflicting waiting decisions have one final state", async () => {
      const f = await fixture(t, backend);
      await f.storage.identityProtocol.raise(2);
      const { scope } = await f.makeRoom(false, undefined, false);
      const invite = await f.issueV2Invite(scope, "member", { waitingRoomEnabled: true });
      const pending = await f.service.beginWaiting({ ...scope, inviteTokenHash: invite.tokenHash, displayName: "Decision race",
        expiresAt: new Date(f.now() + 60_000).toISOString() });
      const results = await Promise.allSettled(["approved", "rejected"].map(status => f.storage.updateWaitingRoomRequest(scope.roomId,
        pending.requestId, { status: status as "approved" | "rejected", decidedBy: "verified-host", decidedAt: new Date(f.now()).toISOString() })));
      assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
      const state = await f.storage.getWaitingRoomRequest(pending.requestId);
      const winner = results[0].status === "fulfilled" ? "approved" : "rejected";
      assert.equal(state?.status, winner);
      if (winner === "approved") {
        assert.equal((await f.service.redeemWaiting(pending.credential, scope)).identity.participantId, state?.participantId);
      } else await assert.rejects(f.service.redeemWaiting(pending.credential, scope), code("waiting_room_rejected"));
    });

    if (f.pool) await t.test("personal bootstrap rolls room and owner back together if authority cannot be written", async () => {
      const f = await fixture(t, backend);
      await f.storage.identityProtocol.raise(2);
      const name = `Atomic owner ${randomUUID()}`;
      await f.pool!.query("alter table room_identity_authority_v2 add constraint test_reject_personal_owner check (owner_identity_id is null)");
      try {
        await assert.rejects(f.storage.createPersonalOwnedRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name,
          displayName: "Owner" }), /test_reject_personal_owner/);
        assert.equal((await f.storage.listRooms()).filter(room => room.name === name).length, 0);
        assert.equal((await f.pool!.query("select count(*)::integer as count from room_identities_v2 where provenance->>'kind'='personal-owner'")).rows[0].count, 0);
      } finally { await f.pool!.query("alter table room_identity_authority_v2 drop constraint test_reject_personal_owner"); }
    });

    await t.test("concurrent host claims and transfers are CAS; role is not cached in credentials", async () => {
      const { scope } = await f.makeRoom();
      const [a, b] = await Promise.all([f.create(scope, "host"), f.create(scope, "host")]);
      const claims = await Promise.allSettled([f.service.claimHost(a.credential, scope, 0), f.service.claimHost(b.credential, scope, 0)]);
      assert.equal(claims.filter(item => item.status === "fulfilled").length, 1);
      const host = claims[0].status === "fulfilled" ? a : b;
      const [x, y] = await Promise.all([f.create(scope), f.create(scope)]);
      const transfers = await Promise.allSettled([f.service.transferHost(host.credential, scope, x.identity.identityId, 1),
        f.service.transferHost(host.credential, scope, y.identity.identityId, 1)]);
      assert.equal(transfers.filter(item => item.status === "fulfilled").length, 1);
      const next = transfers[0].status === "fulfilled" ? x : y;
      assert.equal((await f.service.resolveCredential(host.credential, scope))?.role, "member");
      assert.equal((await f.service.resolveCredential(next.credential, scope))?.role, "host");
      const renewed = await f.service.renewCredential(next.credential, scope);
      assert.equal(renewed.identity.identityId, next.identity.identityId);
      assert.notEqual(renewed.credential, next.credential);
      const foreign = await f.makeRoom();
      const outsider = await f.create(foreign.scope);
      await assert.rejects(f.service.transferHost(next.credential, scope, outsider.identity.identityId, 2), code("identity_not_active"));
    });

    await t.test("a concurrent revoke never leaves a revoked identity as host", async () => {
      const { scope } = await f.makeRoom();
      const host = await f.create(scope, "host"), target = await f.create(scope);
      await f.service.claimHost(host.credential, scope, 0);
      await Promise.allSettled([f.service.transferHost(host.credential, scope, target.identity.identityId, 1), f.ids.revoke(scope, target.identity.identityId, 1)]);
      const authority = await f.ids.authority(scope);
      assert.notEqual(authority?.hostIdentityId, target.identity.identityId);
      assert.equal(await f.service.resolveCredential(target.credential, scope), null);
    });

  });
}

test("Postgres upgrades pre-lifecycle authority rows without replacing their guards or resetting authority", {
  skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 120_000
}, async t => {
  const f = await fixture(t, "postgres");
  const { scope } = await f.makeRoom();
  const lockedAt = new Date(f.now()).toISOString();
  await f.storage.updateRoom(scope.roomId, { sessionControl: { lockedAt, lockedBy: "old-administrator" } });
  const host = await f.create(scope, "host");
  await f.ids.claimHost(f.mutationProof(host.identity), 0);
  // Reconstruct the released S2a authority shape. Its existing guard functions
  // and identity/recovery records remain present throughout this migration.
  await f.pool!.query(`drop trigger discard_room_read_keys_on_authority_change on room_identity_authority_v2;
    drop trigger vrata_identity_lifecycle_v2_monotonic on room_identity_authority_v2;
    drop function vrata_identity_lifecycle_v2_monotonic();
    alter table room_identity_authority_v2 drop column lifecycle`);
  const guards = async () => (await f.pool!.query(`select p.proname,p.prosrc from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname=current_schema() and p.proname like 'vrata_identity_%' and p.proname <> 'vrata_identity_lifecycle_v2_monotonic' order by p.proname`)).rows;
  const before = await guards();
  const upgraded = new PostgresStorage(f.pool!, f.now);
  await upgraded.init();
  assert.deepEqual(await guards(), before);
  const authority = await upgraded.roomIdentities.authority(scope);
  assert.equal(authority?.revision, 1);
  assert.equal(authority?.hostIdentityId, host.identity.identityId);
  assert.equal(authority?.lifecycle.lockedAt, lockedAt);
  assert.equal(authority?.lifecycle.lockedBy, "old-administrator");
  assert.equal(Object.hasOwn(authority!.lifecycle, "hostParticipantId"), false);
  assert.equal((await upgraded.roomIdentities.resolve(host.identity))?.role, "host");
  await f.ids.transition(scope, { actorType: "room-session", proof: host.identity, expiresAtSeconds: Math.floor(f.now() / 1000) + 600 }, 1, { type: "unlock" });
  assert.equal((await f.ids.authority(scope))?.lifecycle.lockedAt, null);
  const raw = await f.pool!.query("select session_control from rooms where room_id=$1", [scope.roomId]);
  assert.equal(raw.rows[0].session_control.lockedAt, lockedAt, "legacy JSON is frozen evidence, not a second authority writer");
  await f.create(scope, "guest");
  await f.ids.transition(scope, { actorType: "room-session", proof: host.identity, expiresAtSeconds: Math.floor(f.now() / 1000) + 600 }, 2, { type: "end" });
  await assert.rejects(f.pool!.query(`update room_identity_authority_v2 set revision=revision+1,lifecycle=jsonb_set(lifecycle,'{endedAt}','null') where room_id=$1`, [scope.roomId]), /nonmonotonic_identity_lifecycle/);
  await upgraded.init();
  assert.ok((await upgraded.roomIdentities.authority(scope))?.lifecycle.endedAt);
});

test("accepted boundary image reopens v2 schema and bound owner after a failed activation rollout", {
  skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 120_000
}, async t => {
  const modulePath = process.env.VRATA_BOUNDARY_ROLLBACK_STORAGE_MODULE;
  if (process.env.CI) assert.ok(modulePath, "CI requires the exact accepted B rollback image source");
  if (!modulePath) return;
  const f = await fixture(t, "postgres");
  await f.storage.identityProtocol.raise(2);
  const { room, identity } = await f.storage.createPersonalOwnedRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic",
    name: "Rollback-compatible owner", displayName: "Owner" });
  const { PostgresStorage: BoundaryStorage } = await import(pathToFileURL(modulePath).href);
  const boundary = new BoundaryStorage(f.pool!);
  await boundary.init();
  assert.equal(await boundary.identityProtocol.minimum(), 2);
  assert.equal((await boundary.roomIdentities.resolve(identity))?.role, "host");
  assert.equal((await boundary.roomIdentities.resolve(identity))?.isOwner, true);
  assert.equal((await boundary.updateRoom(room.roomId, { name: "Safe owner metadata during rollback" }))?.name, "Safe owner metadata during rollback");
  await assert.rejects(boundary.updateRoom(room.roomId, { ownerParticipantId: "spoofed" }), /room_identity_lifecycle_requires_v2/);
  assert.equal((await f.storage.getRoom(room.roomId))?.ownerParticipantId, identity.participantId);
  await f.storage.deleteRoom(room.roomId);
  await boundary.init();
  assert.equal(await boundary.identityProtocol.minimum(), 2);
});

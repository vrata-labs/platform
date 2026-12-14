import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseError, Pool, type PoolClient } from "pg";
import type { RoomRole } from "@vrata/shared-types";
import { signRoomSessionToken, verifyRoomSessionToken, type RoomSessionRoleSource } from "@vrata/shared-types/session-token";
import { PostgresStorage } from "../storage.js";
import type { LegacyAdmissionWriteInput, LegacyRoomCredentialSnapshot, RoomRecord, RoomSessionControlState } from "../storage-contracts.js";
import { IdentityStorageError } from "./contracts.js";
import { uncertainRoomCommit } from "./fence-transaction.js";
import { decideLegacyAdmissionWrite, LegacyAdmissionDeadlineExpired, planLegacyAdmissionWrite } from "./legacy-admission-write.js";
import { IdentityBoundaryError } from "./legacy-boundary.js";
import {
  LEGACY_CONTROL_ADMIN_ID, LegacyRoomControlInvariant, type LegacyControlActor, type LegacyRoomControlCommand, type LegacyRoomControlInput, type LegacyRoomPresence
} from "./legacy-room-control.js";
import { evaluateLegacyAdmission, type LegacyAdmissionRequest } from "./legacy-state-admission.js";

const PG_SKIP = !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI;
const SECRET = "legacy-room-control-locks-fixture-key";
const NOW = Date.parse("2026-10-01T00:00:00.000Z");
const HOUR = 3_600_000;
const MAC_EXP = NOW + 600_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** $1 is queued on $2 while holding no policy lock: rooms strictly before the policy. */
const NO_POLICY = `select $2=any(pg_blocking_pids($1)) and not exists(select 1 from pg_locks where pid=$1
  and relation='room_identity_protocol_policy'::regclass) as ok`;

type Session = Extract<LegacyControlActor, { kind: "session" }>;
type Scope = Pick<RoomRecord, "tenantId" | "roomId">;
const ADMIN: LegacyControlActor = { kind: "admin", actorId: LEGACY_CONTROL_ADMIN_ID };
const lock = (): LegacyRoomControlCommand => ({ type: "lock" });
const unlock = (): LegacyRoomControlCommand => ({ type: "unlock" });
const end = (): LegacyRoomControlCommand => ({ type: "end" });
const remove = (targetParticipantId: string, reason: string | null = null): LegacyRoomControlCommand => ({ type: "remove", targetParticipantId, reason });
const grant = (targetParticipantId: string): LegacyRoomControlCommand => ({ type: "grant-presenter", targetParticipantId });
const revoke = (targetParticipantId: string): LegacyRoomControlCommand => ({ type: "revoke-presenter", targetParticipantId });
const transfer = (targetParticipantId: string): LegacyRoomControlCommand => ({ type: "transfer-host", targetParticipantId });
const SAMPLED: readonly string[] = ["grant-presenter", "transfer-host"];
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

/** Live presence as the route wires it: a synchronous read of the current roster, each sample recorded. */
function roster() {
  const live = new Set<string>(), calls: string[] = [];
  const presence: LegacyRoomPresence = (roomId, participantId) => { calls.push(`${roomId}/${participantId}`); return live.has(`${roomId}/${participantId}`); };
  return { calls, presence, join: (roomId: string, participantId: string) => { live.add(`${roomId}/${participantId}`); },
    leave: (roomId: string, participantId: string) => { live.delete(`${roomId}/${participantId}`); } };
}

interface Fixture { s: PostgresStorage; peer: PostgresStorage; reader: PostgresStorage; clock: { now: number }; live: ReturnType<typeof roster>;
  pool: Pool; peerPool: Pool; probe: Pool; options: string }
async function fixture(t: TestContext): Promise<Fixture> {
  const clock = { now: NOW }, identityNow = () => clock.now, connectionString = process.env.VRATA_TEST_POSTGRES_URL;
  assert.ok(connectionString, "CI must supply VRATA_TEST_POSTGRES_URL");
  // Only the owned schema is on the path: init, probes and the floor never reach public.
  const schema = `legacy_control_locks_${randomUUID().replaceAll("-", "")}`, options = `-c search_path=${schema}`;
  // max 1: a second borrow inside the fence times out rather than silently passing.
  const root = new Pool({ connectionString, max: 1 }), pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000, options });
  const peerPool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000, options }), probe = new Pool({ connectionString, max: 12, options });
  t.after(async () => {
    await Promise.allSettled([pool.end(), peerPool.end(), probe.end()]);
    try { await root.query(`drop schema if exists "${schema}" cascade`); } finally { await root.end(); }
  });
  await root.query(`create schema "${schema}"`);
  const s = new PostgresStorage(pool, identityNow);
  await s.init();
  return { s, peer: new PostgresStorage(peerPool, identityNow), reader: new PostgresStorage(probe), clock, live: roster(), pool, peerPool, probe, options };
}

const seed = (f: Fixture, sessionControl: RoomSessionControlState = {}) =>
  f.s.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Control", visibility: "private", sessionControl });
const mac = (room: Scope, participantId: string, role: RoomRole = "host", roleSource: RoomSessionRoleSource = "trusted") => signRoomSessionToken({
  tenantId: room.tenantId, roomId: room.roomId, participantId, displayName: participantId, role, roleSource, permissions: [],
  sessionId: `session-${participantId}`, iat: NOW / 1000 - 60, exp: MAC_EXP / 1000, jti: `jti-${participantId}` }, SECRET);
/** The store actor from verified MAC claims only, as the route builds it: never the DTO, and the lease is the signed exp. */
function macActor(room: Scope, participantId: string, role?: RoomRole, roleSource?: RoomSessionRoleSource): Session {
  const verified = verifyRoomSessionToken(mac(room, participantId, role, roleSource), SECRET, { nowSeconds: NOW / 1000, roomId: room.roomId });
  assert.ok(verified.ok, "the fixture MAC verifies");
  const { tenantId, roomId, participantId: subject, role: signed, roleSource: source = "default", exp } = verified.payload;
  return { kind: "session", tenantId, roomId, participantId: subject, role: signed, roleSource: source, lease: { kind: "bearer", expiresAtMs: exp * 1000 } };
}
function input(f: Fixture, room: Scope, actor: LegacyControlActor, command: LegacyRoomControlCommand): LegacyRoomControlInput {
  return { scope: { tenantId: room.tenantId, roomId: room.roomId }, actor, command, hostControlsEnabled: true,
    ...(SAMPLED.includes(command.type) ? { presence: f.live.presence } : {}) };
}
/** The admission path: a real initial read, the pure evaluator and plan, then the pure decide over the store's fresh clones. */
async function planned(f: Fixture, room: RoomRecord, participantId: string, hash: string | null, rawBearer: string | null = null): Promise<LegacyAdmissionWriteInput> {
  const req: LegacyAdmissionRequest = Object.freeze({ mode: "admit", requestId: randomUUID(), explicitParticipantId: participantId, participantId,
    displayName: participantId, requested: { role: "member", roleSource: "default" } as const, inviteTokenHash: hash });
  const ctx = Object.freeze({ rawBearer, secret: SECRET, nowMs: f.clock.now, accessPolicyEnabled: true, hostControlsEnabled: true });
  const selector = { tenantId: room.tenantId, roomId: room.roomId, participantId, inviteTokenHash: hash };
  let initial!: LegacyRoomCredentialSnapshot;
  await f.s.releaseLegacyRoomCredential(selector, {}, fresh => { initial = fresh; return undefined; });
  const plan = planLegacyAdmissionWrite(evaluateLegacyAdmission(req, initial, ctx), req, initial, ctx);
  assert.ok(plan, "the initial admission plans a deferred write");
  return { selector, mode: plan.mode, deadline: plan.deadline, presentedBearerDeadline: plan.presentedBearerDeadline,
    displayName: plan.mode === "pending" ? plan.displayName : null, decide: (fresh, atMs) => decideLegacyAdmissionWrite(plan, req, fresh, { ...ctx, nowMs: atMs }) };
}

// Assertion output carries only fixed codes and SQLSTATEs, never a token, a row or a raw driver error.
function label(error: unknown): string {
  if (error instanceof assert.AssertionError) throw error;
  if (error instanceof LegacyAdmissionDeadlineExpired) return `expired:${error.kind}`;
  if (error instanceof LegacyRoomControlInvariant || error instanceof IdentityStorageError) return error.code;
  if (error instanceof IdentityBoundaryError) return `${error.status}:${error.reason}`;
  if (uncertainRoomCommit(error)) return "uncertain";
  if (error instanceof DatabaseError) return `db:${error.code}`;
  return "unexpected_error";
}
const control = (s: PostgresStorage, i: LegacyRoomControlInput) => s.applyLegacyRoomControl(i, {})
  .then(r => r.kind === "refused" ? `${r.status}:${r.error}:${r.reason ?? "-"}` : r.kind, label);
const ok = (pending: Promise<unknown>) => pending.then(value => typeof value === "boolean" ? String(value) : "ok", label);
function sqlstates(error: unknown): unknown[] {
  const codes: unknown[] = [];
  for (let depth = 0; depth < 8 && error instanceof Error; depth++) { codes.push((error as { code?: unknown }).code); error = error.cause; }
  return codes;
}

type Around = (sql: string, run: () => Promise<unknown>) => Promise<unknown>;
/** Wraps a max-1 pool's only client, which its next borrower reuses. Callers restore it in finally. */
async function borrowed(t: TestContext, pool: Pool, around: Around) {
  const client = await pool.connect();
  const pid = (await client.query("select pg_backend_pid() as pid")).rows[0].pid as number;
  client.release();
  const query = client.query.bind(client) as unknown as (...args: unknown[]) => Promise<unknown>;
  const hook = t.mock.method(client, "query", ((...args: unknown[]) => around(
    String(typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text).trim().toLowerCase(),
    () => query(...args))) as unknown as PoolClient["query"]);
  return { pid, restore: () => hook.mock.restore() };
}
const pidOf = async (pool: Pool) => (await borrowed({ mock: { method: () => ({ mock: { restore() {} } }) } } as unknown as TestContext, pool, () => Promise.resolve())).pid;
async function until(probe: Pool, sql: string, params: unknown[], what: string) {
  const stop = Date.now() + 10_000;
  while (!(await probe.query(sql, params)).rows[0].ok) { if (Date.now() > stop) assert.fail(what); await delay(10); }
}

test("Postgres: a control queued behind a concurrent init holds no policy lock, then applies; the policy signature survives", {
  skip: PG_SKIP, timeout: 120_000
}, async t => {
  const f = await fixture(t);
  const signature = `select minimum_protocol, media_namespace, (select md5(p.prosrc) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname=current_schema() and p.proname='vrata_identity_v2_room_boundary' and p.pronargs=0) as guard_hash
    from room_identity_protocol_policy where singleton=true`;
  const before = (await f.probe.query(signature)).rows[0];
  const initPool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL, max: 1, options: f.options });
  t.after(() => initPool.end());
  for (const command of [lock(), grant("p-2")]) {
    const r = await seed(f, { hostParticipantId: "host-1" }), reached = deferred(), proceed = deferred();
    f.live.join(r.roomId, "p-2");
    let paused = false;
    // Pause the real initializer at its policy ALTER batch, after its rooms ALTERs.
    const hook = await borrowed(t, initPool, async (sql, run) => {
      if (!paused && /alter table room_identity_protocol_policy/.test(sql)) { paused = true; reached.resolve(); await proceed.promise; }
      return run();
    });
    const initializing = ok(new PostgresStorage(initPool).init());
    let done: Promise<string> | undefined;
    try {
      const writerPid = await pidOf(f.pool);
      assert.equal(await Promise.race([reached.promise.then(() => "paused"), initializing]), "paused");
      await until(f.probe, `select exists(select 1 from pg_locks where pid=$1 and relation='rooms'::regclass
        and mode='AccessExclusiveLock' and granted) as ok`, [hook.pid], "init holds rooms AccessExclusive before its policy ALTER");
      done = control(f.s, input(f, r, macActor(r, "host-1"), command));
      await until(f.probe, NO_POLICY, [writerPid, hook.pid], `${command.type}: the control waits on rooms holding no policy lock`);
      proceed.resolve();
      assert.deepEqual([await initializing, await done], ["ok", "applied"], `${command.type}: no 40P01, and the control applies after init`);
    } finally { proceed.resolve(); await initializing; await done; hook.restore(); }
    assert.deepEqual((await f.probe.query(signature)).rows[0], before, "floor, namespace and guard hash survive reinit");
  }
});

test("Postgres: controls mixed with admission writes, releases, child and admin writers keep one lock order and never deadlock", {
  skip: PG_SKIP, timeout: 120_000
}, async t => {
  const f = await fixture(t), other = new PostgresStorage(f.probe, () => f.clock.now);
  const room = await seed(f), bound = await seed(f), scope = { tenantId: room.tenantId, roomId: room.roomId };
  const invite = await f.s.createRoomInvite({ roomId: room.roomId, tokenHash: `hash-${room.roomId}`, role: "member", protocolVersion: 1,
    waitingRoomEnabled: true, expiresAt: iso(NOW + HOUR) });
  const row = await f.s.createWaitingRoomRequest({ roomId: room.roomId, inviteId: invite.inviteId, participantId: "mixer", displayName: "mixer" });
  f.live.join(room.roomId, "p-2");
  const inputs: LegacyAdmissionWriteInput[][] = [];
  for (let round = 0; round < 6; round++) {
    inputs.push([await planned(f, room, `host-${round}`, null, mac(room, `host-${round}`)), await planned(f, room, `guest-${round}`, invite.tokenHash)]);
  }
  const commands = [lock(), remove("p-3"), grant("p-2"), revoke("p-2"), unlock(), end()], deadlocks: number[] = [];
  for (let round = 0; round < 6; round++) {
    const status = round % 2 ? "approved" : "rejected", at = iso(NOW), [claim, pending] = inputs[round]!;
    const results = await Promise.allSettled([
      f.s.applyLegacyRoomControl(input(f, room, ADMIN, commands[round]!), {}),
      other.applyLegacyRoomControl(input(f, room, macActor(room, "host-0"), transfer("p-2")), {}),
      f.peer.writeLegacyAdmission(pending!, {}), other.writeLegacyAdmission(claim!, {}),
      other.releaseLegacyRoomCredential({ ...scope, participantId: "mixer", inviteTokenHash: invite.tokenHash }, {}, () => undefined),
      other.withLegacyRoomEffect(scope, { roomWrite: true }, async scoped => {
        await scoped.updateWaitingRoomRequest(room.roomId, row.requestId, { status, decidedBy: "host" });
        await scoped.revokeRoomInvite(room.roomId, invite.inviteId, at, "host");
      }),
      other.revokeRoomInvite(room.roomId, invite.inviteId, at, "admin"),
      other.updateWaitingRoomRequest(room.roomId, row.requestId, { status, decidedBy: "admin" }),
      other.updateRoom(room.roomId, { name: `Round ${round}` }),
      ...(round === 5 ? [other.deleteRoom(room.roomId), other.roomIdentities.create({ tenantId: bound.tenantId, roomId: bound.roomId,
        displayName: "Bound", baseRole: "guest", provenance: { kind: "guest" } }), other.identityProtocol.raise(2)] : [])
    ]);
    for (const result of results) if (result.status === "rejected" && sqlstates(result.reason).includes("40P01")) deadlocks.push(round);
  }
  assert.deepEqual(deadlocks, [], "parent, policy, then child order never forms a cycle");
});

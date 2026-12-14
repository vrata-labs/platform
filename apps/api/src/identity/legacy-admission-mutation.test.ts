import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseError, Pool, type PoolClient } from "pg";
import { signRoomSessionToken } from "@vrata/shared-types/session-token";
import { MemoryStorage, PostgresStorage } from "../storage.js";
import type { LegacyAdmissionWriteInput, LegacyAdmissionWriteReceipt, LegacyRoomCredentialSnapshot, RoomRecord, Storage } from "../storage-contracts.js";
import { IdentityStorageError } from "./contracts.js";
import { uncertainRoomCommit } from "./fence-transaction.js";
import { decideLegacyAdmissionWrite, LegacyAdmissionDeadlineExpired, LegacyAdmissionWriteInvariant, planLegacyAdmissionWrite } from "./legacy-admission-write.js";
import { IdentityBoundaryError } from "./legacy-boundary.js";
import { evaluateLegacyAdmission, type LegacyAdmissionRequest } from "./legacy-state-admission.js";

const PG_SKIP = !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI;
const SECRET = "legacy-admission-store-fixture-key";
const NOW = Date.parse("2026-10-01T00:00:00.000Z");
const HOUR = 3_600_000;
const MAC_EXP = NOW + 600_000;
const WRITE = /^(update rooms|insert into room_waiting_requests)/;
const iso = (ms: number) => new Date(ms).toISOString();
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
/** Backends transitively queued behind $1, read from the server's own wait graph rather than a timer. */
const WAITERS = `with recursive w(pid) as (select a.pid from pg_stat_activity a where $1=any(pg_blocking_pids(a.pid))
  union select a.pid from pg_stat_activity a join w on w.pid=any(pg_blocking_pids(a.pid))) select count(*)>=$2 as ok from w`;

interface Clock { now: number; onRead?: () => void }
interface Fixture { s: Storage; peer: Storage; reader: Storage; clock: Clock; pool?: Pool; peerPool?: Pool; probe?: Pool; options?: string }

async function fixture(t: TestContext, postgres: boolean): Promise<Fixture> {
  const clock: Clock = { now: NOW };
  // The store's injected instant; a test may hook one read to schedule a later lapse.
  const identityNow = () => { const value = clock.now; clock.onRead?.(); return value; };
  if (!postgres) { const s = new MemoryStorage(identityNow); return { s, peer: s, reader: s, clock }; }
  const connectionString = process.env.VRATA_TEST_POSTGRES_URL;
  assert.ok(connectionString, "CI must supply VRATA_TEST_POSTGRES_URL");
  // Only the owned schema is on the path: init, fault triggers and the floor never reach public.
  const schema = `legacy_admission_${randomUUID().replaceAll("-", "")}`, options = `-c search_path=${schema}`;
  const root = new Pool({ connectionString, max: 1 });
  await root.query(`create schema "${schema}"`);
  // max 1: a second borrow inside a write times out rather than silently passing.
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000, options });
  const peerPool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000, options });
  const probe = new Pool({ connectionString, max: 12, options });
  t.after(async () => {
    await Promise.allSettled([pool.end(), peerPool.end(), probe.end()]);
    await root.query(`drop schema "${schema}" cascade`); await root.end();
  });
  const s = new PostgresStorage(pool, identityNow);
  await s.init();
  return { s, peer: new PostgresStorage(peerPool, identityNow), reader: new PostgresStorage(probe), clock, pool, peerPool, probe, options };
}

async function seed(f: Fixture, over: Partial<RoomRecord> = {}) {
  const room = await f.s.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Admission", visibility: "private", ...over });
  const invite = await f.s.createRoomInvite({ roomId: room.roomId, tokenHash: `hash-${room.roomId}`, role: "member", protocolVersion: 1,
    waitingRoomEnabled: true, expiresAt: iso(NOW + HOUR) });
  return { room, invite };
}
const mac = (room: RoomRecord, participantId: string, role: "host" | "member" = "host", expMs = MAC_EXP) => signRoomSessionToken({ tenantId: room.tenantId,
  roomId: room.roomId, participantId, displayName: participantId, role, roleSource: role === "host" ? "trusted" : "default", permissions: [],
  sessionId: `session-${participantId}`, iat: NOW / 1000 - 60, exp: expMs / 1000, jti: `jti-${participantId}` }, SECRET);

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
  // Unfrozen copies, so a caller can still mutate them after the call.
  return { selector: { ...selector }, mode: plan.mode, deadline: plan.deadline && { ...plan.deadline },
    presentedBearerDeadline: plan.presentedBearerDeadline && { ...plan.presentedBearerDeadline },
    displayName: plan.mode === "pending" ? plan.displayName : null,
    decide: (fresh, atMs) => decideLegacyAdmissionWrite(plan, req, fresh, { ...ctx, nowMs: atMs }) };
}

const summary = (receipt: LegacyAdmissionWriteReceipt) => receipt.kind === "pending" ? `pending:${receipt.created}`
  : receipt.kind === "refused" ? `refused:${receipt.reason}:${receipt.accessRequestId === undefined ? "-" : "row"}` : receipt.kind;
// Assertion output carries only fixed codes and SQLSTATEs, never a token, hash or raw driver error.
function label(error: unknown): string {
  if (error instanceof assert.AssertionError) throw error;
  if (error instanceof LegacyAdmissionDeadlineExpired) return `expired:${error.kind}`;
  if (error instanceof LegacyAdmissionWriteInvariant || error instanceof IdentityStorageError) return error.code;
  if (error instanceof IdentityBoundaryError) return `${error.status}:${error.reason}`;
  if (uncertainRoomCommit(error)) return "uncertain";
  if (error instanceof DatabaseError) return `db:${error.code}`;
  return "unexpected_error";
}
const write = (s: Storage, input: LegacyAdmissionWriteInput) => s.writeLegacyAdmission(input, {}).then(summary, label);
const ok = (pending: Promise<unknown>) => pending.then(() => "ok", label);

/** The committed truth for one subject: the host seat and that subject's waiting rows. */
async function facts(f: Fixture, roomId: string, participantId: string) {
  const room = await f.reader.getRoom(roomId);
  const rows = (await f.reader.listWaitingRoomRequests(roomId)).filter(row => row.participantId === participantId)
    .map(row => [row.requestId, row.status, row.displayName, row.createdAt, row.decidedAt ?? "", row.decidedBy ?? ""].join("|"));
  return { host: room?.sessionControl?.hostParticipantId ?? null, rows };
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
async function pidOf(pool: Pool) {
  const client = await pool.connect();
  try { return (await client.query("select pg_backend_pid() as pid")).rows[0].pid as number; } finally { client.release(); }
}
async function until(probe: Pool, sql: string, params: unknown[], what: string) {
  const stop = Date.now() + 10_000;
  while (!(await probe.query(sql, params)).rows[0].ok) { if (Date.now() > stop) assert.fail(what); await delay(10); }
}
/** Pauses a real write at a statement; `during` runs while every lock it took is held. */
async function paused(t: TestContext, f: Fixture, input: LegacyAdmissionWriteInput, at: string, during: (pid: number) => Promise<void>) {
  const reached = deferred(), gate = deferred();
  let armed = true;
  const hook = await borrowed(t, f.pool!, async (sql, run) => {
    if (armed && sql.startsWith(at)) { armed = false; reached.resolve(); await gate.promise; }
    return run();
  });
  const done = write(f.s, input);
  try {
    assert.equal(await Promise.race([reached.promise.then(() => "paused"), done]), "paused", `the write reaches ${at}`);
    await during(hook.pid);
  } finally { gate.resolve(); await done; hook.restore(); }
  return done;
}
function sqlstates(error: unknown): unknown[] {
  const codes: unknown[] = [];
  for (let depth = 0; depth < 8 && error instanceof Error; depth++) { codes.push((error as { code?: unknown }).code); error = error.cause; }
  return codes;
}

test("Postgres: parent, policy and child locks hold through COMMIT, and every lease is rechecked after SQL and before COMMIT", {
  skip: PG_SKIP, timeout: 120_000
}, async t => {
  const f = await fixture(t, true), probe = f.probe!, other = new PostgresStorage(probe);
  const nowait = (sql: string, params: unknown[]) => probe.query(`${sql} nowait`, params).then(() => "free", label);
  const policy = () => nowait("select 1 from room_identity_protocol_policy where singleton=true for update", []);
  // A host claim: the room FOR NO KEY UPDATE, which still admits KEY SHARE, and the policy FOR SHARE.
  const { room: seat } = await seed(f), claim = await planned(f, seat, "host-l", null, mac(seat, "host-l"));
  const queued: Array<Promise<string>> = [];
  assert.equal(await paused(t, f, claim, "commit", async pid => {
    assert.deepEqual([await nowait("select 1 from rooms where room_id=$1 for key share", [seat.roomId]),
      await nowait("select 1 from rooms where room_id=$1 for share", [seat.roomId]), await policy()], ["free", "db:55P03", "db:55P03"]);
    queued.push(ok(other.updateRoom(seat.roomId, { name: "Renamed" })), other.roomIdentities.create({ tenantId: seat.tenantId, roomId: seat.roomId,
      displayName: "Bound", baseRole: "guest", provenance: { kind: "guest" } }).then(() => "settled", () => "settled"));
    await until(probe, WAITERS, [pid, 2], "an admin update and a v2 binding wait on the claim");
  }), "host_ready");
  assert.deepEqual(await Promise.all(queued), ["ok", "settled"]);
  // A pending write: the room only FOR SHARE, then the policy, the invite and the subject's row.
  const { room: lobby, invite } = await seed(f);
  const row = await f.s.createWaitingRoomRequest({ roomId: lobby.roomId, inviteId: invite.inviteId, participantId: "guest-l", displayName: "guest-l" });
  const pending = await planned(f, lobby, "guest-l", invite.tokenHash), controls: Array<Promise<string>> = [];
  assert.equal(await paused(t, f, pending, "commit", async pid => {
    assert.deepEqual([await nowait("select 1 from rooms where room_id=$1 for share", [lobby.roomId]),
      await nowait("select 1 from rooms where room_id=$1 for no key update", [lobby.roomId]),
      await nowait("select 1 from room_invites where invite_id=$1 for update", [invite.inviteId]),
      await nowait("select 1 from room_waiting_requests where request_id=$1 for update", [row.requestId]), await policy()],
    ["free", "db:55P03", "db:55P03", "db:55P03", "db:55P03"]);
    controls.push(ok(other.revokeRoomInvite(lobby.roomId, invite.inviteId, iso(NOW), "admin")),
      ok(other.updateWaitingRoomRequest(lobby.roomId, row.requestId, { status: "approved", decidedBy: "admin" })));
    await until(probe, WAITERS, [pid, 2], "an invite revoke and a waiting decision wait on the pending write");
  }), "pending:false");
  assert.deepEqual(await Promise.all(controls), ["ok", "ok"]);

  // A same-key race: the loser's insert waits on the winner's uncommitted key, then re-reads and never inserts again.
  const { room: race, invite: raceInvite } = await seed(f);
  const winner = await planned(f, race, "racer", raceInvite.tokenHash), loser = await planned(f, race, "racer", raceInvite.tokenHash);
  const loserSql: string[] = [];
  const loserSpy = await borrowed(t, f.peerPool!, (sql, run) => { loserSql.push(sql); return run(); });
  let lost!: Promise<LegacyAdmissionWriteReceipt>;
  try {
    assert.equal(await paused(t, f, winner, "commit", async pid => {
      lost = f.peer.writeLegacyAdmission(loser, {});
      await until(probe, WAITERS, [pid, 1], "the loser's insert waits on the winner's natural key");
    }), "pending:true");
    const receipt = await lost, rows = (await facts(f, race.roomId, "racer")).rows;
    assert.deepEqual([summary(receipt), rows.length, receipt.kind === "pending" && rows[0]!.startsWith(`${receipt.accessRequestId}|pending|`)],
      ["pending:false", 1, true]);
    assert.ok(loserSql.some(sql => sql.startsWith("insert into room_waiting_requests")), "the loser reached its insert, then re-decided");
  } finally { loserSpy.restore(); await lost?.catch(() => undefined); }

  // The lease lapses during the actual statement, at its exact instant: the post-SQL check rolls back.
  const lapses = [["primary MAC", "host", MAC_EXP, "expired:bearer"], ["primary invite", "pending", NOW + HOUR, "expired:invite"],
    ["presented MAC", "presented", NOW + 30_000, "expired:bearer"]] as const;
  for (const [name, kind, lapse, expected] of lapses) {
    const { room, invite } = await seed(f), who = `lapse-${kind}`;
    const input = kind === "host" ? await planned(f, room, who, null, mac(room, who))
      : await planned(f, room, who, invite.tokenHash, kind === "presented" ? mac(room, who, "member", NOW + 30_000) : null);
    const sql: string[] = [];
    const hook = await borrowed(t, f.pool!, async (text, run) => {
      sql.push(text);
      const result = await run();
      if (WRITE.test(text)) f.clock.now = lapse;
      return result;
    });
    try { assert.equal(await write(f.s, input), expected, name); } finally { hook.restore(); f.clock.now = NOW; }
    assert.deepEqual([sql.some(text => WRITE.test(text)), sql.at(-1)], [true, "rollback"], `${name}: the statement ran, then rolled back`);
    assert.deepEqual(await facts(f, room.roomId, who), { host: null, rows: [] }, name);
  }
  // The gap after the effect resolves: a lapse scheduled behind its own post-SQL read is caught by the pre-COMMIT check.
  const { room: gap } = await seed(f), late = await planned(f, gap, "gap", null, mac(gap, "gap"));
  const sql: string[] = [], reads: number[] = [];
  const hook = await borrowed(t, f.pool!, async (text, run) => {
    sql.push(text);
    const result = await run();
    if (text.startsWith("update rooms")) f.clock.onRead = () => {
      reads.push(f.clock.now); f.clock.onRead = undefined;
      queueMicrotask(() => { f.clock.now = MAC_EXP; });
    };
    return result;
  });
  try { assert.equal(await write(f.s, late), "expired:bearer"); } finally { hook.restore(); f.clock.onRead = undefined; f.clock.now = NOW; }
  assert.deepEqual([reads, sql.includes("commit"), sql.at(-1)], [[NOW], false, "rollback"], "the effect resolved live and COMMIT was never sent");
  assert.equal((await facts(f, gap.roomId, "gap")).host, null);
});

test("Postgres: a write queued behind init holds no policy lock, and mixed legacy writers never deadlock", { skip: PG_SKIP, timeout: 120_000 }, async t => {
  const f = await fixture(t, true), probe = f.probe!;
  const signature = `select minimum_protocol, media_namespace, (select md5(p.prosrc) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname=current_schema() and p.proname='vrata_identity_v2_room_boundary' and p.pronargs=0) as guard_hash
    from room_identity_protocol_policy where singleton=true`;
  const before = (await probe.query(signature)).rows[0];
  assert.equal(before.minimum_protocol, 1);
  const initPool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL, max: 1, options: f.options });
  t.after(() => initPool.end());
  for (const kind of ["host", "pending"] as const) {
    const { room, invite } = await seed(f), who = `init-${kind}`;
    const input = kind === "host" ? await planned(f, room, who, null, mac(room, who)) : await planned(f, room, who, invite.tokenHash);
    const reached = deferred(), proceed = deferred();
    let held = false;
    // Pause the real initializer at its policy ALTER batch, after its rooms ALTERs.
    const hook = await borrowed(t, initPool, async (sql, run) => {
      if (!held && /alter table room_identity_protocol_policy/.test(sql)) { held = true; reached.resolve(); await proceed.promise; }
      return run();
    });
    const initializing = ok(new PostgresStorage(initPool).init());
    let done: Promise<string> | undefined;
    try {
      const writerPid = await pidOf(f.pool!);
      assert.equal(await Promise.race([reached.promise.then(() => "paused"), initializing]), "paused");
      await until(probe, `select exists(select 1 from pg_locks where pid=$1 and relation='rooms'::regclass
        and mode='AccessExclusiveLock' and granted) as ok`, [hook.pid], "init holds rooms AccessExclusive before its policy ALTER");
      done = write(f.s, input);
      await until(probe, `select $2=any(pg_blocking_pids($1)) and exists(select 1 from pg_locks where pid=$1 and relation='rooms'::regclass
        and mode='RowShareLock' and not granted) and not exists(select 1 from pg_locks where pid=$1
        and relation='room_identity_protocol_policy'::regclass) as ok`, [writerPid, hook.pid], `the ${kind} write waits on rooms holding no policy lock`);
      proceed.resolve();
      assert.deepEqual([await initializing, await done], ["ok", kind === "host" ? "host_ready" : "pending:true"]);
    } finally { proceed.resolve(); await initializing; await done; hook.restore(); }
    assert.deepEqual((await probe.query(signature)).rows[0], before, "floor, namespace and guard hash survive reinit");
  }
  // Native release, both admission writes, fenced and admin child updates, rename, deletion, binding and the floor: no 40P01.
  const other = new PostgresStorage(probe, () => f.clock.now);
  const { room, invite } = await seed(f), bound = (await seed(f)).room, scope = { tenantId: room.tenantId, roomId: room.roomId };
  const row = await f.s.createWaitingRoomRequest({ roomId: room.roomId, inviteId: invite.inviteId, participantId: "mixer", displayName: "mixer" });
  const inputs: LegacyAdmissionWriteInput[][] = [];
  for (let round = 0; round < 6; round++) {
    inputs.push([await planned(f, room, `host-${round}`, null, mac(room, `host-${round}`)), await planned(f, room, `guest-${round}`, invite.tokenHash)]);
  }
  const deadlocks: number[] = [];
  for (let round = 0; round < 6; round++) {
    const status = round % 2 ? "approved" : "rejected", at = iso(NOW), [claim, pending] = inputs[round]!;
    const results = await Promise.allSettled([
      other.releaseLegacyRoomCredential({ ...scope, participantId: "mixer", inviteTokenHash: invite.tokenHash }, {}, () => undefined),
      other.writeLegacyAdmission(claim!, {}), f.s.writeLegacyAdmission(pending!, {}),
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

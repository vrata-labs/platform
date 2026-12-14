import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { verifyRoomSessionToken } from "@vrata/shared-types/session-token";
import { AUTHOR_HTTP_SECRET, authorHttpBearer, startAuthorHttpFixture, until, type AuthorHttpResponse } from "./plugins/author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 300_000 };
const ADMIN = "control-plane-admin";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNAVAILABLE = JSON.stringify({ error: "identity_authority_unavailable", reason: "identity_authority_unavailable" });
const GHOST = { removedAt: "fixture-raw", removedBy: "fixture-raw", reason: null, fixtureExtra: 1 };
type Command = "lock" | "unlock" | "end" | "remove" | "grant" | "revoke" | "transfer";
const HOST = (action: string) => `vrata_host_actions_total{action="${action}",result="allowed"}`;
const SERIES = /^(?:(?:vrata_host_actions_total|vrata_presenter_changes_total)\{[^}]*\}|vrata_room_locked_total|vrata_participants_removed_total|vrata_sessions_ended_total) /;
type Fixture = Awaited<ReturnType<typeof startAuthorHttpFixture>>;
type Bag = Record<string, unknown>;
type Counters = Record<string, number>;
type Hold = "legacy-control-entry" | "control-written" | "admission-write" | "admission-written";
interface Mac { token: string; participantId: string; exp: number; role: unknown; roleSource: unknown }
interface Raw { text: string; control: Bag; columns: Bag; browserPolicyRevision: string }

/** Native HTTP vocabulary for the seven guarded floor-1 session-control routes. Every token comes from the real issuer and is
 * MAC-verified; assertions read statuses, fixed bodies, canonical counters and private fixture rows, never a raw token. */
function controls(h: Fixture) {
  const stem = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}`;
  const held = new Set<string>();
  async function createRoom(tenantId = "demo-tenant") {
    const roomId = randomUUID();
    const response = await h.request("/api/rooms", "POST", h.adminHeaders, { roomId, tenantId, templateId: "meeting-room-basic",
      name: "Room control fixture", visibility: "public", guestAllowed: true });
    assert.equal(response.status, 201, "the room is created over HTTP"); return roomId;
  }
  const post = (body: Bag) => h.request("/api/tokens/state", "POST", {}, { displayName: "Control participant", ...body });
  function issued(response: AuthorHttpResponse, roomId: string): Mac {
    assert.equal(response.status, 200, `expected a floor-1 state token; received HTTP ${response.status}`);
    const token = String(response.json<Bag>().token), result = verifyRoomSessionToken(token, AUTHOR_HTTP_SECRET, { roomId });
    assert.equal(result.ok, true, `the issuer's MAC verifies: ${result.ok ? "ok" : result.code}`);
    const claims = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8")) as Bag;
    return { token, participantId: String(claims.participantId), exp: Number(claims.exp), role: claims.role, roleSource: claims.roleSource };
  }
  async function host(roomId: string): Promise<Mac> {
    const participantId = randomUUID(), { inviteToken } = await h.invite(roomId, "host");
    const value = issued(await post({ roomId, participantId, inviteToken }), roomId);
    assert.deepEqual([value.participantId === participantId, value.role, value.roleSource], [true, "host", "trusted"], "a trusted host seat");
    return value;
  }
  const presence = (roomId: string, actor: Mac, method: "PUT" | "DELETE" = "PUT") => h.request(`${stem(roomId)}/presence/${actor.participantId}`,
    method, authorHttpBearer(actor.token), method === "PUT" ? { participantId: actor.participantId, displayName: "Control participant",
      updatedAt: new Date().toISOString() } : undefined);
  async function member(roomId: string, live = true): Promise<Mac> {
    const value = issued(await post({ roomId }), roomId);
    if (live) assert.equal((await presence(roomId, value)).status, 200, "real HTTP presence");
    return value;
  }
  async function present(roomId: string): Promise<string[]> {
    const response = await h.request(`${stem(roomId)}/presence`, "GET", h.adminHeaders); assert.equal(response.status, 200);
    return response.json<{ items: Array<{ participantId: string }> }>().items.map(item => item.participantId).sort();
  }
  function path(roomId: string, command: Command, target = "") {
    if (command === "remove") return `${stem(roomId)}/participants/${target}/remove`;
    if (command === "grant" || command === "revoke") return `${stem(roomId)}/presenters/${target}/${command}`;
    return command === "transfer" ? `${stem(roomId)}/host/transfer` : `${stem(roomId)}/session-control/${command}`;
  }
  const payload = (command: Command, target?: string) => command === "transfer" ? { participantId: target } : command === "remove" ? { reason: "fixture" } : {};
  /** The administrator token unless a floor-1 MAC actor is given; an explicit request ID is echoed by every refusal that carries one. */
  const send = (roomId: string, command: Command, target?: string, actor?: Mac, requestId?: string) => h.request(path(roomId, command, target), "POST",
    { ...(actor ? authorHttpBearer(actor.token) : h.adminHeaders), ...(requestId ? { "x-request-id": requestId } : {}) }, payload(command, target));
  async function ok(roomId: string, command: Command, target?: string, actor?: Mac) {
    const response = await send(roomId, command, target, actor);
    assert.equal(response.status, 200, `${command} must succeed; received HTTP ${response.status}`); return response.json<Bag>();
  }
  function refused(response: AuthorHttpResponse, status: number, error: string, reason?: string, requestId?: string) {
    assert.equal(response.status, status, `expected ${error}/${reason ?? "-"}; received HTTP ${response.status}`);
    assert.deepEqual(response.json(), { error, ...(reason === undefined ? {} : { reason }),
      ...(error === "forbidden" ? { permission: "room.session-control" } : {}), ...(requestId === undefined ? {} : { requestId }) });
  }
  function unavailable(response: AuthorHttpResponse) {
    assert.equal(response.status === 503 && response.bytes.toString("utf8") === UNAVAILABLE, true, `one fixed 503 (status ${response.status})`);
  }
  async function raw(roomId: string): Promise<Raw> {
    const row = (await h.pool.query(`select session_control::text as text, session_control as control,
      to_jsonb(r) - 'session_control' - 'remote_browser_policy_revision' as columns, remote_browser_policy_revision as "browserPolicyRevision"
      from "${h.schema}".rooms r where room_id=$1`, [roomId])).rows[0];
    assert.ok(row, "the fixture room exists"); return row as Raw;
  }
  /** Fixture-only: raw values no API path writes; every guarded merge must keep them verbatim. */
  const spare = (roomId: string) => h.pool.query(`update "${h.schema}".rooms set session_control = session_control || jsonb_build_object(
    'fixtureSpare', '{"kept":true}'::jsonb, 'removedParticipants', jsonb_build_object('ghost-fixture', $2::jsonb)) where room_id=$1`, [roomId, JSON.stringify(GHOST)]);
  function selective(before: Bag, after: Bag, written: readonly string[]) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!written.includes(key)) assert.deepEqual(after[key], before[key], `unwritten session-control key changed: ${key}`);
    }
    assert.deepEqual([after.fixtureSpare, (after.removedParticipants as Bag)["ghost-fixture"]], [{ kept: true }, GHOST], "spare raw values survive");
  }
  async function counters(): Promise<Counters> {
    const response = await h.request("/metrics"); assert.equal(response.status, 200);
    const result: Counters = {};
    for (const line of response.bytes.toString("utf8").split("\n")) if (SERIES.test(line)) result[line.slice(0, line.lastIndexOf(" "))] = Number(line.slice(line.lastIndexOf(" ") + 1));
    return result;
  }
  const delta = (before: Counters, after: Counters): Counters => Object.fromEntries(Object.keys({ ...before, ...after })
    .map(key => [key, (after[key] ?? 0) - (before[key] ?? 0)] as const).filter(([, value]) => value !== 0));
  const sinks = (value: Counters) => Object.fromEntries(Object.entries(value).filter(([key]) => !key.includes('result="denied"')));
  async function hold(phase: Hold, roomId: string, request: () => Promise<AuthorHttpResponse>) {
    const id = await h.arm(phase, roomId); held.add(id);
    const response = request(); void response.catch(() => undefined);
    await h.phase(id, phase); return { id, response };
  }
  async function resume(id: string) { held.delete(id); await h.resumePhase(id); }
  async function reset() { await h.clock(0); for (const id of [...held]) await resume(id); }
  async function openPid(): Promise<number> {
    const rows = (await h.pool.query(`select pid from pg_stat_activity where application_name=$1 and state like 'idle in transaction%'`, [h.schema])).rows;
    assert.equal(rows.length, 1, "exactly one held fence is open"); return rows[0].pid as number;
  }
  const blockedBy = (pid: number) => until(async () => (await h.pool.query(`select exists(select 1 from pg_stat_activity
    where application_name=$2 and $1=any(pg_blocking_pids(pid))) as blocked`, [pid, h.schema])).rows[0].blocked, "the fresh fence must wait on the held row");
  async function settled() {
    const open = await h.pool.query(`select count(*)::int as open from pg_stat_activity where application_name=$1 and state like 'idle in transaction%'`, [h.schema]);
    assert.equal(open.rows[0].open, 0, "no control fence stays open");
  }
  const pastExp = (actor: Mac) => actor.exp * 1000 - Date.now() + 1000;
  return { stem, createRoom, post, issued, host, presence, member, present, path, payload, send, ok, refused, unavailable, raw, spare, selective,
    counters, delta, sinks, hold, resume, reset, openPid, blockedBy, settled, pastExp };
}

test("floor-1 session control is guarded, fresh and acknowledged over native HTTP", postgres, async t => {
  await t.test("owned floor-1 fixture", async c => {
    const h = await startAuthorHttpFixture(c, 1, true), x = controls(h);
    const guarded = (name: string, body: () => Promise<void>) => c.test(name, async () => { try { await body(); } finally { await x.reset(); } });

    await guarded("concurrent removals merge; a late presenter command never erases a lock, end, seat or removal", async () => {
      const roomId = await x.createRoom(), seated = await x.host(roomId), presenter = await x.member(roomId);
      await x.spare(roomId);
      const [one, two, three] = [randomUUID(), randomUUID(), randomUUID()];
      const remove = await x.hold("legacy-control-entry", roomId, () => x.send(roomId, "remove", one));
      await x.ok(roomId, "remove", two);
      await x.resume(remove.id); assert.equal((await remove.response).status, 200);
      const grant = await x.hold("legacy-control-entry", roomId, () => x.send(roomId, "grant", presenter.participantId));
      await x.ok(roomId, "lock"); await x.ok(roomId, "remove", three);
      await x.resume(grant.id); assert.equal((await grant.response).status, 200);
      const revoke = await x.hold("legacy-control-entry", roomId, () => x.send(roomId, "revoke", presenter.participantId));
      await x.ok(roomId, "end");
      await x.resume(revoke.id); x.refused(await revoke.response, 404, "presenter_not_found");
      const after = (await x.raw(roomId)).control;
      assert.deepEqual([Object.keys(after.removedParticipants as Bag).sort(), after.hostParticipantId, after.lockedBy, after.endedBy, after.fixtureSpare],
        [["ghost-fixture", one, two, three].sort(), seated.participantId, ADMIN, ADMIN, { kept: true }], "every concurrent write survives");
    });

    await guarded("a rejected COMMIT keeps nothing; a lost ACK is one 503 with no success sink or local projection", async () => {
      const rejected = await x.createRoom(), reject = `"${h.schema}".control_fixture_reject`;
      assert.match(rejected, UUID);
      await h.pool.query(`create function ${reject}() returns trigger language plpgsql as $$ begin
        raise exception using errcode = 'P0001', message = 'control_fixture_rejected'; end $$`);
      try {
        // Fixture-only: an owned deferred trigger makes the real COMMIT of a control-column change answer P0001 for one room.
        await h.pool.query(`create constraint trigger control_fixture_reject after update on "${h.schema}".rooms deferrable initially deferred
          for each row when (new.room_id = '${rejected}' and new.session_control is distinct from old.session_control) execute function ${reject}()`);
        const before = await x.raw(rejected), metrics = await x.counters();
        x.unavailable(await x.send(rejected, "lock"));
        assert.deepEqual([(await x.raw(rejected)).text === before.text, x.delta(metrics, await x.counters())], [true, {}], "byte-equal row, nothing counted");
      } finally {
        await h.pool.query(`drop trigger if exists control_fixture_reject on "${h.schema}".rooms`);
        await h.pool.query(`drop function if exists ${reject}()`);
      }
      await x.ok(rejected, "lock");
      const roomId = await x.createRoom(), stays = await x.member(roomId), leaves = await x.member(roomId);
      const lost = async (command: Command, target?: string) => {
        const metrics = await x.counters(), armed = await h.arm("control-ack-loss", roomId);
        x.unavailable(await x.send(roomId, command, target)); await h.phase(armed, "control-ack-loss");
        assert.deepEqual(x.delta(metrics, await x.counters()), {}, `${command}: no success counter before a known ACK`);
        return (await x.raw(roomId)).control;
      };
      const removedRow = (await lost("remove", leaves.participantId)).removedParticipants as Record<string, Bag>;
      assert.equal(typeof removedRow[leaves.participantId]?.removedAt, "string", "the real COMMIT removed the target");
      assert.deepEqual(await x.present(roomId), [stays.participantId, leaves.participantId].sort(), "no local presence projection without the ACK");
      x.refused(await x.presence(roomId, leaves), 403, "room_access_denied", "participant_removed");
      assert.equal((await x.presence(roomId, leaves, "DELETE")).status, 200, "the removed participant clears its own entry");
      assert.deepEqual(await x.present(roomId), [stays.participantId], "observed immediately, not after the presence TTL");
      const endedRow = await lost("end");
      assert.deepEqual(await x.present(roomId), [stays.participantId]);
      x.refused(await x.presence(roomId, stays), 403, "room_access_denied", "session_ended");
      assert.equal((await x.presence(roomId, stays, "DELETE")).status, 200);
      const metrics = await x.counters();
      await x.ok(roomId, "end");
      // Documented legacy compatibility: a natural retry after an unknown end re-applies and restamps.
      assert.equal(Date.parse(String((await x.raw(roomId)).control.endedAt)) >= Date.parse(String(endedRow.endedAt)), true);
      assert.deepEqual(x.delta(metrics, await x.counters()), { [HOST("end")]: 1, vrata_sessions_ended_total: 1 }, "the known ACK is the first success");
      const presenting = await x.createRoom(), presenter = await x.member(presenting);
      await x.ok(presenting, "grant", presenter.participantId);
      const armed = await h.arm("control-ack-loss", presenting);
      x.unavailable(await x.send(presenting, "revoke", presenter.participantId)); await h.phase(armed, "control-ack-loss");
      x.refused(await x.send(presenting, "revoke", presenter.participantId), 404, "presenter_not_found");
      await x.settled();
    });

  });

});

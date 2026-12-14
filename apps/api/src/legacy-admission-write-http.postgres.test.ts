import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { verifyRoomSessionToken } from "@vrata/shared-types/session-token";
import { AUTHOR_HTTP_SECRET, authorHttpBearer, startAuthorHttpFixture, type AuthorHttpResponse } from "./plugins/author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 300_000 };
const POST_SHAPE = "access,expiresInSeconds,permissions,role,sessionId,token";
const SUCCESS = ["token", "sessionId", "permissions", "role", "access", "expiresInSeconds", "identityCredential", "isOwner"];
const V2_CLAIMS = ["identityProtocolVersion", "identityId", "authEpoch", "isOwner", "identityCredential"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNAVAILABLE = JSON.stringify({ error: "identity_authority_unavailable", reason: "identity_authority_unavailable" });
const CHANGED = ["room_state_changed", "room_state_changed"] as const;
// Past every 3600 s fixture invite; a 900 s MAC is lapsed from its own signed exp instead.
const PAST_INVITE = 3_700_000;
type Fixture = Awaited<ReturnType<typeof startAuthorHttpFixture>>;
type Claims = Record<string, unknown>;
type Send = () => Promise<AuthorHttpResponse>;
type Hold = "admission-write" | "admission-written" | "room-loaded" | "telemetry-effect";
interface Issued { claims: Claims; token: string; participantId: string }
interface WaitingRows { count: number; id: string | null; status: string | null; name: string | null; created: string | null; decided: boolean | null }

/** Native HTTP vocabulary for the guarded floor-1 admission write behind POST /api/tokens/state. Assertions read decoded
 * claims, statuses, reasons and private fixture rows; a raw token, invite or secret never reaches a failure message.
 * Without an explicit ID or valid scoped bearer a request mints a new subject; either stable source can reconcile. */
function admissions(h: Fixture) {
  const stem = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}`;
  const post = (body: Claims, token?: string) => h.request("/api/tokens/state", "POST",
    token === undefined ? {} : authorHttpBearer(token), { displayName: "Admission participant", ...body });
  async function admin(path: string, body: unknown = {}, method = "POST") {
    const response = await h.request(path, method, h.adminHeaders, body);
    assert.equal(response.status, 200, `administrative ${method} must succeed; received HTTP ${response.status}`); return response;
  }
  async function createRoom(visibility: "public" | "private", extra: Claims = {}, roomId: string = randomUUID(), tenantId = "demo-tenant") {
    const response = await h.request("/api/rooms", "POST", h.adminHeaders, { roomId, tenantId, templateId: "meeting-room-basic",
      name: "Admission write room", visibility, guestAllowed: visibility === "public", ...extra });
    assert.equal(response.status, 201, "the room is created over HTTP"); return roomId;
  }
  const bind = (roomId: string) => h.storage.roomIdentities.create({ tenantId: "demo-tenant", roomId, displayName: "Binding",
    baseRole: "guest", provenance: { kind: "guest" } });
  function minted(response: AuthorHttpResponse, roomId: string, participantId?: string): Issued {
    assert.equal(response.status, 200, `expected a floor-1 state token; received HTTP ${response.status}`);
    const body = response.json<Claims>();
    assert.equal(Object.keys(body).sort().join(), POST_SHAPE, "the legacy response shape is unchanged");
    const token = typeof body.token === "string" ? body.token : "", parts = token.split(".");
    assert.equal(parts.length === 2 && !token.startsWith("rs2."), true, "a floor-1 state token is body.signature");
    const result = verifyRoomSessionToken(token, AUTHOR_HTTP_SECRET, { roomId, participantId });
    assert.equal(result.ok, true, `the MAC and room/participant binding verify: ${result.ok ? "ok" : result.code}`);
    const claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Claims;
    assert.deepEqual(V2_CLAIMS.filter(key => key in claims), [], "no v2 or owner claim");
    assert.equal(body.role === claims.role, true, "the reply describes the freshly signed claims");
    return { claims, token, participantId: claims.participantId as string };
  }
  function refused(response: AuthorHttpResponse, status: number, error: string, reason?: string) {
    assert.equal(response.status, status, `expected ${error}/${reason ?? "-"}; received HTTP ${response.status}`);
    const body = response.json<Claims>();
    assert.equal(body.error === error && body.reason === reason, true, `expected ${error}/${reason ?? "-"}`);
    assert.equal(SUCCESS.some(key => key in body) || response.bytes.toString("utf8").includes(AUTHOR_HTTP_SECRET), false,
      "a refusal carries no token or success field");
  }
  function pending(response: AuthorHttpResponse): string {
    refused(response, 202, "room_access_denied", "waiting_room_pending");
    const id = response.json<Claims>().accessRequestId;
    assert.equal(typeof id === "string" && UUID.test(id), true, "a pending reply names its request"); return id as string;
  }
  function unavailable(response: AuthorHttpResponse) {
    assert.equal(response.status === 503 && response.bytes.toString("utf8") === UNAVAILABLE, true,
      `one fixed 503 with no token, request ID or driver detail (status ${response.status})`);
  }
  async function roomRow(roomId: string) {
    const row = (await h.pool.query(`select to_jsonb(r) - 'session_control' as columns, r.session_control - 'hostParticipantId' as control,
      r.session_control->>'hostParticipantId' as host from "${h.schema}".rooms r where room_id=$1`, [roomId])).rows[0];
    assert.ok(row, "the fixture room exists"); return row as { columns: Claims; control: Claims; host: string | null };
  }
  const seat = async (roomId: string) => (await roomRow(roomId)).host;
  const rows = async (roomId: string, participantId: string) => (await h.pool.query(`select count(*)::int as count, min(request_id) as id,
    min(status) as status, min(display_name) as name, min(created_at)::text as created, bool_or(decided_at is not null) as decided
    from "${h.schema}".room_waiting_requests where room_id=$1 and participant_id=$2`, [roomId, participantId])).rows[0] as WaitingRows;
  const bindings = async (roomId: string) => (await h.pool.query(`select count(*)::int as count
    from "${h.schema}".room_identity_authority_v2 where room_id=$1`, [roomId])).rows[0].count as number;
  /** Fixture-only: no floor-1 route vacates a seat, so the store clears just the host key for a bearer-source claim. */
  async function vacate(roomId: string) {
    const room = await h.storage.getRoom(roomId); assert.ok(room, "the fixture room exists");
    await h.storage.updateRoom(roomId, { sessionControl: { ...room.sessionControl, hostParticipantId: null } });
    assert.equal(await seat(roomId), null, "the fixture vacated only the seat");
  }
  async function present(roomId: string, actor: Issued) {
    const response = await h.request(`${stem(roomId)}/presence/${actor.participantId}`, "PUT", authorHttpBearer(actor.token),
      { participantId: actor.participantId, displayName: "Present participant", updatedAt: new Date().toISOString() });
    assert.equal(response.status, 200, "the transfer target needs real HTTP presence");
  }
  async function metric(name: string, label: string, value: string): Promise<number> {
    const response = await h.request("/metrics"); assert.equal(response.status, 200);
    const prefix = `${name}{${label}="${value}"} `;
    const found = response.bytes.toString("utf8").split("\n").filter(line => line.startsWith(prefix));
    assert.equal(found.length <= 1, true, `at most one ${name} line per label`);
    return found.length ? Number(found[0].slice(prefix.length)) : 0;
  }
  async function allowedUses(participantId: string): Promise<number> {
    const response = await h.request("/api/audit/control-plane", "GET", h.adminHeaders); assert.equal(response.status, 200);
    return response.json<{ items: Array<{ action?: string; result?: string; actor?: { actorId?: string } }> }>().items
      .filter(item => item.action === "invite.use" && item.result === "allowed" && item.actor?.actorId === participantId).length;
  }
  /** Holds each request at phase in FIFO order, runs change, then resumes all. Cleanup always resets the clock and resumes. */
  async function held(phase: Hold, roomId: string, sends: Send[], change: () => Promise<unknown> = async () => undefined) {
    const queued: Promise<AuthorHttpResponse>[] = [];
    try {
      for (const send of sends) {
        const id = await h.arm(phase, roomId);
        const next = send(); void next.catch(() => undefined); queued.push(next);
        await h.phase(id, phase);
      }
      await change();
      for (let index = 0; index < queued.length; index++) await h.resume();
      return await Promise.all(queued);
    } finally {
      await h.clock(0);
      for (let index = 0; index < queued.length; index++) await h.resume();
      await Promise.allSettled(queued);
    }
  }
  /** The armed room's guarded write commits for real; only its acknowledgement is dropped. */
  async function ackLost(roomId: string, send: Send) {
    const id = await h.arm("admission-ack-loss", roomId);
    unavailable(await send());
    await h.phase(id, "admission-ack-loss");
  }
  async function settled() {
    const open = await h.pool.query(`select count(*)::int as open from pg_stat_activity
      where application_name=$1 and state like 'idle in transaction%'`, [h.schema]);
    assert.equal(open.rows[0].open, 0, "no admission fence stays open");
  }
  return { stem, post, admin, createRoom, bind, minted, refused, pending, unavailable, roomRow, seat, rows, bindings, vacate, present,
    metric, allowedUses, held, ackLost, settled };
}

test("floor-1 admission writes are guarded, acknowledged and reconciled over native HTTP", postgres, async t => {
  await t.test("owned floor-1 fixture", async c => {
    const h = await startAuthorHttpFixture(c, 1, true), a = admissions(h);

    await c.test("concurrent claims seat exactly one subject; the same subject claiming twice is idempotent", async () => {
      const roomId = await a.createRoom("public"), { inviteToken } = await h.invite(roomId, "host"), subjects = [randomUUID(), randomUUID()];
      const raced = await a.held("admission-write", roomId, subjects.map(participantId => () => a.post({ roomId, participantId, inviteToken })));
      const winner = raced.findIndex(response => response.status === 200);
      assert.equal(winner >= 0, true, "one claimer is seated");
      a.minted(raced[winner], roomId, subjects[winner]);
      a.refused(raced[1 - winner], 409, ...CHANGED);
      assert.equal(await a.seat(roomId), subjects[winner], "the loser never steals the seat");
      const same = await a.createRoom("public"), subject = randomUUID(), sameInvite = (await h.invite(same, "host")).inviteToken;
      const twice = await a.held("admission-write", same, [0, 1].map(() => () => a.post({ roomId: same, participantId: subject, inviteToken: sameInvite })));
      assert.deepEqual(twice.map(response => a.minted(response, same, subject).claims.role), ["host", "host"], "both replies verify as the one host");
      assert.equal(await a.seat(same), subject);
    });

    await c.test("a lease lapsing after the actual write SQL rolls it back; an extended invite never widens the plan", async () => {
      const lapsed = async (roomId: string, send: Send, offset: () => number) =>
        (await a.held("admission-written", roomId, [send], () => h.clock(offset())))[0];
      const pastMac = (value: Issued) => () => Number(value.claims.exp) * 1000 - Date.now() + 1000;
      const bearerRoom = await a.createRoom("public"), host = randomUUID();
      const proof = a.minted(await a.post({ roomId: bearerRoom, participantId: host, inviteToken: (await h.invite(bearerRoom, "host")).inviteToken }), bearerRoom, host);
      await a.vacate(bearerRoom);
      a.refused(await lapsed(bearerRoom, () => a.post({ roomId: bearerRoom }, proof.token), pastMac(proof)), 401, "session_token_invalid", "expired_token");
      assert.equal(await a.seat(bearerRoom), null, "the original host proof lapsed after the UPDATE: rolled back");
      for (const waiting of [false, true]) {
        const roomId = await a.createRoom("private"), participantId = randomUUID();
        const { inviteToken } = await h.invite(roomId, waiting ? "member" : "host", waiting);
        a.refused(await lapsed(roomId, () => a.post({ roomId, participantId, inviteToken }), () => PAST_INVITE), 403, "room_access_denied", "invite_expired");
        // A default MAC minted before the room existed is the subject's presented lease beside a long-valid invite.
        const early = randomUUID(), presented = a.minted(await a.post({ roomId: early }), early);
        await a.createRoom("private", {}, early);
        const longInvite = (await h.invite(early, waiting ? "member" : "host", waiting)).inviteToken;
        a.refused(await lapsed(early, () => a.post({ roomId: early, inviteToken: longInvite }, presented.token), pastMac(presented)),
          401, "session_token_invalid", "expired_token");
        assert.deepEqual([await a.seat(roomId), (await a.rows(roomId, participantId)).count, await a.seat(early),
          (await a.rows(early, presented.participantId)).count], [null, 0, null, 0], `${waiting ? "pending" : "host"}: nothing survives a lapse`);
      }
      a.minted(await a.post({ roomId: bearerRoom }, proof.token), bearerRoom, host);
      assert.equal(await a.seat(bearerRoom), host, "the same proof reclaims at the real clock");
      const roomId = await a.createRoom("public"), participantId = randomUUID(), invite = await h.invite(roomId, "host");
      let response: Promise<AuthorHttpResponse> | undefined;
      try {
        const entry = await h.arm("admission-write", roomId);
        response = a.post({ roomId, participantId, inviteToken: invite.inviteToken }); void response.catch(() => undefined);
        await h.phase(entry, "admission-write");
        // Fixture-only: no route extends an invite; the lease planned from the initial snapshot still bounds the write.
        await h.pool.query(`update "${h.schema}".room_invites set expires_at = expires_at + interval '1 day' where invite_id=$1`, [invite.inviteId]);
        const written = await h.arm("admission-written", roomId);
        await h.resume(); await h.phase(written, "admission-written");
        await h.clock(PAST_INVITE); await h.resume();
        a.refused(await response, 403, "room_access_denied", "invite_expired");
      } finally { await h.clock(0); await h.resume(); await h.resume(); await response?.catch(() => undefined); }
      assert.equal(await a.seat(roomId), null, "an extended invite never widened the planned lease");
      await a.settled();
    });

  });

});

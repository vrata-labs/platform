import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { verifyRoomSessionToken } from "@vrata/shared-types/session-token";
import { AUTHOR_HTTP_SECRET, authorHttpBearer, startAuthorHttpFixture, type AuthorHttpResponse } from "./plugins/author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 300_000 };
const OTHER_TENANT = "persisted-issuance-other-tenant";
const POST_SHAPE = "access,expiresInSeconds,permissions,role,sessionId,token";
const GET_SHAPE = "access,expiresInSeconds,participant,permissions,role,state,token";
const SUCCESS = ["token", "sessionId", "permissions", "role", "access", "expiresInSeconds", "identityCredential", "isOwner"];
const V2_CLAIMS = ["identityProtocolVersion", "identityId", "authEpoch", "isOwner", "identityCredential"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COUNTERS = ["vrata_api_legacy_state_release_completion_failures_total", "vrata_api_virtual_state_release_completion_failures_total",
  "vrata_api_request_failures_total"];
type Fixture = Awaited<ReturnType<typeof startAuthorHttpFixture>>;
type Claims = Record<string, unknown>;
type Send = () => Promise<AuthorHttpResponse>;
interface Issued { body: Claims; claims: Claims; token: string; participantId: string }

/** Native HTTP vocabulary for persisted-room floor-1 state tokens: POST /api/tokens/state and the GET
 * session-control renewal. Assertions compare decoded claims, scalars and booleans; a raw token,
 * invite or secret never reaches a failure message. */
function persisted(h: Fixture) {
  const stem = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}`;
  const post = (body: Claims, token?: string, headers: Record<string, string> = {}) => h.request("/api/tokens/state", "POST",
    { ...(token === undefined ? {} : authorHttpBearer(token)), ...headers }, { displayName: "Persisted participant", ...body });
  const read = (roomId: string, token: string, headers: Record<string, string> = {}) =>
    h.request(`${stem(roomId)}/session-control`, "GET", { ...authorHttpBearer(token), ...headers });
  async function admin(path: string, body: unknown = {}, method = "POST") {
    const response = await h.request(path, method, h.adminHeaders, body);
    assert.equal(response.status, 200, `administrative ${method} must succeed; received HTTP ${response.status}`); return response;
  }
  async function createRoom(visibility: "public" | "private", extra: Claims = {}, roomId: string = randomUUID(), tenantId = "demo-tenant") {
    const response = await h.request("/api/rooms", "POST", h.adminHeaders, { roomId, tenantId, templateId: "meeting-room-basic",
      name: "Persisted issuance room", visibility, guestAllowed: visibility === "public", ...extra });
    assert.equal(response.status, 201, "the room is created over HTTP"); return roomId;
  }
  const remove = async (roomId: string) => assert.equal((await h.request(stem(roomId), "DELETE", h.adminHeaders)).status, 200);
  function verified(token: unknown, roomId: string, participantId?: string): Claims {
    const text = typeof token === "string" ? token : "";
    const parts = text.split(".");
    assert.equal(parts.length === 2 && !text.startsWith("rs2."), true, "a floor-1 state token is body.signature");
    const result = verifyRoomSessionToken(text, AUTHOR_HTTP_SECRET, { roomId, participantId });
    assert.equal(result.ok, true, `the MAC and room/participant binding verify: ${result.ok ? "ok" : result.code}`);
    const claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Claims;
    assert.deepEqual(V2_CLAIMS.filter(key => key in claims), [], "no v2 or owner claim");
    return claims;
  }
  function issued(response: AuthorHttpResponse, shape: string, roomId: string, participantId?: string): Issued {
    assert.equal(response.status, 200, `expected a floor-1 state token; received HTTP ${response.status}`);
    const body = response.json<Claims>();
    assert.equal(Object.keys(body).sort().join(), shape, "the legacy response shape is unchanged");
    const claims = verified(body.token, roomId, participantId);
    assert.equal(body.role === claims.role && body.expiresInSeconds === Number(claims.exp) - Number(claims.iat), true,
      "the reply describes the freshly signed claims");
    return { body, claims, token: body.token as string, participantId: claims.participantId as string };
  }
  const minted = (response: AuthorHttpResponse, roomId: string, participantId?: string) => issued(response, POST_SHAPE, roomId, participantId);
  function renewed(response: AuthorHttpResponse, roomId: string, participantId: string): Issued {
    const value = issued(response, GET_SHAPE, roomId, participantId);
    const participant = value.body.participant as Claims;
    assert.deepEqual([participant.status, participant.reason, participant.role === value.claims.role, "isOwner" in participant],
      ["active", null, true, false]);
    return value;
  }
  function blocked(response: AuthorHttpResponse, reason: string) {
    assert.equal(response.status, 200, `expected a blocked session read; received HTTP ${response.status}`);
    const body = response.json<Claims>(), participant = body.participant as Claims;
    assert.deepEqual([Object.keys(body).sort().join(), participant.status, participant.reason], ["participant,state", "blocked", reason],
      "a blocked read carries the fresh reason and no token");
  }
  function refused(response: AuthorHttpResponse, status: number, error: string, reason?: string) {
    assert.equal(response.status, status, `expected ${error}; received HTTP ${response.status}`);
    const body = response.json<Claims>();
    assert.equal(body.error === error && body.reason === reason, true, `expected ${error}/${reason ?? "-"}`);
    assert.equal(SUCCESS.some(key => key in body) || response.bytes.toString("utf8").includes(AUTHOR_HTTP_SECRET), false,
      "a refusal carries no token or success field");
  }
  async function counters(): Promise<number[]> {
    const response = await h.request("/metrics"); assert.equal(response.status, 200);
    const lines = response.bytes.toString("utf8").split("\n");
    return COUNTERS.map(name => {
      const found = lines.filter(line => line.startsWith(`${name} `));
      assert.equal(found.length, 1, `exactly one unlabelled ${name} line`);
      return Number(found[0].slice(name.length + 1));
    });
  }
  /** Holds each request at the release entry (after its initial snapshot, any known-commit admission write and its
   * surface load, before the parent fence) in FIFO order. Cleanup always resets the clock and resumes every hold. */
  async function held(roomId: string, requests: Send[], change: () => Promise<unknown>): Promise<AuthorHttpResponse[]> {
    const pending: Promise<AuthorHttpResponse>[] = [];
    try {
      for (const send of requests) {
        const id = await h.arm("telemetry-effect", roomId);
        const next = send(); void next.catch(() => undefined); pending.push(next);
        await h.phase(id, "telemetry-effect");
      }
      await change();
      for (let index = 0; index < pending.length; index++) await h.resume();
      return await Promise.all(pending);
    } finally {
      await h.clock(0);
      for (let index = 0; index < pending.length; index++) await h.resume();
      await Promise.allSettled(pending);
    }
  }
  async function settled(roomId: string) {
    const open = await h.pool.query(`select count(*)::int as open from pg_stat_activity
      where application_name=$1 and state like 'idle in transaction%'`, [h.schema]);
    assert.equal(open.rows[0].open, 0, "the fence transaction ended");
    const probe = await h.pool.connect();
    try {
      await probe.query("begin"); await probe.query("set local lock_timeout='2s'");
      assert.equal((await probe.query("select 1 from rooms where room_id=$1 for update", [roomId])).rowCount, 1, "no room row lock survives");
    } finally { await probe.query("rollback").catch(() => undefined); probe.release(); }
  }
  return { stem, post, read, admin, createRoom, remove, minted, renewed, blocked, refused, counters, held, settled };
}

test("persisted floor-1 state tokens are admitted, fenced and freshly signed over native HTTP", postgres, async t => {
  await t.test("owned floor-1 fixture", async c => {
    const h = await startAuthorHttpFixture(c, 1, true);
    const p = persisted(h);
    const hostInvite = async (roomId: string) => (await h.invite(roomId, "host")).inviteToken;
    assert.equal((await h.request("/api/tenants", "POST", h.adminHeaders, { tenantId: OTHER_TENANT, name: "Other persisted tenant" })).status, 201);

    await c.test("another subject, an invalid MAC or a foreign-tenant proof never copies the proof role", async () => {
      const publicRoom = await p.createRoom("public"), privateRoom = await p.createRoom("private"), other = randomUUID();
      const host = p.minted(await p.post({ roomId: publicRoom, inviteToken: await hostInvite(publicRoom) }), publicRoom);
      const explicit = p.minted(await p.post({ roomId: publicRoom, participantId: other }, host.token), publicRoom, other);
      const [signed] = host.token.split(".");
      const unsigned = p.minted(await p.post({ roomId: publicRoom }, `${signed}.${"A".repeat(43)}`), publicRoom);
      assert.deepEqual([explicit.claims.role, explicit.claims.roleSource, unsigned.claims.role, unsigned.claims.roleSource,
        unsigned.participantId === host.participantId, UUID.test(unsigned.participantId)], ["guest", "default", "guest", "default", false, true],
      "an explicit other subject or an invalid MAC is one fresh default guest");
      const privateHost = p.minted(await p.post({ roomId: privateRoom, inviteToken: await hostInvite(privateRoom) }), privateRoom);
      p.refused(await p.post({ roomId: privateRoom, participantId: other }, privateHost.token), 403, "room_access_denied", "invite_required");
      const invited = p.minted(await p.post({ roomId: privateRoom, participantId: other,
        inviteToken: (await h.invite(privateRoom, "member")).inviteToken }, privateHost.token), privateRoom, other);
      assert.deepEqual([invited.claims.role, invited.claims.roleSource], ["member", "trusted"], "only an independent invite admits another subject");
      // A foreign-tenant proof is refused before any fence: a held parent row cannot delay the read.
      const foreign = randomUUID();
      const early = p.minted(await p.post({ roomId: foreign }), foreign);
      await p.createRoom("public", {}, foreign, OTHER_TENANT);
      const holder = await h.pool.connect();
      try {
        await holder.query("begin"); await holder.query("select 1 from rooms where room_id=$1 for update", [foreign]);
        p.refused(await p.read(foreign, early.token), 403, "session_token_invalid", "tenant_mismatch");
      } finally { await holder.query("rollback").catch(() => undefined); holder.release(); }
      const fresh = p.minted(await p.post({ roomId: foreign }, early.token), foreign);
      assert.deepEqual([fresh.participantId === early.participantId, fresh.claims.tenantId, fresh.claims.roleSource], [false, OTHER_TENANT, "default"]);
    });

    await c.test("known-commit Host claim remains authorized while fresh final token release can deny", async () => {
      const roomId = await p.createRoom("public");
      const inviteToken = await hostInvite(roomId);
      const [response] = await p.held(roomId, [() => p.post({ roomId, inviteToken })], () => p.admin(`${p.stem(roomId)}/session-control/end`));
      p.refused(response, 403, "room_access_denied", "session_ended");
      const claimed = (await h.storage.getRoom(roomId))?.sessionControl?.hostParticipantId;
      assert.equal(typeof claimed === "string" && UUID.test(claimed), true, "the deferred host claim persisted although no token was released");
    });

  });

});

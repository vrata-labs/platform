import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { PoolClient } from "pg";
import { decodeRemoteBrowserFrameToken, type RemoteBrowserFrameBinding } from "@vrata/shared-types/remote-browser-frame-token";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";
import { AUTHOR_HTTP_FRAME_SECRET, AUTHOR_HTTP_INTERNAL_TOKEN, AUTHOR_HTTP_SECRET, authorHttpBearer, startAuthorHttpFixture, until,
  type AuthorHttpResponse, type AuthorHttpRoom, type AuthorHttpSession } from "./plugins/author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 300_000 };
const FRAME = "/api/tokens/remote-browser-frame";
const VERIFY = "/api/internal/remote-browser/bindings/verify";
const TTL = 120;
const SHAPE = "expiresInSeconds,frameStreamUrl,token";
const KEYS = ["roomId", "objectId", "executorSessionId", "executorInstanceId", "frameStreamId"] as const;
const COUNTERS = ["vrata_api_frame_credential_release_completion_failures_total", "vrata_api_legacy_state_release_completion_failures_total",
  "vrata_api_virtual_state_release_completion_failures_total", "vrata_api_request_failures_total"];
const REQUIRED = ["remote_browser_frame_token_payload_required"];
const BINDING = ["invalid_session_binding"];
const EITHER = [...REQUIRED, ...BINDING];
const RECOVERY = [409, "identity_required", "identity_recovery_required"] as const;
const OTHER_TENANT = "frame-credential-other-tenant";
const TRANSPORTS = ["bearer", "body"] as const;
const PREFIX = "remote-browser:browser-1:instance:";
const codec = createRoomSessionV2Codec(AUTHOR_HTTP_SECRET);
type Fixture = Awaited<ReturnType<typeof startAuthorHttpFixture>>;
type Authority = Awaited<ReturnType<typeof bindingAuthority>>;
type Transport = typeof TRANSPORTS[number];
type Claims = Record<string, unknown>;
type Send = () => Promise<AuthorHttpResponse>;

const part = (token: string, index: number) => JSON.parse(Buffer.from(token.split(".")[index] ?? "", "base64url").toString("utf8")) as Claims;
/** The original proof deadline: the RS2 expiresAtSeconds or the floor-1 MAC exp. Never printed. */
const deadline = (token: string) => Number(token.startsWith("rs2.") ? part(token, 1).expiresAtSeconds : part(token, 0).exp);
const subject = (token: string) => String(part(token, 0).participantId);
const scopeKey = (value: Claims) => JSON.stringify(KEYS.map(key => value[key]));
function scope(roomId: string, objectId = "browser-1", generation = "generation-1"): RemoteBrowserFrameBinding {
  const session = `remote-browser:${objectId}`;
  return { roomId, objectId, executorSessionId: session, executorInstanceId: `${session}:instance:${generation}`, frameStreamId: `${session}:frames` };
}

/** Refused bodies with the existing codes each may produce. A missing field is payload_required; a present but
 * mis-scoped, oversized or control-character field is invalid_session_binding; empty or mistyped values may be either. */
function malformed(roomId: string): Array<readonly [readonly string[], Claims]> {
  const valid: Claims = { ...scope(roomId) };
  const without = (key: string) => Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key));
  const binding = (patch: Claims) => [BINDING, { ...valid, ...patch }] as const;
  return [
    [REQUIRED, {}], ...KEYS.map(key => [REQUIRED, without(key)] as const), ...KEYS.map(key => [EITHER, { ...valid, [key]: "" }] as const),
    binding({ executorSessionId: "remote-browser:browser-2" }), binding({ executorSessionId: "browser-1" }),
    binding({ frameStreamId: "remote-browser:browser-1:frame" }), binding({ frameStreamId: "remote-browser:browser-1:media" }),
    binding({ frameStreamId: "remote-browser:browser-2:frames" }), binding({ executorInstanceId: PREFIX }),
    binding({ executorInstanceId: "remote-browser:browser-2:instance:generation-1" }), binding({ executorInstanceId: "generation-1" }),
    binding({ roomId: "r".repeat(201) }), binding({ roomId: `${roomId}\u0000` }),
    binding({ executorInstanceId: `${PREFIX}${"i".repeat(513 - PREFIX.length)}` }), binding({ executorInstanceId: `${PREFIX}generation\u0007` }),
    [BINDING, { ...scope(roomId, "o".repeat(201)) }], [BINDING, { ...scope(roomId, "browser\n1") }],
    [EITHER, { ...scope(roomId, "7"), objectId: 7 }], [EITHER, { ...valid, roomId: 7 }],
    [EITHER, { ...valid, executorInstanceId: [valid.executorInstanceId] }], [EITHER, { ...valid, frameStreamId: { id: valid.frameStreamId } }]
  ];
}

/** The owned room-state binding authority: a loopback server answering the exact verify RPC with 200, parked on demand.
 * It records booleans and the binding scope only, never the service token header. */
async function bindingAuthority(t: TestContext) {
  const parked: Array<() => void> = [];
  const seen: Array<{ post: boolean; authorized: boolean; scope: string }> = [];
  let holding = false, other = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const reply = () => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); };
      if (request.url !== VERIFY) { other += 1; reply(); return; }
      let body: Claims = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Claims; } catch { body = {}; }
      seen.push({ post: request.method === "POST", authorized: request.headers["x-vrata-internal-token"] === AUTHOR_HTTP_INTERNAL_TOKEN,
        scope: scopeKey(body) });
      if (holding) parked.push(reply); else reply();
    });
  });
  const release = () => { holding = false; for (const reply of parked.splice(0)) reply(); };
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { release(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, other: () => other,
    hold: () => { holding = true; }, parked: () => parked.length, release };
}

/** Native HTTP vocabulary for one owned fixture. Assertions compare decoded claims, scalars and booleans;
 * a raw token, URL, invite or secret never reaches a failure message. */
function frames(h: Fixture, authority: Authority) {
  let offset = 0;
  const clock = async (ms: number) => { offset = ms; await h.clock(ms); };
  /** The child clock in whole seconds; the parent shifts it only through clock(). */
  const now = () => Math.floor((Date.now() + offset) / 1000);
  const expire = (token: string) => clock(deadline(token) * 1000 - Date.now() + 1000);
  const remaining = (token: string, seconds: number) => clock(deadline(token) * 1000 - Date.now() - seconds * 1000);
  const stem = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}`;
  const send = (transport: Transport, token: string, body: unknown, headers: Record<string, string> = {}) => h.request(FRAME, "POST",
    { ...(transport === "bearer" ? authorHttpBearer(token) : {}), ...headers }, transport === "body" ? { ...(body as Claims), sessionToken: token } : body);
  async function admin(path: string, body: unknown = {}, method = "POST") {
    const response = await h.request(path, method, h.adminHeaders, body);
    assert.equal(response.status, 200, `administrative ${method} must succeed; received HTTP ${response.status}`); return response;
  }
  async function createRoom(visibility: "public" | "private", roomId: string = randomUUID(), tenantId = "demo-tenant") {
    const response = await h.request("/api/rooms", "POST", h.adminHeaders, { roomId, tenantId, templateId: "meeting-room-basic",
      name: "Frame credential room", visibility, guestAllowed: visibility === "public" });
    assert.equal(response.status, 201, "the room is created over HTTP"); return roomId;
  }
  const remove = async (roomId: string) => assert.equal((await h.request(stem(roomId), "DELETE", h.adminHeaders)).status, 200, "the room is deleted over HTTP");
  async function stateToken(body: Claims): Promise<string> {
    const response = await h.request("/api/tokens/state", "POST", {}, { displayName: "Frame viewer", ...body });
    assert.equal(response.status, 200, `the floor-1 proof is issued over HTTP; received HTTP ${response.status}`);
    const token = response.json<Claims>().token;
    assert.equal(typeof token === "string" && token.split(".").length === 2 && !token.startsWith("rs2."), true, "a floor-1 MAC proof");
    return token as string;
  }
  async function present(roomId: string, token: string) {
    const participantId = subject(token);
    assert.equal((await h.request(`${stem(roomId)}/presence/${participantId}`, "PUT", authorHttpBearer(token),
      { participantId, displayName: "Present viewer", updatedAt: new Date().toISOString() })).status, 200, "the target needs real HTTP presence");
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
  /** One released credential: reply shape, the same URL token, the real decoder under the dedicated secret only, the exact
   * binding verified by the owned authority, and exp = min(signing clock + TTL, original proof exp). */
  async function issued(request: Send, binding: RemoteBrowserFrameBinding, proofExp: number) {
    const calls = authority.seen.length, before = now();
    const response = await request();
    const after = now();
    assert.equal(response.status, 200, `expected a frame credential; received HTTP ${response.status}`);
    const body = response.json<Claims>();
    assert.equal(Object.keys(body).sort().join(), SHAPE, "the frame reply shape is unchanged");
    assert.equal(JSON.stringify(body) === response.bytes.toString("utf8"), true, "the whole reply is exactly one serialized body");
    const token = typeof body.token === "string" ? body.token : "";
    let streamToken: string | null;
    try { streamToken = new URL(String(body.frameStreamUrl)).searchParams.get("token"); } catch { streamToken = null; }
    assert.equal(token.length > 0 && streamToken === token, true, "the stream URL carries exactly the released token");
    for (const key of [AUTHOR_HTTP_SECRET, "dev-remote-browser-secret"]) {
      assert.equal(decodeRemoteBrowserFrameToken(token, key, { nowSeconds: before }), null, "only the dedicated frame secret verifies");
    }
    const claims = decodeRemoteBrowserFrameToken(token, AUTHOR_HTTP_FRAME_SECRET, { nowSeconds: before });
    assert.ok(claims, "the shared v2 decoder accepts the MAC under the dedicated fixture secret");
    assert.deepEqual({ ...claims, exp: 0 }, { v: 2, ...binding, exp: 0 }, "exactly the requested binding; no role, owner or identity claim");
    const lifetime = Number(body.expiresInSeconds), signedAt = claims.exp - lifetime;
    assert.equal(Number.isSafeInteger(lifetime) && lifetime >= 1 && lifetime <= TTL, true, "a bounded integer lifetime");
    assert.equal(signedAt >= before && signedAt <= after, true, "expiresInSeconds is the remaining lifetime at the signing clock");
    assert.equal(claims.exp === Math.min(signedAt + TTL, proofExp), true, "exp = min(signing clock + TTL, original proof exp)");
    const verified = authority.seen.slice(calls);
    assert.equal(verified.length > 0 && verified.every(call => call.post && call.authorized && call.scope === scopeKey({ ...binding })), true,
      "the owned authority verified this exact binding with the fixture service token");
    return { exp: claims.exp, lifetime };
  }
  async function both(roomId: string, token: string) {
    for (const transport of TRANSPORTS) {
      const binding = scope(roomId, "browser-1", `generation-${transport}`);
      const { lifetime } = await issued(() => send(transport, token, binding), binding, deadline(token));
      assert.equal(lifetime, TTL, "a fresh proof gets the full configured TTL");
    }
  }
  async function clipped(roomId: string, token: string) {
    for (const transport of TRANSPORTS) {
      try {
        await remaining(token, 7);
        const binding = scope(roomId);
        const { exp, lifetime } = await issued(() => send(transport, token, binding), binding, deadline(token));
        assert.equal(exp === deadline(token) && lifetime <= 7, true, "exp is the original proof exp; expiresInSeconds is its remainder");
      } finally { await clock(0); }
    }
  }
  function refused(response: AuthorHttpResponse, status: number, error?: string, reason?: string) {
    assert.equal(response.status, status, `expected HTTP ${status}${error === undefined ? "" : ` ${error}`}; received HTTP ${response.status}`);
    const text = response.bytes.toString("utf8");
    let body: Claims;
    try { body = JSON.parse(text) as Claims; } catch { body = {}; }
    if (error !== undefined) assert.equal(body.error === error, true, `expected error ${error}`);
    if (reason !== undefined) assert.equal(body.reason === reason, true, `expected reason ${reason}`);
    assert.equal(["token", "frameStreamUrl", "expiresInSeconds"].some(key => key in body) || text.includes("?token=")
      || text.includes(AUTHOR_HTTP_FRAME_SECRET) || text.includes(AUTHOR_HTTP_INTERNAL_TOKEN), false, "a refusal carries no frame credential or fixture secret");
  }
  async function rejectsMalformed(roomId: string, token: string) {
    const before = [authority.seen.length, ...await counters()];
    for (const [index, [expected, body]] of malformed(roomId).entries()) {
      for (const transport of TRANSPORTS) {
        const response = await send(transport, token, body); refused(response, 400);
        assert.equal(expected.includes(String(response.json<Claims>().error)), true, `case ${index} (${transport}): expected ${expected.join(" or ")}`);
      }
    }
    for (const [index, body] of ([[], "frame", 7, true, null] as const).entries()) {
      const response = await send("bearer", token, body); refused(response, 400);
      assert.equal(EITHER.includes(String(response.json<Claims>().error)), true, `non-object case ${index}`);
    }
    assert.deepEqual([authority.seen.length, ...await counters()], before, "no binding RPC, completion or request failure");
  }
  /** Parks the body after the server observed it, applies change, then delivers the last byte. */
  async function heldBody(transport: Transport, token: string, binding: RemoteBrowserFrameBinding, change: () => Promise<unknown>) {
    const stalled = h.stalled(FRAME, transport === "bearer" ? token : {},
      Buffer.from(JSON.stringify(transport === "body" ? { ...binding, sessionToken: token } : binding)));
    try { await stalled.admitted(); await change(); stalled.finish(); return await stalled.response; }
    finally { stalled.destroy(); await clock(0); }
  }
  /** Parks the actual binding RPC on the owned authority; release and clock reset always run. */
  async function rpc(request: Send, change: () => Promise<unknown>) {
    authority.hold();
    const pending = request(); void pending.catch(() => undefined);
    try {
      // The API aborts the RPC after 5 s, so change must be prompt.
      await until(async () => authority.parked() === 1, "the binding RPC is parked on the owned authority");
      await change(); authority.release(); return await pending;
    } finally { authority.release(); await clock(0); await pending.catch(() => undefined); }
  }
  /** Holds one request at its release entry (after classification and the binding RPC, before the fence). */
  async function fenced(roomId: string, request: Send, change: () => Promise<unknown>) {
    const id = await h.arm("telemetry-effect", roomId);
    const pending = request(); void pending.catch(() => undefined);
    try { await h.phase(id, "telemetry-effect"); await change(); await h.resume(); return await pending; }
    finally { await clock(0); await h.resume(); await pending.catch(() => undefined); }
  }
  /** The final fence queues behind an actual parent-row FOR UPDATE; change runs on the holder before its COMMIT. */
  async function pgWait(roomId: string, request: Send, change: (holder: PoolClient) => Promise<void>) {
    try { return await h.held(roomId, request, change); } finally { await clock(0); }
  }
  /** Arms an actual-COMMIT acknowledgement loss, queues the 200 reply's end() and returns it once flushed. */
  async function ackLost(phase: "legacy-state-token-ack-loss" | "state-token-ack-loss" | "frame-credential-ack-loss", roomId: string, token: string,
    binding: RemoteBrowserFrameBinding) {
    const [frame] = await counters();
    const holdId = randomUUID(), faultId = await h.arm(phase, roomId);
    const pending = send("bearer", token, binding, { "x-author-hold-state-reply": holdId }); void pending.catch(() => undefined);
    try {
      // send() returned with its body queued; the actual COMMIT then ran and only its reply was dropped.
      await h.stateReplyBuffered(holdId); await h.phase(faultId, phase);
      await until(async () => (await counters())[0] === frame + 1, "the frame completion failure is counted while the reply is still queued");
      await h.flushStateReplies(); return await pending;
    } finally { await h.flushStateReplies(); await pending.catch(() => undefined); }
  }
  /** A one-shot signer fault under the fixture frame key only: the state MAC still signs while it is armed. */
  async function signFault(roomId: string, token: string, mintState: () => Promise<unknown>) {
    const before = await counters();
    const id = await h.arm("frame-sign-fault", roomId);
    try {
      await mintState();
      const response = await send("bearer", token, scope(roomId));
      refused(response, 500, "internal_error");
      await h.phase(id, "frame-sign-fault");
    } finally { await h.arm("room-read", `disarmed-${randomUUID()}`); }
    assert.deepEqual(await counters(), [before[0], before[1], before[2], before[3] + 1],
      "a pre-send signer failure is one request failure, never a post-send completion");
  }
  async function settled(roomId: string, persisted: boolean) {
    const open = await h.pool.query(`select count(*)::int as open from pg_stat_activity
      where application_name=$1 and state like 'idle in transaction%'`, [h.schema]);
    assert.equal(open.rows[0].open, 0, "the release transaction ended");
    const probe = await h.pool.connect();
    try {
      await probe.query("begin"); await probe.query("set local lock_timeout='2s'");
      if (persisted) assert.equal((await probe.query("select 1 from rooms where room_id=$1 for update", [roomId])).rowCount, 1, "no room row lock survives");
      // EXCLUSIVE conflicts with a surviving virtual SHARE pin.
      else await probe.query("lock table rooms in exclusive mode");
    } finally { await probe.query("rollback").catch(() => undefined); probe.release(); }
  }
  return { clock, expire, stem, send, admin, createRoom, remove, stateToken, present, counters, issued, both, clipped, refused,
    rejectsMalformed, heldBody, rpc, fenced, pgWait, ackLost, signFault, settled };
}

test("remote-browser frame credentials are bound, fenced and freshly signed over native HTTP", postgres, async t => {
  await t.test("owned floor-1 fixture", async c => {
    const authority = await bindingAuthority(c);
    const h = await startAuthorHttpFixture(c, 1, true, false, { authorityUrl: authority.url });
    const f = frames(h, authority);
    assert.equal((await h.request("/api/tenants", "POST", h.adminHeaders, { tenantId: OTHER_TENANT, name: "Other frame tenant" })).status, 201);

    await c.test("a room created, deleted, replaced or made private during the binding RPC is refused with no fallback", async () => {
      const before = await f.counters();
      const virtualRoom = randomUUID(), early = await f.stateToken({ roomId: virtualRoom, participantId: randomUUID() });
      f.refused(await f.rpc(() => f.send("bearer", early, scope(virtualRoom)), () => f.createRoom("private", virtualRoom)),
        409, "room_state_changed", "room_state_changed");
      f.refused(await f.send("body", early, scope(virtualRoom)), 403, "room_access_denied", "invite_required");
      const deleted = await f.createRoom("public"), guest = await f.stateToken({ roomId: deleted });
      f.refused(await f.rpc(() => f.send("body", guest, scope(deleted)), () => f.remove(deleted)), 404, "room_not_found");
      assert.equal(await h.storage.getRoom(deleted), null, "no virtual fallback materialized the deleted room");
      const replaced = await f.createRoom("public"), tenantGuest = await f.stateToken({ roomId: replaced });
      f.refused(await f.rpc(() => f.send("bearer", tenantGuest, scope(replaced)), async () => {
        await f.remove(replaced); await f.createRoom("public", replaced, OTHER_TENANT);
      }), 404, "room_not_found");
      const closing = await f.createRoom("public"), defaultGuest = await f.stateToken({ roomId: closing });
      f.refused(await f.rpc(() => f.send("bearer", defaultGuest, scope(closing)), () => f.admin(f.stem(closing), { visibility: "private" }, "PATCH")),
        403, "room_access_denied", "invite_required");
      assert.deepEqual(await f.counters(), before, "no completion or request failure");
    });

  });

  await t.test("owned floor-2 fixture", async c => {
    const authority = await bindingAuthority(c);
    const h = await startAuthorHttpFixture(c, 2, true, false, { authorityUrl: authority.url });
    const f = frames(h, authority);
    async function admitted(roomId: string, identityCredential: string): Promise<AuthorHttpSession> {
      const response = await h.admit(roomId, { identityCredential });
      assert.equal(response.status, 200, "the RS2 proof is issued over the real token route");
      return response.json<AuthorHttpSession>();
    }
    async function personal(): Promise<AuthorHttpRoom> {
      const created = await h.request("/api/personal-room", "POST", {}, { identityProtocolVersion: 2, displayName: "Frame owner" });
      assert.equal(created.status, 201, "the personal room is created over HTTP");
      const owned = created.json<{ room: AuthorHttpRoom["room"]; identityCredential: string }>();
      return { room: owned.room, host: await admitted(owned.room.roomId, owned.identityCredential) };
    }

    await c.test("a role, Owner or epoch change after the binding RPC is 409 recovery although surface.view survives", async () => {
      const granted = await h.room(), member = await h.session(granted.room.roomId);
      f.refused(await f.rpc(() => f.send("bearer", member.token, scope(granted.room.roomId)),
        () => h.transition(granted, `presenters/${member.participantId}/grant`, member)), ...RECOVERY);
      // Not a permission loss: a new request resolves the live Presenter role and mints from the same proof.
      await f.both(granted.room.roomId, member.token);
      const transferred = await h.room(), next = await h.session(transferred.room.roomId);
      f.refused(await f.rpc(() => f.send("body", transferred.host.token, scope(transferred.room.roomId)),
        () => h.transition(transferred, "host/transfer", next)), ...RECOVERY);
      const owned = await personal(), heir = await h.session(owned.room.roomId);
      f.refused(await f.rpc(() => f.send("bearer", owned.host.token, scope(owned.room.roomId)), async () => {
        const current = await h.storage.roomIdentities.authority(owned.room); assert.ok(current);
        assert.equal((await h.request(`${f.stem(owned.room.roomId)}/owner/transfer`, "POST", h.adminHeaders,
          { participantId: heir.participantId, expectedRevision: current.revision })).status, 200, "the real Owner handoff succeeds");
      }), ...RECOVERY);
      const revoked = await h.room(), victim = await h.session(revoked.room.roomId);
      const proof = codec.verify(victim.token, revoked.room); assert.ok(proof, "the fixture RS2 verifies");
      f.refused(await f.rpc(() => f.send("body", victim.token, scope(revoked.room.roomId)),
        () => h.storage.roomIdentities.revoke(revoked.room, proof.identityId, proof.authEpoch)), ...RECOVERY);
    });

  });

  // A fresh schema per case: once raised, the floor-1 MAC is refused before any later release could be held.
  for (const [kind, transport] of [["persisted", "bearer"], ["virtual", "body"]] as const) {
    await t.test(`owned floor-1 fixture raised to floor 2 during the held binding RPC refuses the ${kind} release`, async c => {
      const authority = await bindingAuthority(c);
      const h = await startAuthorHttpFixture(c, 1, true, false, { authorityUrl: authority.url });
      const f = frames(h, authority);
      const roomId = kind === "persisted" ? await f.createRoom("public") : randomUUID();
      const token = await f.stateToken(kind === "persisted" ? { roomId } : { roomId, participantId: randomUUID() });
      const before = await f.counters();
      f.refused(await f.rpc(() => f.send(transport, token, scope(roomId)), () => h.storage.identityProtocol.raise(2)),
        409, "identity_required", "identity_upgrade_required");
      assert.equal(await h.storage.identityProtocol.minimum(), 2, "the owned schema floor was raised by the native activation");
      assert.deepEqual(await f.counters(), before, "a refusal before send counts nothing");
      if (kind === "virtual") assert.equal(await h.storage.getRoom(roomId), null, "no room materialized");
      await f.settled(roomId, kind === "persisted");
    });
  }
});

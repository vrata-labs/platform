import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { PoolClient } from "pg";
import { TokenVerifier } from "livekit-server-sdk";
import { createUserMediaIdentity, userMediaScope } from "@vrata/shared-types";
import { roomMediaGrantName } from "./identity/media-room.js";
import { AUTHOR_HTTP_MEDIA_KEY, AUTHOR_HTTP_MEDIA_SECRET, AUTHOR_HTTP_SECRET, authorHttpBearer, startAuthorHttpFixture, until,
  type AuthorHttpResponse } from "./plugins/author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 300_000 };
const MEDIA = "/api/tokens/media", TTL = 120;
const COUNTERS = ["vrata_api_media_credential_release_completion_failures_total", "vrata_api_frame_credential_release_completion_failures_total",
  "vrata_api_legacy_state_release_completion_failures_total", "vrata_api_virtual_state_release_completion_failures_total", "vrata_api_request_failures_total"];
const RECOVERY = [409, "identity_required", "identity_recovery_required"] as const;
const TRANSPORTS = ["bearer", "body"] as const;
type Fixture = Awaited<ReturnType<typeof startAuthorHttpFixture>>;
type Claims = Record<string, unknown>;
type Transport = typeof TRANSPORTS[number];
type Send = () => Promise<AuthorHttpResponse>;
type Hold = "media-sign" | "media-prepared" | "telemetry-effect" | "room-loaded" | "media-namespace";

const part = (token: string, index: number) => JSON.parse(Buffer.from(token.split(".")[index] ?? "", "base64url").toString("utf8")) as Claims;
const deadline = (token: string) => Number(token.startsWith("rs2.") ? part(token, 1).expiresAtSeconds : part(token, 0).exp);
const subject = (token: string) => String(part(token, 0).participantId);

/** Native HTTP/SDK vocabulary: genuine state MACs and LiveKit JWT signatures; assertions expose no token, URL or secret. */
function media(h: Fixture) {
  let offset = 0;
  const clock = async (ms: number) => { offset = ms; await h.clock(ms); };
  const now = () => Math.floor((Date.now() + offset) / 1000);
  const expire = (token: string) => clock(deadline(token) * 1000 - Date.now() + 1000);
  const stem = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}`;
  const send = (roomId: string, participantId: string, token: string, transport: Transport = "bearer", extra: Claims = {}, headers: Record<string, string> = {}) =>
    h.request(MEDIA, "POST", { ...(transport === "bearer" ? authorHttpBearer(token) : {}), ...headers },
      { roomId, participantId, canPublishAudio: true, canPublishVideo: false, ...(transport === "body" ? { sessionToken: token } : {}), ...extra });
  async function admin(path: string, body: unknown = {}, method = "POST") {
    const response = await h.request(path, method, h.adminHeaders, body);
    assert.equal(response.status, 200, `administrative ${method} succeeds (HTTP ${response.status})`); return response;
  }
  async function createRoom(visibility: "public" | "private", roomId: string = randomUUID(), tenantId = "demo-tenant") {
    const response = await h.request("/api/rooms", "POST", h.adminHeaders, { roomId, tenantId, templateId: "meeting-room-basic",
      name: "Media credential room", visibility, guestAllowed: visibility === "public" });
    assert.equal(response.status, 201, "the owned room is created over HTTP"); return roomId;
  }
  async function state(body: Claims) {
    const response = await h.request("/api/tokens/state", "POST", {}, { displayName: "Media listener", ...body });
    assert.equal(response.status, 200, `the original floor-1 state proof is issued (HTTP ${response.status})`);
    const token = response.json<Claims>().token;
    assert.equal(typeof token === "string" && token.split(".").length === 2, true, "a floor-1 state MAC");
    return { token: token as string, participantId: subject(token as string) };
  }
  async function present(roomId: string, session: { token: string; participantId: string }) {
    assert.equal((await h.request(`${stem(roomId)}/presence/${session.participantId}`, "PUT", authorHttpBearer(session.token),
      { participantId: session.participantId, displayName: "Present listener", updatedAt: new Date().toISOString() })).status, 200);
  }
  async function counters() {
    const response = await h.request("/metrics"); assert.equal(response.status, 200);
    const lines = response.bytes.toString("utf8").split("\n");
    return COUNTERS.map(name => {
      const found = lines.filter(line => line.startsWith(`${name} `));
      assert.equal(found.length, 1, `one unlabelled ${name}`); return Number(found[0].slice(name.length + 1));
    });
  }
  async function issued(request: Send, roomId: string, participantId: string, proof: string, v2 = false, sources = ["microphone"]) {
    const before = now(), response = await request(), after = now();
    assert.equal(response.status, 200, `a fresh media credential is released (HTTP ${response.status})`);
    const body = response.json<Claims>();
    assert.equal(Object.keys(body).sort().join(), "expiresInSeconds,livekitUrl,token", "the public response shape stays compatible");
    assert.equal(JSON.stringify(body) === response.bytes.toString("utf8"), true, "exactly one complete JSON reply");
    assert.equal(typeof body.livekitUrl === "string", true, "a captured endpoint is returned");
    const verified = await new TokenVerifier(AUTHOR_HTTP_MEDIA_KEY, AUTHOR_HTTP_MEDIA_SECRET).verify(String(body.token), 0).catch(() => null);
    assert.ok(verified, "the actual SDK verifies the JWT signature under only the fixture media key");
    const jwt = part(String(body.token), 1), grant = jwt.video as Claims;
    // Codec 3 names the room generation and binds the original proof's epoch.
    const boundary = v2 ? await h.storage.identityProtocol.mediaBoundary() : null;
    const claims = proof.startsWith("rs2.") ? part(proof, 1) : {};
    const incarnation = boundary?.codec === 3
      ? await h.storage.roomIdentities.mediaIncarnation({ tenantId: String(claims.tenantId), roomId }) ?? undefined : undefined;
    const expectedMediaRoom = boundary ? roomMediaGrantName(roomId, "vrata-", boundary.namespace, incarnation) : `vrata-${roomId}`;
    const expectedIdentity = boundary ? await createUserMediaIdentity(expectedMediaRoom, { participantId, scope: userMediaScope(sources)!,
      ...(boundary.codec === 3 ? { epoch: Number(claims.authEpoch) } : {}) }) : null;
    assert.equal(jwt.sub === (expectedIdentity?.identity ?? participantId) && jwt.iss === AUTHOR_HTTP_MEDIA_KEY && jwt.nbf === 0 && typeof jwt.name === "string", true,
      "the signed subject, issuer, not-before and display name are the intended values");
    assert.equal(Object.keys(jwt).sort().join(), v2 ? "attributes,exp,iss,name,nbf,sub,video" : "exp,iss,name,nbf,sub,video", "only the exact scoped identity claims");
    assert.equal(Object.keys(grant).sort().join(), v2 ? "canPublish,canPublishData,canPublishSources,canSubscribe,canUpdateOwnMetadata,room,roomJoin"
      : "canPublish,canPublishSources,canSubscribe,room,roomJoin", "only explicit allowed sources are granted");
    if (v2) {
      assert.deepEqual(jwt.attributes, expectedIdentity!.attributes);
      assert.equal(grant.canUpdateOwnMetadata, false);
      assert.equal(grant.canPublishData, true);
    }
    assert.equal(JSON.stringify(grant.canPublishSources) === JSON.stringify(sources), true, "signed sources match the requested authorised scope");
    assert.equal(grant.roomJoin === true && grant.canPublish === true && grant.canSubscribe === true, true, "the existing voice grant remains enabled");
    assert.equal(grant.room === expectedMediaRoom, true, "the actual activation namespace and room generation are preserved");
    const exp = Number(jwt.exp), lifetime = Number(body.expiresInSeconds), releaseClock = exp - lifetime;
    assert.equal(Number.isSafeInteger(exp) && exp <= deadline(proof) && Number.isSafeInteger(lifetime) && lifetime >= 1 && lifetime <= TTL, true,
      "neither the signed deadline nor the reported remainder widens the original proof");
    assert.equal(releaseClock >= before && releaseClock <= after, true, "expiresInSeconds describes the final release clock");
    assert.equal(exp >= Math.min(before + TTL, deadline(proof)) && exp <= Math.min(after + TTL, deadline(proof)), true,
      "absolute exp was selected from one signing clock before release");
    return { exp, lifetime };
  }
  async function both(roomId: string, session: { token: string; participantId: string }, v2 = false) {
    for (const transport of TRANSPORTS) await issued(() => send(roomId, session.participantId, session.token, transport), roomId, session.participantId, session.token, v2);
  }
  async function clipped(roomId: string, session: { token: string; participantId: string }, v2 = false) {
    for (const transport of TRANSPORTS) {
      try {
        await clock(deadline(session.token) * 1000 - Date.now() - 7_000);
        const result = await issued(() => send(roomId, session.participantId, session.token, transport), roomId, session.participantId, session.token, v2);
        assert.equal(result.exp === deadline(session.token) && result.lifetime <= 7, true, "a seven-second proof is never extended");
      } finally { await clock(0); }
    }
  }
  function refused(response: AuthorHttpResponse, status: number, error?: string, reason?: string) {
    assert.equal(response.status, status, `expected HTTP ${status}${error ? ` ${error}` : ""}; got ${response.status}`);
    const body = response.json<Claims>();
    if (error !== undefined) assert.equal(body.error === error, true, `expected ${error}`);
    if (reason !== undefined) assert.equal(body.reason === reason, true, `expected ${reason}`);
    const text = response.bytes.toString("utf8");
    assert.equal(["token", "expiresInSeconds", "livekitUrl"].some(key => key in body) || text.includes(AUTHOR_HTTP_MEDIA_SECRET)
      || text.includes(AUTHOR_HTTP_SECRET), false, "a refusal contains no credential, endpoint or signing secret");
  }
  async function held(phase: Hold, roomId: string, request: Send, change: () => Promise<unknown>) {
    const id = await h.arm(phase, roomId), pending = request(); void pending.catch(() => undefined);
    try { await h.phase(id, phase); await change(); await h.resume(); return await pending; }
    finally { await clock(0); await h.resume(); await pending.catch(() => undefined); }
  }
  async function body(roomId: string, session: { token: string; participantId: string }, transport: Transport, change: () => Promise<unknown>) {
    const stalled = h.stalled(MEDIA, transport === "bearer" ? session.token : {}, Buffer.from(JSON.stringify({ roomId,
      participantId: session.participantId, canPublishAudio: true, canPublishVideo: false,
      ...(transport === "body" ? { sessionToken: session.token } : {}) })));
    try { await stalled.admitted(); await change(); stalled.finish(); return await stalled.response; }
    finally { stalled.destroy(); await clock(0); }
  }
  async function pgWait(roomId: string, request: Send, change: (holder: PoolClient) => Promise<void>) {
    // Acquire the actual parent lock only after the genuine SDK JWT exists, then let its final release queue behind it.
    const id = await h.arm("media-prepared", roomId), pending = request(); void pending.catch(() => undefined);
    try {
      await h.phase(id, "media-prepared");
      return await h.held(roomId, () => { void h.resumePhase(id).catch(() => undefined); return pending; }, change);
    } finally { await clock(0); await h.resumePhase(id); await pending.catch(() => undefined); }
  }
  async function ackLost(phase: "legacy-state-token-ack-loss" | "state-token-ack-loss" | "media-credential-ack-loss", roomId: string,
    session: { token: string; participantId: string }) {
    const before = await counters(), holdId = randomUUID(), faultId = await h.arm(phase, roomId);
    const pending = send(roomId, session.participantId, session.token, "bearer", {}, { "x-author-hold-state-reply": holdId }); void pending.catch(() => undefined);
    try {
      await h.stateReplyBuffered(holdId); await h.phase(faultId, phase);
      await until(async () => (await counters())[0] === before[0] + 1, "only the post-release media completion failed");
      await h.flushStateReplies(); const response = await pending;
      assert.deepEqual(await counters(), [before[0] + 1, ...before.slice(1)], "one media completion and no other counter");
      return response;
    } finally { await h.flushStateReplies(); await pending.catch(() => undefined); }
  }
  async function signFault(roomId: string, session: { token: string; participantId: string }) {
    const before = await counters(), id = await h.arm("media-sign-fault", roomId);
    try { refused(await send(roomId, session.participantId, session.token), 500, "internal_error"); await h.phase(id, "media-sign-fault"); }
    finally { await h.arm("room-read", `disarmed-${randomUUID()}`); }
    assert.deepEqual(await counters(), [...before.slice(0, 4), before[4] + 1], "signer failure is not a post-release failure");
  }
  async function settled(roomId: string, persisted: boolean) {
    // The response is sent under the fence. Wait for its incompatible lock before checking transaction state.
    const holder = await h.pool.connect();
    try {
      await holder.query("begin"); await holder.query("set local lock_timeout='2s'");
      if (persisted) assert.equal((await holder.query("select 1 from rooms where room_id=$1 for update", [roomId])).rowCount, 1);
      else await holder.query("lock table rooms in exclusive mode");
    } finally { await holder.query("rollback").catch(() => undefined); holder.release(); }
    const open = await h.pool.query("select count(*)::int as open from pg_stat_activity where application_name=$1 and state like 'idle in transaction%'", [h.schema]);
    assert.equal(open.rows[0].open, 0, "no read-only transaction stays open");
  }
  return { clock, now, expire, stem, send, admin, createRoom, state, present, counters, issued, both, clipped, refused, held, body, pgWait, ackLost, signFault, settled };
}

test("user media credentials retain the original proof and fresh authority over native HTTP", postgres, async t => {
  await t.test("owned floor-1 fixture", async c => {
    const h = await startAuthorHttpFixture(c, 1, true, false, undefined, { ttlSeconds: TTL }), f = media(h);
    await c.test("public guest, private trusted Host/Member and virtual guest keep the genuine SDK grant over both transports", async () => {
      const publicRoom = await f.createRoom("public"), privateRoom = await f.createRoom("private"), virtual = randomUUID();
      const sessions = [[publicRoom, await f.state({ roomId: publicRoom })],
        [privateRoom, await f.state({ roomId: privateRoom, inviteToken: (await h.invite(privateRoom, "host")).inviteToken })],
        [privateRoom, await f.state({ roomId: privateRoom, inviteToken: (await h.invite(privateRoom, "member")).inviteToken })],
        [virtual, await f.state({ roomId: virtual })]] as const;
      for (const [roomId, session] of sessions) await f.both(roomId, session);
    });
  });

  await t.test("owned floor-2 fixture", async c => {
    const h = await startAuthorHttpFixture(c, 2, true, false, undefined, { ttlSeconds: TTL }), f = media(h);
    await c.test("live Member promotion changes the next credential's sources; a raced demotion never releases them", async () => {
      const bound = await h.room(), member = await h.session(bound.room.roomId), roomId = bound.room.roomId;
      await f.both(roomId, member, true);
      f.refused(await f.send(roomId, member.participantId, member.token, "body", { canPublishVideo: true }), 403, "forbidden", "media_publish_not_allowed");
      await h.transition(bound, `presenters/${member.participantId}/grant`, member);
      for (const transport of TRANSPORTS) await f.issued(() => f.send(roomId, member.participantId, member.token, transport, { canPublishVideo: true }),
        roomId, member.participantId, member.token, true, ["microphone", "screen_share", "screen_share_audio"]);
      f.refused(await f.held("media-prepared", roomId, () => f.send(roomId, member.participantId, member.token, "body", { canPublishVideo: true }),
        () => h.transition(bound, `presenters/${member.participantId}/revoke`, member)), ...RECOVERY);
      // The RS2 MAC does not encode role: a fresh request with this unchanged proof resolves the demoted authority.
      f.refused(await f.send(roomId, member.participantId, member.token, "body", { canPublishVideo: true }), 403, "forbidden", "media_publish_not_allowed");
      await f.both(roomId, member, true);
    });
  });

  await t.test("owned floor-2 fixture past the codec-3 media boundary", async c => {
    const h = await startAuthorHttpFixture(c, 2, true, false, undefined, { ttlSeconds: TTL }), f = media(h);
    await c.test("a room recreated with the same ID gets a new generation; a grant prepared for the old one is never released", async () => {
      const first = await h.room(), member = await h.session(first.room.roomId);
      const previous = await h.storage.roomIdentities.mediaIncarnation(first.room);
      f.refused(await f.held("media-prepared", first.room.roomId, () => f.send(first.room.roomId, member.participantId, member.token), async () => {
        await f.admin(f.stem(first.room.roomId), {}, "DELETE");
        await f.createRoom("public", first.room.roomId);
      }), 409);
      const recreated = await h.storage.roomIdentities.mediaIncarnation(first.room);
      assert.match(recreated ?? "", /^[a-f0-9]{32}$/); assert.notEqual(recreated, previous);
    });
  });

});

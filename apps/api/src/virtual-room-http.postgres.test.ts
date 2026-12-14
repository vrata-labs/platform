import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";
import { AUTHOR_HTTP_SECRET, authorHttpBearer, startAuthorHttpFixture, type AuthorHttpResponse } from "./plugins/author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 300_000 };
const codec = createRoomSessionV2Codec(AUTHOR_HTTP_SECRET);
const PRIVATE_LABEL = "fixture-private-virtual";
type Fixture = Awaited<ReturnType<typeof startAuthorHttpFixture>>;
type Phase = Parameters<Fixture["arm"]>[0];
type Items = { items: Array<{ participantId: string }> };
interface LegacyActor { roomId: string; participantId: string; token: string; role: string; exp: number }

/** Native HTTP vocabulary for one owned fixture. Failure messages carry phases and scalars only. */
function virtualHttp(h: Fixture) {
  const stem = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}`;
  async function issue(roomId: string = randomUUID(), extra: Record<string, unknown> = {}): Promise<LegacyActor> {
    const participantId = randomUUID();
    const response = await h.request("/api/tokens/state", "POST", {}, { roomId, participantId, displayName: "Virtual participant", ...extra });
    assert.equal(response.status, 200, "the floor-1 state token must be issued over HTTP");
    const { token, role } = response.json<{ token: string; role: string }>();
    const parts = token.split(".");
    assert.equal(parts.length === 2 && !token.startsWith("rs2."), true, "a floor-1 state token is body.signature, not a JWT or rs2 token");
    const claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
    assert.equal(claims.roomId === roomId && claims.participantId === participantId && Number.isSafeInteger(claims.exp), true,
      "the signed body binds the requested room and participant");
    return { roomId, participantId, token, role, exp: claims.exp as number };
  }
  async function createRoom(roomId: string, visibility: "public" | "private" = "public") {
    const response = await h.request("/api/rooms", "POST", h.adminHeaders, { roomId, tenantId: "demo-tenant", templateId: "meeting-room-basic",
      name: "Persisted legacy room", visibility, guestAllowed: visibility === "public" });
    assert.equal(response.status, 201, "the actual room must be created over HTTP");
  }
  const expiry = (actor: LegacyActor) => actor.exp * 1000 - Date.now() + 10;
  const presence = (actor: LegacyActor, method: "PUT" | "DELETE") => h.request(`${stem(actor.roomId)}/presence/${actor.participantId}`, method,
    authorHttpBearer(actor.token), method === "PUT" ? { participantId: actor.participantId, displayName: "Virtual participant", updatedAt: new Date().toISOString() } : undefined);
  const listPresence = (roomId: string, headers: Record<string, string> = {}) => h.request(`${stem(roomId)}/presence`, "GET", headers);
  const xrHistory = (roomId: string, token: string) => h.request(`${stem(roomId)}/xr-telemetry`, "GET", authorHttpBearer(token));
  const write = (actor: LegacyActor, kind: "diagnostics" | "significant" | "idle", label = PRIVATE_LABEL, requestId = randomUUID()) => kind === "diagnostics"
    ? h.request(`${stem(actor.roomId)}/diagnostics`, "POST", { ...authorHttpBearer(actor.token), "x-request-id": requestId },
      { participantId: actor.participantId, issueCode: label, note: "screenshare_started" })
    : h.request(`${stem(actor.roomId)}/xr-telemetry/${actor.participantId}`, "PUT", authorHttpBearer(actor.token),
      { statusLine: label, currentSeatId: null, ...(kind === "significant" ? { kind: "seat" } : {}), updatedAt: new Date().toISOString() });
  const has = (response: AuthorHttpResponse, value: string) => response.bytes.toString("utf8").includes(value);
  const rows = async (roomId: string) => ({ diagnostics: (await h.storage.getDiagnostics(roomId)).length, xr: (await h.storage.getXrTelemetry(roomId)).length });
  async function adminXr(roomId: string) {
    const response = await h.request(`${stem(roomId)}/xr-telemetry`, "GET", h.adminHeaders);
    assert.equal(response.status, 200); return response.json<Items>().items;
  }
  async function metrics(pattern: RegExp) {
    const response = await h.request("/metrics"); assert.equal(response.status, 200);
    return response.bytes.toString("utf8").split("\n").filter(line => pattern.test(line));
  }
  const telemetryMetrics = () => metrics(/^vrata_(diagnostic_reports|screen_share_|room_join_failures)/);
  const requestFailures = async () => {
    const lines = await metrics(/^vrata_api_request_failures_total /);
    assert.equal(lines.length, 1, "exactly one request failure metric line");
    return lines;
  };
  async function presenceMetrics() {
    const lines = await metrics(/^vrata_active_(rooms|participants) /);
    const value = (name: string) => Number(lines.find(line => line.startsWith(`${name} `))?.split(" ")[1]);
    return { rooms: value("vrata_active_rooms"), participants: value("vrata_active_participants") };
  }
  function denied(response: AuthorHttpResponse, status: number, error: string, reason?: string, privateValues: string[] = []) {
    assert.equal(response.status, status, `expected ${error}; received HTTP ${response.status}`);
    const body = response.json<Record<string, unknown>>();
    assert.equal(body.error === error && (reason === undefined || body.reason === reason), true, `expected ${error}/${reason ?? "-"}`);
    for (const value of [PRIVATE_LABEL, "reportId", "\"items\"", AUTHOR_HTTP_SECRET, ...privateValues]) {
      assert.equal(has(response, value), false, "a refusal echoes no prepared content, credential or success metadata");
    }
  }
  async function noEffect(roomId: string, requestId: string, before: string[]) {
    assert.equal(await h.diagnosticPublishedCount(requestId), 0, "no diagnostic event is published");
    assert.deepEqual(await rows(roomId), { diagnostics: 0, xr: 0 });
    assert.deepEqual(await adminXr(roomId), [], "no XR live state or history");
    assert.deepEqual(await telemetryMetrics(), before, "diagnostic and screen-share metrics are unchanged");
  }
  /** Holds one request at a child phase; cleanup always resets the clock and resumes. */
  async function held<T>(phase: Phase, roomId: string, request: () => Promise<T>, change: () => Promise<unknown>, skip = 0): Promise<T> {
    const id = await h.arm(phase, roomId, skip);
    const pending = request(); void pending.catch(() => undefined);
    try { await h.phase(id, phase); await change(); await h.resume(); return await pending; }
    finally { await h.clock(0); await h.resume(); await pending.catch(() => undefined); }
  }
  return { issue, createRoom, expiry, presence, listPresence, xrHistory, write, has, rows, adminXr, telemetryMetrics, requestFailures, presenceMetrics,
    denied, noEffect, held };
}

test("floor-1 virtual rooms and their persisted neighbours are fenced end to end over native HTTP", postgres, async t => {
  await t.test("owned floor-1 fixture; activation is its last case", async c => {
    const h = await startAuthorHttpFixture(c, 1, true);
    const v = virtualHttp(h);

    await c.test("virtual presence round-trips and is counted by the aggregate metrics", async () => {
      const actor = await v.issue(); const before = await v.presenceMetrics();
      assert.equal((await v.presence(actor, "PUT")).status, 200);
      const listed = await v.listPresence(actor.roomId);
      assert.deepEqual([listed.status, listed.json<Items>().items.map(item => item.participantId)], [200, [actor.participantId]]);
      assert.deepEqual(await v.presenceMetrics(), { rooms: before.rooms + 1, participants: before.participants + 1 });
      assert.equal((await v.presence(actor, "DELETE")).status, 200);
      assert.deepEqual((await v.listPresence(actor.roomId)).json(), { items: [] });
      assert.deepEqual(await v.presenceMetrics(), before);
      assert.equal(await h.storage.getRoom(actor.roomId), null, "virtual presence never materializes a room");
    });

    await h.pool.query(`create function virtual_http_commit_fault() returns trigger language plpgsql as $$ begin
      if coalesce(new.payload->>'issueCode',new.payload->>'statusLine')='fixture-reject-commit' then raise exception 'fixture_commit_rejected'; end if;
      return null; end $$`);
    for (const table of ["runtime_diagnostics", "xr_telemetry"]) await h.pool.query(`create constraint trigger virtual_http_commit_fault
      after insert on ${table} deferrable initially deferred for each row execute function virtual_http_commit_fault()`);
    for (const {} of ["diagnostics", "significant"] as const) {
    }

  });

  await t.test("owned floor-2 fixture: persisted v2 presence", async c => {
    const h = await startAuthorHttpFixture(c, 2, true);
    const v = virtualHttp(h);
    const presencePath = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}/presence`;

    await c.test("a v2 presence DELETE held before its fence is denied after revocation and keeps the entry", async () => {
      const f = await h.room(); await h.present(f.room.roomId, f.host);
      const response = await v.held("telemetry-effect", f.room.roomId,
        () => h.request(`${presencePath(f.room.roomId)}/${f.host.participantId}`, "DELETE", authorHttpBearer(f.host.token)), async () => {
          const proof = codec.verify(f.host.token, f.room); assert.ok(proof);
          await h.storage.roomIdentities.revoke(f.room, proof.identityId, proof.authEpoch);
        });
      v.denied(response, 409, "identity_required", undefined, [f.host.token]);
      const observed = await h.request(presencePath(f.room.roomId), "GET", h.adminHeaders);
      assert.equal(observed.status === 200 && v.has(observed, f.host.participantId), true, "the presence entry was not removed");
    });
  });
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Client, Pool } from "pg";
import { TokenVerifier } from "livekit-server-sdk";
import { PDFDocument } from "pdf-lib";
import { DEFAULT_PRIVATE_ROOM_MEDIA_MODES, getRoomPermissions } from "@vrata/shared-types";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";

import { assignmentOnlyAdministratorKey, operatorCustomAdministratorKey } from "./assignment-only-administrator-key.js";
import { ACCOUNT_ROOM_ADMINISTRATOR_SCOPES, ROOM_ADMINISTRATOR_SCOPES } from "./integration-auth.js";
import { exchangeRoomGrant } from "./room-grant-exchange.js";
import { createGrantCode, grantCodeHash } from "./room-grants.js";
import { readMediaScreenAuthority } from "./media-screen-service.js";
import { PostgresStorage } from "./storage.js";
import { startApiProcess, startRoomStateProcess, type ApiProcess } from "./testing/api-process.js";
import { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion } from "./testing/integration-assertions.js";

const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
const rollbackApi = process.env.VRATA_ROOM_ADMIN_ROLLBACK_API_ENTRY;
const postgres = { skip: !postgresUrl && !process.env.CI, timeout: 120_000 };
const tenantId = `pt_${"A".repeat(26)}`;
const foreignTenantId = `pt_${"B".repeat(26)}`;
const ownerSubject = `acct_${"A".repeat(26)}`;
const subject = `acct_${"B".repeat(26)}`;
const otherSubject = `acct_${"C".repeat(26)}`;
const standalone = { tenantId: "demo-tenant", roomId: "demo-room", kind: "standalone-standard", subject } as const;
const accountName = "Confirmed account";
const ordinary = createIntegrationTestKey();
const worker = createIntegrationTestKey("room-admin-worker");
const reader = createIntegrationTestKey("room-admin-reader");
const stateSecret = "account-room-administrator-postgres-secret";
const internalToken = "account-room-administrator-internal";
const operatorPath = "/integration/v1/account-room-administrators";
const assignmentsPath = `${operatorPath}/assignments`;
const roomPath = (roomId: string) => `/integration/v1/tenants/${tenantId}/rooms/${roomId}`;
const assertError = (reply: { status: number; body: { error: { code: string } } }, status: number, code: string) =>
  assert.deepEqual([reply.status, reply.body.error.code], [status, code]);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, env: Record<string, string> = {}, options: {
  beforeMigration?: (pool: Pool) => Promise<void>;
  demoMaxParticipants?: number;
} = {}) {
  assert.ok(postgresUrl, "VRATA_TEST_POSTGRES_URL is required in CI");
  const schema = `account_room_admin_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: postgresUrl });
  const connection = new URL(postgresUrl);
  connection.searchParams.set("options", `-c search_path=${schema},public`);
  const pool = new Pool({ connectionString: connection.href });
  let api: ApiProcess | undefined;
  t.after(async () => {
    try {
      await api?.stop();
      await pool.end();
      await admin.query(`drop schema if exists "${schema}" cascade`);
    } finally { await admin.end(); }
  });
  await admin.query(`create schema "${schema}"`);
  await options.beforeMigration?.(pool);
  const storage = new PostgresStorage(pool);
  await storage.init();
  await storage.transitionReferenceTemplateCatalog("active");
  await storage.identityProtocol.raise(2);
  await storage.upsertIntegrationTenant({ tenantId, managedBy: ordinary.issuer, displayName: "Room tenant" });
  await storage.upsertIntegrationTenant({ tenantId: foreignTenantId, managedBy: "portal:prod", displayName: "Foreign tenant" });
  const accessUntil = new Date(Date.now() + 1_200_000).toISOString();
  const customVersion = await storage.registerPrivateSceneVersion({
    tenantId, bundleId: "office", version: "v1", bundleVersionId: randomUUID(), archiveSha256: "a".repeat(64),
    contentHash: `sha256:${"b".repeat(64)}`, sizeBytes: 2,
    files: [{ path: "scene.json", contentType: "application/json", sha256: "c".repeat(64), sizeBytes: 2 }],
    state: "candidate", createdAt: new Date().toISOString(), validation: { issues: [] }
  });
  assert.ok(customVersion);
  const custom = await storage.createManagedRoom({ roomId: randomUUID(), tenantId, name: "Custom room" }, {
    managedBy: ordinary.issuer, kind: "custom", customVersion, ownerSubject, accessUntil, graceSeconds: 0, operationId: randomUUID()
  });

  const apiEnv = {
    POSTGRES_URL: connection.href, STATE_TOKEN_SECRET: stateSecret, VRATA_INTERNAL_SERVICE_TOKEN: internalToken,
    VRATA_PORTAL_MANAGED: "true", VRATA_INTEGRATION_KEYS: integrationKeysEnv([ordinary]),
    VRATA_ROOM_ADMINISTRATOR_SCOPES: JSON.stringify({ [ordinary.kid]: ROOM_ADMINISTRATOR_SCOPES }),
    VRATA_ACCOUNT_ROOM_ADMINISTRATOR_KEYS: JSON.stringify([
      ...JSON.parse(integrationKeysEnv([worker], ACCOUNT_ROOM_ADMINISTRATOR_SCOPES)),
      ...JSON.parse(integrationKeysEnv([reader], ["readAccountRoomAdministratorTargets"]))
    ]),
    VRATA_DEMO_POLICIES: JSON.stringify([{
      policyId: "local-demo", templates: ["meeting-room-basic"], absoluteLifetimeSeconds: 1800, idleTimeoutSeconds: 600,
      maxParticipants: options.demoMaxParticipants ?? 2,
      features: { voice: true, screenShare: false, documents: false, upload: false, remoteBrowser: false }
    }]),
    RUNTIME_BASE_URL: "https://app.example.test", LIVEKIT_URL: "", ...env
  };
  const restartApi = async (apiEntry?: string) => {
    await api?.stop();
    api = await startApiProcess(apiEnv, apiEntry);
  };
  await restartApi();
  const call = async (method: string, path: string, input: { token?: string | null; key?: string; body?: unknown } = {}) => {
    const token = input.token === undefined && path.startsWith(operatorPath) ? signIntegrationAssertion(worker) : input.token;
    const response = await fetch(`${api!.baseUrl}${path}`, {
      method, body: JSON.stringify(input.body), signal: AbortSignal.timeout(10_000), headers: {
        "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(input.key ? { "idempotency-key": input.key } : {}),
        ...(path.startsWith("/api/internal/") ? { "x-vrata-internal-token": internalToken } : {})
      }
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const create = async (kind: "reference" | "demo-instance") => {
    const result = await call("POST", `/integration/v1/tenants/${tenantId}/rooms`, {
      token: signIntegrationAssertion(ordinary), key: randomUUID(),
      body: { kind, template: { templateId: "meeting-room-basic", version: "2.0.0" }, name: kind, accessUntil,
        ...(kind === "demo-instance" ? { demoPolicyId: "local-demo" } : {}) }
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.roomId as string;
  };
  const demo = await create("demo-instance");
  const targets = {
    custom: { tenantId, roomId: custom.roomId, kind: "custom", subject },
    "demo-instance": { tenantId, roomId: demo, kind: "demo-instance", subject }
  } as const;
  const assign = (target: object, expectedRevision: number, key = randomUUID()) =>
    call("POST", assignmentsPath, { key, body: { ...target, expectedRevision } });
  const revoke = (target: object, id: string, expectedRevision: number, key = randomUUID()) =>
    call("POST", `${assignmentsPath}/${id}/revoke`, { key, body: { ...target, expectedRevision } });
  const entry = (target: object, id: string, key = randomUUID(), fields = {}) =>
    call("POST", `${assignmentsPath}/${id}/entry`, { key, body: { ...target, ...fields } });
  const read = (target: Record<string, string>, id: string) =>
    call("GET", `${assignmentsPath}/${id}?${new URLSearchParams(target)}`);
  const publishCustom = () => storage.publishPrivateScene(custom.roomId, customVersion.bundleVersionId, null, randomUUID());
  return { api: api!, restartApi, call, pool, storage, create, targets, assign, revoke, entry, read, publishCustom };
}

async function mediaFixture(t: TestContext) {
  const rooms = new Map<string, Set<string>>();
  const peers = new Map<string, { identity: string; attributes: Record<string, string>; permission: { canUpdateMetadata: false } }>();
  const removed = new Map<string, ReturnType<typeof deferred>>();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const respond = (value: object) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    switch (req.url?.split("/").at(-1)) {
      case "CreateRoom":
        if (!rooms.has(body.name)) rooms.set(body.name, new Set());
        return respond({ name: body.name });
      case "ListRooms":
        return respond({ rooms: [...rooms.keys()].map(name => ({ name })) });
      case "ListParticipants":
        return respond({ participants: [...(rooms.get(body.room) ?? [])].map(identity => peers.get(identity)) });
      case "RemoveParticipant":
        rooms.get(body.room)?.delete(body.identity);
        removed.get(body.identity)?.resolve();
        return respond({});
      case "DeleteRoom":
        rooms.delete(body.room);
        return respond({});
      default:
        return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ code: "bad_route" }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = `127.0.0.1:${(server.address() as { port: number }).port}`;
  const apiKey = "test-livekit-key", apiSecret = "test-livekit-room-administrator-signing-secret";
  const connect = async (token: string) => {
    const claims = await new TokenVerifier(apiKey, apiSecret).verify(token);
    const { sub: identity, attributes, video } = claims;
    assert.ok(identity && attributes && video?.room && video.roomJoin);
    const name = video.room;
    const joined = rooms.get(name) ?? new Set<string>();
    rooms.set(name, joined);
    peers.set(identity, { identity, attributes, permission: { canUpdateMetadata: false } });
    joined.add(identity);
    const evicted = deferred();
    removed.set(identity, evicted);
    return { claims, evicted: evicted.promise, connected: () => rooms.get(name)?.has(identity) === true };
  };
  return { connect, env: { LIVEKIT_URL: `ws://${address}`, LIVEKIT_API_URL: `http://${address}`, LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret } };
}

test("operator snapshot and exact managed targets: key scopes, tenant, room, kind, subject, assignment and access window", postgres, async t => {
  const { call, pool, storage, create, targets, assign, read, revoke, entry } = await fixture(t);
  const { custom, "demo-instance": demo } = targets;
  const reference = await create("reference");
  const preview = await create("reference");
  await pool.query("update integration_rooms set kind='preview' where room_id=$1", [preview]);
  // A tenant or room owned by another issuer must not leak into this issuer's snapshot.
  await storage.createManagedRoom({ roomId: randomUUID(), tenantId: foreignTenantId, name: "Foreign demo" }, {
    managedBy: "portal:prod", kind: "demo-instance", accessUntil: new Date(Date.now() + 600_000).toISOString(),
    graceSeconds: 0, operationId: randomUUID()
  });
  const snapshot = () => call("GET", `${operatorPath}/targets`, { token: signIntegrationAssertion(reader) });
  const expected = (target: typeof custom | typeof demo, revision: number) => ({
    tenantId, roomId: target.roomId, kind: target.kind, externalSlug: null, revision
  });
  const standaloneTargets = ["avatar-fitting-room", standalone.roomId].map(roomId => ({
    tenantId: standalone.tenantId, roomId, externalSlug: roomId, kind: standalone.kind, revision: 0
  }));
  const initial = await snapshot();
  assert.equal(initial.status, 200);
  assert.equal(initial.body.contract, "account-room-administrator-v1");
  assert.deepEqual(initial.body.targets.sort((a: { kind: string }, b: { kind: string }) => a.kind.localeCompare(b.kind)), [
    expected(custom, 0), expected(demo, 0), ...standaloneTargets
  ]);
  assertError(await call("GET", `${operatorPath}/targets`, { token: null }), 401, "unauthenticated");
  for (const token of [signIntegrationAssertion(ordinary), signIntegrationAssertion(ordinary, { sub: ownerSubject })]) {
    assertError(await call("GET", `${operatorPath}/targets`, { token }), 403, "forbidden_scope");
  }
  assertError(await call("POST", assignmentsPath, {
    token: signIntegrationAssertion(reader), key: randomUUID(), body: { ...custom, expectedRevision: 0 }
  }), 403, "forbidden_scope");
  const rosterPath = `${roomPath(custom.roomId)}/administrators`;
  assertError(await call("GET", rosterPath, { token: signIntegrationAssertion(worker, { sub: ownerSubject }) }), 403, "forbidden_scope");
  assertError(await assign({ ...custom, tenantId: foreignTenantId }, 0), 403, "tenant_mismatch");
  assertError(await assign({ ...custom, kind: demo.kind }, 0), 404, "room_not_found");
  assertError(await assign({ ...custom, subject: "recipient@example.test" }, 0), 400, "invalid_request");
  for (const [kind, roomId] of [["reference", reference], ["preview", preview]]) {
    assertError(await assign({ ...custom, roomId, kind }, 0), 400, "invalid_request");
    assertError(await assign({ ...custom, roomId }, 0), 404, "room_not_found");
  }

  const key = randomUUID();
  const created = await assign(custom, 0, key);
  assert.equal(created.status, 201);
  const id = created.body.assignment.assignmentId;
  const replay = await assign(custom, 0, key);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(replay.body, created.body);
  assertError(await assign({ ...custom, subject: otherSubject }, 0, key), 409, "idempotency_key_reused");
  assertError(await assign(demo, 0, key), 409, "idempotency_key_reused");
  const stale = await assign(custom, 0);
  assertError(stale, 409, "revision_mismatch");
  assert.equal(stale.body.error.details.currentRevision, 1);
  const unchanged = await assign(custom, 1);
  assert.equal(unchanged.status, 200);
  assert.deepEqual(unchanged.body, created.body);
  const receipt = await read(custom, id);
  assert.equal(receipt.status, 200);
  assert.deepEqual(receipt.body, { ...expected(custom, 1), ...created.body.assignment, state: "active", revokedAt: null });
  const storedOperation = await storage.findIntegrationOperation(`host-operator:${worker.kid}`, key);
  assert.equal(storedOperation?.resultRevision, 1);
  assert.equal(await storage.findIntegrationOperation(ordinary.issuer, key), null);
  const ownerRoster = await call("GET", rosterPath, { token: signIntegrationAssertion(ordinary, { sub: ownerSubject }) });
  assert.deepEqual(ownerRoster.body, { revision: 1, items: [created.body.assignment] });
  for (const [method, path, body] of [
    ["POST", assignmentsPath, { ...custom, expectedRevision: 1 }],
    ["GET", `${assignmentsPath}/${id}?${new URLSearchParams(custom)}`, undefined],
    ["POST", `${assignmentsPath}/${id}/revoke`, { ...custom, expectedRevision: 1 }],
    ["POST", `${assignmentsPath}/${id}/entry`, custom]
  ] as const) {
    assertError(await call(method, path, { key: randomUUID(), body, token: signIntegrationAssertion(ordinary, { sub: ownerSubject }) }),
      403, "forbidden_scope");
  }
  assert.equal((await storage.getRoom(custom.roomId))?.managed?.ownerSubject, ownerSubject);
  for (const [target, attempt] of [[{ ...custom, subject: otherSubject }, id], [custom, randomUUID()], [demo, id]] as const) {
    assertError(await read(target, attempt), 404, "room_administrator_assignment_not_found");
    assertError(await entry(target, attempt), 404, "room_administrator_assignment_not_found");
    assertError(await revoke(target, attempt, target === demo ? 0 : 1), 404, "room_administrator_assignment_not_found");
  }
  assertError(await entry(custom, id), 400, "invalid_request"); // The private scene is not published.
  await pool.query("update integration_rooms set status='paused' where room_id=$1", [custom.roomId]);
  assertError(await entry(custom, id), 423, "room_paused");
  assertError(await revoke(custom, id, 1), 423, "room_paused");
  await pool.query("update integration_rooms set access_until=clock_timestamp(),status='active' where room_id=$1", [custom.roomId]);
  assertError(await assign(custom, 1), 410, "access_expired");
  assert.ok(await storage.closeManagedRoom(custom.roomId, 0, "Test close", randomUUID()));
  assertError(await assign(custom, 1), 410, "room_closed");
  assert.deepEqual((await snapshot()).body.targets, [...standaloneTargets, expected(demo, 0)]);
  assert.equal(await pool.query("select 1 from room_identities_v2").then(result => result.rowCount), 0);
});

test("operator managed roster: concurrent writers share the revision and a missing receipt rolls back the effect", postgres, async t => {
  const { call, pool, storage, targets, assign, read, revoke, entry } = await fixture(t);
  const { custom, "demo-instance": demo } = targets;
  const [ownerWrite, operatorWrite] = await Promise.all([
    call("POST", `${roomPath(custom.roomId)}/administrators`, { token: signIntegrationAssertion(ordinary, { sub: ownerSubject }),
      key: randomUUID(), body: { subject: otherSubject, expectedRevision: 0 } }),
    assign(custom, 0)
  ]);
  assert.deepEqual([ownerWrite.status, operatorWrite.status].sort(), [201, 409]);
  const key = randomUUID();
  const same = await Promise.all([assign(demo, 0, key), assign(demo, 0, key)]);
  assert.deepEqual(same.map(reply => reply.status), [201, 201]);
  assert.equal(same.filter(reply => reply.headers.get("idempotency-replayed") === "true").length, 1);
  assert.deepEqual(same[0].body, same[1].body);
  const id = same[0].body.assignment.assignmentId;

  await pool.query(`create function skip_operator_receipt() returns trigger language plpgsql as $$
    begin return null; end $$;
    create trigger skip_operator_receipt before update on integration_operations
    for each row when (new.principal like 'host-operator:%' and new.state='succeeded') execute function skip_operator_receipt()`);
  const another = { ...demo, subject: otherSubject };
  const assignKey = randomUUID();
  const entryKey = randomUUID();
  const revokeKey = randomUUID();
  assertError(await assign(another, 1, assignKey), 503, "dependency_unavailable");
  assertError(await entry(demo, id, entryKey), 503, "dependency_unavailable");
  assertError(await revoke(demo, id, 1, revokeKey), 503, "dependency_unavailable");
  assert.equal((await pool.query("select 1 from integration_grants where room_id=$1", [demo.roomId])).rowCount, 0);
  assert.equal((await read(demo, id)).body.state, "active");
  assert.equal((await read(demo, id)).body.revision, 1);
  for (const key of [assignKey, entryKey, revokeKey]) {
    assert.equal(await storage.findIntegrationOperation(`host-operator:${worker.kid}`, key), null);
  }
  await pool.query("drop trigger skip_operator_receipt on integration_operations");
  const revoked = await revoke(demo, id, 1, revokeKey);
  assert.equal(revoked.status, 200);
  assert.deepEqual((await revoke(demo, id, 1, revokeKey)).body, revoked.body);
  assertError(await revoke(demo, id, 2, revokeKey), 409, "idempotency_key_reused");
  assert.equal((await read(demo, id)).body.state, "revoked");
  assert.equal((await assign(another, 2, assignKey)).status, 201);
});

for (const kind of ["custom", "demo-instance"] as const) {
  test(`operator ${kind}: never-entered account, irreversible entry, renewal, HTTP and WebSocket verification`, postgres, async t => {
    const { api, call, pool, storage, targets, assign, read, revoke, entry, publishCustom } = await fixture(t);
    if (kind === "custom") assert.equal(await publishCustom(), true);
    const target = targets[kind];
    const { roomId } = target;
    const scope = { tenantId, roomId };
    const assigned = await assign(target, 0);
    assert.equal(assigned.status, 201);
    const id = assigned.body.assignment.assignmentId as string;
    assert.equal((await read(target, id)).body.state, "active");
    assert.equal((await pool.query("select 1 from room_identities_v2 where room_id=$1", [roomId])).rowCount, 0);
    const ordinaryVisit = async (recipient: string) => {
      const grant = await call("POST", `${roomPath(roomId)}/grants`, { token: signIntegrationAssertion(ordinary),
        key: randomUUID(), body: { role: "host", purpose: "visit", subject: recipient } });
      assert.equal(grant.status, 201);
      return call("POST", "/api/room-grants/exchange", { body: { roomId, code: new URL(grant.body.entryUrl).hash.slice("#grant=".length) } });
    };
    const independent = kind === "demo-instance" ? await ordinaryVisit(subject) : null;
    if (independent) {
      assert.equal(independent.status, 200);
      assert.ok(createRoomIdentityCodec(stateSecret).verify(independent.body.identityCredential, scope));
    }
    const keyContext = kind === "custom" ? operatorCustomAdministratorKey(stateSecret) : assignmentOnlyAdministratorKey(stateSecret);
    const issue = async (assignmentId = id) => {
      const key = randomUUID();
      const fields = { expiresAt: new Date(Date.now() + 600_000).toISOString() };
      const response = await entry(target, assignmentId, key, fields);
      assert.equal(response.status, 201, JSON.stringify(response.body));
      const { entryUrl, ...metadata } = response.body;
      assert.deepEqual([metadata.subject, metadata.role, metadata.purpose, metadata.maxUses, metadata.usedCount], [subject, "member", "visit", 1, 0]);
      assert.ok(Date.parse(metadata.expiresAt) <= Date.now() + 120_000);
      const replay = await entry(target, assignmentId, key, fields);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.deepEqual(replay.body, metadata);
      const url = new URL(entryUrl);
      const code = url.hash.slice("#grant=".length);
      const grantId = metadata.grantId as string;
      assert.equal(url.pathname, `/rooms/${roomId}`);
      const stored = (await pool.query("select code_hash, administrator_assignment_id from integration_grants where grant_id=$1", [grantId])).rows[0];
      assert.deepEqual(stored, { code_hash: grantCodeHash(keyContext, code), administrator_assignment_id: assignmentId });
      assert.deepEqual((await storage.findIntegrationOperation(`host-operator:${worker.kid}`, key))?.responseBody, metadata);
      return { key, fields, code, grantId };
    };
    const exchange = (code: string, options: Pick<Parameters<typeof exchangeRoomGrant>[0], "now" | "release"> = {}) =>
      exchangeRoomGrant({ storage, secret: stateSecret, requestId: "operator-entry-boundary", payload: { roomId, code },
        reserveAdmission: async () => true, ...options });
    const used = async (grantId: string) => (await pool.query<{ used_count: number }>(
      "select used_count from integration_grants where grant_id=$1", [grantId])).rows[0]!.used_count;
    const assertSpent = async ({ code, grantId }: Awaited<ReturnType<typeof issue>>) => {
      assert.equal(await used(grantId), 1);
      const replay = await exchange(code);
      assert.deepEqual([replay.status, (replay.body.error as { code: string }).code], [409, "grant_invalid"]);
      assert.equal(await used(grantId), 1);
    };
    const before = await issue();
    let samples = 0;
    await assert.rejects(exchange(before.code, { now: () => ++samples === 1 ? Date.now() : Number.NaN }), /invalid_identity_credential/);
    assert.equal(await used(before.grantId), 0);
    assert.equal((await exchange(before.code)).status, 200);
    await assertSpent(before);

    const after = await issue();
    const link = t.mock.method(storage, "recordManagedRoomGrantIdentity", async () => { throw new Error("test: entry link failed"); });
    try {
      await assert.rejects(exchange(after.code), /entry link failed/);
      assert.deepEqual(await storage.listManagedRoomGrantIdentities(after.grantId), []);
      await assertSpent(after);
    } finally { link.mock.restore(); }
    const lost = await issue();
    await assert.rejects(exchange(lost.code, { release: result => {
      assert.equal(result.status, 200);
      assert.ok(createRoomIdentityCodec(keyContext).verify(result.body.identityCredential, scope));
      assert.ok(createRoomSessionV2Codec(keyContext).verify(result.body.sessionToken, scope));
      throw new Error("test: response lost");
    } }), /response lost/);
    await assertSpent(lost);
    const recovered = await issue();
    const payload = { roomId, code: recovered.code };
    const admissions = await Promise.all([
      call("POST", "/api/room-grants/exchange", { body: payload }),
      call("POST", "/api/room-grants/exchange", { body: payload })
    ]);
    assert.deepEqual(admissions.map(result => result.status).sort(), [200, 409]);
    const admitted = admissions.find(result => result.status === 200)!.body;
    assert.equal(await used(recovered.grantId), 1);
    assert.equal(admitted.role, "member");
    assert.equal(createRoomIdentityCodec(stateSecret).verify(admitted.identityCredential, scope), null);
    const renew = () => call("POST", "/api/tokens/state", {
      body: { roomId, identityProtocolVersion: 2, identityCredential: admitted.identityCredential }
    });
    const renewed = await renew();
    assert.deepEqual([renewed.status, renewed.body.participantId, renewed.body.isRoomAdministrator, renewed.body.isOwner],
      [200, admitted.participantId, true, false]);
    const verify = () => call("POST", "/api/internal/identity-session/verify", {
      body: { roomId, participantId: renewed.body.participantId, sessionToken: renewed.body.token, includeSceneContext: true }
    });
    const verified = await verify();
    assert.deepEqual([verified.status, verified.body.role, verified.body.roomAdministratorAssignmentId, verified.body.roomAdministratorRevision],
      [200, "member", id, 1]);
    const http = () => call("GET", `/api/rooms/${roomId}/session-control`, { token: renewed.body.token });
    const httpResult = await http();
    assert.deepEqual([httpResult.status, httpResult.body.participant.isRoomAdministrator], [200, true]);
    if (kind === "demo-instance") {
      assert.notEqual(admitted.participantId, independent!.body.participantId);
      assertError(await ordinaryVisit(otherSubject), 503, "capacity_full");
      const invite = await call("POST", `/api/rooms/${roomId}/invites`, { token: renewed.body.token, body: { role: "guest" } });
      assert.equal(invite.status, 403);
    }

    const roomState = await startRoomStateProcess({
      API_INTERNAL_URL: "", API_PORT: new URL(api.baseUrl).port, STATE_TOKEN_SECRET: stateSecret, VRATA_INTERNAL_SERVICE_TOKEN: internalToken
    });
    t.after(() => roomState.stop());
    const socketUrl = new URL(roomState.baseUrl);
    socketUrl.protocol = "ws:";
    socketUrl.search = new URLSearchParams({ roomId, participantId: renewed.body.participantId, accessToken: renewed.body.token }).toString();
    const socket = new WebSocket(socketUrl);
    t.after(() => socket.close());
    const confirmed = new Promise<{ mediaObjects: { surfaces: Record<string, unknown> } }>((resolve, reject) => {
      socket.addEventListener("message", event => {
        const message = JSON.parse(String(event.data));
        if (message.type === "room_state") resolve(message.room);
      });
      socket.addEventListener("close", event => reject(new Error(
        `WebSocket closed before room_state: ${event.code} ${event.reason}\n${roomState.logs()}\n${api.logs()}`
      )), { once: true });
    });
    const roomStateSnapshot = await confirmed;
    if (kind === "demo-instance") {
      assert.equal(verified.body.roomTemplate.templateId, "meeting-room-basic");
      assert.deepEqual(Object.keys(roomStateSnapshot.mediaObjects.surfaces).sort(),
        verified.body.roomTemplate.surfaces.map((surface: { surfaceId: string }) => surface.surfaceId).sort());
      const { rows } = await pool.query("select surface_id from room_surface_guards where room_id=$1", [roomId]);
      assert.deepEqual(rows, [{ surface_id: "" }]);
    }
    const closed = once(socket, "close", { signal: t.signal });
    const pending = await issue();
    const revokeKey = randomUUID();
    await pool.query(`create function reject_revoke_receipt() returns trigger language plpgsql as $$
      begin raise exception 'test: revoke receipt failed'; end $$;
      create trigger reject_revoke_receipt before update on integration_operations
      for each row when (new.kind='account-room-administrator.revoke' and new.state='succeeded') execute function reject_revoke_receipt()`);
    try {
      assertError(await revoke(target, id, 1, revokeKey), 503, "dependency_unavailable");
      assert.equal((await read(target, id)).body.state, "active");
      assert.equal((await verify()).status, 200);
    } finally { await pool.query("drop trigger reject_revoke_receipt on integration_operations"); }
    assert.equal((await revoke(target, id, 1, revokeKey)).status, 200);
    assert.equal((await read(target, id)).body.state, "revoked");
    const oldReceipt = await entry(target, id, pending.key, pending.fields);
    assert.equal(oldReceipt.headers.get("idempotency-replayed"), "true");
    assert.equal("entryUrl" in oldReceipt.body, false);
    assert.equal((await verify()).status, 401);
    assert.notEqual((await renew()).status, 200);
    assert.notEqual((await http()).status, 200);
    const [exit] = await closed;
    assert.deepEqual([exit.code, exit.reason], [1008, "invalid_session_token"]);
    assertError(await call("POST", "/api/room-grants/exchange", { body: { roomId, code: pending.code } }), 410, "grant_revoked");
    if (independent) {
      const verified = await call("POST", "/api/internal/identity-session/verify", {
        body: { roomId, participantId: independent.body.participantId, sessionToken: independent.body.sessionToken }
      });
      assert.deepEqual([verified.status, verified.body.role, verified.body.roomAdministratorAssignmentId], [200, "host", undefined]);
    }
    const replacement = await assign(target, 2);
    assert.equal(replacement.status, 201);
    assert.notEqual(replacement.body.assignment.assignmentId, id);
    assertError(await entry(target, id), 404, "room_administrator_assignment_not_found");
  });
}

test("assignment entry compensates only its own spend after an unacknowledged PostgreSQL COMMIT", postgres, async t => {
  const { call, pool, storage, targets, assign, entry, publishCustom } = await fixture(t);
  assert.ok(await publishCustom());
  for (const target of [...Object.values(targets), standalone]) {
    await t.test(target.kind, async t => {
      const { roomId, kind } = target;
      const table = kind === "standalone-standard" ? "room_administrator_entry_grants_v2" : "integration_grants";
      const scopedTarget = kind === "standalone-standard" ? { ...target, displayName: accountName } : target;
      const assignment = await assign(scopedTarget, 0);
      assert.equal(assignment.status, 201);
      const { assignmentId } = assignment.body.assignment;
      const readUse = async (grantId: string) => {
        const { rows: [grant] } = await pool.query<{ used_count: number; consume_attempt_id: string | null }>(
          `select used_count, consume_attempt_id from ${table} where grant_id=$1`, [grantId]);
        return grant;
      };
      for (const outcome of ["committed", "rolled back", "recovery unavailable"] as const) {
        const issued = await entry(target, assignmentId);
        assert.equal(issued.status, 201);
        const { grantId } = issued.body;
        const code = new URL(issued.body.entryUrl).hash.slice("#grant=".length);
        const payload = { roomId, code };
        const retry = () => call("POST", "/api/room-grants/exchange", { body: payload });
        const settledInPostgres = deferred();
        const loseAcknowledgement = deferred();
        const query = Client.prototype.query;
        let allocationClient: Client | undefined;
        const fault = t.mock.method(Client.prototype, "query", function (this: Client, sql: unknown, ...args: unknown[]) {
          if (typeof sql === "string" && sql.startsWith(`update ${table}`)
            && sql.includes("consume_attempt_id") && sql.includes("returning")
            && Array.isArray(args[0]) && args[0][0] === grantId) allocationClient = this;
          if (this === allocationClient && sql === "commit") {
            allocationClient = undefined;
            const command = outcome === "rolled back" ? "rollback" : "commit";
            const { connection } = this;
            const emit = connection.emit;
            // Drop this command's replies before pg can settle the query, then close the real connection.
            connection.emit = function (event, ...messages) {
              if (event === "commandComplete" && messages[0]?.text === command.toUpperCase()) {
                settledInPostgres.resolve();
                return false;
              }
              if (event === "readyForQuery") return false;
              return Reflect.apply(emit, this, [event, ...messages]);
            };
            void loseAcknowledgement.promise.then(() => connection.stream.destroy());
            return Reflect.apply(query, this, [command]);
          }
          if (outcome === "recovery unavailable" && typeof sql === "string" && sql.startsWith(`update ${table}`)
            && sql.includes("consume_attempt_id") && !sql.includes("returning")) {
            return Promise.reject(new Error("test: spend recovery unavailable"));
          }
          return Reflect.apply(query, this, [sql, ...args]);
        } as typeof query);
        const pending = exchangeRoomGrant({ storage, payload, secret: stateSecret, requestId: "entry-commit-fault",
          reserveAdmission: async () => true, release: () => assert.fail("an unacknowledged spend must not release credentials") });
        const failed = assert.rejects(pending, error =>
          error instanceof Error && (error.message === "Connection terminated unexpectedly"
            || error.cause instanceof Error && error.cause.message === "Connection terminated unexpectedly"));
        let concurrentUse: Awaited<ReturnType<typeof readUse>> | undefined;
        let committedUse: Awaited<ReturnType<typeof readUse>> | undefined;
        try {
          await Promise.race([settledInPostgres.promise, pending.then(() => assert.fail("exchange returned before the COMMIT fault"))]);
          const current = await readUse(grantId);
          if (outcome === "rolled back") {
            assert.deepEqual(current, { used_count: 0, consume_attempt_id: null });
            assert.equal((await retry()).status, 200);
            concurrentUse = await readUse(grantId);
            assert.equal(concurrentUse.used_count, 1);
            assert.ok(concurrentUse.consume_attempt_id);
          } else {
            assert.equal(current.used_count, 1, "an independent connection sees the real commit");
            assert.ok(current.consume_attempt_id);
            committedUse = current;
            assertError(await retry(), 409, "grant_invalid");
          }
        } finally {
          loseAcknowledgement.resolve();
          try { await failed; } finally { fault.mock.restore(); }
        }
        if (outcome === "committed") {
          assert.deepEqual(await readUse(grantId), { used_count: 0, consume_attempt_id: null });
          assert.equal((await retry()).status, 200);
          assert.notEqual((await readUse(grantId)).consume_attempt_id, committedUse!.consume_attempt_id);
        } else {
          assert.deepEqual(await readUse(grantId), concurrentUse ?? committedUse);
        }
        assertError(await retry(), 409, "grant_invalid");
        assert.equal((await readUse(grantId)).used_count, 1);
      }
    });
  }
});

test("custom operator entry keeps owner, ordinary and assignment admissions independent", postgres, async t => {
  const { call, pool, storage, targets, assign, entry, revoke, publishCustom } = await fixture(t);
  assert.ok(await publishCustom());
  const target = targets.custom;
  const { roomId } = target;
  const scope = { tenantId, roomId };
  const ownerTarget = { ...target, subject: ownerSubject };
  const baseKey = stateSecret;
  const legacyKey = assignmentOnlyAdministratorKey(stateSecret);
  const operatorKey = operatorCustomAdministratorKey(stateSecret);
  const codeOf = (entryUrl: string) => new URL(entryUrl).hash.slice("#grant=".length);
  const exchange = (code: string) => call("POST", "/api/room-grants/exchange", { body: { roomId, code } });
  const renew = (identityCredential: string) => call("POST", "/api/tokens/state", {
    body: { roomId, identityProtocolVersion: 2, identityCredential }
  });
  const verify = ({ participantId, sessionToken }: { participantId: string; sessionToken: string }) =>
    call("POST", "/api/internal/identity-session/verify", { body: { roomId, participantId, sessionToken } });
  const assertAdmission = async (result: Awaited<ReturnType<typeof exchange>>, key: string, role: string, id?: string) => {
    assert.equal(result.status, 200);
    assert.equal(result.body.role, role);
    const proof = createRoomIdentityCodec(key).verify(result.body.identityCredential, scope);
    assert.ok(proof);
    assert.equal(createRoomSessionV2Codec(key).verify(result.body.sessionToken, scope)?.identityId, proof.identityId);
    const authority = await verify(result.body);
    assert.deepEqual([authority.status, authority.body.roomAdministratorAdmission, authority.body.roomAdministratorAssignmentId],
      [200, key === operatorKey || key === legacyKey ? true : undefined, id]);
    return proof;
  };
  const operatorCode = async (recipient: typeof target, id: string) => {
    const visit = await entry(recipient, id);
    assert.equal(visit.status, 201);
    return { code: codeOf(visit.body.entryUrl), grantId: visit.body.grantId };
  };
  const ownerGrant = await call("POST", `${roomPath(roomId)}/grants`, { token: signIntegrationAssertion(ordinary),
    key: randomUUID(), body: { role: "host", purpose: "visit", subject: ownerSubject } });
  assert.equal(ownerGrant.status, 201);
  const owner = await exchange(codeOf(ownerGrant.body.entryUrl));
  const ownerProof = await assertAdmission(owner, baseKey, "host");
  assert.equal((await renew(owner.body.identityCredential)).body.isOwner, true);

  const ownerAssignment = await assign(ownerTarget, 0);
  assert.equal(ownerAssignment.status, 201);
  const ownerId = ownerAssignment.body.assignment.assignmentId;
  const oldOperatorGrant = await operatorCode(ownerTarget, ownerId);
  // A pre-R1 persisted code uses the old hash and still has its original operator operation.
  await pool.query("update integration_grants set code_hash=$2 where grant_id=$1",
    [oldOperatorGrant.grantId, grantCodeHash(legacyKey, oldOperatorGrant.code)]);
  const ownerAsAdministrator = await exchange(oldOperatorGrant.code);
  const ownerAdministratorProof = await assertAdmission(ownerAsAdministrator, operatorKey, "member", ownerId);
  assert.notEqual(ownerAdministratorProof.identityId, ownerProof.identityId);
  const renewed = await renew(ownerAsAdministrator.body.identityCredential);
  assert.deepEqual([renewed.status, renewed.body.participantId, renewed.body.isOwner, renewed.body.isRoomPageOwner],
    [200, ownerAsAdministrator.body.participantId, false, false]);
  assert.equal(createRoomSessionV2Codec(operatorKey).verify(renewed.body.token, scope)?.identityId, ownerAdministratorProof.identityId);
  assert.equal((await call("POST", `/api/rooms/${roomId}/owner/transfer`, { token: renewed.body.token,
    body: { participantId: ownerAsAdministrator.body.participantId, expectedRevision: renewed.body.authorityRevision } })).status, 403);
  assert.equal((await storage.roomIdentities.authority(scope))?.ownerIdentityId, ownerProof.identityId);

  const assigned = await assign(target, 1);
  assert.equal(assigned.status, 201);
  const assignmentId = assigned.body.assignment.assignmentId;
  const visits = await Promise.all([operatorCode(target, assignmentId), operatorCode(target, assignmentId)]);
  const admissions = await Promise.all(visits.map(visit => exchange(visit.code)));
  const first = await assertAdmission(admissions[0], operatorKey, "member", assignmentId);
  const second = await assertAdmission(admissions[1], operatorKey, "member", assignmentId);
  assert.equal(first.identityId, second.identityId);

  const legacyVisit = async () => {
    const visit = await call("POST", `${roomPath(roomId)}/administration/entry-grants`, {
      token: signIntegrationAssertion(ordinary, { sub: subject }), key: randomUUID(),
      body: { expectedAssignmentId: assignmentId }
    });
    assert.equal(visit.status, 201);
    return exchange(codeOf(visit.body.entryUrl));
  };
  const legacy = await legacyVisit();
  assert.notEqual((await assertAdmission(legacy, legacyKey, "member", assignmentId)).identityId, first.identityId);
  // An existing independently issued account grant is a storage fixture; today's custom HTTP issuer serves only its owner.
  const independentCode = createGrantCode();
  const independentGrantId = randomUUID();
  assert.ok(await storage.issueManagedRoomGrant({ roomId, grantId: independentGrantId, role: "presenter", subject,
    purpose: "visit", maxUses: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    codeHash: grantCodeHash(baseKey, independentCode), operationId: randomUUID() }));
  const independent = await exchange(independentCode);
  const independentProof = createRoomIdentityCodec(baseKey).verify(independent.body.identityCredential, scope);
  assert.deepEqual([independent.status, independent.body.role], [200, "presenter"]);
  assert.ok(independentProof);
  assert.notEqual(independentProof.identityId, first.identityId);
  assert.equal((await legacyVisit()).body.participantId, independent.body.participantId);
  const repeated = await exchange((await operatorCode(target, assignmentId)).code);
  assert.equal((await assertAdmission(repeated, operatorKey, "member", assignmentId)).identityId, first.identityId);

  const pending = await operatorCode(ownerTarget, ownerId);
  assert.equal((await revoke(ownerTarget, ownerId, 2)).status, 200);
  assertError(await exchange(pending.code), 410, "grant_revoked");
  assert.equal((await verify(ownerAsAdministrator.body)).status, 401);
  assert.equal((await renew(ownerAsAdministrator.body.identityCredential)).status, 409);
  assert.equal((await verify(owner.body)).status, 200);
  assert.equal((await renew(owner.body.identityCredential)).body.isOwner, true);
  assert.equal((await verify(repeated.body)).status, 200);

  const independentRevocation = await call("POST", `${roomPath(roomId)}/grants/${independentGrantId}/revoke`,
    { token: signIntegrationAssertion(ordinary), key: randomUUID(), body: {} });
  assert.equal(independentRevocation.status, 200);
  assert.equal((await verify(independent.body)).status, 401);
  assert.equal((await verify(repeated.body)).status, 200);
  assert.equal((await verify(legacy.body)).status, 200);
  assert.equal((await revoke(target, assignmentId, 3)).status, 200);
  assert.equal((await verify(repeated.body)).status, 401);
  assert.equal((await verify(legacy.body)).status, 401);
  const replacement = await assign(target, 4);
  assert.equal(replacement.status, 201);
  const newId = replacement.body.assignment.assignmentId;
  const next = await exchange((await operatorCode(target, newId)).code);
  assert.notEqual((await assertAdmission(next, operatorKey, "member", newId)).identityId, first.identityId);
  assert.equal((await verify(repeated.body)).status, 401);
});

test("operator runtime delegation respects room policy and evicts only the revoked generation", postgres, async t => {
  const media = await mediaFixture(t);
  const uploads = await mkdtemp(join(tmpdir(), "vrata-administrator-documents-"));
  t.after(() => rm(uploads, { recursive: true, force: true }));
  const { api, call, storage, targets, assign, revoke, entry, publishCustom } = await fixture(t, {
    ...media.env, DOCUMENT_LOCAL_UPLOAD_ROOT: uploads
  });
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const pdfBytes = Buffer.from(await pdf.save());
  const local = await storage.createRoom({ tenantId: standalone.tenantId, name: "Standalone runtime", visibility: "public", guestAllowed: true });
  assert.equal(await publishCustom(), true);
  const custom = (await storage.getRoom(targets.custom.roomId))!;
  assert.ok(await storage.updateManagedRoomAccess(custom.roomId, custom.managed!.revision, {
    mediaModes: { ...DEFAULT_PRIVATE_ROOM_MEDIA_MODES, pdf: true }
  }, randomUUID()));
  const state = await startRoomStateProcess({
    API_INTERNAL_URL: "", API_PORT: new URL(api.baseUrl).port, STATE_TOKEN_SECRET: stateSecret,
    VRATA_INTERNAL_SERVICE_TOKEN: internalToken, REMOTE_BROWSER_ENABLED: "true"
  });
  t.after(() => state.stop());

  for (const target of [targets.custom, targets["demo-instance"], { ...standalone, roomId: local.roomId }]) {
    await t.test(target.kind, { timeout: 30_000 }, async sub => {
      const { roomId, kind } = target;
      const path = `/api/rooms/${roomId}`;
      const demo = kind === "demo-instance";
      const exchange = (entryUrl: string) => call("POST", "/api/room-grants/exchange", {
        body: { roomId, code: new URL(entryUrl).hash.slice("#grant=".length) }
      });
      const renew = (identityCredential: string) => call("POST", "/api/tokens/state", { body: { roomId, identityProtocolVersion: 2, identityCredential } });
      let independent: { participantId: string; token: string };
      if (kind === "standalone-standard") {
        const joined = await call("POST", "/api/tokens/state", { body: { roomId, displayName: "Independent guest", identityProtocolVersion: 2 } });
        assert.equal(joined.status, 200);
        independent = joined.body;
      } else {
        const grant = await call("POST", `${roomPath(roomId)}/grants`, { token: signIntegrationAssertion(ordinary),
          key: randomUUID(), body: { role: "host", purpose: "visit", subject: demo ? subject : ownerSubject } });
        assert.equal(grant.status, 201);
        const joined = await exchange(grant.body.entryUrl);
        assert.equal(joined.status, 200);
        independent = { participantId: joined.body.participantId, token: joined.body.sessionToken };
      }

      const recipient = kind === "standalone-standard" ? { ...target, displayName: accountName } : target;
      const assigned = await assign(recipient, 0);
      assert.equal(assigned.status, 201);
      const id = assigned.body.assignment.assignmentId;
      const pending = await entry(target, id);
      assert.equal(pending.status, 201);
      const admission = await entry(target, id);
      assert.equal(admission.status, 201);
      const admitted = await exchange(admission.body.entryUrl);
      assert.equal(admitted.status, 200);
      const renewed = await renew(admitted.body.identityCredential);
      assert.deepEqual([renewed.status, renewed.body.role, renewed.body.isOwner, renewed.body.isRoomAdministrator], [200, "member", false, true]);
      const { participantId, token } = renewed.body;
      const request = (method: string, suffix: string, body?: unknown) => call(method, `${path}/${suffix}`, { token, body });
      const control = await request("GET", "session-control");
      assert.equal(control.body.participant.isRoomAdministrator, true);
      const { authorityRevision: revision } = control.body;
      assert.equal((await request("POST", "session-control/lock", { expectedRevision: revision })).status, 200);
      assert.equal((await request("POST", "session-control/unlock", { expectedRevision: revision + 1 })).status, 200);
      assert.equal((await request("POST", "administrators", { participantId: independent.participantId, expectedRevision: 1 })).status, 403);
      assert.ok([400, 403].includes((await request("POST", "owner/transfer", { participantId: independent.participantId, expectedRevision: revision + 2 })).status));
      assert.equal((await request("POST", "disable")).status, 403);
      assert.equal((await request("POST", "bind-scene-bundle", { bundleId: randomUUID() })).status, 403);
      assert.equal((await call("GET", "/api/audit/control-plane", { token })).status, 403);
      assert.equal((await request("GET", "plugins/packages")).status, demo ? 403 : 200);
      const uploadDocument = () => {
        const form = new FormData();
        form.set("document", new Blob([pdfBytes], { type: "application/pdf" }), "runtime.pdf");
        return fetch(`${api.baseUrl}${path}/documents`, { method: "POST", body: form, headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000) });
      };
      if (demo) {
        assert.equal((await request("POST", "invites", { role: "guest" })).status, 403);
        assert.equal((await request("POST", `invites/${randomUUID()}/revoke`)).status, 403);
        assert.equal((await request("GET", "manifest")).body.features.screenShare, false);
        const upload = await uploadDocument();
        assert.deepEqual([upload.status, (await upload.json()).reason], [403, "permission_denied"]);
        assert.equal((await request("POST", "plugins/packages", {})).status, 403);
      }
      if (kind === "custom") {
        const upload = await uploadDocument();
        const output = await upload.json();
        assert.equal(upload.status, 201, JSON.stringify(output));
        const doc = output.document;
        const library = await request("GET", "documents");
        assert.equal(library.status, 200);
        assert.equal(library.body.items[0].documentId, doc.documentId);
        const unguarded = await request("POST", `documents/${doc.documentId}/surface`, { surfaceId: "debug-main" });
        assert.deepEqual([unguarded.status, unguarded.body.error], [409, "surface_guard_required"]);
      }
      const socketUrl = new URL(state.baseUrl);
      socketUrl.protocol = "ws:";
      socketUrl.search = new URLSearchParams({ roomId, participantId, accessToken: token }).toString();
      const socket = new WebSocket(socketUrl);
      sub.after(() => socket.close());
      const closed = once(socket, "close", { signal: AbortSignal.timeout(15_000) });
      void closed.catch(() => undefined);
      const message = async (type: (message: { type: string }) => boolean) => {
        for await (const [event] of on(socket, "message", { close: ["close"], signal: AbortSignal.timeout(10_000) })) {
          const current = JSON.parse(String(event.data));
          if (type(current)) return current;
        }
        assert.fail(`Socket closed before result:\n${state.logs()}\n${api.logs()}`);
      };
      const snapshot = (await message(value => value.type === "room_state")).room;
      assert.deepEqual([snapshot.participants[0].role, snapshot.participants[0].permissions], ["member", getRoomPermissions("member")]);
      const surface = (Object.values(snapshot.mediaObjects.surfaces) as { surfaceId: string; allowedObjectTypes: string[] }[])
        .find(item => item.allowedObjectTypes.includes("whiteboard"));
      assert.ok(surface);
      const createObject = async (objectType: string) => {
        const result = message(value => value.type === "surface_command_result" || value.type === "access_denied");
        socket.send(JSON.stringify({ type: "surface_create_object", surfaceId: surface.surfaceId, commandId: randomUUID(), objectType, probeOnly: false }));
        return (await result).result;
      };
      if (demo) {
        assert.deepEqual([snapshot.mediaPolicy.modes.remoteBrowser, snapshot.mediaPolicy.screenShare], [false, false]);
        assert.equal((await createObject("remote-browser")).accepted, false);
        assert.equal((await createObject("screen-share")).accepted, false);
      }
      assert.equal((await createObject("whiteboard")).accepted, true);

      const mediaToken = (session: typeof independent, canPublishVideo = false) => call("POST", "/api/tokens/media", {
        token: session.token, body: { roomId, participantId: session.participantId, canPublishAudio: !canPublishVideo, canPublishVideo }
      });
      if (demo) {
        const screen = await mediaToken({ participantId, token }, true);
        assert.deepEqual([screen.status, screen.body.reason], [403, "media_publish_not_allowed"]);
        assert.equal((await mediaToken(independent, true)).status, 403);
      }
      const selfToken = await mediaToken({ participantId, token }, !demo);
      const otherToken = await mediaToken(independent);
      assert.deepEqual([selfToken.status, otherToken.status], [200, 200], api.logs());
      const self = await media.connect(selfToken.body.token);
      const other = await media.connect(otherToken.body.token);
      assert.equal(self.claims.video?.room, other.claims.video?.room);
      assert.equal(self.claims.attributes?.roomAdministratorScreenAssignment, demo ? undefined : id);
      assert.equal((await storage.roomIdentities.screenSourceAuthority(target))?.screenAdministratorAssignments?.[participantId], id);
      assert.equal((await readMediaScreenAuthority(storage, roomId)).authority?.screenAdministratorAssignments?.[participantId], demo ? undefined : id);
      const drain = await readMediaScreenAuthority(storage, roomId, [participantId, independent.participantId], false);
      assert.equal(drain.authority?.participants?.[participantId].active, false);
      assert.equal(drain.authority?.participants?.[independent.participantId].active, true);

      assert.equal((await revoke(target, id, 1)).status, 200);
      assertError(await exchange(pending.body.entryUrl), 410, "grant_revoked");
      assert.equal((await request("GET", "session-control")).status, 409);
      assert.equal((await renew(admitted.body.identityCredential)).status, 409);
      assert.equal((await mediaToken({ participantId, token })).status, 409);
      assert.equal((await call("GET", `${path}/session-control`, { token: admitted.body.sessionToken })).status, 409);
      const [exit] = await closed;
      assert.deepEqual([exit.code, exit.reason], [1008, "invalid_session_token"]);
      await self.evicted;
      assert.equal(self.connected(), false);
      const cached = await media.connect(selfToken.body.token);
      await cached.evicted;
      assert.equal(cached.connected(), false);
      assert.equal(other.connected(), true, "independent media is kept in its original native room");
      assert.equal((await call("GET", `${path}/session-control`, { token: independent.token })).status, 200);
    });
  }
});

test("standalone operator roster: exact target, CAS, receipt rollback and one provisioned identity per generation", postgres, async t => {
  const { call, pool, storage, create, targets, assign, read, revoke, entry } = await fixture(t);
  const recipient = { ...standalone, displayName: accountName };
  const personal = await storage.createPersonalOwnedRoom({ tenantId: standalone.tenantId, templateId: "personal-room-basic", displayName: "Legacy owner" });
  const owner = { actorType: "room-session" as const, proof: personal.identity, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 };
  const guest = await storage.roomIdentities.admit({ tenantId: standalone.tenantId, roomId: standalone.roomId, displayName: accountName });
  const personalGuest = await storage.roomIdentities.create({ tenantId: personal.room.tenantId, roomId: personal.room.roomId,
    displayName: "Legacy guest", baseRole: "guest", provenance: { kind: "guest" } });
  const legacy = await storage.roomAdministrators.execute(owner, { type: "assign", participantId: personalGuest.participantId, expectedRevision: 0 });
  assert.equal(legacy.type, "assign");
  const reference = await create("reference");
  const preview = await create("reference");
  await pool.query("update integration_rooms set kind='preview' where room_id=$1", [preview]);
  // Even a standard room with a managed row never passes the standalone boundary.
  for (const roomId of [targets.custom.roomId, targets["demo-instance"].roomId, reference, preview]) {
    assertError(await assign({ ...recipient, tenantId, roomId }, 0), 404, "room_not_found");
  }
  assertError(await assign({ ...recipient, roomId: personal.room.roomId }, 0), 404, "room_not_found");
  assertError(await assign({ ...recipient, tenantId }, 0), 404, "room_not_found");
  assertError(await assign(standalone, 0), 400, "invalid_request");
  assertError(await assign({ ...recipient, participantId: guest.participantId }, 0), 400, "invalid_request");

  const key = randomUUID();
  const [created, concurrent] = await Promise.all([assign(recipient, 0, key), assign(recipient, 0, key)]);
  assert.deepEqual([created.status, concurrent.status], [201, 201]);
  assert.deepEqual(created.body, concurrent.body);
  assert.equal([created, concurrent].filter(reply => reply.headers.get("idempotency-replayed") === "true").length, 1);
  assertError(await assign({ ...recipient, displayName: "Different account name" }, 0, key), 409, "idempotency_key_reused");
  assertError(await assign(recipient, 0), 409, "revision_mismatch");
  assert.deepEqual((await assign(recipient, 1)).body, created.body);
  const id = created.body.assignment.assignmentId as string;
  const receipt = await read(standalone, id);
  assert.equal(receipt.status, 200);
  const { identityId, participantId } = receipt.body;
  assert.deepEqual(receipt.body, { ...standalone, ...created.body.assignment, externalSlug: standalone.roomId, revision: 1,
    identityId, participantId, state: "active", revokedAt: null });
  assert.notEqual(participantId, subject);
  assert.notEqual(participantId, guest.participantId);
  const identity = await storage.roomIdentities.get(standalone, identityId);
  assert.deepEqual([identity?.provenance, identity?.baseRole, identity?.displayName], [
    { kind: "standalone-room-administrator", subject, assignmentId: id }, "member", accountName
  ]);
  assert.deepEqual((await pool.query("select * from room_page_presence where room_id=$1", [standalone.roomId])).rows, []);
  await assert.rejects(pool.query("update room_identities_v2 set provenance='{}' where identity_id=$1", [identityId]), /immutable_room_identity/);
  for (const [target, attempt] of [[{ ...standalone, subject: otherSubject }, id], [standalone, randomUUID()],
    [{ ...standalone, roomId: "avatar-fitting-room" }, id]] as const) {
    assertError(await read(target, attempt), 404, "room_administrator_assignment_not_found");
    assertError(await entry(target, attempt), 404, "room_administrator_assignment_not_found");
  }
  const snapshot = await call("GET", `${operatorPath}/targets`, { token: signIntegrationAssertion(reader) });
  assert.equal(snapshot.status, 200);
  assert.deepEqual(snapshot.body.targets, [
    { tenantId: standalone.tenantId, roomId: "avatar-fitting-room", externalSlug: "avatar-fitting-room", kind: standalone.kind, revision: 0 },
    { tenantId: standalone.tenantId, roomId: standalone.roomId, externalSlug: standalone.roomId, kind: standalone.kind, revision: 1 },
    ...Object.values(targets).map(({ roomId, kind }) => ({ tenantId, roomId, externalSlug: null, kind, revision: 0 }))
      .sort((a, b) => a.roomId.localeCompare(b.roomId))
  ]);

  await pool.query(`create function skip_standalone_receipt() returns trigger language plpgsql as $$
    begin return null; end $$;
    create trigger skip_standalone_receipt before update on integration_operations
    for each row when (new.principal like 'host-operator:%' and new.state='succeeded') execute function skip_standalone_receipt()`);
  const failedKeys = [randomUUID(), randomUUID(), randomUUID()];
  assertError(await assign({ ...recipient, subject: otherSubject }, 1, failedKeys[0]), 503, "dependency_unavailable");
  assertError(await entry(standalone, id, failedKeys[1]), 503, "dependency_unavailable");
  assertError(await revoke(standalone, id, 1, failedKeys[2]), 503, "dependency_unavailable");
  for (const failedKey of failedKeys) assert.equal(await storage.findIntegrationOperation(`host-operator:${worker.kid}`, failedKey), null);
  assert.equal((await pool.query("select 1 from room_administrator_entry_grants_v2 where room_id=$1", [standalone.roomId])).rowCount, 0);
  assert.equal((await pool.query("select 1 from room_identities_v2 where room_id=$1", [standalone.roomId])).rowCount, 2);
  assert.equal((await read(standalone, id)).body.state, "active");
  assert.deepEqual(await storage.roomIdentities.get(standalone, identityId), identity);
  assert.deepEqual(await storage.roomAdministrators.execute(owner, { type: "list" }), { type: "list", revision: 1, items: [legacy.assignment] });
  assert.equal((await pool.query("select subject from room_administrator_assignments_v2 where room_id=$1", [personal.room.roomId])).rows[0].subject, null);
  await pool.query("drop trigger skip_standalone_receipt on integration_operations");
  const issued = await entry(standalone, id, failedKeys[1]);
  assert.equal(issued.status, 201);
  const url = new URL(issued.body.entryUrl);
  assert.equal(url.pathname, `/rooms/${standalone.roomId}`);
  const entered = await call("POST", "/api/room-grants/exchange", { body: { roomId: standalone.roomId, code: new URLSearchParams(url.hash.slice(1)).get("grant") } });
  assert.deepEqual([entered.status, entered.body.requestedRoomId, entered.body.roomId, entered.body.participantId],
    [200, standalone.roomId, standalone.roomId, participantId]);
});

test("standalone entry: first login, wrong scope, pre-sign rollback, late failures and assignment races", postgres, async t => {
  const { call, pool, storage, assign, read, revoke, entry } = await fixture(t);
  const room = await storage.createRoom({ tenantId: standalone.tenantId, roomId: randomUUID(), name: "Standalone identity room" });
  const target = { ...standalone, roomId: room.roomId };
  const recipient = { ...target, displayName: accountName };
  const created = await assign(recipient, 0);
  assert.equal(created.status, 201);
  const id = created.body.assignment.assignmentId as string;
  const { identityId, participantId } = (await read(target, id)).body;
  const keyContext = assignmentOnlyAdministratorKey(stateSecret);
  const credentials = createRoomIdentityCodec(keyContext);
  const sessions = createRoomSessionV2Codec(keyContext);
  const snapshot = await call("GET", `${operatorPath}/targets`);
  assert.deepEqual(snapshot.body.targets.find((item: { roomId: string }) => item.roomId === room.roomId),
    { tenantId: room.tenantId, roomId: room.roomId, externalSlug: null, kind: target.kind, revision: 1 });
  const issue = async (assignmentId = id) => {
    const key = randomUUID();
    const response = await entry(target, assignmentId, key);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const { entryUrl, ...metadata } = response.body;
    assert.deepEqual([metadata.subject, metadata.role, metadata.purpose, metadata.maxUses, metadata.usedCount], [subject, "member", "visit", 1, 0]);
    assert.ok(Date.parse(metadata.expiresAt) <= Date.now() + 120_000);
    assert.equal((await entry(target, assignmentId, key)).headers.get("idempotency-replayed"), "true");
    assert.deepEqual((await storage.findIntegrationOperation(`host-operator:${worker.kid}`, key))?.responseBody, metadata);
    const url = new URL(entryUrl);
    assert.equal(url.pathname, `/rooms/${room.roomId}`);
    const code = url.hash.slice("#grant=".length);
    const grantId = metadata.grantId as string;
    assert.deepEqual((await pool.query("select code_hash,assignment_id from room_administrator_entry_grants_v2 where grant_id=$1", [grantId])).rows[0],
      { code_hash: grantCodeHash(keyContext, code), assignment_id: assignmentId });
    return { code, grantId };
  };
  const callExchange = (code: string, extra = {}) => call("POST", "/api/room-grants/exchange", { body: { roomId: room.roomId, code, ...extra } });
  const exchange = (code: string, options: Pick<Parameters<typeof exchangeRoomGrant>[0], "now" | "release"> = {}, address = room.roomId) =>
    exchangeRoomGrant({ storage, secret: stateSecret, requestId: "standalone-boundary", payload: { roomId: address, code },
      reserveAdmission: async () => true, ...options });
  const used = async (grantId: string) => (await pool.query<{ used_count: number }>(
    "select used_count from room_administrator_entry_grants_v2 where grant_id=$1", [grantId])).rows[0].used_count;

  const first = await issue();
  assertError(await callExchange(first.code, { roomId: standalone.roomId }), 409, "grant_invalid");
  assertError(await callExchange(first.code, { subject: otherSubject }), 400, "invalid_request");
  assertError(await callExchange(first.code, { role: "guest" }), 400, "invalid_request");
  assert.equal(await used(first.grantId), 0);
  await assert.rejects(exchange(first.code, { now: () => Number.NaN }), /invalid_identity_credential/);
  assert.equal(await used(first.grantId), 0);
  const admitted = await callExchange(first.code, { displayName: "Attempted browser identity" });
  assert.equal(admitted.status, 200);
  assert.deepEqual([admitted.body.roomId, admitted.body.requestedRoomId, admitted.body.participantId, admitted.body.role],
    [room.roomId, room.roomId, participantId, "member"]);
  assert.equal("cutoff" in admitted.body, false);
  assert.equal(credentials.verify(admitted.body.identityCredential, room)?.identityId, identityId);
  assert.equal(createRoomIdentityCodec(stateSecret).verify(admitted.body.identityCredential, room), null);
  assert.equal(credentials.verify(admitted.body.identityCredential, { ...room, roomId: standalone.roomId }), null);
  assert.ok(sessions.verify(admitted.body.sessionToken, room));
  const ttl = Date.parse(admitted.body.sessionExpiresAt) - Date.now();
  assert.ok(ttl > 880_000 && ttl <= 900_000);
  assertError(await callExchange(first.code), 409, "grant_invalid");

  const renew = () => call("POST", "/api/tokens/state", { body: { roomId: room.roomId, identityProtocolVersion: 2,
    identityCredential: admitted.body.identityCredential } });
  const renewed = await renew();
  assert.deepEqual([renewed.status, renewed.body.participantId, renewed.body.isOwner, renewed.body.role], [200, participantId, false, "member"]);
  const verify = () => call("POST", "/api/internal/identity-session/verify", {
    body: { roomId: room.roomId, participantId, sessionToken: renewed.body.token, includeSceneContext: true }
  });
  const verified = await verify();
  assert.deepEqual([verified.status, verified.body.displayName, verified.body.roomAdministratorAssignmentId, verified.body.roomAdministratorRevision],
    [200, accountName, id, 1]);
  const operator = { actorType: "admin-token" as const, actorId: "test", role: "admin" as const };
  for (const type of ["remove", "transfer-host", "grant-presenter"] as const) {
    await assert.rejects(storage.roomIdentities.transition(room, operator, verified.body.authorityRevision, { type, targetParticipantId: participantId }),
      { code: "identity_forbidden" });
  }
  await assert.rejects(storage.roomIdentities.revoke(room, identityId, verified.body.authEpoch), { code: "identity_forbidden" });
  const surfaceEffect = (authority = verified.body) => call("POST", "/api/internal/document-surface-guard", {
    body: { action: "authorize-administrator", roomId: room.roomId, delegatedEffect: {
      actorId: authority.participantId, permission: "whiteboard.clear", authority
    } }
  });
  assert.equal((await surfaceEffect()).status, 200);

  const expired = await issue();
  await pool.query(`update room_administrator_entry_grants_v2
    set created_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' where grant_id=$1`, [expired.grantId]);
  assertError(await callExchange(expired.code), 409, "grant_invalid");
  assert.equal(await used(expired.grantId), 0);
  const after = await issue();
  const resolve = storage.roomIdentities.resolve.bind(storage.roomIdentities);
  let resolutions = 0;
  const sessionFailure = t.mock.method(storage.roomIdentities, "resolve", async (proof: Parameters<typeof resolve>[0]) => {
    if (++resolutions === 2) throw new Error("test: session issuance failed");
    return resolve(proof);
  });
  try { await assert.rejects(exchange(after.code), /session issuance failed/); }
  finally { sessionFailure.mock.restore(); }
  assert.equal(await used(after.grantId), 1);
  assertError(await callExchange(after.code), 409, "grant_invalid");

  const lost = await issue();
  const alias = "standalone-alias-test";
  const getRoom = storage.getRoom.bind(storage);
  const aliasLookup = t.mock.method(storage, "getRoom", (address: string) => getRoom(address === alias ? room.roomId : address));
  try {
    await assert.rejects(exchange(lost.code, { release: result => {
      assert.equal(result.body.requestedRoomId, alias);
      assert.equal(result.body.roomId, room.roomId);
      assert.ok(credentials.verify(result.body.identityCredential, room));
      assert.equal(credentials.verify(result.body.identityCredential, { ...room, roomId: alias }), null);
      throw new Error("test: response lost");
    } }, alias), /response lost/);
  } finally { aliasLookup.mock.restore(); }
  assert.equal(await used(lost.grantId), 1);
  assertError(await callExchange(lost.code), 409, "grant_invalid");

  const pending = await issue();
  const atFence = deferred();
  const allowFence = deferred();
  const effect = storage.withRoomIdentityEffect.bind(storage);
  const delayed = t.mock.method(storage, "withRoomIdentityEffect", async (...args: Parameters<typeof effect>) => {
    atFence.resolve();
    await allowFence.promise;
    return effect(...args);
  });
  const raced = exchange(pending.code, { release: () => assert.fail("a revoked assignment must not respond") });
  try {
    await Promise.race([atFence.promise, raced.then(() => assert.fail("exchange returned before the fence"))]);
    assert.equal((await revoke(target, id, 1)).status, 200);
  } finally {
    allowFence.resolve();
    delayed.mock.restore();
  }
  assert.deepEqual([(await raced).status, await used(pending.grantId)], [410, 1]);
  assert.equal((await verify()).status, 401);
  assert.notEqual((await renew()).status, 200);
  assertError(await callExchange(pending.code), 410, "grant_revoked");
  const replacement = await assign(recipient, 2);
  assert.equal(replacement.status, 201);
  const newId = replacement.body.assignment.assignmentId as string;
  assert.notEqual(newId, id);
  const newReceipt = await read(target, newId);
  assert.notEqual(newReceipt.body.identityId, identityId);
  assert.notEqual(newReceipt.body.participantId, participantId);
  assertError(await entry(target, id), 404, "room_administrator_assignment_not_found");
  const [left, right] = await Promise.all([issue(newId), issue(newId)]);
  const wins = await Promise.all([callExchange(left.code), callExchange(right.code), callExchange(right.code)]);
  assert.deepEqual(wins.map(winner => winner.status).sort(), [200, 200, 409]);
  assert.deepEqual(wins.filter(winner => winner.status === 200).map(winner => winner.body.participantId),
    [newReceipt.body.participantId, newReceipt.body.participantId]);
  const current = await call("POST", "/api/internal/identity-session/verify", {
    body: { roomId: room.roomId, participantId: newReceipt.body.participantId, sessionToken: wins.find(win => win.status === 200)!.body.sessionToken }
  });
  assert.equal((await surfaceEffect(current.body)).status, 200);
  assert.equal((await surfaceEffect()).status, 409);
  assert.equal((await verify()).status, 401);
  assertError(await callExchange(pending.code), 410, "grant_revoked");
});

test("standalone operator and legacy owner share a revision without owning each other's assignments", postgres, async t => {
  const { storage, assign, revoke, read } = await fixture(t);
  const room = await storage.createRoom({ tenantId: standalone.tenantId, name: "Standard room with a page owner" });
  const proof = await storage.roomIdentities.create({ ...room, displayName: "Legacy owner",
    baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" } });
  await storage.roomIdentities.assignFirstOwner(room, { actorType: "admin-token", actorId: "fixture", role: "admin" }, proof.participantId, 0);
  const guest = await storage.roomIdentities.admit({ ...room, displayName: "Legacy guest" });
  const owner = { actorType: "room-session" as const, proof, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 };
  const ownerRoster = storage.roomAdministrators;
  const legacy = await ownerRoster.execute(owner, { type: "assign", participantId: guest.participantId, expectedRevision: 0 });
  assert.equal(legacy.type, "assign");
  const target = { ...standalone, roomId: room.roomId };
  assertError(await assign({ ...target, displayName: accountName }, 0), 409, "revision_mismatch");
  const created = await assign({ ...target, displayName: accountName }, 1);
  assert.equal(created.status, 201);
  const id = created.body.assignment.assignmentId as string;
  assert.equal(created.body.revision, 2);
  assert.deepEqual(await ownerRoster.execute(owner, { type: "list" }), { type: "list", revision: 2, items: [legacy.assignment] });
  await assert.rejects(ownerRoster.execute(owner, { type: "revoke", assignmentId: id, expectedRevision: 2 }), /assignment_not_found/);
  assertError(await revoke(target, legacy.assignment.assignmentId, 2), 404, "room_administrator_assignment_not_found");
  assert.equal((await read(target, id)).body.state, "active");
  assert.equal((await storage.roomIdentities.authority(room))?.ownerIdentityId, proof.identityId);
});

test("previous production API and candidate share the migrated roster without reviving or consuming the wrong generation", postgres, async t => {
  assert.ok(rollbackApi, "Set VRATA_ROOM_ADMIN_ROLLBACK_API_ENTRY to the exact previous production API build");
  const previousStorageUrl = pathToFileURL(resolve(dirname(rollbackApi), "storage.js")).href;
  const { PostgresStorage: PreviousStorage } = await import(previousStorageUrl) as typeof import("./storage.js");
  const target = { ...standalone, roomId: randomUUID() };
  const legacyRows = async (pool: Pool) => (await pool.query(
    "select to_jsonb(a) as assignment from room_administrator_assignments_v2 a where room_id=$1 and revision=1",
    [target.roomId])).rows.map(row => row.assignment);
  const legacy = { rows: [] as Record<string, unknown>[], ownerCredential: "", guestCredential: "", assignmentId: "" };
  const beforeMigration = async (pool: Pool) => {
    // Use the previous release to write the old data, without synthesizing its schema with down migrations.
    const previous = new PreviousStorage(pool);
    await previous.init();
    await previous.identityProtocol.raise(2);
    assert.equal((await pool.query("select to_regclass('room_administrator_entry_grants_v2') as grants")).rows[0].grants, null);
    const room = await previous.createRoom({ roomId: target.roomId, tenantId: target.tenantId, name: "Existing standard room" });
    const owner = await previous.roomIdentities.create({ ...room, displayName: "Existing page owner",
      baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" } });
    await previous.roomIdentities.assignFirstOwner(room, { actorType: "admin-token", actorId: "fixture", role: "admin" }, owner.participantId, 0);
    const guest = await previous.roomIdentities.admit({ ...room, displayName: "Existing page administrator" });
    const assigned = await previous.roomAdministrators.execute({
      actorType: "room-session", proof: owner, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60
    }, { type: "assign", participantId: guest.participantId, expectedRevision: 0 });
    assert.equal(assigned.type, "assign");
    const codec = createRoomIdentityCodec(stateSecret);
    legacy.ownerCredential = codec.sign(owner);
    legacy.guestCredential = codec.sign(guest);
    legacy.assignmentId = assigned.assignment.assignmentId;
    legacy.rows = await legacyRows(pool);
    assert.equal(legacy.rows.length, 1);
    assert.equal("subject" in legacy.rows[0], false);
  };
  // Demo capacity counts prior entries too: two assignment generations and one ordinary visit.
  const { call, pool, storage, targets, assign, revoke, entry, read, publishCustom, restartApi } =
    await fixture(t, {}, { beforeMigration, demoMaxParticipants: 3 });
  const assertLegacyRow = async () => assert.deepEqual(await legacyRows(pool),
    legacy.rows.map(row => ({ ...row, subject: null })));
  await assertLegacyRow();
  assert.ok(await publishCustom());

  type Admission = { identityCredential: string; participantId: string; sessionToken: string };
  const exchange = (roomId: string, code: string) => call("POST", "/api/room-grants/exchange", { body: { roomId, code } });
  const renew = (roomId: string, identityCredential: string) =>
    call("POST", "/api/tokens/state", { body: { roomId, identityProtocolVersion: 2, identityCredential } });
  const verify = (roomId: string, { participantId, sessionToken }: Admission) =>
    call("POST", "/api/internal/identity-session/verify", { body: { roomId, participantId, sessionToken } });
  const codeOf = (entryUrl: string) => new URL(entryUrl).hash.slice("#grant=".length);
  const accept = async (roomId: string, code: string): Promise<Admission> => {
    const reply = await exchange(roomId, code);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body;
  };
  const assertAssignment = async (roomId: string, admission: Admission, id: string) => {
    const session = await verify(roomId, admission);
    assert.deepEqual([session.status, session.body.role, session.body.roomAdministratorAssignmentId], [200, "member", id]);
    const credential = await renew(roomId, admission.identityCredential);
    assert.deepEqual([credential.status, credential.body.participantId, credential.body.isRoomAdministrator],
      [200, admission.participantId, true]);
  };
  const assertLegacyLogin = async () => {
    const owner = await renew(target.roomId, legacy.ownerCredential);
    assert.deepEqual([owner.status, owner.body.isRoomPageOwner, owner.body.isOwner], [200, true, false]);
    const roster = await call("GET", `/api/rooms/${target.roomId}/administrators`, { token: owner.body.token });
    assert.equal(roster.status, 200);
    assert.ok(roster.body.items.some((item: { assignmentId: string }) => item.assignmentId === legacy.assignmentId));
    const guest = await renew(target.roomId, legacy.guestCredential);
    assert.deepEqual([guest.status, guest.body.role, guest.body.isRoomPageAdministrator, guest.body.isRoomAdministrator],
      [200, "guest", true, undefined]);
  };
  await assertLegacyLogin();

  const customRoomId = targets.custom.roomId;
  const customPath = roomPath(customRoomId);
  const ownerRoster = () => call("GET", `${customPath}/administrators`, { token: signIntegrationAssertion(ordinary, { sub: ownerSubject }) });
  const customAssignment = await call("POST", `${customPath}/administrators`, {
    token: signIntegrationAssertion(ordinary, { sub: ownerSubject }), key: randomUUID(), body: { subject, expectedRevision: 0 }
  });
  assert.equal(customAssignment.status, 201);
  const customId = customAssignment.body.assignment.assignmentId;
  const customEntry = async () => {
    const reply = await call("POST", `${customPath}/administration/entry-grants`, {
      token: signIntegrationAssertion(ordinary, { sub: subject }), key: randomUUID(), body: { expectedAssignmentId: customId }
    });
    assert.equal(reply.status, 201);
    return codeOf(reply.body.entryUrl);
  };
  const issueOrdinaryGrant = async (roomId: string, account: string, role: "member" | "host") => {
    const reply = await call("POST", `${roomPath(roomId)}/grants`, {
      token: signIntegrationAssertion(ordinary), key: randomUUID(), body: { role, purpose: "visit", subject: account }
    });
    assert.equal(reply.status, 201);
    return codeOf(reply.body.entryUrl);
  };
  const assertOwner = async (admission: Admission) => {
    assert.equal((await verify(customRoomId, admission)).status, 200);
    const credential = await renew(customRoomId, admission.identityCredential);
    assert.deepEqual([credential.status, credential.body.participantId, credential.body.isOwner], [200, admission.participantId, true]);
    const roster = await ownerRoster();
    assert.deepEqual([roster.status, roster.body], [200, { revision: 1, items: [customAssignment.body.assignment] }]);
  };
  const owner = await accept(customRoomId, await issueOrdinaryGrant(customRoomId, ownerSubject, "host"));
  const spentCustomCode = await customEntry();
  const custom = await accept(customRoomId, spentCustomCode);
  await assertAssignment(customRoomId, custom, customId);
  await assertOwner(owner);

  const issue = async (room: typeof target | typeof targets[keyof typeof targets], id: string) => {
    const reply = await entry(room, id);
    assert.equal(reply.status, 201);
    return codeOf(reply.body.entryUrl);
  };
  const prepareGenerations = async (room: typeof target | typeof targets["demo-instance"], initialRevision: number,
    refusal: readonly [status: number, code: string]) => {
    const recipient = room.kind === "standalone-standard" ? { ...room, displayName: accountName } : room;
    const first = await assign(recipient, initialRevision);
    assert.equal(first.status, 201);
    const oldId = first.body.assignment.assignmentId as string;
    const old = await accept(room.roomId, await issue(room, oldId));
    const revokedCode = await issue(room, oldId);
    const revoked = await revoke(room, oldId, initialRevision + 1);
    assert.equal(revoked.status, 200);
    const assignKey = randomUUID();
    const replacement = await assign(recipient, initialRevision + 2, assignKey);
    assert.equal(replacement.status, 201);
    const id = replacement.body.assignment.assignmentId as string;
    assert.notEqual(id, oldId);
    const admission = await accept(room.roomId, await issue(room, id));
    assert.notEqual(admission.participantId, old.participantId);
    await assertAssignment(room.roomId, admission, id);
    const code = await issue(room, id);
    return { room, refusal, old, oldId, revokedCode, revokedAt: revoked.body.revokedAt, id, admission, code,
      recipient, revision: initialRevision + 2, assignKey, receipt: replacement.body };
  };
  const generations = [
    await prepareGenerations(targets["demo-instance"], 0, [409, "grant_invalid"]),
    await prepareGenerations(target, 1, [404, "room_not_found"])
  ];
  const demoRoomId = targets["demo-instance"].roomId;
  const demoGuest = await accept(demoRoomId, await issueOrdinaryGrant(demoRoomId, otherSubject, "member"));
  const assertOrdinaryDemoLogin = async () => {
    const session = await verify(demoRoomId, demoGuest);
    assert.deepEqual([session.status, session.body.role, session.body.roomAdministratorAssignmentId], [200, "member", undefined]);
    const credential = await renew(demoRoomId, demoGuest.identityCredential);
    assert.deepEqual([credential.status, credential.body.participantId, credential.body.isRoomAdministrator],
      [200, demoGuest.participantId, undefined]);
  };
  await assertOrdinaryDemoLogin();
  const ordinaryCode = await issueOrdinaryGrant(customRoomId, ownerSubject, "host");
  const customCode = await customEntry();
  const operatorCustom = await accept(customRoomId, await issue(targets.custom, customId));
  const operatorCustomCode = await issue(targets.custom, customId);
  await assertAssignment(customRoomId, operatorCustom, customId);
  assert.notEqual(operatorCustom.participantId, custom.participantId);
  const snapshot = async () => {
    const rooms = generations.map(({ room }) => room.roomId);
    return {
      demoRoster: (await pool.query("select * from integration_room_administrators where room_id=any($1) order by assignment_id", [rooms])).rows,
      standaloneRoster: (await pool.query("select * from room_administrator_assignments_v2 where room_id=any($1) order by assignment_id", [rooms])).rows,
      identities: (await pool.query("select * from room_identities_v2 where room_id=any($1) order by identity_id", [rooms])).rows,
      demoGrants: (await pool.query("select * from integration_grants where room_id=any($1) order by grant_id", [rooms])).rows,
      demoLinks: (await pool.query(`select l.* from integration_grant_identities l join integration_grants g using (grant_id)
        where g.room_id=any($1) order by l.grant_id,l.identity_id`, [rooms])).rows,
      standaloneGrants: (await pool.query("select * from room_administrator_entry_grants_v2 where room_id=any($1) order by grant_id", [rooms])).rows,
      operations: (await pool.query("select * from integration_operations where principal=$1 order by operation_id", [`host-operator:${worker.kid}`])).rows
    };
  };
  const before = await snapshot();
  await restartApi(rollbackApi);
  assert.equal((await verify(customRoomId, operatorCustom)).status, 401);
  assert.equal((await renew(customRoomId, operatorCustom.identityCredential)).status, 409);
  assertError(await exchange(customRoomId, operatorCustomCode), 409, "grant_invalid");
  for (const { room: { roomId }, admission, code, refusal } of generations) {
    const identity = await renew(roomId, admission.identityCredential);
    assert.deepEqual([identity.status, identity.body.reason], [409, "identity_recovery_required"]);
    const session = await verify(roomId, admission);
    assert.deepEqual([session.status, session.body.reason], [401, "identity_recovery_required"]);
    assertError(await exchange(roomId, code), ...refusal);
  }
  await assertLegacyLogin();
  await assertOrdinaryDemoLogin();
  await assertOwner(owner);
  assertError(await exchange(customRoomId, spentCustomCode), 409, "grant_invalid");
  const previousOwner = await accept(customRoomId, ordinaryCode);
  assert.equal(previousOwner.participantId, owner.participantId);
  await assertOwner(previousOwner);
  await assertAssignment(customRoomId, custom, customId);
  const previousCustom = await accept(customRoomId, customCode);
  assert.equal(previousCustom.participantId, custom.participantId);
  await assertAssignment(customRoomId, previousCustom, customId);
  const previousUnusedCustomCode = await customEntry();
  assert.deepEqual(await snapshot(), before);

  await restartApi();
  // API startup reapplies the schema; explicitly repeat initialization on the same data.
  await storage.init();
  assert.deepEqual(await snapshot(), before);
  await assertLegacyRow();
  await assertLegacyLogin();
  await assertOrdinaryDemoLogin();
  await assertOwner(previousOwner);
  await assertAssignment(customRoomId, previousCustom, customId);
  assertError(await exchange(customRoomId, customCode), 409, "grant_invalid");
  const previousUnusedCustom = await accept(customRoomId, previousUnusedCustomCode);
  assert.equal(previousUnusedCustom.participantId, custom.participantId);
  await assertAssignment(customRoomId, previousUnusedCustom, customId);
  await assertAssignment(customRoomId, operatorCustom, customId);
  const restoredCustom = await accept(customRoomId, operatorCustomCode);
  assert.equal(restoredCustom.participantId, operatorCustom.participantId);
  await assertAssignment(customRoomId, restoredCustom, customId);
  for (const { room, admission, id, code, old, oldId, revokedCode, revokedAt, recipient, revision, assignKey, receipt } of generations) {
    const { roomId } = room;
    const active = await read(room, id);
    assert.deepEqual([active.status, active.body.state, active.body.revision], [200, "active", revision + 1]);
    const retired = await read(room, oldId);
    assert.deepEqual([retired.status, retired.body.state, retired.body.revokedAt], [200, "revoked", revokedAt]);
    assert.equal((await renew(roomId, old.identityCredential)).status, 409);
    assert.equal((await verify(roomId, old)).status, 401);
    assertError(await exchange(roomId, revokedCode), 410, "grant_revoked");
    const replay = await assign(recipient, revision, assignKey);
    assert.deepEqual([replay.status, replay.headers.get("idempotency-replayed"), replay.body], [201, "true", receipt]);
    await assertAssignment(roomId, admission, id);
    const restored = await accept(roomId, code);
    assert.equal(restored.participantId, admission.participantId);
    await assertAssignment(roomId, restored, id);
    assertError(await exchange(roomId, code), 409, "grant_invalid");
  }
});

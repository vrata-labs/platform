import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";

import { assignmentOnlyAdministratorKey } from "./assignment-only-administrator-key.js";
import { ACCOUNT_ROOM_ADMINISTRATOR_SCOPES, ROOM_ADMINISTRATOR_SCOPES } from "./integration-auth.js";
import { exchangeRoomGrant } from "./room-grant-exchange.js";
import { grantCodeHash } from "./room-grants.js";
import { PostgresStorage } from "./storage.js";
import { startApiProcess, type ApiProcess } from "./testing/api-process.js";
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

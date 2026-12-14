import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { request } from "node:http";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";
import { ROOM_ADMINISTRATOR_SCOPES } from "./integration-auth.js";
import { IdentityStorageError } from "./identity/contracts.js";
import { admitV2RoomSession } from "./identity/http-admission.js";
import { readMediaScreenAuthority } from "./media-screen-service.js";
import { mustEvictUserMedia } from "./media-source-permissions.js";
import { exchangeRoomGrant } from "./room-grant-exchange.js";
import { createGrantCode, grantCodeHash } from "./room-grants.js";
import { PostgresStorage } from "./storage.js";
import { startApiProcess, startRoomStateProcess, type ApiProcess } from "./testing/api-process.js";
import { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion } from "./testing/integration-assertions.js";

const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
const postgres = { skip: !postgresUrl && !process.env.CI, timeout: 120_000 };
const tenantId = `pt_${"A".repeat(26)}`;
const otherTenantId = `pt_${"B".repeat(26)}`;
const ownerSubject = `acct_${"A".repeat(26)}`;
const firstSubject = `acct_${"B".repeat(26)}`;
const secondSubject = `acct_${"C".repeat(26)}`;
const otherSubject = `acct_${"D".repeat(26)}`;
const portal = createIntegrationTestKey();
const otherPortal = createIntegrationTestKey("other-portal", "portal:prod");
const newKey = () => randomUUID().replaceAll("-", "");
const stateSecret = "managed-room-administrator-postgres-secret";
const internalToken = "managed-room-administrator-internal";
const operatorToken = "managed-room-administrator-operator";
const assetOrigin = "https://assets.example.test";
// The custom key derivation used before the common boundary.
const legacyAdministratorKey = createHmac("sha256", stateSecret).update("vrata/managed-room-administrator/v1").digest("base64url");

async function fixture(t: TestContext, migrate = false) {
  assert.ok(postgresUrl, "VRATA_TEST_POSTGRES_URL is required in CI");
  const schema = `managed_room_admin_${newKey()}`;
  const admin = new Pool({ connectionString: postgresUrl });
  const connection = new URL(postgresUrl);
  connection.searchParams.set("options", `-c search_path=${schema},public`);
  const pool = new Pool({ connectionString: connection.href });
  let api: ApiProcess | undefined;
  const stopApi = async () => {
    await api?.stop();
    api = undefined;
  };
  t.after(async () => {
    try {
      await stopApi();
      await pool.end();
      await admin.query(`drop schema if exists "${schema}" cascade`);
    } finally { await admin.end(); }
  });
  await admin.query(`create schema "${schema}"`);
  const storage = new PostgresStorage(pool);
  await storage.init();
  await storage.identityProtocol.raise(2);
  if (migrate) await pool.query("drop table integration_room_administrators");
  await storage.upsertIntegrationTenant({ tenantId, managedBy: portal.issuer, displayName: "Room tenant" });
  await storage.upsertIntegrationTenant({ tenantId: otherTenantId, managedBy: portal.issuer, displayName: "Other tenant" });

  const roomId = randomUUID();
  const otherRoomId = randomUUID();
  const accessUntil = new Date(Date.now() + 3_600_000).toISOString();
  const bundle = {
    tenantId, bundleId: "office", archiveSha256: "a".repeat(64), contentHash: `sha256:${"b".repeat(64)}`,
    sizeBytes: 2, files: [{ path: "scene.json" as const, contentType: "application/json" as const, sha256: "c".repeat(64), sizeBytes: 2 }],
    effectSwitches: [{ id: "hearth", enabled: false }],
    state: "candidate" as const, createdAt: new Date().toISOString(), validation: { issues: [] }
  };
  for (const [id, version, owner] of [[roomId, "v1", ownerSubject], [otherRoomId, "v2", otherSubject]] as const) {
    const scene = await storage.registerPrivateSceneVersion({ ...bundle, version, bundleVersionId: randomUUID() });
    assert.ok(scene);
    await storage.createManagedRoom({ roomId: id, tenantId, name: "Custom room" }, {
      managedBy: portal.issuer, kind: "custom", customVersion: scene, ownerSubject: owner,
      accessUntil, graceSeconds: 0, operationId: randomUUID()
    });
    assert.equal(await storage.publishPrivateScene(id, scene.bundleVersionId, null, randomUUID()), true);
  }
  // API startup applies the additive schema even to rooms created before the table existed.
  const apiEnv = {
    POSTGRES_URL: connection.href, STATE_TOKEN_SECRET: stateSecret, VRATA_INTERNAL_SERVICE_TOKEN: internalToken, CONTROL_PLANE_ADMIN_TOKEN: operatorToken,
    VRATA_PRIVATE_ASSET_ORIGIN: assetOrigin,
    VRATA_PORTAL_MANAGED: "true", VRATA_INTEGRATION_KEYS: integrationKeysEnv([portal, otherPortal]),
    VRATA_ROOM_ADMINISTRATOR_SCOPES: JSON.stringify({ [portal.kid]: ROOM_ADMINISTRATOR_SCOPES, [otherPortal.kid]: ROOM_ADMINISTRATOR_SCOPES }),
    VRATA_PRIVATE_SCENE_APPROVAL: JSON.stringify({
      tenantId, ownerSubject, bundleId: bundle.bundleId, version: "v1", archiveSha256: bundle.archiveSha256, guestAccessRoomId: roomId
    }),
    RUNTIME_BASE_URL: "https://app.example.test", LIVEKIT_URL: ""
  };
  const restartApi = async (entry?: string, env: Record<string, string> = {}) => {
    await stopApi();
    api = await startApiProcess({ ...apiEnv, ...env }, entry);
  };
  await restartApi();
  const logs = () => api!.logs();
  const roomPath = `/integration/v1/tenants/${tenantId}/rooms/${roomId}`;
  const otherRoomPath = `/integration/v1/tenants/${tenantId}/rooms/${otherRoomId}`;
  const rosterPath = `${roomPath}/administrators`;
  const call = async (method: string, path: string, input: { token?: string; key?: string; body?: unknown; operator?: boolean; signal?: AbortSignal } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (path.startsWith("/integration/")) headers.authorization = `Bearer ${input.token ?? signIntegrationAssertion(portal)}`;
    else if (input.token) headers.authorization = `Bearer ${input.token}`;
    if (path.startsWith("/api/internal/")) headers["x-vrata-internal-token"] = internalToken;
    if (input.operator) headers["x-vrata-admin-token"] = operatorToken;
    if (input.key !== undefined) headers["idempotency-key"] = input.key;
    const response = await fetch(`${api!.baseUrl}${path}`, {
      method, headers, body: JSON.stringify(input.body), signal: input.signal ?? AbortSignal.timeout(10_000)
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const asOwner = () => signIntegrationAssertion(portal, { sub: ownerSubject });
  const list = () => call("GET", rosterPath, { token: asOwner() });
  const assign = (subject: string, expectedRevision: number, key = newKey()) =>
    call("POST", rosterPath, { token: asOwner(), key, body: { subject, expectedRevision } });
  const revoke = (assignmentId: string, expectedRevision: number) =>
    call("POST", `${rosterPath}/${assignmentId}/revoke`, { token: asOwner(), key: newKey(), body: { expectedRevision } });
  const headAsset = (manifestUrl: string): Promise<number | undefined> => {
    const url = new URL(manifestUrl);
    assert.equal(url.origin, assetOrigin);
    return new Promise((resolve, reject) => {
      const req = request(new URL(url.pathname, api!.baseUrl), {
        method: "HEAD", headers: { host: url.host }, signal: AbortSignal.timeout(10_000)
      }, response => { response.resume(); resolve(response.statusCode); });
      req.once("error", reject);
      req.end();
    });
  };
  return { pool, storage, roomId, roomPath, otherRoomPath, rosterPath, call, asOwner, list, assign, revoke, headAsset, accessUntil, logs, restartApi, stopApi,
    get baseUrl() { return api!.baseUrl; } };
}

test("room admin revocation: assignment-only WebSocket with the local API default initializes surfaces and refuses reentry after revocation", postgres, async t => {
  const { pool, storage, roomId, roomPath, call, assign, revoke, baseUrl } = await fixture(t);
  const surface = { surfaceId: "custom-board", label: "Custom board", allowedObjectTypes: ["whiteboard"] };
  const manifest = JSON.stringify({ schemaVersion: 1, mediaSurfaces: [surface] });
  assert.ok(await storage.updateRoom(roomId, { sceneBundleUrl: `data:application/json,${encodeURIComponent(manifest)}` }));
  const assigned = await assign(firstSubject, 0);
  assert.equal(assigned.status, 201);
  const { assignmentId } = assigned.body.assignment;
  const visit = await call("POST", `${roomPath}/administration/entry-grants`, {
    token: signIntegrationAssertion(portal, { sub: firstSubject }), key: newKey(), body: { expectedAssignmentId: assignmentId }
  });
  assert.equal(visit.status, 201);
  const code = new URL(visit.body.entryUrl).hash.slice("#grant=".length);
  const admitted = await call("POST", "/api/room-grants/exchange", { body: { roomId, code } });
  assert.equal(admitted.status, 200);
  const { participantId, sessionToken } = admitted.body;

  const state = await startRoomStateProcess({
    API_INTERNAL_URL: "", API_PORT: new URL(baseUrl).port, STATE_TOKEN_SECRET: stateSecret, VRATA_INTERNAL_SERVICE_TOKEN: internalToken
  });
  t.after(() => state.stop());
  const socketUrl = new URL(state.baseUrl);
  socketUrl.protocol = "ws:";
  socketUrl.search = new URLSearchParams({ roomId, participantId, accessToken: sessionToken }).toString();
  const live = new WebSocket(socketUrl);
  t.after(() => live.close());
  const liveClosed = once(live, "close", { signal: t.signal });
  const readMessage = async (...types: string[]) => {
    for await (const [event] of on(live, "message", { close: ["close"], signal: t.signal })) {
      const message = JSON.parse(String(event.data));
      if (types.includes(message.type)) return message;
    }
    const [closed] = await liveClosed;
    assert.fail(`WebSocket closed before ${types.join("/")}: ${closed.code} ${closed.reason}`);
  };
  const { room } = await readMessage("room_state");
  assert.deepEqual(room.participants.map((participant: { participantId: string }) => participant.participantId), [participantId]);
  const initialized = room.mediaObjects.surfaces[surface.surfaceId];
  assert.deepEqual([initialized.label, initialized.activeObjectId], [surface.label, null]);
  const marks = () => pool.query("select surface_id, ordinal, transition from room_surface_guards where room_id=$1 order by surface_id", [roomId]);
  assert.deepEqual((await marks()).rows, [{ surface_id: "", ordinal: "1", transition: null }]);

  const commandId = "create-on-initialized-surface";
  live.send(JSON.stringify({ type: "surface_create_object", surfaceId: surface.surfaceId, commandId, objectType: "whiteboard", probeOnly: false }));
  const { type, result } = await readMessage("surface_command_result", "access_denied");
  assert.deepEqual([type, result.commandId, result.accepted], ["surface_command_result", commandId, true]);
  const beforeRevoke = (await marks()).rows;
  assert.equal(beforeRevoke.find(row => row.surface_id === surface.surfaceId)?.transition?.commandId, commandId);

  assert.equal((await revoke(assignmentId, 1)).status, 200);
  const retry = new WebSocket(socketUrl);
  t.after(() => retry.close());
  const retryMessages: string[] = [];
  retry.addEventListener("message", event => retryMessages.push(JSON.parse(String(event.data)).type));
  const [[existing], [reentry]] = await Promise.all([liveClosed, once(retry, "close", { signal: t.signal })]);
  assert.deepEqual([existing.code, existing.reason], [1008, "invalid_session_token"]);
  assert.deepEqual([reentry.code, reentry.reason], [1008, "invalid_session_token"]);
  assert.ok(!retryMessages.includes("room_state"));
  assert.deepEqual((await marks()).rows, beforeRevoke);
});

test("room admin revocation: assignment-only visits, sessions and private delivery are tied to the issuing generation", postgres, async t => {
  const { pool, storage, roomId, roomPath, otherRoomPath, call, assign, revoke, headAsset, accessUntil, logs, restartApi } = await fixture(t);
  const apiRoom = `/api/rooms/${roomId}`;
  const scope = { tenantId, roomId };
  const codeOf = (entryUrl: string) => new URL(entryUrl).hash.slice("#grant=".length);
  const exchange = (code: string) => call("POST", "/api/room-grants/exchange", { body: { roomId, code } });
  const entry = (subject: string, expectedAssignmentId: string, key = newKey(), path = roomPath) =>
    call("POST", `${path}/administration/entry-grants`, {
      token: signIntegrationAssertion(portal, { sub: subject }), key, body: { expectedAssignmentId }
    });
  const verify = (session: { participantId: string; sessionToken: string }) =>
    call("POST", "/api/internal/identity-session/verify", {
      body: { roomId, participantId: session.participantId, sessionToken: session.sessionToken, includeSceneContext: true }
    });
  const renew = (identityCredential: string) =>
    call("POST", "/api/tokens/state", { body: { roomId, identityProtocolVersion: 2, identityCredential } });
  const sessionControl = (token: string, signal?: AbortSignal) => call("GET", `${apiRoom}/session-control`, { token, signal });
  const descriptor = (token: string) => call("POST", `${apiRoom}/delivery-descriptor`, { token });
  const assertError = (result: { status: number; body: { error: { code: string } } }, status: number, code: string) =>
    assert.deepEqual([result.status, result.body.error.code], [status, code], logs());

  const ownerGrant = await call("POST", `${roomPath}/grants`, { key: newKey(), body: { role: "host", purpose: "visit", subject: ownerSubject } });
  const owner = await exchange(codeOf(ownerGrant.body.entryUrl));
  assert.equal(owner.status, 200);
  assert.equal((await descriptor(owner.body.sessionToken)).status, 200);

  const assigned = await assign(firstSubject, 0);
  assert.equal(assigned.status, 201);
  const assignmentId = assigned.body.assignment.assignmentId;
  assertError(await entry(otherSubject, assignmentId), 403, "room_administrator_forbidden");
  assertError(await entry(firstSubject, assignmentId, newKey(), otherRoomPath), 403, "room_administrator_forbidden");
  const visitKey = newKey();
  const visit = await entry(firstSubject, assignmentId, visitKey);
  assert.equal(visit.status, 201, logs());
  assert.deepEqual([visit.body.role, visit.body.purpose, visit.body.maxUses, visit.body.expiresAt], ["member", "visit", 1, accessUntil]);
  const { entryUrl, ...metadata } = visit.body;
  const replay = await entry(firstSubject, assignmentId, visitKey);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(replay.body, metadata);
  const lockedRevision = (await sessionControl(owner.body.sessionToken)).body.authorityRevision;
  assert.equal((await call("POST", `${apiRoom}/session-control/lock`, {
    token: owner.body.sessionToken, body: { expectedRevision: lockedRevision }
  })).status, 200);
  const code = codeOf(entryUrl);
  assert.equal((await pool.query("select code_hash from integration_grants where grant_id=$1", [visit.body.grantId])).rows[0]?.code_hash,
    grantCodeHash(legacyAdministratorKey, code));
  assert.deepEqual(await storage.consumeManagedRoomGrant(roomId, grantCodeHash(stateSecret, code)), { ok: false, code: "grant_invalid" });
  assertError(await exchange(code), 410, "room_closed");
  assert.equal((await call("POST", `${apiRoom}/session-control/unlock`, {
    token: owner.body.sessionToken, body: { expectedRevision: lockedRevision + 1 }
  })).status, 200);
  const admitted = await exchange(code);
  assert.equal(admitted.status, 200, logs());
  assert.equal(admitted.body.role, "member");
  assertError(await exchange(code), 409, "grant_invalid");
  const { sessionToken, identityCredential } = admitted.body;
  assert.equal(createRoomIdentityCodec(stateSecret).verify(identityCredential, scope, Math.floor(Date.now() / 1000)), null);
  assert.equal(createRoomSessionV2Codec(stateSecret).verify(sessionToken, scope, Math.floor(Date.now() / 1000)), null);
  assert.ok(createRoomIdentityCodec(legacyAdministratorKey).verify(identityCredential, scope));
  assert.ok(createRoomSessionV2Codec(legacyAdministratorKey).verify(sessionToken, scope));
  const confirmed = await verify(admitted.body);
  assert.deepEqual([confirmed.status, confirmed.body.roomAdministratorAssignmentId, confirmed.body.role], [200, assignmentId, "member"]);
  assert.deepEqual(confirmed.body.sceneEffectSwitches.switches, [{ id: "hearth", enabled: false }]);
  const surfaceGuard = (body: object) => call("POST", "/api/internal/document-surface-guard", { body });
  const instanceId = randomUUID();
  const observed = await surfaceGuard({ action: "observe" });
  const activated = await surfaceGuard({ action: "activate", observedGeneration: observed.body.generation, instanceId });
  const mark = { action: "mark-administrator", roomId, instanceId, generation: activated.body.generation, ordinal: "1", changes: [],
    delegatedEffect: { actorId: confirmed.body.participantId, permission: "room.join", authority: confirmed.body } };
  assert.deepEqual((await surfaceGuard(mark)).body, { status: "marked" });
  assert.equal((await pool.query("select ordinal from room_surface_guards where room_id=$1 and surface_id=''", [roomId])).rows[0]?.ordinal, "1");
  const blocker = await pool.connect();
  try {
    for (const lock of [
      "select 1 from rooms where room_id=$1 for update",
      "select 1 from integration_rooms where room_id=$1 for update"
    ]) {
      await blocker.query("begin");
      try {
        await blocker.query(lock, [roomId]);
        // The ordinary five-second fence timeout must not be enough to pass this check.
        const busy = await sessionControl(sessionToken, AbortSignal.timeout(3_000));
        assert.deepEqual([busy.status, busy.body.error], [503, "identity_authority_unavailable"], lock);
      } finally {
        await blocker.query("rollback");
      }
    }
  } finally {
    blocker.release();
  }
  const current = await sessionControl(sessionToken);
  assert.deepEqual([current.status, current.body.participant.isRoomAdministrator, current.body.participant.isOwner], [200, true, false]);
  const ownerView = await sessionControl(owner.body.sessionToken);
  assert.equal(ownerView.body.canTransferRoomOwnership, false);
  assert.equal((await call("POST", `${apiRoom}/owner/transfer`, { token: owner.body.sessionToken,
    body: { expectedRevision: ownerView.body.authorityRevision, participantId: admitted.body.participantId } })).status, 403);
  const command = (action: "lock" | "unlock", token: string, expectedRevision: number) =>
    call("POST", `${apiRoom}/session-control/${action}`, { token, body: { expectedRevision } });
  assert.equal((await command("lock", sessionToken, current.body.authorityRevision)).status, 200);
  assert.equal((await command("unlock", sessionToken, current.body.authorityRevision + 1)).status, 200);
  const renewed = await renew(identityCredential);
  assert.equal(renewed.body.isRoomAdministrator, true);
  assert.ok(createRoomIdentityCodec(legacyAdministratorKey).verify(renewed.body.identityCredential, scope));
  assert.deepEqual((await verify({ participantId: renewed.body.participantId, sessionToken: renewed.body.token })).body.roomAdministratorAssignmentId, assignmentId);
  assert.equal((await call("GET", `${apiRoom}/manifest`, { token: sessionToken })).status, 200);
  const privateFiles = await descriptor(sessionToken);
  assert.equal(privateFiles.status, 200, logs());
  assert.equal(Date.parse(privateFiles.body.expiresAt), Math.min(Date.parse(privateFiles.body.issuedAt) + 600_000,
    Date.parse(admitted.body.sessionExpiresAt), Date.parse(accessUntil)));
  assert.equal(await headAsset(privateFiles.body.manifestUrl), 200);

  // An ordinary account with its own grant and presenter slot keeps both
  // across roster changes, even when its current tab enrolled before assignment.
  const independentCode = createGrantCode();
  assert.ok(await storage.issueManagedRoomGrant({ roomId, grantId: randomUUID(), role: "presenter", subject: secondSubject,
    purpose: "visit", maxUses: 1, expiresAt: accessUntil, codeHash: grantCodeHash(stateSecret, independentCode), operationId: randomUUID() }));
  const independent = await exchange(independentCode);
  assert.deepEqual([independent.status, independent.body.role], [200, "presenter"]);
  const transferOwnership = (participantId: string, expectedRevision: number, token?: string) =>
    call("POST", `${apiRoom}/owner/transfer`, { token, operator: !token, body: { expectedRevision, participantId } });
  const beforeTransfer = (await sessionControl(owner.body.sessionToken)).body.authorityRevision;
  assert.equal((await transferOwnership(independent.body.participantId, beforeTransfer, owner.body.sessionToken)).status, 200);
  assert.equal((await sessionControl(independent.body.sessionToken)).body.participant.isOwner, true);
  assert.equal((await descriptor(independent.body.sessionToken)).status, 403, "the owner slot alone is not an account grant");
  const independentAssignment = (await assign(secondSubject, 1)).body.assignment.assignmentId;
  assert.equal((await call("GET", `${apiRoom}/manifest`, { token: independent.body.sessionToken })).status, 200);
  const delegatedFiles = await descriptor(independent.body.sessionToken);
  assert.equal(delegatedFiles.status, 200, logs());
  assert.equal(await headAsset(delegatedFiles.body.manifestUrl), 200);
  const removeOwner = await call("POST", `${apiRoom}/participants/${owner.body.participantId}/remove`, {
    token: sessionToken, body: { expectedRevision: beforeTransfer + 1 }
  });
  assert.equal(removeOwner.status, 403);
  assert.equal((await sessionControl(owner.body.sessionToken)).body.authorityRevision, beforeTransfer + 1);
  assert.equal((await transferOwnership(owner.body.participantId, beforeTransfer + 1)).status, 200);
  assert.equal((await sessionControl(owner.body.sessionToken)).body.participant.isOwner, true);
  const independentVisit = await entry(secondSubject, independentAssignment);
  const resumed = await exchange(codeOf(independentVisit.body.entryUrl));
  assert.deepEqual([resumed.status, resumed.body.participantId], [200, independent.body.participantId]);
  assert.ok(createRoomIdentityCodec(stateSecret).verify(resumed.body.identityCredential, scope));
  assert.ok(createRoomSessionV2Codec(stateSecret).verify(resumed.body.sessionToken, scope));
  assert.equal((await verify(independent.body)).body.roomAdministratorAssignmentId, independentAssignment);

  const pending = await entry(firstSubject, assignmentId);
  assert.equal(pending.status, 201);
  const mediaEpoch = await storage.getRoom(roomId).then(room => room!.managed!.accessEpoch);
  const resolveIdentity = storage.roomIdentities.resolve.bind(storage.roomIdentities);
  let renewalReads = 0;
  const renewing = t.mock.method(storage.roomIdentities, "resolve", async (proof: Parameters<typeof resolveIdentity>[0]) => {
    const snapshot = await resolveIdentity(proof);
    if (++renewalReads === 2) assert.equal((await revoke(assignmentId, 2)).status, 200, logs());
    return snapshot;
  });
  try {
    const result = await admitV2RoomSession({ storage, room: await storage.getRoom(roomId),
      payload: { identityProtocolVersion: 2, roomId, identityCredential }, secret: stateSecret,
      hashInvite: () => assert.fail("Renewal must not use an invite"),
      release: () => assert.fail("Do not release refreshed credentials after revocation") });
    assert.equal(renewalReads, 2);
    assert.equal(result.status, 409);
    assert.equal(result.body.identityCredential, undefined);
    assert.equal(result.body.token, undefined);
  } finally {
    renewing.mock.restore();
  }
  assert.equal((await verify(admitted.body)).status, 401);
  const afterRevocation = await readMediaScreenAuthority(storage, roomId, [admitted.body.participantId, independent.body.participantId]);
  assert.equal(afterRevocation.accessEpoch, mediaEpoch);
  assert.equal(mustEvictUserMedia(afterRevocation.authority, admitted.body), true);
  assert.equal(mustEvictUserMedia(afterRevocation.authority, independent.body), false);
  assert.equal((await command("lock", sessionToken, current.body.authorityRevision + 2)).status, 409);
  assert.equal((await renew(identityCredential)).status, 409);
  assert.equal((await descriptor(sessionToken)).status, 409);
  assert.equal(await headAsset(privateFiles.body.manifestUrl), 200, "issued descriptor has its own bounded lifetime");
  assertError(await entry(firstSubject, assignmentId, visitKey), 403, "room_administrator_forbidden");
  assertError(await exchange(codeOf(pending.body.entryUrl)), 410, "grant_revoked");

  const reassigned = await assign(firstSubject, 3);
  const replacementId = reassigned.body.assignment.assignmentId;
  assert.notEqual(replacementId, assignmentId);
  assertError(await exchange(codeOf(pending.body.entryUrl)), 410, "grant_revoked");
  assert.equal((await verify(admitted.body)).status, 401);
  const replacement = await entry(firstSubject, replacementId);
  const newAdmission = await exchange(codeOf(replacement.body.entryUrl));
  assert.equal(newAdmission.status, 200);
  assert.notEqual(newAdmission.body.participantId, admitted.body.participantId);
  assert.equal((await verify(newAdmission.body)).body.roomAdministratorAssignmentId, replacementId);

  const delayedVisit = await entry(secondSubject, independentAssignment);
  assert.equal(delayedVisit.status, 201);
  const delayedResolve = t.mock.method(storage.roomIdentities, "resolve", async (proof: Parameters<typeof resolveIdentity>[0]) => {
    const snapshot = await resolveIdentity(proof);
    assert.equal(snapshot?.roomAdministratorAssignmentId, independentAssignment);
    assert.equal((await revoke(independentAssignment, 4)).status, 200);
    return snapshot;
  });
  try {
    const delayedExchange = await exchangeRoomGrant({ storage, secret: stateSecret, requestId: "delayed-admin-exchange",
      payload: { roomId, code: codeOf(delayedVisit.body.entryUrl) }, reserveAdmission: async () => true,
      release: () => assert.fail("Revoked assignment must not release a session") });
    assert.equal(delayedResolve.mock.callCount(), 1);
    assert.equal(delayedExchange.status, 410);
    assert.equal((delayedExchange.body.error as { code: string }).code, "grant_revoked");
    assert.equal(delayedExchange.body.sessionToken, undefined);
  } finally {
    delayedResolve.mock.restore();
  }
  for (const session of [independent.body, resumed.body]) {
    const stillAdmitted = await verify(session);
    assert.deepEqual([stillAdmitted.status, stillAdmitted.body.role, stillAdmitted.body.roomAdministratorAssignmentId], [200, "presenter", undefined]);
    assert.equal((await descriptor(session.sessionToken)).status, 403);
  }
  const independentProof = createRoomIdentityCodec(stateSecret).verify(resumed.body.identityCredential, scope)!;
  const legacySessionToken = createRoomSessionV2Codec(legacyAdministratorKey).sign(independentProof);
  const legacyCredential = createRoomIdentityCodec(legacyAdministratorKey).sign(independentProof);
  const legacySession = await verify({ participantId: independentProof.participantId, sessionToken: legacySessionToken });
  assert.deepEqual([legacySession.status, legacySession.body.role, legacySession.body.roomAdministratorAssignmentId], [200, "presenter", undefined]);
  const fromLegacy = await renew(legacyCredential);
  assert.equal(fromLegacy.status, 200);
  assert.ok(createRoomIdentityCodec(stateSecret).verify(fromLegacy.body.identityCredential, scope));
  assert.ok(createRoomSessionV2Codec(stateSecret).verify(fromLegacy.body.token, scope));
  assert.equal((await verify(owner.body)).status, 200);
  const participantIds = [newAdmission.body.participantId, owner.body.participantId];
  const liveMedia = await readMediaScreenAuthority(storage, roomId, participantIds);
  const drainingMedia = await readMediaScreenAuthority(storage, roomId, participantIds, false);
  const assignmentOnly = { participantId: newAdmission.body.participantId };
  assert.equal(mustEvictUserMedia(liveMedia.authority, assignmentOnly), false);
  assert.equal(mustEvictUserMedia(drainingMedia.authority, assignmentOnly), true);
  assert.equal(mustEvictUserMedia(drainingMedia.authority, { participantId: owner.body.participantId }), false);
  await restartApi(undefined, { VRATA_DELEGATED_SCREEN_SHARING: "false" });
  const audioToken = (session: { participantId: string; sessionToken: string }) =>
    call("POST", "/api/tokens/media", { token: session.sessionToken, body: { roomId, participantId: session.participantId } });
  assert.equal((await audioToken(newAdmission.body)).body.reason, "media_publish_not_allowed");
  assert.equal((await audioToken(owner.body)).status, 503, "an independently admitted participant still reaches LiveKit setup");

  const rollbackApi = process.env.VRATA_ROOM_ADMIN_LEGACY_ROLLBACK_API_ENTRY;
  if (process.env.CI) assert.ok(rollbackApi, "CI requires the API build from before room administrators");
  if (rollbackApi) {
    const freshGrant = await entry(firstSubject, replacementId);
    assert.equal(freshGrant.status, 201);
    await restartApi(rollbackApi);
    const incompatibleMark = await surfaceGuard({ ...mark, ordinal: "2",
      delegatedEffect: { ...mark.delegatedEffect, permission: "surface.create-object" },
      changes: [{ surfaceId: "debug-main", previousStamp: "00000000-0000-0000-0000-000000000000", stamp: randomUUID() }] });
    assert.deepEqual([incompatibleMark.status, incompatibleMark.body.error], [400, "invalid_surface_guard"]);
    const ordinary = await call("POST", `${roomPath}/grants`, {
      key: newKey(), body: { role: "host", purpose: "visit", subject: ownerSubject }
    });
    assert.equal(ordinary.status, 201, logs());
    const returnedOwner = await exchange(codeOf(ordinary.body.entryUrl));
    assert.equal(returnedOwner.status, 200);
    const returnedView = await sessionControl(returnedOwner.body.sessionToken);
    assert.deepEqual([returnedView.status, returnedView.body.participant.isOwner], [200, true]);
    assert.equal((await verify(newAdmission.body)).status, 401, "previous API must refuse a still-active assignment-only session");
    assert.equal((await exchange(codeOf(freshGrant.body.entryUrl))).body.error.code, "grant_invalid");
    await restartApi();
    assert.equal((await verify(newAdmission.body)).status, 200);
    assert.equal((await verify(admitted.body)).status, 401);
    assertError(await exchange(codeOf(pending.body.entryUrl)), 410, "grant_revoked");
  }
  const currentRoom = await storage.getRoom(roomId);
  assert.ok(currentRoom?.managed);
  const replacementProof = await verify(newAdmission.body);
  assert.equal(replacementProof.status, 200);
  assert.ok(await storage.updateManagedRoomAccess(roomId, currentRoom.managed.revision, { status: "paused" }, randomUUID()));
  const { identityId, participantId, authEpoch, expiresAtSeconds } = replacementProof.body;
  const proof = { ...scope, identityId, participantId, authEpoch };
  const guard = { ...proof, expiresAtSeconds, roomAdministratorAssignmentId: replacementId, permission: "notes.edit" as const };
  const roomBlocked = (error: unknown) => error instanceof IdentityStorageError && error.code === "room_blocked";
  await assert.rejects(storage.withRoomIdentityEffect(guard, async () => assert.fail("paused room must not apply an effect")), roomBlocked);
  const pausedAuthority = (await storage.roomIdentities.authority(scope))!;
  await assert.rejects(storage.roomIdentities.transition(scope, { actorType: "room-session", proof, expiresAtSeconds,
    roomAdministratorAssignmentId: replacementId }, pausedAuthority.revision, { type: "end" }), roomBlocked);
  assert.equal((await storage.roomIdentities.authority(scope))?.revision, pausedAuthority.revision);
  const liveAssignmentEffect = { actorId: replacementProof.body.participantId, permission: "whiteboard.draw", authority: replacementProof.body };
  const paused = await surfaceGuard({ action: "authorize-administrator", roomId, delegatedEffect: liveAssignmentEffect });
  assert.deepEqual([paused.status, paused.body.status], [409, "administrator_denied"]);
  const pausedRoom = (await storage.getRoom(roomId))!.managed!;
  assert.ok(await storage.updateManagedRoomAccess(roomId, pausedRoom.revision,
    { status: "active", accessUntil: new Date(Date.now() - 10_000).toISOString() }, randomUUID()));
  await assert.rejects(storage.withRoomIdentityEffect(guard, async () => assert.fail("expired access must not apply an effect")), roomBlocked);
});

test("room admin revocation: custom guest invites enforce mode, revision and assignment without replaying the link", postgres, async t => {
  const { roomId, roomPath, otherRoomPath, call, asOwner, assign, revoke, accessUntil, logs } = await fixture(t);
  const assignmentId = (await assign(firstSubject, 0)).body.assignment.assignmentId;
  const body = { expectedAssignmentId: assignmentId, expectedRoomRevision: 1 };
  const asAdministrator = () => signIntegrationAssertion(portal, { sub: firstSubject });
  const invite = (change: Record<string, unknown>, key = newKey(), token = asAdministrator(), path = roomPath) =>
    call("POST", `${path}/administration/guest-invites`, { token, key, body: change });
  const assertError = (result: { status: number; body: { error: { code: string } } }, status: number, code: string) =>
    assert.deepEqual([result.status, result.body.error.code], [status, code], logs());
  const guestMode = (guestAccess: string, expectedRevision: number) => call("PATCH", `${roomPath}/administration/settings`, {
    token: asOwner(), key: newKey(), body: { guestAccess, expectedRevision }
  });
  const exchange = (entryUrl: string) => call("POST", "/api/room-grants/exchange", {
    body: { roomId, code: new URL(entryUrl).hash.slice("#grant=".length), displayName: "Guest" }
  });

  assertError(await invite({ ...body, expectedRoomRevision: 0 }), 403, "guest_access_denied");
  assertError(await invite(body, newKey(), asAdministrator(), otherRoomPath), 403, "room_administrator_forbidden");
  assert.equal((await guestMode("invite", 0)).status, 200);
  assertError(await invite({ ...body, expectedRoomRevision: 0 }), 409, "revision_mismatch");
  assertError(await invite({ ...body, subject: firstSubject }), 400, "invalid_request");

  const key = newKey();
  const link = await invite(body, key);
  assert.equal(link.status, 201, logs());
  const { entryUrl, ...metadata } = link.body;
  assert.deepEqual([metadata.role, metadata.purpose, metadata.maxUses, metadata.expiresAt, metadata.subject],
    ["guest", "invite", 1, accessUntil, undefined]);
  const replay = await invite(body, key);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(replay.body, metadata);
  const admission = await exchange(entryUrl);
  assert.deepEqual([admission.status, admission.body.role], [200, "guest"]);
  assert.equal((await exchange(entryUrl)).status, 409);

  const pending = await invite({ expectedRoomRevision: 1 }, newKey(), asOwner());
  assert.equal(pending.status, 201, logs());
  assert.equal((await guestMode("owner", 1)).status, 200);
  const revokedInvite = await exchange(pending.body.entryUrl);
  assert.equal(revokedInvite.status, 410);
  assert.equal(revokedInvite.body.error.code ?? revokedInvite.body.error, "grant_revoked");
  assert.equal((await guestMode("public", 2)).status, 200);

  assert.equal((await revoke(assignmentId, 1)).status, 200);
  assertError(await invite(body, key), 403, "room_administrator_forbidden");
  const replacementId = (await assign(firstSubject, 2)).body.assignment.assignmentId;
  assertError(await invite(body, key), 403, "room_administrator_forbidden");
  assertError(await invite({ ...body, expectedRoomRevision: 3 }), 403, "room_administrator_forbidden");

  const extendedAccess = new Date(Date.now() + 3 * 3_600_000).toISOString();
  assert.equal((await call("PATCH", `${roomPath}/access`, { key: newKey(), body: { expectedRevision: 3, accessUntil: extendedAccess } })).status, 200);
  const before = Date.now();
  const replacementLink = await invite({ expectedRoomRevision: 4, expectedAssignmentId: replacementId, expiresAt: extendedAccess });
  assert.equal(replacementLink.status, 201, logs());
  const expiresAt = Date.parse(replacementLink.body.expiresAt);
  assert.ok(expiresAt >= before + 3_600_000 && expiresAt <= Date.now() + 3_600_000, replacementLink.body.expiresAt);
});

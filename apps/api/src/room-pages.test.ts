import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createServer, get as getHttp } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { setImmediate as afterProbe } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";
import { Pool, type PoolClient } from "pg";
import sharp from "sharp";
import type { IssuedRoomReadKey, RoomMonitor, RoomPageControls, RoomPageControlRequest, RoomReadScope } from "@vrata/shared-types";
import { readRoomSceneFile } from "@vrata/asset-pipeline";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import {
  MAX_ROOM_SCENE_VERSIONS, MAX_ROOM_SCENE_ZIP_BYTES, roomSceneManifestPath,
  type ActiveRoomScene, type RoomSceneBinding, type RoomSceneChoice, type RoomSceneLibrary, type RoomSceneVersion
} from "@vrata/shared-types";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";

import { createPostgresRoomIdentities } from "./identity/postgres.js";
import { createPostgresRoomAdministrators } from "./identity/room-administrators-postgres.js";
import { ROOM_ADMINISTRATOR_SCOPES, ROOM_PAGE_SCOPES } from "./integration-auth.js";
import { until } from "./plugins/author-http.test-helper.js";
import { pageVerifierChallenge, ROOM_PAGES_EXTENSION } from "./portal-page-login.js";
import { createRoomDependencyObserver, entryStatus } from "./room-monitor.js";
import { createMemoryPagePresence, publicDisplayName, ROOM_PRESENCE_TTL_MS, type RoomPresenceMark } from "./room-page-presence.js";
import { ROOM_SCENE_FILES_ROUTE, serveRoomSceneFile } from "./room-scene-files.js";
import { MemoryStorage, PostgresStorage } from "./storage.js";
import { createStoredZip } from "./stored-zip.js";
import { startApiProcess, type ApiProcess } from "./testing/api-process.js";
import { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion } from "./testing/integration-assertions.js";
import { roomScenePackage } from "./testing/room-scene-package.js";
import { startPrivateSceneStoreFixture } from "./testing/private-scene-store.js";

const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
const previousApi = process.env.VRATA_ROOM_PAGES_ROLLBACK_API_ENTRY;
const adminToken = "room-page-test-admin";
const secret = "room-page-fixture-state-secret-0123456789";
const origin = "https://spaces.example.test";
const env = {
  CONTROL_PLANE_ADMIN_TOKEN: adminToken,
  STATE_TOKEN_SECRET: secret,
  RUNTIME_BASE_URL: origin,
  POSTGRES_URL: "",
  VRATA_PORTAL_MANAGED: "false",
  VRATA_ADHOC_ROOMS: "true",
  ROOM_ACCESS_POLICY_ENABLED: "true",
  HOST_CONTROLS_ENABLED: "true",
  LIVEKIT_URL: ""
};
const tenantId = "demo-tenant";
const operator = { actorType: "admin-token", actorId: "page-test-operator", role: "admin" } as const;
const denied = { status: 404, body: { error: "room_not_found" } };
const hiddenHead = { status: 404, body: null };
const legacyPage = (roomId: string) => ({ status: 200, body: { name: roomId, joinUrl: `/rooms/${roomId}` } });
const publishedPage = (roomId: string, status = "ready", joinUrl: string | null = `/rooms/${roomId}`) => ({
  status: 200, body: { name: roomId, description: "", status, joinUrl, images: [] }
});
const settings = (visibility = "authenticated", revision = 0, description = "") =>
  ({ visibility, revision, description, showCount: false, showNames: false });
const adminView = (name: string, role: string, pageSettings = settings(), allowedVisibilities = ["authenticated"]) =>
  ({ name, role, capabilities: ["page:write", "monitor:read", "plugins:write", ...(role === "owner" ? ["read-keys:write"] : [])],
    page: { ...pageSettings, allowedVisibilities, images: [] } });
async function assertAdminView(response: Response, expected: ReturnType<typeof adminView>): Promise<RoomPageControls> {
  assert.equal(response.status, 200);
  const { roomControls, ...legacy } = await response.json();
  assert.deepEqual(legacy, expected);
  assert.ok(roomControls);
  return roomControls;
}
type ImageReceipt = { revision: number; images: { id: string; alt: string; url: string }[] };

function uploadImage(api: ApiProcess, roomPath: string, token: string, revision: number, bytes: Buffer, contentType = "image/png") {
  return fetch(`${api.baseUrl}${roomPath}/admin/page/images?expectedRevision=${revision}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": contentType }, body: new Uint8Array(bytes)
  });
}

function uploadScene(api: ApiProcess, path: string, token: string, version: string, bytes: Buffer, contentType = "application/zip") {
  return fetch(`${api.baseUrl}${path}?${new URLSearchParams({ version })}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": contentType },
    body: new Uint8Array(bytes), signal: AbortSignal.timeout(20_000)
  });
}

async function page(api: ApiProcess, roomId: string, method = "GET", query = "") {
  const response = await fetch(`${api.baseUrl}/api/v1/rooms/${roomId}/page${query}`, { method });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-robots-tag"), "noindex");
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as unknown : null };
}

async function create(api: ApiProcess, roomId: string, options: Record<string, unknown> = {}, status = 201) {
  const response = await fetch(`${api.baseUrl}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-vrata-admin-token": adminToken },
    body: JSON.stringify({ roomId, tenantId, templateId: "meeting-room-basic", name: roomId, ...options })
  });
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text);
}

async function postgresFixture(t: TestContext) {
  assert.ok(postgresUrl);
  const schema = `room_pages_${randomUUID().replaceAll("-", "")}`;
  const connectionUrl = new URL(postgresUrl);
  connectionUrl.searchParams.set("options", `-c search_path=${schema},public`);
  const admin = new Pool({ connectionString: postgresUrl, connectionTimeoutMillis: 10_000 });
  const pool = new Pool({ connectionString: connectionUrl.toString(), connectionTimeoutMillis: 10_000 });
  const replicas: ApiProcess[] = [];
  t.after(async () => {
    await Promise.all(replicas.map(api => api.stop()));
    await pool.end();
    try { await admin.query(`drop schema if exists "${schema}" cascade`); }
    finally { await admin.end(); }
  });
  await admin.query(`create schema "${schema}"`);
  const storage = new PostgresStorage(pool);
  const start = async (overrides: NodeJS.ProcessEnv = {}, entry?: string) => {
    const api = await startApiProcess({ ...env, POSTGRES_URL: connectionUrl.toString(), ...overrides }, entry);
    replicas.push(api);
    return api;
  };
  return { pool, storage, start, replicas };
}

function apiRequest(api: ApiProcess, path: string, method: string, body?: unknown, token?: string, headers?: Record<string, string>) {
  return fetch(`${api.baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000)
  });
}

test("monitor distinguishes stored access restrictions from fresh and unavailable dependency observations", async () => {
  const storage = new MemoryStorage();
  const roomId = "private-admission";
  await storage.createRoom({ roomId, tenantId, templateId: "meeting-room-basic", name: roomId, visibility: "private", guestAllowed: true });
  const room = await storage.readRoomPageSource(roomId);
  assert.ok(room);
  assert.equal(entryStatus(room), "restricted");
  const initial = Date.now();
  let now = initial;
  let stateOk = true;
  let probes = 0;
  const observe = createRoomDependencyObserver({
    ROOM_STATE_INTERNAL_URL: "http://room-state.test:2567", LIVEKIT_API_URL: "http://media.test:7880"
  }, () => now, async input => {
    probes++;
    const url = new URL(String(input));
    const healthy = url.hostname === "room-state.test" && url.pathname === "/health" && stateOk;
    return new Response(null, { status: healthy ? 200 : 503 });
  });
  assert.deepEqual(observe(), { roomState: { state: "unknown" }, media: { state: "unknown" } });
  observe();
  assert.equal(probes, 2, "simultaneous reads share observations");
  await afterProbe();
  const measuredAt = new Date(initial).toISOString();
  assert.deepEqual(observe(), {
    roomState: { state: "reachable", measuredAt, freshForMs: 15_000 },
    media: { state: "unreachable", measuredAt, freshForMs: 15_000 }
  });
  now += 15_000;
  stateOk = false;
  assert.equal(observe().roomState.state, "unknown");
  await afterProbe();
  assert.equal(observe().roomState.state, "unreachable");
});

test("portal page codes for a verified viewer are scoped to one room, recipient and use and leave first VR entry available", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const key = createIntegrationTestKey();
  const legacy = createIntegrationTestKey("legacy");
  const otherIssuer = createIntegrationTestKey("other-issuer", "portal:prod");
  const portalEnv = {
    VRATA_PORTAL_MANAGED: "true",
    VRATA_INTEGRATION_KEYS: integrationKeysEnv([key, legacy, otherIssuer]),
    VRATA_ROOM_PAGE_SCOPES: JSON.stringify({ [key.kid]: ROOM_PAGE_SCOPES, [otherIssuer.kid]: ROOM_PAGE_SCOPES }),
    VRATA_PORTAL_PAGE_LOGIN_URL: "https://portal.example.test/login/space"
  };
  const api = await start(portalEnv);
  await storage.transitionReferenceTemplateCatalog("active");
  await storage.identityProtocol.raise(2);
  const tenant = `pt_${"A".repeat(26)}`;
  const otherTenant = `pt_${"B".repeat(26)}`;
  const account = `acct_${"A".repeat(26)}`;
  const tenantPath = `/integration/v1/tenants/${tenant}`;
  const call = (path: string, method: string, body?: unknown, token = signIntegrationAssertion(legacy)) =>
    apiRequest(api, path, method, body, token, { "idempotency-key": randomUUID().replaceAll("-", "") });
  for (const id of [tenant, otherTenant]) {
    assert.equal((await call(`/integration/v1/tenants/${id}`, "PUT", { displayName: "Example" })).status, 200);
  }
  const created = await call(`${tenantPath}/rooms`, "POST", {
    kind: "reference", template: { templateId: "meeting-room-basic", version: "2.0.0" },
    name: "Portal meeting", visibility: "unlisted", accessUntil: new Date(Date.now() + 3_600_000).toISOString()
  });
  assert.equal(created.status, 201, api.logs());
  const { roomId, contract } = await created.json();
  assert.equal(contract, "platform-integration-v1");
  const roomPath = `${tenantPath}/rooms/${roomId}`;
  const pagePath = `/api/v1/rooms/${roomId}`;
  assert.equal((await call(roomPath, "GET")).status, 200);
  const features = await call("/integration/v1/extensions", "GET");
  assert.deepEqual(await features.json(), { contract, extensions: [ROOM_PAGES_EXTENSION] });
  assert.deepEqual(await page(api, roomId), denied);
  assert.deepEqual(await page(api, roomId, "HEAD"), hiddenHead);

  const verifier = Buffer.alloc(32, 1).toString("base64url");
  const challenge = pageVerifierChallenge(verifier);
  const missingRoomId = randomUUID();
  const returnQuery = new URLSearchParams({ challenge, returnTarget: "about" });
  for (const id of [roomId, missingRoomId]) {
    const startLogin = await fetch(`${api.baseUrl}/api/v1/rooms/${id}/page-login?${returnQuery}`, { redirect: "manual" });
    assert.equal(startLogin.status, 303);
    assert.equal(startLogin.headers.get("cache-control"), "no-store");
    const login = new URL(startLogin.headers.get("location")!);
    assert.equal(`${login.origin}${login.pathname}`, portalEnv.VRATA_PORTAL_PAGE_LOGIN_URL);
    assert.deepEqual(Object.fromEntries(login.searchParams), {
      version: ROOM_PAGES_EXTENSION, roomId: id, returnTarget: "about", challenge, returnUrl: `${origin}/rooms/${id}/about`
    });
  }
  const badReturn = await fetch(`${api.baseUrl}${pagePath}/page-login?${returnQuery}&returnUrl=https://other.example.test`, { redirect: "manual" });
  assert.equal(badReturn.status, 400);
  assert.equal(badReturn.headers.get("location"), null);

  const pageClaim = { version: ROOM_PAGES_EXTENSION, tenantId: tenant, roomId, challenge, returnTarget: "about", audience: "viewer" };
  const issue = (claims: Record<string, unknown>, path = roomPath, signer = key) =>
    call(`${path}/page-codes`, "POST", undefined, signIntegrationAssertion(signer, { sub: account, roomPage: pageClaim, ...claims }));
  assert.equal((await issue({}, roomPath, legacy)).status, 403, "legacy grant scopes do not allow page codes");
  assert.equal((await issue({ sub: undefined })).status, 401);
  assert.equal((await issue({ aud: "another-service" })).status, 401);
  assert.equal((await issue({}, roomPath, otherIssuer)).status, 403);
  assert.equal((await issue({ roomPage: { ...pageClaim, audience: "manager" } })).status, 404);
  const unsupported = await issue({ roomPage: { ...pageClaim, version: "room-pages-v2" } });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error.code, "unsupported_extension");
  assert.equal((await issue({}, `/integration/v1/tenants/${otherTenant}/rooms/${roomId}`)).status, 400);
  assert.equal((await issue({ roomPage: { ...pageClaim, tenantId: otherTenant } },
    `/integration/v1/tenants/${otherTenant}/rooms/${roomId}`)).status, 404);
  assert.equal((await issue({}, `${tenantPath}/rooms/${missingRoomId}`)).status, 400);

  const grant = await call(`${roomPath}/grants`, "POST", { role: "host", purpose: "visit", subject: account });
  assert.equal(grant.status, 201);
  const { entryUrl, grantId } = await grant.json();
  const vrCode = new URL(entryUrl).hash.slice("#grant=".length);
  const issued = await issue({});
  assert.equal(issued.status, 201, api.logs());
  assert.equal(issued.headers.get("cache-control"), "no-store");
  const returned = new URL((await issued.json()).returnUrl);
  assert.equal(`${returned.origin}${returned.pathname}`, `${origin}/rooms/${roomId}/about`);
  assert.equal(returned.search, "");
  const code = new URLSearchParams(returned.hash.slice(1)).get("pageCode")!;
  assert.match(code, /^pc1\./);
  assert.equal((await apiRequest(api, "/api/room-grants/exchange", "POST", { roomId, code, displayName: "Host" })).status, 400);

  const entryRoute = "https://portal.example.test/meeting/enter";
  const replica = await start({ ...portalEnv, VRATA_PORTAL_PAGE_ENTRY_URL: entryRoute });
  const browser = { origin, "sec-fetch-site": "same-origin" };
  const exchangeBody = { code, verifier, returnTarget: "about" };
  const exchange = (server: ApiProcess, body = exchangeBody, path = pagePath, headers = browser) =>
    apiRequest(server, `${path}/page-session`, "POST", body, undefined, headers);
  assert.equal((await exchange(api, { ...exchangeBody, verifier: "b".repeat(43) })).status, 404);
  assert.equal((await exchange(api, { ...exchangeBody, returnTarget: "admin" })).status, 404);
  assert.equal((await exchange(api, exchangeBody, `/api/v1/rooms/${missingRoomId}`)).status, 404);
  assert.equal((await exchange(api, exchangeBody, pagePath, { ...browser, origin: "https://other.example.test" })).status, 403);
  assert.equal((await exchange(api, { ...exchangeBody, code: vrCode })).status, 400);
  const results = await Promise.all([exchange(api), exchange(replica)]);
  assert.deepEqual(results.map(response => response.status).sort(), [201, 404]);
  const { token } = await results.find(response => response.status === 201)!.json();
  assert.match(token, /^rp1p\./);
  assert.deepEqual(await (await apiRequest(api, `${pagePath}/page`, "GET", undefined, token)).json(), { name: "Portal meeting", joinUrl: null });
  assert.deepEqual(await (await apiRequest(replica, `${pagePath}/page`, "GET", undefined, token)).json(),
    { name: "Portal meeting", joinUrl: null, portalEntryAvailable: true });
  assert.equal((await apiRequest(api, `${pagePath}/page-entry`, "POST", undefined, token, browser)).status, 404);
  assert.equal((await apiRequest(replica, `${pagePath}/page-entry`, "POST")).status, 404);
  assert.equal((await apiRequest(replica, `/api/v1/rooms/${missingRoomId}/page-entry`, "POST", undefined, token, browser)).status, 404);
  const entry = await apiRequest(replica, `${pagePath}/page-entry?lang=ru`, "POST", undefined, token, browser);
  assert.equal(entry.status, 200);
  assert.equal(entry.headers.get("cache-control"), "no-store");
  assert.deepEqual(await entry.json(), { entryUrl: `${entryRoute}?version=room-pages-v1&roomId=${roomId}&lang=ru` });
  const publicReplica = await start({ ...portalEnv, VRATA_PORTAL_PAGE_ENTRY_URL: entryRoute,
    VRATA_PUBLIC_ROOM_PAGE_ALLOWLIST: `${tenant}/${roomId}` });
  await pool.query("insert into room_page_settings (room_id, visibility) values ($1,'public')", [roomId]);
  assert.equal((await page(publicReplica, roomId)).status, 200);
  assert.equal((await apiRequest(publicReplica, `${pagePath}/page-entry`, "POST", undefined, undefined, browser)).status, 200);
  await pool.query("update room_page_settings set visibility='authenticated' where room_id=$1", [roomId]);
  assert.equal((await apiRequest(publicReplica, `${pagePath}/page-entry`, "POST", undefined, undefined, browser)).status, 404);
  await pool.query("delete from room_page_settings where room_id=$1", [roomId]);
  assert.equal((await apiRequest(api, `${pagePath}/admin`, "GET", undefined, token)).status, 404);
  assert.equal((await apiRequest(api, `${pagePath}/admin/plugins/packages`, "GET", undefined, token)).status, 403);
  const runtimeRead = await apiRequest(api, `/api/rooms/${roomId}`, "GET", undefined, token);
  assert.ok([403, 404, 409].includes(runtimeRead.status));
  assert.equal((await runtimeRead.json()).name, undefined);
  assert.equal((await apiRequest(api, `/api/v1/rooms/${missingRoomId}/page`, "GET", undefined, token)).status, 404);
  assert.equal((await storage.getManagedRoomGrant(grantId))!.usedCount, 0);
  assert.equal((await pool.query("select 1 from room_identity_authority_v2 where room_id=$1", [roomId])).rowCount, 0);
  const firstEntry = await apiRequest(api, "/api/room-grants/exchange", "POST", { roomId, code: vrCode, displayName: "Host" });
  assert.equal(firstEntry.status, 200, api.logs());
  const session = await firstEntry.json();
  assert.equal(session.role, "host");
  assert.equal((await storage.getManagedRoomGrant(grantId))!.usedCount, 1);
  assert.equal((await apiRequest(replica, `/api/rooms/${roomId}`, "GET", undefined, session.sessionToken)).status, 200);
  const scope = { tenantId: tenant, roomId };
  const authority = (await storage.roomIdentities.authority(scope))!;
  await storage.roomIdentities.transition(scope, operator, authority.revision, { type: "end" });
  assert.deepEqual(await (await apiRequest(replica, `${pagePath}/page`, "GET", undefined, token)).json(),
    { name: "Portal meeting", joinUrl: null, status: "ended" });
  await storage.updateRoom(roomId, { status: "disabled" });
  assert.deepEqual(await (await apiRequest(replica, `${pagePath}/page`, "GET", undefined, token)).json(),
    { name: "Portal meeting", joinUrl: null, status: "unavailable" });
  assert.equal((await apiRequest(api, `${pagePath}/page-session`, "DELETE", undefined, token)).status, 204);
  assert.equal((await apiRequest(replica, `${pagePath}/page`, "GET", undefined, token)).status, 404);
  assert.equal((await apiRequest(replica, `${pagePath}/page-entry`, "POST", undefined, token, browser)).status, 404);
});

test("portal page management rechecks the owner and exact administrator assignment at issuance, exchange and reads", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set"
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const key = createIntegrationTestKey();
  const tenant = `pt_${"A".repeat(26)}`;
  const owner = `acct_${"A".repeat(26)}`;
  const administrator = `acct_${"B".repeat(26)}`;
  const roomId = randomUUID();
  const portalEnv = {
    VRATA_PORTAL_MANAGED: "true", VRATA_INTEGRATION_KEYS: integrationKeysEnv([key]),
    VRATA_ROOM_ADMINISTRATOR_SCOPES: JSON.stringify({ [key.kid]: ROOM_ADMINISTRATOR_SCOPES }),
    VRATA_ROOM_PAGE_SCOPES: JSON.stringify({ [key.kid]: ROOM_PAGE_SCOPES })
  };
  const approval = { tenantId: tenant, ownerSubject: owner, bundleId: "office",
    version: "v1", archiveSha256: "a".repeat(64), guestAccessRoomId: roomId };
  const api = await start({ ...portalEnv, VRATA_PRIVATE_SCENE_APPROVAL: JSON.stringify(approval) });
  await storage.identityProtocol.raise(2);
  const roomPath = `/integration/v1/tenants/${tenant}/rooms/${roomId}`;
  const pagePath = `/api/v1/rooms/${roomId}`;
  await storage.upsertIntegrationTenant({ tenantId: tenant, managedBy: key.issuer, displayName: "Example" });
  const scene = await storage.registerPrivateSceneVersion({
    tenantId: tenant, bundleId: "office", version: "v1", bundleVersionId: randomUUID(), archiveSha256: "a".repeat(64),
    contentHash: `sha256:${"b".repeat(64)}`, sizeBytes: 2, files: [], state: "candidate",
    createdAt: new Date().toISOString(), validation: { issues: [] }
  });
  assert.ok(scene);
  await storage.createManagedRoom({ roomId, tenantId: tenant, name: "Custom room", roomType: "personal" }, {
    managedBy: key.issuer, kind: "custom", customVersion: scene, ownerSubject: owner,
    accessUntil: new Date(Date.now() + 3_600_000).toISOString(), graceSeconds: 0, operationId: randomUUID()
  });
  const verifier = Buffer.alloc(32, 2).toString("base64url");
  const call = (suffix: string, sub: string, body?: unknown, roomPage?: Record<string, unknown>) =>
    apiRequest(api, `${roomPath}/${suffix}`, "POST", body, signIntegrationAssertion(key, { sub, roomPage }),
      { "idempotency-key": randomUUID().replaceAll("-", "") });
  const issue = (sub: string, claim: Record<string, unknown> = {}) => call("page-codes", sub, undefined, {
    version: ROOM_PAGES_EXTENSION, tenantId: tenant, roomId, returnTarget: "embedded", challenge: pageVerifierChallenge(verifier),
    audience: "manager", ...claim
  });
  const issuedCode = async (sub: string, claim?: Record<string, unknown>): Promise<string> => {
    const result = await issue(sub, claim);
    assert.equal(result.status, 201, api.logs());
    const payload = await result.json();
    assert.equal(payload.returnUrl, undefined);
    return payload.code;
  };
  const exchange = (code: string) => apiRequest(api, `${pagePath}/page-session`, "POST", { code, verifier, returnTarget: "embedded" });
  const exchangedToken = async (code: string) => {
    const result = await exchange(code);
    assert.equal(result.status, 201, api.logs());
    return (await result.json()).token as string;
  };
  const readAdmin = (token: string) => apiRequest(api, `${pagePath}/admin`, "GET", undefined, token);
  const assign = async (expectedRevision: number): Promise<string> => {
    const result = await call("administrators", owner, { subject: administrator, expectedRevision });
    assert.equal(result.status, 201);
    return (await result.json()).assignment.assignmentId;
  };
  assert.equal((await issue(owner)).status, 404, "an unpublished custom room must not issue access");
  assert.equal(await storage.publishPrivateScene(roomId, scene.bundleVersionId, null, randomUUID()), true);
  assert.equal((await issue(administrator, { audience: "viewer" })).status, 404);
  assert.equal((await issue(administrator)).status, 404);
  assert.equal((await issue(owner, { returnTarget: "admin" })).status, 503, "standalone login needs its configured portal URL");
  const ownerToken = await exchangedToken(await issuedCode(owner));
  const pluginLibrary = (token: string) => apiRequest(api, `${pagePath}/admin/plugins/packages`, "GET", undefined, token);
  const ownerPlugins = await pluginLibrary(ownerToken);
  assert.equal(ownerPlugins.status, 200);
  assert.deepEqual(await ownerPlugins.json(), { packages: [], bindings: [], revision: 0 });
  const managedAuthor = storage.roomPluginAccess.author({ actorType: "page-session", scope: { tenantId: tenant, roomId },
    tokenHash: createHash("sha256").update(ownerToken).digest("hex"), portal: true, origin });
  const pausedArtifact = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: "paused-managed", version: "1.0.0",
    displayName: "Paused managed", requestedCapabilities: ["status.set"],
    configSchema: { label: { type: "string", required: false, minLength: 0, maxLength: 40 } } }, "export function init() {}").bytes;
  const pausedReservation = await managedAuthor.reservePackage(pausedArtifact, "f".repeat(64));
  await pool.query("update integration_rooms set status='paused' where room_id=$1", [roomId]);
  const pausedAdmin = await readAdmin(ownerToken);
  assert.equal(pausedAdmin.status, 200);
  const pausedCapabilities = (await pausedAdmin.json()).capabilities as string[];
  assert.equal(pausedCapabilities.includes("monitor:read"), true);
  assert.equal(pausedCapabilities.includes("plugins:write"), false);
  assert.equal((await apiRequest(api, `${pagePath}/monitor`, "GET", undefined, ownerToken)).status, 200);
  const pausedPlugins = await pluginLibrary(ownerToken);
  assert.equal(pausedPlugins.status, 403);
  assert.deepEqual(await pausedPlugins.json(), { error: "plugin_author_forbidden" });
  assert.equal(await storage.roomPluginAccess.continuation.settleUpload(pausedReservation, "acked"), null);
  await assert.rejects(managedAuthor.publishPackage(pausedReservation), { code: "room_blocked" });
  assert.equal((await pool.query("select upload_settled from room_plugin_packages where package_id=$1",
    [pausedReservation.package.packageId])).rows[0].upload_settled, true);
  await pool.query("update integration_rooms set status='active' where room_id=$1", [roomId]);
  assert.equal((await pluginLibrary(ownerToken)).status, 200);
  const ownerControls = await assertAdminView(await readAdmin(ownerToken), adminView("Custom room", "owner"));
  assert.equal(ownerControls.capabilities.roster, true);
  assert.equal(ownerControls.capabilities.settings, false);
  const patch = (token: string, data: unknown) => apiRequest(api, `${pagePath}/admin/page`, "PATCH", data, token);
  const publicAttempt = await patch(ownerToken, { expectedRevision: 0, visibility: "public" });
  assert.equal(publicAttempt.status, 403);
  assert.deepEqual(await publicAttempt.json(), { error: "room_page_publication_forbidden" });
  assert.equal((await storage.readRoomPageSource(roomId))?.settings, null);
  const ownerSave = await patch(ownerToken, { expectedRevision: 0, description: "Private model, safe description" });
  assert.equal(ownerSave.status, 200);
  assert.deepEqual(await ownerSave.json(), settings("authenticated", 1, "Private model, safe description"));
  assert.deepEqual(await page(api, roomId), denied);

  const assignmentId = await assign(0);
  assert.equal((await issue(administrator)).status, 404, "delegated requests must name the observed assignment");
  const administratorToken = await exchangedToken(await issuedCode(administrator, { assignmentId }));
  assert.equal((await pluginLibrary(administratorToken)).status, 200);
  const delegated = await assertAdminView(await readAdmin(administratorToken),
    adminView("Custom room", "administrator", settings("authenticated", 1, "Private model, safe description")));
  const control = (token: string, command: RoomPageControlRequest) => apiRequest(api, `${pagePath}/admin/controls`, "POST", command, token);
  assert.equal(delegated.roster, null);
  assert.equal(delegated.capabilities.guestAccess, true);
  const allowGuests = { type: "guest-access", value: "invite", expectedRevision: delegated.settings.managed!.revision } as const;
  assert.equal((await control(administratorToken, { type: "revoke-administrator", target: assignmentId, expectedRevision: 1 })).status, 403);
  assert.equal((await control(administratorToken, allowGuests)).status, 204);
  assert.equal((await control(administratorToken, allowGuests)).status, 409);
  const makeInvite = { type: "create-invite", requestId: randomUUID(), role: "guest", waitingRoom: false,
    expectedRevision: allowGuests.expectedRevision + 1 } as const;
  const invite = await control(administratorToken, makeInvite);
  assert.equal(invite.status, 201);
  assert.match((await invite.json()).inviteLink, /#grant=/);
  assert.equal((await control(administratorToken, makeInvite)).status, 204);
  assert.equal((await pool.query("select 1 from integration_grants where room_id=$1", [roomId])).rowCount, 1);
  const screenshot = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).png().toBuffer();
  const upload = await uploadImage(api, pagePath, administratorToken, 1, screenshot);
  assert.equal(upload.status, 201);
  const { images: [image] } = await upload.json() as ImageReceipt;
  assert.equal((await apiRequest(api, image!.url, "HEAD")).status, 404);
  assert.equal((await apiRequest(api, image!.url, "HEAD", undefined, administratorToken)).status, 200);
  const modelPath = `${pagePath}/admin/scene-versions`;
  const privateArchive = roomScenePackage("Custom proposal");
  const proposal = await uploadScene(api, modelPath, administratorToken, "v2", privateArchive);
  assert.equal(proposal.status, 201);
  const privateVersion = await proposal.json() as RoomSceneVersion;
  assert.equal(privateVersion.status, "pending-approval");
  assert.equal(privateVersion.archiveSha256, createHash("sha256").update(privateArchive).digest("hex"));
  const libraryResponse = await apiRequest(api, modelPath, "GET", undefined, ownerToken);
  const library = await libraryResponse.json() as RoomSceneLibrary;
  assert.equal(library.uploadAllowed, true);
  assert.deepEqual(library.items, [privateVersion]);
  assert.equal(library.binding.restriction, null);
  assert.deepEqual(library.catalog, []);
  const bindCommand = {
    expectedRevision: library.binding.revision, expectedActive: library.binding.active,
    target: { source: "library", archiveSha256: privateVersion.archiveSha256 }
  };
  const bind = (at: ApiProcess, token = ownerToken) => apiRequest(at, `${pagePath}/admin/scene-binding`, "PATCH", bindCommand, token);
  const refused = await bind(api, administratorToken);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "room_scene_approval_required" });
  assert.equal((await pool.query("select version_id from integration_private_versions where tenant_id=$1", [tenant])).rowCount, 1);
  assert.equal((await pool.query("select version_id from integration_private_room_versions where room_id=$1", [roomId])).rows[0]?.version_id,
    scene.bundleVersionId);
  const pending = await issuedCode(administrator, { assignmentId });
  const revoked = await control(ownerToken, { type: "revoke-administrator", target: assignmentId, expectedRevision: 1 });
  assert.equal(revoked.status, 204);
  assert.equal((await exchange(pending)).status, 404);
  assert.equal((await readAdmin(administratorToken)).status, 404);
  assert.equal((await pluginLibrary(administratorToken)).status, 401);
  assert.equal((await control(administratorToken, makeInvite)).status, 404);
  assert.equal((await patch(administratorToken, { expectedRevision: 2, description: "Denied" })).status, 404);
  assert.equal((await apiRequest(api, `${pagePath}/page`, "GET", undefined, administratorToken)).status, 404);
  assert.equal((await apiRequest(api, image!.url, "GET", undefined, administratorToken)).status, 404);
  assert.equal((await uploadImage(api, pagePath, administratorToken, 2, screenshot)).status, 404);
  assert.equal((await uploadScene(api, modelPath, administratorToken, "v3", roomScenePackage("Revoked"))).status, 404);
  assert.equal((await apiRequest(api, modelPath, "GET", undefined, administratorToken)).status, 404);

  const replacement = await assign(2);
  assert.notEqual(replacement, assignmentId);
  assert.equal((await exchange(pending)).status, 404);
  assert.equal((await readAdmin(administratorToken)).status, 404);
  assert.equal((await issue(administrator, { assignmentId })).status, 404);
  const expired = await issuedCode(administrator, { assignmentId: replacement });
  await pool.query("update managed_room_page_credentials set expires_at=now()-interval '1 second' where credential_hash=$1",
    [createHash("sha256").update(expired).digest("hex")]);
  assert.equal((await exchange(expired)).status, 404);
  assert.equal((await readAdmin(ownerToken)).status, 200);
  const keyResponse = await apiRequest(api, `${pagePath}/admin/read-keys`, "POST",
    { scopes: ["page:read", "monitor:read"], expiresInSeconds: 60 }, ownerToken);
  assert.equal(keyResponse.status, 201);
  const external = (await keyResponse.json() as IssuedRoomReadKey).token;
  assert.equal((await apiRequest(api, `${pagePath}/page`, "GET", undefined, external)).status, 404);
  const monitoring = await apiRequest(api, `${pagePath}/monitor`, "GET", undefined, external);
  assert.equal(monitoring.status, 200);
  assert.equal((await monitoring.json() as RoomMonitor).configuration.sceneVersion, scene.bundleVersionId);

  const s3 = await startPrivateSceneStoreFixture();
  t.after(() => s3.close());
  const assetOrigin = "https://assets.example.test";
  const approvedEnv = { ...portalEnv, ...s3.env, VRATA_PRIVATE_ASSET_ORIGIN: assetOrigin };
  const release = { ...approval, roomId, version: privateVersion.version, archiveSha256: privateVersion.archiveSha256 };
  const wrongDigest = await start({ ...approvedEnv, VRATA_PRIVATE_SCENE_APPROVAL: JSON.stringify({ ...release, archiveSha256: "d".repeat(64) }) });
  assert.equal((await bind(wrongDigest)).status, 403);
  const otherRoom = await start({ ...approvedEnv, VRATA_PRIVATE_SCENE_APPROVAL: JSON.stringify({ ...release, roomId: randomUUID() }) });
  assert.equal((await bind(otherRoom)).status, 403);
  const approved = await start({ ...approvedEnv, VRATA_PRIVATE_SCENE_APPROVAL: JSON.stringify(release) });
  const readLibrary = async () => await (await apiRequest(approved, modelPath, "GET", undefined, ownerToken)).json() as RoomSceneLibrary;
  assert.equal((await readLibrary()).items[0]?.status, "approved");
  assert.equal((await bind(approved, administratorToken)).status, 404);
  assert.equal(s3.files.size, 0);
  // An unavailable or damaged private object must leave the published version intact.
  const model = readRoomSceneFile(privateArchive, "scene.glb")!;
  const modelKey = `/private-fixture/private-scenes/${tenant}/${createHash("sha256").update(model).digest("hex")}`;
  s3.files.set(modelKey, Buffer.alloc(model.length));
  assert.equal((await bind(approved)).status, 503);
  assert.equal((await storage.getRoom(roomId))?.managed?.publishedVersionId, scene.bundleVersionId);
  s3.files.delete(modelKey);
  const bound = await bind(approved);
  assert.equal(bound.status, 200, approved.logs());
  assert.notEqual((await bound.json() as RoomSceneBinding).revision, library.binding.revision);
  assert.equal((await readLibrary()).items[0]?.status, "connected");
  assert.equal((await bind(approved)).status, 409);
  assert.deepEqual(s3.files.get(modelKey), model);
  assert.equal((await fetch(s3.origin + modelKey)).status, 403);
  assert.equal((await fetch(`${s3.origin}/public-fixture${modelKey.slice("/private-fixture".length)}`)).status, 404);
  for (const id of [roomId, randomUUID()]) {
    assert.equal((await apiRequest(approved, `/api/rooms/${id}/scene-files/${privateVersion.archiveSha256}/scene.glb`,
      "GET", undefined, ownerToken)).status, 404);
  }
  await pool.query("update integration_rooms set access_until=now()-interval '1 second' where room_id=$1", [roomId]);
  const expiredAdmin = await readAdmin(ownerToken);
  assert.equal(expiredAdmin.status, 200);
  const expiredCapabilities = (await expiredAdmin.json()).capabilities as string[];
  assert.equal(expiredCapabilities.includes("monitor:read"), true);
  assert.equal(expiredCapabilities.includes("plugins:write"), false);
  assert.equal((await apiRequest(api, `${pagePath}/monitor`, "GET", undefined, ownerToken)).status, 200);
  assert.equal((await pluginLibrary(ownerToken)).status, 403);
  await pool.query("update integration_rooms set access_until=now()+interval '1 hour' where room_id=$1", [roomId]);
  const grant = await call("grants", owner, { role: "host", purpose: "visit", subject: owner });
  assert.equal(grant.status, 201);
  const { grantId, entryUrl } = await grant.json();
  const code = new URLSearchParams(new URL(entryUrl).hash.slice(1)).get("grant");
  const admitted = await apiRequest(approved, "/api/room-grants/exchange", "POST", { roomId, code, displayName: "Owner" });
  assert.equal(admitted.status, 200);
  const { sessionToken } = await admitted.json();
  const descriptor = await apiRequest(approved, `/api/rooms/${roomId}/delivery-descriptor`, "POST", undefined, sessionToken);
  assert.equal(descriptor.status, 200);
  const modelUrl = new URL("scene.glb", (await descriptor.json()).baseUrl);
  assert.equal(modelUrl.origin, assetOrigin);
  const getModel = () => new Promise<{ status: number | undefined; bytes: Buffer }>((resolve, reject) => {
    getHttp(new URL(modelUrl.pathname, approved.baseUrl), { headers: { host: modelUrl.host, origin }, signal: AbortSignal.timeout(10_000) },
      async response => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of response) chunks.push(chunk);
          resolve({ status: response.statusCode, bytes: Buffer.concat(chunks) });
        } catch (error) { reject(error); }
      }).once("error", reject);
  });
  assert.deepEqual(await getModel(), { status: 200, bytes: model });
  assert.equal((await call(`grants/${grantId}/revoke`, owner, {})).status, 200);
  assert.equal((await getModel()).status, 403);
  const closed = await call("close", owner, { expectedRevision: allowGuests.expectedRevision + 1 });
  assert.equal(closed.status, 200, api.logs());
  assert.equal((await readAdmin(ownerToken)).status, 404);
  assert.equal((await apiRequest(api, image!.url, "HEAD", undefined, ownerToken)).status, 404);
  assert.equal((await issue(owner)).status, 404);
  assert.equal((await apiRequest(api, `${pagePath}/monitor`, "GET", undefined, external)).status, 401);
  assert.equal((await pool.query("select 1 from room_read_keys where room_id=$1", [roomId])).rowCount, 0);
});

test("operator assigns a standard room owner once; room pages use the same administrator generations", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 240_000
}, async t => {
  const { pool, storage, start } = await postgresFixture(t);
  const api = await start();
  await storage.identityProtocol.raise(2);
  const roomId = "standard-owner-room";
  await create(api, roomId, { pageVisibility: "public" });
  const replica = await start();
  const adminHeaders = { "x-vrata-admin-token": adminToken };
  const path = `/api/rooms/${roomId}`;
  const stateTokens = createRoomSessionV2Codec(secret);
  const identities = createRoomIdentityCodec(secret);
  const invited = async (role: "member" | "host", displayName: string, id = roomId) => {
    const response = await apiRequest(api, `/api/rooms/${id}/invites`, "POST", { role }, undefined, adminHeaders);
    assert.equal(response.status, 201);
    const { inviteLink } = await response.json() as { inviteLink: string };
    const inviteTokenHash = createHmac("sha256", secret).update(new URL(inviteLink).searchParams.get("invite")!).digest("base64url");
    return storage.roomIdentities.admit({ tenantId, roomId: id, displayName, inviteTokenHash });
  };
  const guest = await storage.roomIdentities.admit({ tenantId, roomId, displayName: "First guest" });
  const candidates = await Promise.all([invited("member", "One"), invited("member", "Two")]);
  const ownerRequest = (id: string, participantId: string, expectedRevision: number, at = api, token?: string) =>
    apiRequest(at, `/api/rooms/${id}/owner/assign-first`, "POST", { participantId, expectedRevision }, token, token ? undefined : adminHeaders);
  const exchange = (identity: Parameters<typeof identities.sign>[0]) =>
    apiRequest(api, `/api/v1/rooms/${roomId}/page-session`, "POST", { identityCredential: identities.sign(identity) });
  const pageSession = async (identity: Parameters<typeof identities.sign>[0]) => {
    const response = await exchange(identity);
    assert.equal(response.status, 201);
    return (await response.json() as { token: string }).token;
  };
  const adminPage = (token: string) => apiRequest(replica, `/api/v1/rooms/${roomId}/admin`, "GET", undefined, token);
  const roster = `${path}/administrators`;

  const metadata = await apiRequest(api, path, "GET", undefined, undefined, adminHeaders);
  assert.equal((await metadata.json()).ownerAssignmentRevision, 0);
  assert.equal((await ownerRequest(roomId, guest.participantId, 0)).status, 403);
  assert.equal((await exchange(guest)).status, 404);
  const viewerBeforeClaim = await pageSession(candidates[0]!);
  await create(api, "other-owner-room");
  const foreign = await invited("member", "Other room", "other-owner-room");
  assert.equal((await ownerRequest(roomId, foreign.participantId, 0)).status, 403);
  const demoVisitor = await invited("member", "Demo visitor", "demo-room");
  assert.equal((await ownerRequest("demo-room", demoVisitor.participantId, 0)).status, 403);
  const personal = await storage.createPersonalOwnedRoom({ tenantId, templateId: "personal-workspace-basic", name: "Workspace", displayName: "Owner" });
  assert.equal((await ownerRequest(personal.room.roomId, personal.identity.participantId, 1)).status, 403);
  const managedTenant = "pt_01JABCDEFGHJKMNPQRSTVWXYZ1";
  await storage.upsertIntegrationTenant({ tenantId: managedTenant, managedBy: "page-test-portal", displayName: "Portal tenant" });
  await storage.createAdministrativeRoom({ roomId: "managed-owner-room", name: "Managed", tenantId: managedTenant, templateId: "meeting-room-basic" });
  assert.equal((await ownerRequest("managed-owner-room", foreign.participantId, 0)).status, 403);

  const claims = await Promise.all(candidates.map((person, i) => ownerRequest(roomId, person.participantId, 0, i === 0 ? api : replica)));
  assert.deepEqual(claims.map(result => result.status).sort(), [201, 409]);
  const winnerIndex = claims.findIndex(result => result.status === 201);
  const owner = candidates[winnerIndex]!, delegate = candidates[1 - winnerIndex]!;
  const ownerToken = stateTokens.sign(owner);
  assert.deepEqual(await claims[winnerIndex]!.json(), { ownerParticipantId: owner.participantId, revision: 1, changed: true });
  assert.deepEqual(await (await ownerRequest(roomId, owner.participantId, 1)).json(),
    { ownerParticipantId: owner.participantId, revision: 1, changed: false });
  assert.equal((await ownerRequest(roomId, owner.participantId, 0)).status, 409);
  assert.equal((await ownerRequest(roomId, delegate.participantId, 1)).status, 409);
  const admission = (identity: typeof owner) => apiRequest(api, "/api/tokens/state", "POST", {
    identityProtocolVersion: 2, roomId, identityCredential: identities.sign(identity)
  });
  const ownerAdmission = await admission(owner), delegateAdmission = await admission(delegate);
  assert.equal(ownerAdmission.status, 200); assert.equal(delegateAdmission.status, 200);
  assert.deepEqual(await ownerAdmission.json().then(body => [body.isOwner, body.isRoomPageOwner]), [false, true]);
  assert.deepEqual(await delegateAdmission.json().then(body => [body.isOwner, body.isRoomPageOwner]), [false, false]);
  const ownerProjection = await apiRequest(api, `${path}/session-control`, "GET", undefined, ownerToken);
  const delegateProjection = await apiRequest(api, `${path}/session-control`, "GET", undefined, stateTokens.sign(delegate));
  assert.equal(ownerProjection.status, 200); assert.equal(delegateProjection.status, 200);
  assert.deepEqual(await ownerProjection.json().then(body => [body.participant.isOwner, body.participant.isRoomPageOwner]), [false, true]);
  assert.deepEqual(await delegateProjection.json().then(body => [body.participant.isOwner, body.participant.isRoomPageOwner]), [false, false]);
  assert.equal((await adminPage(viewerBeforeClaim)).status, 404);
  const ownerPageToken = await pageSession(owner);
  const expectedAdmin = (role: string, pageSettings = settings("public", 1)) => adminView(roomId, role, pageSettings, ["public", "authenticated"]);
  const initialControls = await assertAdminView(await adminPage(ownerPageToken), expectedAdmin("owner"));
  assert.equal(initialControls.capabilities.directGuest, true);
  assert.ok(!initialControls.capabilities.sessionActions.includes("transfer-owner"));

  const host = await invited("host", "Meeting host");
  assert.equal((await storage.roomIdentities.resolve(host))?.role, "host", "owner assignment preserves initial host admission");
  assert.equal((await ownerRequest(roomId, host.participantId, 2, api, stateTokens.sign(host))).status, 403);
  const hostPageToken = await pageSession(host);
  assert.equal((await adminPage(hostPageToken)).status, 404);
  const save = (token: string, body: unknown, target = api, headers?: Record<string, string>, id = roomId) =>
    apiRequest(target, `/api/v1/rooms/${id}/admin/page`, "PATCH", body, token, headers);
  const description = "Agenda <draft>\nBring your notes 📝";
  const change = { expectedRevision: 1, description };
  assert.equal((await save(hostPageToken, change)).status, 404);
  assert.equal((await save(ownerToken, change)).status, 404);
  assert.equal((await save(ownerPageToken, change, api, undefined, "other-owner-room")).status, 404);
  assert.equal((await save(ownerPageToken, change, api, { origin, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await save(ownerPageToken, { ...change, sceneBundleUrl: "private-scene" })).status, 400);
  assert.equal((await save(ownerPageToken, { expectedRevision: 1, description: "a".repeat(1001) })).status, 400);
  const firstWrites = await Promise.all([save(ownerPageToken, change), save(ownerPageToken, change, replica)]);
  assert.deepEqual(firstWrites.map(result => result.status).sort(), [200, 409], "one revision is writable across replicas");
  assert.deepEqual(await firstWrites.find(result => result.ok)!.json(), settings("public", 2, description));
  assert.deepEqual(await page(replica, roomId), { status: 200, body: { ...publishedPage(roomId).body, description } });
  for (const identity of [guest, host]) {
    assert.equal((await apiRequest(api, roster, "GET", undefined, stateTokens.sign(identity))).status, 403);
  }
  assert.equal((await apiRequest(api, `${path}/owner/transfer`, "POST", { participantId: delegate.participantId, expectedRevision: 2 }, ownerToken)).status, 400);
  assert.equal((await apiRequest(api, `${path}/invites`, "POST", { role: "guest" }, ownerToken)).status, 403);
  assert.equal((await storage.roomIdentities.resolve(owner))?.isOwner, false, "owner has no personal-workspace privileges");

  const assign = (revision: number) => apiRequest(api, roster, "POST", { participantId: delegate.participantId, expectedRevision: revision }, ownerToken);
  const assigned = await assign(0);
  assert.equal(assigned.status, 201);
  const first = await assigned.json() as { revision: number; assignment: { assignmentId: string } };
  assert.equal(first.revision, 1);
  assert.deepEqual(await (await admission(delegate)).json().then(body => [body.isRoomPageAdministrator, body.isRoomAdministrator]), [true, undefined]);
  assert.deepEqual(await (await apiRequest(replica, `${path}/session-control`, "GET", undefined, stateTokens.sign(delegate)))
    .json().then(body => [body.participant.isRoomPageAdministrator, body.participant.isRoomAdministrator]), [true, undefined]);
  const meetingView = async (target: ApiProcess, viewer = host) => {
    const response = await apiRequest(target, `${path}/session-control`, "GET", undefined, stateTokens.sign(viewer));
    assert.equal(response.status, 200, await response.clone().text());
    const view = await response.json();
    assert.equal(view.removeProtectedParticipantIds, undefined, "older clients must retain meeting-role controls");
    return view;
  };
  const protectedIds = [owner.participantId, delegate.participantId].sort();
  assert.deepEqual((await meetingView(replica)).removeOnlyProtectedParticipantIds.sort(), protectedIds);
  assert.equal((await meetingView(replica, delegate)).removeOnlyProtectedParticipantIds, undefined);
  await pool.query(`alter table room_page_presence rename to unavailable_page_presence;
    create view room_page_presence as select null::text as room_id`);
  try {
    const heartbeat = await apiRequest(api, `${path}/presence/${owner.participantId}`, "PUT",
      { displayName: owner.displayName }, ownerToken);
    assert.equal(heartbeat.status, 200);
    const localPresence = await apiRequest(api, `${path}/presence`, "GET", undefined, stateTokens.sign(host));
    assert.equal(localPresence.status, 200);
    assert.ok((await localPresence.json()).items.some((item: { participantId: string }) => item.participantId === owner.participantId));
    for (const target of [api, replica]) {
      assert.deepEqual((await meetingView(target)).removeOnlyProtectedParticipantIds.sort(), protectedIds);
    }
  } finally {
    await pool.query("drop view room_page_presence; alter table unavailable_page_presence rename to room_page_presence");
  }
  const delegatedSession = await pageSession(delegate);
  await assertAdminView(await adminPage(delegatedSession), expectedAdmin("administrator", settings("public", 2, description)));
  const currentAuthority = await storage.roomIdentities.authority({ tenantId, roomId });
  await assert.rejects(storage.roomIdentities.transition({ tenantId, roomId }, {
    actorType: "room-session", proof: host, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60
  }, currentAuthority!.revision, { type: "remove", targetParticipantId: delegate.participantId }), { code: "identity_forbidden" });
  assert.equal((await adminPage(delegatedSession)).status, 200);
  const listContains = async (target: ApiProcess, suffix: string, headers?: Record<string, string>) => {
    const response = await apiRequest(target, suffix, "GET", undefined, undefined, headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { items } = await response.json() as { items: { roomId: string }[] };
    return items.some(item => item.roomId === roomId);
  };
  assert.equal(await listContains(api, "/api/rooms?previous=public"), true);
  const selector = "/api/rooms/other-owner-room/spaces";
  const selectorAccess = { authorization: `Bearer ${stateTokens.sign(foreign)}` };
  assert.equal(await listContains(api, selector, selectorAccess), true);
  const closedPage = await save(delegatedSession, { expectedRevision: 2, visibility: "authenticated", showNames: true });
  assert.equal(closedPage.status, 200);
  assert.deepEqual(await closedPage.json(), { ...settings("authenticated", 3, description), showNames: true });
  assert.deepEqual(await page(replica, roomId, "GET", "?previous=public"), denied);
  assert.deepEqual(await page(replica, roomId, "HEAD"), hiddenHead);
  assert.equal(await listContains(replica, "/api/rooms?previous=public"), false);
  assert.equal(await listContains(replica, selector, selectorAccess), false);
  assert.equal(await listContains(replica, "/api/rooms", adminHeaders), true);
  assert.equal((await save(ownerPageToken, { expectedRevision: 2, visibility: "public" })).status, 409);
  assert.equal((await apiRequest(replica, `/api/v1/rooms/${roomId}/page`, "GET", undefined, ownerPageToken)).status, 200);
  const delegateToken = stateTokens.sign(delegate);
  assert.equal((await apiRequest(api, roster, "GET", undefined, delegateToken)).status, 403);
  assert.equal((await apiRequest(api, `${path}/invites`, "POST", { role: "guest" }, delegateToken)).status, 403);
  const revoked = await apiRequest(api, `${roster}/${first.assignment.assignmentId}/revoke`, "POST", { expectedRevision: 1 }, ownerToken);
  assert.equal(revoked.status, 200);
  assert.equal((await adminPage(delegatedSession)).status, 404);
  assert.equal((await save(delegatedSession, { expectedRevision: 3, visibility: "public" })).status, 404);
  const again = await assign(2);
  assert.equal(again.status, 201);
  assert.notEqual((await again.json()).assignment.assignmentId, first.assignment.assignmentId);
  assert.equal((await adminPage(delegatedSession)).status, 404);
  assert.equal((await adminPage(await pageSession(delegate))).status, 200);
  assert.equal((await storage.roomIdentities.authority({ tenantId, roomId }))?.ownerIdentityId, owner.identityId);
  const recovery = await apiRequest(api, `${path}/identity-recovery`, "POST",
    { participantId: owner.participantId, role: "owner" }, undefined, adminHeaders);
  assert.equal(recovery.status, 201);
  const { recoveryCredential } = await recovery.json();
  const recovered = await apiRequest(replica, `/api/v1/rooms/${roomId}/page-session`, "POST", { recoveryCredential });
  assert.equal(recovered.status, 200);
  const sessionFromRecovery = await apiRequest(replica, `/api/v1/rooms/${roomId}/page-session`, "POST", await recovered.json());
  assert.equal(sessionFromRecovery.status, 201);
  assert.equal((await adminPage((await sessionFromRecovery.json()).token)).status, 200);
  assert.equal((await adminPage(ownerPageToken)).status, 404);
  const scope = { tenantId, roomId };
  const beforeTransfer = await storage.roomIdentities.authority(scope);
  assert.equal(beforeTransfer?.hostIdentityId, host.identityId);
  const changeWithControlContention = async (id: string, token: string, change: (holder: PoolClient) => Promise<unknown>) => {
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from rooms where tenant_id=$1 and room_id=$2 for update", [tenantId, id]);
      await change(holder);
      const busy = await fetch(`${replica.baseUrl}/api/rooms/${id}/session-control`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4000)
      });
      assert.equal(busy.status, 503, "the poll must yield without waiting for the authority mutation");
      assert.equal((await busy.json()).error, "identity_authority_unavailable");
      await holder.query("commit");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  };
  await changeWithControlContention(roomId, stateTokens.sign(host), holder =>
    createPostgresRoomIdentities(pool, Date.now, holder).transition(scope, operator, beforeTransfer.revision,
      { type: "transfer-host", targetParticipantId: delegate.participantId }));
  const previousHost = await meetingView(replica);
  assert.equal(previousHost.authorityRevision, beforeTransfer.revision + 1);
  assert.equal(previousHost.participant.role, "member");
  assert.equal(previousHost.removeOnlyProtectedParticipantIds, undefined);
  const mediaStatus = previousHost.mediaScreenReconciliation;
  assert.ok(mediaStatus, "the fenced response still reports media synchronization");
  assert.ok(mediaStatus.state === "pending" || mediaStatus.state === "unavailable");
  assert.deepEqual(mediaStatus.desiredVersion, {
    authorityRevision: previousHost.authorityRevision,
    roomActive: true
  });
  assert.equal(mediaStatus.observedAtMs, null);
  assert.equal(mediaStatus.nativeRoom, "unknown");
  assert.deepEqual((await meetingView(replica, delegate)).removeOnlyProtectedParticipantIds, [owner.participantId]);

  const otherRoom = { tenantId, roomId: foreign.roomId };
  const firstDelegate = await invited("member", "First administrator", otherRoom.roomId);
  const otherOwner = await storage.roomIdentities.assignFirstOwner(otherRoom, operator, foreign.participantId, 0);
  await storage.roomIdentities.transition(otherRoom, operator, otherOwner.revision, { type: "transfer-host", targetParticipantId: foreign.participantId });
  const ownerHostToken = stateTokens.sign(foreign);
  const readOwnerHost = async () => {
    const response = await apiRequest(replica, `/api/rooms/${otherRoom.roomId}/session-control`, "GET", undefined, ownerHostToken);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  assert.equal((await readOwnerHost()).removeOnlyProtectedParticipantIds, undefined);
  await changeWithControlContention(otherRoom.roomId, ownerHostToken, holder =>
    createPostgresRoomAdministrators(pool, Date.now, holder).execute({
      actorType: "room-session", proof: foreign, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60
    }, { type: "assign", participantId: firstDelegate.participantId, expectedRevision: 0 }));
  const withFirstDelegate = await readOwnerHost();
  assert.deepEqual(withFirstDelegate.removeOnlyProtectedParticipantIds, [firstDelegate.participantId]);
});

test("v2 session-control yields when its initial read is locked or the request pool is full", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { pool, storage, start } = await postgresFixture(t);
  const internalToken = "room-page-test-internal";
  const api = await start({ VRATA_INTERNAL_SERVICE_TOKEN: internalToken });
  await storage.identityProtocol.raise(2);
  const roomId = "room-poll-pool-busy";
  await create(api, roomId);
  const host = await storage.roomIdentities.admit({ tenantId, roomId, displayName: "Meeting host" });
  const session = createRoomSessionV2Codec(secret).sign(host);
  const poll = () => apiRequest(api, `/api/rooms/${roomId}/session-control`, "GET", undefined, session);
  const assertPollUnavailable = async () => {
    const busy = await poll();
    assert.equal(busy.status, 503);
    assert.deepEqual(await busy.json(), { error: "identity_authority_unavailable", reason: "identity_authority_unavailable" });
  };
  assert.equal((await poll()).status, 200);

  const blocker = await pool.connect();
  let pending: Promise<PromiseSettledResult<Response>[]> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("lock table room_identity_authority_v2 in access exclusive mode");
    // The pool still has free connections, but a normal SELECT must wait for this table lock.
    await assertPollUnavailable();
    // Both pools use the driver's default size. Hold all API connections in normal policy reads.
    const capacity = pool.options.max;
    pending = Promise.allSettled(Array.from({ length: capacity }, () => apiRequest(api,
      `/api/internal/identity-policy?roomId=${roomId}`, "GET", undefined, undefined,
      { "x-vrata-internal-token": internalToken })));
    await until(async () => {
      const result = await pool.query(`select count(*)::int as waiting from pg_locks
        where relation='room_identity_authority_v2'::regclass and mode='AccessShareLock' and not granted`);
      return result.rows[0].waiting === capacity;
    }, "policy reads occupy every API connection");
    await assertPollUnavailable();
  } finally {
    await blocker.query("rollback");
    blocker.release();
    for (const result of await pending ?? []) {
      assert.equal(result.status, "fulfilled");
      assert.equal(result.value.status, 200);
      await result.value.json();
    }
  }
  assert.equal((await poll()).status, 200);
});

test("standalone page sessions verify scope, viewer and manager rights and never enter a meeting", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 240_000
}, async t => {
  const { pool, storage, start } = await postgresFixture(t);
  // The final assertion distinguishes page-session removal from the separate presence-expiry behavior.
  const api = await start({ PRESENCE_TTL_MS: "600000" });
  const codec = createRoomIdentityCodec(secret);
  const paths = (id: string) => `/api/v1/rooms/${id}`;
  const exchange = (id: string, identityCredential: string, headers?: Record<string, string>) =>
    apiRequest(api, `${paths(id)}/page-session`, "POST", { identityCredential }, undefined, headers);
  const read = (id: string, resource: "page" | "admin", token?: string, method = "GET") =>
    apiRequest(api, `${paths(id)}/${resource}`, method, undefined, token);
  const signOut = (id: string, token: string, headers?: Record<string, string>, replica = api) =>
    apiRequest(replica, `${paths(id)}/page-session`, "DELETE", undefined, token, headers);
  const issue = async (id: string, proof: string, headers?: Record<string, string>) => {
    const response = await exchange(id, proof, headers);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const issued = await response.json() as { token: string; expiresAt: string };
    assert.deepEqual(Object.keys(issued).sort(), ["expiresAt", "token"]);
    assert.match(issued.token, /^rp1\./);
    return issued;
  };
  await create(api, "other-closed-card", { pageVisibility: "authenticated", visibility: "unlisted" });
  assert.equal((await exchange("other-closed-card", "ri2.missing")).status, 404, "identity v1 only has anonymous cards");
  await storage.identityProtocol.raise(2);
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({
    tenantId, templateId: "personal-workspace-basic", name: "Team workspace", displayName: "Owner"
  });
  const { roomId } = room;
  const ownerProof = codec.sign(owner);
  const ownerStateToken = createRoomSessionV2Codec(secret).sign(owner);
  const roomPath = `/api/rooms/${roomId}`;
  // Personal-room bootstrap predates page settings; use the stored authenticated policy for this fixture.
  await pool.query("insert into room_page_settings (room_id, visibility, description) values ($1,'authenticated','Members only')", [roomId]);
  const inviteResponse = await apiRequest(api, `${roomPath}/invites`, "POST", { role: "member" }, ownerStateToken);
  assert.equal(inviteResponse.status, 201);
  const { inviteLink } = await inviteResponse.json() as { inviteLink: string };
  const inviteToken = new URL(inviteLink).searchParams.get("invite")!;
  const viewer = await storage.roomIdentities.admit({
    tenantId, roomId, displayName: "Invited viewer",
    inviteTokenHash: createHmac("sha256", secret).update(inviteToken).digest("base64url")
  });
  const guest = await storage.roomIdentities.create({ tenantId, roomId,
    displayName: "Anonymous guest", baseRole: "guest", provenance: { kind: "guest" } });
  const ownerActor = { actorType: "room-session", proof: owner, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 } as const;
  const assign = (expectedRevision: number) => storage.roomAdministrators.execute(ownerActor, {
    type: "assign", participantId: viewer.participantId, expectedRevision
  });
  const originalAuthority = await storage.roomIdentities.authority(room);
  assert.ok(originalAuthority);
  await storage.roomIdentities.transition(room, ownerActor, originalAuthority.revision, { type: "transfer-host", targetParticipantId: viewer.participantId });
  const runtime = async (resource: string, method = "GET", body?: unknown) => {
    const response = await apiRequest(api, `${roomPath}/${resource}`, method, body, ownerStateToken);
    assert.equal(response.status, 200);
    return response.json();
  };
  await runtime(`presence/${owner.participantId}`, "PUT", { displayName: "Owner", mode: "desktop" });
  const runtimeBefore = await Promise.all([runtime("session-control"), runtime("presence")]);
  // No view or exchange may mutate admission, invitation or authority rows.
  const database = async () => (await pool.query(`select
    (select jsonb_agg(i order by i.identity_id) from room_identities_v2 i where i.room_id=$1) as identities,
    (select jsonb_agg(i order by i.invite_id) from room_invites i where i.room_id=$1) as invites,
    (select to_jsonb(a) from room_identity_authority_v2 a where a.room_id=$1) as authority,
    (select r.session_control from rooms r where r.room_id=$1) as "sessionControl"`, [roomId])).rows[0];
  const before = await database();

  const viewerProof = codec.sign(viewer);
  for (const [id, proof] of [
    [roomId, codec.sign(guest)], [roomId, ownerStateToken], [roomId, owner.participantId],
    [roomId, codec.sign(owner, { nowSeconds: 100, lifetimeSeconds: 1 })],
    [roomId, codec.sign({ ...owner, tenantId: "different-tenant" })], ["other-closed-card", ownerProof]
  ] as const) assert.equal((await exchange(id, proof)).status, 404);
  assert.equal((await exchange(roomId, ownerProof, { origin: "https://foreign.example.test", "x-forwarded-host": "foreign.example.test" })).status, 403);
  assert.equal((await exchange(roomId, ownerProof, { origin, "sec-fetch-site": "cross-site" })).status, 403);
  const shortCredential = codec.sign(owner, { lifetimeSeconds: 30 });
  const shortProof = codec.verify(shortCredential, room)!;
  const [short, ownerSession, viewerSession] = await Promise.all([
    issue(roomId, shortCredential),
    issue(roomId, ownerProof, { origin, "sec-fetch-site": "same-origin" }),
    issue(roomId, viewerProof)
  ]);
  assert.equal(Date.parse(short.expiresAt), shortProof.expiresAtSeconds * 1000);
  assert.deepEqual(await page(api, roomId), denied);
  assert.equal((await read(roomId, "page", viewerSession.token, "HEAD")).status, 200);
  const card = await read(roomId, "page", viewerSession.token);
  assert.equal(card.status, 200);
  assert.deepEqual(await card.json(), {
    name: "Team workspace", description: "Members only", status: "restricted", joinUrl: `/rooms/${roomId}`, images: []
  });
  await assertAdminView(await read(roomId, "admin", ownerSession.token),
    adminView("Team workspace", "owner", settings("authenticated", 1, "Members only")));
  assert.equal((await read(roomId, "admin", viewerSession.token)).status, 404, "meeting host is not a room manager");
  assert.equal((await read(roomId, "admin", ownerStateToken)).status, 404);
  assert.equal((await apiRequest(api, `${paths(roomId)}/admin`, "GET", undefined, undefined, { "x-vrata-admin-token": adminToken })).status, 404);
  assert.equal((await read("other-closed-card", "page", ownerSession.token)).status, 404);
  assert.equal((await signOut("other-closed-card", ownerSession.token)).status, 204);
  assert.equal((await signOut(roomId, ownerSession.token, { origin: "https://foreign.example.test" })).status, 403);
  assert.equal((await apiRequest(api, `${roomPath}/presence`, "GET", undefined, ownerSession.token)).ok, false);
  assert.equal((await exchange(roomId, ownerSession.token)).status, 404);

  // Logout on another API replica takes effect on the original without logging the owner out of VR.
  const replica = await start();
  assert.equal((await apiRequest(replica, `${paths(roomId)}/admin`, "GET", undefined, ownerSession.token)).status, 200);
  assert.equal((await signOut(roomId, ownerSession.token, undefined, replica)).status, 204);
  assert.equal((await signOut(roomId, ownerSession.token)).status, 204);
  assert.equal((await read(roomId, "admin", ownerSession.token)).status, 404);
  await pool.query("update room_page_sessions set expires_at_seconds=1 where token_hash=$1",
    [createHash("sha256").update(short.token).digest("hex")]);
  assert.equal((await read(roomId, "admin", short.token)).status, 404);
  assert.equal((await read(roomId, "page", short.token, "HEAD")).status, 404);
  assert.deepEqual(await database(), before);
  assert.deepEqual(await Promise.all([runtime("session-control"), runtime("presence")]), runtimeBefore,
    "page sessions must not change session control or live VR presence");

  const assigned = await assign(0);
  assert.equal(assigned.type, "assign");
  const administrator = await issue(roomId, viewerProof);
  await assertAdminView(await read(roomId, "admin", administrator.token),
    adminView("Team workspace", "administrator", settings("authenticated", 1, "Members only")));
  assert.equal((await read(roomId, "admin", viewerSession.token)).status, 404, "a viewer session cannot gain management");
  await storage.roomAdministrators.execute(ownerActor, { type: "revoke", assignmentId: assigned.assignment.assignmentId, expectedRevision: 1 });
  assert.equal((await read(roomId, "admin", administrator.token)).status, 404);
  assert.equal((await read(roomId, "page", administrator.token)).status, 404);
  const reassigned = await assign(2);
  assert.equal(reassigned.type, "assign");
  assert.notEqual(reassigned.assignment.assignmentId, assigned.assignment.assignmentId);
  assert.equal((await read(roomId, "admin", administrator.token)).status, 404, "a new assignment cannot revive an earlier page session");
  const newSession = await issue(roomId, viewerProof);
  assert.equal((await read(roomId, "admin", newSession.token)).status, 200);
  await storage.roomIdentities.revoke(room, viewer.identityId, viewer.authEpoch);
  assert.equal((await read(roomId, "page", viewerSession.token)).status, 404);
  assert.equal((await read(roomId, "admin", newSession.token)).status, 404);

  const endedSession = await issue(roomId, ownerProof);
  const endedAuthority = await storage.roomIdentities.authority(room);
  await storage.roomIdentities.transition(room, { actorType: "room-session", proof: owner,
    expiresAtSeconds: Math.floor(Date.now() / 1000) + 600 }, endedAuthority!.revision, { type: "end" });
  const endedAdmin = await read(roomId, "admin", endedSession.token);
  assert.equal(endedAdmin.status, 200);
  const endedCapabilities = (await endedAdmin.json()).capabilities as string[];
  assert.equal(endedCapabilities.includes("monitor:read"), true);
  assert.equal(endedCapabilities.includes("plugins:write"), false);
  assert.equal((await apiRequest(api, `${paths(roomId)}/monitor`, "GET", undefined, endedSession.token)).status, 200);
  const endedPlugins = await apiRequest(api, `${paths(roomId)}/admin/plugins/packages`, "GET", undefined, endedSession.token);
  assert.equal(endedPlugins.status, 403);
  assert.deepEqual(await endedPlugins.json(), { error: "plugin_author_forbidden" });
});

test("room page controls share settings, invitations, waiting decisions and identity transitions with VR", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { storage, start } = await postgresFixture(t);
  const api = await start();
  await storage.identityProtocol.raise(2);
  const replica = await start();
  const { room, identity: owner } = await storage.createPersonalOwnedRoom({
    tenantId, templateId: "personal-workspace-basic", name: "Controls workspace", displayName: "Owner"
  });
  const roomPath = `/api/rooms/${room.roomId}`;
  const pagePath = `/api/v1/rooms/${room.roomId}`;
  const codec = createRoomIdentityCodec(secret);
  const tokenFor = async (identity: Parameters<typeof codec.sign>[0]) => {
    const response = await apiRequest(api, `${pagePath}/page-session`, "POST", { identityCredential: codec.sign(identity) });
    assert.equal(response.status, 201);
    return (await response.json()).token as string;
  };
  const ownerPage = await tokenFor(owner);
  const view = async (token = ownerPage): Promise<RoomPageControls> => {
    const response = await apiRequest(replica, `${pagePath}/admin`, "GET", undefined, token);
    assert.equal(response.status, 200);
    return (await response.json()).roomControls;
  };
  const update = (token: string, command: RoomPageControlRequest, target = api) =>
    apiRequest(target, `${pagePath}/admin/controls`, "POST", command, token);
  const original = await view();
  assert.equal(original.capabilities.directGuest, false);
  assert.ok(original.capabilities.sessionActions.includes("transfer-owner"));
  assert.equal((await update(ownerPage, { type: "set-flag", field: "guestAllowed", value: true, expectedRevision: original.revision })).status, 403);
  const change = { type: "set-flag", field: "voice", value: !room.features.voice, expectedRevision: original.revision } as const;
  assert.deepEqual((await Promise.all([update(ownerPage, change), update(ownerPage, change, replica)])).map(item => item.status).sort(), [204, 409]);
  assert.equal((await storage.getRoom(room.roomId))?.features.voice, change.value);
  assert.equal((await apiRequest(api, "/api/v1/rooms/another-space/admin/controls", "POST", change, ownerPage)).status, 404);
  const invitation = { type: "create-invite", requestId: randomUUID(), role: "member", waitingRoom: true } as const;
  const response = await update(ownerPage, invitation);
  assert.equal(response.status, 201);
  const { inviteLink } = await response.json();
  assert.equal((await update(ownerPage, invitation, replica)).status, 204);
  assert.equal((await view()).invites.length, 1);
  const inviteToken = new URL(inviteLink).searchParams.get("invite")!;
  const pending = await storage.roomIdentities.beginWaiting({ ...room, displayName: "Delegate",
    inviteTokenHash: createHmac("sha256", secret).update(inviteToken).digest("base64url"), pendingId: randomUUID(),
    secretHash: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString() });
  assert.deepEqual((await view()).waiting, [{ requestId: pending.requestId, displayName: "Delegate" }]);
  const approve = { type: "waiting-decision", target: pending.requestId, decision: "approved" } as const;
  assert.equal((await update(ownerPage, approve)).status, 204);
  assert.equal((await update(ownerPage, approve, replica)).status, 204);
  assert.equal((await update(ownerPage, { ...approve, decision: "rejected" })).status, 409);
  assert.deepEqual((await view()).waiting, []);
  const delegate = await storage.roomIdentities.redeemWaiting(room, pending.pendingId, pending.secretHash);
  const assign = { type: "assign-administrator", target: delegate.participantId, expectedRevision: 0 } as const;
  const viewerPage = await tokenFor(delegate);
  assert.equal((await update(viewerPage, assign)).status, 404);
  assert.equal((await update(ownerPage, assign)).status, 204);
  assert.equal((await update(ownerPage, assign)).status, 409);
  const delegated = await tokenFor(delegate);
  assert.equal((await view(delegated)).capabilities.settings, false);
  assert.equal((await update(delegated, change)).status, 403);
  const { revision } = (await view()).session!;
  const lock = { type: "session", action: "lock", expectedRevision: revision } as const;
  assert.equal((await update(delegated, lock)).status, 204);
  const runtimeToken = createRoomSessionV2Codec(secret).sign(owner);
  const runtimeControl = await apiRequest(api, `${roomPath}/session-control`, "GET", undefined, runtimeToken);
  assert.equal(runtimeControl.status, 200);
  assert.ok((await runtimeControl.json()).state.lockedAt);
  const roster = (await view()).roster!;
  const revoke = { type: "revoke-administrator", target: roster.items[0]!.assignmentId, expectedRevision: roster.revision } as const;
  assert.equal((await update(ownerPage, revoke, replica)).status, 204);
  assert.equal((await update(delegated, { ...lock, action: "unlock", expectedRevision: revision + 1 })).status, 404);
  assert.equal((await update(ownerPage, lock)).status, 409);
  const participantSession = await apiRequest(api, `${roomPath}/presence/${delegate.participantId}`, "PUT",
    { displayName: "Delegate", mode: "desktop" }, createRoomSessionV2Codec(secret).sign(delegate));
  assert.equal(participantSession.status, 200);
  assert.deepEqual((await view()).participants, [{ participantId: delegate.participantId, displayName: "Delegate" }]);
  const transfer = { type: "session", action: "transfer-owner", target: delegate.participantId, expectedRevision: revision + 1 } as const;
  assert.equal((await update(ownerPage, transfer, replica)).status, 204);
  assert.equal((await update(ownerPage, transfer)).status, 404);
  assert.equal((await view(await tokenFor(delegate))).capabilities.roster, true);
});

test("memory presence uses the configured TTL and does not recreate a departed tab", () => {
  let now = 100_000;
  const presence = createMemoryPagePresence(() => now);
  const room = "meeting";
  const flags = { showCount: true, showNames: true };
  const isCurrent = () => true;
  const read = () => presence.read(room, flags, isCurrent);
  const mark: RoomPresenceMark = { participantId: "participant-1", identityId: "identity-1", authEpoch: 1,
    connectionId: "tab:1234567890123456", displayName: "Same name", sessionDeadlineMs: now + 4 * ROOM_PRESENCE_TTL_MS };
  const second = { ...mark, connectionId: "tab:2345678901234567" };
  presence.write(room, mark, false);
  assert.equal(read().state, "unknown");
  now += ROOM_PRESENCE_TTL_MS;
  assert.equal(read().state, "fresh");
  presence.write(room, mark, false);
  presence.write(room, second, false);
  presence.write(room, { ...second, sessionDeadlineMs: now + Math.ceil(ROOM_PRESENCE_TTL_MS / 2) }, false);
  presence.write(room, mark, true);
  presence.write(room, mark, false);
  const sample = read();
  assert.equal(sample.state, "fresh");
  assert.equal(sample.count, 1);
  assert.deepEqual(sample.names, ["Same name"]);
  now += ROOM_PRESENCE_TTL_MS - 1;
  const beforeExpiry = read();
  assert.equal(beforeExpiry.state, "fresh");
  assert.equal(beforeExpiry.freshForMs, 1);
  now++;
  presence.prune();
  const empty = read();
  assert.equal(empty.state, "fresh");
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.names, []);
  const unknown = { ...mark, connectionId: "tab:unregistered-00" };
  assert.equal(presence.write(room, unknown, true), false);
  // The departed first tab no longer takes one of the sixteen active places.
  for (let i = 0; i < 16; i++) assert.equal(presence.write(room, { ...mark, connectionId: `tab:registered-${i}` }, false), true);
  assert.equal(presence.write(room, unknown, false), false);
  const cycles = "reloaded";
  const tab = (id: string) => ({ ...mark, connectionId: `tab:reloaded-${id}` });
  for (let i = 0; i < 255; i++) {
    assert.equal(presence.write(cycles, tab(String(i).padStart(4, "0")), false), true);
    assert.equal(presence.write(cycles, tab(String(i).padStart(4, "0")), true), true);
  }
  for (const id of ["0000", "0254"]) assert.equal(presence.write(cycles, tab(id), false), false, `departed ${id} stays departed`);
  assert.equal(presence.write(cycles, tab("last"), false), true, "departed tabs do not use the tab limit");
  const reloaded = presence.read(cycles, flags, isCurrent);
  assert.equal(reloaded.state === "fresh" && reloaded.count, 1);
  assert.equal(presence.write(cycles, tab("last"), true), true);
  assert.equal(presence.write(cycles, tab("over"), false), false, "a full set of tombstones refuses a new tab instead of evicting one");
  now = mark.sessionDeadlineMs;
  assert.equal(presence.write(cycles, { ...tab("over"), sessionDeadlineMs: now + ROOM_PRESENCE_TTL_MS }, false), true,
    "tombstones free their places when their session ends");
  assert.equal(publicDisplayName(" participant-1 ", mark.participantId), null);
  assert.equal(publicDisplayName("identity-1", mark.participantId, mark.identityId!), null);
  assert.equal(publicDisplayName(`\u0000${"Ж".repeat(90)}`, mark.participantId), "Ж".repeat(80));
});

test("presence summary projects only published fields, shares leases across replicas and ignores revoked identities", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const ttl = 3_000;
  const config = { PRESENCE_TTL_MS: String(ttl) };
  const api = await start(config);
  const replica = await start(config);
  await storage.identityProtocol.raise(2);
  const roomId = "presence-card";
  await create(api, roomId, { pageVisibility: "public", visibility: "public" });
  const scope = { tenantId, roomId };
  const path = `/api/v1/rooms/${roomId}`;
  const runtimePath = `/api/rooms/${roomId}/presence`;
  const tokenCodec = createRoomSessionV2Codec(secret);
  const participant = () => storage.roomIdentities.create({
    ...scope, displayName: "<Same name>", baseRole: "guest", provenance: { kind: "guest" }
  });
  const [first, second] = [await participant(), await participant()];
  const token = tokenCodec.sign(first);
  const heartbeat = (server: ApiProcess, identity = first, connection = "0123456789abcdef", method = "PUT", session = tokenCodec.sign(identity)) =>
    apiRequest(server, `${runtimePath}/${identity.participantId}?connection=${connection}`, method,
      method === "PUT" ? { displayName: "Untrusted payload name", role: "host", rootTransform: { x: 42, y: 1, z: 2 } } : undefined,
      session);
  const summary = async (server = replica) => {
    const response = await apiRequest(server, `${path}/presence-summary`, "GET");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-robots-tag"), "noindex");
    return response.json();
  };
  const flags = (count: boolean, names: boolean) => pool.query(
    "update room_page_settings set show_count=$2, show_names=$3 where room_id=$1", [roomId, count, names]);
  const project = async (fields: object, server = replica) => {
    const { state, measuredAt, freshForMs, pollAfterMs, ...view } = await summary(server);
    assert.equal(state, "fresh");
    assert.ok(Date.parse(measuredAt));
    assert.ok(freshForMs > 0 && freshForMs <= ttl);
    assert.ok(pollAfterMs > 0 && pollAfterMs < ttl);
    assert.deepEqual(view, fields);
  };
  await flags(true, true);
  await delay(ttl);
  await project({ count: 0, names: [] });
  const anotherTab = "1234567890abcdef";
  for (const response of [
    await heartbeat(api, first, undefined, "PUT", token),
    await heartbeat(replica, first, anotherTab, "PUT", token),
    await heartbeat(api, second)
  ]) assert.equal(response.status, 200);
  const leases = () => pool.query("select * from room_page_presence where room_id=$1 order by participant_id, connection_id", [roomId]);
  const saved = (await leases()).rows;
  assert.equal(saved.length, 3);
  for (const [count, names, expected] of [
    [true, true, { count: 2, names: ["<Same name>", "<Same name>"] }],
    [true, false, { count: 2 }],
    [false, true, { names: ["<Same name>", "<Same name>"] }]
  ] as const) {
    await flags(count, names);
    await project(expected);
    const { presence } = (await page(api, roomId)).body as { presence: Record<string, unknown> };
    const { state, measuredAt, freshForMs, pollAfterMs, ...fields } = presence;
    assert.deepEqual(fields, expected);
  }
  await flags(false, false);
  assert.deepEqual(await summary(), {});
  assert.ok(!("presence" in ((await page(api, roomId)).body as object)));
  assert.deepEqual((await leases()).rows, saved, "viewing must not renew or create any mark");
  await flags(true, true);
  assert.equal((await heartbeat(replica, first, undefined, "DELETE", token)).status, 200);
  assert.equal((await heartbeat(api, first, undefined, "PUT", token)).status, 200, "a late update must not restore a departed tab");
  await project({ count: 2, names: ["<Same name>", "<Same name>"] });
  assert.equal((await heartbeat(api, first, anotherTab, "DELETE", token)).status, 200);
  await project({ count: 1, names: ["<Same name>"] }, api);
  for (let i = 0; i < 20; i++) {
    const tab = `reloaded-tab-${String(i).padStart(4, "0")}`;
    assert.equal((await heartbeat(api, first, tab, "PUT", token)).status, 200);
    assert.equal((await heartbeat(replica, first, tab, "DELETE", token)).status, 200);
  }
  assert.equal((await heartbeat(api, first, "reloaded-tab-0000", "PUT", token)).status, 200);
  await project({ count: 1, names: ["<Same name>"] }, api);
  const reloaded = "reloaded-tab-next";
  assert.equal((await heartbeat(api, first, reloaded, "PUT", token)).status, 200);
  await project({ count: 2, names: ["<Same name>", "<Same name>"] }, api);
  assert.equal((await heartbeat(replica, first, reloaded, "DELETE", token)).status, 200);
  await project({ count: 1, names: ["<Same name>"] }, api);
  // Fill the remaining tombstone places of the first participant without 256 round trips.
  await pool.query(`insert into room_page_presence
    (room_id, participant_id, connection_id, identity_id, auth_epoch, display_name, expires_at, departed)
    select room_id, participant_id, 'tab:filler-' || n, identity_id, auth_epoch, null, expires_at, true
      from room_page_presence cross join generate_series(1, 256 - (select count(*)::integer from room_page_presence
        where room_id=$1 and participant_id=$2 and departed)) n
     where room_id=$1 and participant_id=$2 and connection_id=$3`,
  [roomId, first.participantId, `tab:${reloaded}`]);
  assert.equal((await heartbeat(api, first, "reloaded-tab-over", "PUT", token)).status, 200);
  await project({ count: 1, names: ["<Same name>"] }, api);
  await storage.roomIdentities.revoke(scope, second.identityId, second.authEpoch);
  await project({ count: 0, names: [] });

  const disconnected = await participant();
  assert.equal((await heartbeat(api, disconnected)).status, 200);
  await project({ count: 1, names: ["<Same name>"] });
  await pool.query("update room_page_presence set expires_at=statement_timestamp() where room_id=$1 and participant_id=$2",
    [roomId, disconnected.participantId]);
  await project({ count: 0, names: [] });
  await storage.pruneRoomPagePresence();
  assert.equal((await leases()).rows.some(row => row.participant_id === disconnected.participantId), false);

  await pool.query(`alter table room_page_presence rename to unavailable_page_presence;
    create view room_page_presence as select null::text as room_id`);
  try {
    assert.deepEqual(await summary(), { state: "unknown", pollAfterMs: ttl / 2 });
    const visible = await page(api, roomId);
    assert.equal(visible.status, 200);
    assert.deepEqual((visible.body as { presence: object }).presence, { state: "unknown", pollAfterMs: ttl / 2 });
    const runtimeParticipants = async () => {
      const response = await apiRequest(api, runtimePath, "GET", undefined, tokenCodec.sign(disconnected));
      assert.equal(response.status, 200);
      return (await response.json()).items.map((item: { participantId: string }) => item.participantId);
    };
    assert.equal((await heartbeat(api, disconnected)).status, 200);
    assert.ok((await runtimeParticipants()).includes(disconnected.participantId));
    assert.equal((await heartbeat(api, disconnected, undefined, "DELETE")).status, 200);
    assert.ok(!(await runtimeParticipants()).includes(disconnected.participantId));
  } finally {
    await pool.query("drop view room_page_presence; alter table unavailable_page_presence rename to room_page_presence");
  }
  await pool.query("update room_page_settings set visibility='authenticated' where room_id=$1", [roomId]);
  for (const method of ["GET", "HEAD"]) {
    const hidden = await apiRequest(api, `${path}/presence-summary`, method);
    const missing = await apiRequest(api, "/api/v1/rooms/absent-card/presence-summary", method);
    assert.equal(hidden.status, 404);
    assert.equal(missing.status, hidden.status);
    assert.equal(await missing.text(), await hidden.text());
  }
  const viewer = await storage.roomIdentities.create({
    ...scope, displayName: "Viewer", baseRole: "member", provenance: { kind: "invite", role: "member", inviteId: randomUUID() }
  });
  const session = await apiRequest(api, `${path}/page-session`, "POST", { identityCredential: createRoomIdentityCodec(secret).sign(viewer) });
  assert.equal(session.status, 201);
  const privateSummary = await apiRequest(replica, `${path}/presence-summary`, "GET", undefined, (await session.json()).token);
  assert.equal(privateSummary.status, 200);
  assert.equal((await privateSummary.json()).count, 0, "a page session authorizes reading without contributing to presence");

  assert.equal((await heartbeat(api, disconnected)).status, 200);
  assert.equal(await storage.deleteRoom(roomId), true);
  assert.equal((await leases()).rowCount, 0);
  await create(api, roomId, { pageVisibility: "public", visibility: "public" });
  await flags(true, true);
  assert.equal((await heartbeat(api, disconnected)).ok, false);
  await project({ count: 0, names: [] });
});

test("room monitor and external keys use live room policy across PostgreSQL replicas", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const ttl = 4000;
  const api = await start({ PRESENCE_TTL_MS: String(ttl) });
  const replica = await start({ PRESENCE_TTL_MS: String(ttl) });
  await storage.identityProtocol.raise(2);
  const roomId = "monitor-room";
  await create(api, roomId, { pageVisibility: "public", visibility: "public", guestAllowed: false });
  await create(api, "other-monitor-room", { pageVisibility: "public", visibility: "public" });
  const scope = { tenantId, roomId };
  const makeMember = (displayName: string) => storage.roomIdentities.create({
    ...scope, displayName, baseRole: "member", provenance: { kind: "invite", role: "member", inviteId: randomUUID() }
  });
  const owner = await makeMember("Owner");
  const member = await makeMember("Participant");
  await storage.roomIdentities.assignFirstOwner(scope, operator, owner.participantId, 0);
  const identities = createRoomIdentityCodec(secret);
  const pageSession = async (target: Parameters<typeof identities.sign>[0]) => {
    const response = await apiRequest(api, `/api/v1/rooms/${target.roomId}/page-session`, "POST", { identityCredential: identities.sign(target) });
    assert.equal(response.status, 201);
    return (await response.json()).token as string;
  };
  const ownerToken = await pageSession(owner);
  const viewer = await pageSession(member);
  const path = `/api/v1/rooms/${roomId}`;
  const keys = `${path}/admin/read-keys`;
  const writeKey = (scopes: RoomReadScope[], ownerSession = ownerToken) =>
    apiRequest(api, keys, "POST", { scopes, expiresInSeconds: 86400 }, ownerSession);
  const createKey = async (scopes: RoomReadScope[]) => {
    const response = await writeKey(scopes);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return await response.json() as IssuedRoomReadKey;
  };
  const read = (suffix: string, token?: string, server = replica, method = "GET") =>
    apiRequest(server, `${path}/${suffix}`, method, undefined, token);
  const patch = (body: object, token = ownerToken) => apiRequest(api, `${path}/admin/page`, "PATCH", body, token);
  const monitor = async (token: string) => {
    const response = await read("monitor", token);
    assert.equal(response.status, 200);
    return await response.json() as RoomMonitor;
  };
  assert.equal((await read("monitor")).status, 401);
  assert.equal((await read("monitor", viewer)).status, 404);
  assert.equal((await writeKey(["monitor:read"], viewer)).status, 404);
  assert.equal((await apiRequest(api, keys, "POST", { scopes: ["monitor:read"], expiresInSeconds: 1 }, ownerToken,
    { origin: "https://other.example.test" })).status, 403);
  assert.equal((await writeKey(["count:read", "count:read"])).status, 400);
  const count = await createKey(["count:read"]);
  const technical = await createKey(["monitor:read"]);
  const combined = await createKey(["monitor:read", "page:read", "count:read", "names:read"]);
  const namesOnly = await createKey(["names:read"]);
  const metadata = (await pool.query("select token_hash, scopes from room_read_keys where key_id=$1", [count.id])).rows[0];
  assert.deepEqual(metadata, { token_hash: createHash("sha256").update(count.token).digest("hex"), scopes: ["count:read"] });
  const listed = await (await read("admin/read-keys", ownerToken)).json();
  assert.equal(listed.items.length, 4);
  assert.ok(listed.items.every((key: object) => !("token" in key) && !("token_hash" in key)));
  assert.equal((await read("page", count.token)).status, 403);
  assert.equal((await read("monitor", count.token)).status, 403);
  assert.equal((await read("admin", count.token)).status, 404);
  assert.equal((await apiRequest(api, "/metrics", "GET", undefined, count.token)).status, 404);
  assert.equal((await patch({ expectedRevision: 1, description: "Not authorized" }, count.token)).status, 404);
  assert.equal((await apiRequest(api, "/api/v1/rooms/other-monitor-room/presence-summary", "GET", undefined, count.token)).status, 401);
  const attemptedAdmission = await apiRequest(api, "/api/tokens/state", "POST", { roomId, identityProtocolVersion: 2 }, count.token);
  assert.ok(!attemptedAdmission.ok);
  assert.equal((await read("monitor", technical.token, api, "HEAD")).status, 200);
  assert.deepEqual(await (await read("presence-summary", count.token)).json(), {});
  assert.equal((await patch({ expectedRevision: 1, showCount: true, showNames: true })).status, 200);
  assert.equal((await patch({ expectedRevision: 1, showCount: false })).status, 409);

  await delay(ttl);
  const heartbeat = await apiRequest(api, `/api/rooms/${roomId}/presence/${member.participantId}?connection=0123456789abcdef`,
    "PUT", { displayName: "Ignored" }, createRoomSessionV2Codec(secret).sign(member));
  assert.equal(heartbeat.status, 200);
  const presence = await (await read("presence-summary", count.token)).json();
  assert.equal(presence.count, 1);
  assert.equal(presence.names, undefined);
  const spaced = await apiRequest(replica, `${path}/presence-summary`, "GET", undefined, undefined,
    { authorization: `Bearer  ${count.token}` });
  assert.equal(spaced.status, 200);
  assert.equal((await spaced.json()).names, undefined);
  const names = await (await read("presence-summary", namesOnly.token)).json();
  assert.deepEqual(names.names, ["Participant"]);
  assert.equal(names.count, undefined);
  const visible = await (await read("page", combined.token)).json();
  assert.equal(visible.name, roomId);
  assert.deepEqual(visible.presence.names, ["Participant"]);
  const total = await monitor(combined.token);
  assert.equal(total.version, 1);
  assert.equal(total.roomId, roomId);
  assert.equal(total.admission.source, "stored-policy");
  assert.deepEqual(total.configuration, { sceneVersion: null, enabledPluginCount: 0 });
  assert.equal(total.presence.state === "fresh" && total.presence.count, 1);
  assert.ok(!JSON.stringify(total).includes(member.participantId) && !JSON.stringify(total).includes("Participant"));
  assert.equal(total.lastChange?.result, "conflict");
  assert.deepEqual((await monitor(technical.token)).presence, { state: "not-requested" });

  await pool.query(`alter table room_page_presence rename to unavailable_page_presence;
    create view room_page_presence as select null::text as room_id`);
  try {
    const partial = await monitor(combined.token);
    assert.deepEqual(partial.presence, { state: "unknown" });
    assert.deepEqual(partial.admission, total.admission);
    assert.deepEqual(partial.configuration, total.configuration);
  } finally {
    await pool.query("drop view room_page_presence; alter table unavailable_page_presence rename to room_page_presence");
  }
  await pool.query("alter table room_monitor_changes rename column result to unavailable_result");
  try {
    const unavailable = await read("monitor", technical.token);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get("retry-after"), "5");
    assert.deepEqual(await unavailable.json(), { error: "room_page_unavailable" });
  } finally {
    await pool.query("alter table room_monitor_changes rename column unavailable_result to result");
  }
  assert.equal((await patch({ expectedRevision: 2, showCount: false })).status, 200);
  assert.deepEqual(await (await read("presence-summary", count.token)).json(), {});
  assert.deepEqual((await monitor(combined.token)).presence, { state: "not-requested" });
  assert.equal((await patch({ expectedRevision: 3, visibility: "authenticated", showCount: true })).status, 200);
  assert.equal((await read("presence-summary", count.token)).status, 404);
  assert.equal((await read("page", combined.token)).status, 404);
  assert.deepEqual((await monitor(combined.token)).presence, { state: "not-requested" });
  assert.notEqual((await monitor(ownerToken)).presence.state, "not-requested");

  await pool.query("update room_read_keys set used=59 where key_id=$1", [technical.id]);
  const lastPolls = await Promise.all([read("monitor", technical.token, api), read("monitor", technical.token, replica)]);
  assert.deepEqual(lastPolls.map(item => item.status).sort(), [200, 429]);
  assert.ok(Number(lastPolls.find(item => item.status === 429)?.headers.get("retry-after")) > 0);
  await pool.query("update room_read_keys set expires_at=now() where key_id=$1", [technical.id]);
  assert.equal((await read("monitor", technical.token)).status, 401);
  assert.equal((await apiRequest(api, `${keys}/${combined.id}`, "DELETE", undefined, ownerToken)).status, 204);
  assert.equal((await read("monitor", combined.token)).status, 401);
  assert.ok(await storage.deleteRoom(roomId));
  assert.equal((await read("presence-summary", count.token)).status, 401);
  assert.equal((await pool.query("select 1 from room_read_keys where room_id=$1", [roomId])).rowCount, 0);

  const personal = await storage.createPersonalOwnedRoom({ tenantId, displayName: "Original owner" });
  const successor = await storage.roomIdentities.create({
    tenantId, roomId: personal.room.roomId, displayName: "Successor", baseRole: "member",
    provenance: { kind: "invite", role: "member", inviteId: randomUUID() }
  });
  const ownerSession = await pageSession(personal.identity);
  const personalPath = `/api/v1/rooms/${personal.room.roomId}`;
  const receipt = await apiRequest(api, `${personalPath}/admin/read-keys`, "POST", { scopes: ["monitor:read"], expiresInSeconds: 86400 }, ownerSession);
  assert.equal(receipt.status, 201);
  const originalKey = (await receipt.json() as IssuedRoomReadKey).token;
  const authority = (await storage.roomIdentities.authority(personal.room))!;
  await storage.roomIdentities.transition(personal.room, operator, authority.revision,
    { type: "transfer-owner", targetParticipantId: successor.participantId });
  assert.equal((await apiRequest(replica, `${personalPath}/monitor`, "GET", undefined, originalKey)).status, 401);
  await storage.roomIdentities.transition(personal.room, operator, authority.revision + 1,
    { type: "transfer-owner", targetParticipantId: personal.identity.participantId });
  assert.equal((await apiRequest(replica, `${personalPath}/monitor`, "GET", undefined, originalKey)).status, 401);
  assert.equal((await apiRequest(replica, `${personalPath}/admin`, "GET", undefined, ownerSession)).status, 404);
});

test("memory page sessions expire independently of VR and cannot survive room deletion", async () => {
  let now = Date.now();
  const storage = new MemoryStorage(() => now);
  await storage.identityProtocol.raise(2);
  const { room, identity } = await storage.createPersonalOwnedRoom({ tenantId, displayName: "Owner" });
  const codec = createRoomIdentityCodec(secret);
  const proof = codec.verify(codec.sign(identity), room)!;
  const deadline = await storage.roomPageSessions.issue(proof, "first");
  assert.ok(deadline);
  const read = (hash: string) => storage.roomPageSessions.read(room.roomId, hash, (_room, role) => assert.equal(role, "owner"));
  assert.equal(await read("first"), true);
  const previousAllowlist = process.env.VRATA_PUBLIC_ROOM_PAGE_ALLOWLIST;
  try {
    process.env.VRATA_PUBLIC_ROOM_PAGE_ALLOWLIST = `${room.tenantId}/${room.roomId}`;
    assert.equal((await storage.roomPageSessions.updateSettings(room.roomId, "first", { expectedRevision: 0, visibility: "public" }))?.kind, "updated");
    const published = await storage.readRoomPageSource(room.roomId);
    assert.equal(published?.publicationOptIn, true);
    assert.equal(published?.guestAllowed, false);
  } finally {
    if (previousAllowlist === undefined) delete process.env.VRATA_PUBLIC_ROOM_PAGE_ALLOWLIST;
    else process.env.VRATA_PUBLIC_ROOM_PAGE_ALLOWLIST = previousAllowlist;
  }
  assert.equal((await storage.readRoomPageSource(room.roomId))?.publicationOptIn, false);
  const authority = await storage.roomIdentities.authority(room);
  assert.ok(authority);
  const issued = await storage.roomPageSessions.manageReadKeys(room.roomId, "first", {
    type: "issue", scopes: ["monitor:read"], expiresInSeconds: 60
  });
  assert.ok(issued?.type === "issued");
  const hash = createHash("sha256").update(issued.key.token).digest("hex");
  let observed = false;
  const monitor = () => storage.roomReadKeys.read(room.roomId, hash, { operation: "monitor", head: false }, (room, selection) => {
    observed = selection.monitor && room.monitor?.enabledPluginCount === 0;
  });
  assert.equal(await monitor(), "ok");
  assert.ok(observed);
  await storage.roomIdentities.transition(room, operator, authority.revision, { type: "end" });
  assert.equal(await monitor(), "unauthorized");
  assert.equal(await read("first"), true, "ending a meeting does not erase the owner's access to the page");
  now = deadline * 1000;
  assert.equal(await read("first"), false);
  assert.ok(await storage.roomPageSessions.issue(proof, "second"));
  assert.equal(await storage.deleteRoom(room.roomId), true);
  assert.equal(await read("second"), false);
});

test("memory standard ownership and administrator assignments grant page roles only", async () => {
  const storage = new MemoryStorage();
  await storage.identityProtocol.raise(2);
  const room = await storage.createAdministrativeRoom({ tenantId, templateId: "meeting-room-basic", name: "Standard owner" });
  const identity = (displayName: string) => storage.roomIdentities.create({
    tenantId, roomId: room.roomId, displayName, baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  const [owner, administrator] = await Promise.all([identity("Owner"), identity("Administrator")]);
  assert.deepEqual(await storage.roomIdentities.assignFirstOwner(room, operator, owner.participantId, 0), { revision: 1, changed: true });
  const codec = createRoomIdentityCodec(secret);
  const credential = (record: typeof owner) => codec.verify(codec.sign(record), room)!;
  const assignment = await storage.roomAdministrators.execute({
    actorType: "room-session", proof: owner, expiresAtSeconds: credential(owner).expiresAtSeconds
  }, { type: "assign", participantId: administrator.participantId, expectedRevision: 0 });
  assert.equal(assignment.type, "assign");
  assert.ok(await storage.roomPageSessions.issue(credential(owner), "owner"));
  assert.ok(await storage.roomPageSessions.issue(credential(administrator), "administrator"));
  assert.equal(await storage.roomPageSessions.read(room.roomId, "owner", (_room, role) => assert.equal(role, "owner")), true);
  assert.equal(await storage.roomPageSessions.read(room.roomId, "administrator", (_room, role) => assert.equal(role, "administrator")), true);
  const save = (token: string, expectedRevision: number) =>
    storage.roomPageSessions.updateSettings(room.roomId, token, { expectedRevision, visibility: "authenticated", showCount: true });
  assert.deepEqual(await save("owner", 0), { kind: "updated", actorId: owner.identityId,
    settings: { ...settings("authenticated", 1), showCount: true } });
  assert.deepEqual(await save("administrator", 0), { kind: "conflict" });
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "white" } }).webp().toBuffer();
  const upload = await storage.roomPageSessions.updateSettings(room.roomId, "administrator", { expectedRevision: 1 },
    { bytes, checksum: createHash("sha256").update(bytes).digest("hex") });
  assert.ok(upload?.kind === "updated" && upload.gallery?.addition);
  const { id } = upload.gallery.addition.image;
  let received: Buffer | undefined;
  await storage.readPublicRoomPageImage(room.roomId, id, value => { received = value; });
  assert.equal(received, undefined);
  await storage.roomPageSessions.readImage(room.roomId, "owner", id, value => { received = value; });
  assert.deepEqual(received, bytes);
  assert.ok(!(await storage.listRooms({ hideAuthenticatedPages: true })).some(item => item.roomId === room.roomId));
  assert.equal((await storage.roomIdentities.resolve(owner))?.isOwner, false);
  assert.equal((await storage.roomIdentities.resolve(administrator))?.roomAdministratorAssignmentId, undefined);
});

async function assertStandardHostRemovalPolicy(storage: MemoryStorage | PostgresStorage) {
  await storage.identityProtocol.raise(2);
  const room = await storage.createAdministrativeRoom({ tenantId, templateId: "meeting-room-basic", name: "Standard moderation" });
  const scope = { tenantId, roomId: room.roomId };
  const identity = (displayName: string) => storage.roomIdentities.create({
    ...scope, displayName, baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  const [owner, administrator, removedAdministrator, host, member] = await Promise.all(
    ["Owner", "Administrator", "Removed administrator", "Host", "Member"].map(identity));
  const codec = createRoomIdentityCodec(secret);
  const session = (record: typeof owner) => ({ actorType: "room-session" as const, proof: record,
    expiresAtSeconds: codec.verify(codec.sign(record), room)!.expiresAtSeconds });
  await storage.roomIdentities.assignFirstOwner(room, operator, owner.participantId, 0);
  for (const [revision, target] of [[0, administrator], [1, removedAdministrator]] as const) {
    await storage.roomAdministrators.execute(session(owner), { type: "assign", participantId: target.participantId, expectedRevision: revision });
  }
  await storage.roomIdentities.transition(scope, operator, 1, { type: "transfer-host", targetParticipantId: host.participantId });
  await storage.roomIdentities.transition(scope, operator, 2, { type: "remove", targetParticipantId: removedAdministrator.participantId });
  const protectedFor = async (record: typeof owner) => {
    const view = await storage.roomIdentities.resolveView(record);
    assert.ok(view);
    return view.removeProtectedParticipantIds?.sort();
  };
  assert.deepEqual(await protectedFor(host), [administrator.participantId, owner.participantId].sort());
  for (const viewer of [owner, administrator, member]) assert.equal(await protectedFor(viewer), undefined);

  const forbidden = (error: unknown) => (error as { code?: string }).code === "identity_forbidden";
  for (const target of [owner, administrator]) {
    await assert.rejects(storage.roomIdentities.transition(scope, session(host), 3, { type: "remove", targetParticipantId: target.participantId }), forbidden);
  }
  // Page roles grant no meeting protection beyond removal: both may still present.
  await storage.roomIdentities.transition(scope, session(host), 3, { type: "grant-presenter", targetParticipantId: administrator.participantId });
  await storage.roomIdentities.transition(scope, session(host), 4, { type: "grant-presenter", targetParticipantId: owner.participantId });
  await storage.roomIdentities.transition(scope, session(host), 5, { type: "remove", targetParticipantId: member.participantId });
  assert.deepEqual(await protectedFor(host), [administrator.participantId, owner.participantId].sort());
}

test("memory standard host sees the owner and administrators it cannot remove", async () => {
  await assertStandardHostRemovalPolicy(new MemoryStorage());
});

test("PostgreSQL standard host sees the owner and administrators it cannot remove", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 60_000
}, async t => {
  const { storage } = await postgresFixture(t);
  await storage.init();
  await assertStandardHostRemovalPolicy(storage);
});

test("gallery writes and thumbnails share the live room policy and revision across PostgreSQL replicas", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 240_000
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const api = await start();
  const replica = await start();
  await storage.identityProtocol.raise(2);
  const roomId = "gallery-room";
  await create(api, roomId, { pageVisibility: "public" });
  await create(api, "other-gallery-room", { pageVisibility: "public" });
  const room = { tenantId, roomId };
  const owner = await storage.roomIdentities.create({
    ...room, displayName: "Gallery owner", baseRole: "member",
    provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  await storage.roomIdentities.assignFirstOwner(room, operator, owner.participantId, 0);
  const path = `/api/v1/rooms/${roomId}`;
  const login = await apiRequest(api, `${path}/page-session`, "POST", { identityCredential: createRoomIdentityCodec(secret).sign(owner) });
  assert.equal(login.status, 201);
  const { token } = await login.json() as { token: string };
  const upload = (revision: number, bytes: Buffer, mime?: string, at = api) => uploadImage(at, path, token, revision, bytes, mime);
  const patch = (body: unknown) => apiRequest(replica, `${path}/admin/page`, "PATCH", body, token);
  const read = (url: string, method = "GET", credential?: string) => apiRequest(replica, url, method, undefined, credential);
  const source = (color: string, width: number, height: number) => sharp({ create: { width, height, channels: 3, background: color } });
  const png = await source("red", 1600, 800).withMetadata({ exif: { IFD0: { Artist: "test-only" } } }).png().toBuffer();
  const jpeg = await source("green", 8, 8).jpeg().toBuffer();
  const webp = await source("blue", 8, 8).webp().toBuffer();
  const badPixels = await source("white", 4001, 4000).png().toBuffer();

  assert.equal((await upload(1, png, "text/plain")).status, 415);
  assert.equal((await upload(1, jpeg, "image/png")).status, 422);
  assert.equal((await upload(1, Buffer.from("not an image"))).status, 422);
  assert.equal((await upload(1, Buffer.alloc(5 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await upload(1, badPixels)).status, 422);
  assert.equal((await uploadImage(api, path, "invalid", 1, png)).status, 404);
  assert.deepEqual(await page(replica, roomId), publishedPage(roomId));

  await pool.query(`create function fail_gallery_insert() returns trigger language plpgsql as $$
    begin raise exception 'test storage failure'; end $$;
    create trigger fail_gallery_insert after insert on room_page_images for each row execute function fail_gallery_insert()`);
  assert.equal((await upload(1, png)).status, 503);
  assert.equal((await storage.readRoomPageSource(roomId))?.settings?.revision, 1);
  assert.deepEqual(await page(replica, roomId), publishedPage(roomId));
  assert.equal((await pool.query("select * from room_page_images where room_id=$1", [roomId])).rowCount, 0);
  await pool.query("drop trigger fail_gallery_insert on room_page_images");

  const added = await Promise.all([upload(1, png), upload(1, png, "image/png", replica)]);
  assert.deepEqual(added.map(response => response.status).sort(), [200, 201]);
  const [first, repeated] = await Promise.all(added.map(response => response.json() as Promise<ImageReceipt>));
  assert.deepEqual(first, repeated);
  const [red] = first!.images;
  assert.ok(red);
  const thumb = await read(red.url);
  assert.equal(thumb.headers.get("content-type"), "image/webp");
  assert.equal(thumb.headers.get("cache-control"), "no-store");
  const info = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
  assert.deepEqual([info.width, info.height, info.exif, info.icc, info.xmp], [1280, 640, undefined, undefined, undefined]);
  const head = await read(red.url, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), thumb.headers.get("content-length"));
  assert.equal(await head.text(), "");
  const crossRoom = red.url.replace(roomId, "other-gallery-room");
  assert.equal((await read(crossRoom, "GET", token)).status, 404);
  assert.equal((await read(crossRoom, "HEAD")).status, 404);
  assert.equal((await upload(1, jpeg, "image/jpeg")).status, 409);

  const greenUpload = await upload(2, jpeg, "image/jpeg");
  assert.equal(greenUpload.status, 201);
  const { images: [, green] } = await greenUpload.json() as ImageReceipt;
  const blueUpload = await upload(3, webp, "image/webp");
  assert.equal(blueUpload.status, 201);
  const { images: [, , blue] } = await blueUpload.json() as ImageReceipt;
  assert.ok(green && blue);
  assert.equal((await patch({ expectedRevision: 4, images: [{ id: randomUUID(), alt: "" }] })).status, 422);
  const ordered = [{ id: green.id, alt: "Green screen" }, { id: red.id, alt: "Red screen" }];
  assert.equal((await patch({ expectedRevision: 4, images: ordered })).status, 200);
  const publicCard = await (await read(`${path}/page`)).json();
  assert.deepEqual(publicCard.images, [{ url: green.url, alt: "Green screen" }, { url: red.url, alt: "Red screen" }]);
  assert.equal((await read(blue.url)).status, 404);
  assert.equal((await pool.query("select count(*)::int as count from room_page_images where room_id=$1", [roomId])).rows[0].count, 2);

  assert.equal((await patch({ expectedRevision: 5, visibility: "authenticated" })).status, 200);
  for (const method of ["GET", "HEAD"]) {
    const hidden = await read(red.url, method);
    const absent = await read(crossRoom, method);
    assert.deepEqual([hidden.status, await hidden.text(), hidden.headers.get("cache-control")],
      [absent.status, await absent.text(), absent.headers.get("cache-control")]);
    assert.equal((await read(red.url, method, token)).status, 200);
  }
  assert.equal((await patch({ expectedRevision: 6, images: [] })).status, 200);
  const restored = await upload(7, png);
  assert.equal(restored.status, 201);
  const restoredImage = (await restored.json() as ImageReceipt).images[0]!;
  assert.notEqual(restoredImage.url, red.url, "re-uploading never reopens a removed URL");
  assert.equal((await read(red.url, "HEAD", token)).status, 404);
  for (const [index, color] of ["cyan", "magenta", "yellow", "black", "white"].entries()) {
    assert.equal((await upload(8 + index, await source(color, 8, 8).png().toBuffer())).status, 201);
  }
  const overQuota = await upload(13, jpeg, "image/jpeg");
  assert.equal(overQuota.status, 422);
  assert.deepEqual(await overQuota.json(), { error: "room_page_gallery_full" });
  assert.equal((await storage.readRoomPageSource(roomId))?.settings?.revision, 13);
  assert.equal(await storage.deleteRoom(roomId), true);
  assert.equal((await read(restoredImage.url, "HEAD", token)).status, 404);
  assert.equal((await pool.query("select 1 from room_page_images where room_id=$1", [roomId])).rowCount, 0);
});

test("scene uploads validate ZIPs and commit private immutable versions under the room authority lock", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 240_000
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const api = await start();
  const replica = await start();
  await storage.identityProtocol.raise(2);
  const roomId = "scene-library-room";
  const otherRoom = "other-tenant-scene-room";
  await create(api, roomId, { pageVisibility: "public", sceneBundleUrl: "https://scenes.example.test/current/scene.json" });
  const { tenantId: otherTenant } = await storage.createTenant({ tenantId: "other-tenant", name: "Other tenant" });
  await create(api, otherRoom, { tenantId: otherTenant });
  const room = { tenantId, roomId };
  const owner = await storage.roomIdentities.create({
    ...room, displayName: "Scene owner", baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  await storage.roomIdentities.assignFirstOwner(room, operator, owner.participantId, 0);
  const path = `/api/v1/rooms/${roomId}`;
  const modelPath = `${path}/admin/scene-versions`;
  const login = await apiRequest(api, `${path}/page-session`, "POST", { identityCredential: createRoomIdentityCodec(secret).sign(owner) });
  assert.equal(login.status, 201);
  const { token } = await login.json() as { token: string };
  const archive = roomScenePackage();
  const hash = createHash("sha256").update(archive).digest("hex");
  const upload = (version: string, bytes = archive, at = api) => uploadScene(at, modelPath, token, version, bytes);
  const library = async () => {
    const response = await apiRequest(replica, modelPath, "GET", undefined, token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return await response.json() as RoomSceneLibrary;
  };
  const manifestScene = async () => {
    const response = await apiRequest(replica, `/api/rooms/${roomId}/manifest`, "GET", undefined,
      createRoomSessionV2Codec(secret).sign(owner));
    const manifest = await response.json();
    assert.equal(response.status, 200, JSON.stringify(manifest));
    return manifest.sceneBundle;
  };
  const active = await manifestScene();
  assert.ok(active?.url);

  assert.equal((await upload("v1", Buffer.from("not a ZIP"))).status, 422);
  const nonLocal = await upload("v1", roomScenePackage("Missing buffer", "missing-buffer.bin"));
  assert.equal(nonLocal.status, 422);
  assert.deepEqual((await nonLocal.json()).issues, ["room_scene_requires_embedded_glb_resources"]);
  const brokenModel = await upload("v1", roomScenePackage("Invalid mesh reference", undefined, 1, 9));
  assert.equal(brokenModel.status, 422);
  assert.deepEqual((await brokenModel.json()).issues, ["invalid_room_scene_gltf"]);
  const manifestWithPreview = { ...JSON.parse(readRoomSceneFile(archive, "scene.json")!.toString()), preview: "preview.png" };
  const brokenPreview = await upload("v1", createStoredZip([
    { name: "scene.json", content: JSON.stringify(manifestWithPreview) },
    { name: "scene.glb", content: readRoomSceneFile(archive, "scene.glb")! },
    { name: "preview.png", content: Buffer.from("Not a PNG") }
  ]));
  assert.equal(brokenPreview.status, 422);
  assert.deepEqual((await brokenPreview.json()).issues, ["invalid_room_scene_image"]);
  assert.equal((await upload("v1", Buffer.alloc(MAX_ROOM_SCENE_ZIP_BYTES + 1))).status, 413);
  assert.equal((await uploadScene(api, modelPath, token, "v1", archive, "application/json")).status, 415);
  assert.equal((await uploadScene(api, `/api/v1/rooms/${otherRoom}/admin/scene-versions`, token, "v1", archive)).status, 404);
  assert.equal((await apiRequest(replica, modelPath, "GET")).status, 404);

  await pool.query(`create function fail_scene_insert() returns trigger language plpgsql as $$
    begin raise exception 'test failure after writing the archive'; end $$;
    create trigger fail_scene_insert after insert on room_scene_versions for each row execute function fail_scene_insert()`);
  assert.equal((await upload("v1")).status, 503);
  const empty = await library();
  assert.equal(empty.uploadAllowed, true);
  assert.deepEqual(empty.items, []);
  assert.equal((await pool.query("select 1 from room_scene_versions")).rowCount, 0);
  assert.deepEqual(await manifestScene(), active);
  await pool.query("drop trigger fail_scene_insert on room_scene_versions");

  const receipts = await Promise.all([upload("v1"), upload("v1", archive, replica)]);
  assert.deepEqual(receipts.map(response => response.status).sort(), [200, 201]);
  const expected = { version: "v1", archiveSha256: hash, sizeBytes: archive.length, status: "validated",
    warnings: ["non_main_first_spawn_point"] };
  for (const receipt of receipts) assert.deepEqual(await receipt.json(), expected);
  assert.deepEqual(await (await upload("retry-under-other-number")).json(), expected);
  const conflict = await upload("v1", roomScenePackage("Different archive"));
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "room_scene_version_conflict" });
  assert.deepEqual((await library()).items, [expected]);
  assert.deepEqual((await pool.query("select archive from room_scene_versions where room_id=$1 and archive_sha256=$2",
    [roomId, hash])).rows[0]?.archive, archive);

  for (let version = 2; version < MAX_ROOM_SCENE_VERSIONS; version++) {
    assert.equal((await upload(`v${version}`, roomScenePackage(`Version ${version}`, undefined, version))).status, 201);
  }
  const lastSlot = await Promise.all([upload("last-a", roomScenePackage("Last A")), upload("last-b", roomScenePackage("Last B"), replica)]);
  assert.deepEqual(lastSlot.map(response => response.status).sort(), [201, 409]);
  assert.deepEqual(await lastSlot.find(response => response.status === 409)!.json(), { error: "room_scene_library_full" });
  assert.equal((await upload("v1")).status, 200, "a repeat still fits a full library");
  assert.equal((await library()).items.length, MAX_ROOM_SCENE_VERSIONS);
  assert.deepEqual(await manifestScene(), active);
  assert.deepEqual(await page(replica, roomId), publishedPage(roomId));

  const nextArchive = roomScenePackage("Version 2", undefined, 2);
  const hashB = createHash("sha256").update(nextArchive).digest("hex");
  const targetA = { source: "library", archiveSha256: hash } as const;
  const targetB = { source: "library", archiveSha256: hashB } as const;
  const modelA = roomSceneManifestPath(roomId, hash);
  const modelB = roomSceneManifestPath(roomId, hashB);
  const stateTokens = createRoomSessionV2Codec(secret);
  const runtimeToken = stateTokens.sign(owner);
  const bind = (before: RoomSceneBinding, target: RoomSceneChoice, server = api, pageToken = token) =>
    apiRequest(server, `${path}/admin/scene-binding`, "PATCH", {
      expectedRevision: before.revision, expectedActive: before.active, target
    }, pageToken);
  const sceneRead = (url: string, method = "GET", credential: string | null = runtimeToken) =>
    apiRequest(replica, url, method, undefined, credential ?? undefined);
  const checkActive = async (version: ActiveRoomScene, manifestPath: string, bytes: Buffer) => {
    assert.deepEqual((await library()).binding.active, version);
    assert.deepEqual(await manifestScene(), { url: manifestPath, roomArchiveSha256: version?.source === "library" && version.archiveSha256 });
    const response = await sceneRead(manifestPath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const head = await sceneRead(manifestPath, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readRoomSceneFile(bytes, "scene.json"));
    const model = await sceneRead(new URL("scene.glb", `${replica.baseUrl}${manifestPath}`).pathname);
    assert.equal(model.status, 200);
    assert.deepEqual(Buffer.from(await model.arrayBuffer()), readRoomSceneFile(bytes, "scene.glb"));
  };
  assert.equal((await sceneRead(modelA)).status, 404, "an uploaded but inactive version stays private");
  const [accepted, stale] = await Promise.all([bind(empty.binding, targetA), bind(empty.binding, targetA, replica)]);
  assert.deepEqual([accepted.status, stale.status].sort(), [200, 409]);
  const boundA = await (accepted.ok ? accepted : stale).json() as RoomSceneBinding;
  await checkActive(targetA, modelA, archive);
  for (const credential of [null, token, stateTokens.sign(owner, { nowSeconds: 100, lifetimeSeconds: 1 })]) {
    assert.equal((await sceneRead(modelA, "GET", credential)).status, 404);
    assert.equal((await sceneRead(modelA, "HEAD", credential)).status, 404);
  }
  const foreign = await storage.roomIdentities.create({
    tenantId: otherTenant, roomId: otherRoom, displayName: "Other visitor", baseRole: "member",
    provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  assert.equal((await sceneRead(modelA, "GET", stateTokens.sign(foreign))).status, 404);
  const foreignArchive = roomScenePackage("Other room's version");
  const foreignHash = createHash("sha256").update(foreignArchive).digest("hex");
  await pool.query(`insert into room_scene_versions (room_id,tenant_id,version,archive_sha256,size_bytes,warnings,archive)
    values ($1,$2,'v1',$3,$4,'{}',$5)`, [otherRoom, otherTenant, foreignHash, foreignArchive.length, foreignArchive]);
  assert.equal((await bind(boundA, { source: "library", archiveSha256: foreignHash })).status, 422);

  await pool.query("update room_scene_versions set archive=$3 where room_id=$1 and archive_sha256=$2",
    [roomId, hashB, Buffer.alloc(nextArchive.length)]);
  const openapi = JSON.parse(await readFile(new URL("../../../docs/room-pages-v1.openapi.json", import.meta.url), "utf8"));
  const responseRef = openapi.paths["/api/v1/rooms/{roomId}/admin/scene-binding"].patch.responses["503"].$ref as string;
  const bindingUnavailable = openapi.components.responses[responseRef.replace("#/components/responses/", "")];
  const validateUnavailable = new Ajv2020().compile(bindingUnavailable.content["application/json"].schema);
  const assertUnavailable = async (response: Response, error: string, retryAfter: string | null = null) => {
    assert.equal(response.status, 503, await response.clone().text());
    const body = await response.json();
    assert.ok(validateUnavailable(body), JSON.stringify(validateUnavailable.errors));
    assert.deepEqual(body, { error });
    assert.equal(response.headers.get("retry-after"), retryAfter);
  };
  await assertUnavailable(await bind(boundA, targetB), "room_page_unavailable");
  await checkActive(targetA, modelA, archive);
  await pool.query("update room_scene_versions set archive=$3 where room_id=$1 and archive_sha256=$2", [roomId, hashB, nextArchive]);
  let archiveLoaded!: () => void;
  let finishReading!: () => void;
  const archiveRead = new Promise<void>(resolve => { archiveLoaded = resolve; });
  const responseMayContinue = new Promise<void>(resolve => { finishReading = resolve; });
  const originalRead = storage.readRoomSceneArchive.bind(storage);
  const heldRead = t.mock.method(storage, "readRoomSceneArchive", async (...args: Parameters<typeof originalRead>) => {
    const bytes = await originalRead(...args);
    archiveLoaded();
    await responseMayContinue;
    return bytes;
  });
  const fileServer = createServer((request, response) => {
    void serveRoomSceneFile(request, response, storage, ROOM_SCENE_FILES_ROUTE.exec(request.url!)!, runtimeToken, secret);
  });
  fileServer.listen(0, "127.0.0.1");
  await once(fileServer, "listening");
  t.after(() => new Promise<void>(resolve => fileServer.close(() => resolve())));
  const address = fileServer.address();
  assert.ok(address && typeof address !== "string");
  const oldRead = fetch(`http://127.0.0.1:${address.port}${modelA}`, { signal: AbortSignal.timeout(10_000) });
  const second = await (async () => {
    try {
      await Promise.race([archiveRead, oldRead.then(() => assert.fail("The file completed before the binding changed"))]);
      return await bind(boundA, targetB);
    } finally {
      finishReading();
      heldRead.mock.restore();
    }
  })();
  assert.equal(second.status, 200, await second.clone().text());
  assert.equal((await oldRead).status, 404, "A response already reading the previous version observes the new binding");
  const boundB = await second.json() as RoomSceneBinding;
  await checkActive(targetB, modelB, nextArchive);
  // One participant cannot hold every process slot: its third parallel file waits for a retry.
  let heldReads = 0;
  let readsStarted!: () => void;
  let releaseReads!: () => void;
  const bothStarted = new Promise<void>(resolve => { readsStarted = resolve; });
  const readsMayContinue = new Promise<void>(resolve => { releaseReads = resolve; });
  const slowReads = t.mock.method(storage, "readRoomSceneArchive", async (...args: Parameters<typeof originalRead>) => {
    const bytes = await originalRead(...args);
    if (++heldReads === 2) readsStarted();
    await readsMayContinue;
    return bytes;
  });
  const fileUrl = `http://127.0.0.1:${address.port}${modelB}`;
  const parallel = [fetch(fileUrl, { signal: AbortSignal.timeout(10_000) }), fetch(fileUrl, { signal: AbortSignal.timeout(10_000) })];
  try {
    await bothStarted;
    const busy = await fetch(fileUrl, { signal: AbortSignal.timeout(10_000) });
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get("retry-after"), "1");
  } finally {
    releaseReads();
    slowReads.mock.restore();
  }
  for (const item of await Promise.all(parallel)) {
    assert.equal(item.status, 200);
    assert.deepEqual(Buffer.from(await item.arrayBuffer()), readRoomSceneFile(nextArchive, "scene.json"));
  }
  assert.equal((await fetch(fileUrl, { signal: AbortSignal.timeout(10_000) })).status, 200);
  assert.equal((await sceneRead(modelA)).status, 404);
  assert.equal((await bind(boundB, targetA, replica)).status, 200);
  await checkActive(targetA, modelA, archive);
  assert.equal((await bind(boundA, targetB)).status, 409, "A → B → A still invalidates the first A revision");
  assert.deepEqual(await page(replica, roomId), publishedPage(roomId));

  const delegate = await storage.roomIdentities.create({
    ...room, displayName: "Scene administrator", baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  const codec = createRoomIdentityCodec(secret);
  const ownerActor = { actorType: "room-session", proof: owner, expiresAtSeconds: codec.verify(codec.sign(owner), room)!.expiresAtSeconds } as const;
  const assigned = await storage.roomAdministrators.execute(ownerActor, { type: "assign", participantId: delegate.participantId, expectedRevision: 0 });
  assert.ok(assigned?.type === "assign");
  const delegated = await apiRequest(api, `${path}/page-session`, "POST", { identityCredential: codec.sign(delegate) });
  assert.equal(delegated.status, 201);
  const { token: delegatedToken } = await delegated.json();

  // The trusted catalog's availability check is deliberately in flight when the page assignment is revoked.
  let releaseCatalog!: () => void;
  let catalogRequested!: () => void;
  const held = new Promise<void>(resolve => { releaseCatalog = resolve; });
  const requested = new Promise<void>(resolve => { catalogRequested = resolve; });
  let missingBufferLookups = 0;
  const assetHost = createServer(async (req, res) => {
    if (req.url === "/good/scene.json") {
      catalogRequested();
      await held;
      res.end(readRoomSceneFile(archive, "scene.json"));
    } else if (req.url === "/good/scene.glb") {
      res.end(readRoomSceneFile(archive, "scene.glb"));
    } else if (req.url === "/broken/scene.json") {
      res.end(readRoomSceneFile(archive, "scene.json"));
    } else if (req.url === "/broken/scene.glb") {
      res.end("not a model");
    } else if (req.url === "/missing-buffer/scene.json") {
      const manifest = JSON.parse(readRoomSceneFile(archive, "scene.json")!.toString());
      res.end(JSON.stringify({ ...manifest, glbPath: "scene.gltf" }));
    } else if (req.url === "/missing-buffer/scene.gltf") {
      res.end(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "missing.bin", byteLength: 4 }] }));
    } else {
      if (req.url === "/missing-buffer/missing.bin") missingBufferLookups++;
      res.writeHead(404); res.end();
    }
  });
  await new Promise<void>(resolve => assetHost.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => assetHost.close(() => resolve())));
  const catalogOrigin = `http://127.0.0.1:${(assetHost.address() as { port: number }).port}`;
  for (const version of ["good", "missing", "broken", "missing-buffer"]) {
    await storage.createSceneBundle({ bundleId: "test-catalog", version, storageKey: `${version}/scene.json`,
      publicUrl: `${catalogOrigin}/${version}/scene.json`, provider: "minio-default" });
  }
  const catalog = { source: "catalog", bundleId: "test-catalog", version: "good" } as const;
  const beforeCatalog = (await library()).binding;
  await assertUnavailable(await bind(beforeCatalog, { ...catalog, version: "missing" }), "room_scene_unavailable");
  assert.equal((await bind(beforeCatalog, { ...catalog, version: "broken" })).status, 503);
  assert.equal((await bind(beforeCatalog, { ...catalog, version: "missing-buffer" })).status, 503);
  assert.equal(missingBufferLookups, 1);
  const rejectedMonitor = await apiRequest(replica, `${path}/monitor`, "GET", undefined, token);
  const { lastChange } = await rejectedMonitor.json() as RoomMonitor;
  assert.equal(lastChange?.operation, "scene-binding");
  assert.equal(lastChange?.result, "rejected");
  assert.deepEqual((await library()).binding, beforeCatalog);

  // The other tenant's owner shares the replica's single catalog check with the held request below.
  const otherOwner = await storage.roomIdentities.create({
    tenantId: otherTenant, roomId: otherRoom, displayName: "Other scene owner", baseRole: "member",
    provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  await storage.roomIdentities.assignFirstOwner({ tenantId: otherTenant, roomId: otherRoom }, operator, otherOwner.participantId, 0);
  const otherPath = `/api/v1/rooms/${otherRoom}`;
  const otherLogin = await apiRequest(api, `${otherPath}/page-session`, "POST", { identityCredential: codec.sign(otherOwner) });
  assert.equal(otherLogin.status, 201);
  const { token: otherToken } = await otherLogin.json() as { token: string };
  const otherLibrary = await apiRequest(replica, `${otherPath}/admin/scene-versions`, "GET", undefined, otherToken);
  assert.equal(otherLibrary.status, 200);
  const otherBefore = (await otherLibrary.json() as RoomSceneLibrary).binding;
  const otherBind = () => apiRequest(replica, `${otherPath}/admin/scene-binding`, "PATCH", {
    expectedRevision: otherBefore.revision, expectedActive: otherBefore.active, target: catalog
  }, otherToken);
  const otherMonitorRows = async () =>
    (await pool.query("select operation,result from room_monitor_changes where room_id=$1", [otherRoom])).rows;

  const pending = bind(beforeCatalog, catalog, replica, delegatedToken);
  try {
    await Promise.race([requested, pending.then(response => { throw new Error(`Catalog read did not start: ${response.status}`); })]);
    await assertUnavailable(await otherBind(), "room_scene_check_busy", "5");
    assert.deepEqual(await otherMonitorRows(), [], "a busy check is not a rejected scene change");
    await storage.roomAdministrators.execute(ownerActor, {
      type: "revoke", assignmentId: assigned.assignment.assignmentId, expectedRevision: 1
    });
  } finally { releaseCatalog(); }
  assert.equal((await pending).status, 404);
  const otherRetry = await otherBind();
  assert.equal(otherRetry.status, 200, await otherRetry.clone().text());
  assert.deepEqual((await otherRetry.json() as RoomSceneBinding).active, catalog);
  assert.deepEqual(await otherMonitorRows(), [{ operation: "scene-binding", result: "updated" }]);
  await checkActive(targetA, modelA, archive);
  const catalogBound = await bind(beforeCatalog, catalog);
  assert.equal(catalogBound.status, 200, await catalogBound.clone().text());
  assert.deepEqual(await manifestScene(), { url: `${catalogOrigin}/good/scene.json` });
  assert.equal((await bind(await catalogBound.json(), targetA)).status, 200);
  await checkActive(targetA, modelA, archive);
  const monitor = await apiRequest(replica, `${path}/monitor`, "GET", undefined, token);
  assert.equal((await monitor.json() as RoomMonitor).configuration.sceneVersion, "v1");

  assert.equal(await storage.deleteRoom(roomId), true);
  assert.equal((await pool.query("select 1 from room_scene_versions where room_id=$1", [roomId])).rowCount, 0);
});

test("room pages in memory expose only the allowed projection without entering the room", { timeout: 120_000 }, async t => {
  const api = await startApiProcess(env);
  t.after(() => api.stop());
  const legacy = await create(api, "legacy-public");
  assert.equal(legacy.roomLink, `${origin}/rooms/legacy-public`);
  assert.equal(legacy.aboutUrl, `${legacy.roomLink}/about`);
  await create(api, "legacy-unlisted", { visibility: "unlisted" });
  await create(api, "legacy-private", { visibility: "private" });
  await create(api, "legacy-guest-closed", { visibility: "public", guestAllowed: false });
  await create(api, "legacy-disabled", { status: "disabled" });
  await create(api, "published-unlisted", {
    pageVisibility: "public", visibility: "unlisted", sceneBundleUrl: "https://example.test/scene.json",
    sessionControl: { hostParticipantId: "fixture-host" }
  });
  await create(api, "published-public", { pageVisibility: "public" });
  await create(api, "published-invite-only", { pageVisibility: "public", visibility: "public", guestAllowed: false });
  await create(api, "published-disabled", { pageVisibility: "public", status: "disabled" });
  await create(api, "protected-page", { pageVisibility: "authenticated", visibility: "public" });
  await create(api, "protected-personal", { pageVisibility: "public", visibility: "public",
    templateId: "personal-workspace-basic", roomType: "personal", ownerParticipantId: "fixture-owner" });
  assert.deepEqual(await create(api, "invalid-page-mode", { pageVisibility: null }, 400), { error: "invalid_page_visibility" });

  assert.deepEqual(await page(api, "legacy-public"), legacyPage("legacy-public"));
  assert.deepEqual(await page(api, "demo-room"), { status: 200, body: { name: "Demo Room", joinUrl: "/rooms/demo-room" } });
  assert.deepEqual(await page(api, "published-unlisted", "GET", "?invite=fixture&debug=1#grant=fixture"), publishedPage("published-unlisted"));
  assert.deepEqual(await page(api, "published-public"), publishedPage("published-public"));
  assert.deepEqual(await page(api, "published-invite-only"), publishedPage("published-invite-only", "restricted"));
  assert.deepEqual(await page(api, "published-disabled"), publishedPage("published-disabled", "unavailable", null));
  assert.deepEqual(await page(api, "published-unlisted", "HEAD"), { status: 200, body: null });
  for (const roomId of ["legacy-unlisted", "legacy-private", "legacy-guest-closed", "legacy-disabled", "protected-page",
    "protected-personal", "invalid-page-mode", "unrecorded-virtual-room", "%FF", "%00"]) {
    assert.deepEqual(await page(api, roomId), denied, roomId);
    assert.deepEqual(await page(api, roomId, "HEAD"), hiddenHead, roomId);
  }
  const list = await (await fetch(`${api.baseUrl}/api/rooms`)).json() as {
    items: { roomId: string; roomLink: string; aboutUrl?: string }[];
  };
  assert.ok(list.items.some(room => room.roomId === "legacy-public"));
  assert.ok(!list.items.some(room => ["published-unlisted", "unrecorded-virtual-room", "protected-page"].includes(room.roomId)));
  const oldInviteOnly = list.items.find(room => room.roomId === "legacy-guest-closed");
  assert.equal(oldInviteOnly?.roomLink, `${origin}/rooms/legacy-guest-closed`);
  assert.equal(oldInviteOnly?.aboutUrl, undefined);
  assert.equal(list.items.find(room => room.roomId === "published-invite-only")?.aboutUrl, `${origin}/rooms/published-invite-only/about`);
  const policyDisabled = await startApiProcess({ ...env, ROOM_ACCESS_POLICY_ENABLED: "false" });
  t.after(() => policyDisabled.stop());
  await create(policyDisabled, "unlisted-flag-off", { visibility: "unlisted", pageVisibility: "public" });
  const { items } = await (await apiRequest(policyDisabled, "/api/rooms", "GET")).json();
  assert.ok(!items.some((room: { roomId: string }) => room.roomId === "unlisted-flag-off"));
});

test("room page settings and live room lifecycle use one PostgreSQL snapshot; failed creation and deletion leave no settings", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 240_000
}, async t => {
  const { pool, storage, start } = await postgresFixture(t);
  const api = await start();
  await create(api, "legacy-pg-public", { visibility: "public" });
  await create(api, "legacy-pg-unspecified");
  await create(api, "pg-protected", { visibility: "unlisted", pageVisibility: "authenticated" });
  await create(api, "pg-public", { visibility: "public", pageVisibility: "public" });
  await create(api, "pg-private", { visibility: "private", pageVisibility: "public" });
  const managedTenant = "pt_01JABCDEFGHJKMNPQRSTVWXYZ1";
  await storage.upsertIntegrationTenant({ tenantId: managedTenant, managedBy: "page-test-portal", displayName: "Portal tenant" });
  await storage.createAdministrativeRoom({ roomId: "pg-managed-tenant", name: "Managed tenant's room", tenantId: managedTenant,
    visibility: "public" }, "public");
  await pool.query("update rooms set visibility='legacy-undefined' where room_id='legacy-pg-unspecified'");
  assert.deepEqual(await page(api, "legacy-pg-public"), legacyPage("legacy-pg-public"));
  assert.deepEqual(await page(api, "legacy-pg-unspecified"), denied);
  assert.deepEqual(await page(api, "pg-protected"), denied);
  assert.deepEqual(await page(api, "pg-private"), denied);
  assert.deepEqual(await page(api, "pg-managed-tenant"), denied);
  assert.deepEqual((await storage.readRoomPageSource("pg-private"))?.settings, settings("authenticated", 1));
  assert.deepEqual(await page(api, "pg-public"), publishedPage("pg-public"));

  await storage.identityProtocol.raise(2);
  const scope = { tenantId, roomId: "pg-public" };
  const locked = await storage.roomIdentities.transition(scope, operator, 0, { type: "lock" });
  assert.deepEqual(await page(api, scope.roomId), publishedPage(scope.roomId, "restricted"));
  await storage.roomIdentities.transition(scope, operator, locked.revision, { type: "end" });
  assert.deepEqual(await page(api, scope.roomId), publishedPage(scope.roomId, "ended", null));

  // Refuse the settings insert after the room insert to prove the whole creation rolls back.
  await pool.query("alter table room_page_settings add check (room_id <> 'page-write-rejected')");
  await create(api, "page-write-rejected", { pageVisibility: "public" }, 400);
  assert.equal(await storage.getRoom("page-write-rejected"), null);
  assert.equal(await storage.getRoom("virtual-pg-room"), null);
  assert.deepEqual(await page(api, "virtual-pg-room"), denied);
  assert.equal(await storage.getRoom("virtual-pg-room"), null);

  assert.equal(await storage.deleteRoom("pg-protected"), true);
  await create(api, "pg-protected", { visibility: "public" });
  assert.equal((await storage.readRoomPageSource("pg-protected"))?.settings, null);
  assert.deepEqual(await page(api, "pg-protected"), legacyPage("pg-protected"));

  // Keep the fixture table on search_path so the probe cannot fall back to a public schema's table.
  await pool.query("alter table room_page_settings rename column description to unavailable_description");
  assert.deepEqual(await page(api, "pg-public"), { status: 503, body: { error: "room_page_unavailable" } });
});

test("previous API and candidate API complete a PostgreSQL rollback cycle without reviving room page access", {
  skip: !postgresUrl && !process.env.CI && "VRATA_TEST_POSTGRES_URL is not set",
  timeout: 480_000
}, async t => {
  assert.ok(postgresUrl);
  assert.ok(previousApi, "Set VRATA_ROOM_PAGES_ROLLBACK_API_ENTRY to the exact previous API build");
  const { pool, storage, start, replicas } = await postgresFixture(t);
  const previousStorageUrl = pathToFileURL(resolve(dirname(previousApi), "storage.js")).href;
  const previousBuild = await import(previousStorageUrl) as typeof import("./storage.js");
  const previousStorage = new previousBuild.PostgresStorage(pool);
  t.diagnostic("initializing previous storage");
  await previousStorage.init();
  t.diagnostic("raising previous identity floor");
  await previousStorage.identityProtocol.raise(2);

  let current: ApiProcess | undefined;
  const stopCurrent = async () => {
    const running = current;
    current = undefined;
    assert.ok(running, "each release transition must stop the one running API");
    await running.stop();
    const index = replicas.indexOf(running);
    if (index >= 0) replicas.splice(index, 1);
  };
  const startPrevious = async () => {
    assert.equal(current, undefined);
    // The initial previous release gives every standard-room owner slot VR owner
    // semantics. Never run it with a standard-room page owner still assigned.
    const owners = await pool.query(`select r.room_id as "roomId" from rooms r
      where coalesce(r.room_type,'standard')='standard' and (r.owner_participant_id is not null or exists (
        select 1 from room_identity_authority_v2 a where a.tenant_id=r.tenant_id and a.room_id=r.room_id
          and a.owner_identity_id is not null)) order by r.room_id`);
    assert.deepEqual(owners.rows, []);
    t.diagnostic("starting previous API");
    current = await start({}, previousApi);
    t.diagnostic("previous API ready");
    return current;
  };
  const startCandidate = async () => {
    assert.equal(current, undefined);
    t.diagnostic("starting candidate API");
    current = await start();
    t.diagnostic("candidate API ready");
    return current;
  };

  type RuntimeAdmission = { identityCredential: string; token: string; participantId: string; isOwner?: boolean };
  const admit = async (at: ApiProcess, roomId: string, credential: string): Promise<RuntimeAdmission> => {
    const response = await apiRequest(at, "/api/tokens/state", "POST", { identityProtocolVersion: 2, roomId, identityCredential: credential });
    assert.equal(response.status, 200);
    return await response.json() as RuntimeAdmission;
  };
  const manifest = async (at: ApiProcess, roomId: string, token: string) => {
    const response = await apiRequest(at, `/api/rooms/${roomId}/manifest`, "GET", undefined, token);
    assert.equal(response.status, 200);
    return await response.json();
  };

  // Start with data and a real direct-link runtime session written by the exact
  // previous release. All later phases use this same schema and these same rows.
  const previous = await startPrevious();
  const oldRoomId = "before-room-pages";
  const oldRoom = await create(previous, oldRoomId, { visibility: "public" });
  const oldRoomLink = `${origin}/rooms/${oldRoomId}`;
  assert.equal(oldRoom.roomLink, oldRoomLink);
  const adminHeaders = { "x-vrata-admin-token": adminToken };
  const oldInviteResponse = await apiRequest(previous, `/api/rooms/${oldRoomId}/invites`, "POST",
    { role: "member", expiresInSeconds: 86_400 }, undefined, adminHeaders);
  assert.equal(oldInviteResponse.status, 201);
  const oldInviteLink = (await oldInviteResponse.json() as { inviteLink: string }).inviteLink;
  const oldInviteToken = new URL(oldInviteLink).searchParams.get("invite")!;
  const oldEntryResponse = await apiRequest(previous, "/api/tokens/state", "POST", {
    identityProtocolVersion: 2, roomId: oldRoomId, displayName: "Previous direct visitor", inviteToken: oldInviteToken
  });
  assert.equal(oldEntryResponse.status, 200);
  let oldCredential = (await oldEntryResponse.json() as RuntimeAdmission).identityCredential;
  const oldParticipantId = (await admit(previous, oldRoomId, oldCredential)).participantId;
  const oldManifest = await manifest(previous, oldRoomId, (await admit(previous, oldRoomId, oldCredential)).token);
  assert.equal(oldManifest.roomId, oldRoomId);
  await stopCurrent();

  const candidate = await startCandidate();
  assert.deepEqual(await page(candidate, oldRoomId), legacyPage(oldRoomId));
  let oldRuntime = await admit(candidate, oldRoomId, oldCredential);
  assert.equal(oldRuntime.participantId, oldParticipantId);
  oldCredential = oldRuntime.identityCredential;
  assert.equal((await manifest(candidate, oldRoomId, oldRuntime.token)).roomId, oldRoomId);

  // A personal room is deliberate: only personal-room owners may exist while
  // the exact previous binary runs. Ordinary rooms above never get page owners.
  const personalResponse = await apiRequest(candidate, "/api/personal-room", "POST", {
    identityProtocolVersion: 2, tenantId, displayName: "Rollback owner", pageVisibility: "authenticated"
  });
  assert.equal(personalResponse.status, 201);
  const personal = await personalResponse.json() as {
    room: { roomId: string; visibility: string; guestAllowed: boolean }; identityCredential: string;
  };
  const roomId = personal.room.roomId;
  let ownerCredential = personal.identityCredential;
  assert.equal(personal.room.visibility, "private");
  assert.equal(personal.room.guestAllowed, false);
  assert.deepEqual(await page(candidate, roomId), denied);
  const publicRooms = await (await apiRequest(candidate, "/api/rooms", "GET")).json() as { items: { roomId: string }[] };
  assert.equal(publicRooms.items.some(room => room.roomId === roomId), false);
  const pagePath = `/api/v1/rooms/${roomId}`;
  const pageSession = async (at: ApiProcess, credential: string) => {
    const response = await apiRequest(at, `${pagePath}/page-session`, "POST", { identityCredential: credential });
    assert.equal(response.status, 201);
    return (await response.json() as { token: string }).token;
  };
  const ownerPageToken = await pageSession(candidate, ownerCredential);
  let ownerRuntime = await admit(candidate, roomId, ownerCredential);
  assert.equal(ownerRuntime.isOwner, true);
  ownerCredential = ownerRuntime.identityCredential;

  const delegateInviteResponse = await apiRequest(candidate, `/api/rooms/${roomId}/invites`, "POST",
    { role: "member", expiresInSeconds: 3600 }, ownerRuntime.token);
  assert.equal(delegateInviteResponse.status, 201);
  const delegateInvite = new URL((await delegateInviteResponse.json() as { inviteLink: string }).inviteLink).searchParams.get("invite")!;
  const delegateEntryResponse = await apiRequest(candidate, "/api/tokens/state", "POST", {
    identityProtocolVersion: 2, roomId, displayName: "Revoked administrator", inviteToken: delegateInvite
  });
  assert.equal(delegateEntryResponse.status, 200);
  const delegateEntry = await delegateEntryResponse.json() as RuntimeAdmission;
  const admin = async (at: ApiProcess, token: string, expectedStatus = 200) => {
    const response = await apiRequest(at, `${pagePath}/admin`, "GET", undefined, token);
    assert.equal(response.status, expectedStatus);
    return expectedStatus === 200 ? await response.json() : null;
  };
  const control = (token: string, command: RoomPageControlRequest) =>
    apiRequest(candidate, `${pagePath}/admin/controls`, "POST", command, token);
  assert.equal((await control(ownerPageToken, {
    type: "assign-administrator", target: delegateEntry.participantId, expectedRevision: 0
  })).status, 204);
  const delegatePageToken = await pageSession(candidate, delegateEntry.identityCredential);
  await admin(candidate, delegatePageToken);
  const assignedAdmin = await admin(candidate, ownerPageToken);
  const assignmentId = assignedAdmin.roomControls.roster.items[0].assignmentId as string;
  assert.equal((await control(ownerPageToken, {
    type: "revoke-administrator", target: assignmentId, expectedRevision: 1
  })).status, 204);
  await admin(candidate, delegatePageToken, 404);
  assert.equal((await apiRequest(candidate, `${pagePath}/page`, "GET", undefined, delegatePageToken)).status, 404);

  const description = "Closed rollback card";
  const settingsResponse = await apiRequest(candidate, `${pagePath}/admin/page`, "PATCH", {
    expectedRevision: 1, description, showCount: true, showNames: true
  }, ownerPageToken);
  assert.equal(settingsResponse.status, 200);
  const savedSettings = { ...settings("authenticated", 3, description), showCount: true, showNames: true };
  const imageBytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: "navy" } }).png().toBuffer();
  const imageUpload = await uploadImage(candidate, pagePath, ownerPageToken, 2, imageBytes);
  assert.equal(imageUpload.status, 201);
  const image = (await imageUpload.json() as ImageReceipt).images[0]!;
  assert.equal((await apiRequest(candidate, image.url, "GET")).status, 404);
  const protectedImage = await apiRequest(candidate, image.url, "GET", undefined, ownerPageToken);
  assert.equal(protectedImage.status, 200);
  const protectedImageBytes = Buffer.from(await protectedImage.arrayBuffer());
  assert.ok(protectedImageBytes.length > 0);

  const issueKey = async (scopes: RoomReadScope[]) => {
    const response = await apiRequest(candidate, `${pagePath}/admin/read-keys`, "POST",
      { scopes, expiresInSeconds: 86_400 }, ownerPageToken);
    assert.equal(response.status, 201);
    return await response.json() as IssuedRoomReadKey;
  };
  const activeKey = await issueKey(["page:read", "monitor:read"]);
  const revokedKey = await issueKey(["monitor:read"]);
  assert.equal((await apiRequest(candidate, `${pagePath}/monitor`, "GET", undefined, activeKey.token)).status, 200);
  assert.equal((await apiRequest(candidate, `${pagePath}/admin/read-keys/${revokedKey.id}`, "DELETE", undefined, ownerPageToken)).status, 204);
  assert.equal((await apiRequest(candidate, `${pagePath}/monitor`, "GET", undefined, revokedKey.token)).status, 401);

  const sceneVersionsPath = `${pagePath}/admin/scene-versions`;
  const archiveA = roomScenePackage("Rollback A");
  const archiveB = roomScenePackage("Rollback B", undefined, 2);
  const upload = async (version: string, archive: Buffer) => {
    const response = await uploadScene(candidate, sceneVersionsPath, ownerPageToken, version, archive);
    assert.equal(response.status, 201);
    return await response.json() as RoomSceneVersion;
  };
  const versionA = await upload("A", archiveA);
  const versionB = await upload("B", archiveB);
  assert.equal(versionA.archiveSha256, createHash("sha256").update(archiveA).digest("hex"));
  assert.equal(versionB.archiveSha256, createHash("sha256").update(archiveB).digest("hex"));
  const sceneLibrary = async (at: ApiProcess) => {
    const response = await apiRequest(at, sceneVersionsPath, "GET", undefined, ownerPageToken);
    assert.equal(response.status, 200);
    return await response.json() as RoomSceneLibrary;
  };
  const activate = async (at: ApiProcess, target: RoomSceneChoice) => {
    const before = (await sceneLibrary(at)).binding;
    const response = await apiRequest(at, `${pagePath}/admin/scene-binding`, "PATCH", {
      expectedRevision: before.revision, expectedActive: before.active, target
    }, ownerPageToken);
    assert.equal(response.status, 200);
    return await response.json() as RoomSceneBinding;
  };
  await activate(candidate, { source: "library", archiveSha256: versionA.archiveSha256 });
  await activate(candidate, { source: "library", archiveSha256: versionB.archiveSha256 });

  // Restore a persisted HTTP binding through the candidate admin API. The local
  // static fixture lets the previous release read the same compatible scene.
  const restoredArchive = roomScenePackage("Rollback restored HTTP");
  const sceneHost = createServer((request, response) => {
    const content = request.url === "/rollback/scene.json" ? readRoomSceneFile(restoredArchive, "scene.json")
      : request.url === "/rollback/scene.glb" ? readRoomSceneFile(restoredArchive, "scene.glb") : null;
    if (!content) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-type": request.url!.endsWith(".glb") ? "model/gltf-binary" : "application/json" });
    response.end(content);
  });
  await new Promise<void>(resolve => sceneHost.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => sceneHost.close(() => resolve())));
  const restoredUrl = `http://127.0.0.1:${(sceneHost.address() as { port: number }).port}/rollback/scene.json`;
  const restoredBundle = { bundleId: "rollback-http", version: "restored" } as const;
  await storage.createSceneBundle({ ...restoredBundle, storageKey: "rollback-http/restored/scene.json",
    publicUrl: restoredUrl, provider: "minio-default" });
  await activate(candidate, { source: "catalog", ...restoredBundle });
  ownerRuntime = await admit(candidate, roomId, ownerCredential);
  ownerCredential = ownerRuntime.identityCredential;
  assert.equal((await manifest(candidate, roomId, ownerRuntime.token)).sceneBundle.url, restoredUrl);
  // The release rollback procedure revokes new read credentials before the old
  // binary starts. Re-deploying the candidate must not resurrect them.
  assert.equal((await apiRequest(candidate, `${pagePath}/admin/read-keys/${activeKey.id}`, "DELETE", undefined, ownerPageToken)).status, 204);
  await stopCurrent();

  const rolledBack = await startPrevious();
  const anonymousMetadata = await apiRequest(rolledBack, `/api/rooms/${oldRoomId}`, "GET");
  assert.equal(anonymousMetadata.status, 409);
  assert.deepEqual(await anonymousMetadata.json(), { error: "identity_required", reason: "identity_upgrade_required" });
  const oldMetadataResponse = await apiRequest(rolledBack, `/api/rooms/${oldRoomId}`, "GET", undefined, undefined, adminHeaders);
  const oldMetadataText = await oldMetadataResponse.text();
  assert.equal(oldMetadataResponse.status, 200, oldMetadataText);
  assert.equal(JSON.parse(oldMetadataText).roomLink, oldRoomLink);
  const directLinkResponse = await apiRequest(rolledBack, "/api/tokens/state", "POST", {
    identityProtocolVersion: 2, roomId: oldRoomId, displayName: "Previous returning visitor", inviteToken: oldInviteToken
  });
  assert.equal(directLinkResponse.status, 200);
  oldRuntime = await admit(rolledBack, oldRoomId, oldCredential);
  assert.equal(oldRuntime.participantId, oldParticipantId);
  oldCredential = oldRuntime.identityCredential;
  assert.equal((await manifest(rolledBack, oldRoomId, oldRuntime.token)).roomId, oldRoomId);

  const recoveredResponse = await apiRequest(rolledBack, "/api/personal-room", "POST", {
    identityProtocolVersion: 2, tenantId, roomId, identityCredential: ownerCredential
  });
  const recoveredText = await recoveredResponse.text();
  assert.equal(recoveredResponse.status, 200, recoveredText);
  ownerCredential = (JSON.parse(recoveredText) as { identityCredential: string }).identityCredential;
  const previousOwnerRuntime = await admit(rolledBack, roomId, ownerCredential);
  assert.equal(previousOwnerRuntime.isOwner, true);
  ownerCredential = previousOwnerRuntime.identityCredential;
  assert.equal((await manifest(rolledBack, roomId, previousOwnerRuntime.token)).sceneBundle.url, restoredUrl);
  const restoredManifestResponse = await fetch(restoredUrl, { signal: AbortSignal.timeout(10_000) });
  assert.equal(restoredManifestResponse.status, 200);
  assert.deepEqual(Buffer.from(await restoredManifestResponse.arrayBuffer()), readRoomSceneFile(restoredArchive, "scene.json"));
  const restoredModelResponse = await fetch(new URL("scene.glb", restoredUrl), { signal: AbortSignal.timeout(10_000) });
  assert.equal(restoredModelResponse.status, 200);
  assert.deepEqual(Buffer.from(await restoredModelResponse.arrayBuffer()), readRoomSceneFile(restoredArchive, "scene.glb"));

  // New page and read-key credentials must not become runtime credentials when
  // presented to an existing protected route or admission on the old release.
  for (const credential of [ownerPageToken, delegatePageToken, activeKey.token, revokedKey.token]) {
    const refusedManifest = await apiRequest(rolledBack, `/api/rooms/${roomId}/manifest`, "GET", undefined, credential);
    assert.ok([401, 409].includes(refusedManifest.status), `old manifest accepted a new credential: HTTP ${refusedManifest.status}`);
    const admission = await apiRequest(rolledBack, "/api/tokens/state", "POST", {
      identityProtocolVersion: 2, roomId, identityCredential: credential
    });
    assert.ok([400, 401, 403, 404, 409].includes(admission.status), `old admission accepted a new credential: HTTP ${admission.status}`);
    assert.equal(Object.hasOwn(await admission.json(), "token"), false);
  }

  // The previous release has none of the new page/read-key/image/scene-file
  // routes. Neither active nor revoked candidate credentials may gain access.
  for (const credential of [ownerPageToken, delegatePageToken, activeKey.token, revokedKey.token]) {
    const missingPage = await apiRequest(rolledBack, `${pagePath}/page`, "GET", undefined, credential);
    assert.ok([404, 409].includes(missingPage.status), `old page route exposed room data: HTTP ${missingPage.status}`);
  }
  assert.equal((await apiRequest(rolledBack, `${pagePath}/page-session`, "POST",
    { identityCredential: ownerCredential }, undefined, adminHeaders)).status, 404);
  await admin(rolledBack, previousOwnerRuntime.token, 404);
  assert.equal((await apiRequest(rolledBack, `${pagePath}/admin/read-keys`, "GET", undefined, previousOwnerRuntime.token)).status, 404);
  assert.equal((await apiRequest(rolledBack, image.url, "GET", undefined, previousOwnerRuntime.token)).status, 404);
  assert.equal((await apiRequest(rolledBack, sceneVersionsPath, "GET", undefined, previousOwnerRuntime.token)).status, 404);
  assert.equal((await apiRequest(rolledBack,
    `/api/rooms/${roomId}/scene-files/${versionA.archiveSha256}/scene.json`, "GET", undefined, previousOwnerRuntime.token)).status, 404);
  await stopCurrent();

  const resumed = await startCandidate();
  assert.deepEqual(await page(resumed, oldRoomId), legacyPage(oldRoomId));
  oldRuntime = await admit(resumed, oldRoomId, oldCredential);
  assert.equal(oldRuntime.participantId, oldParticipantId);
  assert.equal((await manifest(resumed, oldRoomId, oldRuntime.token)).roomId, oldRoomId);
  const resumedAdmin = await admin(resumed, ownerPageToken);
  assert.deepEqual(resumedAdmin.page, {
    ...savedSettings, allowedVisibilities: ["authenticated"], images: [{ id: image.id, alt: "", url: image.url }]
  });
  assert.deepEqual((await storage.readRoomPageSource(roomId))?.settings, savedSettings);
  const resumedPolicy = await storage.getRoom(roomId);
  assert.equal(resumedPolicy?.visibility, "private");
  assert.equal(resumedPolicy?.guestAllowed, false);
  const resumedImage = await apiRequest(resumed, image.url, "GET", undefined, ownerPageToken);
  assert.equal(resumedImage.status, 200);
  assert.deepEqual(Buffer.from(await resumedImage.arrayBuffer()), protectedImageBytes);
  assert.equal((await apiRequest(resumed, `${pagePath}/monitor`, "GET", undefined, activeKey.token)).status, 401);
  assert.equal((await apiRequest(resumed, `${pagePath}/monitor`, "GET", undefined, revokedKey.token)).status, 401);
  await admin(resumed, delegatePageToken, 404);
  const persistedAccess = await pool.query(`select
    (select revoked_at is not null from room_administrator_assignments_v2 where room_id=$1 and assignment_id=$2) as "assignmentRevoked",
    (select count(*)::int from room_read_keys where room_id=$1 and key_id=$3) as "activeKeys",
    (select count(*)::int from room_read_keys where room_id=$1 and key_id=$4) as "revokedKeys"`,
  [roomId, assignmentId, activeKey.id, revokedKey.id]);
  assert.deepEqual(persistedAccess.rows[0], { assignmentRevoked: true, activeKeys: 0, revokedKeys: 0 });
  const persistedArchives = await pool.query<{ version: string; archive_sha256: string; archive: Buffer }>(
    "select version,archive_sha256,archive from room_scene_versions where room_id=$1 order by version", [roomId]);
  assert.deepEqual(persistedArchives.rows, [
    { version: "A", archive_sha256: versionA.archiveSha256, archive: archiveA },
    { version: "B", archive_sha256: versionB.archiveSha256, archive: archiveB }
  ]);
  assert.deepEqual((await sceneLibrary(resumed)).binding.active, { source: "catalog", ...restoredBundle });
  await activate(resumed, { source: "library", archiveSha256: versionB.archiveSha256 });
  ownerRuntime = await admit(resumed, roomId, ownerCredential);
  const activeB = await manifest(resumed, roomId, ownerRuntime.token);
  const modelB = roomSceneManifestPath(roomId, versionB.archiveSha256);
  assert.deepEqual(activeB.sceneBundle, { url: modelB, roomArchiveSha256: versionB.archiveSha256 });
  const sceneB = await apiRequest(resumed, modelB, "GET", undefined, ownerRuntime.token);
  assert.equal(sceneB.status, 200);
  assert.deepEqual(Buffer.from(await sceneB.arrayBuffer()), readRoomSceneFile(archiveB, "scene.json"));
});

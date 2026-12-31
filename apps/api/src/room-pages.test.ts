import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";
import { Pool } from "pg";
import sharp from "sharp";
import type { IssuedRoomReadKey, RoomMonitor, RoomPageControls, RoomPageControlRequest, RoomReadScope } from "@vrata/shared-types";
import { readRoomSceneFile } from "@vrata/asset-pipeline";
import {
  MAX_ROOM_SCENE_VERSIONS, MAX_ROOM_SCENE_ZIP_BYTES, roomSceneManifestPath,
  type ActiveRoomScene, type RoomSceneBinding, type RoomSceneBindingTarget, type RoomSceneChoice, type RoomSceneLibrary, type RoomSceneVersion
} from "@vrata/shared-types";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";

import { ROOM_SCENE_FILES_ROUTE, serveRoomSceneFile } from "./room-scene-files.js";
import { serveRoomSceneLibrary } from "./room-page-scene-library.js";
import { pageCredential } from "./room-pages.js";
import { runBuiltInRoomPageCommand } from "./builtin-room-page-cli.js";
import { MediaBoundaryChanged } from "./identity/effect-write-guard.js";
import { PostgresStorage } from "./storage.js";
import { createStoredZip } from "./stored-zip.js";
import { startApiProcess, type ApiProcess } from "./testing/api-process.js";
import { roomSceneModel, roomScenePackage } from "./testing/room-scene-package.js";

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
const legacyPage = (roomId: string) => ({ status: 200, body: { name: roomId, joinUrl: `/rooms/${roomId}` } });
const publishedPage = (roomId: string, status = "ready", joinUrl: string | null = `/rooms/${roomId}`) => ({
  status: 200, body: { name: roomId, description: "", status, joinUrl, images: [] }
});
const settings = (visibility = "authenticated", revision = 0, description = "") =>
  ({ visibility, revision, description, showCount: false, showNames: false });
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

async function referenceAssetMirror(t: TestContext) {
  const tool = new URL("../../../tools/fetch-reference-template-fixtures.mjs", import.meta.url);
  const { loadReferenceTemplateFixtures } = await import(tool.href);
  const files: Map<string, { bytes: Buffer; type: string }> = await loadReferenceTemplateFixtures();
  const mirror = {
    url: "",
    async read(_path: string, bytes: Buffer): Promise<Buffer | null> { return bytes; }
  };
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    const file = files.get(path);
    const bytes = file && await mirror.read(path, file.bytes);
    response.writeHead(bytes ? 200 : 404, { "content-type": file?.type ?? "text/plain" });
    response.end(bytes ?? undefined);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  mirror.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return mirror;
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

test("a permanent demo enforces an optional guest limit across replicas and releases places on leave or expiry", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const catalogId = "personal-workspace";
  const roomId = `shared-demo-${catalogId}`;
  const binding = { catalogId, templateId: "personal-room-basic", templateVersion: "2.0.0" };
  const config = { VRATA_SHARED_DEMO_ROOMS: JSON.stringify([{ ...binding, guestLimit: 1 }]) };
  // Production already has the foreign keys between templates and their current versions.
  await storage.init();
  const api = await start(config);
  const replica = await start(config);
  assert.equal((await apiRequest(api, "/api/tokens/state", "POST", { roomId, participantId: "old-client" })).status, 426);
  await storage.identityProtocol.raise(2);
  await storage.identityProtocol.raiseMediaCodec(3);

  const admit = (server: ApiProcess, identityCredential?: string) =>
    apiRequest(server, "/api/tokens/state", "POST", { roomId, identityProtocolVersion: 2, displayName: "Visitor", identityCredential });
  const status = async (count: number, available: boolean, capacity: number | null = 1) => {
    const response = await apiRequest(replica, `/api/v1/demo-rooms/${catalogId}`, "GET");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { roomId, sceneReleaseId: "personal-workspace-v1@0.4.2", count, capacity, available });
  };
  const [first, second] = await Promise.all([admit(api), admit(replica)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 429]);
  const visitor = await (first.ok ? first : second).json();
  assert.equal((await (first.ok ? second : first).json()).reason, "capacity_full");
  await status(0, false);
  const resumed = await admit(replica, visitor.identityCredential);
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).participantId, visitor.participantId);
  const manifest = await apiRequest(api, `/api/rooms/${roomId}/manifest`, "GET", undefined, visitor.token);
  assert.equal(manifest.status, 200);
  const scene = await manifest.json();
  assert.equal(scene.roomType, "standard");
  assert.equal(scene.templateSnapshot.assetLock.sceneReleaseId, "personal-workspace-v1@0.4.2");
  assert.equal((await storage.getTemplateVersion("personal-room-basic", "2.0.0"))?.defaults?.guestAllowed, false);

  const heartbeat = (server: ApiProcess, method: "PUT" | "DELETE", tab: string) =>
    apiRequest(server, `/api/rooms/${roomId}/presence/${visitor.participantId}?connection=${tab}`, method,
      method === "PUT" ? { displayName: "Visitor", rootTransform: { x: 0, y: 0, z: 0 } } : undefined, visitor.token);
  const tabA = "1234567890abcdef", tabB = "fedcba0987654321";
  assert.equal((await heartbeat(api, "PUT", tabA)).status, 200);
  assert.equal((await heartbeat(replica, "PUT", tabB)).status, 200);
  assert.equal((await heartbeat(api, "DELETE", tabA)).status, 200);
  await status(1, false);
  assert.equal((await heartbeat(replica, "DELETE", tabB)).status, 200);
  await status(0, true);
  assert.equal((await heartbeat(api, "PUT", tabA)).status, 409);
  assert.equal((await (await admit(replica, visitor.identityCredential)).json()).reason, "shared_demo_visit_ended");

  const next = await admit(replica);
  assert.equal(next.status, 200, replica.logs());
  assert.notEqual((await next.json()).participantId, visitor.participantId);
  await pool.query(`update shared_demo_visits set expires_at=statement_timestamp() where room_id=$1`, [roomId]);
  await status(0, true);
  const current = await admit(api);
  assert.equal(current.status, 200);
  const currentVisitor = await current.json();
  const { rows } = await pool.query(`select
    (select count(*)::integer from shared_demo_visits where room_id=$1) as visits,
    (select count(*)::integer from room_identities_v2 where room_id=$1) as identities`, [roomId]);
  assert.deepEqual(rows, [{ visits: 1, identities: 0 }]);

  const limitedRoom = (await storage.getRoom(roomId))!;
  await start({ VRATA_SHARED_DEMO_ROOMS: JSON.stringify([binding]) });
  const unlimitedRoom = (await storage.getRoom(roomId))!;
  assert.equal(unlimitedRoom.sharedDemo?.capacity, null);
  assert.notEqual(unlimitedRoom.sharedDemo?.mediaEpoch, limitedRoom.sharedDemo?.mediaEpoch);
  const mediaBoundary = (await storage.identityProtocol.mediaBoundary())!;
  const incarnation = (await storage.roomIdentities.mediaIncarnation(limitedRoom))!;
  const pin = { codec: 3 as const, namespace: mediaBoundary.namespace, incarnation };
  await assert.rejects(storage.releaseMediaGrant(limitedRoom, { ...pin, accessEpoch: limitedRoom.sharedDemo!.mediaEpoch }, () => {
    assert.fail("A credential for the previous media room must not be released");
  }), MediaBoundaryChanged);
  await storage.releaseMediaGrant(unlimitedRoom, { ...pin, accessEpoch: unlimitedRoom.sharedDemo!.mediaEpoch }, () => undefined);
  const sameVisitor = await admit(api, currentVisitor.identityCredential);
  assert.equal(sameVisitor.status, 200);
  assert.equal((await sameVisitor.json()).participantId, currentVisitor.participantId);
  assert.equal((await admit(replica)).status, 200);
  await status(0, true, null);
  await start(config);
  assert.equal((await admit(api)).status, 429);
  await status(0, false);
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
  // Keep the independent visitor present after the 40 requests on the first visitor's tabs.
  assert.equal((await heartbeat(replica, second)).status, 200);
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

test("operator publishes a built-in public card atomically without changing room access", { skip: !postgresUrl }, async t => {
  const { pool, storage, start } = await postgresFixture(t);
  const api = await start();
  const roomId = "demo-room";
  const original = await storage.getRoom(roomId);
  const imageSha = "a".repeat(40);
  const operatorEnv = { POSTGRES_URL: pool.options.connectionString, VRATA_DEPLOY_SHA: imageSha };
  const screenshot = await sharp({ create: { width: 20, height: 12, channels: 3, background: "blue" } }).png().toBuffer();
  const description = "Public demo room";
  const publish = (room = roomId, revision = "0", text = description, image = screenshot) =>
    runBuiltInRoomPageCommand(["publish", tenantId, room, imageSha, revision, text, "image/png"], Readable.from([image]), operatorEnv);

  await assert.rejects(publish(roomId, "0", description, Buffer.from("invalid")), /invalid_room_page_image/);
  assert.equal((await storage.readRoomPageSource(roomId))?.settings, null);
  await assert.rejects(publish("avatar-fitting-room"), /builtin_room_is_not_public/);
  await create(api, "other-public-room");
  await assert.rejects(publish("other-public-room"), /not_a_builtin_room/);
  const receipt = await publish();
  assert.deepEqual(receipt, { action: "updated", tenantId, roomId, imageSha, revision: 1, imageCount: 1,
    description, visibility: "public", showCount: true, showNames: false });
  assert.deepEqual(await publish(), { ...receipt, action: "unchanged" });
  await assert.rejects(publish(roomId, "0", "Different description"), /builtin_room_page_conflict/);
  assert.deepEqual(await storage.getRoom(roomId), original);

  const card = await page(api, roomId);
  assert.equal(card.status, 200);
  const payload = card.body as { description: string; joinUrl: string; images: { url: string }[]; presence: object };
  assert.equal(payload.description, description);
  assert.equal(payload.joinUrl, `/rooms/${roomId}`);
  assert.ok(payload.presence);
  assert.ok(!("names" in payload.presence));
  assert.equal(payload.images.length, 1);
  const thumbnail = await fetch(`${api.baseUrl}${payload.images[0]?.url}`);
  assert.equal(thumbnail.status, 200);
  assert.equal(thumbnail.headers.get("content-type"), "image/webp");
  assert.equal((await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata()).width, 20);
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
  const originalArchive = roomScenePackage("Legacy original");
  const glb = roomSceneModel(1, "triangle.bin");
  const binaryOffset = 20 + glb.readUInt32LE(12);
  const legacyModel = glb.subarray(20, binaryOffset);
  const legacyBuffer = glb.subarray(binaryOffset + 8);
  const legacyManifest = { ...JSON.parse(readRoomSceneFile(originalArchive, "scene.json")!.toString()),
    glbPath: "../model/scene.gltf", spawnPoints: [] };
  let originalModelAvailable = true;
  let originalManifest = legacyManifest;
  const originalHost = createServer((request, response) => {
    if (request.url === "/scene.json" || request.url === "/model/scene.gltf") {
      response.writeHead(302, { location: request.url === "/scene.json" ? "/original/manifest.json" : "/assets/scene.gltf" });
      response.end();
      return;
    }
    const bytes = request.url === "/original/manifest.json" ? Buffer.from(JSON.stringify(originalManifest))
      : request.url === "/assets/scene.gltf" && originalModelAvailable ? legacyModel
        : request.url === "/assets/triangle.bin" ? legacyBuffer : undefined;
    response.writeHead(bytes ? 200 : 404);
    response.end(bytes);
  });
  originalHost.listen(0, "127.0.0.1");
  await once(originalHost, "listening");
  t.after(() => new Promise<void>(resolve => originalHost.close(() => resolve())));
  const sceneBundleUrl = `http://127.0.0.1:${(originalHost.address() as { port: number }).port}/scene.json`;
  await create(api, roomId, { pageVisibility: "public", sceneBundleUrl });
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
  const badManifest = createStoredZip([
    { name: "scene.json", content: JSON.stringify({ ...manifestWithPreview, preview: undefined, anchors: { mirror: {} } }) },
    { name: "scene.glb", content: readRoomSceneFile(archive, "scene.glb")! }
  ]);
  const invalidMirror = await upload("v1", badManifest);
  assert.equal(invalidMirror.status, 422);
  assert.deepEqual((await invalidMirror.json()).issues, ["invalid_scene_bundle_mirror"]);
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
  const fullLibrary = await library();
  assert.equal(fullLibrary.items.length, MAX_ROOM_SCENE_VERSIONS);
  const released = fullLibrary.items.find(item => item.version.startsWith("last-"))!;
  const waitingArchive = roomScenePackage("Waiting for space");
  const uploadWhileRemoving = async (removedHash: string, expectedRevision: string) => {
    let writing!: () => void;
    const beforeWrite = new Promise<void>(resolve => { writing = resolve; });
    let resume!: () => void;
    const removed = new Promise<void>(resolve => { resume = resolve; });
    const server = createServer((request, response) => {
      const credential = pageCredential(request)!;
      const url = new URL(request.url!, `http://${request.headers.host}`);
      void serveRoomSceneLibrary(request, response, url, roomId, async (write, effect) => {
        if (write) { writing(); await removed; }
        return storage.roomPageSessions.withControls(roomId, credential.hash, write, effect);
      }, () => {}).catch(error => response.destroy(error));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const pending = fetch(`${baseUrl}${modelPath}?version=after-delete`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/zip" },
      body: new Uint8Array(waitingArchive), signal: AbortSignal.timeout(20_000)
    });
    try {
      try {
        await Promise.race([beforeWrite, pending.then(response => assert.fail(`Upload finished early: ${response.status}`))]);
        const query = new URLSearchParams({ archiveSha256: removedHash, expectedRevision });
        assert.equal((await apiRequest(replica, `${modelPath}?${query}`, "DELETE", undefined, token)).status, 204);
      } finally { resume(); }
      const receipt = await pending;
      assert.equal(receipt.status, 201, await receipt.clone().text());
      return await receipt.json() as RoomSceneVersion;
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  };
  const uploadedAfterQuotaRelease = await uploadWhileRemoving(released.archiveSha256, fullLibrary.binding.revision);
  const beforeRetry = await library();
  assert.deepEqual(await uploadWhileRemoving(uploadedAfterQuotaRelease.archiveSha256, beforeRetry.binding.revision),
    uploadedAfterQuotaRelease);
  const beforeFirstBinding = (await library()).binding;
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
  const bind = (before: RoomSceneBinding, target: RoomSceneBindingTarget, server = api, pageToken = token) =>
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
  originalManifest = { ...legacyManifest, spawnPoints: [{ id: "main" }] };
  assert.equal((await bind(beforeFirstBinding, targetA)).status, 503);
  assert.deepEqual((await library()).binding, beforeFirstBinding);
  originalManifest = legacyManifest;
  assert.equal((await sceneRead(modelA)).status, 404, "an uploaded but inactive version stays private");
  const [accepted, stale] = await Promise.all([bind(beforeFirstBinding, targetA), bind(beforeFirstBinding, targetA, replica)]);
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
  let catalogModelAvailable = true;
  let catalogModelRedirect = "/good/assets/scene.glb";
  let dependencyCount = 64;
  const redirectedDependencies: string[] = [];
  const catalogModelRequests: string[] = [];
  const assetHost = createServer(async (req, res) => {
    if (req.url === "/good/scene.json") {
      catalogRequested();
      await held;
      res.end(readRoomSceneFile(archive, "scene.json"));
    } else if (req.url === "/good/scene.glb") {
      if (!catalogModelAvailable) { res.writeHead(404); res.end(); return; }
      res.writeHead(302, { location: catalogModelRedirect });
      res.end();
    } else if (req.url?.includes("/assets/scene.glb")) {
      catalogModelRequests.push(req.url);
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
    } else if (req.url === "/legacy-dependencies/scene.json") {
      const manifest = JSON.parse(readRoomSceneFile(archive, "scene.json")!.toString());
      res.end(JSON.stringify({ ...manifest, glbPath: "scene.gltf" }));
    } else if (req.url === "/legacy-dependencies/scene.gltf") {
      res.writeHead(302, { location: "/legacy-dependencies/assets/scene.gltf" });
      res.end();
    } else if (req.url === "/legacy-dependencies/assets/scene.gltf") {
      const buffers = Array.from({ length: dependencyCount }, (_, index) => ({ uri: `part-${index}.bin`, byteLength: 4 }));
      res.end(JSON.stringify({ asset: { version: "2.0" }, buffers }));
    } else if (req.url?.startsWith("/legacy-dependencies/") && req.url.endsWith(".bin")) {
      redirectedDependencies.push(req.url);
      if (req.url === `/legacy-dependencies/assets/part-${dependencyCount - 1}.bin`) res.writeHead(404);
      res.end(Buffer.alloc(4));
    } else {
      if (req.url === "/missing-buffer/missing.bin") missingBufferLookups++;
      res.writeHead(404); res.end();
    }
  });
  await new Promise<void>(resolve => assetHost.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => assetHost.close(() => resolve())));
  const catalogOrigin = `http://127.0.0.1:${(assetHost.address() as { port: number }).port}`;
  for (const version of ["good", "missing", "broken", "missing-buffer", "legacy-dependencies"]) {
    await storage.createSceneBundle({ bundleId: "test-catalog", version, storageKey: `${version}/scene.json`,
      publicUrl: `${catalogOrigin}/${version}/scene.json`, provider: "minio-default" });
  }
  const catalog = { source: "catalog", bundleId: "test-catalog", version: "good" } as const;
  const setCatalogStatus = (version: string, status = "cleanup-ready") =>
    apiRequest(replica, `/api/scene-bundles/${catalog.bundleId}/versions/${version}/status`, "POST",
      { status }, undefined, { "x-vrata-admin-token": adminToken });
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
  const catalogBinding = await catalogBound.json();
  assert.equal(catalogBinding.canRestoreOriginal, true);
  const repeatedCatalog = await apiRequest(api, `/api/rooms/${roomId}/bind-scene-bundle`, "POST",
    { bundleId: catalog.bundleId, version: catalog.version }, undefined, { "x-vrata-admin-token": adminToken });
  assert.equal(repeatedCatalog.status, 200);
  assert.deepEqual((await library()).binding, catalogBinding);
  assert.equal((await bind(catalogBinding, targetA)).status, 200);
  await checkActive(targetA, modelA, archive);
  assert.ok(catalogModelRequests.includes("/good/assets/scene.glb"));
  const beforeRedirectChecks = (await library()).binding;
  for (const destination of ["/another/assets/scene.glb", "/good/assets/scene.glb?v=1", "/good/assets/scene.glb#model"]) {
    catalogModelRedirect = destination;
    const requestsBefore = catalogModelRequests.length;
    await assertUnavailable(await bind(beforeRedirectChecks, catalog), "room_scene_unavailable");
    assert.equal(catalogModelRequests.length, requestsBefore);
    assert.deepEqual((await library()).binding, beforeRedirectChecks);
  }
  catalogModelRedirect = "/good/assets/scene.glb";
  const legacyDependencies = { ...catalog, version: "legacy-dependencies" };
  await assertUnavailable(await bind(beforeRedirectChecks, legacyDependencies), "room_scene_unavailable");
  assert.deepEqual((await library()).binding, beforeRedirectChecks, "a model with 64 dependencies exceeds the file limit");
  assert.equal(redirectedDependencies.filter(path => path.startsWith("/legacy-dependencies/part-")).length, 63);
  dependencyCount = 63;
  redirectedDependencies.length = 0;
  const legacyBound = await bind(beforeRedirectChecks, legacyDependencies);
  assert.equal(legacyBound.status, 200, await legacyBound.clone().text());
  assert.equal(redirectedDependencies.filter(path => path.startsWith("/legacy-dependencies/assets/")).length, 63);
  assert.equal(redirectedDependencies.filter(path => path.startsWith("/legacy-dependencies/part-")).length, 63);
  assert.equal((await bind(await legacyBound.json() as RoomSceneBinding, targetA)).status, 200);
  const monitor = await apiRequest(replica, `${path}/monitor`, "GET", undefined, token);
  assert.equal((await monitor.json() as RoomMonitor).configuration.sceneVersion, "v1");
  const beforeRestore = (await library()).binding;
  originalModelAvailable = false;
  await assertUnavailable(await bind(beforeRestore, { source: "original" }), "room_scene_unavailable");
  await checkActive(targetA, modelA, archive);
  originalModelAvailable = true;
  originalManifest = { ...legacyManifest, spawnPoints: [{ id: "main" }] };
  await assertUnavailable(await bind(beforeRestore, { source: "original" }), "room_scene_unavailable");
  await checkActive(targetA, modelA, archive);
  originalManifest = legacyManifest;
  const restored = await bind(beforeRestore, { source: "original" });
  assert.equal(restored.status, 200);
  const defaultBinding = await restored.json();
  assert.deepEqual(defaultBinding.active, empty.binding.active);
  assert.equal(defaultBinding.canRestoreOriginal, undefined);
  assert.deepEqual(await manifestScene(), active);
  assert.equal((await sceneRead(modelA)).status, 404);
  assert.deepEqual(await (await bind(defaultBinding, { source: "original" })).json(), defaultBinding);

  // A catalog version saved as the original remains pinned while the ZIP is active.
  await storage.setRoomSceneBundleUrl(tenantId, roomId, `${catalogOrigin}/good/scene.json`);
  assert.equal((await bind((await library()).binding, targetA)).status, 200);
  const withCatalogOriginal = (await library()).binding;
  const cleanup = await setCatalogStatus(catalog.version);
  assert.equal(cleanup.status, 409);
  assert.deepEqual(await cleanup.json(), { error: "scene_bundle_version_still_bound" });
  await assert.rejects(pool.query("update scene_bundles set status='cleanup-ready' where bundle_id=$1 and version=$2",
    [catalog.bundleId, catalog.version]), { code: "23514", message: "scene_bundle_version_still_bound" });
  catalogModelAvailable = false;
  await assertUnavailable(await bind(withCatalogOriginal, { source: "original" }), "room_scene_unavailable");
  assert.deepEqual((await library()).binding, withCatalogOriginal);
  await checkActive(targetA, modelA, archive);
  catalogModelAvailable = true;
  assert.equal((await bind(withCatalogOriginal, { source: "original" })).status, 200);
  assert.deepEqual((await library()).binding.active, catalog);

  // The cleanup request must recheck references after an in-flight binding commits.
  const catalogWriter = await pool.connect();
  let concurrentCleanup: Promise<Response> | undefined;
  try {
    await catalogWriter.query("begin");
    const { rows: [{ pid }] } = await catalogWriter.query<{ pid: number }>("select pg_backend_pid() as pid");
    await catalogWriter.query("update rooms set scene_bundle_url=$2 where room_id=$1", [otherRoom, `${catalogOrigin}/missing/scene.json`]);
    concurrentCleanup = setCatalogStatus("missing");
    void concurrentCleanup.catch(() => undefined);
    const deadline = AbortSignal.timeout(3000);
    while (!(await pool.query("select exists(select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))) as waiting", [pid])).rows[0].waiting) {
      await delay(20, undefined, { signal: deadline });
    }
    await catalogWriter.query("commit");
  } finally {
    await catalogWriter.query("rollback").finally(() => catalogWriter.release());
  }
  assert.equal((await concurrentCleanup).status, 409);
  assert.equal((await storage.listSceneBundleVersions(catalog.bundleId)).find(item => item.version === "missing")?.status, "active");
  assert.equal((await setCatalogStatus("broken")).status, 200);
  const cleaned = await apiRequest(replica, `/api/rooms/${roomId}/bind-scene-bundle`, "POST",
    { bundleId: catalog.bundleId, version: "broken" }, undefined, { "x-vrata-admin-token": adminToken });
  assert.equal(cleaned.status, 409);
  assert.deepEqual((await library()).binding.active, catalog);

  const inlineModel = `data:model/gltf-binary;base64,${readRoomSceneFile(originalArchive, "scene.glb")!.toString("base64")}`;
  const inlineManifest = { ...legacyManifest, glbPath: inlineModel };
  const inlineScene = `data:application/json;base64,${Buffer.from(JSON.stringify(inlineManifest)).toString("base64")}`;
  await storage.setRoomSceneBundleUrl(tenantId, roomId, inlineScene);
  assert.equal((await bind((await library()).binding, targetA)).status, 200);
  assert.equal((await bind((await library()).binding, { source: "original" })).status, 200);
  assert.deepEqual(await manifestScene(), { url: inlineScene });

  // An archive already active before the first page change becomes the original.
  await storage.setRoomSceneBundleUrl(tenantId, roomId, modelA);
  const replacement = await bind((await library()).binding, targetB);
  assert.equal(replacement.status, 200);
  const replacementBinding = await replacement.json();
  assert.equal(replacementBinding.originalArchiveSha256, hash);
  assert.equal((await library()).binding.originalArchiveSha256, hash);
  const deleteOriginal = await apiRequest(api,
    `${modelPath}?${new URLSearchParams({ archiveSha256: hash, expectedRevision: replacementBinding.revision })}`,
    "DELETE", undefined, token);
  assert.equal(deleteOriginal.status, 409);
  assert.deepEqual(await deleteOriginal.json(), { error: "room_scene_version_in_use" });
  await pool.query("update room_scene_versions set archive=$3 where room_id=$1 and archive_sha256=$2",
    [roomId, hash, Buffer.alloc(archive.length)]);
  await assertUnavailable(await bind(replacementBinding, { source: "original" }), "room_page_unavailable");
  await checkActive(targetB, modelB, nextArchive);
  assert.deepEqual((await library()).binding, replacementBinding);
  await pool.query("update room_scene_versions set archive=$3 where room_id=$1 and archive_sha256=$2", [roomId, hash, archive]);
  assert.equal((await bind(replacementBinding, { source: "original" })).status, 200);
  await checkActive(targetA, modelA, archive);

  assert.equal(await storage.deleteRoom(roomId), true);
  assert.equal((await pool.query("select 1 from room_scene_versions where room_id=$1", [roomId])).rowCount, 0);
});

test("a new independent reference room selects and restores an archive without changing its template or sibling", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { storage, pool, start } = await postgresFixture(t);
  const mirror = await referenceAssetMirror(t);
  const api = await start({ ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url });
  await storage.transitionReferenceTemplateCatalog("active");
  await storage.identityProtocol.raise(2);
  const roomId = "reference-scene-room";
  const siblingId = "reference-scene-sibling";
  const { roomLink } = await create(api, roomId, { pageVisibility: "public", visibility: "public" });
  await create(api, siblingId, { pageVisibility: "public", visibility: "public" });
  const scope = { tenantId, roomId };
  const owner = await storage.roomIdentities.create({
    ...scope, displayName: "Scene owner", baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" }
  });
  await storage.roomIdentities.assignFirstOwner(scope, operator, owner.participantId, 0);
  const admin = `/api/v1/rooms/${roomId}/admin`;
  const libraryPath = `${admin}/scene-versions`;
  const bindingPath = `${admin}/scene-binding`;
  const login = await apiRequest(api, `/api/v1/rooms/${roomId}/page-session`, "POST", {
    identityCredential: createRoomIdentityCodec(secret).sign(owner)
  });
  assert.equal(login.status, 201);
  const { token } = await login.json();
  const guest = async (target: string) => {
    const response = await apiRequest(api, "/api/tokens/state", "POST", {
      roomId: target, displayName: "Guest", identityProtocolVersion: 2
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).token as string;
  };
  const manifest = async (target: string, credential: string) => {
    const response = await apiRequest(api, `/api/rooms/${target}/manifest`, "GET", undefined, credential);
    assert.equal(response.status, 200);
    return response.json();
  };
  const original = await manifest(roomId, await guest(roomId));
  const siblingGuest = await guest(siblingId);
  const sibling = await manifest(siblingId, siblingGuest);
  assert.deepEqual(original.sceneBundle, sibling.sceneBundle);
  assert.ok(original.sceneBundle.integrity);
  const archive = roomScenePackage();
  const previous = await apiRequest(api, libraryPath, "GET", undefined, token);
  const { binding: before, catalog, uploadAllowed, canDeleteUnused } = await previous.json() as RoomSceneLibrary;
  assert.equal(uploadAllowed, true);
  assert.equal(canDeleteUnused, true);
  assert.deepEqual(catalog, []);
  const upload = await uploadScene(api, libraryPath, token, "v1", archive);
  assert.equal(upload.status, 201, await upload.clone().text());
  const { archiveSha256 } = await upload.json() as RoomSceneVersion;
  const target = { source: "library", archiveSha256 } as const;
  const bind = (binding: RoomSceneBinding, next: RoomSceneBindingTarget, credential = token) =>
    apiRequest(api, bindingPath, "PATCH", { expectedRevision: binding.revision, expectedActive: binding.active, target: next }, credential);
  const visit = await guest(roomId);
  assert.equal((await uploadScene(api, libraryPath, visit, "v2", archive)).status, 404);
  assert.equal((await bind(before, target, visit)).status, 404);
  assert.equal((await bind(before, target, siblingGuest)).status, 404);
  const physicalManifest = JSON.parse(readRoomSceneFile(archive, "scene.json")!.toString());
  // A version recorded before the runtime manifest check was added cannot replace a working scene.
  const invalidArchive = createStoredZip([
    { name: "scene.json", content: JSON.stringify({ ...physicalManifest, anchors: { mirror: {} } }) },
    { name: "scene.glb", content: readRoomSceneFile(archive, "scene.glb")! }
  ]);
  const invalidHash = createHash("sha256").update(invalidArchive).digest("hex");
  await pool.query(`insert into room_scene_versions (room_id,tenant_id,version,archive_sha256,size_bytes,warnings,archive)
    values ($1,$2,'older-release',$3,$4,'{}',$5)`, [roomId, tenantId, invalidHash, invalidArchive.length, invalidArchive]);
  assert.equal((await bind(before, { source: "library", archiveSha256: invalidHash })).status, 422);
  assert.deepEqual(await manifest(roomId, visit), original);
  const transform = { x: 0, y: 1.6, z: 0 };
  const expectedSurfaces = original.templateSnapshot.defaults.surfaces as Array<{
    surfaceId: string; aspectRatio: { width: number; height: number };
  }>;
  for (const [version, mediaSurfaces] of [
    ["other-board", [{ surfaceId: "other-board", transform, widthM: 2, heightM: 1 }]],
    ["missing-pixels", expectedSurfaces.map(({ surfaceId, aspectRatio }) => ({
      surfaceId, transform, widthM: aspectRatio.width / aspectRatio.height, heightM: 1
    }))],
    ["wrong-pixel-aspect", expectedSurfaces.map(({ surfaceId, aspectRatio }) => ({
      surfaceId, transform, widthM: aspectRatio.width / aspectRatio.height, heightM: 1, widthPx: 1024, heightPx: 1024
    }))]
  ] as const) {
    const archiveWithSurfaces = createStoredZip([
      { name: "scene.json", content: JSON.stringify({ ...physicalManifest, mediaSurfaces }) },
      { name: "scene.glb", content: readRoomSceneFile(archive, "scene.glb")! }
    ]);
    const withSurfaces = await uploadScene(api, libraryPath, token, version, archiveWithSurfaces);
    assert.equal(withSurfaces.status, 201, await withSurfaces.clone().text());
    const rejected = await bind(before, { source: "library", archiveSha256: (await withSurfaces.json()).archiveSha256 });
    assert.equal(rejected.status, 422, await rejected.clone().text());
    assert.deepEqual(await manifest(roomId, visit), original);
  }

  // The binding reads the ZIP before consulting the template for its inherited screens.
  const raced = await uploadScene(api, libraryPath, token, "raced", roomScenePackage("Concurrent ZIP"));
  assert.equal(raced.status, 201);
  const racedHash = (await raced.json() as RoomSceneVersion).archiveSha256;
  const originalPath = new URL(original.sceneBundle.url).pathname;
  const replica = await start({ ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url });
  let arrived!: () => void;
  const reading = new Promise<void>(resolve => { arrived = resolve; });
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  mirror.read = async (path, bytes) => {
    if (path === originalPath) { arrived(); await paused; }
    return bytes;
  };
  const pending = bind(before, { source: "library", archiveSha256: racedHash });
  try {
    await Promise.race([reading, pending.then(response => { throw new Error(`expected_template_read:${response.status}`); })]);
    const archiveWriter = await pool.connect();
    try {
      await archiveWriter.query("begin");
      await archiveWriter.query("lock table room_scene_versions in access exclusive mode");
      const busy = await bind(before, target);
      assert.equal(busy.status, 503);
      assert.deepEqual(await busy.json(), { error: "room_scene_check_busy" });
      assert.equal(busy.headers.get("retry-after"), "5");
    } finally { await archiveWriter.query("rollback").finally(() => archiveWriter.release()); }
    const query = new URLSearchParams({ archiveSha256: racedHash, expectedRevision: before.revision });
    assert.equal((await apiRequest(replica, `${libraryPath}?${query}`, "DELETE", undefined, token)).status, 204);
  } finally { release(); }
  const lostRace = await pending;
  assert.equal(lostRace.status, 409);
  assert.deepEqual(await lostRace.json(), { error: "room_scene_binding_conflict" });
  assert.equal(await storage.readRoomSceneArchive(roomId, tenantId, racedHash), null);
  assert.deepEqual(await manifest(roomId, visit), original);

  const current = (await (await apiRequest(api, libraryPath, "GET", undefined, token)).json() as RoomSceneLibrary).binding;
  mirror.read = async (_path, bytes) => Buffer.alloc(bytes.length);
  const badTemplate = await bind(current, target);
  assert.equal(badTemplate.status, 503);
  assert.deepEqual(await manifest(roomId, visit), original);
  mirror.read = async (_path, bytes) => bytes;
  const set = await bind(current, target);
  assert.equal(set.status, 200, await set.clone().text());
  const chosen = await set.json() as RoomSceneBinding;
  assert.equal(chosen.canRestoreOriginal, true);
  assert.equal((await bind(before, { source: "original" })).status, 409);

  // Repeat startup repair and inspect both the persisted baseline and the guest-facing selection.
  await storage.init();
  const modelPath = roomSceneManifestPath(roomId, archiveSha256);
  const selected = await manifest(roomId, await guest(roomId));
  assert.deepEqual(selected.templateSnapshot, original.templateSnapshot);
  assert.equal(selected.sceneBundle.url, modelPath);
  assert.equal(selected.sceneBundle.roomArchiveSha256, archiveSha256);
  assert.deepEqual(selected.sceneBundle.templateMediaSurfaces.map((surface: { surfaceId: string }) => surface.surfaceId),
    expectedSurfaces.map(surface => surface.surfaceId));
  assert.deepEqual((await pool.query(
    `select scene_bundle_url, reference_scene_archive_url, template_snapshot #>> '{roomConfig,sceneBundleUrl}' as template_url
     from rooms where room_id=$1`, [roomId]
  )).rows, [{ scene_bundle_url: original.sceneBundle.url, reference_scene_archive_url: modelPath, template_url: original.sceneBundle.url }]);
  const monitor = await apiRequest(api, `/api/v1/rooms/${roomId}/monitor`, "GET", undefined, token);
  assert.equal((await monitor.json() as RoomMonitor).configuration.sceneVersion, "v1");
  const glb = modelPath.replace(/scene\.json$/, "scene.glb");
  const model = await apiRequest(api, glb, "GET", undefined, visit);
  assert.equal(model.status, 200);
  assert.deepEqual(Buffer.from(await model.arrayBuffer()), readRoomSceneFile(archive, "scene.glb"));
  assert.equal((await apiRequest(api, glb, "GET", undefined, siblingGuest)).status, 404);
  assert.deepEqual(await manifest(siblingId, siblingGuest), sibling);
  for (const corrupt of [false, true]) {
    mirror.read = async (path, bytes) => path.endsWith(".glb") ? (corrupt ? Buffer.alloc(bytes.length) : null) : bytes;
    const unavailable = await bind(chosen, { source: "original" });
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: "room_scene_unavailable" });
    assert.deepEqual(await manifest(roomId, visit), selected);
  }
  mirror.read = async (_path, bytes) => bytes;
  const receipt = await bind(chosen, { source: "original" });
  assert.equal(receipt.status, 200);
  assert.deepEqual((await receipt.json()).active, before.active);
  assert.deepEqual(await manifest(roomId, await guest(roomId)), original);
  assert.equal((await apiRequest(api, glb, "GET", undefined, visit)).status, 404);
  const administration = await apiRequest(api, admin, "GET", undefined, token);
  assert.equal(administration.status, 200);
  assert.equal((await administration.json()).role, "owner");
  assert.equal(new URL(roomLink).pathname, `/rooms/${roomId}`);
});

test("personal reference rooms enforce room, tenant and shared scene quotas across API replicas", {
  skip: !postgresUrl && "VRATA_TEST_POSTGRES_URL is not set", timeout: 120_000
}, async t => {
  const { storage, start } = await postgresFixture(t);
  const mirror = await referenceAssetMirror(t);
  const archive = roomScenePackage();
  const otherArchive = roomScenePackage("Next triangle");
  const quota = {
    ROOM_PERSONAL_SCENE_ROOM_STORAGE_BYTES: String(archive.length),
    ROOM_PERSONAL_SCENE_TENANT_STORAGE_BYTES: String(2 * archive.length),
    ROOM_PERSONAL_SCENE_STORAGE_BYTES: String(4 * archive.length),
    ROOM_PUBLIC_PERSONAL_SCENE_STORAGE_BYTES: String(3 * archive.length)
  };
  const api = await start({ ...quota, ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url });
  await storage.transitionReferenceTemplateCatalog("active");
  for (const roomId of ["personal-reserved-a", "personal-reserved-b"]) {
    await create(api, roomId, { templateId: "personal-room-basic", roomType: "personal", ownerParticipantId: `${roomId}-owner` });
  }
  await storage.identityProtocol.raise(2);
  const otherApi = await start({ ...quota, ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url });
  const manage = async (server: ApiProcess, roomId: string, identityCredential: string) => {
    const session = await apiRequest(server, `/api/v1/rooms/${roomId}/page-session`, "POST", { identityCredential });
    assert.equal(session.status, 201);
    const { token } = await session.json();
    const path = `/api/v1/rooms/${roomId}/admin`;
    const libraryPath = `${path}/scene-versions`;
    return {
      token,
      libraryUrl: `${server.baseUrl}${libraryPath}`,
      upload: (version = "v1", bytes = archive) => uploadScene(server, libraryPath, token, version, bytes),
      library: async () => (await apiRequest(server, libraryPath, "GET", undefined, token)).json() as Promise<RoomSceneLibrary>,
      bind: (binding: RoomSceneBinding, target: RoomSceneBindingTarget) => apiRequest(server, `${path}/scene-binding`, "PATCH",
        { expectedRevision: binding.revision, expectedActive: binding.active, target }, token),
      remove: (archiveSha256: string, expectedRevision: string, credential = token) => apiRequest(server,
        `${libraryPath}?${new URLSearchParams({ archiveSha256, expectedRevision })}`, "DELETE", undefined, credential)
    };
  };
  const createPersonal = async (server: ApiProcess, displayName: string, tenant = tenantId) => {
    const created = await apiRequest(server, "/api/personal-room", "POST", { tenantId: tenant, displayName, identityProtocolVersion: 2 });
    assert.equal(created.status, 201);
    const { room: { roomId }, identityCredential } = await created.json();
    return manage(server, roomId, identityCredential);
  };
  const first = await createPersonal(api, "Personal A");
  const uploaded = await first.upload();
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const { archiveSha256 } = await uploaded.json() as RoomSceneVersion;
  const full = await first.upload("v2", otherArchive);
  assert.equal(full.status, 409);
  assert.deepEqual(await full.json(), { error: "room_scene_library_full" });
  const second = await createPersonal(otherApi, "Personal B");
  assert.equal((await second.upload()).status, 201);
  const third = await createPersonal(api, "Personal C");
  assert.equal((await third.upload()).status, 409);
  const tenantB = await storage.createTenant({ tenantId: "personal-tenant-b", name: "Tenant B" });
  const tenantC = await storage.createTenant({ tenantId: "personal-tenant-c", name: "Tenant C" });
  const fourth = await createPersonal(api, "Personal D", tenantB.tenantId);
  const fifth = await createPersonal(otherApi, "Personal E", tenantC.tenantId);
  const results = await Promise.all([fourth.upload(), fifth.upload()]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const winner = results[0]!.status === 201 ? fourth : fifth;
  assert.deepEqual(await results.find(result => result.status === 409)!.json(), { error: "room_scene_library_full" });
  assert.equal((await winner.upload()).status, 200);
  const createReserved = async (roomId: string) => {
    const ownerParticipantId = `${roomId}-owner`;
    const recovery = await apiRequest(api, `/api/rooms/${roomId}/identity-recovery`, "POST",
      { participantId: ownerParticipantId, role: "owner" }, undefined, { "x-vrata-admin-token": adminToken });
    assert.equal(recovery.status, 201, await recovery.clone().text());
    const entered = await apiRequest(api, "/api/tokens/state", "POST",
      { roomId, identityProtocolVersion: 2, recoveryCredential: (await recovery.json()).recoveryCredential });
    assert.equal(entered.status, 200, await entered.clone().text());
    return manage(api, roomId, (await entered.json()).identityCredential);
  };
  const reserved = await createReserved("personal-reserved-a");
  const slowUpload = httpRequest(`${first.libraryUrl}?version=v1`, {
    method: "POST",
    headers: { authorization: `Bearer ${first.token}`, "content-type": "application/zip", "content-length": archive.length }
  });
  const slowReceipt = once(slowUpload, "response");
  void slowReceipt.catch(() => undefined);
  slowUpload.write(archive.subarray(0, 1));
  try {
    // Let admission of the first streaming request finish before checking the other slot.
    const deadline = AbortSignal.timeout(3000);
    for (;;) {
      const probe = await third.upload("probe", Buffer.alloc(0));
      const body = await probe.json();
      if (probe.status === 503 && body.error === "room_scene_upload_busy") break;
      assert.equal(probe.status, 422);
      await delay(20, undefined, { signal: deadline });
    }
    assert.equal((await reserved.upload()).status, 201);
    slowUpload.end(archive.subarray(1));
    const [receipt] = await slowReceipt;
    receipt.resume();
    assert.equal(receipt.statusCode, 200);
  } finally { slowUpload.destroy(); }
  const reserveFull = await createReserved("personal-reserved-b");
  assert.equal((await reserveFull.upload()).status, 409);
  const before = await first.library();
  assert.equal(before.canDeleteUnused, true);
  const target = { source: "library", archiveSha256 } as const;
  const active = await first.bind(before.binding, target);
  assert.equal(active.status, 200);
  const activeBinding = await active.json() as RoomSceneBinding;
  assert.equal((await first.remove(archiveSha256, activeBinding.revision)).status, 409);
  assert.equal((await first.remove(archiveSha256, activeBinding.revision, second.token)).status, 404);
  const restored = await first.bind(activeBinding, { source: "original" });
  assert.equal(restored.status, 200);
  const original = await restored.json() as RoomSceneBinding;
  assert.equal((await first.remove(archiveSha256, original.revision)).status, 204);
  assert.equal((await first.remove(archiveSha256, original.revision)).status, 204);
  assert.equal((await first.bind(original, target)).status, 409);
  assert.equal((await first.upload()).status, 201);
  const stale = await first.remove(archiveSha256, original.revision);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "room_scene_binding_conflict" });
  const reuploaded = await first.library();
  assert.equal(reuploaded.items.length, 1);
  assert.equal((await first.remove(archiveSha256, reuploaded.binding.revision)).status, 204);
  const empty = await first.library();
  assert.deepEqual(empty.items, []);
  const replacement = await first.upload("v2", otherArchive);
  assert.equal(replacement.status, 201, await replacement.clone().text());
  const next = { source: "library", archiveSha256: (await replacement.json() as RoomSceneVersion).archiveSha256 } as const;
  assert.notEqual(next.archiveSha256, archiveSha256);
  const connected = await first.bind(empty.binding, next);
  assert.equal(connected.status, 200, await connected.clone().text());
  assert.deepEqual((await connected.json() as RoomSceneBinding).active, next);

  const withBlankLimits = await start({
    ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url,
    ROOM_PERSONAL_SCENE_STORAGE_BYTES: "",
    ROOM_PUBLIC_PERSONAL_SCENE_STORAGE_BYTES: "  ",
    ROOM_PERSONAL_SCENE_TENANT_STORAGE_BYTES: " ",
    ROOM_PERSONAL_SCENE_ROOM_STORAGE_BYTES: ""
  });
  const thirdPath = new URL(third.libraryUrl).pathname;
  assert.equal((await uploadScene(withBlankLimits, thirdPath, third.token, "v1", archive)).status, 201);
  const withZeroLimit = await start({
    ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url, ROOM_PERSONAL_SCENE_ROOM_STORAGE_BYTES: "0"
  });
  const blocked = await uploadScene(withZeroLimit, thirdPath, third.token, "v2", otherArchive);
  assert.equal(blocked.status, 409);
  assert.deepEqual(await blocked.json(), { error: "room_scene_library_full" });
});

test("previous API and candidate API complete a PostgreSQL rollback cycle without reviving room page access", {
  skip: !postgresUrl && !process.env.CI && "VRATA_TEST_POSTGRES_URL is not set",
  timeout: 480_000
}, async t => {
  assert.ok(postgresUrl);
  assert.ok(previousApi, "Set VRATA_ROOM_PAGES_ROLLBACK_API_ENTRY to the exact previous API build");
  const { pool, storage, start, replicas } = await postgresFixture(t);
  const mirror = await referenceAssetMirror(t);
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
    current = await start({ ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url }, previousApi);
    t.diagnostic("previous API ready");
    return current;
  };
  const startCandidate = async () => {
    assert.equal(current, undefined);
    t.diagnostic("starting candidate API");
    current = await start({ ROOM_TEMPLATE_ASSET_BASE_URL: mirror.url });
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

  await storage.transitionReferenceTemplateCatalog("active");
  const referenceCreated = await apiRequest(candidate, "/api/personal-room", "POST", {
    identityProtocolVersion: 2, tenantId, displayName: "Reference rollback owner"
  });
  assert.equal(referenceCreated.status, 201);
  const { room: { roomId: referenceId }, identityCredential: referenceCredential } = await referenceCreated.json();
  const referencePath = `/api/v1/rooms/${referenceId}`;
  const referenceAdmission = await admit(candidate, referenceId, referenceCredential);
  const referenceManifest = await manifest(candidate, referenceId, referenceAdmission.token);
  const referenceOriginal = referenceManifest.sceneBundle;
  assert.ok(referenceOriginal.integrity);
  const referenceSession = await apiRequest(candidate, `${referencePath}/page-session`, "POST", { identityCredential: referenceCredential });
  assert.equal(referenceSession.status, 201);
  const { token: referencePageToken } = await referenceSession.json();
  const referenceLibrary = `${referencePath}/admin/scene-versions`;
  const referenceUpload = await uploadScene(candidate, referenceLibrary, referencePageToken, "A", archiveA);
  assert.equal(referenceUpload.status, 201);
  const { binding: referenceBinding } = await (await apiRequest(candidate, referenceLibrary, "GET", undefined, referencePageToken)).json();
  const referenceSelection = await apiRequest(candidate, `${referencePath}/admin/scene-binding`, "PATCH", {
    expectedRevision: referenceBinding.revision, expectedActive: referenceBinding.active,
    target: { source: "library", archiveSha256: versionA.archiveSha256 }
  }, referencePageToken);
  assert.equal(referenceSelection.status, 200);
  const referenceArchivePath = roomSceneManifestPath(referenceId, versionA.archiveSha256);
  const assertReferenceArchive = async (server: ApiProcess) => {
    const admission = await admit(server, referenceId, referenceCredential);
    const sceneBundle = (await manifest(server, referenceId, admission.token)).sceneBundle;
    assert.equal(sceneBundle.url, referenceArchivePath);
    assert.equal(sceneBundle.roomArchiveSha256, versionA.archiveSha256);
    assert.deepEqual(sceneBundle.templateMediaSurfaces.map((surface: { surfaceId: string }) => surface.surfaceId),
      referenceManifest.templateSnapshot.defaults.surfaces.map((surface: { surfaceId: string }) => surface.surfaceId));
    const sceneGlb = referenceArchivePath.replace(/scene\.json$/, "scene.glb");
    const response = await apiRequest(server, sceneGlb, "GET", undefined, admission.token);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readRoomSceneFile(archiveA, "scene.glb"));
  };
  await assertReferenceArchive(candidate);
  // The release rollback procedure revokes new read credentials before the old
  // binary starts. Re-deploying the candidate must not resurrect them.
  assert.equal((await apiRequest(candidate, `${pagePath}/admin/read-keys/${activeKey.id}`, "DELETE", undefined, ownerPageToken)).status, 204);
  await stopCurrent();

  const rolledBack = await startPrevious();
  const referencePrevious = await admit(rolledBack, referenceId, referenceCredential);
  assert.deepEqual((await manifest(rolledBack, referenceId, referencePrevious.token)).sceneBundle, referenceOriginal);
  assert.equal((await apiRequest(rolledBack, referenceArchivePath, "GET", undefined, referencePrevious.token)).status, 404);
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
  await assertReferenceArchive(resumed);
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

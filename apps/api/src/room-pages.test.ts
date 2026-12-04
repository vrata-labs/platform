import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { PostgresStorage } from "./storage.js";
import { startApiProcess, type ApiProcess } from "./testing/api-process.js";

const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
const previousApi = process.env.VRATA_ROOM_PAGES_ROLLBACK_API_ENTRY;
const adminToken = "room-page-test-admin";
const env = {
  CONTROL_PLANE_ADMIN_TOKEN: adminToken,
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
  let api: ApiProcess | undefined;
  t.after(async () => {
    await api?.stop();
    await pool.end();
    try { await admin.query(`drop schema if exists "${schema}" cascade`); }
    finally { await admin.end(); }
  });
  await admin.query(`create schema "${schema}"`);
  const storage = new PostgresStorage(pool);
  const start = async () => {
    api = await startApiProcess({ ...env, POSTGRES_URL: connectionUrl.toString() });
    return api;
  };
  return { pool, storage, start };
}

test("room pages in memory expose only the allowed projection without entering the room", { timeout: 120_000 }, async t => {
  const api = await startApiProcess(env);
  t.after(() => api.stop());
  await create(api, "legacy-public");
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
  const list = await (await fetch(`${api.baseUrl}/api/rooms`)).json() as { items: { roomId: string }[] };
  assert.ok(list.items.some(room => room.roomId === "legacy-public"));
  assert.ok(!list.items.some(room => ["published-unlisted", "unrecorded-virtual-room"].includes(room.roomId)));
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
  assert.deepEqual((await storage.readRoomPageSource("pg-private"))?.settings, { visibility: "authenticated", description: "", revision: 1 });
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

  await pool.query("alter table room_page_settings rename to temporarily_unavailable_page_settings");
  assert.deepEqual(await page(api, "pg-public"), { status: 503, body: { error: "room_page_unavailable" } });
});

test("previous API storage can read and write the same PostgreSQL database without changing the saved room page policy", {
  skip: (!postgresUrl || !previousApi) && "Set VRATA_TEST_POSTGRES_URL and VRATA_ROOM_PAGES_ROLLBACK_API_ENTRY for the rollback fixture",
  timeout: 240_000
}, async t => {
  assert.ok(previousApi);
  const { pool, storage, start } = await postgresFixture(t);
  const previousStorageUrl = pathToFileURL(resolve(dirname(previousApi), "storage.js")).href;
  const previousBuild = await import(previousStorageUrl) as typeof import("./storage.js");
  const previous = new previousBuild.PostgresStorage(pool);
  await previous.init();
  const legacy = await previous.createRoom({ roomId: "before-room-pages", name: "before-room-pages", visibility: "public" });
  await storage.init();
  await storage.createAdministrativeRoom({ roomId: "rollback-protected", name: "Protected", visibility: "unlisted" }, "authenticated");
  await pool.query("update room_page_settings set description='Protected text', revision=3 where room_id='rollback-protected'");
  const settings = { visibility: "authenticated", description: "Protected text", revision: 3 };
  await previous.init();
  assert.deepEqual(await previous.getRoom(legacy.roomId), legacy);
  await previous.createRoom({ roomId: "during-rollback", name: "during-rollback", visibility: "public" });

  const api = await start();
  assert.deepEqual((await storage.readRoomPageSource("rollback-protected"))?.settings, settings);
  assert.deepEqual(await page(api, "before-room-pages"), legacyPage("before-room-pages"));
  assert.deepEqual(await page(api, "rollback-protected"), denied);
  assert.deepEqual(await page(api, "during-rollback"), legacyPage("during-rollback"));
});

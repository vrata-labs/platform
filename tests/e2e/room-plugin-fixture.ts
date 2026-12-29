import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { installFunctionalFrameBudget } from "./functional-frame-budget";
import { installMeetingPerformanceObservation, readMeetingPerformance } from "./meeting-tools-acceptance";
import { privateHttp, bearer, pluginPath, type ExternalArtifact } from "./plugin-author-scenarios";
import type { AuthorHttpSession, AuthorHttpPackage } from "../../apps/api/src/plugins/author-http.test-helper";
import { cleanupAll, withCleanup } from "./test-cleanup";

const secret = "owned-t07-room-runtime-state-secret-32-bytes";
export type RoomPluginFixture = Awaited<ReturnType<typeof startRoomPluginFixture>>;
/** Without lightScene the room gets the real meeting-room-basic scene; frameIntervalMs overrides the frame budget default. */
export interface RoomPluginOrigin { origin: string; adminToken: string; lightScene?: { templateId: string; sceneBundleUrl: string }; frameIntervalMs?: number }

/** Owned reference fixture; protocol 2 raises only this disposable schema, never a shared floor. */
export async function startRoomPluginFixture(protocol: 1 | 2) {
  expect(Boolean(process.env.VRATA_TEST_POSTGRES_URL)).toBe(true);
  const value = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, { devRoleQuery: false, stateTokenSecret: secret });
  if (protocol === 2) {
    expect(value.schema).toMatch(/^template_e2e_[0-9a-f]{32}$/);
    const { Pool } = createRequire(resolve("apps/api/package.json"))("pg");
    const pool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL, options: `-c search_path=${value.schema},public` });
    try {
      const policy = await pool.query("select current_schema() as schema,n.nspname as owner from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid='room_identity_protocol_policy'::regclass");
      expect(policy.rows).toEqual([{ schema: value.schema, owner: value.schema }]);
      const { PostgresStorage } = await import(pathToFileURL(resolve("apps/api/dist/storage.js")).href);
      await new PostgresStorage(pool).identityProtocol.raise(2);
    } finally { await pool.end(); }
  }
  return value;
}

export async function enableLocalPlugins(schema: string) {
  expect(schema).toMatch(/^template_e2e_[0-9a-f]{32}$/);
  const { Pool } = createRequire(resolve("apps/api/package.json"))("pg");
  const pool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL, options: `-c search_path=${schema},public` });
  try {
    const owner = await pool.query("select current_schema() as schema,n.nspname as owner from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid='room_identity_protocol_policy'::regclass");
    expect(owner.rows).toEqual([{ schema, owner: schema }]);
    expect((await pool.query("update room_identity_protocol_policy set room_plugin_schema_version=2 where singleton and minimum_protocol=2")).rowCount).toBe(1);
  } finally { await pool.end(); }
}

export async function createOwnedPluginRoom(value: RoomPluginOrigin): Promise<string> {
  const created = await privateHttp(value.origin, "/api/rooms", "POST", { "x-vrata-admin-token": value.adminToken },
    { tenantId: "demo-tenant", templateId: value.lightScene?.templateId ?? "meeting-room-basic", name: "Owned T07 runtime room", visibility: "private",
      ...(value.lightScene ? { sceneBundleUrl: value.lightScene.sceneBundleUrl } : {}) });
  expect(created.status).toBe(201); return created.json<{ roomId: string }>().roomId;
}
export async function deleteOwnedPluginRoom(value: RoomPluginOrigin, roomId: string): Promise<void> {
  const deleted = await privateHttp(value.origin, `/api/rooms/${roomId}`, "DELETE", { "x-vrata-admin-token": value.adminToken });
  if (deleted.status !== 200) {
    const raw = deleted.json<{ error?: string }>().error;
    const code = ["plugin_upload_pending", "identity_fence_unavailable", "identity_fence_conflict", "room_not_found"].includes(raw ?? "") ? raw : "other";
    throw new Error(`owned_plugin_runtime_cleanup_${deleted.status}_${code}`);
  }
}

/** One browser participant through the normal private invitation and onboarding. */
export async function enterPluginRoom(browser: Browser, value: RoomPluginOrigin, roomId: string, role: "host" | "member" | "guest" = "host",
  name = "Owned plugin runtime Host", prepare?: (context: BrowserContext, page: Page) => Promise<void>,
  beforeSubmit?: (page: Page) => Promise<void>) {
  const invite = await privateHttp(value.origin, `/api/rooms/${roomId}/invites`, "POST", { "x-vrata-admin-token": value.adminToken }, { role, expiresInSeconds: 1200 });
  expect(invite.status).toBe(201);
  const context = await browser.newContext({ viewport: { width: 800, height: 500 }, deviceScaleFactor: .4 });
  try {
    const page = await context.newPage(); await installFunctionalFrameBudget(page, value.frameIntervalMs); await installMeetingPerformanceObservation(page);
    await prepare?.(context, page);
    const requests = { plugin: 0, workers: 0, wasm: 0 };
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.includes("/plugins/")) requests.plugin++;
      if (/room-plugin-(?:worker|kernel)-/.test(url.pathname)) requests.workers++;
      if (/emscripten.*\.wasm$/.test(url.pathname)) requests.wasm++;
    });
    const link = invite.json<{ inviteLink: string }>().inviteLink;
    const params = new URL(link).searchParams;
    expect(params.has("invite") && !params.has("role") && !params.has("onboard")).toBe(true);
    // Playwright puts the goto URL into report step titles; navigate from the page and drop invite afterwards.
    try {
      await page.evaluate(target => { window.location.replace(target); }, link);
      await page.locator("#guest-name-input").waitFor({ state: "visible", timeout: 30_000 });
    } catch { throw new Error("owned_plugin_runtime_navigation_failed"); }
    await page.locator("#guest-name-input").fill(name);
    if (beforeSubmit) {
      await expect(page.locator("#guest-name-input")).toHaveValue(name);
      await expect(page.locator("#guest-enter-without-audio")).toBeVisible();
      await expect(page.locator("#guest-enter-without-audio")).toBeEnabled();
      await beforeSubmit(page);
    }
    const admission = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.status() === 200);
    void admission.catch(() => undefined);
    await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
    const session = await (await admission).json() as AuthorHttpSession;
    await page.evaluate(() => {
      const url = new URL(location.href);
      url.searchParams.delete("invite");
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    });
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneBundleState), { timeout: 90_000 }).toBe("loaded");
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), { timeout: 30_000 }).toBe(true);
    if (roomId.startsWith("qa-legacy-plugin-") && role === "host" && session.role === "member") {
      await expect.poll(async () => (await privateHttp(value.origin, `/api/rooms/${roomId}/host/transfer`, "POST",
        { "x-vrata-admin-token": value.adminToken }, { participantId: session.participantId })).status,
        { timeout: 20_000 }).toBe(200);
      await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.access?.role),
        { timeout: 20_000 }).toBe("host");
    }
    return { page, context, requests, session, roomId };
  } catch (error) {
    await cleanupAll([() => context.close()], { error });
    throw error;
  }
}

/** Host actor that owns its room: closing it deletes the room and its plugin blobs. */
export async function enterOwnedPluginRoom(browser: Browser, value: RoomPluginOrigin,
  prepare?: (context: BrowserContext, page: Page) => Promise<void>) {
  const roomId = await createOwnedPluginRoom(value);
  let actor: Awaited<ReturnType<typeof enterPluginRoom>>;
  try { actor = await enterPluginRoom(browser, value, roomId, "host", "Owned plugin runtime Host", prepare); }
  catch (error) { await cleanupAll([() => deleteOwnedPluginRoom(value, roomId)], { error }); throw error; }
  return { ...actor, admin: { "x-vrata-admin-token": value.adminToken },
    async close() { await cleanupAll([() => actor.context.close(), () => deleteOwnedPluginRoom(value, roomId)]); } };
}

export async function useOwnedActor(actor: { close(): Promise<void> }, run: () => Promise<void>) {
  return withCleanup(run, () => [() => actor.close()]);
}

type Actor = { roomId: string; session: AuthorHttpSession };
export async function installPluginArtifact(value: RoomPluginOrigin, actor: Actor, artifact: ExternalArtifact) {
  const response = await privateHttp(value.origin, pluginPath(actor.roomId, "packages"), "POST", bearer(actor.session.token), artifact.bytes);
  expect(response.status).toBe(201); return response.json<{ package: AuthorHttpPackage }>().package;
}
export async function bindPluginArtifact(value: RoomPluginOrigin, actor: Actor, pkg: AuthorHttpPackage,
  expectedRevision: number, greeting: string, enabled = true) {
  const response = await privateHttp(value.origin, pluginPath(actor.roomId, `bindings/${pkg.pluginId}`), "PUT", bearer(actor.session.token), {
    expectedRevision, packageId: pkg.packageId, version: pkg.version, artifactSha256: pkg.artifactSha256, enabled,
    config: { greeting }, approvedCapabilities: ["status.set"]
  });
  expect(response.status).toBe(200); return response.json<{ revision: number }>().revision;
}

export async function expectPluginStatus(page: Page, stage: string, expected: string, timeout = 30_000) {
  try { await expect(page.locator("#room-plugin-status-list")).toContainText(expected, { timeout }); }
  catch (error) {
    const facts = await page.evaluate(() => {
      const debug = (window as any).__VRATA_DEBUG__;
      return { plugins: debug?.plugins, scene: debug?.sceneBundleState, connected: debug?.roomStateConnected };
    }).catch(() => ({ unavailable: true }));
    console.warn("owned_plugin_runtime_failed", JSON.stringify({ stage, facts, performance: await readMeetingPerformance(page) }));
    throw error;
  }
}

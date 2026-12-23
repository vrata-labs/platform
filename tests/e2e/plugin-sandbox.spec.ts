import { test, expect, type Page, type BrowserContext } from "playwright/test";
import type { ProbeResult } from "../../apps/runtime-web/src/plugins/probe.js";
import type { ProbeFixture } from "../../apps/runtime-web/src/plugins/probe-fixtures.js";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { enterOwnedPluginRoom, useOwnedActor } from "./room-plugin-fixture";
import { startLightSceneRoomPluginFixture } from "./room-plugin-no-anchor-fixture";
import { withCleanup } from "./test-cleanup";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe("local v2 client", () => {
  test("a current grant starts the isolated client; withdrawal stops it and leaves the room connected", async ({ browser }) => {
    test.setTimeout(180_000);
    const { createRoomPluginV2Artifact, extractRoomPluginV2ClientArtifact }: typeof import("../../packages/room-plugin-sdk/dist/artifact.js") =
      createRequire(resolve("apps/runtime-web/package.json"))("@vrata/room-plugin-sdk/artifact");
    const pkg = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "local.lifecycle", version: "1.0.0",
      displayName: "Local lifecycle", configSchema: {} }, `
      export function init(c) { if (c.sdkApiVersion !== 2 || c.sdk.status || typeof fetch !== "undefined") throw 1; }
      export function onEvent(e) { if (e.sdkApiVersion !== 2 || e.type !== "room.connection") throw 2; }
    `);
    const client = extractRoomPluginV2ClientArtifact(pkg);
    const bindingId = randomUUID(), packageId = randomUUID();
    const identity = { schemaVersion: 2, bindingId, packageId, pluginId: pkg.artifact.manifest.id, version: "1.0.0",
      artifactSha256: pkg.artifactSha256, generation: 1, bindingRevision: 1 };
    const fixture = await startLightSceneRoomPluginFixture();
    await withCleanup(async () => {
      let available = true, reads = 0;
      const actor = await enterOwnedPluginRoom(browser, fixture, async context => {
        await context.route(url => url.pathname.endsWith("/plugins/runtime") && url.search === "?schemaVersion=2", route => {
          const path = new URL(route.request().url()).pathname.replace(/runtime$/, `packages/${packageId}/content`);
          const binding = available ? { ...identity, available, config: {}, approvedCapabilities: [],
            contentUrl: `${path}?schemaVersion=2&bindingId=${bindingId}&generation=1`,
            clientSha256: client.clientSha256, clientPartSha256: client.clientPartSha256 } : { ...identity, available };
          const now = new Date();
          return route.fulfill({ headers: { date: now.toUTCString() }, json: { schemaVersion: 2, sdkApiVersion: 2, revision: available ? 1 : 2,
            leaseExpiresAtMs: now.getTime() + 5000, bindings: [binding] } });
        });
        await context.route(url => url.pathname.endsWith(`/packages/${packageId}/content`)
          && url.search === `?schemaVersion=2&bindingId=${bindingId}&generation=1`, route => {
          reads++; return route.fulfill({ body: Buffer.from(client.bytes) });
        });
      });
      await useOwnedActor(actor, async () => {
        const running = () => actor.page.evaluate(() => (window as any).__VRATA_DEBUG__?.plugins?.running);
        await expect.poll(running, { timeout: 30_000 }).toBe(1);
        available = false;
        await expect(actor.page.locator("#room-plugin-status-list")).toContainText("не поддерживаются", { timeout: 15_000 });
        expect(await running()).toBe(0);
        expect(reads).toBe(1);
        expect(await actor.page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(true);
      });
    }, () => [() => fixture.close()]);
  });
});

const workerPath = /\/assets\/room-plugin-worker-[\w-]+\.js(?:\?|$)/;
const kernelPath = /\/assets\/room-plugin-kernel-[\w-]+\.js(?:\?|$)/;
const canary = "T03_FAKE_ROOM_ADMIN_MEDIA_TOKEN_CANARY";
async function openProbe(page: Page) {
  await page.goto("/plugin-sandbox-probe.html");
  await expect(page.locator("html")).toHaveAttribute("data-probe-ready", "1");
}
async function run(page: Page, fixture: ProbeFixture): Promise<ProbeResult> {
  return page.evaluate((name) => window.pluginSandboxProbe.run(name), fixture);
}
function watchNetwork(context: BrowserContext) {
  const exfil: string[] = [];
  const canaryRequests: string[] = [];
  const wasmCookies: string[] = [];
  const wasmRequests: string[] = [];
  const workers: { url: string; csp: string; source: Promise<string> }[] = [];
  const kernels: { url: string; csp: string; source: Promise<string> }[] = [];
  context.on("request", (request) => {
    if (request.url().includes("plugin-exfil.invalid")) exfil.push(request.url());
    if (request.url().includes(canary) || request.postData()?.includes(canary)) canaryRequests.push(request.url());
    if (/\.wasm(?:\?|$)/.test(request.url())) {
      wasmRequests.push(request.url());
      if (request.headers().cookie) wasmCookies.push(request.headers().cookie);
    }
  });
  context.on("response", (response) => {
    if (workerPath.test(response.url())) workers.push({ url: response.url(), csp: response.headers()["content-security-policy"] ?? "", source: response.text() });
    if (kernelPath.test(response.url())) kernels.push({ url: response.url(), csp: response.headers()["content-security-policy"] ?? "", source: response.text() });
  });
  return { exfil, canaryRequests, wasmCookies, wasmRequests, workers, kernels };
}

test("@staging real Worker boots transferred WASM under restricted production CSP; VM cannot access network or token canaries", async ({ page, context, baseURL }) => {
  const network = watchNetwork(context);
  await context.route("**/plugin-exfil.invalid/**", (route) => route.abort());
  await context.addCookies([{ name: "fake_room_token", value: canary, url: baseURL! }]);
  await page.addInitScript((token) => {
    (window as unknown as { hostCanary: string }).hostCanary = token;
    localStorage.setItem("roomToken", token); sessionStorage.setItem("adminToken", token);
  }, canary);
  await openProbe(page);
  const globals = await run(page, "globals");
  expect(globals.failure, JSON.stringify(globals)).toBeNull();
  expect(globals.state).toBe("disposed");
  expect(globals.phase).toBe("complete");
  expect(globals.statuses).toEqual(["VM globals and network unavailable"]);
  expect(globals.wasmMemoryBytes).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as unknown as { hostCanary: string }).hostCanary)).toBe(canary);
  const healthy = await run(page, "healthy");
  expect(healthy.failure, JSON.stringify(healthy)).toBeNull();
  expect(healthy.statuses).toEqual(["Welcome plugin initialized", "Probe greeting"]);
  for (const [fixture, failures, hint] of [
    ["responseLoop", ["execution_timeout", "interrupt_limit"], null],
    ["responseHeap", ["guest_exception"], "memory_exhausted"],
    ["responsePending", ["pending_promise"], null]
  ] as const) {
    const resumed = await run(page, fixture);
    expect(resumed.phase).toBe("init"); expect(resumed.state).toBe("failed");
    expect(failures as readonly (string | null)[]).toContain(resumed.failure);
    expect(resumed.exceptionHint).toBe(hint);
    expect(resumed.statuses).toEqual(["Acknowledged turn"]);
  }
  expect(network.workers.length).toBeGreaterThanOrEqual(2);
  expect(network.kernels.length).toBeGreaterThanOrEqual(2);
  for (const kernel of network.kernels) {
    expect(kernel.csp).toBe("default-src 'none'; script-src 'none'; connect-src 'none'; worker-src 'self'; base-uri 'none'");
    expect(await kernel.source).not.toMatch(/\bimport\s*(?:\(|[\s{])/);
  }
  for (const worker of network.workers) {
    expect(worker.csp).toMatch(/default-src\s+'none'/);
    expect(worker.csp).toMatch(/script-src\s+'wasm-unsafe-eval'(?:\s*;|\s*$)/);
    expect(worker.csp).toMatch(/connect-src\s+'none'/);
    expect(worker.csp).toMatch(/worker-src\s+'none'/);
    expect(await worker.source).not.toMatch(/\bimport\s*\(/);
  }
  expect(network.exfil).toEqual([]);
  expect(network.canaryRequests).toEqual([]);
  expect(network.wasmCookies).toEqual([]);
  expect(network.wasmRequests).toHaveLength(1);
});

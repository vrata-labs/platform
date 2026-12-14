import { test, expect, type Page, type BrowserContext } from "playwright/test";
import type { ProbeResult } from "../../apps/runtime-web/src/plugins/probe.js";
import type { ProbeFixture } from "../../apps/runtime-web/src/plugins/probe-fixtures.js";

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

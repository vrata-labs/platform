import { test, expect, type Page, type BrowserContext } from "playwright/test";
import type { ProbeResult } from "../../apps/runtime-web/src/plugins/probe.js";
import type { ProbeFixture } from "../../apps/runtime-web/src/plugins/probe-fixtures.js";
import { createHash, randomUUID } from "node:crypto";
import { resourceGlb } from "../../packages/shared-types/src/testing/scene-resources";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { enterOwnedPluginRoom, useOwnedActor } from "./room-plugin-fixture";
import { startLightSceneRoomPluginFixture } from "./room-plugin-no-anchor-fixture";
import { withCleanup } from "./test-cleanup";
import { openMeetingPanel } from "./meeting-tools-acceptance";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe("local v2 client", () => {
  for (const mode of ["mouse card", "mouse remote-browser", "XR remote-browser", "mouse whiteboard", "XR whiteboard"]) test(
    `scene pick before surface input and restoration on withdrawal: ${mode}`, async ({ browser }) => {
    test.setTimeout(150_000);
    const sdk: typeof import("../../packages/room-plugin-sdk/dist/artifact.js") =
      createRequire(resolve("apps/runtime-web/package.json"))("@vrata/room-plugin-sdk/artifact");
    const pkg = sdk.createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "local.pick", version: "1.0.0",
      displayName: "Scene input", configSchema: {}, capabilities: [
        { name: "choose", capability: "input.scene", access: "read", version: 1, required: true },
        { name: "show", capability: "view.scene", access: "write", version: 1, required: true }
      ] }, `
      export async function onEvent(e, c) {
        if (e.type === "room.connection") return;
        if (c.sdk.ui || e.type !== "scene.pick" || e.input !== "choose" || Object.keys(e).length !== 3) throw 1;
        try { await c.sdk.scene.set("choose", "visibility", false); throw 2; }
        catch (error) { if (error !== "capability-denied") throw error; }
        await c.sdk.scene.set("show", "visibility", false);
      }`);
    const client = sdk.extractRoomPluginV2ClientArtifact(pkg);
    const bindingId = randomUUID(), packageId = randomUUID();
    const identity = { schemaVersion: 2, bindingId, packageId, pluginId: pkg.artifact.manifest.id, version: "1.0.0",
      artifactSha256: pkg.artifactSha256, generation: 1, bindingRevision: 1 };
    const model = resourceGlb([{ name: "Handle", translation: [-0.5, 1.6, 0], mesh: 0 }], [], { meshName: "Line" });
    const manifest = JSON.stringify({ schemaVersion: 1, sceneId: "pick", label: "Pick", source: "fixture", glbPath: "scene.glb",
      spawnPoints: [{ id: "main", position: { x: 0, y: 0, z: 4 }, yaw: 0 }], bounds: { width: 10, height: 6, depth: 10 },
      mediaSurfaces: [{ surfaceId: "debug-main", representation: "platform-runtime-plane",
        position: { x: 0, y: 1.6, z: -2 }, yaw: 0, widthM: 2.4, heightM: 1.35,
        pixelDimensions: { width: 1280, height: 720 }, frontFace: "local-positive-z",
        input: { enabled: true, maxDistanceM: 12 } }],
      sceneResources: [{ id: "part", node: "Handle", properties: { visibility: "boolean" }, actions: ["pick"] }] });
    const scene = { manifestSha256: createHash("sha256").update(manifest).digest("hex"),
      assetSha256: createHash("sha256").update(model).digest("hex"), resources: [
        { logicalName: "choose", capability: "input.scene", access: "read", protocolVersion: 1, hostResource: "node:part" },
        { logicalName: "show", capability: "view.scene", access: "write", protocolVersion: 1, hostResource: "node:part", property: "visibility" }
      ] };
    const fixture = await startLightSceneRoomPluginFixture();
    await withCleanup(async () => {
      let available = true;
      fixture.lightScene.sceneBundleUrl = new URL("/pick/scene.json", fixture.origin).href;
      let screenClicks = 0;
      const actor = await enterOwnedPluginRoom(browser, fixture, async (context, page) => {
        page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
          if (payload.toString().includes("increment-click-count")) screenClicks++;
        }));
        await context.addInitScript(xr => {
          if (xr) {
            const url = new URL(location.href);
            url.searchParams.set("debug", "1");
            url.searchParams.set("avatarvrmock", "1");
            history.replaceState(null, "", url);
          }
          const tools = new EventTarget();
          (window as any).__THREE_DEVTOOLS__ = tools;
          tools.addEventListener("observe", e => {
            const scene = (e as CustomEvent).detail;
            if (scene.isScene) (window as any).handleVisible = () => scene.getObjectByName("Handle")?.visible;
          });
        }, mode.startsWith("XR"));
        await context.route("**/pick/scene.json", route => route.fulfill({ contentType: "application/json", body: manifest }));
        await context.route("**/pick/scene.glb", route => route.fulfill({ body: model }));
        await context.route("**/plugins/runtime?schemaVersion=2&publicInputs=1", route => {
          const path = new URL(route.request().url()).pathname.replace(/runtime$/, `packages/${packageId}/content`);
          const binding = available ? { ...identity, available, config: {}, approvedCapabilities: [], scene,
            contentUrl: `${path}?schemaVersion=2&bindingId=${bindingId}&generation=1`,
            clientSha256: client.clientSha256, clientPartSha256: client.clientPartSha256 } : { ...identity, available };
          const now = new Date();
          return route.fulfill({ headers: { date: now.toUTCString() }, json: { schemaVersion: 2, sdkApiVersion: 2,
            revision: available ? 1 : 2, leaseExpiresAtMs: now.getTime() + 5000, bindings: [binding] } });
        });
        await context.route(url => url.pathname.endsWith(`/packages/${packageId}/content`),
          route => route.fulfill({ body: Buffer.from(client.bytes) }));
      });
      await useOwnedActor(actor, async () => {
        const running = () => actor.page.evaluate(() => (window as any).__VRATA_DEBUG__?.plugins?.running);
        const visible = () => actor.page.evaluate(() => (window as any).handleVisible?.());
        await expect.poll(running, { timeout: 30_000 }).toBe(1);
        const count = () => actor.page.evaluate(() => (window as any).__VRATA_DEBUG__.mediaObjects.activeTestCardClickCount);
        expect(await actor.page.evaluate(mode => {
          const api = (window as any).__VRATA_TEST__;
          api.setDebugSurfaceInputEnabled(true);
          if (mode.endsWith("remote-browser")) return api.createRemoteBrowserObject();
          if (mode.endsWith("whiteboard")) return api.createWhiteboardObject();
          return api.createSurfaceTestCard();
        }, mode)).toBe(true);
        const canvas = actor.page.locator("#scene > canvas").first();
        const box = (await canvas.boundingBox())!;
        if (mode === "mouse card") {
          await expect.poll(count).toBe(0);
          await canvas.click({ position: { x: box.width / 2, y: box.height / 2 + 24 } });
          await expect.poll(count).toBe(1);
        } else {
          await expect.poll(() => actor.page.evaluate(() => (window as any).__VRATA_DEBUG__.mediaObjects.surfaces
            .find((s: any) => s.surfaceId === "debug-main" && s.inputEnabled)?.activeObjectType)).toBe(mode.split(" ")[1]);
          if (mode.endsWith("whiteboard")) {
            const draw = actor.page.locator("#draw-whiteboard");
            await expect(draw).toBeEnabled();
            await draw.evaluate((button: HTMLButtonElement) => button.click());
            await expect(draw).toHaveAttribute("aria-pressed", "true");
          }
        }
        expect(await visible()).toBe(true);
        const accepted = () => actor.page.evaluate(() => (window as any).__VRATA_DEBUG__.surfaceInput.acceptedEventCount);
        const before = await accepted();
        if (mode.startsWith("XR")) {
          const aim = (triggerPressed: boolean, x = 0, rayVisible = true) => actor.page.evaluate(
            ({ triggerPressed, x, rayVisible }) => (window as any).__VRATA_TEST__.setSyntheticXrState({
              rightController: { x, y: 1.6, z: 4 }, rayDirection: { x: 0, y: x ? -1 : 0, z: -1 },
              rayVisible, triggerPressed
            }), { triggerPressed, x, rayVisible });
          const ray = () => actor.page.evaluate(() => (window as any).__VRATA_DEBUG__.interactionRay);
          await aim(false);
          await expect.poll(() => actor.page.evaluate(() => (window as any).__VRATA_DEBUG__.interactionRay.targetKind)).toBe("scene-pick");
          await aim(true);
          await expect.poll(visible).toBe(false);
          const nextFrames = () => actor.page.evaluate(() => new Promise<void>(done =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))));
          await nextFrames();
          expect((await ray()).targetKind).not.toBe("scene-pick");
          await aim(true, 0.4);
          await expect.poll(ray).toMatchObject({ active: true, targetKind: "floor", point: { x: 0.4 } });
          await aim(true, 0.4, false);
          await expect.poll(ray).toMatchObject({ active: false, point: null });
          await aim(false);
          await nextFrames();
          expect(await accepted()).toBe(before);
          if (mode === "XR whiteboard") {
            await aim(true);
            await expect.poll(accepted).toBeGreaterThan(before);
            await aim(false);
          }
        } else await canvas.click();
        await expect.poll(visible).toBe(false);
        if (!mode.startsWith("XR")) expect(await accepted()).toBe(before);
        expect(screenClicks).toBe(mode === "mouse card" ? 1 : 0);
        available = false;
        await expect.poll(running, { timeout: 15_000 }).toBe(0);
        expect(await visible()).toBe(true);
      });
    }, () => [() => fixture.close()]);
  });

  test("numeric rollback handles rejection on either side of blur and respects a newer change", async ({ page }) => {
    await page.route("/ui-view.js", route => route.fulfill({ path: resolve("apps/runtime-web/dist/plugins/ui-view.js") }));
    await page.route("/contracts.js", route => route.fulfill({ path: resolve("packages/room-plugin-sdk/dist/contracts.js") }));
    await page.route("/numeric-input", route => route.fulfill({ contentType: "text/html", body: `
      <script type="importmap">{"imports":{"@vrata/room-plugin-sdk":"/contracts.js"}}</script>
      <script type="module">
        import { createPluginUiView } from "/ui-view.js";
        const view = createPluginUiView(document.body, "Numeric", new AbortController().signal, action => {
          if (document.body.dataset.sent) {
            document.body.dataset.sent += "," + action.value;
            return Promise.resolve(true);
          }
          document.body.dataset.sent = String(action.value);
          return new Promise(resolve => window.addEventListener("reject-change", () => resolve(false), { once: true }));
        });
        view.set("tools", [{ kind: "number", name: "speed", label: "Speed", min: 0, max: 100, value: 1, input: "edit" }]);
        view.activate();
      </script>` }));
    const speed = page.getByRole("spinbutton");
    const reject = () => page.evaluate(() => window.dispatchEvent(new Event("reject-change")));
    for (const beforeBlur of [true, false]) {
      await page.goto("/numeric-input");
      await speed.fill("3");
      await speed.press("Enter");
      await speed.press("2");
      if (beforeBlur) await reject();
      await expect(speed).toHaveValue("32");
      await speed.press("Backspace");
      await speed.press("Tab");
      await expect(speed).not.toBeFocused();
      if (!beforeBlur) {
        await expect(speed).toHaveValue("3");
        await reject();
      }
      await expect(page.locator("body")).toHaveAttribute("data-sent", "3");
      await expect(speed).toHaveValue("1");
    }
    await page.goto("/numeric-input");
    await speed.fill("3");
    await speed.press("Enter");
    await speed.press("2");
    await speed.press("Tab");
    await reject();
    await expect(page.locator("body")).toHaveAttribute("data-sent", "3,32");
    await expect(speed).toHaveValue("32");
  });

  test("a current grant starts the isolated client; withdrawal stops it and leaves the room connected", async ({ browser }) => {
    test.setTimeout(180_000);
    const { createRoomPluginV2Artifact, extractRoomPluginV2ClientArtifact }: typeof import("../../packages/room-plugin-sdk/dist/artifact.js") =
      createRequire(resolve("apps/runtime-web/package.json"))("@vrata/room-plugin-sdk/artifact");
    const pkg = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "local.lifecycle", version: "1.0.0",
      displayName: "Local lifecycle", configSchema: {}, capabilities: [
        { name: "tools", capability: "view.ui", access: "write", version: 1, required: true },
        { name: "edit", capability: "input.ui", access: "read", version: 1, required: true }
      ] }, `
      let count = 0, connected = false, history = [];
      function draw(c, message) {
        const controls = [
          { kind: "text", name: "note", label: "<b>literal</b> " + message },
          { kind: "button", name: "start", label: "Edit speed", input: "edit" },
          { kind: "number", name: "speed", label: "Speed", min: 0, max: 10, value: 1, input: "edit" },
          { kind: "select", name: "mode", label: "Mode", options: ["slow", "fast", "x".repeat(90)], value: "slow", input: "edit" },
          { kind: "metric", name: "count", label: "Actions", value: count },
          { kind: "button", name: "refresh", label: "Refresh", input: "edit" },
          { kind: "text", name: "long", label: "W".repeat(160) }
        ];
        if (count >= 6) {
          controls[2].value = message === "focus denied" ? (count === 7 ? 3 : 1) : 2;
          controls[2].max = 1000;
          controls[3].options = ["A", "B", "C", "D"];
          controls[3].value = "A";
          for (const index of [2, 3]) {
            const last = history.filter(action => action.name === controls[index].name).pop();
            if (last) controls[index].value = last.value;
          }
        }
        if (count <= 1) {
          for (let i = 0; i < 3; i++) controls.splice(2, 0, { kind: "text", name: "info" + i, label: "W".repeat(160) });
        }
        if (message.startsWith("refresh:")) {
          if (count === 5) controls[2] = { value: 1, ...controls[2] };
          controls.unshift(controls.splice(2, 1)[0]);
        }
        if (message.startsWith("mode:")) controls.unshift(controls.splice(3, 1)[0]);
        return c.sdk.ui.set("tools", controls);
      }
      export function init(c) {
        if (c.sdkApiVersion !== 2 || c.sdk.status || typeof fetch !== "undefined") throw 1;
        return draw(c, "ready");
      }
      export async function onEvent(e, c) {
        if (e.sdkApiVersion !== 2) throw 2;
        if (e.type === "room.connection") { connected = true; return; }
        if (!connected || e.type !== "ui.action" || e.input !== "edit" || e.panel !== "tools") throw 3;
        count++;
        if (count > 9) {
          history.push({ name: e.name, value: e.value });
          return draw(c, history.map(action => action.value).join(","));
        }
        if (e.name === "speed" && e.value === 3) {
          try { await c.sdk.ui.focus("tools", "mode", e.token); }
          catch (error) {
            if (error !== "capability-denied") throw error;
            return draw(c, "focus denied");
          }
        }
        if (e.name === "start") {
          await c.sdk.ui.focus("tools", "speed", e.token);
          let denied = false;
          try { await c.sdk.ui.focus("tools", "mode", e.token); } catch (error) { denied = error === "capability-denied"; }
          if (!denied) throw 4;
        }
        await draw(c, e.name + ":" + typeof e.value + ":" + e.value);
      }
    `);
    const client = extractRoomPluginV2ClientArtifact(pkg);
    const bindingId = randomUUID(), packageId = randomUUID();
    const identity = { schemaVersion: 2, bindingId, packageId, pluginId: pkg.artifact.manifest.id, version: "1.0.0",
      artifactSha256: pkg.artifactSha256, generation: 1, bindingRevision: 1 };
    const fixture = await startLightSceneRoomPluginFixture();
    await withCleanup(async () => {
      let available = true, reads = 0, snapshots = 0;
      const actor = await enterOwnedPluginRoom(browser, fixture, async context => {
        // Hold the focus reply until Chromium has processed the next keystroke.
        await context.addInitScript(() => {
          window.Worker = class extends Worker {
            constructor(url: string | URL, options?: WorkerOptions) {
              super(url, options);
              this.addEventListener("message", event => {
                if (event.data?.type !== "requests") return;
                if (document.body?.dataset.delayPanel && event.data.requestsJson.includes('"ui.set"')) {
                  event.stopImmediatePropagation();
                  window.addEventListener("change", () => this.onmessage?.(event), { once: true });
                  document.body.dataset.delayPanel = "waiting";
                  return;
                }
                if (!event.data.requestsJson.includes('"ui.focus"')) return;
                const field = document.activeElement;
                if (!(field instanceof HTMLInputElement) || field.value !== "3") return;
                event.stopImmediatePropagation();
                field.addEventListener("input", () => this.onmessage?.(event), { once: true });
              }, true);
            }
          };
        });
        await context.route(url => url.pathname.endsWith("/plugins/runtime") && url.search === "?schemaVersion=2&publicInputs=1", route => {
          snapshots++;
          const path = new URL(route.request().url()).pathname.replace(/runtime$/, `packages/${packageId}/content`);
          const binding = available ? { ...identity, available, config: {}, approvedCapabilities: [], ui: ["view.ui", "input.ui"],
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
        const viewport = actor.page.viewportSize()!;
        await actor.page.setViewportSize({ width: 800, height: 500 });
        await openMeetingPanel(actor.page, "room");
        const panel = actor.page.locator("#room-plugin-panels fieldset");
        await expect(panel).toBeVisible();
        await expect(panel).toContainText("<b>literal</b> ready");
        await expect(panel.locator("b")).toHaveCount(0);
        expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth
          && node.offsetWidth <= node.parentElement!.clientWidth && node.parentElement!.scrollWidth <= node.parentElement!.clientWidth)).toBe(true);
        const button = panel.getByRole("button", { name: "Edit speed" }), speed = panel.getByRole("spinbutton"), mode = panel.getByRole("combobox");
        await button.dispatchEvent("click");
        await button.scrollIntoViewIfNeeded();
        await expect(speed).not.toBeInViewport();
        await button.click();
        await expect(panel).toContainText("Actions: 1");
        await expect(speed).toBeFocused();
        await expect(speed).toBeInViewport({ ratio: 1 });
        await actor.page.setViewportSize(viewport);
        await speed.fill("11");
        await speed.press("Escape");
        await expect(panel).toBeHidden();
        await openMeetingPanel(actor.page, "room");
        await expect(speed).toHaveValue("1");
        await speed.fill("11");
        await speed.press("Tab");
        await expect(speed).toHaveValue("1");
        await speed.fill("7.5");
        await speed.press("Tab");
        await expect(panel).toContainText("speed:number:7.5");
        await expect(speed).toHaveValue("1");
        await expect(mode).toBeFocused();
        await mode.press("ArrowDown");
        await expect(panel).toContainText("mode:string:fast");
        await expect(panel).toContainText("Actions: 3");
        await expect(mode).toHaveValue("slow");
        await expect(mode).toBeFocused();
        // Cross a full renewal interval so both bursts fit the SDK request budget.
        const renewed = snapshots + 2;
        await expect.poll(() => snapshots, { timeout: 15_000 }).toBeGreaterThanOrEqual(renewed);
        // Trigger a guest redraw without committing the number by moving focus to the button.
        const refresh = panel.getByRole("button", { name: "Refresh" });
        await refresh.evaluate(node => node.addEventListener("mousedown", event => event.preventDefault()));
        await speed.fill("8");
        for (const count of [4, 5, 6]) {
          await refresh.click();
          await expect(panel).toContainText(`Actions: ${count}`);
          await expect(speed).toBeFocused();
          await expect(speed).toHaveValue(count === 6 ? "2" : "8");
        }
        await speed.fill("3");
        await speed.press("Enter");
        await actor.page.keyboard.press("2");
        await expect(panel).toContainText("focus denied");
        await expect(speed).toBeFocused();
        await expect(speed).toHaveValue("32");
        await expect(panel).toContainText("Actions: 7");
        await speed.press("Tab");
        await expect(panel).toContainText("speed:number:32");
        await expect(panel).toContainText("Actions: 8");
        await expect(speed).toHaveValue("2");
        // Returning to the Enter value suppresses a second change on Tab.
        await speed.fill("3");
        await speed.press("Enter");
        await actor.page.keyboard.press("2");
        await expect(panel).toContainText("Actions: 9");
        await expect(speed).toHaveValue("32");
        await speed.press("Backspace");
        await speed.press("Tab");
        await expect(speed).toHaveValue("1");
        await expect(panel).toContainText("Actions: 9");
        const nextBurst = snapshots + 2;
        await expect.poll(() => snapshots, { timeout: 15_000 }).toBeGreaterThanOrEqual(nextBurst);
        // Release each of the first two redraws only after the next trusted
        // change has been queued. Read the first redraw before the third key.
        for (const numeric of [true, false]) {
          const field = numeric ? speed : mode;
          const submit = numeric ? "Enter" : "ArrowDown";
          const delay = () => actor.page.evaluate(() => { document.body.dataset.delayPanel = "armed"; });
          const waiting = () => actor.page.waitForFunction(() => document.body.dataset.delayPanel === "waiting");
          await delay();
          if (numeric) await speed.fill("3");
          await field.press(submit);
          await waiting();
          await delay();
          if (numeric) await actor.page.keyboard.press("2");
          await actor.page.keyboard.press(submit);
          await waiting();
          await actor.page.evaluate(() => { delete document.body.dataset.delayPanel; });
          await expect(field).toBeFocused();
          await expect(field).toHaveValue(numeric ? "32" : "C");
          if (numeric) await actor.page.keyboard.press("1");
          await actor.page.keyboard.press(submit);
          await expect(panel).toContainText(numeric ? "3,32,321" : "3,32,321,B,C,D");
          await expect(field).toHaveValue(numeric ? "321" : "D");
        }
        available = false;
        await expect(actor.page.locator("#room-plugin-status-list")).toContainText("не поддерживаются", { timeout: 15_000 });
        expect(await running()).toBe(0);
        await expect(panel).toHaveCount(0);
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

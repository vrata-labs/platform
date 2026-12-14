import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";
import { observeReferenceTest } from "./reference-test-observation";
import { cleanupAll } from "./test-cleanup";

const observations = new Map<Page, ReturnType<typeof observeReferenceTest>>();
const raySamples: unknown[] = [];
function observation(page: Page) {
  let value = observations.get(page);
  if (!value) { value = observeReferenceTest(page); observations.set(page, value); }
  return value;
}
async function attachPhaseDiagnostics(testInfo: TestInfo, name: string) {
  const clients = [...observations.values()].map(value => value.snapshot());
  await testInfo.attach(name, { body: JSON.stringify({ clients, raySamples }), contentType: "application/json" });
}
test.beforeEach(() => { observations.clear(); raySamples.length = 0; });
test.afterEach(async ({}, testInfo) => {
  for (const value of observations.values()) value.stop();
  await attachPhaseDiagnostics(testInfo, "marker-phase-diagnostics");
});

// Keep call/source diagnostics without expensive software-WebGL canvas snapshots.
test.use({ trace: process.env.PLAYWRIGHT_TRACE === "1"
  ? { mode: "retain-on-failure", screenshots: false, snapshots: false, sources: true }
  : "off" });

const postgres = process.env.VRATA_TEST_POSTGRES_URL;
let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>> | undefined;
test.beforeAll(async () => {
  test.setTimeout(120000);
  if (postgres) fixture = await startReferenceTemplateFixture(postgres);
});
test.afterAll(async () => { test.setTimeout(120000); await fixture?.close(); });

test("meeting room marker targets, blocks a second participant and releases the seat", async ({ page, request, browser, launchOptions, headless, channel }, testInfo) => {
  test.skip(!fixture, "Local reference checks require VRATA_TEST_POSTGRES_URL (provided by CI)");
  test.setTimeout(300000);
  const headers = { "x-vrata-admin-token": "test-admin-token" };
  const response = await request.post(`${fixture!.origin}/api/rooms`, {
    headers, data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Volumetric marker review" }
  });
  expect(response.status()).toBe(201);
  const room = await response.json();
  const roomUrl = `${room.roomLink}?debug=1&scenefit=0&onboard=0`;
  let observerBrowser: Browser | undefined;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    // Isolate participants' software-GPU queues while both clients render.
    // See docs/reviews/2026-09-28-seat-marker-gpu-profile.md for the measured
    // shared-process stalls. Resolution, runtime and interaction deadlines stay intact.
    observerBrowser = await browser.browserType().launch({ ...launchOptions, headless, channel });
    const observer = await observerBrowser.newPage({ viewport: { width: 640, height: 480 } });
    observer.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width: 640, height: 480 });
    const manifestResponse = page.waitForResponse(value => /\/scene\.json(?:[?#]|$)/.test(value.url()));
    await join(page, roomUrl);
    // Discovery runs before workspace builds. Load the shipping ESM parser
    // only in the running scenario, like the reference fixture's storage.
    const { parseSceneBundleManifest }: typeof import("../../apps/runtime-web/src/scene-bundle.js") =
      await import(pathToFileURL(resolve("apps/runtime-web/dist/scene-bundle.js")).href);
    const manifest = parseSceneBundleManifest(await (await manifestResponse).json());
    const seat = manifest.anchors!.seatAnchors[0] as Seat;
    expect(seat.id).toBeTruthy();
    await join(observer, roomUrl);
    const initial = await page.evaluate(() => {
      const d = (window as any).__VRATA_DEBUG__;
      return { participantId: d.participantId, root: d.localPose.root };
    });
    const reviewPose = seatReviewPose(seat);
    for (const client of [page, observer]) {
      expect(await client.evaluate(pose => (window as any).__VRATA_TEST__.setSceneReviewPose(pose), reviewPose)).toBe(true);
      await client.mouse.move(0, 0);
    }
    await waitFrames(page);
    // This is a real pointer ray through the marker centre, not forcedSeatId.
    await page.mouse.move(320, 240);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__.interactionRay.seatId)).toBe(seat.id);
    await page.evaluate(() => (window as any).__VRATA_TEST__.confirmInteraction());
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__.currentSeatId), { timeout: 15000 }).toBe(seat.id);
    await expect.poll(() => observer.evaluate(id => (window as any).__VRATA_DEBUG__.seatOccupancy[id], seat.id), { timeout: 15000 }).toBe(initial.participantId);
    const observerPose = await observer.evaluate(() => (window as any).__VRATA_DEBUG__.localPose.root);
    await observer.mouse.move(320, 240);
    await expect.poll(async () => {
      const sample = await observation(observer).measure("occupied-ray", () => observer.evaluate(({ seatId, participantId }) => {
        const d = (window as any).__VRATA_DEBUG__;
        // Only the predicate's own evaluation supplies this snapshot. No extra
        // page call is queued after a 5s timeout; pending latency stays in Node.
        return { seatId: d.interactionRay.seatId, active: d.interactionRay.active,
          mode: d.interactionRay.mode, targetKind: d.interactionRay.targetKind,
          origin: d.interactionRay.origin, direction: d.interactionRay.direction,
          occupiedByExpected: d.seatOccupancy[seatId] === participantId,
          currentSeatId: d.currentSeatId, root: d.localPose.root };
      }, { seatId: seat.id, participantId: initial.participantId }));
      raySamples.push(sample); if (raySamples.length > 8) raySamples.shift();
      return sample.seatId;
    }, { timeout: 5000 }).toBe(null);
    await observer.evaluate(() => (window as any).__VRATA_TEST__.confirmInteraction());
    await waitFrames(observer);
    expect(await observer.evaluate(() => (window as any).__VRATA_DEBUG__.currentSeatId)).toBe(null);
    expect(await observer.evaluate(() => (window as any).__VRATA_DEBUG__.localPose.root)).toEqual(observerPose);
    expect(await page.evaluate(root => (window as any).__VRATA_TEST__.teleportToFloor(root.x, root.z), initial.root)).toBe(true);
    await expect.poll(() => observer.evaluate(id => (window as any).__VRATA_DEBUG__.seatOccupancy[id] ?? null, seat.id), { timeout: 15000 }).toBe(null);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__.currentSeatId), { timeout: 15000 }).toBe(null);
    await testInfo.attach("room-review-settings", { body: JSON.stringify({ seat, reviewPose, initial, fixture: fixture!.fixtureFingerprint, errors }, null, 2), contentType: "application/json" });
    expect(errors).toEqual([]);
  } catch (error) {
    await attachPhaseDiagnostics(testInfo, "marker-failure-before-cleanup").catch(() => {});
    throw error;
  } finally {
    await cleanupAll([
      () => observerBrowser?.close(),
      async () => {
        // The per-test request fixture can already be closed after a test timeout.
        const deleted = await fetch(new URL(`/api/rooms/${room.roomId}`, fixture!.origin), {
          method: "DELETE", headers, signal: AbortSignal.timeout(15000)
        });
        expect([200, 204, 404]).toContain(deleted.status);
      }
    ]);
  }
});

interface Seat { id: string; yaw: number; seatHeight: number; radius: number; position: { x: number; y: number; z: number } }
function seatReviewPose(seat: Seat) {
  // Stand just outside the first chair, avoiding the meeting table. Compensate
  // the real pitch->camera(0,1.6,0) hierarchy instead of just subtracting 1.6 from Y.
  const forward = { x: -Math.sin(seat.yaw), z: -Math.cos(seat.yaw) };
  const right = { x: Math.cos(seat.yaw), z: -Math.sin(seat.yaw) };
  const eye = { x: seat.position.x + forward.x * 0.5 + right.x * 0.75,
    y: seat.position.y + seat.seatHeight + 1.05, z: seat.position.z + forward.z * 0.5 + right.z * 0.75 };
  const delta = { x: seat.position.x - eye.x, y: seat.position.y + seat.seatHeight + 0.163 - eye.y, z: seat.position.z - eye.z };
  const yaw = Math.atan2(-delta.x, -delta.z), pitch = Math.atan2(delta.y, Math.hypot(delta.x, delta.z));
  return { position: { x: eye.x - Math.sin(yaw) * Math.sin(pitch) * 1.6,
    y: eye.y - Math.cos(pitch) * 1.6, z: eye.z - Math.cos(yaw) * Math.sin(pitch) * 1.6 }, yaw, pitch, fovDegrees: 52 };
}
async function join(page: Page, url: string) {
  observation(page);
  await page.goto(url);
  try {
    await expect.poll(() => page.evaluate(() => {
      const debug = (window as any).__VRATA_DEBUG__;
      return {
        state: debug?.sceneBundleState ?? null,
        failure: debug?.sceneDebug?.failureReason ?? null,
        missing: debug?.sceneDebug?.missingAssets ?? []
      };
    }), { timeout: 90000 }).toEqual({ state: "loaded", failure: null, missing: [] });
  } catch (error) {
    // Do not sample/read back the WebGL canvas while another client is loading.
    // Preserve the original failure even if the page has already closed.
    await page.evaluate(() => {
      const debug = (window as any).__VRATA_DEBUG__;
      const scene = debug?.sceneDebug;
      return {
        state: debug?.sceneBundleState ?? null,
        loadStage: scene?.loadStage ?? null,
        assetBytesLoaded: scene?.assetBytesLoaded ?? null,
        assetBytesExpected: scene?.assetBytesExpected ?? null,
        roomStateConnected: debug?.roomStateConnected ?? false,
        documentReadyState: document.readyState,
        visibilityState: document.visibilityState,
        hardwareConcurrency: navigator.hardwareConcurrency,
        resourceCount: performance.getEntriesByType("resource").length
      };
    }).then(snapshot => test.info().attach("marker-scene-load-timeout", {
      body: JSON.stringify(snapshot, null, 2), contentType: "application/json"
    })).catch(() => {});
    throw error;
  }
  await expect.poll(() => observation(page).measure("room-state", () => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)), { timeout: 30000 }).toBe(true);
  expect(await page.evaluate(() => (window as any).__VRATA_DEBUG__.sceneDebug.missingAssets)).toEqual([]);
  await expect(page.locator("#meeting-work-panel")).toBeHidden();
}
async function waitFrames(page: Page) {
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

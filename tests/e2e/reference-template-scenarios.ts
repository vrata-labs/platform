import { openMeetingPanel } from "./meeting-tools-acceptance";
import { expect, test, observeScenePage, type APIRequestContext, type Browser, type Page, type TestInfo } from "./scene-network-fixture";
import { randomUUID } from "node:crypto";
import { PDFDocument, rgb } from "pdf-lib";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";
import { identityProtocolAt } from "./staging-identity";
import { observeReferenceTest } from "./reference-test-observation";

export function referenceTemplateScenarios(staging: boolean) {
let fixture: Pick<Awaited<ReturnType<typeof startReferenceTemplateFixture>>, "origin" | "close">;
const token = staging ? process.env.STAGING_ADMIN_TOKEN! : "test-admin-token";
const headers = { "x-vrata-admin-token": token };
const rooms = new Set<string>();
const postgres = process.env.VRATA_TEST_POSTGRES_URL;
const observations = new Map<Page, ReturnType<typeof observeReferenceTest>>();
const buffers = new Map<Page, unknown>();
function observation(page: Page) {
  let value = observations.get(page);
  if (!value) { value = observeReferenceTest(page); observations.set(page, value); }
  return value;
}
async function attachPhaseDiagnostics(testInfo: TestInfo, name: string) {
  const samples = [...observations].map(([page, value], pageIndex) => ({
    pageIndex, ...value.snapshot(), renderBuffer: buffers.get(page) ?? null
  }));
  await testInfo.attach(name, { body: JSON.stringify(samples), contentType: "application/json" });
}
test.use({ viewport: { width: 960, height: 600 } });
test.beforeAll(async () => {
  test.setTimeout(120000);
  if (staging) {
    expect(token).toBeTruthy();
    const origin = process.env.BASE_URL!;
    expect(new URL(origin).protocol).toBe("https:");
    fixture = {
      origin,
      async close() {
        const failures: string[] = [];
        for (const id of rooms) {
          try {
            const response = await fetch(new URL(`/api/rooms/${id}`, origin), { method: "DELETE", headers, signal: AbortSignal.timeout(15000) });
            if (!response.ok && response.status !== 404) failures.push(`${id}:${response.status}`);
          } catch { failures.push(`${id}:unavailable`); }
        }
        expect(failures, "cleanup of disposable reference rooms").toEqual([]);
      }
    };
    const catalog = await (await fetch(new URL("/api/templates", origin))).json();
    expect(catalog.items.map((row: { templateId: string; currentVersion: string }) => `${row.templateId}@${row.currentVersion}`)).toEqual(["personal-room-basic@2.0.0", "meeting-room-basic@2.0.0", "presentation-room-basic@2.0.0"]);
  } else if (postgres) fixture = await startReferenceTemplateFixture(postgres);
});
test.afterAll(async () => { test.setTimeout(120000); if (fixture) await fixture.close(); });
test.beforeEach(() => { observations.clear(); buffers.clear(); test.skip(!staging && !postgres, "Reference-template browser tests require VRATA_TEST_POSTGRES_URL"); test.setTimeout(300000); });
test.afterEach(async ({}, testInfo) => {
  for (const value of observations.values()) value.stop();
  // No additional page.evaluate during a timeout/cleanup: retain pending latency as-is.
  await attachPhaseDiagnostics(testInfo, "reference-phase-diagnostics");
});

async function create(request: APIRequestContext, templateId: string) {
  const response = await request.post(`${fixture.origin}/api/rooms`, { headers, data: { tenantId: "demo-tenant", templateId, name: `Reference ${randomUUID().slice(0, 8)}` } });
  expect(response.status()).toBe(201); const room = await response.json(); rooms.add(room.roomId);
  expect(room.templateId).toBe(templateId); expect(room.templateVersion).toBe("2.0.0");
  return room;
}
async function hostLink(request: APIRequestContext, roomId: string) {
  const invite = await request.post(`${fixture.origin}/api/rooms/${roomId}/invites`, { headers, data: { role: "host", expiresInSeconds: 600 } });
  expect(invite.ok()).toBe(true);
  const url = new URL((await invite.json()).inviteLink); url.searchParams.set("debug", "1"); url.searchParams.set("scenefit", "0"); return url.href;
}
async function openRoom(page: Page, url: string) {
  // Bound software rendering work in multi-client functional checks. Scene
  // sources, materials and device quality profiles keep their product settings.
  await page.setViewportSize({ width: 640, height: 400 });
  observation(page);
  try { await page.goto(url); }
  catch { throw new Error("reference_room_navigation_failed"); }
}
async function join(page: Page, url: string, guestJoinMuted?: boolean) {
  await openRoom(page, url);
  if (guestJoinMuted !== undefined) {
    // The pre-join screen applies the room's template, also at identity floor 2 where the manifest is refused.
    await expect(page.locator("#guest-onboarding")).toBeVisible({ timeout: 120000 });
    await expect(page.locator("#guest-join-muted")).toBeChecked({ checked: guestJoinMuted });
  }
  await expect.poll(async () => await page.locator("#guest-onboarding").isVisible()
    || await page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneBundleState === "loaded"), { timeout: 120000 }).toBe(true);
  if (await page.locator("#guest-onboarding").isVisible()) {
    await page.locator("#guest-name-input").fill("Reference participant");
    await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
  }
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneBundleState), { timeout: 90000 }).toBe("loaded");
  await expect.poll(() => observation(page).measure("room-state", () => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)), { timeout: 30000 }).toBe(true);
  expect(await page.evaluate(() => {
    const d = (window as any).__VRATA_DEBUG__;
    return { failure: d.sceneDebug.failureReason, missing: d.sceneDebug.missingAssets, integrity: d.template.integrityRequired };
  })).toEqual({ failure: null, missing: [], integrity: true });
}

async function verifySeat(page: Page, seatId: string, observer = page) {
  const initial = await page.evaluate(() => {
    const d = (window as any).__VRATA_DEBUG__;
    return { participantId: d.participantId, root: d.localPose.root };
  });
  expect(await page.evaluate(id => (window as any).__VRATA_TEST__.requestSeatClaimById(id), seatId)).toBe(true);
  await expect.poll(() => observer.evaluate(id => (window as any).__VRATA_DEBUG__?.seatOccupancy?.[id], seatId), { timeout: 15000 }).toBe(initial.participantId);
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.currentSeatId), { timeout: 15000 }).toBe(seatId);
  expect(await page.evaluate(root => (window as any).__VRATA_TEST__.teleportToFloor(root.x, root.z), initial.root)).toBe(true);
  await expect.poll(() => observer.evaluate(id => (window as any).__VRATA_DEBUG__?.seatOccupancy?.[id] ?? null, seatId), { timeout: 15000 }).toBe(null);
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.currentSeatId ?? null), { timeout: 15000 }).toBe(null);
  await expect.poll(() => page.evaluate(() => {
    const root = (window as any).__VRATA_DEBUG__?.localPose?.root;
    return [root?.x, root?.y, root?.z].map(value => Number(value?.toFixed(3)));
  }), { timeout: 15000 }).toEqual([initial.root.x, initial.root.y, initial.root.z].map(value => Number(value.toFixed(3))));
}

async function captureReferenceView(page: Page, name: string) {
  // These reference screenshots compare the 3D scene itself, independent of the panel.
  const body = await observation(page).measure("visual-capture", () => page.screenshot({ style: "#meeting-shell { visibility: hidden; }" }));
  await test.info().attach(name, { body, contentType: "image/png" });
}

async function createReferenceClient(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 640, height: 400 }, deviceScaleFactor: 0.5 });
  try { return { context, page: await observeScenePage(context.newPage()) }; }
  catch (error) { await context.close(); throw error; }
}

async function assertReferenceRenderBuffer(page: Page) {
  const sample = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>("#scene canvas");
    return [innerWidth, innerHeight, devicePixelRatio, canvas?.width, canvas?.height];
  });
  buffers.set(page, sample);
  expect(sample).toEqual([640, 400, 0.5, 320, 200]);
}

if (staging) test("reference UI shows three real previews and creates an owner-bound private workspace", async ({ page, request }) => {
  await page.goto(`${fixture.origin}/control-plane`);
  await page.locator("#admin-token-input").fill(token);
  await expect(page.locator(".template-card")).toHaveCount(3);
  await page.locator("#template-gallery").scrollIntoViewIfNeeded();
  await expect.poll(() => page.locator(".template-card img").evaluateAll(images => images.every(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
  await expect(page.locator("#template-select")).toHaveValue("personal-room-basic");
  await expect(page.locator("#room-visibility-select")).toHaveValue("private");
  await expect(page.locator("#room-visibility-select")).toBeDisabled();
  await expect(page.locator("#guest-access-input")).not.toBeChecked();
  // Floor 2 never takes an owner ID from the form: the admitted Member invitation recipient
  // becomes Owner only through an explicit administrator transfer.
  const v2 = await identityProtocolAt(fixture.origin) === 2;
  const owner = `owner-${randomUUID()}`;
  await page.locator("#room-name-input").fill(`Workspace ${randomUUID().slice(0,8)}`);
  if (v2) await expect(page.locator("#room-owner-input")).toHaveAttribute("readonly", "");
  else await page.locator("#room-owner-input").fill(owner);
  const created = page.waitForResponse(response => response.url() === `${fixture.origin}/api/rooms` && response.request().method() === "POST");
  await page.locator("#create-room").click();
  const response = await created; expect(response.status()).toBe(201); const room = await response.json();
  rooms.add(room.roomId);
  expect(room.templateVersion).toBe("2.0.0"); expect(room.visibility).toBe("private"); expect(room.ownerParticipantId).toBe(v2 ? null : owner);
  await expect(page.locator("#template-select")).toBeDisabled();
  await expect(page.locator("#bind-scene-bundle")).toBeDisabled();
  if (v2) {
    await expect(page.locator("#publish-status")).toContainText("published-member-invite-created");
    const link = new URL((await page.locator("#invite-link").getAttribute("href"))!);
    link.searchParams.set("debug", "1"); link.searchParams.set("scenefit", "0");
    await page.addInitScript(() => localStorage.setItem("vrata.notes.scope", "shared"));
    await join(page, link.href);
    const recipient = await page.evaluate(() => (window as any).__VRATA_DEBUG__.participantId as string);
    const control = await request.get(`${fixture.origin}/api/rooms/${room.roomId}/session-control`, { headers });
    expect(control.status()).toBe(200);
    const transferred = await request.post(`${fixture.origin}/api/rooms/${room.roomId}/owner/transfer`, { headers,
      data: { participantId: recipient, expectedRevision: (await control.json()).authorityRevision } });
    expect(transferred.status()).toBe(200);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.personalRoom?.isOwner), { timeout: 20000 }).toBe(true);
  } else {
    await page.addInitScript(id => { sessionStorage.setItem("vrata.participantId", id); localStorage.setItem("vrata.notes.scope", "shared"); }, owner);
    await join(page, `${room.roomLink}?debug=1&scenefit=0&onboard=0`);
  }
  await captureReferenceView(page, "personal-spawn");
  await verifySeat(page, "owner-desk-seat");
  await expect(page.locator("#notes-scope-select")).toHaveValue("private");
  const info = await page.evaluate(() => (window as any).__VRATA_DEBUG__.template);
  expect(info).toMatchObject({ id: "personal-room-basic", version: "2.0.0", sceneReleaseId: "personal-workspace-v1@0.4.2", integrityRequired: true });
  await openMeetingPanel(page, "notes");
  await page.locator("#notes-editor").fill("Private reference notes");
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.notes?.saveState), { timeout: 15000 }).toBe("saved");
  // Knowing the owner's public ID never opens a private workspace; floor 2 also refuses the legacy request shape.
  const denied = await request.post(`${fixture.origin}/api/tokens/state`, { data: { roomId: room.roomId, participantId: "other-user", displayName: "Other" } });
  expect(denied.status()).toBe(v2 ? 426 : 403);
  if (v2) {
    const uninvited = await request.post(`${fixture.origin}/api/tokens/state`, { data: { roomId: room.roomId, identityProtocolVersion: 2, displayName: "Other" } });
    expect(uninvited.status()).toBe(403);
  }
});

async function preparePresentation(page: Page, request: APIRequestContext) {
  const room = await create(request, "presentation-room-basic");
  await openRoom(page, await hostLink(request, room.roomId));
  await expect(page.locator("#guest-onboarding")).toBeVisible();
  await expect(page.locator("#guest-join-muted")).toBeChecked();
  await page.locator("#guest-name-input").fill("Presenter");
  await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
  await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneBundleState), { timeout: 90000 }).toBe("loaded");
  const pdf = await PDFDocument.create();
  pdf.addPage([640,360]).drawRectangle({ x:0, y:0, width:640, height:360, color:rgb(.9,.08,.08) });
  pdf.addPage([640,360]).drawRectangle({ x:0, y:0, width:640, height:360, color:rgb(.08,.18,.9) });
  await expect(page.locator("#document-upload-button")).toBeEnabled({ timeout: 30000 });
  await openMeetingPanel(page, "present");
  await page.setInputFiles("#document-upload-input", { name: "reference-slides.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) });
  await page.locator("#document-upload-button").click();
  await expect(page.locator("#document-select")).toContainText("reference-slides.pdf", { timeout: 30000 });
  await page.locator("#document-surface-button").click();
  await expect(page.locator("#presentation-page-label")).toHaveText("Page 1 / 2", { timeout: 30000 });
  await page.locator("#presentation-next").click();
  return room;
}

async function joinLatePresentation(late: Page, roomLink: string, testInfo: TestInfo) {
  try { await join(late, `${roomLink}?debug=1&scenefit=0&onboard=0`); }
  catch (error) {
    await attachPhaseDiagnostics(testInfo, "late-join-diagnostic");
    throw error;
  }
  await expect.poll(() => late.evaluate(() => `${(window as any).__VRATA_DEBUG__?.pdfPresentation?.renderState}:${(window as any).__VRATA_DEBUG__?.pdfPresentation?.page}`), { timeout: 30000 }).toBe("ready:2");
  await expect(late.locator("#presentation-prev")).toBeDisabled();
}

test("reference presentation applies join-muted defaults and restores rendered PDF pages for late join",
async ({ request, browser, launchOptions, headless, channel }, testInfo) => {
  const publisher = await createReferenceClient(browser);
  let observerBrowser: Browser | undefined;
  try {
    const room = await preparePresentation(publisher.page, request);
    observerBrowser = await browser.browserType().launch({ ...launchOptions, headless, channel });
    const viewer = await createReferenceClient(observerBrowser);
    try {
      await joinLatePresentation(viewer.page, room.roomLink, testInfo);
      await assertReferenceRenderBuffer(publisher.page);
      await assertReferenceRenderBuffer(viewer.page);
      await verifySeat(publisher.page, "seat-01", viewer.page);
    } catch (error) {
      await attachPhaseDiagnostics(testInfo, "reference-failure-before-cleanup");
      throw error;
    } finally { await viewer.context.close(); }
  } finally { await observerBrowser?.close(); await publisher.context.close(); }
});

}

import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { roomSceneModel, roomScenePackage } from "../../apps/api/src/testing/room-scene-package";
import { createStoredZip } from "../../apps/api/src/stored-zip";
import { installFunctionalFrameBudget } from "./functional-frame-budget";
import { completeGuestEntry } from "./guest-entry";
import { assignTrainerParts, expectTrainerState, observeTrainerParts, pickTrainerPart } from "./plugin-apps-local";
import { assemblyArchive } from "./plugin-apps-scene";
import { assertDenied, bearer, buildClientExample, pluginPath, privateHttp, sha256 } from "./plugin-author-scenarios";
import { act, uploadThroughUi } from "./plugin-author-ui";
import { observeRoomEntry, observeSceneBytes } from "./room-pages-observation";
import { enableLocalPlugins } from "./room-plugin-fixture";
import { startReferenceTemplateFixture } from "./reference-template-fixture";

type RoomLinks = { roomId: string; roomLink: string; aboutUrl: string };
let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>>;
let editableRoom: RoomLinks;

async function enterMember(request: APIRequestContext, roomId: string, displayName: string) {
  const { origin, adminToken } = fixture;
  const invite = await request.post(`${origin}/api/rooms/${roomId}/invites`, {
    headers: { "x-vrata-admin-token": adminToken }, data: { role: "member" }
  });
  expect(invite.status()).toBe(201);
  const inviteToken = new URL((await invite.json()).inviteLink).searchParams.get("invite");
  const joined = await request.post(`${origin}/api/tokens/state`, {
    data: { roomId, displayName, inviteToken, identityProtocolVersion: 2 }
  });
  expect(joined.status()).toBe(200);
  return await joined.json() as { participantId: string; identityCredential: string; token: string };
}

async function signInManager(page: Page, { roomId, roomLink }: RoomLinks, identityCredential: string) {
  await page.addInitScript(({ roomId, identityCredential }) => {
    sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
  }, { roomId, identityCredential });
  await page.goto(`${roomLink}/admin?lang=en`);
  await expect(page.getByText("Management is unavailable or requires verified access.")).toBeVisible();
  await page.getByRole("button", { name: "Sign in with saved access" }).click();
  await expect(page.getByLabel("Description")).toBeVisible();
}

function compressedSceneWithTexture() {
  const directory = mkdtempSync(resolve(tmpdir(), "vrata-room-scene-"));
  const texture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWM4E+oCRwzEcQBM8hZRYJzH5wAAAABJRU5ErkJggg==", "base64");
  try {
    mkdirSync(resolve(directory, "textures"));
    writeFileSync(resolve(directory, "textures/wall.png"), texture);
    writeFileSync(resolve(directory, "scene.glb"), roomSceneModel(2));
    writeFileSync(resolve(directory, "scene.json"), JSON.stringify({
      schemaVersion: 1, sceneId: "textured-room", label: "Second triangle", source: "fixture", glbPath: "scene.glb",
      spawnPoints: [{ id: "entry", position: { x: 0, y: 1.6, z: 2 } }],
      materialOverrides: [{ match: "*", mapPath: "textures/wall.png" }]
    }));
    execFileSync("zip", ["-q", "-9", "bundle.zip", "scene.json", "scene.glb", "textures/wall.png"], { cwd: directory });
    const archive = readFileSync(resolve(directory, "bundle.zip"));
    // Require an actual Deflate entry so that the fixture cannot silently test only stored ZIP entries.
    expect(archive.readUInt16LE(8)).toBe(8);
    return { archive, texture };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.use({ trace: "off", screenshot: "off", video: "off", deviceScaleFactor: 0.25 });
test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  test.skip(!process.env.VRATA_TEST_POSTGRES_URL, "Requires an isolated PostgreSQL fixture");
  fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
    identityProtocol: 2,
    extraEnv: origin => ({ RUNTIME_BASE_URL: origin, FEATURE_AVATARS: "false", PRESENCE_TTL_MS: "6000" }),
    async beforeCatalogActivation(origin, adminToken) {
      // Exercise the retained scene contract alongside rooms from the active catalog.
      const created = await fetch(`${origin}/api/rooms`, {
        method: "POST",
        headers: { "x-vrata-admin-token": adminToken, "content-type": "application/json" },
        body: JSON.stringify({ tenantId: "demo-tenant", templateId: "meeting-room-basic", templateVersion: "0.1.0",
          name: "Editable meeting", pageVisibility: "public" })
      });
      expect(created.status, created.ok ? undefined : await created.text()).toBe(201);
      editableRoom = await created.json();
    }
  });
});
test.afterAll(async () => {
  test.setTimeout(120_000);
  await fixture?.close();
});

test("room managers edit the card and gallery without VR, and stale or revoked tabs cannot save", async ({ page, browser, request }) => {
  const { origin, adminToken } = fixture;
  const operator = { "x-vrata-admin-token": adminToken };
  const { roomId, roomLink, aboutUrl } = editableRoom;
  const roomApi = `${origin}/api/rooms/${roomId}`;
  const pageApi = `${origin}/api/v1/rooms/${roomId}`;
  const adminUrl = `${roomLink}/admin?lang=en`;
  const owner = await enterMember(request, roomId, "Page owner");
  const member = await enterMember(request, roomId, "Page administrator");
  const assignedOwner = await request.post(`${roomApi}/owner/assign-first`, {
    headers: operator, data: { participantId: owner.participantId, expectedRevision: 0 }
  });
  expect(assignedOwner.status()).toBe(201);
  const ownerSession = { authorization: `Bearer ${owner.token}` };
  const roster = `${roomApi}/administrators`;
  const assigned = await request.post(roster, {
    headers: ownerSession, data: { participantId: member.participantId, expectedRevision: 0 }
  });
  expect(assigned.status()).toBe(201);

  const other = await browser.newContext({ deviceScaleFactor: 0.25 });
  try {
    const administrator = await other.newPage();
    const shell = await request.get(adminUrl);
    expect(shell.status()).toBe(200);
    expect(shell.headers()["x-robots-tag"]).toBe("noindex");
    expect(await shell.text()).toBe(await (await request.get(`${origin}/rooms/missing-page/admin`)).text());
    const entryRequests = observeRoomEntry(page);
    await signInManager(page, editableRoom, owner.identityCredential);
    await signInManager(administrator, editableRoom, member.identityCredential);

    // A readable card opened in a fresh tab still leads a manager to administration.
    const freshCard = await other.newPage();
    await freshCard.goto(`${aboutUrl}?lang=en`);
    await expect(freshCard.getByLabel("Administrator recovery code")).toBeVisible();
    await expect(freshCard.getByRole("link", { name: "Manage space" })).toBeHidden();
    await freshCard.evaluate(({ roomId, identityCredential }) => {
      sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
    }, { roomId, identityCredential: member.identityCredential });
    await freshCard.reload();
    await expect(freshCard.getByLabel("Administrator recovery code")).toBeHidden();
    await freshCard.getByRole("button", { name: "Sign in with saved access" }).click();
    await expect(freshCard.getByRole("link", { name: "Manage space" })).toHaveAttribute("href", `/rooms/${roomId}/admin`);
    await freshCard.close();

    const model = page.locator(".room-page-scene-library");
    const modelPath = `${pageApi}/admin/scene-versions`;
    const zip = model.getByLabel("Scene ZIP file");
    const uploadModel = model.getByRole("button", { name: "Upload scene version" });
    const manifestUrl = `${roomApi}/manifest`;
    const manifestScene = async () => {
      const response = await request.get(manifestUrl, { headers: ownerSession });
      expect(response.status()).toBe(200);
      return (await response.json()).sceneBundle;
    };
    const activeScene = await manifestScene();
    await expect(model.getByText("No scene versions have been uploaded.")).toBeVisible();
    await zip.setInputFiles({ name: "broken.zip", mimeType: "application/zip", buffer: Buffer.from("Not a ZIP") });
    await uploadModel.click();
    await expect(model.getByText("The scene ZIP did not pass validation.", { exact: false })).toBeVisible();
    const archive = roomScenePackage();
    const hash = createHash("sha256").update(archive).digest("hex");
    const modelFile = { name: "fixture.zip", mimeType: "application/zip", buffer: archive };
    const uploadRoute = `${modelPath}?version=v1`;
    let fulfilValidation!: () => void;
    const validationVisible = new Promise<void>(resolve => { fulfilValidation = resolve; });
    await page.route(uploadRoute, async route => {
      const response = await route.fetch();
      await validationVisible;
      await route.fulfill({ response });
    }, { times: 1 });
    await zip.setInputFiles(modelFile);
    await uploadModel.click();
    try {
      await expect(model.getByRole("progressbar", { name: "Scene upload progress" })).toBeVisible();
    } finally { fulfilValidation(); }
    await expect(model.getByText("Scene version saved. The active scene is unchanged.")).toBeVisible();
    const item = model.getByRole("listitem").filter({ hasText: hash });
    await expect(item).toContainText("v1 — Validation passed");
    await expect(item).toContainText(/bytes?/);
    await zip.setInputFiles(modelFile);
    await uploadModel.click();
    await expect(zip).toHaveValue("");
    await expect(model.getByRole("listitem")).toHaveCount(1);
    expect(await manifestScene()).toEqual(activeScene);

    const { archive: archiveB, texture } = compressedSceneWithTexture();
    const hashB = createHash("sha256").update(archiveB).digest("hex");
    await model.getByLabel("Version number").fill("v2");
    await zip.setInputFiles({ ...modelFile, buffer: archiveB });
    await uploadModel.click();
    await expect(model.getByText(hashB)).toBeVisible();
    const versionLabel = "Scene version to activate";
    const applyLabel = "Activate scene version";
    const delegatedModel = administrator.locator(".room-page-scene-library");
    await delegatedModel.getByRole("button", { name: "Refresh scene versions" }).click();
    await expect(delegatedModel.getByLabel(versionLabel)).toBeVisible();
    await delegatedModel.getByLabel(versionLabel).selectOption({ label: "Room library: v2" });
    const activate = async (version: string) => {
      await model.getByLabel(versionLabel).selectOption({ label: `Room library: ${version}` });
      await model.getByRole("button", { name: applyLabel }).click();
      await expect(model.getByText(`Active scene: ${version}`)).toBeVisible();
      await expect(model.getByText("The selected scene will load on the next entry or reload.")).toBeVisible();
    };
    const load = async (sha: string, modelBytes: Buffer, textureBytes?: Buffer) => {
      const visitor = await other.newPage();
      try {
        const checkModel = await observeSceneBytes(visitor, `**/api/rooms/${roomId}/scene-files/${sha}/scene.glb`, modelBytes);
        const checkTexture = textureBytes && await observeSceneBytes(visitor, `**/api/rooms/${roomId}/scene-files/${sha}/textures/wall.png`, textureBytes);
        await visitor.goto(`${roomLink}?lang=en`);
        await completeGuestEntry(visitor, "Scene visitor");
        await checkModel();
        if (checkTexture) await checkTexture();
        await expect.poll(() => visitor.evaluate(() =>
          (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string } }).__VRATA_DEBUG__?.sceneBundleState),
        { timeout: 20_000 }).toBe("loaded");
        if (textureBytes) {
          const missingAssets = await visitor.evaluate(() =>
            (window as Window & { __VRATA_DEBUG__?: { sceneDebug?: { missingAssets?: string[] } } }).__VRATA_DEBUG__?.sceneDebug?.missingAssets);
          expect(missingAssets).toEqual([]);
        }
      } finally { await visitor.close(); }
    };
    await activate("v1");
    await delegatedModel.getByRole("button", { name: applyLabel }).click();
    await expect(delegatedModel.getByText("The active scene changed. Refresh scene versions before trying again.")).toBeVisible();
    await load(hash, roomSceneModel());
    await activate("v2");
    await load(hashB, roomSceneModel(2), texture);
    await activate("v1");
    await load(hash, roomSceneModel());

    const controls = page.locator(".room-page-controls");
    const delegatedControls = administrator.locator(".room-page-controls");
    await expect(controls.getByRole("link", { name: "Go to room entry for live media, documents and surfaces" }))
      .toHaveAttribute("href", `${new URL(roomLink).pathname}?lang=en`);
    await expect(controls.getByRole("group", { name: "Administrators" })).toBeVisible();
    await expect(delegatedControls.getByRole("group", { name: "Administrators" })).toHaveCount(0);
    const voice = controls.getByLabel("Voice (room setting)", { exact: true });
    const voiceWasOn = await voice.isChecked();
    await expect(delegatedControls.getByRole("checkbox", { name: /^Voice \(room setting\)/ })).toBeDisabled();
    await voice.setChecked(!voiceWasOn);
    await expect(controls.getByText("Room controls updated.")).toBeVisible();
    await expect(voice).toBeChecked({ checked: !voiceWasOn });
    await voice.setChecked(voiceWasOn);
    await expect(voice).toBeEnabled();
    await controls.getByRole("button", { name: "Create invitation" }).click();
    await expect(controls.getByLabel(/^Invitation link/)).toHaveValue(/\/rooms\/[^?]+\?invite=/);
    page.once("dialog", dialog => { void dialog.dismiss(); });
    await controls.getByRole("button", { name: "Revoke", exact: true }).first().click();
    await expect(controls.getByLabel(/^Invitation link/)).toBeVisible();

    const monitoring = page.locator(".room-page-monitor");
    const adminMonitoring = administrator.locator(".room-page-monitor");
    await expect(monitoring.getByText("Entry policy")).toBeVisible();
    await expect(monitoring.getByText("Last checked")).toBeVisible();
    await expect(adminMonitoring.getByText("Entry policy")).toBeVisible();
    await expect(adminMonitoring.getByRole("heading", { name: "External read keys" })).toBeHidden();
    const refresh = monitoring.getByRole("button", { name: "Refresh monitoring" });
    await page.route(`${pageApi}/monitor`, route => route.fulfill({ status: 503 }), { times: 1 });
    await refresh.click();
    await expect(monitoring.getByText("Couldn't load monitoring. Try again.")).toBeVisible();
    await refresh.click();
    await expect(monitoring.getByText("Last checked")).toBeVisible();

    await monitoring.getByLabel("monitor:read", { exact: true }).check();
    await monitoring.getByLabel("Valid for (days)").fill("1");
    await monitoring.getByRole("button", { name: "Issue read key" }).click();
    const oneTimeKey = monitoring.getByLabel("Copy this key now. It is shown only once.");
    await expect(oneTimeKey).toHaveValue(/^rk1\./);
    const collectorToken = await oneTimeKey.inputValue();
    const collectorHeaders = { authorization: `Bearer ${collectorToken}` };
    const observation = await request.get(`${pageApi}/monitor`, { headers: collectorHeaders });
    expect(observation.status()).toBe(200);
    expect((await observation.json()).presence).toEqual({ state: "not-requested" });
    await monitoring.getByRole("button", { name: "Hide key" }).click();
    await expect(oneTimeKey).toHaveValue("");
    await page.reload();
    await expect(monitoring.getByRole("heading", { name: "External read keys" })).toBeVisible();
    await expect(item).toBeVisible();
    await expect(oneTimeKey).toBeHidden();
    await expect(oneTimeKey).toHaveValue("");
    page.once("dialog", dialog => { void dialog.accept(); });
    await monitoring.getByRole("button", { name: "Revoke read key", exact: false }).click();
    await expect(monitoring.getByRole("button", { name: "Revoke read key", exact: false })).toHaveCount(0);
    expect((await request.get(`${pageApi}/monitor`, { headers: collectorHeaders })).status()).toBe(401);

    const save = page.getByRole("button", { name: "Save settings" });
    const description = "Agenda <strong>draft</strong>";
    await page.getByLabel("Description").fill(description);
    await page.route(`${pageApi}/admin/page`, route => route.abort());
    await save.click();
    await expect(page.getByText("Couldn't confirm the save.", { exact: false })).toBeVisible();
    await expect(save).toBeEnabled();
    await expect(page.getByLabel("Description")).toHaveValue(description);
    await page.unroute(`${pageApi}/admin/page`);
    await save.click();
    await expect(page.getByText("Settings saved.")).toBeVisible();
    const file = page.getByLabel("Screenshot file");
    const upload = page.getByRole("button", { name: "Upload screenshot" });
    await file.setInputFiles({ name: "broken.png", mimeType: "image/png", buffer: Buffer.from("Not a PNG") });
    await upload.click();
    await expect(page.getByText("Couldn't add the screenshot.", { exact: false })).toBeVisible();

    for (const [index, color] of ["red", "green", "blue"].entries()) {
      const png = await page.evaluate(color => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 20;
        const context = canvas.getContext("2d")!;
        context.fillStyle = color;
        context.fillRect(0, 0, 20, 20);
        return canvas.toDataURL("image/png").split(",")[1];
      }, color);
      await file.setInputFiles({ name: `${color}.png`, mimeType: "image/png", buffer: Buffer.from(png, "base64") });
      await upload.click();
      await expect(page.getByLabel(`Screenshot ${index + 1} caption`)).toBeVisible();
      await page.getByLabel(`Screenshot ${index + 1} caption`).fill(`${color} preview`);
    }
    const rows = page.locator(".room-page-gallery li");
    await rows.nth(1).getByRole("button", { name: "Move up" }).click();
    await rows.nth(2).getByRole("button", { name: "Remove screenshot" }).click();
    await save.click();
    await expect(page.getByText("Settings saved.")).toBeVisible();

    const anonymousCard = await other.newPage();
    const cardEntryRequests = observeRoomEntry(anonymousCard);
    await anonymousCard.goto(`${aboutUrl}?lang=en`);
    await expect(anonymousCard.getByText(description, { exact: true })).toBeVisible();
    await expect(anonymousCard.locator("#about-description strong")).toHaveCount(0);
    await expect(anonymousCard.locator("#about-images figcaption")).toHaveText(["green preview", "red preview"]);
    await expect(anonymousCard.getByRole("img", { name: "green preview" })).toHaveJSProperty("naturalWidth", 20);
    await expect(anonymousCard.getByRole("heading", { name: "In the space" })).toBeHidden();
    await expect(anonymousCard.getByRole("link", { name: "Enter space" })).toBeVisible();
    await expect(anonymousCard.locator("#about-entry-note")).toBeHidden();

    await page.getByLabel("Show participant count").check();
    await page.getByLabel("Show participant names").check();
    await save.click();
    await expect(page.getByText("Settings saved.")).toBeVisible();
    const roster = controls.getByRole("group", { name: "Administrators" });
    const rosterDraft = roster.getByLabel("Room participant ID", { exact: true });
    await page.bringToFront();
    await rosterDraft.fill("preserve-this-draft");
    const guest = await other.newPage();
    const heartbeat = guest.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.startsWith(`/api/rooms/${roomId}/presence/`) && url.searchParams.has("connection")
        && response.request().method() === "PUT" && response.ok();
    });
    await guest.goto(`${roomLink}?onboard=1&lang=en`);
    const guestName = "Visitor <present>";
    await completeGuestEntry(guest, guestName);
    await heartbeat;
    await page.bringToFront();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(roster.getByRole("combobox", { name: "Participant in the room", exact: true }).locator("option").filter({ hasText: guestName })).toHaveCount(1);
    await expect(rosterDraft).toHaveValue("preserve-this-draft");
    await expect(rosterDraft).toBeFocused();
    await anonymousCard.bringToFront();
    const names = anonymousCard.locator("#about-presence-names");
    const count = anonymousCard.getByText("People present: 1");
    await expect(count).toBeVisible({ timeout: 15_000 });
    await expect(names.getByRole("listitem")).toHaveText(guestName);
    await expect(names.locator("present")).toHaveCount(0);

    // Let the last successful measurement expire while its refresh is in flight.
    let resumeRefresh!: () => void;
    const pending = new Promise<void>(resolve => { resumeRefresh = resolve; });
    const stallRefresh = async (route: Route) => { await pending; await route.continue(); };
    await anonymousCard.route(`${pageApi}/page`, stallRefresh, { times: 1 });
    try {
      await expect(anonymousCard.getByText("No fresh presence data.")).toBeVisible({ timeout: 10_000 });
      await expect(names.getByRole("listitem")).toHaveCount(0);
    } finally { resumeRefresh(); }
    await expect(names.getByRole("listitem")).toHaveText(guestName, { timeout: 15_000 });

    await page.getByLabel("Show participant names").uncheck();
    await save.click();
    await expect(page.getByText("Settings saved.")).toBeVisible();
    await anonymousCard.bringToFront();
    await expect.poll(async () => await count.isVisible() && await names.getByRole("listitem").count() === 0,
      { timeout: 15_000 }).toBe(true);
    const leave = guest.waitForResponse(response => response.request().method() === "DELETE"
      && new URL(response.url()).pathname.startsWith(`/api/rooms/${roomId}/presence/`) && response.ok());
    await guest.locator("#leave-space").click();
    await leave;
    await anonymousCard.bringToFront();
    await expect(anonymousCard.getByText("People present: 0")).toBeVisible({ timeout: 15_000 });

    const adminSave = administrator.getByRole("button", { name: "Save settings" });
    await administrator.getByLabel("Audience").selectOption("authenticated");
    await adminSave.click();
    await expect(administrator.getByText("Someone changed the settings.", { exact: false })).toBeVisible();
    await expect(adminSave).toBeDisabled();
    await administrator.getByRole("button", { name: "Reload settings" }).click();
    await expect(administrator.getByLabel("Description")).toHaveValue(description);
    await administrator.getByLabel("Audience").selectOption("authenticated");
    await administrator.getByLabel("Show participant count").check();
    await expect(administrator.getByLabel("Show participant names")).not.toBeChecked();
    await adminSave.click();
    await expect(administrator.getByText("Settings saved.")).toBeVisible();
    await anonymousCard.bringToFront();
    await expect(anonymousCard.getByText("This page is unavailable or requires verified access.")).toBeVisible({ timeout: 15_000 });
    await expect(anonymousCard.getByText(description)).toHaveCount(0);
    await expect(anonymousCard.locator("#about-images img")).toHaveCount(0);

    await page.bringToFront();
    const revokeAccess = controls.getByRole("group", { name: "Administrators" }).getByRole("button", { name: "Revoke", exact: true });
    page.once("dialog", dialog => { void dialog.accept(); });
    await revokeAccess.click();
    await expect(revokeAccess).toHaveCount(0);
    await administrator.bringToFront();
    await expect(administrator.getByText("You no longer have management access.")).toBeVisible({ timeout: 15_000 });
    await expect(adminSave).toBeHidden();
    await expect(adminMonitoring).toBeHidden();
    await expect(delegatedControls).toBeHidden();
    await expect(administrator.getByLabel("Description")).toHaveValue("");

    // A session that expires during a write (401) ends access at once, without the background check.
    await page.bringToFront();
    const expiredWrite = async (path: string, action: () => Promise<void>) => {
      let releaseReads!: () => void;
      const readsHeld = new Promise<void>(resolve => { releaseReads = resolve; });
      const adminRead = `${pageApi}/admin`;
      await page.route(adminRead, async route => {
        await readsHeld;
        await route.continue().catch(() => undefined);
      });
      await page.route(url => url.pathname === new URL(`${pageApi}${path}`).pathname, route => route.fulfill({
        status: 401, contentType: "application/json", json: { error: "identity_session_expired" }
      }), { times: 1 });
      await action();
      await expect(page.getByText("You no longer have management access.")).toBeVisible();
      await expect(page.getByLabel("Description")).toBeHidden();
      await expect(page.getByLabel("Description")).toHaveValue("");
      await expect(page.locator(".room-page-gallery li")).toHaveCount(0);
      await expect(monitoring).toBeHidden();
      await expect(controls).toBeHidden();
      releaseReads();
      await page.unroute(adminRead);
      await page.getByRole("button", { name: "Sign in with saved access" }).click();
      await expect(page.getByLabel("Description")).toHaveValue(description);
    };
    await expiredWrite("/admin/page", async () => {
      await page.getByLabel("Description").fill("Draft after the session expired");
      await save.click();
    });
    await expiredWrite("/admin/page/images", async () => {
      await file.setInputFiles({ name: "late.png", mimeType: "image/png", buffer: Buffer.from("Not sent") });
      await upload.click();
    });
    expect(entryRequests).toEqual([]);
    expect(cardEntryRequests).toEqual([]);
  } finally {
    await other.close();
  }
});

test("the owner configures a trainer on a selected ZIP and a guest can use it from the room card", async ({ page, browser, request }) => {
  test.setTimeout(240_000);
  const { origin, adminToken } = fixture;
  await enableLocalPlugins(fixture.schema);
  const trainer = await buildClientExample(origin, "local-trainer");
  const operator = { "x-vrata-admin-token": adminToken };
  const tenantId = "demo-tenant";
  const response = await request.post(`${origin}/api/rooms`, {
    headers: operator, data: { tenantId, templateId: "meeting-room-basic", name: "New meeting", pageVisibility: "public", visibility: "public" }
  });
  expect(response.status(), response.ok() ? undefined : await response.text()).toBe(201);
  const room = await response.json() as RoomLinks;
  const { roomId } = room;
  const owner = await enterMember(request, roomId, "Scene owner");
  const roomApi = `${origin}/api/rooms/${roomId}`;
  const assigned = await request.post(`${roomApi}/owner/assign-first`, {
    headers: operator, data: { participantId: owner.participantId, expectedRevision: 0 }
  });
  expect(assigned.status()).toBe(201);
  const original = await request.get(`${roomApi}/manifest`, { headers: { authorization: `Bearer ${owner.token}` } });
  expect(original.status()).toBe(200);
  const { sceneBundle: { url: originalUrl, integrity } } = await original.json();
  expect(integrity).toBeTruthy();

  await signInManager(page, room, owner.identityCredential);
  const library = page.locator(".room-page-scene-library");
  await expect(library.getByText("Active scene: existing room scene")).toBeVisible();
  await uploadThroughUi(page, trainer);
  const entry = page.locator(`.room-plugin-author-entry[data-plugin-id="${trainer.pluginId}"]`);
  const approval = entry.locator('[data-role="approval"]');
  await entry.locator('[data-read-role="guest"]').check();
  await expect(entry.getByText("Cannot enable: check resources", { exact: false })).toBeVisible();
  await expect(approval).toBeDisabled();

  const archive = await assemblyArchive("assembly");
  const replacement = await assemblyArchive("assembly", -1.7);
  const scenePath = (scene: typeof archive) => `${roomApi}/scene-files/${sha256(scene.zip)}`;
  const upload = async (version: string, buffer: Buffer) => {
    await library.getByLabel("Version number").fill(version);
    await library.getByLabel("Scene ZIP file").setInputFiles({ name: `${version}.zip`, mimeType: "application/zip", buffer });
    await library.getByRole("button", { name: "Upload scene version" }).click();
    await expect(library.getByText("Scene version saved. The active scene is unchanged.")).toBeVisible();
  };
  await upload("v1", archive.zip);
  await upload("v2", replacement.zip);
  const select = library.getByLabel("Scene version to activate");
  const activate = library.getByRole("button", { name: "Activate scene version" });
  const chooseScene = async (option: string, label: string) => {
    await select.selectOption({ label: option });
    await activate.click();
    await expect(library.getByText(`Active scene: ${label}`, { exact: true })).toBeVisible();
  };
  await chooseScene("Room library: v1", "v1");
  await page.reload();
  await expect(library.getByText("Active scene: v1")).toBeVisible();
  await entry.locator('[data-read-role="guest"]').check();
  await assignTrainerParts(entry);
  await approval.check();
  await act(page, entry, "enable", "Behavior enabled");

  const visit = async (bundleUrl: string, plugin: "available" | "disabled", scene?: typeof archive,
    whileActive?: (visitor: Page) => Promise<void>) => {
    const visitor = await browser.newPage({ viewport: { width: 800, height: 500 }, deviceScaleFactor: .4 });
    try {
      if (scene) await visitor.route(originalUrl, route => route.abort());
      await installFunctionalFrameBudget(visitor);
      await observeTrainerParts(visitor);
      const checkModel = scene && await observeSceneBytes(visitor, `${scenePath(scene)}/scene.glb`, scene.model);
      await visitor.goto(`${room.aboutUrl}?lang=en`);
      await expect(visitor.getByRole("link", { name: "Manage space" })).toBeHidden();
      await visitor.getByRole("link", { name: "Enter space" }).click();
      const admission = visitor.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.ok());
      void admission.catch(() => undefined);
      await completeGuestEntry(visitor, "Scene visitor");
      const session = await (await admission).json();
      expect(session.role).toBe("guest");
      await expect(visitor.locator("#room-plugin-author")).toBeHidden();
      await checkModel?.();
      await expect.poll(() => visitor.evaluate(() => {
        const debug = (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string; sceneDebug?: { bundleUrl?: string } } }).__VRATA_DEBUG__;
        return debug?.sceneBundleState === "loaded" ? debug.sceneDebug?.bundleUrl : null;
      }), { timeout: 30_000 }).toBe(bundleUrl);
      if (plugin === "available") {
        await expectTrainerState(visitor, 0, "Select a part to install.");
        await pickTrainerPart(visitor, "bearing");
        await expectTrainerState(visitor, 1, "Select the next part.");
        assertDenied(await privateHttp(origin, pluginPath(roomId, "packages?schemaVersion=2"), "POST", bearer(session.token), trainer.bytes),
          403, "plugin_author_forbidden");
        await whileActive?.(visitor);
      } else {
        const runtime = await privateHttp(origin, pluginPath(roomId, "runtime?schemaVersion=2&publicInputs=1"), "GET", bearer(session.token));
        expect(runtime.status).toBe(200);
        const { bindings } = runtime.json<{ bindings: unknown[] }>();
        expect(bindings).toEqual([]);
        await expect(visitor.locator("#room-plugin-panels")).toBeEmpty();
      }
    } finally { await visitor.close(); }
  };
  await visit(`${scenePath(archive)}/scene.json`, "available", archive, async visitor => {
    await chooseScene("Room library: v2", "v2");
    await expect(visitor.locator("#room-plugin-panels")).toBeEmpty({ timeout: 45_000 });
    await pickTrainerPart(visitor, "shaft");
    await expect.poll(() => visitor.evaluate(() => (window as any).partOffsets?.()[1])).toBeCloseTo(1.4);
  });
  await expect(entry.getByText(`Scene SHA-256: ${sha256(replacement.zip)}`, { exact: true })).toBeVisible();
  // Both scenes expose the same IDs; those names do not attest the replacement objects.
  for (const resource of ["bearing", "moveBearing", "shaft", "moveShaft"]) {
    await expect(entry.locator(`[data-resource="${resource}"]`)).toHaveValue("");
  }
  await expect(approval).toBeDisabled();
  await visit(`${scenePath(replacement)}/scene.json`, "disabled", replacement);
  await chooseScene("Room library: v1", "v1");
  await visit(`${scenePath(archive)}/scene.json`, "disabled");
  await expect(entry.getByText(`Scene SHA-256: ${sha256(archive.zip)}`, { exact: true })).toBeVisible();
  await expect(approval).not.toBeChecked();
  await approval.check();
  await act(page, entry, "enable", "Behavior enabled");
  await visit(`${scenePath(archive)}/scene.json`, "available");
  await act(page, entry, "disable", "Behavior disabled");
  await visit(`${scenePath(archive)}/scene.json`, "disabled");
  await approval.check();
  await act(page, entry, "enable", "Behavior enabled");

  await chooseScene("Original room scene", "existing room scene");
  await expect(library.getByRole("option", { name: "Original room scene" })).toHaveCount(0);
  await visit(originalUrl, "disabled");
});

test("the personal room owner can delete a released scene version from the library", async ({ page, request }) => {
  const created = await request.post(`${fixture.origin}/api/personal-room`, {
    data: { displayName: "Personal scene owner", identityProtocolVersion: 2 }
  });
  expect(created.status()).toBe(201);
  const { room: { roomId }, roomLink, aboutUrl, identityCredential } = await created.json() as
    Omit<RoomLinks, "roomId"> & { room: { roomId: string }; identityCredential: string };
  await signInManager(page, { roomId, roomLink, aboutUrl }, identityCredential);
  const library = page.locator(".room-page-scene-library");
  const personalScene = createStoredZip([{
    name: "scene.json", content: JSON.stringify({
      schemaVersion: 1, sceneId: "personal-board", label: "Personal board", source: "fixture", glbPath: "scene.glb",
      spawnPoints: [{ id: "entry", position: { x: 0, y: 1.6, z: 2 } }],
      mediaSurfaces: [{
        surfaceId: "workspace-main", representation: "platform-runtime-plane", position: { x: 0, y: 1.6, z: -2 },
        yaw: 0, widthM: 16 / 9, heightM: 1, pixelDimensions: { width: 1920, height: 1080 }, frontFace: "local-positive-z",
        input: { enabled: true, maxDistanceM: 4 }
      }]
    })
  }, { name: "scene.glb", content: roomSceneModel() }]);
  await library.getByLabel("Scene ZIP file").setInputFiles({
    name: "v1.zip", mimeType: "application/zip", buffer: personalScene
  });
  await library.getByRole("button", { name: "Upload scene version" }).click();
  const select = library.getByLabel("Scene version to activate");
  const activate = library.getByRole("button", { name: "Activate scene version" });
  const remove = library.getByRole("button", { name: "Delete version v1" });
  await expect(remove).toBeVisible();
  await select.selectOption({ label: "Room library: v1" });
  await activate.click();
  await expect(library.getByText("Active scene: v1", { exact: true })).toBeVisible();
  await expect(remove).toBeHidden();
  const ownerView = await page.context().newPage();
  try {
    await ownerView.addInitScript(({ roomId, identityCredential }) => {
      sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
    }, { roomId, identityCredential });
    await installFunctionalFrameBudget(ownerView);
    await ownerView.goto(roomLink);
    const url = `${fixture.origin}/api/rooms/${roomId}/scene-files/${sha256(personalScene)}/scene.json`;
    await expect.poll(() => ownerView.evaluate(() => {
      const debug = (window as any).__VRATA_DEBUG__;
      return debug?.sceneBundleState === "loaded" ? debug.sceneDebug?.bundleUrl : null;
    }), { timeout: 30_000 }).toBe(url);
  } finally { await ownerView.close(); }
  await select.selectOption({ label: "Original room scene" });
  await activate.click();
  await expect(remove).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  await expect(library.getByText("Scene version deleted.", { exact: true })).toBeVisible();
  await expect(library.getByRole("option", { name: "Room library: v1" })).toHaveCount(0);
});

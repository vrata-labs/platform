import { expect, test, type Page, type Route } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { roomSceneModel, roomScenePackage } from "../../apps/api/src/testing/room-scene-package";
import { startPrivateSceneStoreFixture } from "../../apps/api/src/testing/private-scene-store";
import { completeGuestEntry } from "./guest-entry";
import { observeRoomEntry, observeSceneBytes } from "./room-pages-observation";
import { startReferenceTemplateFixture } from "./reference-template-fixture";

type RoomLinks = { roomId: string; roomLink: string; aboutUrl: string };
let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>>;
let editableRoom: RoomLinks;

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
      // Retained rooms can select their own scenes; new reference rooms lock their model.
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

test("a manager connects the same custom ZIP after addressed operator approval", async ({ page, browser, request }) => {
  test.setTimeout(240_000);
  const load = (name: string) => import(pathToFileURL(resolve(`apps/api/dist/${name}.js`)).href);
  const { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion } = await load("testing/integration-assertions");
  const { ROOM_PAGE_SCOPES } = await load("integration-auth");
  const signer = createIntegrationTestKey();
  const tenantId = `pt_${"A".repeat(26)}`;
  const ownerSubject = `acct_${"A".repeat(26)}`;
  const bundleId = "room-library";
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const firstZip = roomScenePackage("Original private model");
  const nextZip = roomScenePackage("Approved private model", undefined, 2);
  const approval = (version: string, archiveSha256: string, roomId?: string) =>
    JSON.stringify({ tenantId, ownerSubject, bundleId, version, archiveSha256, roomId });
  const app = "https://spaces.example.test";
  const s3 = await startPrivateSceneStoreFixture();
  let custom: typeof fixture | undefined;
  try {
    custom = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
      identityProtocol: 2, devRoleQuery: false,
      extraEnv: origin => ({
        ...s3.env, RUNTIME_BASE_URL: app, VRATA_PRIVATE_ASSET_ORIGIN: origin.replace("127.0.0.1", "localhost"),
        VRATA_PORTAL_MANAGED: "true", VRATA_ADHOC_ROOMS: "false",
        VRATA_INTEGRATION_KEYS: integrationKeysEnv([signer]), VRATA_ROOM_PAGE_SCOPES: JSON.stringify({ [signer.kid]: ROOM_PAGE_SCOPES }),
        VRATA_PORTAL_PAGE_LOGIN_URL: "https://portal.example.test/login/space",
        VRATA_PRIVATE_SCENE_APPROVAL: approval("v1", digest(firstZip))
      })
    });
    const { origin, restartApi } = custom;
    const prefix = `${origin}/integration/v1/tenants/${tenantId}`;
    const headers = (claim = {}) => ({ authorization: `Bearer ${signIntegrationAssertion(signer, claim)}`, "idempotency-key": randomUUID() });
    expect((await request.put(prefix, { data: { displayName: "Custom model fixture" }, headers: headers() })).status()).toBe(200);
    const imported = await request.post(`${prefix}/bundles/${bundleId}/versions`, {
      headers: headers(), multipart: { version: "v1", bundle: { name: "original.zip", mimeType: "application/zip", buffer: firstZip } }
    });
    expect(imported.status()).toBe(201);
    const { bundleVersionId } = await imported.json();
    const created = await request.post(`${prefix}/rooms`, { headers: headers(), data: {
      kind: "custom", name: "Custom model fixture", ownerSubject, bundleVersionId, visibility: "private",
      accessUntil: new Date(Date.now() + 3600_000).toISOString()
    } });
    expect(created.status()).toBe(201);
    const { roomId } = await created.json();
    const portalRoom = `${prefix}/rooms/${roomId}`;
    expect((await request.post(`${portalRoom}/publish`, {
      headers: headers(), data: { bundleVersionId, expectedPublishedVersionId: null }
    })).status()).toBe(200);

    // The browser sees the configured HTTPS origin. Forward it to the real, isolated loopback API.
    await page.route(`${app}/**`, async route => {
      const { pathname, search } = new URL(route.request().url());
      try {
        await route.fulfill({ response: await route.fetch({ url: `${origin}${pathname}${search}` }) });
      } catch (error) {
        // The panel polls while the fixture is restarting to apply operator configuration.
        if (!(error instanceof Error) || !error.message.includes("ECONNREFUSED")) throw error;
        await route.abort("connectionrefused");
      }
    });
    const verifier = randomBytes(32).toString("base64url");
    await page.addInitScript(({ roomId, verifier }) => {
      if (location.hash.startsWith("#pageCode=")) sessionStorage.setItem(`vrata.page-verifier.${roomId}.admin`, verifier);
    }, { roomId, verifier });
    const openAdmin = async () => {
      const code = await request.post(`${portalRoom}/page-codes`, { headers: headers({
        sub: ownerSubject, roomPage: { version: "room-pages-v1", tenantId, roomId, returnTarget: "admin", audience: "manager",
          challenge: createHash("sha256").update(verifier).digest("base64url") }
      }) });
      expect(code.status()).toBe(201);
      // Reusing the same address with a new fragment alone would skip page startup.
      await page.goto("about:blank");
      await page.goto((await code.json()).returnUrl);
      await expect.poll(() => new URL(page.url()).hash === "").toBe(true);
    };
    await openAdmin();
    const model = page.locator(".room-page-scene-library");
    const upload = async (version: string, buffer: Buffer) => {
      await model.getByLabel("Version number").fill(version);
      await model.getByLabel("Scene ZIP file").setInputFiles({ name: "scene.zip", mimeType: "application/zip", buffer });
      await model.getByRole("button", { name: "Upload scene version" }).click();
    };
    const refresh = () => model.getByRole("button", { name: "Refresh scene versions" }).click();
    const activate = model.getByRole("button", { name: "Activate scene version" });
    const select = model.getByLabel("Scene version to activate");
    await upload("v1", firstZip);
    await expect(model.getByText(/^v1 — Connected/)).toBeVisible();
    await upload("v2", nextZip);
    await expect(model.getByText(/^v2 — Pending approval/)).toBeVisible();
    await expect(model.getByText(digest(nextZip), { exact: true })).toBeVisible();
    await expect(activate).toBeHidden();

    await restartApi({ VRATA_PRIVATE_SCENE_APPROVAL: approval("v2", digest(nextZip), roomId) });
    await refresh();
    await expect(model.getByText(/^v2 — Approved/)).toBeVisible();
    await select.selectOption({ label: "Room library: v2" });
    await restartApi({ VRATA_PRIVATE_SCENE_APPROVAL: approval("v2", "d".repeat(64), roomId) });
    await activate.click();
    await expect(model.getByText(/needs current approval from the operator/)).toBeVisible();
    await expect(model.getByText(/^v1 — Connected/)).toBeVisible();

    const nextApproval = approval("v2", digest(nextZip), roomId);
    await restartApi({ VRATA_PRIVATE_SCENE_APPROVAL: nextApproval });
    await refresh();
    await select.selectOption({ label: "Room library: v2" });
    await activate.click();
    await expect(model.getByText(/^v2 — Connected/)).toBeVisible();
    await expect(model.getByText(/^v1 — Pending approval/)).toBeVisible();

    // Use real loopback origins for the runtime and its separate asset host.
    await restartApi({ RUNTIME_BASE_URL: origin, VRATA_PORTAL_PAGE_LOGIN_URL: "", VRATA_PRIVATE_SCENE_APPROVAL: nextApproval });
    const grant = await request.post(`${portalRoom}/grants`, { headers: headers(), data: {
      role: "host", purpose: "visit", subject: ownerSubject
    } });
    expect(grant.status()).toBe(201);
    const context = await browser.newContext({ deviceScaleFactor: 0.25 });
    try {
      const runtime = await context.newPage();
      const checkModel = await observeSceneBytes(runtime, "**/c/*/scene.glb", roomSceneModel(2));
      await runtime.goto((await grant.json()).entryUrl);
      await runtime.locator("#guest-name-input").fill("Recipient");
      await runtime.locator("#guest-enter-without-audio").click({ noWaitAfter: true });
      await checkModel();
      await expect.poll(() => runtime.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneDebug?.state)).toBe("loaded");
    } finally {
      await context.close();
    }

    await restartApi({ VRATA_PRIVATE_SCENE_APPROVAL: approval("v1", digest(firstZip), roomId) });
    await openAdmin();
    await select.selectOption({ label: "Room library: v1" });
    await activate.click();
    await expect(model.getByText(/^v1 — Connected/)).toBeVisible();
  } finally {
    try { await custom?.close(); } finally { await s3.close(); }
  }
});

test("the operator chooses the audience and a new visitor opens the listed card before entering", async ({ page, browser, playwright }) => {
  const name = "Open meeting";
  await page.goto(`${fixture.origin}/control-plane`);
  await page.getByLabel("Admin token").fill(fixture.adminToken);
  await page.getByRole("button", { name: "Apply token" }).click();
  await expect(page.locator("#dashboard-auth-status")).toContainText("authorized");
  const chooseDraft = async (name: string) => {
    await page.locator("#template-select").selectOption("meeting-room-basic");
    await page.getByLabel("Room name").fill(name);
  };
  const submit = async (label: string, visibility: string) => {
    const posted = page.waitForResponse(response => response.request().method() === "POST"
      && new URL(response.url()).pathname === "/api/rooms");
    await page.getByRole("button", { name: label }).click();
    const result = await posted;
    expect(result.status()).toBe(201);
    expect(result.request().postDataJSON().pageVisibility).toBe(visibility);
    await expect(page.locator("#publish-status")).toHaveText("published");
    return await result.json() as RoomLinks;
  };

  await chooseDraft(name);
  await expect(page.getByLabel("Space page audience")).toHaveValue("public");
  const open = await submit("Create with open page", "public");
  expect(open.roomLink).toBe(`${fixture.origin}/rooms/${open.roomId}`);
  expect(open.aboutUrl).toBe(`${open.roomLink}/about`);
  const listed = page.locator("#rooms-list li").filter({ hasText: name }).getByRole("link", { name: "open" });
  await expect(listed).toHaveAttribute("href", open.aboutUrl);
  await expect(page.locator("#room-link")).toHaveAttribute("href", open.aboutUrl);

  await page.getByRole("button", { name: "New room draft" }).click();
  await chooseDraft("Sign-in meeting");
  await page.getByLabel("Space page audience").selectOption("authenticated");
  const closed = await submit("Create with sign-in required", "authenticated");
  await page.getByRole("button", { name: "New room draft" }).click();
  await page.locator("#template-select").selectOption("personal-room-basic");
  await expect(page.getByLabel("Space page audience")).toBeDisabled();
  await expect(page.getByLabel("Space page audience")).toHaveValue("authenticated");
  await expect(page.getByRole("button", { name: "Create with sign-in required" })).toBeVisible();

  const visitor = await browser.newContext({ locale: "ru-RU", viewport: { width: 360, height: 760 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 0.25 });
  const preview = await playwright.request.newContext({ userAgent: "Room link preview" });
  try {
    const head = await preview.head(open.aboutUrl);
    expect(head.status()).toBe(200);
    expect(head.headers()["x-robots-tag"]).toBe("noindex");
    expect(await head.text()).toBe("");
    const shell = await preview.get(closed.aboutUrl);
    expect(await shell.text()).toBe(await (await preview.get(open.aboutUrl)).text());
    expect((await preview.head(`${fixture.origin}/api/v1/rooms/${closed.roomId}/page`)).status()).toBe(404);

    const guest = await visitor.newPage();
    await guest.addInitScript(() => {
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getUserMedia = async () => {
          document.documentElement.dataset.microphoneRequested = "true";
          throw new Error("microphone not expected in this scenario");
        };
      }
    });
    const entryRequests = observeRoomEntry(guest);
    await guest.goto((await listed.getAttribute("href"))!);
    await expect(guest.getByRole("heading", { name })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole("heading", { name })).toBeVisible();
    await expect(guest.getByText("Скриншотов пока нет.")).toBeVisible();
    await expect(guest.getByRole("link", { name: "Управление пространством" })).toBeHidden();
    await expect(guest.locator("#about-entry-note")).toBeHidden();
    expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    expect(await guest.evaluate(() => document.documentElement.dataset.microphoneRequested)).toBeUndefined();
    expect(entryRequests).toEqual([]);
    await guest.locator("#about-language").focus();
    await guest.keyboard.press("Tab");
    await expect(guest.getByRole("link", { name: "Войти в пространство" })).toBeFocused();
    await guest.keyboard.press("Enter");
    await expect(guest.locator("#guest-onboarding")).toBeVisible();
    expect(new URL(guest.url()).pathname).toBe(`/rooms/${open.roomId}`);
    await completeGuestEntry(guest, "Первый гость");

    const legacyGuest = await visitor.newPage();
    await legacyGuest.goto(open.roomLink);
    await completeGuestEntry(legacyGuest, "Другой гость");
    expect(legacyGuest.url()).toBe(open.roomLink);
  } finally {
    await visitor.close();
    await preview.dispose();
  }
});

test("a personal owner can recover and read a closed card without starting VR", async ({ page, request }) => {
  const created = await request.post(`${fixture.origin}/api/personal-room`, {
    data: { identityProtocolVersion: 2, displayName: "Card owner", pageVisibility: "authenticated" }
  });
  expect(created.status()).toBe(201);
  const { room, roomLink, aboutUrl, participantId } = await created.json() as {
    room: { roomId: string; name: string }; roomLink: string; aboutUrl: string; participantId: string
  };
  const entryRequests = observeRoomEntry(page);
  let pageSessionWrites = 0;
  page.on("request", item => {
    if (item.method() === "POST" && new URL(item.url()).pathname.endsWith("/page-session")) pageSessionWrites++;
  });
  await page.goto(`${fixture.origin}/rooms/missing-page/about?lang=en`);
  const neutral = "This page is unavailable or requires verified access.";
  await expect(page.getByText(neutral)).toBeVisible();
  // The hidden card offers the regular prejoin, identical for missing and hidden rooms.
  await expect(page.getByRole("link", { name: "Enter space" })).toHaveAttribute("href", "/rooms/missing-page?onboard=1&lang=en");
  await page.goto(`${aboutUrl}?lang=en`);
  await expect(page.getByText(neutral)).toBeVisible();
  await expect(page.getByText(room.name)).toBeHidden();
  await expect(page.getByRole("link", { name: "Enter space" })).toHaveAttribute("href", `/rooms/${room.roomId}?onboard=1&lang=en`);
  const recovery = await request.post(`${fixture.origin}/api/rooms/${room.roomId}/identity-recovery`, {
    headers: { "x-vrata-admin-token": fixture.adminToken },
    data: { participantId, role: "owner" }
  });
  expect(recovery.status()).toBe(201);
  const { recoveryCredential } = await recovery.json();
  await page.getByLabel("Administrator recovery code").fill(recoveryCredential);
  await page.getByRole("button", { name: "Restore access" }).click();
  await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
  await expect(page.getByRole("link", { name: "Manage space" })).toHaveAttribute("href", `/rooms/${room.roomId}/admin`);
  await page.reload();
  await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
  expect(pageSessionWrites).toBe(2);
  const revoked = page.waitForResponse(response => response.request().method() === "DELETE"
    && new URL(response.url()).pathname.endsWith("/page-session"));
  await page.getByRole("button", { name: "Sign out of space pages" }).click();
  expect((await revoked).status()).toBe(204);
  await expect(page.getByText(neutral)).toBeVisible();
  await page.reload();
  await expect(page.getByText(neutral)).toBeVisible();
  const savedLogin = page.getByRole("button", { name: "Sign in with saved access" });
  await expect(savedLogin).toBeVisible();
  expect(pageSessionWrites).toBe(2);
  await savedLogin.click();
  await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
  expect(pageSessionWrites).toBe(3);
  await page.getByRole("link", { name: "Manage space" }).click();
  await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
  await expect(page.getByLabel("Audience")).toBeDisabled();
  await expect(page.getByText("This space cannot have a public page.")).toBeVisible();
  await expect(page.getByText("The reference template locks the scene version.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Activate scene version" })).toBeHidden();
  // A locked scene cannot be bound, so the library also refuses uploads.
  await expect(page.getByText("Scene uploads are unavailable under this space's policy.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Upload scene version" })).toBeHidden();
  await page.getByRole("link", { name: "Back to space page" }).click();
  await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
  await page.getByRole("link", { name: "Manage space" }).click();
  await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
  await page.getByRole("button", { name: "Sign out of space pages" }).click();
  await expect(page.getByRole("heading", { name: room.name })).toBeHidden();
  expect(entryRequests).toEqual([]);

  const ownerEntry = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.ok());
  await page.goto(`${roomLink}?onboard=0`);
  expect((await (await ownerEntry).json()).isOwner).toBe(true);
  await expect(page.locator("#leave-space")).toBeEnabled();
});

test("room managers edit the card and gallery without VR, and stale or revoked tabs cannot save", async ({ page, browser, request }) => {
  const { origin, adminToken } = fixture;
  const operator = { "x-vrata-admin-token": adminToken };
  const { roomId, roomLink, aboutUrl } = editableRoom;
  const roomApi = `${origin}/api/rooms/${roomId}`;
  const pageApi = `${origin}/api/v1/rooms/${roomId}`;
  const adminUrl = `${roomLink}/admin?lang=en`;
  const enter = async (displayName: string) => {
    const invite = await request.post(`${roomApi}/invites`, { headers: operator, data: { role: "member" } });
    expect(invite.status()).toBe(201);
    const inviteToken = new URL((await invite.json()).inviteLink).searchParams.get("invite");
    const joined = await request.post(`${origin}/api/tokens/state`, {
      data: { roomId, displayName, inviteToken, identityProtocolVersion: 2 }
    });
    expect(joined.status()).toBe(200);
    return await joined.json() as { participantId: string; identityCredential: string; token: string };
  };
  const owner = await enter("Page owner");
  const member = await enter("Page administrator");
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
    const signIn = async (tab: Page, identityCredential: string) => {
      await tab.addInitScript(({ roomId, identityCredential }) => {
        sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
      }, { roomId, identityCredential });
      await tab.goto(adminUrl);
      await expect(tab.getByText("Management is unavailable or requires verified access.")).toBeVisible();
      await tab.getByRole("button", { name: "Sign in with saved access" }).click();
      await expect(tab.getByLabel("Description")).toBeVisible();
    };

    const shell = await request.get(adminUrl);
    expect(shell.status()).toBe(200);
    expect(shell.headers()["x-robots-tag"]).toBe("noindex");
    expect(await shell.text()).toBe(await (await request.get(`${origin}/rooms/missing-page/admin`)).text());
    const entryRequests = observeRoomEntry(page);
    await signIn(page, owner.identityCredential);
    await signIn(administrator, member.identityCredential);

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

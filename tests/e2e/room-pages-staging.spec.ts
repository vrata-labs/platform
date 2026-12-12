import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";

import { roomSceneModel, roomScenePackage } from "../../apps/api/src/testing/room-scene-package";
import { completeGuestEntry } from "./guest-entry";
import { act, chooseVersion, uploadThroughUi } from "./plugin-author-ui";
import { bearer, createExternalAuthorProject, downloadPublicSdk, privateHttp } from "./plugin-author-scenarios";
import { observeRoomEntry, observeSceneBytes } from "./room-pages-observation";
import { enterOwnedPluginRoom, enterPluginRoom, expectPluginStatus } from "./room-plugin-fixture";
import { identityProtocolAt } from "./staging-identity";
import { createLegacyStagingRoom, releaseLegacyStagingRoom, stagingInvitation } from "./staging-legacy-room";
import { withCleanup } from "./test-cleanup";

type RoomLinks = { roomId: string; name: string; roomLink: string; aboutUrl: string };
type Admin = Record<string, string>;
type Invitation = Awaited<ReturnType<typeof stagingInvitation>>;
type IdentityAdmission = { participantId: string; token: string; identityCredential: string; role: "host" | "member" };

// Identity credentials, recovery codes and invitation links must not enter artifacts.
test.use({ trace: "off", screenshot: "off", video: "off" });

function stagingEnvironment(baseURL: string | undefined) {
  const adminToken = process.env.STAGING_ADMIN_TOKEN ?? process.env.VRATA_ADMIN_TOKEN ?? "";
  if (!baseURL || !adminToken) throw new Error("room_pages_staging_environment_required");
  const url = new URL(baseURL);
  if (url.protocol !== "https:" || url.origin !== baseURL.replace(/\/$/, "")) {
    throw new Error("room_pages_staging_requires_https_origin");
  }
  return { origin: url.origin, admin: { "x-vrata-admin-token": adminToken } };
}

async function requireIdentityV2(origin: string) {
  expect(await identityProtocolAt(origin), "Room page management scenarios require the deployed identity protocol v2").toBe(2);
}

async function createFreshRoom(request: APIRequestContext, admin: Admin, name: string): Promise<RoomLinks> {
  const created = await request.post("/api/rooms", { headers: admin, data: {
    tenantId: "demo-tenant", templateId: "meeting-room-basic", name,
    visibility: "public", guestAllowed: true, pageVisibility: "public",
    features: { voice: false, screenShare: false, spatialAudio: false }
  } });
  expect(created.status()).toBe(201);
  return await created.json() as RoomLinks;
}

async function deleteFreshRoom(request: APIRequestContext, roomId: string | undefined, admin: Admin) {
  if (roomId) expect((await request.delete(`/api/rooms/${roomId}`, { headers: admin })).ok()).toBe(true);
}

async function admitIdentity(origin: string, roomId: string, invitation: Invitation, displayName: string,
  expectedRole: "host" | "member" = "member"): Promise<IdentityAdmission> {
  const inviteToken = new URL(invitation.link, origin).searchParams.get("invite");
  if (!inviteToken) throw new Error("room_pages_staging_invitation_invalid");
  const admitted = await privateHttp(origin, "/api/tokens/state", "POST", {}, {
    identityProtocolVersion: 2, roomId, displayName, inviteToken
  });
  expect(admitted.status).toBe(200);
  const identity = admitted.json<IdentityAdmission & { identityProtocolVersion?: number }>();
  expect(identity.identityProtocolVersion).toBe(2);
  expect(identity.role).toBe(expectedRole);
  expect(identity.token.startsWith("rs2.") && identity.identityCredential.startsWith("ri2.")).toBe(true);
  return identity;
}

async function ownerMetadata(request: APIRequestContext, roomId: string, admin: Admin) {
  const response = await request.get(`/api/rooms/${roomId}`, { headers: admin });
  expect(response.status()).toBe(200);
  return await response.json() as {
    currentOwnerParticipantId: string | null;
    ownerParticipantId?: string | null;
    ownerAssignmentRevision?: number;
  };
}

async function assignFirstOwner(origin: string, roomId: string, participantId: string, expectedRevision: number | undefined, admin: Admin) {
  expect(expectedRevision).toEqual(expect.any(Number));
  const assigned = await privateHttp(origin, `/api/rooms/${roomId}/owner/assign-first`, "POST", admin, {
    participantId, expectedRevision
  });
  expect(assigned.status).toBe(201);
}

async function signInWithSavedAccess(page: Page, roomId: string, identityCredential: string) {
  await page.addInitScript(({ roomId, identityCredential }) => {
    sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
  }, { roomId, identityCredential });
  await page.goto(`/rooms/${roomId}/admin?lang=en`);
  await page.getByRole("button", { name: "Sign in with saved access" }).click();
  await expect(page.getByLabel("Description")).toBeVisible();
}

async function recoverPersonalOwner(origin: string, roomId: string, participantId: string, admin: Admin) {
  const issued = await privateHttp(origin, `/api/rooms/${roomId}/identity-recovery`, "POST", admin, {
    participantId, role: "owner"
  });
  expect(issued.status).toBe(201);
  const { recoveryCredential } = issued.json<{ recoveryCredential: string }>();
  const recovered = await privateHttp(origin, "/api/tokens/state", "POST", {}, {
    identityProtocolVersion: 2, roomId, recoveryCredential
  });
  expect(recovered.status).toBe(200);
  const identity = recovered.json<IdentityAdmission>();
  expect(identity.participantId).toBe(participantId);
  expect(identity.identityCredential.startsWith("ri2.")).toBe(true);
  return identity;
}

async function releaseModelRoom(request: APIRequestContext, roomId: string | undefined, admin: Admin) {
  if (!roomId) return;
  const restored = await request.patch(`/api/rooms/${roomId}`, { headers: admin, data: { sceneBundleUrl: null } });
  expect(restored.ok()).toBe(true);
  expect((await releaseLegacyStagingRoom(request, roomId, { headers: admin })).ok()).toBe(true);
}

async function saveCardSettings(page: Page) {
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();
}

async function enterInvitedRuntime(browser: Browser, origin: string, invitation: Invitation, displayName: string) {
  const context = await browser.newContext({ viewport: { width: 800, height: 500 }, deviceScaleFactor: 0.4 });
  try {
    const page = await context.newPage();
    await page.goto(new URL(invitation.link, origin).href).catch(() => {
      throw new Error("room_pages_staging_invitation_navigation_failed");
    });
    await completeGuestEntry(page, displayName);
    return { context, page };
  } catch (error) {
    await context.close();
    throw error;
  }
}

test("@staging public card enters the existing runtime only after the visitor clicks", async ({ page, request, baseURL }) => {
  test.setTimeout(120_000);
  const { origin, admin } = stagingEnvironment(baseURL);
  await requireIdentityV2(origin);
  let roomId: string | undefined;
  await withCleanup(async () => {
    const room = await createFreshRoom(request, admin, `Room pages card ${randomUUID()}`);
    roomId = room.roomId;
    const entryRequests = observeRoomEntry(page);
    const cardResponse = () => page.waitForResponse(response => response.request().method() === "GET"
      && new URL(response.url()).pathname === `/api/v1/rooms/${room.roomId}/page` && response.ok(), { timeout: 20_000 });
    const firstCard = cardResponse();
    await page.goto(`${room.aboutUrl}?lang=en`);
    await firstCard;
    await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
    await expect(page.getByRole("link", { name: "Enter space" })).toBeVisible();
    // Keep observing through the next normal card refresh, not just the first paint.
    await cardResponse();
    expect(entryRequests).toEqual([]);
    expect(new URL(page.url()).pathname).toBe(`/rooms/${room.roomId}/about`);

    await page.getByRole("link", { name: "Enter space" }).click();
    expect(new URL(page.url()).pathname).toBe(`/rooms/${room.roomId}`);
    await completeGuestEntry(page, "Room card visitor");
  }, () => [() => deleteFreshRoom(request, roomId, admin)]);
});

test("@staging identity-v2 owner and administrator use saved access, edit the card and observe revocation", async ({ page, browser, request, baseURL }) => {
  test.setTimeout(180_000);
  const { origin, admin } = stagingEnvironment(baseURL);
  await requireIdentityV2(origin);
  let roomId: string | undefined;
  let administratorContext: BrowserContext | undefined;
  const invitations: Invitation[] = [];
  await withCleanup(async () => {
    const room = await createFreshRoom(request, admin, `Room pages managers ${randomUUID()}`);
    roomId = room.roomId;
    const ownerInvitation = await stagingInvitation(request, room.roomId, admin, "member");
    const administratorInvitation = await stagingInvitation(request, room.roomId, admin, "member");
    invitations.push(ownerInvitation, administratorInvitation);
    const owner = await admitIdentity(origin, room.roomId, ownerInvitation, "Room page owner");
    const administrator = await admitIdentity(origin, room.roomId, administratorInvitation, "Room page administrator");
    const metadata = await ownerMetadata(request, room.roomId, admin);
    await assignFirstOwner(origin, room.roomId, owner.participantId, metadata.ownerAssignmentRevision, admin);
    const assigned = await privateHttp(origin, `/api/rooms/${room.roomId}/administrators`, "POST", bearer(owner.token), {
      participantId: administrator.participantId, expectedRevision: 0
    });
    expect(assigned.status).toBe(201);

    administratorContext = await browser.newContext({ deviceScaleFactor: 0.25 });
    const administratorPage = await administratorContext.newPage();
    await signInWithSavedAccess(page, room.roomId, owner.identityCredential);
    await signInWithSavedAccess(administratorPage, room.roomId, administrator.identityCredential);

    const description = `Staging card ${randomUUID()}`;
    await administratorPage.getByLabel("Description").fill(description);
    await saveCardSettings(administratorPage);
    await page.bringToFront();
    await page.getByRole("button", { name: "Reload settings" }).click();
    await expect(page.getByLabel("Description")).toHaveValue(description);

    const revoke = page.locator(".room-page-controls").getByRole("group", { name: "Administrators" })
      .getByRole("button", { name: "Revoke", exact: true });
    page.once("dialog", dialog => { void dialog.accept(); });
    await revoke.click();
    await expect(revoke).toHaveCount(0);
    await administratorPage.bringToFront();
    await expect(administratorPage.getByText("You no longer have management access.")).toBeVisible({ timeout: 20_000 });
    await expect(administratorPage.getByRole("button", { name: "Save settings" })).toBeHidden();
  }, () => [
    () => administratorContext?.close(),
    ...invitations.map(invitation => () => invitation.revoke()),
    () => deleteFreshRoom(request, roomId, admin)
  ]);
});

test("@staging room model activates A, B and A again with the corresponding runtime GLB bytes", async ({ page, browser, request, baseURL }) => {
  test.setTimeout(360_000);
  const { origin, admin } = stagingEnvironment(baseURL);
  await requireIdentityV2(origin);
  let roomId: string | undefined;
  let runtimeContext: BrowserContext | undefined;
  const invitations: Invitation[] = [];
  await withCleanup(async () => {
    // This retained personal room predates catalog activation, so its scene is
    // mutable. Its original owner is recovered through the administrator-issued
    // one-use code on every run; no standard-room page owner is left behind.
    const created = await createLegacyStagingRoom(request, "room-pages-model", { headers: admin, data: {
      tenantId: "demo-tenant", templateId: "personal-workspace-basic",
      name: "Retained room pages model", pageVisibility: "authenticated"
    } });
    expect(created.status()).toBe(200);
    const room = await created.json() as RoomLinks & { ownerParticipantId: string };
    roomId = room.roomId;
    const owner = await recoverPersonalOwner(origin, room.roomId, room.ownerParticipantId, admin);
    await signInWithSavedAccess(page, room.roomId, owner.identityCredential);

    const model = page.locator(".room-page-scene-library");
    const archives = {
      a: roomScenePackage("Room pages staging A"),
      b: roomScenePackage("Room pages staging B", undefined, 2)
    };
    const versions = { a: "room-pages-a", b: "room-pages-b" };
    const archiveHash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const upload = async (version: string, archive: Buffer) => {
      await model.getByLabel("Version number").fill(version);
      await model.getByLabel("Scene ZIP file").setInputFiles({ name: `${version}.zip`, mimeType: "application/zip", buffer: archive });
      const uploaded = page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === "POST" && url.pathname === `/api/v1/rooms/${room.roomId}/admin/scene-versions`
          && url.searchParams.get("version") === version;
      });
      await model.getByRole("button", { name: "Upload scene version" }).click();
      const response = await uploaded;
      expect([200, 201]).toContain(response.status());
      expect(await response.json()).toMatchObject({ version, archiveSha256: archiveHash(archive) });
      await expect(model.getByText(archiveHash(archive), { exact: true })).toBeVisible({ timeout: 30_000 });
    };
    const activate = async (version: "a" | "b") => {
      const label = versions[version];
      if (!await model.getByText(`Active scene: ${label}`, { exact: true }).isVisible()) {
        await model.getByLabel("Scene version to activate").selectOption({ label: `Room library: ${label}` });
        await model.getByRole("button", { name: "Activate scene version" }).click();
      }
      await expect(model.getByText(`Active scene: ${label}`, { exact: true })).toBeVisible();
    };
    runtimeContext = await browser.newContext({ deviceScaleFactor: 0.25 });
    const observeModel = async (version: "a" | "b") => {
      const runtime = await runtimeContext!.newPage();
      try {
        const hash = archiveHash(archives[version]);
        const checkModel = await observeSceneBytes(runtime,
          `**/api/rooms/${room.roomId}/scene-files/${hash}/scene.glb`, roomSceneModel(version === "a" ? 1 : 2));
        const invitation = await stagingInvitation(request, room.roomId, admin, "member");
        invitations.push(invitation);
        await runtime.goto(new URL(invitation.link, origin).href).catch(() => {
          throw new Error("room_pages_staging_model_invitation_navigation_failed");
        });
        await completeGuestEntry(runtime, `Model ${version.toUpperCase()} visitor`);
        await checkModel();
        await expect.poll(() => runtime.evaluate(() =>
          (window as Window & { __VRATA_DEBUG__?: { sceneBundleState?: string } }).__VRATA_DEBUG__?.sceneBundleState),
        { timeout: 20_000 }).toBe("loaded");
      } finally { await runtime.close(); }
    };

    await upload(versions.a, archives.a);
    await activate("a");
    await observeModel("a");
    await upload(versions.b, archives.b);
    await activate("b");
    await observeModel("b");
    await activate("a");
    await observeModel("a");
  }, () => [
    () => runtimeContext?.close(),
    ...invitations.map(invitation => () => invitation.revoke()),
    () => releaseModelRoom(request, roomId, admin)
  ]);
});

test("@staging-extended two runtime participants update card names and count independently", async ({ page, browser, request, baseURL }) => {
  test.setTimeout(300_000);
  const { origin, admin } = stagingEnvironment(baseURL);
  await requireIdentityV2(origin);
  let roomId: string | undefined;
  const contexts: BrowserContext[] = [];
  const invitations: Invitation[] = [];
  await withCleanup(async () => {
    const room = await createFreshRoom(request, admin, `Room pages presence ${randomUUID()}`);
    roomId = room.roomId;
    const ownerInvitation = await stagingInvitation(request, room.roomId, admin, "member");
    invitations.push(ownerInvitation);
    const owner = await admitIdentity(origin, room.roomId, ownerInvitation, "Room presence owner");
    const metadata = await ownerMetadata(request, room.roomId, admin);
    await assignFirstOwner(origin, room.roomId, owner.participantId, metadata.ownerAssignmentRevision, admin);
    await signInWithSavedAccess(page, room.roomId, owner.identityCredential);
    await page.getByLabel("Show participant count").check();
    await page.getByLabel("Show participant names").check();
    await saveCardSettings(page);

    const participantAInvitation = await stagingInvitation(request, room.roomId, admin, "member");
    const participantBInvitation = await stagingInvitation(request, room.roomId, admin, "member");
    invitations.push(participantAInvitation, participantBInvitation);
    const participantA = await enterInvitedRuntime(browser, origin, participantAInvitation, "Presence A");
    contexts.push(participantA.context);
    const participantB = await enterInvitedRuntime(browser, origin, participantBInvitation, "Presence B");
    contexts.push(participantB.context);
    const observerContext = await browser.newContext({ deviceScaleFactor: 0.25 });
    contexts.push(observerContext);
    const observer = await observerContext.newPage();
    await observer.goto(`${room.aboutUrl}?lang=en`);
    const names = observer.locator("#about-presence-names");
    await expect(observer.getByText("People present: 2", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(names.getByRole("listitem")).toHaveText(["Presence A", "Presence B"]);

    await page.bringToFront();
    await page.getByLabel("Show participant names").uncheck();
    await saveCardSettings(page);
    await observer.bringToFront();
    await expect(observer.getByText("People present: 2", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(names.getByRole("listitem")).toHaveCount(0, { timeout: 20_000 });

    await page.bringToFront();
    await page.getByLabel("Show participant names").check();
    await page.getByLabel("Show participant count").uncheck();
    await saveCardSettings(page);
    await observer.bringToFront();
    await expect(names.getByRole("listitem")).toHaveText(["Presence A", "Presence B"], { timeout: 20_000 });
    await expect(observer.getByText(/People present:/)).toHaveCount(0, { timeout: 20_000 });

    await page.bringToFront();
    await page.getByLabel("Show participant count").check();
    await saveCardSettings(page);
    await observer.bringToFront();
    await expect(observer.getByText("People present: 2", { exact: true })).toBeVisible({ timeout: 20_000 });
    await participantB.page.bringToFront();
    const left = participantB.page.waitForResponse(response => response.request().method() === "DELETE"
      && new URL(response.url()).pathname.startsWith(`/api/rooms/${room.roomId}/presence/`) && response.ok());
    await participantB.page.locator("#leave-space").click();
    await left;
    await observer.bringToFront();
    await expect(observer.getByText("People present: 1", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(names.getByRole("listitem")).toHaveText(["Presence A"]);
  }, () => [
    ...contexts.map(context => () => context.close()),
    ...invitations.map(invitation => () => invitation.revoke()),
    () => deleteFreshRoom(request, roomId, admin)
  ]);
});

test("@staging-extended owner uploads, changes and rolls back a plugin while a runtime member observes", async ({ browser, request, baseURL }) => {
  test.setTimeout(480_000);
  const { origin, admin } = stagingEnvironment(baseURL);
  await requireIdentityV2(origin);
  const adminToken = admin["x-vrata-admin-token"]!;
  let author: Awaited<ReturnType<typeof createExternalAuthorProject>> | undefined;
  let host: Awaited<ReturnType<typeof enterOwnedPluginRoom>> | undefined;
  let member: Awaited<ReturnType<typeof enterPluginRoom>> | undefined;
  let adminContext: BrowserContext | undefined;
  await withCleanup(async () => {
    const statusBody = (suffix: string) =>
      `export function init(context: RoomPluginContext) { return context.sdk.status.set(String(context.config.greeting) + ${JSON.stringify(suffix)}); }`;
    author = await createExternalAuthorProject(await downloadPublicSdk(request));
    const pluginId = `external.room-pages-${randomUUID().replaceAll("-", "")}`;
    const v1 = await author.build(pluginId, "1.0.0", ["status.set"], statusBody(" v1"));
    const v2 = await author.build(pluginId, "1.0.1", ["status.set"], statusBody(" v2"));
    const value = { origin, adminToken, frameIntervalMs: 2000 };
    host = await enterOwnedPluginRoom(browser, value);
    member = await enterPluginRoom(browser, value, host.roomId, "member", "Room pages plugin Member");
    const metadata = await ownerMetadata(request, host.roomId, admin);
    await assignFirstOwner(origin, host.roomId, host.session.participantId, metadata.ownerAssignmentRevision, admin);

    adminContext = await browser.newContext({ viewport: { width: 800, height: 500 }, deviceScaleFactor: 0.4 });
    const adminPage = await adminContext.newPage();
    await signInWithSavedAccess(adminPage, host.roomId, host.session.identityCredential);
    const entry = adminPage.locator(`[data-plugin-id="${pluginId}"]`);
    await uploadThroughUi(adminPage, v1);
    await entry.locator('[data-config-key="greeting"]').fill("Staging");
    await entry.locator('[data-capability="status.set"]').check();
    await act(adminPage, entry, "enable", "Behavior enabled");
    await expectPluginStatus(member.page, "room-pages-first-enable", "Staging v1", 45_000);

    await uploadThroughUi(adminPage, v2);
    await chooseVersion(entry, "1.0.1");
    await act(adminPage, entry, "enable", "Behavior enabled");
    await expectPluginStatus(member.page, "room-pages-update", "Staging v2");
    await chooseVersion(entry, "1.0.0");
    await act(adminPage, entry, "enable", "Behavior enabled");
    await expectPluginStatus(member.page, "room-pages-rollback", "Staging v1");
    await expect(entry).toContainText("Enabled, version 1.0.0");
  }, () => [
    () => adminContext?.close(),
    () => member?.context.close(),
    () => host?.close(),
    () => author?.close()
  ]);
});

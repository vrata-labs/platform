import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { bearer, privateHttp } from "./plugin-author-scenarios";
import { identityProtocolAt } from "./staging-identity";
import { stagingInvitation } from "./staging-legacy-room";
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

async function saveCardSettings(page: Page) {
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();
}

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

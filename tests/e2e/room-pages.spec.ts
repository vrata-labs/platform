import { expect, test, type Page } from "@playwright/test";

import { completeGuestEntry } from "./guest-entry";
import { startReferenceTemplateFixture } from "./reference-template-fixture";

type RoomLinks = { roomId: string; roomLink: string; aboutUrl: string };
let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>>;

test.use({ trace: "off", screenshot: "off", video: "off", deviceScaleFactor: 0.25 });
test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  test.skip(!process.env.VRATA_TEST_POSTGRES_URL, "Requires an isolated PostgreSQL fixture");
  fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
    identityProtocol: 2,
    extraEnv: origin => ({ RUNTIME_BASE_URL: origin, FEATURE_AVATARS: "false" })
  });
});
test.afterAll(async () => {
  test.setTimeout(120_000);
  await fixture?.close();
});

function observeRoomEntry(page: Page) {
  const requests: string[] = [];
  const recordRequest = (request: { url(): string }) => {
    const path = new URL(request.url()).pathname;
    if (/\.(?:glb|gltf)$/i.test(path) || /\/(?:manifest|prejoin-settings)$/.test(path)
      || path.startsWith("/api/tokens/") || path === "/api/room-grants/exchange") requests.push(path);
  };
  page.on("request", recordRequest);
  page.on("websocket", socket => requests.push(socket.url()));
  return requests;
}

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
  await page.goto(`${aboutUrl}?lang=en`);
  await expect(page.getByText(neutral)).toBeVisible();
  await expect(page.getByText(room.name)).toBeHidden();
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
  await page.evaluate(roomId => sessionStorage.removeItem(`vrata.room-page-session.${encodeURIComponent(roomId)}`), room.roomId);
  await page.reload();
  await expect(page.getByText(neutral)).toBeVisible();
  const savedLogin = page.getByRole("button", { name: "Sign in with saved access" });
  await expect(savedLogin).toBeVisible();
  expect(pageSessionWrites).toBe(2);
  await savedLogin.click();
  await expect(page.getByRole("heading", { name: room.name })).toBeVisible();
  expect(pageSessionWrites).toBe(3);
  expect(entryRequests).toEqual([]);

  const ownerEntry = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.ok());
  await page.goto(`${roomLink}?onboard=0`);
  expect((await (await ownerEntry).json()).isOwner).toBe(true);
  await expect(page.locator("#leave-space")).toBeEnabled();
});

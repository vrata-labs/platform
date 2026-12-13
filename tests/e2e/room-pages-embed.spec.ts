import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { startRoomPagesEmbedHost } from "./room-pages-embed-fixture";

const ownerSubject = "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VW";
const otherSubject = "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VX";
const tenantId = "pt_01JBQ7Z8K3M4N5P6Q7R8S9T0VW";
const appOrigin = "https://spaces.example.test";
let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>>;
let host: Awaited<ReturnType<typeof startRoomPagesEmbedHost>>;
let signer: import("../../apps/api/src/testing/integration-assertions").IntegrationTestKey;
let assertions: typeof import("../../apps/api/src/testing/integration-assertions");
let roomId: string;
let otherRoomId: string;

// Page credentials, integration assertions and uploaded bytes must not enter traces or screenshots.
test.use({ trace: "off", screenshot: "off", video: "off", deviceScaleFactor: 0.25 });
test.describe.configure({ mode: "serial", timeout: 240_000 });

test.beforeAll(async ({ request }) => {
  test.setTimeout(240_000);
  test.skip(!process.env.VRATA_TEST_POSTGRES_URL, "Requires an isolated PostgreSQL fixture");
  assertions = await import(pathToFileURL(resolve("apps/api/dist/testing/integration-assertions.js")).href);
  signer = assertions.createIntegrationTestKey("portal-embed-e2e", "portal:stage");
  fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
    identityProtocol: 2, devRoleQuery: false,
    extraEnv: () => ({
      RUNTIME_BASE_URL: appOrigin, VRATA_PORTAL_MANAGED: "true", VRATA_ADHOC_ROOMS: "false",
      VRATA_INTEGRATION_KEYS: assertions.integrationKeysEnv([signer]),
      VRATA_ROOM_PAGE_SCOPES: JSON.stringify({ [signer.kid]: ["issueRoomPageCode"] }),
      VRATA_PORTAL_PAGE_LOGIN_URL: "https://portal.example.test/login/space",
      VRATA_PORTAL_PAGE_ENTRY_URL: "https://portal.example.test/meeting/enter"
    })
  });
  const integration = async (method: "PUT" | "POST", path: string, body: unknown) => {
    const response = await request.fetch(`${fixture.origin}${path}`, { method, data: body, headers: {
      authorization: `Bearer ${assertions.signIntegrationAssertion(signer)}`, "idempotency-key": randomUUID()
    } });
    expect(response.status(), response.ok() ? undefined : await response.text()).toBe(method === "PUT" ? 200 : 201);
    return response.json();
  };
  await integration("PUT", `/integration/v1/tenants/${tenantId}`, { displayName: "Embedded cabinet fixture" });
  const createRoom = async (name: string) => (await integration("POST", `/integration/v1/tenants/${tenantId}/rooms`, {
    kind: "reference", template: { templateId: "personal-room-basic", version: "2.0.0" }, name,
    ownerSubject, visibility: "private", accessUntil: new Date(Date.now() + 3600_000).toISOString()
  })).roomId as string;
  roomId = await createRoom("Embedded owner space");
  otherRoomId = await createRoom("Second cabinet space");
  host = await startRoomPagesEmbedHost({
    platformOrigin: fixture.origin, tenantId,
    accounts: { owner: { subject: ownerSubject }, other: { subject: otherSubject } },
    sign: claims => assertions.signIntegrationAssertion(signer, claims)
  });
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  await host?.close();
  await fixture?.close();
});

async function standaloneAdmin(page: Page, targetRoomId = roomId): Promise<void> {
  await page.route(url => url.origin === "https://portal.example.test" && url.pathname === "/login/space", async route => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("roomId")).toBe(targetRoomId);
    const returnTarget = query.get("returnTarget");
    const response = await page.request.post(`${fixture.origin}/integration/v1/tenants/${tenantId}/rooms/${targetRoomId}/page-codes`, {
      headers: { authorization: `Bearer ${assertions.signIntegrationAssertion(signer, {
        sub: ownerSubject, roomPage: { version: "room-pages-v1", tenantId, roomId: targetRoomId, returnTarget,
          audience: "manager", challenge: query.get("challenge") }
      })}`, "idempotency-key": randomUUID() },
      data: {}
    });
    expect(response.status()).toBe(201);
    await route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify((await response.json()).returnUrl)})</script>` });
  });
  let entries = 0;
  await page.route(url => url.origin === "https://portal.example.test" && url.pathname === "/meeting/enter", async route => {
    expect(new URL(route.request().url()).searchParams.get("roomId")).toBe(targetRoomId);
    entries++;
    await route.fulfill({ contentType: "text/plain", body: "Portal admission" });
  });
  await page.goto(`${appOrigin}/rooms/${targetRoomId}/about`);
  await page.locator("#about-portal-login").click();
  await expect(page.locator("#about-portal-entry")).toBeVisible();
  await expect.poll(() => new URL(page.url()).hash === "").toBe(true);
  expect(entries).toBe(0);
  await page.locator("#about-portal-entry").click();
  await expect(page.getByText("Portal admission")).toBeVisible();
  expect(entries).toBe(1);
  await page.goto(`${appOrigin}/rooms/${targetRoomId}/admin`);
  await expect(page.getByLabel("Description")).toBeVisible();
}

async function cabinetRoom(page: Page, account: "owner" | "other", targetRoomId = roomId): Promise<void> {
  await page.goto(`${host.origin}/cabinet/login?account=${account}&return=${encodeURIComponent(`/cabinet/rooms/${targetRoomId}`)}`);
}

async function uploadScreenshot(page: Page, color: string): Promise<void> {
  const base64 = await page.evaluate(color => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 20;
    const context = canvas.getContext("2d")!;
    context.fillStyle = color;
    context.fillRect(0, 0, 20, 20);
    return canvas.toDataURL("image/png").split(",")[1];
  }, color);
  const file = page.getByLabel("Screenshot file");
  // The initial settings read clears the file input before showing the form.
  await expect(file).toBeVisible();
  await file.setInputFiles({ name: `${color}.png`, mimeType: "image/png", buffer: Buffer.from(base64, "base64") });
  await page.getByRole("button", { name: "Upload screenshot" }).click();
}

test("the pinned admin module and standalone panel share reads, writes and uploads through their own hosts", async ({ page, browser, request }) => {
  const js = await request.get(`${host.origin}/cabinet/assets/room-page-admin-v1.js`);
  const css = await request.get(`${host.origin}/cabinet/assets/room-page-admin-v1.css`);
  expect(js.status()).toBe(200);
  expect(js.headers()["content-type"]).toContain("text/javascript");
  expect(css.status()).toBe(200);
  expect(css.headers()["content-type"]).toContain("text/css");
  expect(await js.text()).not.toContain("/integration/v1/");

  // The narrow HTTP adapter is usable directly, without loading the JS artifact.
  const login = await request.get(`${host.origin}/cabinet/login?account=owner&return=${encodeURIComponent(`/cabinet/rooms/${roomId}`)}`, { maxRedirects: 0 });
  expect(login.status()).toBe(303);
  const direct = await request.get(`${host.origin}/cabinet/rooms/${roomId}/page-api/admin`);
  const directBody = await direct.text();
  expect(direct.status(), directBody).toBe(200);
  expect(JSON.parse(directBody).name).toBe("Embedded owner space");

  await page.route(`${appOrigin}/**`, async route => {
    const { pathname, search } = new URL(route.request().url());
    const response = await route.fetch({ url: `${fixture.origin}${pathname}${search}`, maxRedirects: 0 });
    if (pathname.endsWith("/page-login")) {
      expect(response.status()).toBe(303);
      // Playwright routes only the first URL in an HTTP redirect chain. Turn
      // this fixture redirect into a new navigation so both origins are routed.
      await route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify(response.headers().location)})</script>` });
    } else await route.fulfill({ response });
  });
  await standaloneAdmin(page);
  await expect(page.getByRole("heading", { name: "Embedded owner space", exact: true })).toBeVisible();
  const embeddedContext = await browser.newContext({ deviceScaleFactor: 0.25 });
  const embedded = await embeddedContext.newPage();
  const browserIntegrationRequests: string[] = [];
  embedded.on("request", item => {
    const url = new URL(item.url());
    if (url.origin === fixture.origin || url.pathname.startsWith("/integration/")) browserIntegrationRequests.push(item.url());
  });
  try {
    await cabinetRoom(embedded, "owner");
    await expect(embedded.getByLabel("Description")).toBeVisible();
    await expect(embedded.getByRole("heading", { name: "Embedded owner space", exact: true })).toBeVisible();

    await page.getByLabel("Description").fill("Saved from standalone");
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(page.getByText("Settings saved.")).toBeVisible();
    await embedded.getByRole("button", { name: "Reload settings" }).click();
    await expect(embedded.getByLabel("Description")).toHaveValue("Saved from standalone");

    await embedded.getByLabel("Description").fill("Saved from embedded");
    await embedded.getByRole("button", { name: "Save settings" }).click();
    await expect(embedded.getByText("Settings saved.")).toBeVisible();
    await page.getByRole("button", { name: "Reload settings" }).click();
    await expect(page.getByLabel("Description")).toHaveValue("Saved from embedded");

    await uploadScreenshot(page, "red");
    await expect(page.getByLabel("Screenshot 1 caption")).toBeVisible();
    await embedded.getByRole("button", { name: "Reload settings" }).click();
    await expect(embedded.getByLabel("Screenshot 1 caption")).toBeVisible();
    await uploadScreenshot(embedded, "green");
    await expect(embedded.getByLabel("Screenshot 2 caption")).toBeVisible();
    await page.getByRole("button", { name: "Reload settings" }).click();
    await expect(page.getByLabel("Screenshot 2 caption")).toBeVisible();

    await embedded.evaluate(room => (window as Window & { cabinet: { mountSecond(room: string): void } }).cabinet.mountSecond(room), otherRoomId);
    await expect(embedded.locator(".room-page-admin")).toHaveCount(2);
    await expect(embedded.locator(".room-page-admin h1")).toHaveText(["Embedded owner space", "Second cabinet space"]);
    await expect(embedded.locator("#room-panel").getByLabel("Description")).toHaveValue("Saved from embedded");
    await expect(embedded.locator("#secondary-panel").getByLabel("Description")).toHaveValue("");
    const duplicateIds = await embedded.evaluate(() => {
      const ids = Array.from(document.querySelectorAll("[id]"), element => element.id);
      return ids.filter((id, index) => id && ids.indexOf(id) !== index);
    });
    expect(duplicateIds).toEqual([]);
    await embedded.evaluate(() => (window as Window & { cabinet: { unmountPrimary(): void } }).cabinet.unmountPrimary());
    await expect(embedded.locator("#room-panel .room-page-admin")).toHaveCount(0);
    await expect(embedded.locator("#secondary-panel .room-page-admin")).toHaveCount(1);
    await embedded.waitForRequest(item => new URL(item.url()).pathname === `/cabinet/rooms/${otherRoomId}/page-api/admin`,
      { timeout: 15_000 });
    await embedded.getByRole("button", { name: "Unmount panel" }).click();
    await expect(embedded.locator(".room-page-admin")).toHaveCount(0);
    await embedded.waitForTimeout(500);
    let pollingRequests = 0;
    embedded.on("request", item => { if (item.url().includes("/page-api/")) pollingRequests++; });
    await embedded.waitForTimeout(10_500);
    expect(pollingRequests).toBe(0);

    await cabinetRoom(embedded, "owner", otherRoomId);
    await expect(embedded.getByRole("heading", { name: "Second cabinet space", exact: true })).toBeVisible();
    await expect(embedded.getByLabel("Description")).toHaveValue("");
    await expect(embedded.locator(".room-page-gallery li")).toHaveCount(0);
    await embedded.getByLabel("Description").fill("Unsaved draft that must not cross accounts");
    await cabinetRoom(embedded, "other");
    await expect(embedded.getByText("Management is unavailable or requires verified access.")).toBeVisible();
    await expect(embedded.getByText("Saved from embedded")).toHaveCount(0);
    await expect(embedded.getByLabel("Description")).toBeHidden();
    await expect(embedded.getByLabel("Description")).toHaveValue("");
    await cabinetRoom(embedded, "owner");
    await expect(embedded.getByLabel("Description")).toHaveValue("Saved from embedded");
    await expect(embedded.getByText("Unsaved draft that must not cross accounts")).toHaveCount(0);

    const forbidden = await embedded.evaluate(async roomId => {
      const response = await fetch(`/cabinet/rooms/${roomId}/page-api/integration/v1/tenants`, {
        method: "POST", headers: { "x-cabinet-request": "room-pages-v1", "content-type": "application/json" }, body: "{}"
      });
      return { status: response.status, body: await response.json() };
    }, roomId);
    expect(forbidden).toEqual({ status: 404, body: { error: "cabinet_route_forbidden" } });
    expect(host.forbiddenPaths()).toContain("/integration/v1/tenants");
    const csrf = await request.patch(`${host.origin}/cabinet/rooms/${roomId}/page-api/admin/page`, {
      headers: { origin: "https://attacker.example", "x-cabinet-request": "room-pages-v1" },
      data: { expectedRevision: 3, description: "Cross-site write" }
    });
    expect(csrf.status()).toBe(403);
    expect((await (await request.get(`${host.origin}/cabinet/rooms/${roomId}/page-api/admin`)).json()).page.description).toBe("Saved from embedded");

    await embedded.getByRole("button", { name: "Back to space page" }).click();
    await expect(embedded.getByRole("heading", { name: "Cabinet card" })).toBeVisible();
    const target = new URL(embedded.url());
    expect(target.pathname).toBe(`/cabinet/rooms/${roomId}/about`);
    expect(target.searchParams.get("managed")).toBe("true");
    expect(browserIntegrationRequests).toEqual([]);
  } finally {
    await embeddedContext.close();
  }
});

test("the embedded panel reports only a known room kind and drops protected data when the cabinet session ends", async ({ browser }) => {
  const context = await browser.newContext({ deviceScaleFactor: 0.25 });
  const embedded = await context.newPage();
  const targetRoomId = otherRoomId;
  const adminRead = (url: URL) => url.pathname === `/cabinet/rooms/${targetRoomId}/page-api/admin`;
  const back = async (managed: string) => {
    await embedded.getByRole("button", { name: "Back to space page" }).click();
    await expect(embedded.getByRole("heading", { name: "Cabinet card" })).toBeVisible();
    const target = new URL(embedded.url());
    expect(target.pathname).toBe(`/cabinet/rooms/${targetRoomId}/about`);
    expect(target.searchParams.get("managed")).toBe(managed);
  };
  try {
    // Before the first successful read the panel cannot tell portal delivery.
    let releaseRead!: () => void;
    const readHeld = new Promise<void>(resolve => { releaseRead = resolve; });
    await embedded.route(adminRead, async route => {
      await readHeld;
      await route.continue().catch(() => undefined);
    }, { times: 1 });
    try {
      await cabinetRoom(embedded, "owner", targetRoomId);
      await expect(embedded.getByText("Loading settings…")).toBeVisible();
      await back("null");
    } finally { releaseRead(); }

    // The host can also embed a snapshot of an ordinary room.
    await embedded.route(adminRead, async route => {
      const response = await route.fetch();
      const snapshot = await response.json();
      snapshot.roomControls.settings.managed = null;
      await route.fulfill({ response, json: snapshot });
    });
    try {
      await cabinetRoom(embedded, "owner", targetRoomId);
      await expect(embedded.getByLabel("Description")).toBeVisible();
      await back("false");
    } finally { await embedded.unroute(adminRead); }

    await cabinetRoom(embedded, "owner", targetRoomId);
    await uploadScreenshot(embedded, "purple");
    await expect(embedded.getByLabel("Screenshot 1 caption")).toBeVisible();

    // An ended cabinet session answers a write with 401: the panel drops protected data at once.
    const signedOutWrite = async (action: () => Promise<void>) => {
      await cabinetRoom(embedded, "owner", targetRoomId);
      await expect(embedded.getByLabel("Description")).toBeVisible();
      await expect(embedded.getByLabel("Screenshot 1 caption")).toBeVisible();
      // Hold background permission reads so that only the write response can end access.
      let releaseReads!: () => void;
      const readsHeld = new Promise<void>(resolve => { releaseReads = resolve; });
      await embedded.route(adminRead, async route => {
        await readsHeld;
        await route.continue().catch(() => undefined);
      });
      try {
        await context.clearCookies();
        const rejected = embedded.waitForResponse(response => response.request().method() !== "GET"
          && new URL(response.url()).pathname.includes("/page-api/admin/page"));
        await action();
        expect((await rejected).status()).toBe(401);
        await expect(embedded.getByText("You no longer have management access.")).toBeVisible();
        await expect(embedded.getByLabel("Description")).toBeHidden();
        await expect(embedded.getByLabel("Description")).toHaveValue("");
        await expect(embedded.locator(".room-page-gallery li")).toHaveCount(0);
      } finally {
        releaseReads();
        await embedded.unroute(adminRead);
      }
    };
    await signedOutWrite(async () => {
      await embedded.getByLabel("Description").fill("Draft after the cabinet session ended");
      await embedded.getByRole("button", { name: "Save settings" }).click();
    });
    await expect(embedded.getByText("Draft after the cabinet session ended")).toHaveCount(0);
    // Without the cabinet session the host then redirects to its login; the panel reports an unknown room kind.
    const lostBack = embedded.waitForRequest(item => new URL(item.url()).pathname === `/cabinet/rooms/${targetRoomId}/about`);
    await embedded.getByRole("button", { name: "Back to space page" }).click();
    expect(new URL((await lostBack).url()).searchParams.get("managed")).toBe("null");
    await embedded.waitForURL(url => url.pathname === "/cabinet/login");
    await signedOutWrite(() => uploadScreenshot(embedded, "blue"));
  } finally {
    await context.close();
  }
});

test("a portal-managed card explains a missing entry route to an anonymous visitor", async ({ browser }) => {
  const context = await browser.newContext({ deviceScaleFactor: 0.25 });
  const pagePath = `/api/v1/rooms/${roomId}/page`;
  let card: Record<string, unknown> | null = null;
  try {
    await context.route(`${appOrigin}/**`, async route => {
      const { pathname, search } = new URL(route.request().url());
      const response = await route.fetch({ url: `${fixture.origin}${pathname}${search}`, maxRedirects: 0 });
      // The real API never shows this private room's card anonymously; the variants below
      // replay the card shapes a managed deployment returns for an open card.
      if (pathname === pagePath && card) {
        await route.fulfill({ status: 200, contentType: "application/json", json: card,
          headers: { "cache-control": "no-store", "x-vrata-page-login": response.headers()["x-vrata-page-login"] ?? "portal" } });
      } else await route.fulfill({ response });
    });
    const visitor = await context.newPage();
    const note = visitor.locator("#about-entry-note");
    const actionStatus = visitor.locator("#about-action-status");
    const portalEntry = visitor.getByRole("button", { name: "Enter space" });
    const recheck = async (next: Record<string, unknown> | null) => {
      card = next;
      const refreshed = visitor.waitForResponse(response => new URL(response.url()).pathname === pagePath);
      await visitor.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await refreshed;
    };
    await visitor.goto(`${appOrigin}/rooms/${roomId}/about?lang=en`);
    await expect(visitor.getByText("This page is unavailable or requires verified access.")).toBeVisible();
    await expect(note).toBeHidden();

    const open = { name: "Managed open card", description: "Portal room", status: "restricted", joinUrl: null, images: [] };
    const explanation = "Entry from this page is unavailable. Use the portal or an existing invitation.";
    await recheck(open);
    await expect(visitor.getByRole("heading", { name: "Managed open card" })).toBeVisible();
    await expect(note).toHaveText(explanation);
    await expect(portalEntry).toBeHidden();
    await expect(visitor.getByRole("link", { name: "Enter space" })).toBeHidden();
    await expect(actionStatus).toHaveText("");

    await recheck({ ...open, portalEntryAvailable: true });
    await expect(portalEntry).toBeVisible();
    await expect(note).toBeHidden();
    await visitor.route(url => url.pathname === `${pagePath}-entry`, route => route.fulfill({ status: 404 }), { times: 1 });
    await portalEntry.click();
    await expect(actionStatus).toHaveText(explanation);
    await recheck(open);
    await expect(note).toBeVisible();
    await expect(actionStatus).toHaveText("");
    await recheck({ ...open, portalEntryAvailable: true });
    await expect(portalEntry).toBeVisible();
    await expect(actionStatus).toHaveText("");
    await recheck({ ...open, status: "ended" });
    await expect(visitor.getByText("This session has ended.")).toBeVisible();
    await expect(note).toBeHidden();
    await recheck(open);
    await expect(note).toBeVisible();
    await recheck({ ...open, status: "unavailable" });
    await expect(note).toBeHidden();
    await recheck({ name: "Managed minimal card", joinUrl: null });
    await expect(note).toHaveText(explanation);
    await recheck(null);
    await expect(visitor.getByText("This page is unavailable or requires verified access.")).toBeVisible();
    await expect(note).toBeHidden();
    await expect(actionStatus).toHaveText("");
  } finally {
    await context.close();
  }
});

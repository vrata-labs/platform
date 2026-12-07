import { expect, test, type Page } from "@playwright/test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
      VRATA_PORTAL_PAGE_LOGIN_URL: "https://portal.example.test/login/space"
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
  const verifier = randomBytes(32).toString("base64url");
  const response = await page.request.post(`${fixture.origin}/integration/v1/tenants/${tenantId}/rooms/${targetRoomId}/page-codes`, {
    headers: { authorization: `Bearer ${assertions.signIntegrationAssertion(signer, {
      sub: ownerSubject, roomPage: { version: "room-pages-v1", tenantId, roomId: targetRoomId, returnTarget: "admin",
        audience: "manager", challenge: createHash("sha256").update(verifier).digest("base64url") }
    })}`, "idempotency-key": randomUUID() },
    data: {}
  });
  expect(response.status()).toBe(201);
  await page.addInitScript(({ targetRoomId, verifier }) => {
    if (location.hash.startsWith("#pageCode=")) sessionStorage.setItem(`vrata.page-verifier.${targetRoomId}.admin`, verifier);
  }, { targetRoomId, verifier });
  await page.goto("about:blank");
  await page.goto((await response.json()).returnUrl);
  await expect.poll(() => new URL(page.url()).hash === "").toBe(true);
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
  await page.getByLabel("Screenshot file").setInputFiles({ name: `${color}.png`, mimeType: "image/png", buffer: Buffer.from(base64, "base64") });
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
    await route.fulfill({ response: await route.fetch({ url: `${fixture.origin}${pathname}${search}` }) });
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

    await embedded.getByRole("button", { name: "Mount second panel" }).click();
    await expect(embedded.locator(".room-page-admin")).toHaveCount(2);
    await expect(embedded.locator(".room-page-admin h1")).toHaveText(["Embedded owner space", "Embedded owner space"]);
    const duplicateIds = await embedded.evaluate(() => {
      const ids = Array.from(document.querySelectorAll("[id]"), element => element.id);
      return ids.filter((id, index) => id && ids.indexOf(id) !== index);
    });
    expect(duplicateIds).toEqual([]);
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
    expect(new URL(embedded.url()).pathname).toBe(`/cabinet/rooms/${roomId}/about`);
    expect(browserIntegrationRequests).toEqual([]);
  } finally {
    await embeddedContext.close();
  }
});

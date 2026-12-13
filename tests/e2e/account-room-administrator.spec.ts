import { expect, test, type Browser, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { stagingApiExecArgs } from "../../tools/staging-ssh.mjs";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { withCleanup } from "./test-cleanup";

// Keep entry fragments, signed assertions, identity credentials and sessions out of test artifacts.
test.use({ trace: "off", screenshot: "off", video: "off" });

const kinds = ["custom", "demo-instance", "standalone-standard"] as const;
type RoomKind = typeof kinds[number];
type Entry = { entryUrl: string; tenantId: string; roomId: string; externalSlug: string | null };
const configured = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for the account room administrator scenario`);
  return value;
};

async function startOperator(origin: string, localEnv?: NodeJS.ProcessEnv) {
  const source = await readFile("tests/e2e/account-room-administrator-fixture.mjs", "utf8");
  const node = ["node", "--input-type=module", "-e", source, "--", origin, localEnv ? "local" : "staging"];
  let command = process.execPath;
  let args = node.slice(1);
  if (!localEnv) {
    const expectedSha = process.env.STAGING_ACCOUNT_ADMIN_EXPECTED_SHA ||
      (process.env.GITHUB_ACTIONS === "true" ? "" : configured("STAGING_ACCOUNT_ADMIN_EXPECTED_SHA"));
    command = "ssh";
    args = stagingApiExecArgs(process.env, [...node, expectedSha]);
  }
  const child = spawn(command, args, { env: localEnv ?? process.env, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => {}); // Failure is reported by the child exit or closed output.
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  void exit.catch(() => undefined);
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const receive = async <T>(): Promise<T> => {
    const row = await output.next();
    if (row.done) throw new Error(`Account room administrator fixture stopped (${await exit})`);
    try { return JSON.parse(row.value) as T; }
    catch { throw new Error("Invalid account room administrator fixture response"); }
  };
  const close = async () => {
    child.stdin.end(); // EOF runs fixture cleanup inside the container.
    expect(await exit, "account room administrator fixture exit").toBe(0);
  };
  try { expect((await receive<{ ready: boolean }>()).ready).toBe(true); }
  catch (error) {
    child.stdin.end();
    await exit;
    throw error;
  }
  return {
    async open(kind: RoomKind) {
      child.stdin.write(`open ${kind}\n`);
      return receive<Entry>();
    },
    async revoke(kind: RoomKind) {
      child.stdin.write(`revoke ${kind}\n`);
      expect((await receive<{ revoked: boolean }>()).revoked).toBe(true);
    },
    close,
    async interrupt() {
      child.kill("SIGKILL");
      expect(await exit, "account room administrator fixture interrupted").toBeNull();
    }
  };
}

function responseAt(page: Page, path: string, method: string) {
  const response = page.waitForResponse(item => new URL(item.url()).pathname === path && item.request().method() === method, { timeout: 25_000 });
  void response.catch(() => undefined);
  return response;
}

async function exerciseRoom(browser: Browser, origin: string, kind: RoomKind, operator: Awaited<ReturnType<typeof startOperator>>) {
  const { entryUrl, tenantId, roomId, externalSlug } = await operator.open(kind);
  const address = externalSlug ?? roomId;
  if (kind === "standalone-standard") expect(address).toMatch(/^account-admin-e2e-/);
  const entry = new URL(entryUrl);
  expect([entry.origin, entry.pathname, entry.hash.startsWith("#grant=")]).toEqual([origin, `/rooms/${address}`, true]);
  entry.searchParams.set("lang", "en");
  const page = await browser.newPage({ deviceScaleFactor: 0.25 });
  try {
    // Playwright's navigation errors can echo the original URL, including its fragment.
    await page.goto(entry.href, { waitUntil: "domcontentloaded" }).catch(() => { throw new Error("Room entry navigation failed"); });
    await expect.poll(() => new URL(page.url()).hash.length).toBe(0);
    const exchange = responseAt(page, "/api/room-grants/exchange", "POST");
    const admission = responseAt(page, "/api/tokens/state", "POST");
    await page.locator("#guest-name-input").fill("Browser fixture administrator");
    await page.locator("#guest-enter-without-audio").click({ noWaitAfter: true });

    expect((await exchange).status()).toBe(200);
    const { requestedRoomId, roomId: exchangedRoomId, identityCredential, cutoff } = await (await exchange).json();
    expect(exchangedRoomId).toBe(roomId);
    if (kind === "standalone-standard") {
      expect(requestedRoomId).toBe(address);
      expect(cutoff).toBeUndefined();
      const { tenantId: scopeTenant, roomId: scopeRoom } = JSON.parse(Buffer.from(identityCredential.split(".")[1], "base64url").toString());
      expect([scopeTenant, scopeRoom]).toEqual([tenantId, roomId]);
    }

    expect((await admission).status()).toBe(200);
    const { token, role, isOwner, isRoomAdministrator, participantId } = await (await admission).json();
    expect({ role, isOwner, isRoomAdministrator }).toEqual({ role: "member", isOwner: false, isRoomAdministrator: true });
    const connected = () => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected);
    await expect.poll(connected, { timeout: 25_000 }).toBe(true);
    await openMeetingPanel(page, "people");
    await expect(page.locator("#meeting-self-role")).toHaveText("Member, Room administrator");
    await expect(page.locator('[data-host-action="transfer-owner"], [data-host-action="assign-room-administrator"]')).toHaveCount(0);

    const resource = `/api/rooms/${roomId}`;
    const request = (path: string, method = "GET", data?: object | FormData) => fetch(new URL(path, origin), {
      method, signal: AbortSignal.timeout(10_000), redirect: "error", headers: {
        authorization: `Bearer ${token}`,
        ...(data && !(data instanceof FormData) ? { "content-type": "application/json" } : {})
      }, body: data instanceof FormData ? data : JSON.stringify(data)
    });
    await openMeetingPanel(page, "room");
    const locked = responseAt(page, `${resource}/session-control/lock`, "POST");
    await page.locator("#lock-room").click();
    expect((await locked).status()).toBe(200);
    await expect(page.locator("#unlock-room")).toBeEnabled();

    expect((await request(`${resource}/administrators`, "POST", { participantId, expectedRevision: 1 })).status).toBe(403);
    const transfer = await request(`${resource}/owner/transfer`, "POST", { participantId, expectedRevision: 1 });
    expect(transfer.status).toBe(kind === "custom" ? 403 : 400);
    if (kind !== "custom") expect((await transfer.json()).error).toBe("personal_room_required");
    expect((await request("/api/control-plane/session")).status).toBe(403);

    if (kind === "demo-instance") {
      const upload = new FormData();
      upload.set("document", new Blob(["%PDF-1.4\n"], { type: "application/pdf" }), "fixture.pdf");
      const rejected = await request(`${resource}/documents`, "POST", upload);
      expect([rejected.status, (await rejected.json()).reason]).toEqual([403, "permission_denied"]);
      // The room-state effect guard must deny the command on this tab's authenticated socket.
      expect(await page.evaluate(() => (window as any).__VRATA_TEST__.createRemoteBrowserObject())).toBe(true);
      await expect.poll(() => page.evaluate(() => {
        const debug = (window as any).__VRATA_DEBUG__;
        return [debug.access.lastSurfaceCommandAccepted, debug.mediaObjects.blockedReason];
      })).toEqual([false, "missing-permission"]);
    }

    // Keep the same tab open. Neither a reload nor closing the browser can satisfy revocation.
    await operator.revoke(kind);
    await expect.poll(connected, { timeout: 25_000 }).toBe(false);
    await expect(page.locator("#session-upgrade-dialog")).toBeVisible({ timeout: 25_000 });
    await expect(page.locator("#host-controls")).toBeHidden();
    expect((await request(`${resource}/session-control/unlock`, "POST", {})).status).toBe(409);
  } finally {
    await page.close();
  }
}

async function exerciseAllRooms(browser: Browser, origin: string, localEnv?: NodeJS.ProcessEnv) {
  const operator = await startOperator(origin, localEnv);
  await withCleanup(async () => {
    for (const kind of kinds) await test.step(kind, () => exerciseRoom(browser, origin, kind, operator));
  }, () => [operator.close]);
}

async function localOperatorFixture() {
  const postgresUrl = configured("VRATA_TEST_POSTGRES_URL");
  const stateTokenSecret = `administrator-browser-fixture-${randomUUID()}`;
  const fixture = await startReferenceTemplateFixture(postgresUrl, {
    identityProtocol: 2, stateTokenSecret, devRoleQuery: false,
    extraEnv: origin => ({ RUNTIME_BASE_URL: origin, FEATURE_AVATARS: "false", REMOTE_BROWSER_ENABLED: "true" })
  });
  const connection = new URL(postgresUrl);
  connection.searchParams.set("options", `-c search_path=${fixture.schema},public`);
  return {
    ...fixture,
    env: { ...process.env, POSTGRES_URL: connection.href, STATE_TOKEN_SECRET: stateTokenSecret }
  };
}

test("operator assignment grants and revokes runtime administration for all three room types", async ({ browser }) => {
  test.setTimeout(180_000);
  const fixture = await localOperatorFixture();
  await withCleanup(() => exerciseAllRooms(browser, fixture.origin, fixture.env), () => [fixture.close]);
});

test("operator fixture recovers after SIGKILL and preserves live and unregistered rooms", async () => {
  test.setTimeout(90_000);
  const fixture = await localOperatorFixture();
  const { Pool } = createRequire(resolve("apps/api/package.json"))("pg");
  const pool = new Pool({ connectionString: fixture.env.POSTGRES_URL });
  const { PostgresStorage } = await import(pathToFileURL(resolve("apps/api/dist/storage.js")).href);
  const storage = new PostgresStorage(pool);
  const children = new Set<Awaited<ReturnType<typeof startOperator>>>();
  const start = async () => {
    const operator = await startOperator(fixture.origin, fixture.env);
    children.add(operator);
    return operator;
  };
  const close = async (operator: Awaited<ReturnType<typeof startOperator>>) => {
    await operator.close();
    children.delete(operator);
  };
  const owned = async () => (await pool.query(`select tenant_id, account_admin_fixture_key_id as kid
    from integration_tenants where account_admin_fixture_key_id is not null order by tenant_id`)).rows as { tenant_id: string; kid: string }[];

  await withCleanup(async () => {
    const worker = { principal: "portal:stage", kid: "ordinary-worker" };
    const tenantId = `pt_${"A".repeat(26)}`;
    await storage.upsertIntegrationTenant({ tenantId, managedBy: worker.principal, displayName: "Room administrator browser fixture" });
    const ordinary = await storage.createRoom({
      tenantId, roomId: `account-admin-e2e-${randomUUID()}`, name: "Standalone administrator fixture"
    });

    const interrupted = await start();
    const [abandoned] = await owned();
    const entries = [];
    for (const kind of kinds) entries.push({ kind, ...(await interrupted.open(kind)) });
    const live = await start();
    expect(await owned()).toContainEqual(abandoned);

    await interrupted.interrupt();
    children.delete(interrupted);
    expect(await owned()).toContainEqual(abandoned);
    const snapshot = await storage.managedRoomAdministrators.listOperatorTargets(worker);
    expect(snapshot.some(target => target.roomId === ordinary.roomId)).toBe(true);
    expect(snapshot.some(target => target.tenantId === abandoned.tenant_id)).toBe(false);
    for (const { roomId, tenantId, kind } of entries) {
      const { rows } = await pool.query("select 1 from rooms where tenant_id=$1 and room_id=$2", [tenantId, roomId]);
      expect(rows).toHaveLength(1);
      expect(await storage.managedRoomAdministrators.withOperatorRoster({
        ...worker, roomId, tenantId, kind, accountSubject: `acct_${"A".repeat(26)}`
      }, true, async () => { throw new Error("Unrelated operator reached a fixture"); })).toBe("room_not_found");
    }

    const next = await start();
    expect(await owned()).toHaveLength(2);
    expect(await owned()).not.toContainEqual(abandoned);
    expect((await pool.query("select 1 from tenants where tenant_id=$1", [abandoned.tenant_id])).rowCount).toBe(0);
    expect((await pool.query("select 1 from rooms where tenant_id=$1", [abandoned.tenant_id])).rowCount).toBe(0);
    expect((await pool.query("select 1 from integration_operations where principal=$1", [`host-operator:${abandoned.kid}`])).rowCount).toBe(0);

    await live.open("standalone-standard");
    await live.revoke("standalone-standard");
    await close(live);
    await close(next);
    expect(await owned()).toEqual([]);
    expect((await pool.query("select room_id from rooms where room_id=$1", [ordinary.roomId])).rowCount).toBe(1);
  }, () => [...Array.from(children, child => child.close), () => pool.end(), fixture.close]);
});

test("@staging operator assignment stays internal and the public runtime observes grant and revoke", async ({ browser }) => {
  test.setTimeout(180_000);
  const url = new URL(configured("BASE_URL"));
  expect(url.protocol).toBe("https:");
  for (const [path, method] of [["/integration", "GET"], ["/integration/v1/account-room-administrators/assignments", "POST"]]) {
    const response = await fetch(new URL(path, url.origin), { method, redirect: "error", signal: AbortSignal.timeout(10_000) });
    // The exact Caddy response distinguishes an ingress denial from the API's JSON 404.
    expect([response.status, (await response.text()).trim() === "not found"]).toEqual([404, true]);
  }
  await exerciseAllRooms(browser, url.origin);
});

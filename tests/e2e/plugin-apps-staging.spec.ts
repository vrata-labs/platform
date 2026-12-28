import { expect, test } from "playwright/test";
import { assertDenied, assertReadOnlyPlugins, bearer, buildClientExample, downloadPublicSdk, pluginPath, privateHttp,
  runFloorOneAuthorDenial, runFloorTwoAuthorRoutes } from "./plugin-author-scenarios";
import { runChart } from "./plugin-apps-chart";
import { runChess } from "./plugin-apps-chess";
import { runExternal } from "./plugin-apps-external";
import { runLocal } from "./plugin-apps-local";
import { runMachine } from "./plugin-apps-machine";
import { runProfile } from "./plugin-apps-profile";
import { enterOwnedPluginRoom, useOwnedActor } from "./room-plugin-fixture";
import { withCleanup } from "./test-cleanup";

test.use({ trace: "off", screenshot: "off", video: "off", actionTimeout: 30_000 });

async function published(requireWrite = false) {
  const origin = process.env.BASE_URL, adminToken = process.env.STAGING_ADMIN_TOKEN;
  const activate = process.env.STAGING_ACTIVATE_ROOM_PLUGINS_V2 ?? "false";
  if (!origin || !adminToken || process.env.PLAYWRIGHT_NO_WEB_SERVER !== "1" ||
      new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin.replace(/\/$/, "")) {
    throw Error("plugin_staging_requires_https_and_admin");
  }
  const health = await privateHttp(origin, "/health");
  expect(health.status).toBe(200);
  const { identityProtocolVersion, roomPluginSchemaVersion: floor } =
    health.json<{ features: { identityProtocolVersion?: number; roomPluginSchemaVersion: number } }>().features;
  expect(["true", "false"]).toContain(activate);
  expect([1, 2]).toContain(floor);
  if (requireWrite || activate === "true") expect(floor).toBe(2);
  if (floor === 2) expect(identityProtocolVersion).toBe(2);
  return { origin, adminToken, floor, identityProtocolVersion };
}

test("@staging plugins: v1 author and admitted readers", async ({ request, page }) => {
  test.setTimeout(240_000);
  const { origin, adminToken, identityProtocolVersion } = await published();
  const admin = { "x-vrata-admin-token": adminToken };
  if (identityProtocolVersion === undefined) return runFloorOneAuthorDenial(origin, admin, page);
  expect(identityProtocolVersion).toBe(2);
  await runFloorTwoAuthorRoutes(origin, admin, page, await downloadPublicSdk(request));
});

test("@staging plugins: verify write floor, trainer and shared chess on activation", async ({ browser, request }) => {
  test.setTimeout(600_000);
  const target = await published();
  const trainer = await buildClientExample(request, "local-trainer");
  if (target.floor === 1) {
    const actor = await enterOwnedPluginRoom(browser, target);
    await useOwnedActor(actor, async () => {
      if (target.identityProtocolVersion === undefined) {
        const denied = await privateHttp(target.origin, pluginPath(actor.roomId, "packages?schemaVersion=2"),
          "POST", bearer(actor.session.token), trainer.bytes);
        return assertDenied(denied, 409, "plugin_identity_not_active");
      }
      await assertReadOnlyPlugins(target.origin, actor.roomId, actor.session.token, trainer.bytes);
    });
    return;
  }
  await test.step("trainer", () => owned(cleanup => runLocal(browser, target, trainer, cleanup)));
  await test.step("chess", () => owned(async cleanup => {
    await runChess(browser, target, await buildClientExample(request, "chess"), cleanup);
  }));
});

function owned(run: (cleanup: Array<() => Promise<unknown>>) => Promise<void>) {
  const cleanup: Array<() => Promise<unknown>> = [];
  return withCleanup(() => run(cleanup), () => cleanup);
}

test("@staging-extended plugins: public HTTPS chart", async ({ browser, request }) => {
  test.setTimeout(240_000);
  const target = await published(true);
  const url = process.env.STAGING_PLUGIN_PRICES_URL;
  if (!url || !/^https:\/\/[a-z0-9.-]+(:\d+)?\/prices$/.test(url) || new URL(url).origin === new URL(target.origin).origin) {
    throw Error("plugin_public_prices_url_required");
  }
  const artifact = await buildClientExample(request, "public-chart");
  const actor = await enterOwnedPluginRoom(browser, target);
  await useOwnedActor(actor, async () => {
    const reads: Promise<boolean>[] = [];
    actor.context.on("request", r => {
      if (r.url() !== url) return;
      // headers() omits cookies. Keep only the verdict in the report.
      reads.push(r.allHeaders().then(headers =>
        r.method() === "GET" && !["authorization", "cookie", "referer"].some(key => key in headers), () => false));
    });
    const { consent, quiet, chart } = await runChart(actor.page, artifact, { url, periodMs: 1500 }, () => reads.length);
    await expect.poll(() => reads.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    await consent.uncheck();
    await expect(chart).toHaveCount(0);
    await quiet();
    expect((await Promise.all(reads)).every(Boolean)).toBe(true);
  });
});

test("@staging-extended plugins: machine playback", async ({ browser, request }) => {
  test.setTimeout(300_000);
  const target = await published(true);
  await owned(async cleanup => runMachine(browser, target, await buildClientExample(request, "machine"), cleanup));
});

test("@staging-extended plugins: external owner, lost reply and recovery", async ({ browser, request }) => {
  test.setTimeout(300_000);
  const target = await published(true);
  await owned(async cleanup => runExternal(browser, target, await buildClientExample(request, "vodohod"), cleanup));
});

test("@staging-extended plugins: command and display profile", async ({ browser, request }) => {
  test.setTimeout(900_000);
  await runProfile(browser, request, await published(true));
});

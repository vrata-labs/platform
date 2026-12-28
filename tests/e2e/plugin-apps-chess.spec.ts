import { expect, test, type Page } from "playwright/test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { buildClientExample, privateHttp } from "./plugin-author-scenarios";
import { act, chooseVersion, uploadThroughUi } from "./plugin-author-ui";
import { startExternalOwner } from "./plugin-external-owner";
import { createOwnedPluginRoom, deleteOwnedPluginRoom, enableLocalPlugins, enterPluginRoom } from "./room-plugin-fixture";
import { startLightSceneRoomPluginFixture } from "./room-plugin-no-anchor-fixture";
import { withCleanup } from "./test-cleanup";

import { runChess, latest, panel, observe, play, shows } from "./plugin-apps-chess";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("chess: external owner accepts the same move with the unchanged client", { tag: "@plugin-owner-switch" }, async ({ request, browser }) => {
  test.setTimeout(180_000);
  const artifact = await buildClientExample(request, "chess");
  const external = artifact.external!;
  const cleanup: Array<() => Promise<unknown>> = [];
  await withCleanup(async () => {
    const owner = await startExternalOwner(external.bytes, artifact.ownerRules!, cleanup);
    const fixture = await startLightSceneRoomPluginFixture();
    cleanup.unshift(() => fixture.close());
    await fixture.restartApi(owner.api);
    await enableLocalPlugins(fixture.schema);
    const roomId = await createOwnedPluginRoom(fixture);
    cleanup.unshift(() => deleteOwnedPluginRoom(fixture, roomId));
    const { page, context } = await enterPluginRoom(browser, fixture, roomId, "host", "Player",
      (context, page) => observe(context, page, false));
    cleanup.unshift(() => context.close());
    const entry = page.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
    const results = [];
    for (const pkg of [artifact, external]) {
      await uploadThroughUi(page, pkg);
      if (pkg === external) {
        await chooseVersion(entry, external.version);
        await entry.locator('[data-connection="rules"]').selectOption({ index: 1 });
      }
      await entry.locator('[data-read-role="host"]').check();
      await entry.locator('[data-command="move"][data-command-role="host"]').check();
      await entry.locator('[data-role="approval"]').check();
      await act(page, entry, "enable", "Behavior enabled");
      await expect(panel(page)).toContainText("White to move", { timeout: 30_000 });
      await expect(panel(page)).not.toContainText("illegal");
      if (pkg === external) await owner.loseReply();
      await play(page, "g2g5");
      await expect(panel(page)).toContainText("illegal", { timeout: 30_000 });
      await play(page, "g2g4");
      await expect(panel(page)).toContainText("2. g4 · Black to move", { timeout: 30_000 });
      results.push(await panel(page).textContent());
      if (pkg === external) {
        await play(page, "d8h4");
        await expect(panel(page)).toContainText("wrongSide", { timeout: 30_000 });
      }
      await act(page, entry, "disable", "Behavior disabled");
      await expect(panel(page)).toBeEmpty({ timeout: 15_000 });
      await act(page, entry, "unbind", "Behavior removed");
      await expect(entry.locator(".room-plugin-author-state")).toContainText("Not enabled in this room");
    }
    expect(results[1]).toEqual(results[0]);
    expect(await owner.inspect()).toMatchObject({ posts: 3, actions: 1, recovered: 1 });
  }, () => cleanup);
});

test("chess: one room owns the race, retries, late viewer, reconnect, revocation and reset", { tag: "@plugin-chess" }, async ({ request, browser, page }) => {
  test.setTimeout(240_000);
  const artifact = await buildClientExample(request, "chess");
  const fixture = await startLightSceneRoomPluginFixture();
  const cleanup: Array<() => Promise<unknown>> = [() => fixture.close()];
  await withCleanup(async () => {
    await enableLocalPlugins(fixture.schema);
    const { a, viewer, base, roomId, host, epoch } = await runChess(browser, fixture, artifact, cleanup);
    await fixture.restartRoomState();
    for (const page of [a, viewer]) {
      await shows(page, "White to move");
      await shows(page, "New game");
    }
    const reset = await latest(a);
    expect(reset.epoch).not.toBe(epoch);
    expect(reset.revision).toBe(0);
    expect(await latest(viewer)).toEqual(reset);

    const admin = { "x-vrata-admin-token": fixture.adminToken };
    const metadata = await privateHttp(fixture.origin, base, "GET", admin);
    const assigned = await privateHttp(fixture.origin, `${base}/owner/assign-first`, "POST", admin, {
      participantId: host.session.participantId, expectedRevision: metadata.json<{ ownerAssignmentRevision: number }>().ownerAssignmentRevision
    });
    expect(assigned.status).toBe(201);
    await page.addInitScript(({ roomId, credential }) => {
      sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, credential);
    }, { roomId, credential: host.session.identityCredential });
    await page.goto(`${fixture.origin}/rooms/${roomId}/admin?lang=en`);
    await page.getByRole("button", { name: "Sign in with saved access" }).click();
    const installed = page.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
    await expect(installed.locator('[data-command-role="member"]')).toBeChecked();
    const sdk: typeof import("../../packages/room-plugin-sdk/dist/artifact.js") =
      createRequire(resolve("apps/runtime-web/package.json"))("@vrata/room-plugin-sdk/artifact");
    const pluginId = "local.draft";
    for (const version of ["1.1.0", "1.0.0"]) {
      const pkg = sdk.createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: pluginId, version,
        displayName: "Local draft", configSchema: { label: { type: "string", required: true, minLength: 1, maxLength: 32 } },
        capabilities: [] }, "export function init() {}");
      await uploadThroughUi(page, { pluginId, version, bytes: Buffer.from(pkg.bytes) });
    }
    const draft = page.locator(`.room-plugin-author-entry[data-plugin-id="${pluginId}"]`);
    await expect(draft.locator("option")).toHaveCount(2);
    await chooseVersion(draft, "1.0.0");
    await draft.locator('[data-config-key="label"]').fill("Keep this");
    await draft.locator('[data-read-role="member"]').check();
    const checkDraft = async () => {
      await expect(draft.locator("option:checked")).toContainText("1.0.0");
      await expect(draft.locator('[data-config-key="label"]')).toHaveValue("Keep this");
      await expect(draft.locator('[data-read-role="member"]')).toBeChecked();
    };
    const packages = "**/admin/plugins/packages?schemaVersion=2";
    await page.route(packages, async route => {
      const response = await route.fetch();
      const library = await response.json();
      delete library.local.roomPolicyFingerprint;
      await route.fulfill({ response, json: library });
    });
    await expect(installed).toContainText("Saved permissions (read-only)", { timeout: 20_000 });
    await checkDraft();
    await expect(installed).toContainText("support could not be verified");
    const reads = installed.locator(".room-plugin-author-capability").filter({ hasText: "Read snapshot" });
    const moves = installed.locator(".room-plugin-author-capability").filter({ hasText: "Send move" });
    await expect(reads.getByLabel("guest")).toBeChecked();
    await expect(moves.getByLabel("member")).toBeChecked();
    await expect(moves.getByLabel("guest")).not.toBeChecked();
    await expect(installed.locator('fieldset input:enabled')).toHaveCount(0);
    await page.unroute(packages);
    await act(page, installed, "disable", "Behavior disabled");
    await expect(installed.locator('[data-command-role="member"]')).toBeChecked();
    await expect(installed.locator('[data-command-role="guest"]')).not.toBeChecked();
    await checkDraft();
    await act(page, installed, "unbind", "Behavior removed");
    await installed.locator('[data-read-role="guest"]').check();
    await installed.locator('[data-role="approval"]').check();
    await page.route(`**/plugins/bindings/${artifact.pluginId}`, route =>
      route.fulfill({ status: 400, json: { error: "unsupported_capability" } }), { times: 1 });
    await act(page, installed, "enable", "A required capability is unavailable");
    await installed.locator('[data-role="approval"]').check();
    await act(page, installed, "enable", "Behavior enabled");
    await expect.poll(async () => (await latest(viewer)).epoch, { timeout: 30_000 }).not.toBe(reset.epoch);
    await shows(viewer, "White to move");
    await expect(panel(a)).toBeEmpty({ timeout: 15_000 });
  }, () => cleanup);
});

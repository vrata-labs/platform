import { expect, test, type BrowserContext, type Page } from "playwright/test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { bearer, buildClientExample, pluginPath, privateHttp } from "./plugin-author-scenarios";
import { act, chooseVersion, uploadThroughUi } from "./plugin-author-ui";
import { startExternalOwner } from "./plugin-external-owner";
import { createOwnedPluginRoom, deleteOwnedPluginRoom, enableLocalPlugins, enterPluginRoom } from "./room-plugin-fixture";
import { startLightSceneRoomPluginFixture } from "./room-plugin-no-anchor-fixture";
import { withCleanup } from "./test-cleanup";

test.use({ trace: "off", screenshot: "off", video: "off" });

// Hold only the first legal move, after both real clients have obtained their own
// keys. A transport retry changes requestId but preserves the entire SDK command.
async function observe(context: BrowserContext, page: Page, holdMove = true) {
  await context.addInitScript(hold => {
    const send = WebSocket.prototype.send;
    const probe = (window as any).game = {
      replies: [] as string[], snapshots: [] as { epoch: number; revision: number }[],
      release: null as null | (() => void), socket: null as WebSocket | null
    };
    WebSocket.prototype.send = function(data) {
      if (typeof data === "string" && data.startsWith("{")) {
        const frame = JSON.parse(data);
        if (frame.type === "room_plugin") {
          if (probe.socket !== this) {
            probe.socket = this;
            this.addEventListener("message", ({ data }) => {
              if (typeof data !== "string" || !data.startsWith("{")) return;
              const result = JSON.parse(data);
              if (result.type !== "room_plugin") return;
              probe.replies.push(result.status);
              if (result.status === "snapshot") {
                const { epoch, revision } = result.snapshot;
                probe.snapshots.push({ epoch, revision });
              }
            });
          }
          if (hold && frame.kind === "command" && frame.input.payload === "g2g4") {
            probe.release = () => {
              send.call(this, data);
              send.call(this, JSON.stringify({ ...frame, requestId: crypto.randomUUID() }));
              probe.release = null;
            };
            return;
          }
        }
      }
      send.call(this, data);
    };
  }, holdMove);
}

const panel = (page: Page) => page.locator("#room-plugin-panels");
async function shows(page: Page, text: string) {
  try { await expect(panel(page)).toContainText(text, { timeout: 30_000 }); }
  catch (error) {
    console.warn("Chess transport", await page.evaluate(() => {
      const { game, __VRATA_DEBUG__: debug } = window as any;
      return { connected: debug?.roomStateConnected, running: debug?.plugins?.running,
        replies: game.replies.slice(-12), revisions: game.snapshots.map((s: { revision: number }) => s.revision) };
    }));
    throw error;
  }
}
const latest = (page: Page) => page.evaluate(() => (window as any).game.snapshots.at(-1));
const replies = (page: Page, status: string) => page.evaluate(value =>
  (window as any).game.replies.filter((s: string) => s === value).length, status);
async function play(page: Page, move: string) {
  await openMeetingPanel(page, "room");
  await panel(page).getByRole("button", { name: move }).click();
}

test("chess: external owner accepts the same move with the unchanged client", async ({ request, browser }) => {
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

test("chess: one room owns the race, retries, late viewer, reconnect, revocation and reset", async ({ request, browser, page }) => {
  test.setTimeout(240_000);
  const artifact = await buildClientExample(request, "chess");
  const fixture = await startLightSceneRoomPluginFixture();
  const cleanup: Array<() => Promise<unknown>> = [() => fixture.close()];
  await withCleanup(async () => {
    await enableLocalPlugins(fixture.schema);
    const roomId = await createOwnedPluginRoom(fixture);
    cleanup.unshift(() => deleteOwnedPluginRoom(fixture, roomId));
    const join = async (role: "host" | "member" | "guest") => {
      const user = await enterPluginRoom(browser, fixture, roomId, role, `Chess ${role}`, observe);
      cleanup.unshift(() => user.context.close());
      return user;
    };
    const host = await join("host"), a = host.page;
    await uploadThroughUi(a, artifact);
    const entry = a.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
    for (const role of ["host", "member", "guest"]) await entry.locator(`[data-read-role="${role}"]`).check();
    for (const role of ["host", "member"]) await entry.locator(`[data-command="move"][data-command-role="${role}"]`).check();
    await entry.locator('[data-role="approval"]').check();
    await act(a, entry, "enable", "Behavior enabled");
    await shows(a, "White to move");
    const member = await join("member"), b = member.page;
    await shows(b, "White to move");
    const { epoch } = await latest(a);
    expect(await latest(b)).toEqual({ epoch, revision: 0 });
    await play(a, "g2g5");
    await shows(a, "illegal");
    expect(await latest(a)).toEqual({ epoch, revision: 0 });

    await Promise.all([a, b].map(async page => {
      await play(page, "g2g4");
      await expect.poll(() => page.evaluate(() => !!(window as any).game.release)).toBe(true);
    }));
    await Promise.all([a, b].map(page => page.evaluate(() => (window as any).game.release())));
    for (const page of [a, b]) await shows(page, "2. g4 · Black to move");
    await expect.poll(async () => (await replies(a, "accepted")) + (await replies(b, "accepted"))).toBe(2);
    const [white, black] = (await replies(a, "accepted")) ? [a, b] : [b, a];
    await expect.poll(() => replies(white, "accepted")).toBe(2);
    await expect.poll(() => replies(black, "conflict")).toBe(2);
    for (const page of [a, b]) await expect.poll(() => latest(page)).toEqual({ epoch, revision: 1 });
    await play(white, "d8h4");
    await shows(white, "wrongSide");

    const viewer = (await join("guest")).page;
    await shows(viewer, "2. g4 · Black to move");
    expect(await latest(viewer)).toEqual({ epoch, revision: 1 });
    await expect(panel(viewer).locator("button")).toHaveCount(0);
    // Reconnect the player whose access will be revoked. The other clients
    // need their remaining starts for the authority change and process loss.
    const count = await b.evaluate(() => {
      const game = (window as any).game;
      game.socket.close();
      return game.snapshots.length;
    });
    await expect.poll(() => b.evaluate(() => (window as any).game.snapshots.length), { timeout: 30_000 }).toBeGreaterThan(count);
    await shows(b, "2. g4 · Black to move");
    expect(await latest(b)).toEqual({ epoch, revision: 1 });
    await play(black, "d8h4");
    for (const page of [a, b, viewer]) {
      await shows(page, "Qh4# · Black wins");
      // The mover can render the accepted reply before the snapshot broadcast arrives.
      await expect.poll(() => latest(page)).toEqual({ epoch, revision: 2 });
    }

    const base = `/api/rooms/${roomId}`;
    const control = await privateHttp(fixture.origin, `${base}/session-control`, "GET", { "x-vrata-admin-token": fixture.adminToken });
    const removed = await privateHttp(fixture.origin, `${base}/participants/${member.session.participantId}/remove`,
      "POST", bearer(host.session.token), { expectedRevision: control.json<{ authorityRevision: number }>().authorityRevision });
    expect(removed.status).toBe(200);
    await expect.poll(() => b.evaluate(() => (window as any).game.socket.readyState)).toBe(WebSocket.CLOSED);
    const denied = await privateHttp(fixture.origin, pluginPath(roomId, "runtime?schemaVersion=2&publicInputs=1"), "GET", bearer(member.session.token));
    expect(denied.status).toBe(409);
    expect(denied.json<{ reason: string }>().reason).toBe("identity_recovery_required");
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

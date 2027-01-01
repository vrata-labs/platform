import { expect, type Browser, type BrowserContext, type Locator, type Page } from "playwright/test";
import { completeGuestEntry } from "./guest-entry";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { type buildClientExample, pluginPath } from "./plugin-author-scenarios";
import { act, uploadThroughUi } from "./plugin-author-ui";
import { prepareAssemblyRoom } from "./plugin-apps-scene";
import { type RoomPluginOrigin, enterPluginRoom } from "./room-plugin-fixture";

export async function observeTrainerParts(page: Page) {
  await page.addInitScript(() => {
    const tools = new EventTarget();
    (window as any).__THREE_DEVTOOLS__ = tools;
    tools.addEventListener("observe", e => {
      const scene = (e as CustomEvent).detail;
      if (scene.isScene) (window as any).partOffsets = () =>
        ["Bearing", "Shaft"].map(name => scene.getObjectByName(name)?.position.x);
    });
  });
}

function observe(roomId: string) {
  let active = false, requests = 0, messages = 0, sockets = 0;
  let renewals = 0;
  let participantId: string;
  const runtime = pluginPath(roomId, "runtime");
  // Measure the deadline actually accepted by the host, using its monotonic clock.
  const deadline = (page: Page) => page.evaluate(() => {
    const plugins = (window as any).__VRATA_DEBUG__?.plugins;
    return plugins?.running === 1 && plugins.remainingLeaseMs > 0 ? performance.now() + plugins.remainingLeaseMs : 0;
  });
  return {
    async prepare(context: BrowserContext, page: Page) {
      await observeTrainerParts(page);
      page.on("websocket", socket => {
        if (active) requests++;
        if (new URL(socket.url()).searchParams.get("roomId") !== roomId) return;
        sockets++;
        socket.on("framesent", ({ payload }) => {
          if (!active) return;
          try {
            const { type } = JSON.parse(payload.toString());
            if (["participant_update", "avatar_reliable_state", "avatar_pose_preview"].includes(type)) return;
          } catch { /* An unknown frame is not routine presence traffic. */ }
          messages++;
        });
      });
      context.on("request", request => {
        if (!active) return;
        const url = new URL(request.url());
        // Only the room's own polling, heartbeat and diagnostics can continue.
        if (url.origin === new URL(page.url()).origin) {
          const room = `/api/rooms/${roomId}`;
          if (request.method() === "GET") {
            if (url.pathname === runtime && url.search === "?schemaVersion=2&publicInputs=1") return;
            if (!url.search && [room + "/session-control", room + "/presence"].includes(url.pathname)) return;
          }
          if (request.method() === "PUT" && url.pathname === `${room}/presence/${participantId}` &&
              url.searchParams.size === 1 && url.searchParams.has("connection")) return;
          if (request.method() === "POST" && url.pathname === `${room}/diagnostics` && !url.search) {
            try { if (request.postDataJSON()?.participantId === participantId) return; }
            catch { /* Do not include an unexpected request body in the report. */ }
          }
        }
        requests++;
      });
      page.on("response", response => {
        if (active && response.status() === 200 && new URL(response.url()).pathname === runtime) renewals++;
      });
    },
    start(id: string) {
      expect(sockets).toBeGreaterThan(0);
      participantId = id;
      active = true;
    },
    async checkRenewal(page: Page) {
      const previousExpiry = await deadline(page);
      expect(previousExpiry).toBeGreaterThan(0);
      renewals = 0;
      await expect.poll(() => renewals ? deadline(page) : 0, { timeout: 15_000 }).toBeGreaterThan(previousExpiry + 100);
      expect({ requests, messages }).toEqual({ requests: 0, messages: 0 });
    },
    stop() { active = false; }
  };
}

export async function expectTrainerState(page: Page, count: number, feedback: string) {
  const panel = page.locator("#room-plugin-panels");
  await expect(panel).toContainText(`Installed: ${count}/2`, { timeout: 30_000 });
  await expect(panel).toContainText(feedback);
  await expect.poll(() => page.evaluate(() => (window as any).partOffsets?.())).toEqual([count >= 1 ? 0 : -1.4, count === 2 ? 0 : 1.4]);
}

export async function pickTrainerPart(page: Page, part: "bearing" | "shaft") {
  const close = page.locator("#meeting-panel-close");
  if (await close.isVisible()) await close.click();
  const canvas = page.locator("#scene > canvas").first();
  const box = (await canvas.boundingBox())!;
  // Aim at the rim of the ring or the end of the shaft, at eye height.
  const scale = box.height / (2 * 4 * Math.tan(35 * Math.PI / 180));
  await canvas.click({ position: { x: box.width / 2 + scale * (part === "bearing" ? -1 : 1.4), y: box.height / 2 } });
}

async function button(page: Page, name: string) {
  await openMeetingPanel(page, "room");
  await page.locator("#room-plugin-panels").getByRole("button", { name }).click();
}

export async function assignTrainerParts(entry: Locator) {
  for (const part of ["bearing", "shaft"]) {
    await entry.locator(`[data-resource="${part}"]`).selectOption({ label: `node:${part} · pick` });
    const move = `move${part[0].toUpperCase()}${part.slice(1)}`;
    await entry.locator(`[data-resource="${move}"]`).selectOption({ label: `node:${part} · position` });
  }
}

export async function runLocal(browser: Browser, fixture: RoomPluginOrigin,
  artifact: Awaited<ReturnType<typeof buildClientExample>>, cleanup: Array<() => Promise<unknown>>) {
  const roomId = await prepareAssemblyRoom(fixture, "assembly", cleanup);
  const first = observe(roomId), second = observe(roomId);
  const host = await enterPluginRoom(browser, fixture, roomId, "host", "Instructor", first.prepare);
  cleanup.unshift(() => host.context.close());
  const a = host.page;
  await uploadThroughUi(a, artifact);
  const entry = a.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
  for (const role of ["host", "member"]) await entry.locator(`[data-read-role="${role}"]`).check();
  await assignTrainerParts(entry);
  await entry.locator('[data-role="approval"]').check();
  await act(a, entry, "enable", "Behavior enabled");
  const learnerBrowser = await browser.browserType().launch();
  cleanup.unshift(() => learnerBrowser.close());
  const member = await enterPluginRoom(learnerBrowser, fixture, roomId, "member", "Learner", second.prepare);
  cleanup.unshift(() => member.context.close());
  const b = member.page;
  const initial = "Select a part to install.", next = "Select the next part.";
  await expectTrainerState(a, 0, initial);
  await expectTrainerState(b, 0, initial);
  first.start(host.session.participantId);
  second.start(member.session.participantId);
  await pickTrainerPart(a, "bearing");
  await expectTrainerState(a, 1, next);
  await pickTrainerPart(b, "shaft");
  await expectTrainerState(b, 0, "Wrong order");
  await button(b, "Hint");
  await expectTrainerState(b, 0, "Fit the bearing");
  await expectTrainerState(a, 1, next);
  await pickTrainerPart(b, "bearing");
  await expectTrainerState(b, 1, next);
  await pickTrainerPart(b, "shaft");
  await expectTrainerState(b, 2, "Assembly complete.");
  await expectTrainerState(a, 1, next);
  // Keep the completed assembly across a real lease refresh before resetting.
  // The full exercise and next attempt use more than ten SDK calls per burst.
  const completedAt = performance.now();
  await second.checkRenewal(b);
  await expect.poll(() => performance.now() - completedAt).toBeGreaterThanOrEqual(1000);
  await expectTrainerState(b, 2, "Assembly complete.");
  await button(b, "Reset assembly");
  await expectTrainerState(b, 0, initial);
  await expectTrainerState(a, 1, next);
  await pickTrainerPart(b, "bearing");
  await expectTrainerState(b, 1, next);
  await second.checkRenewal(b);
  second.stop();
  try { await b.reload(); } catch { throw new Error("trainer_reload_failed"); }
  await completeGuestEntry(b, "Learner");
  await expectTrainerState(b, 0, initial);
  await expectTrainerState(a, 1, next);
  await first.checkRenewal(a);
  first.stop();
}

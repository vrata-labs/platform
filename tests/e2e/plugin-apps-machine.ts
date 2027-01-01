import { expect, type Browser, type BrowserContext, type Page } from "playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { type buildClientExample } from "./plugin-author-scenarios";
import { act, uploadThroughUi } from "./plugin-author-ui";
import { prepareAssemblyRoom } from "./plugin-apps-scene";
import { type RoomPluginOrigin, enterPluginRoom } from "./room-plugin-fixture";


type Anchor = { anchorServerTimeMs: number; positionMs: number; speed: number };
type Frame = { time: number; angles: number[] };

function observe() {
  const commands: string[] = [];
  const snapshots = new Map<number, Anchor>();
  return {
    commands, snapshots,
    async prepare(context: BrowserContext, page: Page) {
      await context.addInitScript(() => {
        const tools = (window as any).__THREE_DEVTOOLS__ = new EventTarget();
        const probe = (window as any).machine = { scene: null as any, stride: 1 };
        tools.addEventListener("observe", e => {
          const scene = (e as CustomEvent).detail;
          if (scene.isScene) probe.scene = scene;
        });
        const raf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = callback => {
          let left = probe.stride;
          function tick(time: number) {
            if (--left > 0) raf(tick);
            else callback(time);
          }
          return raf(tick);
        };
      });
      page.on("websocket", socket => {
        socket.on("framesent", ({ payload }) => {
          if (typeof payload !== "string" || !payload.startsWith("{")) return;
          const frame = JSON.parse(payload);
          if (frame.type === "room_plugin" && frame.kind === "command") commands.push(frame.input.payload);
        });
        socket.on("framereceived", ({ payload }) => {
          if (typeof payload !== "string" || !payload.startsWith("{")) return;
          const frame = JSON.parse(payload);
          if (frame.type === "room_plugin" && (frame.status === "snapshot" || frame.status === "accepted")) {
            snapshots.set(frame.snapshot.revision, frame.snapshot.payload);
          }
        });
      });
    }
  };
}

const panel = (page: Page) => page.locator("#room-plugin-panels");
const shows = (page: Page, speed: number) => expect(panel(page)).toContainText(`Drive: ${speed}x`, { timeout: 30_000 });

// Sample local Z angles just before rendering, including static frames during pause.
async function record(page: Page, stride: number) {
  await page.evaluate(stride => {
    const probe = (window as any).machine;
    probe.stride = stride;
    const scene = probe.scene;
    const nodes = ["Shaft", "Bearing"].map(name => scene.getObjectByName(name));
    const original = scene.onBeforeRender;
    probe.frames = [];
    probe.maxDriveError = 0;
    scene.onBeforeRender = function (...args: unknown[]) {
      const angles = nodes.map(node => node.rotation.z * 180 / Math.PI);
      // Include transition frames, even those discarded before steady-state sampling.
      const error = angles[0] - 2 * angles[1];
      probe.maxDriveError = Math.max(probe.maxDriveError, Math.abs(error - 360 * Math.round(error / 360)));
      probe.frames.push({ time: performance.timeOrigin + performance.now(), angles });
      original.apply(this, args);
    };
  }, stride);
}

const delta = (degrees: number) => ((degrees % 360 + 540) % 360) - 180;
function anglesAt(frames: Frame[], time: number) {
  const i = frames.findIndex(frame => frame.time >= time);
  const first = frames[i - 1], last = frames[i];
  const fraction = (time - first.time) / (last.time - first.time);
  return first.angles.map((angle, j) => angle + fraction * delta(last.angles[j] - angle));
}

async function compare(a: Page, b: Page, anchor: Anchor) {
  const pages = [a, b];
  const reset = () => Promise.all(pages.map(page => page.evaluate(() => { (window as any).machine.frames = []; })));
  await reset();
  const samples = (page: Page): Promise<Frame[]> => page.evaluate(() => (window as any).machine.frames);
  if (!anchor.speed) {
    // Panel updates can precede the frame applying the paused pose.
    await Promise.all(pages.map(page => expect.poll(async () => {
      const frames = await samples(page);
      return frames.length >= 2 && frames.at(-1)!.angles.every((angle, i) => angle === frames.at(-2)!.angles[i]);
    }, { timeout: 15_000 }).toBe(true)));
    await reset();
  }
  await expect.poll(async () => {
    const frames = await samples(b);
    return frames.length >= 5 && frames.at(-1)!.time - frames[0].time > 1600;
  }, { timeout: 20_000 }).toBe(true);
  const [fast, slow] = await Promise.all(pages.map(samples));
  const start = Math.max(fast[0].time, slow[0].time);
  const end = Math.min(fast.at(-1)!.time, slow.at(-1)!.time);
  expect(end - start).toBeGreaterThan(1000);
  const count = (frames: Frame[]) => frames.filter(f => f.time >= start && f.time <= end).length;
  expect(count(fast)).toBeGreaterThan(count(slow));
  if (!anchor.speed) {
    for (const frames of [fast, slow]) {
      expect(frames.every(f => f.angles.every((angle, i) => angle === frames[0].angles[i]))).toBe(true);
    }
  }
  // Compare throughout the common interval, including both ends.
  for (const time of [start + 1, (start + end) / 2, end - 1]) {
    const shaft = (anchor.positionMs + (time - anchor.anchorServerTimeMs) * anchor.speed) * 360 / 60_000;
    const left = anglesAt(fast, time), right = anglesAt(slow, time);
    for (const [i, expected] of [shaft, shaft / 2].entries()) {
      expect(Math.abs(delta(left[i] - expected))).toBeLessThanOrEqual(1);
      expect(Math.abs(delta(right[i] - expected))).toBeLessThanOrEqual(1);
      expect(Math.abs(delta(left[i] - right[i]))).toBeLessThanOrEqual(1);
    }
  }
}

export async function installMachine(a: Page, artifact: Awaited<ReturnType<typeof buildClientExample>>, owner: "room" | "external" = "room") {
  const pkg = owner === "external" ? artifact.external : artifact;
  if (!pkg) throw Error("profile_missing_external_machine");
  await uploadThroughUi(a, pkg);
  const entry = a.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
  if (owner === "external") {
    const connection = entry.locator('[data-connection="drive"]');
    const option = connection.locator("option").filter({ hasText: /^anchor · v2 · read\/write · / });
    await expect(option).toHaveCount(1);
    await connection.selectOption({ label: await option.innerText() });
  }
  for (const role of ["host", "member", "guest"]) await entry.locator(`[data-read-role="${role}"]`).check();
  for (const role of ["host", "member"]) await entry.locator(`[data-command="mode"][data-command-role="${role}"]`).check();
  for (const part of ["shaft", "bearing"]) {
    await entry.locator(`[data-resource="${part}"]`).selectOption({ label: `node:${part} · clip` });
  }
  await entry.locator('[data-role="approval"]').check();
  await act(a, entry, "enable", "Behavior enabled");
  await shows(a, 0);
  await expect(panel(a).locator("button").filter({ hasText: /^Run$/ })).toBeEnabled();
}

export async function runMachine(browser: Browser, fixture: RoomPluginOrigin,
  artifact: Awaited<ReturnType<typeof buildClientExample>>, cleanup: Array<() => Promise<unknown>>) {
  const roomId = await prepareAssemblyRoom(fixture, "machine", cleanup);
  const driver = observe(), viewer = observe();
  const host = await enterPluginRoom(browser, fixture, roomId, "host", "Operator", driver.prepare);
  cleanup.unshift(() => host.context.close());
  const a = host.page;
  await installMachine(a, artifact);
  expect(await a.evaluate(() => ["Shaft", "Bearing"].map(name =>
    (window as any).machine.scene.getObjectByName(name).rotation.z))).toEqual([0, 0]);
  async function switchMode(name: string, speed: number) {
    await openMeetingPanel(a, "room");
    await panel(a).getByRole("button", { name, exact: true }).click();
    await shows(a, speed);
  }
  await switchMode("Run", 1);
  const second = await browser.browserType().launch();
  cleanup.unshift(() => second.close());
  const late = await enterPluginRoom(second, fixture, roomId, "member", "Late operator", async context => {
    await context.addInitScript(() => {
      const send = WebSocket.prototype.send;
      const clock = (window as any).clockGate = { held: true, probes: 0 };
      WebSocket.prototype.send = function (data) {
        if (clock.held && typeof data === "string" && data.startsWith("{") && JSON.parse(data).type === "room_clock") {
          clock.probes++;
          return;
        }
        send.call(this, data);
      };
    });
  });
  cleanup.unshift(() => late.context.close());
  await shows(late.page, 1);
  const pause = panel(late.page).locator("button").filter({ hasText: /^Pause$/ });
  await expect.poll(() => late.page.evaluate(() => (window as any).clockGate.probes)).toBeGreaterThan(0);
  await expect(pause).toBeDisabled();
  await late.page.evaluate(() => { (window as any).clockGate.held = false; });
  await expect(pause).toBeEnabled({ timeout: 15_000 });
  await late.context.close();
  const guest = await enterPluginRoom(second, fixture, roomId, "guest", "Observer", viewer.prepare);
  cleanup.unshift(() => guest.context.close());
  const b = guest.page;
  await shows(b, 1);
  await expect.poll(() => b.evaluate(() => (window as any).machine.scene.getObjectByName("Shaft").rotation.z),
    { timeout: 15_000 }).not.toBeCloseTo(0);
  await expect(panel(b).locator("button")).toHaveCount(0);
  expect([...viewer.snapshots.keys()]).toEqual([1]);
  await Promise.all([record(a, 1), record(b, 5)]);
  let previous = driver.snapshots.get(0)!;
  expect(previous).toMatchObject({ speed: 0, positionMs: 0 });
  for (const [index, [name, speed]] of ([["Run", 1], ["Fast", 2], ["Pause", 0], ["Run", 1]] as const).entries()) {
    if (index) {
      await switchMode(name, speed);
      await shows(b, speed);
      if (previous.speed === 0) {
        // Resume reacquires the clock. Wait for each rendered shaft to
        // leave the stationary pose before sampling the steady interval.
        for (const page of [a, b]) {
          await expect.poll(() => page.evaluate(() => {
            const { frames } = (window as any).machine;
            return frames.at(-1).angles[0] !== frames[0].angles[0];
          }), { timeout: 15_000 }).toBe(true);
        }
      }
    }
    const current = driver.snapshots.get(index + 1)!;
    expect(viewer.snapshots.get(index + 1)).toEqual(current);
    expect(current.speed).toBe(speed);
    expect(current.anchorServerTimeMs).toBeGreaterThan(previous.anchorServerTimeMs);
    expect(current.positionMs).toBe(previous.positionMs + (current.anchorServerTimeMs - previous.anchorServerTimeMs) * previous.speed);
    await compare(a, b, current);
    for (const page of [a, b]) {
      expect(await page.evaluate(() => (window as any).machine.maxDriveError)).toBeLessThan(0.001);
    }
    expect(driver.commands).toEqual(["run", "fast", "pause", "run"].slice(0, index + 1));
    expect(viewer.commands).toHaveLength(0);
    previous = current;
  }
  await openMeetingPanel(a, "room");
  const entry = a.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
  await act(a, entry, "disable", "Behavior disabled");
  await expect(entry.getByText(/new instance with fresh state/)).toBeVisible();
  await expect(entry.locator('[data-resource="shaft"]')).toBeDisabled();
  const approval = entry.locator('[data-role="approval"]');
  await expect(approval).not.toBeChecked();
  await approval.check();
  await act(a, entry, "enable", "Behavior enabled");
  await shows(a, 0);
  await shows(b, 0);
}

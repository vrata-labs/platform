import { expect, type Browser, type BrowserContext, type Page } from "playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { prepareAssemblyRoom } from "./plugin-apps-scene";
import { type buildClientExample } from "./plugin-author-scenarios";
import { act, uploadThroughUi } from "./plugin-author-ui";
import { type RoomPluginOrigin, enterPluginRoom } from "./room-plugin-fixture";

interface OwnerDiagnostics {
  reads: Array<{ generation: number; seq: number; referenceTimeMs: number; receivedAt: number }>;
  loseReply(): Promise<unknown>;
  inspect(): Promise<unknown>;
}

const panel = (page: Page) => page.locator("#room-plugin-panels");
const shows = (page: Page, count: number) => expect(panel(page)).toContainText(`Отметок: ${count}`, { timeout: 30_000 });
type Pose = { time: number; position: number[]; rotation: number[] };

async function observe(context: BrowserContext) {
  await context.addInitScript(() => {
    const tools = (window as any).__THREE_DEVTOOLS__ = new EventTarget();
    const probe = (window as any).probe = { scene: null as any, socket: null as WebSocket | null, subscription: null as any,
      reference: 0, samples: [] as number[], replies: [] as string[], snapshots: [] as number[], denied: [] as string[],
      keyLocks: [] as boolean[] };
    const recordLock = () => probe.keyLocks.push(!!document.querySelector('#room-plugin-panels button[aria-disabled="true"]'));
    tools.addEventListener("observe", e => {
      const scene = (e as CustomEvent).detail;
      if (scene.isScene) probe.scene = scene;
    });
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (typeof data === "string" && data.startsWith("{")) {
        const frame = JSON.parse(data);
        if (frame.type === "room_plugin" && frame.kind === "key") recordLock();
        if (frame.type === "room_plugin" && frame.kind === "subscribe") {
          probe.subscription = frame;
          if (probe.socket !== this) {
            probe.socket = this;
            this.addEventListener("message", ({ data }) => {
              if (typeof data !== "string" || !data.startsWith("{")) return;
              const reply = JSON.parse(data);
              if (reply.type !== "room_plugin") return;
              if (reply.status === "issued") recordLock();
              if (reply.status === "motion_snapshot") probe.reference = reply.referenceTimeMs;
              if (reply.status === "measurement") probe.samples.push(reply.measurement.seq);
              else probe.replies.push(reply.status);
              if (reply.status === "snapshot") probe.snapshots.push(reply.snapshot.revision);
              if (reply.status === "denied") probe.denied.push(reply.requestId);
            });
          }
        }
      }
      send.call(this, data);
    };
  });
}

async function compare(pages: Page[], reference: number) {
  await Promise.all(pages.map(page => page.evaluate(() => {
    const probe = (window as any).probe;
    const scene = probe.scene, node = scene.getObjectByName("Model");
    const original = scene.onBeforeRender;
    probe.frames = [];
    scene.onBeforeRender = function (...args: unknown[]) {
      probe.frames.push({ time: performance.timeOrigin + performance.now(),
        position: node.position.toArray(), rotation: node.quaternion.toArray() });
      original.apply(this, args);
    };
  })));
  await Promise.all(pages.map(page => expect.poll(() => page.evaluate(() => {
    const { frames } = (window as any).probe;
    return frames.length > 4 && frames.at(-1).time - frames[0].time > 1200;
  }), { timeout: 15_000 }).toBe(true)));
  const tracks: Pose[][] = await Promise.all(pages.map(page => page.evaluate(() => (window as any).probe.frames)));
  const start = Math.max(...tracks.map(track => track[0].time));
  const end = Math.min(...tracks.map(track => track.at(-1)!.time));
  expect(end - start).toBeGreaterThan(600);
  for (const time of [start + 100, end - 100]) {
    const seconds = (time - 100 - reference) / 1000;
    const halfYaw = seconds * Math.PI / 360;
    const expected = { position: [seconds * .02, 0, 0], rotation: [0, Math.sin(halfYaw), 0, Math.cos(halfYaw)] };
    const poses = tracks.map(track => {
      const index = track.findIndex(frame => frame.time >= time);
      const a = track[index - 1], b = track[index];
      expect(b.time - a.time).toBeLessThan(500);
      const fraction = (time - a.time) / (b.time - a.time);
      const mix = (left: number[], right: number[]) => left.map((v, i) => v + fraction * (right[i] - v));
      const rotation = mix(a.rotation, b.rotation);
      const norm = Math.hypot(...rotation);
      return { position: mix(a.position, b.position), rotation: rotation.map(v => v / norm) };
    });
    for (const pose of poses) {
      for (const other of [expected, ...poses]) {
        expect(Math.hypot(...pose.position.map((v, i) => v - other.position[i]))).toBeLessThanOrEqual(.01);
        const dot = pose.rotation.reduce((sum, v, i) => sum + v * other.rotation[i], 0);
        expect(2 * Math.acos(Math.min(1, Math.abs(dot))) * 180 / Math.PI).toBeLessThanOrEqual(1);
      }
    }
  }
}

export async function installExternal(host: Page, artifact: Awaited<ReturnType<typeof buildClientExample>>,
  allowMemberMark = false) {
  await uploadThroughUi(host, artifact);
  const entry = host.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
  async function install() {
    // The write acknowledgement can precede the refreshed, unbound form.
    await expect(entry.locator(".room-plugin-author-state")).toContainText("Not enabled in this room");
    await entry.locator('[data-resource="hull"]').selectOption({ label: "node:model · pose" });
    await expect(entry.locator('[data-role="approval"]')).toBeDisabled();
    const connection = entry.locator('[data-connection="navigation"]');
    const option = connection.locator("option").filter({ hasText: /^model · v2 · read\/write · / });
    await expect(option).toHaveCount(1);
    await connection.selectOption({ label: await option.innerText() });
    for (const role of ["guest", "member", "host"]) await entry.locator(`[data-read-role="${role}"]`).check();
    await entry.locator('[data-command="mark"][data-command-role="host"]').check();
    if (allowMemberMark) await entry.locator('[data-command="mark"][data-command-role="member"]').check();
    await expect(entry.locator('[data-read-role="host"]')).toBeChecked();
    await expect(entry.locator('[data-role="approval"]')).toBeEnabled();
    await entry.locator('[data-role="approval"]').check();
    await act(host, entry, "enable", "Behavior enabled");
    await shows(host, 0);
  }
  await install();
  return { entry, install };
}

export async function runExternal(browser: Browser, fixture: RoomPluginOrigin,
  artifact: Awaited<ReturnType<typeof buildClientExample>>, cleanup: Array<() => Promise<unknown>>,
  owner?: OwnerDiagnostics) {
  const roomId = await prepareAssemblyRoom(fixture, "motion", cleanup);
  async function join(role: "host" | "guest" | "member") {
    const user = await enterPluginRoom(browser, fixture, roomId, role, `Viewer ${role}`, observe);
    cleanup.unshift(() => user.context.close());
    return user.page;
  }
  const host = await join("host");
  const { entry, install } = await installExternal(host, artifact);
  const viewer = await join("member");
  await shows(viewer, 0);
  await expect(panel(viewer).locator("button")).toHaveCount(0);
  const attempt = await viewer.evaluate(() => {
    const { socket, subscription } = (window as any).probe;
    const requestId = crypto.randomUUID();
    socket.send(JSON.stringify({ ...subscription, kind: "command", requestId,
      input: { sdkApiVersion: 2, kind: "command", direction: "host->room", channel: subscription.channel,
        name: "mark", schemaVersion: 1, commandId: crypto.randomUUID(), epoch: 1, expectedRevision: 0, payload: Date.now() } }));
    return requestId;
  });
  await expect.poll(() => viewer.evaluate(() => (window as any).probe.denied)).toContain(attempt);
  await expect.poll(() => host.evaluate(() => (window as any).probe.scene.getObjectByName("Model").position.x),
    { timeout: 15_000 }).toBeGreaterThan(0);
  if (owner) expect(await owner.loseReply()).toMatchObject({ posts: 0, actions: 0 });
  async function mark() {
    await openMeetingPanel(host, "room");
    await panel(host).getByRole("button", { name: "Отметить позицию" }).click();
  }
  await mark();
  await shows(viewer, 1);
  expect(await host.evaluate(() => (window as any).probe.keyLocks)).toEqual([true, true]);
  await expect.poll(() => host.evaluate(() => (window as any).probe.replies)).toEqual(expect.arrayContaining(["unknown", "accepted"]));
  if (owner) expect(await owner.inspect()).toMatchObject({ posts: 1, actions: 1, recovered: 1 });
  const late = await join("guest");
  await shows(late, 1);
  expect(await late.evaluate(() => (window as any).probe.snapshots[0])).toBe(1);
  const pages = [host, viewer, late];
  for (const page of pages) {
    await expect(panel(page)).toContainText("Скорость: 0.02 м/с");
    await expect(panel(page)).toContainText("Глубина: 12 м");
    await expect.poll(() => page.evaluate(() => (window as any).probe.scene.getObjectByName("Model").position.x),
      { timeout: 15_000 }).toBeGreaterThan(0);
  }
  if (!owner) {
    await compare(pages, await host.evaluate(() => (window as any).probe.reference));
  } else {
    const first = owner.reads.length;
    await compare(pages, owner.reads[0].referenceTimeMs);
    const reads = owner.reads.slice(first, -1);
    expect(reads.length).toBeGreaterThan(4);
    const samples: number[][] = await Promise.all(pages.map(p => p.evaluate(() => (window as any).probe.samples)));
    const shared = reads.filter(r => samples.every(seqs => seqs.includes(r.seq)));
    expect(shared.length / reads.length).toBeGreaterThan(.8);
    // One 50 ms poll per channel, including when a tick repeats the latest sample.
    const elapsed = reads.at(-1)!.receivedAt - reads[0].receivedAt;
    expect(reads.length).toBeLessThanOrEqual(2 + elapsed / 48);
  }
  await mark();
  for (const page of pages) await shows(page, 2);
  if (owner) expect(await owner.inspect()).toMatchObject({ posts: 2, actions: 2 });
  const generation = await host.evaluate(() => (window as any).probe.subscription.generation);
  async function disable() {
    await act(host, entry, "disable", "Behavior disabled");
    for (const page of pages) {
      await expect(panel(page)).toBeEmpty({ timeout: 15_000 });
      await expect.poll(() => page.evaluate(() => (window as any).probe.scene.getObjectByName("Model").position.x)).toBe(-1);
    }
  }
  await disable();
  await act(host, entry, "unbind", "Behavior removed");
  await install();
  for (const page of pages) {
    await shows(page, 0);
    await expect.poll(() => page.evaluate(() => (window as any).probe.scene.getObjectByName("Model").position.x),
      { timeout: 15_000 }).toBeGreaterThan(0);
  }
  expect(await host.evaluate(() => (window as any).probe.subscription.generation)).toBeGreaterThan(generation);
  if (owner) expect(owner.reads.at(-1)!.generation).toBeGreaterThan(owner.reads[0].generation);
  await disable();
  const stopped = owner?.reads.length;
  await host.evaluate(() => new Promise(resolve => setTimeout(resolve, 500)));
  if (owner) expect(owner.reads).toHaveLength(stopped!);
  if (owner) expect(await owner.inspect()).toMatchObject({ posts: 2, actions: 2 });
}

import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from "playwright/test";
import { bearer, buildClientExample, inviteTokenFromLink, privateHttp } from "./plugin-author-scenarios";
import { installExternal } from "./plugin-apps-external";
import { installMachine } from "./plugin-apps-machine";
import { prepareAssemblyRoom } from "./plugin-apps-scene";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { enterPluginRoom, type RoomPluginOrigin } from "./room-plugin-fixture";
import { admitInvitation } from "./staging-identity";
import { withCleanup } from "./test-cleanup";
import { checkCadence, checkLateEntry, installCommandObserver, installOrdinaryObserver, installSubscriptionObserver,
  queueMetrics, recoverSlowMark, sampleCounts, startObservation, tick, waitForRevision } from "./plugin-profile-samples.mjs";

type Mode = "plain" | "anchor" | "external";
type Cleanup = Array<() => Promise<unknown>>;
const warmup = 10_000, duration = 60_000;

// Record only timing, revisions and displayed transforms. Never retain socket URLs or command bodies.
async function observe(context: BrowserContext) {
  await context.addInitScript(installOrdinaryObserver);
  await context.addInitScript(installSubscriptionObserver);
  await context.addInitScript(() => {
    const tools = (window as any).__THREE_DEVTOOLS__ = new EventTarget();
    const stats = (window as any).profile = {
      socket: null as WebSocket | null, subscription: null as any, revision: -1, reference: 0,
      samples: [] as number[][], frames: [] as number[][], unknown: 0, closed: false,
      scene: null as any, pinned: false, anchors: [] as { anchorServerTimeMs: number; positionMs: number; speed: number }[],
      firstSnapshot: 0, firstRoomState: 0, queue: null
    };
    tools.addEventListener("observe", e => {
      const scene = (e as CustomEvent).detail;
      if (scene.isScene) stats.scene = scene;
    });
    // Admission can precede the client's first send, especially without plugins.
    window.WebSocket = class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        const roomId = new URL(this.url).searchParams.get("roomId");
        if (roomId) {
          if (stats.pinned) stats.closed = true;
          stats.socket = this;
          stats.firstRoomState = 0;
          this.addEventListener("message", ({ data }) => {
            if (stats.socket !== this || typeof data !== "string" || !data.startsWith("{")) return;
            const reply = JSON.parse(data);
            if (reply.type === "room_state" && reply.room?.roomId === roomId) stats.firstRoomState ||= Date.now();
            if (reply.type === "profile_queue") stats.queue = reply;
            (window as any).ordinaryProfile.receive(reply);
            (window as any).commandProfile?.receive(reply);
            if (reply.type !== "room_plugin") return;
            if (reply.status === "unknown") stats.unknown++;
            if (!(window as any).subscriptionProfile.receive(reply)) return;
            if (reply.status === "snapshot") {
              stats.firstSnapshot ||= Date.now();
              stats.revision = reply.snapshot.revision;
              if (reply.channel === "machine") stats.anchors.push(reply.snapshot.payload);
            }
            if (reply.status === "motion_snapshot") stats.reference = reply.referenceTimeMs;
            if (reply.status === "measurement") stats.samples.push([Date.now(), reply.measurement.seq,
              reply.measurement.sampleTimeMs, new TextEncoder().encode(data).byteLength]);
          }, { capture: true });
        }
      }
    };
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (stats.socket === this && typeof data === "string" && data.startsWith("{")) {
        const frame = JSON.parse(data);
        if (frame.type === "room_plugin" && frame.kind === "subscribe") {
          stats.subscription = frame;
          (window as any).subscriptionProfile.subscribe(frame);
        }
        if (frame.type === "room_plugin" && frame.kind === "unsubscribe") {
          (window as any).subscriptionProfile.unsubscribe(frame);
        }
        (window as any).commandProfile?.send(frame);
      }
      send.call(this, data);
    };
  });
}

async function pinConnection(page: Page, mode: Mode) {
  await page.waitForFunction(() => (window as any).__VRATA_DEBUG__?.roomStateConnected &&
    (window as any).profile.socket?.readyState === WebSocket.OPEN, undefined, { timeout: 30_000 });
  await page.evaluate(startObservation, mode);
}

// A fifth real participant. Throttle consumption on its own connection only.
async function slowViewer(target: RoomPluginOrigin, roomId: string, host: Page, cleanup: Cleanup, mode: Mode) {
  const invite = await privateHttp(target.origin, `/api/rooms/${roomId}/invites`, "POST",
    { "x-vrata-admin-token": target.adminToken }, { role: mode === "external" ? "member" : "guest", expiresInSeconds: 600 });
  expect(invite.status).toBe(201);
  const guest = await admitInvitation(target.origin, roomId, inviteTokenFromLink(invite.json<{ inviteLink: string }>().inviteLink), "Slow viewer");
  const manifest = await privateHttp(target.origin, `/api/rooms/${roomId}/manifest`, "GET", bearer(guest.token));
  expect(manifest.status).toBe(200);
  const url = new URL(manifest.json<{ realtime: { roomStateUrl: string } }>().realtime.roomStateUrl);
  expect(url.protocol).toBe("wss:");
  url.searchParams.set("roomId", roomId);
  url.searchParams.set("participantId", guest.participantId);
  url.searchParams.set("accessToken", guest.token);
  const subscription = await host.evaluate(() => (window as any).profile.subscription);
  const { WebSocket } = createRequire(resolve("apps/room-state/package.json"))("ws");
  const socket = new WebSocket(url, { headers: { "x-vrata-slow-viewer": "1" } });
  const samples: number[][] = [];
  const targetStats: any = {};
  installSubscriptionObserver(targetStats);
  const observer = targetStats.subscriptionProfile;
  let ready = false, failed = false, reference = 0, rate = 0, queue, snapshot;
  cleanup.unshift(async () => { socket.terminate(); });
  socket.on("error", () => { failed = true; });
  socket.on("message", (data: Buffer) => {
    if (data[0] !== 123) return;
    const frame = JSON.parse(data.toString());
    if (frame.type === "profile_write_rate") rate = frame.bytesPerSecond;
    if (frame.type === "profile_queue") queue = frame;
    if (frame.type === "room_state" && !ready) {
      ready = true;
      if (subscription) {
        observer.subscribe(subscription);
        socket.send(JSON.stringify(subscription));
      }
    }
    if (!observer.receive(frame)) return;
    if (frame.status === "snapshot") snapshot = frame.snapshot;
    if (frame.status === "motion_snapshot") reference = frame.referenceTimeMs;
    if (frame.status === "measurement") {
      samples.push([Date.now(), frame.measurement.seq, frame.measurement.sampleTimeMs, data.length]);
    }
  });
  await expect.poll(() => ready && (!subscription || observer.revision >= 0), { timeout: 15_000 }).toBe(true);
  expect(rate).toBe(8192);
  let recoveryMs: number | null = null;
  if (mode === "external") {
    await expect.poll(() => samples.length, { timeout: 15_000 }).toBeGreaterThan(5);
    recoveryMs = await recoverSlowMark(socket, subscription, snapshot, samples);
    expect(recoveryMs).toBeGreaterThan(0);
    await waitForRevision(observer, 1, () => !failed && socket.readyState === WebSocket.OPEN);
    expect(snapshot).toMatchObject({ revision: 1, payload: { marks: 1 } });
    await expect.poll(() => host.evaluate(() => (window as any).profile.revision)).toBe(1);
  }
  return async (expected: number, end: number) => {
    await waitForRevision(observer, expected, () => !failed && socket.readyState === WebSocket.OPEN, end + 5000);
    socket.send(JSON.stringify({ type: "profile_queue" }));
    await expect.poll(() => !!queue).toBe(true);
    expect(!failed && socket.readyState === WebSocket.OPEN).toBe(true);
    expect(observer.lost).toBe(false);
    expect(observer.revision).toBe(expected);
    if (mode === "external") expect(snapshot).toMatchObject({ payload: { marks: expected } });
    return { samples, reference, queue, recoveryMs };
  };
}

function timing(values: number[]) {
  expect(values.length > 0 && values.every(Number.isFinite)).toBe(true);
  const sorted = values.toSorted((a, b) => a - b);
  return { n: values.length, p95: sorted[Math.ceil(values.length * .95) - 1], p99: sorted[Math.ceil(values.length * .99) - 1] };
}

async function clickControl(page: Page, name: string, deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw Error("profile_input_missed_slot");
  const button = page.locator("#room-plugin-panels").getByRole("button", { name, exact: true });
  // Check the actual hit target in the renderer, then send a trusted pointer
  // event. The lookup, layout checks and click share the same command slot.
  const point = await button.evaluate(async element => {
    element.scrollIntoView({ block: "nearest", behavior: "instant" });
    const before = element.getBoundingClientRect();
    await new Promise<number>(requestAnimationFrame);
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (!element.isConnected || element.matches(":disabled") || element.closest('[aria-disabled="true"]')
      || !rect.width || !rect.height || rect.x !== before.x || rect.y !== before.y
      || rect.width !== before.width || rect.height !== before.height
      || !element.contains(document.elementFromPoint(x, y))) throw Error("profile_control_not_actionable");
    return { x, y };
  }, undefined, { timeout: remaining });
  if (Date.now() >= deadline) throw Error("profile_input_missed_slot");
  await page.mouse.click(point.x, point.y);
  if (Date.now() >= deadline) throw Error("profile_input_missed_slot");
}

async function measure(browser: Browser, request: APIRequestContext, target: RoomPluginOrigin, mode: Mode, cleanup: Cleanup) {
  const roomId = await prepareAssemblyRoom(target, `profile-${mode}`, cleanup);
  const leader = await enterPluginRoom(browser, target, roomId, "host", "Leader", observe);
  cleanup.unshift(() => leader.context.close());
  const host = leader.page;
  await pinConnection(host, "plain");
  if (mode === "anchor") await installMachine(host, await buildClientExample(request, "machine"), "external");
  if (mode === "external") {
    await installExternal(host, await buildClientExample(request, "vodohod"), true);
    await expect.poll(() => host.evaluate(() => (window as any).profile.samples.length)).toBeGreaterThan(5);
  }
  async function join(name: string, admitAt?: number) {
    const viewer = await enterPluginRoom(browser, target, roomId, "guest", name, observe,
      admitAt ? async () => { await delay(Math.max(0, admitAt - Date.now())); } : undefined);
    cleanup.unshift(() => viewer.context.close());
    await pinConnection(viewer.page, mode);
    if (mode !== "plain") await expect.poll(() => viewer.page.evaluate(() => (window as any).profile.revision),
      { timeout: 15_000 }).toBeGreaterThanOrEqual(0);
    return viewer.page;
  }
  const viewers = [await join("First"), await join("Second")];
  const slow = await slowViewer(target, roomId, host, cleanup, mode);
  if (mode !== "plain") await openMeetingPanel(host, "room");
  await host.evaluate(installCommandObserver);
  const start = Date.now() + warmup;
  const end = start + duration;
  const admitAt = start + 30_000;
  const late = join("Late", admitAt);
  // The panel rejects synthetic DOM clicks. Keep trusted pointer input on
  // Playwright's side, independent of the ordinary room command timer.
  const controls = async () => {
    if (mode === "plain") return;
    for (let i = -10; i < 60; i++) {
      const at = start + i * 1000;
      await delay(Math.max(0, at - Date.now()));
      const name = mode === "external" ? "Отметить позицию" : i % 2 === 0 ? "Run" : "Fast";
      await clickControl(host, name, at + 1000);
    }
  };
  const actions = host.evaluate(async ({ start, warmup, end, participantId, expectedWarmup }) => {
    const stats = (window as any).profile;
    const profile = (window as any).commandProfile;
    const echoes = (window as any).ordinaryProfile;
    const { pending, ordinary } = echoes;
    const until = async (at: number) => {
      while (Date.now() < at) await new Promise(resolve => setTimeout(resolve, Math.max(1, at - Date.now())));
    };
    for (let i = -20; i < 120; i++) {
      const at = start + i * 500;
      await until(at);
      if (Date.now() - at >= 500 || stats.closed) throw Error("profile_cadence_or_connection_lost");
      if (!i) {
        if (!echoes.complete(start - warmup, start) ||
            profile.confirmed.filter((at: number) => at < start).length !== expectedWarmup) throw Error("profile_warmup_incomplete");
        ordinary.length = 0; echoes.confirmed.length = 0; stats.unknown = 0;
      }
      const updatedAt = new Date().toISOString();
      const muted = i % 2 === 0;
      pending.set(updatedAt, { participantId, muted, sent: performance.now() });
      stats.socket.send(JSON.stringify({ type: "avatar_reliable_state", reliableState: {
        participantId, avatarId: "profile", recipeVersion: 1, inputMode: "desktop",
        muted, seated: false, audioActive: false, updatedAt
      } }));
    }
    await until(end);
    if (!echoes.complete(start, end) || !profile.complete() || profile.confirmed.some((at: number) => at >= end)) {
      throw Error("profile_unmatched_command");
    }
    return { ordinary: ordinary as number[], commands: profile.commands.slice(expectedWarmup) as number[], unknown: stats.unknown as number,
      ordinarySent: profile.ordinarySent, pluginSent: profile.pluginSent,
      closed: stats.closed as boolean };
  }, { start, warmup, end, participantId: leader.session.participantId, expectedWarmup: mode === "plain" ? 0 : 10 });
  const [result, third, input] = await Promise.allSettled([actions, late, controls()]);
  if (input.status === "rejected") throw input.reason;
  if (result.status === "rejected") throw result.reason;
  if (third.status === "rejected") throw third.reason;
  const firstRoomState = await third.value.evaluate(() => (window as any).profile.firstRoomState);
  checkLateEntry(firstRoomState, admitAt);
  viewers.push(third.value);
  const { ordinary, commands, unknown, closed } = result.value;
  checkCadence(result.value.ordinarySent, start - warmup, end, 500);
  if (mode !== "plain") checkCadence(result.value.pluginSent, start - warmup, end, 1000);
  expect(closed).toBe(false);
  expect(unknown).toBe(0);
  expect(ordinary.length).toBe(120);
  expect(commands.length).toBe(mode === "plain" ? 0 : 60);
  const expected = mode === "plain" ? -1 : mode === "external" ? 71 : 70;
  const [slowView, queues] = await Promise.all([slow(expected, end), Promise.all([host, ...viewers].map(async page => {
    await page.evaluate(revision => {
      const { profile, subscriptionProfile } = window as any;
      if (profile.closed || subscriptionProfile.lost || subscriptionProfile.revision !== revision) {
        throw Error("profile_subscription_incomplete");
      }
      profile.socket.send(JSON.stringify({ type: "profile_queue" }));
    }, expected);
    await page.waitForFunction(() => !!(window as any).profile.queue, undefined, { timeout: 5000 });
    return page.evaluate(() => {
      const { profile, subscriptionProfile } = window as any;
      if (profile.closed || subscriptionProfile.lost) throw Error("profile_connection_lost");
      return profile.queue;
    });
  }))]);
  const queue = queueMetrics([...queues, slowView.queue], mode === "external");
  const slowCounts = mode === "external" ? sampleCounts(slowView.samples, slowView.reference, start, end) : null;
  if (slowCounts) {
    expect(slowCounts.samples).toBeGreaterThan(0);
    const leaderView = await host.evaluate(() => {
      const { samples, reference } = (window as any).profile;
      return { samples, reference };
    });
    expect(leaderView.reference).toBe(slowView.reference);
    expect(sampleCounts(leaderView.samples, leaderView.reference, start, end).samples).toBeGreaterThan(1);
  }
  const measurements = [];
  for (const page of viewers) {
    const view = await page.evaluate(() => {
      const { samples, frames, closed, revision, firstSnapshot, reference } = (window as any).profile;
      return { samples: samples as number[][], frames: frames as number[][], closed, revision, firstSnapshot, reference };
    });
    expect(view.closed).toBe(false);
    if (mode === "plain") continue;
    expect(view.revision).toBe(expected);
    const ages: number[] = [];
    let index = 0;
    for (let time = start; time < end; time += tick) {
      while (index < view.frames.length && view.frames[index][0] <= time) index++;
      if (time >= view.firstSnapshot) ages.push(index ? time - view.frames[index - 1][1] : duration);
    }
    // Admission starts at 30 s; loading the scene and subscribing take real time.
    // Charge every tick from the first snapshot, including stalls before rendering.
    expect(view.firstSnapshot).toBeGreaterThan(0);
    if (page === third.value) {
      expect(view.firstSnapshot).toBeGreaterThanOrEqual(admitAt);
      expect(view.firstSnapshot).toBeLessThanOrEqual(admitAt + 15_000);
    } else expect(ages.length).toBe(duration / tick);
    if (mode === "anchor") expect(new Set(view.frames.filter(frame => frame[0] >= start && frame[0] < end)
      .map(frame => frame[2])).size).toBeGreaterThan(2);
    const counts = mode === "external"
      ? sampleCounts(view.samples, view.reference, Math.max(start, view.firstSnapshot), end)
      : { samples: 0, gaps: 0 };
    if (mode === "external") {
      expect(view.reference).toBe(slowView.reference);
      expect(counts.samples).toBeGreaterThan(1);
    }
    measurements.push({ ageMs: timing(ages), ...counts });
  }
  const ordinaryMs = timing(ordinary);
  console.info("plugin-profile", JSON.stringify({ version: 11, mode, lateEntryMs: firstRoomState - start,
    slowBytesPerSecond: 8192, warmup, duration,
    ...queue, recoveryMs: slowView.recoveryMs, ordinaryMs, pluginMs: commands.length ? timing(commands) : null,
    unknown, slowSamples: slowCounts?.samples ?? 0, slowGaps: slowCounts?.gaps ?? 0, measurements }));
  for (const { ageMs } of measurements) {
    expect(ageMs.p99).toBeLessThanOrEqual(500);
    expect(ageMs.p95).toBeGreaterThanOrEqual(0);
  }
  return ordinaryMs.p95;
}

export async function runProfile(browser: Browser, request: APIRequestContext, target: RoomPluginOrigin) {
  // The functional suite's 100 ms pause starves the 50 ms display sampler.
  // Use the same frame budget for the baseline and both plugin modes.
  const profileTarget = { ...target, frameIntervalMs: 16 };
  let baseline = 0;
  for (const mode of ["plain", "anchor", "external"] as const) {
    const cleanup: Cleanup = [];
    const p95 = await withCleanup(() => measure(browser, request, profileTarget, mode, cleanup), () => cleanup);
    if (mode === "plain") baseline = p95;
    else expect(p95 - baseline).toBeLessThanOrEqual(50);
  }
}

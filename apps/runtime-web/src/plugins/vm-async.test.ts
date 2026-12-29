import test, { before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TestQuickJSWASMModule } from "quickjs-emscripten-core";
import { createPluginQuickJS } from "./quickjs-module.js";
import { PluginVm, type VmTurn } from "./vm.js";
import { PluginKernelClient, type KernelWorker } from "./kernel-client.js";
import type { KernelReply } from "./kernel-protocol.js";
import { SANDBOX_LIMITS } from "./limits.js";
import { sharedClient, type SharedMemory } from "./shared-client.js";
import { snapshotBatchDeadline, snapshotCapacity, snapshotDeadline, waitForSnapshotWindow } from "./kernel-protocol.js";
import { PLUGIN_SOCKET_VERSION } from "../room-state-client.js";
import type { RoomPluginRuntimeBinding } from "./runtime-dto.js";
import { resolvePlaybackSeconds, type PlaybackAnchor } from "../media/video-playback-clock.js";

let module: TestQuickJSWASMModule;
before(async () => {
  const bytes = await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")));
  module = new TestQuickJSWASMModule(await createPluginQuickJS(await WebAssembly.compile(Uint8Array.from(bytes))));
});
const response = (id: string, error?: string) => ({ sdkApiVersion: 1, requestId: id,
  ...(error ? { ok: false, error } : { ok: true, result: null }) });
const answer = (id: string, error?: string) => JSON.stringify([response(id, error)]);
function statusText(turn: VmTurn): string {
  const request = turn.requests[0]; assert.ok(request?.operation === "status.set"); return request.payload.text;
}

const machine = new URL("../../../../packages/room-plugin-sdk/examples/machine/", import.meta.url);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function timeline(h: { timers: Map<() => void, number>; advance(ms: number): void }, clock: { now: number }) {
  const origin = clock.now;
  return async (ms: number) => {
    const target = origin + ms;
    while (clock.now < target) {
      const next = Math.min(target, ...h.timers.values());
      const elapsed = next - clock.now;
      clock.now = next;
      h.advance(elapsed);
      await flush();
    }
  };
}

async function clipChannels(count: number, memory: SharedMemory, vm?: PluginVm,
  { costs, machineSource, workerDelay, brokerDelay, viewer, outcomeDelay, twoClips, motionOnly, asyncPanel, clipReplyMs = 20, innerDelay, panelReplyMs = 20 }: {
    motionOnly?: boolean;
    panelReplyMs?: number;
    innerDelay?: number;
    clipReplyMs?: number;
    asyncPanel?: boolean;
    twoClips?: boolean;
    outcomeDelay?: number;
    brokerDelay?: number; viewer?: boolean;
    costs?: number[][]; machineSource?: string; workerDelay?: (channel: string, revision: number) => number;
  } = {}) {
  const { channels } = JSON.parse(await readFile(new URL("manifest.json", machine), "utf8"));
  const shared = Array.from({ length: count }, (_, i) => ({ name: machineSource ? "machine" : `drive${i}`,
    commands: viewer ? [] : ["mode"], ...(motionOnly ? { motion: "shaft" } : {}) }));
  const tracks = motionOnly ? [] : machineSource ? ["shaft", "bearing"] : twoClips ? ["drive0a", "drive0b"] : ["drive0a", "drive0b", "drive1a", "drive1b"];
  const resources = tracks.map(name => ({ logicalName: name, hostResource: `node:${name}`,
    capability: "view.scene", access: "write", property: "clip", protocolVersion: 1 } as const));
  const binding: RoomPluginRuntimeBinding = {
    bindingId: "drive", generation: 1, bindingRevision: 1, pluginId: "training.machine", packageId: "example",
    version: "1.0.0", enabled: true, config: {}, approvedCapabilities: [], artifactSha256: "", contentUrl: "",
    client: { shared, ui: ["view.ui"], clientSha256: "", clientPartSha256: "",
      scene: { resources, manifestSha256: "", assetSha256: "" } }
  };
  vm?.init(machineSource ?? `export function init({sdk}) {
    const costs = ${JSON.stringify(costs)};
    for (const [i, {name}] of ${JSON.stringify(shared)}.entries()) sdk.shared.onSnapshot(name, async ({view, version}) => {
      const total = costs ? costs[i][version.revision] : 3;
      const calls = total < 2 ? [] : [sdk.scene.set(name + "a", "clip", view), sdk.scene.set(name + "b", "clip", view)];
      for (const track of ${JSON.stringify(tracks)}) {
        if (!track.startsWith(name) && calls.length < total - 1) calls.push(sdk.scene.set(track, "clip", view));
      }
      if (${!!asyncPanel}) {
        await Promise.all(calls);
        await sdk.ui.set("panel", [{kind:"text", name:"speed", label:name}]);
        return;
      }
      while (calls.length < total) calls.push(sdk.ui.set("panel", [{kind:"text", name:"speed", label:name}]));
      await Promise.all(calls);
    });
  }`, {}, 2, performance.timeOrigin + 5000, true, { pick: false, write: true, shared });
  const abort = new AbortController();
  const timers = new Map<() => void, number>();
  const sent: Record<string, unknown>[] = [], drawn: string[] = [];
  const starts: number[] = [];
  const guestStarts: number[] = [];
  const guestRequests: number[] = [];
  const brokerRequests: number[] = [];
  function dispatch() {
    brokerRequests.push(now);
    client.requestDispatched();
  }
  const dispatched: number[] = [];
  const panelLabels: string[] = [];
  const notices: string[] = [];
  let buttons: string[] = [];
  const writes: { at: number; name: string; anchor: PlaybackAnchor }[] = [];
  const windows: Array<number | undefined> = [];
  let pendingAcceptance: string | undefined;
  const wait = (ms: number) => new Promise<void>(resolve => timers.set(resolve, now + ms));
  let now = 60, stopped = false, receive!: (frame: Record<string, unknown>) => void;
  // For replay races start transport only at postMessage. Keep the kernel
  // operation open through the VM response, but not the scene frame ACK.
  const deliveries = new Map<number, (id: number) => void>();
  let guestIdle = Promise.resolve();
  const kernelQueue = innerDelay !== undefined;
  const reply = (data: KernelReply) => worker.onmessage?.({ data } as MessageEvent<KernelReply>);
  const worker: KernelWorker = {
    onmessage: null, onerror: null, onmessageerror: null, terminate() {},
    postMessage(command) {
      const wasmMemoryBytes = SANDBOX_LIMITS.wasmInitialMemoryBytes;
      if (command.type === "prepare") reply({ version: 1, type: "prepared", id: command.id, wasmMemoryBytes,
        startupTiming: { moduleAgeMs: 0, prepareMs: 0 } });
      if (command.type === "init") {
        const port = command.startPort!;
        port.onmessage = () => {
          port.close();
          reply({ version: 1, type: "result", id: command.id, result: { lifecycle: "fulfilled", requests: [],
            executionMs: 0, jobs: 0, wasmMemoryBytes, maxTurnExecutionMs: 0, turnCount: 1, requestCount: 0 } });
        };
        port.postMessage("start");
      }
      if (command.type === "event" && command.event.type === "shared.snapshot") {
        const { channel, version } = command.event;
        const start = deliveries.get(version.revision)!;
        deliveries.delete(version.revision);
        timers.set(() => start(command.id), now + workerDelay!(channel, version.revision) - innerDelay!);
      }
      if (command.type === "terminate") queueMicrotask(() => reply({ version: 1, type: "closed" }));
    }
  };
  const kernel = kernelQueue ? new PluginKernelClient(worker, [], undefined, { clock: () => now,
    async dispatch(request) {
      assert.equal(request.operation, "ui.set");
      panelLabels.push(request.payload.controls[0].label);
      if (request.payload.controls.some(c => c.name === "feedback")) notices.push(JSON.stringify(request.payload));
      buttons = request.payload.controls.filter(c => c.kind === "button").map(c => c.name);
      dispatched.push(now);
      dispatch();
      await wait(panelReplyMs);
      return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
    }
  }) : undefined;
  if (kernel) {
    await kernel.init(new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])), machineSource!, {}, 2,
      () => now + 5000, true, { pick: false, write: true, shared });
    abort.signal.addEventListener("abort", () => kernel.terminate());
  }
  const client = sharedClient({
    listen(fn) { receive = fn; }, send(frame) { sent.push({ ...frame }); return true; }
  }, binding, shared.map(({ name }) => ({ ...channels[0], name })), memory, abort.signal, () => now, {
    schedule(fn, delay) { timers.set(fn, now + delay); return fn; },
    cancel(handle) { timers.delete(handle as () => void); }
  }, () => true, async (event, window) => {
    if (event.type === "shared.outcome" && vm && event.status === "accepted" && starts.length > drawn.length) {
      // The kernel serializes the outcome behind its snapshot.
      pendingAcceptance = JSON.stringify(event);
    } else if (vm && machineSource && (event.type === "shared.conflict" || event.type === "shared.outcome")) {
      const notice = vm.event(JSON.stringify(event));
      if (notice.deferredPanel) client.deferOutcomePanel(event.channel);
      if (!notice.requests.length) return notice.lifecycle === "fulfilled";
      notices.push(JSON.stringify(notice.requests));
      if (outcomeDelay) assert.match(notices.at(-1)!, /Command busy/);
      guestRequests.push(now);
      if (outcomeDelay) await wait(outcomeDelay);
      dispatch();
      assert.equal(vm.respond(answer(notice.requests[0].requestId)).lifecycle, "fulfilled");
    }
    if (event.type === "shared.snapshot") {
      const key = `${event.channel}:${event.version.revision}`;
      const panelOnly = machineSource && drawn.at(-1) === key;
      if (!panelOnly) {
        windows.push(window?.keep);
        starts.push(now);
      }
      const delay = workerDelay?.(event.channel, event.version.revision);
      const delivery = kernel && new Promise<number>(resolve => deliveries.set(event.version.revision, resolve));
      const operation = kernel?.event(event, () => !abort.signal.aborted, window);
      void operation?.catch(() => { stopped = true; });
      const id = delivery && await delivery;
      let finishGuest: (() => void) | undefined;
      if (kernel) {
        const previous = guestIdle;
        guestIdle = new Promise(resolve => { finishGuest = resolve; });
        // The inner transport runs concurrently with the preceding SDK
        // reply. QuickJS itself must never run two callbacks at once.
        await Promise.all([previous, wait(innerDelay!)]);
      }
      if (!kernel && delay) await wait(delay);
      if (window) {
        const deadline = snapshotDeadline(guestRequests, window.keep);
        if (deadline > now) await waitForSnapshotWindow(deadline, () => now, wait);
      }
      if (!panelOnly) guestStarts.push(now);
      let batch = vm?.event(JSON.stringify(event), !!window, window?.panelReadyMs, window?.panelReplay);
      const redrawPanel = batch?.lifecycle === "fulfilled" && batch.requests.length === 1;
      let requests = 0, batches = 0;
      while (batch?.requests.length) {
        batches++;
        guestRequests.push(...batch.requests.map(() => now));
        if (kernel && redrawPanel) {
          requests++;
          break;
        }
        if (brokerDelay) await wait(brokerDelay);
        if (window) {
          const release = snapshotBatchDeadline(brokerRequests, requests, batch.requests.length, shared, now);
          const deadline = Math.max(window.notBeforeMs, release);
          if (deadline > now) await waitForSnapshotWindow(deadline, () => now, wait);
        }
        requests += batch.requests.length;
        const replies = batch.requests.map(r => {
          if (r.operation === "ui.set") {
            panelLabels.push(r.payload.controls[0].label);
            if (r.payload.controls.some(c => c.name === "feedback")) notices.push(JSON.stringify(r.payload));
            buttons = r.payload.controls.filter(c => c.kind === "button").map(c => c.name);
          }
          if (machineSource && r.operation === "scene.set" && r.payload.property === "clip" && typeof r.payload.value === "object")
            writes.push({ at: now, name: r.payload.name, anchor: r.payload.value });
          if (r.operation === "scene.setClipPair")
            for (const clip of r.payload) writes.push({ at: now, name: clip.name, anchor: clip.value });
          dispatched.push(now);
          dispatch();
          return response(r.requestId);
        });
        if (redrawPanel) break;
        if ((machineSource || asyncPanel) && ["scene.set", "scene.setClipPair"].includes(batch.requests[0].operation))
          if (clipReplyMs) await wait(clipReplyMs);
        if (kernel && batch.requests[0].operation === "ui.set") await wait(panelReplyMs);
        batch = vm!.respond(JSON.stringify(replies));
      }
      if (batch) {
        const index = shared.findIndex(s => s.name === event.channel);
        const view = event.view as { speed: number; positionMs: number };
        const initialStop = machineSource && !drawn.length && event.version.revision === 0 && !view.speed && !view.positionMs;
        const expected = costs?.[index][event.version.revision] ?? (machineSource ? initialStop || batch.deferredPanel ? 1 : 2 : 3);
        if (batch.deferredPanel && !requests) assert.ok(window?.panelReadyMs);
        else assert.equal(requests, panelOnly ? 1 : expected);
        assert.equal(batch.lifecycle, "fulfilled");
      }
      if (machineSource && !kernel) await wait(20);
      finishGuest?.();
      if (id && batch) {
        reply({ version: 1, type: "result", id, result: { ...batch, turnCount: redrawPanel ? 1 : batches + 1,
          ...(redrawPanel ? { redrawPanel: true } : {}),
          requestCount: requests, maxTurnExecutionMs: batch.executionMs } });
        await operation;
      }
      // The FIFO-only host consumes the full writable snapshot budget.
      client.snapshotProcessed(vm ? requests : snapshotCapacity(true, tracks.length + 1), batches, batch?.deferredPanel, window);
      if (vm && pendingAcceptance) {
        assert.equal(vm.event(pendingAcceptance).lifecycle, "fulfilled");
        pendingAcceptance = undefined;
      }
      if (vm && !kernel) await wait(20);
      if (kernel && panelOnly) await wait(40);
      client.acknowledge(event, batch ? batch.deliveredSnapshots ?? 0 : 1 << shared.findIndex(s => s.name === event.channel));
      if (!panelOnly && (requests || !batch?.deferredPanel)) drawn.push(key);
    }
    return true;
  }, () => { stopped = true; });
  const publish = (index: number, revision: number, speed = 1 + revision % 2, positionMs = 0, anchorServerTimeMs = now) => receive({ ...sent[index], version: PLUGIN_SOCKET_VERSION,
    status: "snapshot", snapshot: { sdkApiVersion: 2, kind: "snapshot", channel: shared[index].name,
      direction: "host->client", schemaVersion: 1, epoch: 1, revision,
      payload: { anchorServerTimeMs, positionMs, speed } } });
  client.subscribe();
  return { client, abort, shared, publish, timers, drawn, starts, guestStarts, guestRequests, dispatched, dispatch, brokerRequests, windows, writes, panelLabels, notices, sent, receive, stopped: () => stopped,
    buttons: () => buttons,
    advance(ms: number) {
      now += ms;
      for (const [fn, time] of timers) if (time <= now) { timers.delete(fn); fn(); }
    } };
}

test("motion without clips replays a deferred rejection without another snapshot", async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, { motionOnly: true, costs: [[1]], machineSource: `
    let label = "ready";
    export function init({sdk}) {
      sdk.shared.onSnapshot("machine", () => sdk.ui.set("panel", [{kind:"text", name:"status", label}]));
    }
    export function onEvent(event, {sdk}) {
      if (event.type === "shared.outcome" && sdk.shared.deferPanel()) label = event.status;
    }` });
  const at = timeline(h, clock);
  try {
    h.publish(0, 0);
    await flush();
    await at(100);
    assert.deepEqual(h.panelLabels, ["ready"]);
    const version = { epoch: 1, revision: 0 };
    const sending = h.client.send({ channel: "machine", name: "mode", version, value: "run" }, () => true, 5000);
    h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "issued", epoch: 1, commandId: "run", validForMs: 5000 });
    assert.ok(await sending);
    h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "rejected",
      personal: { sdkApiVersion: 2, kind: "commandOutcome", direction: "host->client", schemaVersion: 1,
        channel: "machine", name: "mode", commandId: "run", ...version, status: "rejected", reason: "rateLimited" } });
    await flush();
    await at(1600);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.panelLabels, ["ready", "rejected"]);
    assert.equal(h.sent.filter(frame => frame.kind === "command").length, 1);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

test("a snapshot with unchanged clips can defer its only panel request", async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, { costs: [[3, 3, 1]], machineSource: `
    export function init({sdk}) {
      sdk.shared.onSnapshot("machine", async ({view, version}) => {
        if (version.revision < 2) await Promise.all(["shaft", "bearing"].map(name => sdk.scene.set(name, "clip", view)));
        if (sdk.shared.deferPanel()) return;
        await sdk.ui.set("panel", [{kind:"text", name:"speed", label:String(version.revision)}]);
      });
    }` });
  const at = timeline(h, clock);
  try {
    for (const revision of [0, 1, 2]) {
      await at(revision * 300);
      h.publish(0, revision, revision ? 1 : 0, 0, 60);
    }
    await at(650);
    assert.deepEqual(h.panelLabels, ["0", "1"]);
    assert.equal(h.client.admitInput(), false);
    await at(655);
    const confirm = h.client.beginEdit();
    await at(1200);
    assert.deepEqual(h.panelLabels, ["0", "1", "2"]);
    if (confirm()) {
      const sending = h.client.send({ channel: "machine", name: "mode", version: { epoch: 1, revision: 2 }, value: "fast" }, () => true, 5000);
      h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "issued", epoch: 1, commandId: "edit", validForMs: 5000 });
      await sending;
    }
    assert.deepEqual(h.sent.map(frame => frame.kind), ["subscribe"]);
    assert.ok(h.client.beginEdit()());
    assert.equal(h.dispatched.length, 7);
    assert.equal(h.writes.length, 4);
    assert.equal(h.drawn.at(-1), "machine:2");
    assert.ok(h.client.admitInput());
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

test("machine: a late busy notice reaches the broker before the pause window is calculated", async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, {
    machineSource: await readFile(new URL("client.js", machine), "utf8"), outcomeDelay: 5
  });
  const at = timeline(h, clock);
  try {
    for (const revision of [0, 1, 2]) {
      await at(revision * 300);
      h.publish(0, revision);
      await flush();
    }
    await at(1500);
    assert.ok(h.client.admitInput());
    const action = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
      name: "fast", input: "controls", value: null, token: "1" }));
    const [command] = action.requests;
    assert.ok(command.operation === "shared.send");
    h.guestRequests.push(clock.now);
    h.dispatch();
    const sending = h.client.send(command.payload, () => true, 5000);
    h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "issued", epoch: 1, commandId: "fast", validForMs: 5000 });
    assert.ok(await sending);
    assert.equal(vm.respond(answer(command.requestId)).lifecycle, "fulfilled");
    await at(1599);
    h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "busy" });
    await at(1600);
    h.publish(0, 3, 0);
    await at(2250);
    // The clip pair at 600 ms expired; its panel, command and notice remain.
    assert.equal(h.windows[3], 3);
    assert.equal(h.dispatched[6], 60 + 1604);
    assert.equal(h.drawn.at(-1), "machine:3");
    assert.ok(h.client.admitInput());
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

async function sendMode(h: Awaited<ReturnType<typeof clipChannels>>, vm: PluginVm, now: number, name: string, delayKey = false) {
  assert.ok(h.buttons().includes(name), `${name} unavailable: ${h.buttons()}`);
  assert.ok(h.client.admitInput());
  const release = h.client.reserveInput();
  const [command] = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
    name, input: "controls", value: null, token: "1" })).requests;
  assert.ok(command.operation === "shared.send");
  h.guestRequests.push(now);
  h.dispatch();
  const sending = h.client.send(command.payload, () => true, 5000);
  if (!delayKey) h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "issued", epoch: 1, commandId: name, validForMs: 5000 });
  assert.ok(await sending);
  assert.equal(vm.respond(answer(command.requestId)).lifecycle, "fulfilled");
  release!();
  return async (revision: number, payload: PlaybackAnchor) => {
    const frame = { sdkApiVersion: 2, channel: "machine", direction: "host->client", schemaVersion: 1, epoch: 1, revision };
    h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "accepted",
      personal: { ...frame, kind: "commandOutcome", name: "mode", commandId: name, status: "accepted" },
      snapshot: { ...frame, kind: "snapshot", payload } });
    await flush();
  };
}

for (const mode of ["pause", "fast"])
test(`machine: the confirmed Run panel admits ${mode} through the shared queue`, async () => {
  const clock = { now: 60 };
  const origin = clock.now;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, {
    machineSource: await readFile(new URL("client.js", machine), "utf8"), workerDelay: () => 20
  });
  const at = timeline(h, clock);
  try {
    h.publish(0, 0, 0);
    await at(120);
    const run = await sendMode(h, vm, clock.now, "run");
    await at(260);
    await run(1, { anchorServerTimeMs: clock.now, positionMs: 0, speed: 1 });
    await at(750);
    assert.equal(h.panelLabels.at(-1), "Drive: 1x");
    const accept = await sendMode(h, vm, clock.now, mode);
    await at(800);
    const speed = mode === "pause" ? 0 : 2;
    await accept(2, { anchorServerTimeMs: clock.now, positionMs: 540, speed });
    await at(1000);
    assert.deepEqual(h.writes.slice(-2).map(w => [w.at - origin, w.anchor.speed]), [[820, speed], [820, speed / 2]]);
    assert.equal(h.brokerRequests.length, 7);
    await at(1500);
    assert.deepEqual(h.writes.map(w => w.anchor.speed), [1, 0.5, speed, speed / 2]);
    assert.equal(h.panelLabels.at(-1), `Drive: ${speed}x`);
    assert.ok(h.client.admitInput());
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const [times, pauseMs, viewerMs = pauseMs, own = []] of [
  // The initial stop costs only a panel, leaving room for both Fast and Pause.
  [[0, 100, 250, 1250], 1270], [[0, 400, 900, 1000], 1020],
  [[0, 480, 980, 1000], 1080], [[0, 480, 980, 1010], 1080],
  [[0, 480, 998, 1010], 1098], [[0, 500, 999, 1010], 1099],
  [[0, 500, 1020, 1030], 1120], [[0, 370, 1020, 1030], 1120],
  [[0, 500, 999, 1010], 1099, 1099, [1]], [[0, 500, 999, 1140], 1160, 1160, [3]],
  [[0, 500, 999, 1010], 1099, 1099, [1, 2]], [[0, 500, 999, 1140], 1160, 1160, [1, 3]]
] as const)
test(`machine: pause after ${times} ms uses the free budget for both roles, own revisions [${own}]`, async () => {
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  for (const viewer of [true, false]) {
    const clock = { now: 60 };
    const origin = clock.now;
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
    const h = await clipChannels(1, new Map(), vm, { machineSource, viewer, workerDelay: () => 20 });
    const at = timeline(h, clock);
    try {
      for (const [revision, time] of times.entries()) {
        const speed = [0, 1, 2, 0][revision];
        if (!viewer && own.some(index => index === revision)) {
          await at(time - 40);
          const name = ["pause", "run", "fast"][speed];
          const accept = await sendMode(h, vm, clock.now, name);
          await at(time);
          await accept(revision, { anchorServerTimeMs: clock.now, positionMs: 0, speed });
          continue;
        }
        await at(time);
        h.publish(0, revision, speed);
      }
      await at(2200);
      const pause = origin + (viewer ? viewerMs : pauseMs);
      assert.deepEqual(h.writes.slice(-2).map(w => w.at), [pause, pause]);
      assert.ok(h.dispatched.at(-1)! >= pause + 20);
      for (let i = 10; i < h.brokerRequests.length; i++) assert.ok(h.brokerRequests[i] - h.brokerRequests[i - 10] >= 1000);
      if (times[1] === 480) assert.deepEqual(h.drawn, ["machine:0", "machine:1", "machine:2", "machine:3"]);
      assert.equal(h.drawn.at(-1), "machine:3");
      assert.ok(h.client.admitInput());
      assert.equal(h.stopped(), false);
    } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

for (const [run, fast, pause, delay, scenario, expected] of [
  [240, 770, 900, 50, "remote", [4.74, 2.37]],
  [500, 650, 890, 20, "own", [3.78, 1.89]],
  [500, 650, 890, 20, "busy then remote", [3.78, 1.89]]
] as const)
test(`machine: Run and Fast followed by ${scenario} Pause with ${delay} ms Worker delay`, async () => {
  const room = await import(new URL("room.js", machine).href);
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  for (const viewer of [true, false]) {
    const clock = { now: 60 };
    const origin = clock.now;
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
    const h = await clipChannels(1, new Map(), vm, { machineSource, viewer, workerDelay: () => delay });
    const at = timeline(h, clock);
    try {
      let current = room.init({ hostTimeMs: origin });
      h.publish(0, 0, 0);
      for (const [index, [time, payload]] of ([[run, "run"], [fast, "fast"], [pause, "pause"]] as const).entries()) {
        await at(time - 40);
        const local = !viewer && (scenario !== "remote" || payload !== "pause");
        const accept = local ? await sendMode(h, vm, clock.now, payload) : undefined;
        const busy = local && scenario === "busy then remote" && payload === "pause";
        if (busy) {
          await at(time - 20);
          h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "busy" });
          await flush();
        }
        await at(time);
        current = room.decide(current.state, { payload }, { hostTimeMs: clock.now });
        assert.equal(current.status, "accepted");
        const view = current.publicView;
        if (accept && !busy) await accept(index + 1, view);
        else h.publish(0, index + 1, view.speed, view.positionMs, view.anchorServerTimeMs);
      }
      await at(1000);
      const pair = h.writes.slice(-2);
      assert.deepEqual(pair.map(w => +(resolvePlaybackSeconds(w.anchor, 60000, clock.now) * 6).toFixed(2)), expected);
      assert.deepEqual(pair.map(w => w.at - origin), [pause + delay, pause + delay]);
      assert.equal(h.sent.filter(f => f.kind === "command").length, viewer ? 0 : scenario === "remote" ? 2 : 3);
      await at(1800);
      if (!viewer && scenario === "busy then remote") assert.match(h.notices.at(-1)!, /Command busy/);
      assert.equal(h.panelLabels.at(-1), "Drive: 0x");
      assert.ok(h.client.admitInput());
      assert.equal(h.stopped(), false);
      for (let i = 10; i < h.brokerRequests.length; i++) assert.ok(h.brokerRequests[i] - h.brokerRequests[i - 10] >= 1000);
    } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("machine: the room bounds mode changes across operators without blocking a stop", async () => {
  const room = await import(new URL("room.js", machine).href);
  let { state } = room.init({ hostTimeMs: 0 });
  function change(payload: string, hostTimeMs: number, actor: string) {
    const result = room.decide(state, { payload }, { hostTimeMs, actor });
    if (result.status === "accepted") {
      state = result.state;
      assert.deepEqual(Object.keys(result.publicView).sort(), ["anchorServerTimeMs", "positionMs", "speed"]);
    }
    return result;
  }
  assert.equal(change("run", 500, "a").status, "accepted");
  assert.equal(change("fast", 650, "a").status, "accepted");
  assert.equal(change("run", 700, "b").reason, "rateLimited");
  assert.equal(change("pause", 800, "b").publicView.positionMs, 450);
  assert.equal(change("run", 1649, "a").reason, "rateLimited");
  assert.equal(change("run", 1650, "a").publicView.positionMs, 450);
  for (let i = 1; i <= 120; i++)
    assert.equal(change(i % 2 ? "fast" : "run", 1650 + i * 500, "b").status, "accepted");
});

for (const scenario of ["accepted", "refused", "conflict"])
test(`machine: a late operator applies another operator's Pause with the viewer, ${scenario}`, async () => {
  const conflict = scenario === "conflict";
  const room = await import(new URL("room.js", machine).href);
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  const { state } = room.init({ hostTimeMs: 0 });
  const running = room.decide(state, { payload: "run" }, { hostTimeMs: 0 });
  for (const viewer of [true, false]) {
    const origin = 1200;
    const clock = { now: 60 };
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
    const h = await clipChannels(1, new Map(), vm, { machineSource, viewer, workerDelay: () => 20 });
    const at = timeline(h, clock);
    try {
      h.publish(0, 1, 1, 0, 0);
      let current = running;
      for (const [index, [time, payload]] of ([[200, "fast"], [conflict ? 350 : 400, "run"], [700, "pause"]] as const).entries()) {
        if (scenario !== "accepted" && !viewer && payload === "pause") {
          await at(conflict ? 500 : 600);
          assert.ok(h.buttons().includes("pause"));
          if (h.client.admitInput()) {
            const release = h.client.reserveInput();
            const [notice] = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
              name: "pause", input: "controls", value: null, token: "1" })).requests;
            assert.ok(notice.operation === "ui.set");
            h.notices.push(JSON.stringify(notice.payload));
            h.guestRequests.push(clock.now);
            h.dispatch();
            assert.equal(vm.respond(answer(notice.requestId)).lifecycle, "fulfilled");
            release!();
          }
          assert.match(h.notices[0], /Command not sent/);
          if (conflict) {
            await at(540);
            h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "conflict",
              snapshot: { sdkApiVersion: 2, kind: "snapshot", channel: "machine", direction: "host->client",
                schemaVersion: 1, epoch: 1, revision: 3, payload: current.publicView } });
            await flush();
            assert.match(h.notices[1], /Command conflict/);
          }
        }
        const competing = conflict && payload === "run";
        await at(time - (competing ? 20 : 40));
        if (competing && !viewer) await sendMode(h, vm, clock.now, "pause");
        const accept = !viewer && !competing && payload !== "pause" ? await sendMode(h, vm, clock.now, payload) : undefined;
        await at(time);
        current = room.decide(current.state, { payload }, { hostTimeMs: origin + time });
        assert.equal(current.status, "accepted");
        const view = current.publicView;
        if (accept) await accept(index + 2, view);
        else h.publish(0, index + 2, view.speed, view.positionMs, view.anchorServerTimeMs);
      }
      await at(950);
      const degrees = h.writes.slice(-2).map(w => resolvePlaybackSeconds(w.anchor, 60000, origin + 950) * 6);
      assert.deepEqual(degrees.map(v => +v.toFixed(2)), conflict ? [12.3, 6.15] : [12.6, 6.3]);
      if (scenario !== "accepted" && !viewer) assert.equal(h.brokerRequests.length, 10);
      assert.deepEqual(h.writes.map(w => w.anchor.speed), [1, .5, 2, 1, 1, .5, 0, 0]);
      assert.deepEqual(h.writes.slice(-2).map(w => w.at - 60), [720, 720]);
      await at(1800);
      assert.equal(h.panelLabels.at(-1), "Drive: 0x");
      assert.ok(h.client.admitInput());
      assert.equal(h.stopped(), false);
      for (let i = 10; i < h.brokerRequests.length; i++) assert.ok(h.brokerRequests[i] - h.brokerRequests[i - 10] >= 1000);
    } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

const competingStop = { fast: 620, pause: 800, sample: 1000, stopped: 820, shaft: 19.08 };
for (const [scenario, action, delay, followUp] of [
  ["busy after repeat on changed panel", "repeat", 20, competingStop],
  ["busy on sent Pause after confirmed Run", "pause", 20, competingStop],
  ["busy on sent Pause without another snapshot", "pause", 20, null],
  ["busy before panel budget expires", "fast", 20, { fast: 920, pause: 950, sample: 1050, stopped: 1020, shaft: 25.68 }],
  ["panel budget expires in transit", "fast", 50, { fast: 1040, pause: 1155, sample: 1245, stopped: 1205, shaft: 27.42 }],
  ["panel budget expires awaiting clip reply", "fast", 50, { fast: 990, pause: 1105, sample: 1195, stopped: 1155, shaft: 27.12 }],
  ["Pause crosses both Workers during Fast panel replay", "fast", 50, { fast: 970, pause: 1065, sample: 1155, stopped: 1115, shaft: 26.76 }],
  ["Pause precedes a slow Fast panel reply", "fast", 50, { fast: 900, pause: 1055, sample: 1145, stopped: 1105, panelReplyMs: 50, shaft: 27.06 }],
  ["Pause arrives during Fast panel replay", "fast", 50, { fast: 970, pause: 1085, sample: 1175, stopped: 1135, shaft: 27 }],
  ["Pause arrives before Fast panel acknowledgement", "fast", 50, { fast: 970, pause: 1140, sample: 1230, stopped: 1190, shaft: 27.66 }],
  ["accepted after repeat without further snapshots", "repeat", 20, null]
] as const)
test(`machine: ${scenario}`, async () => {
  const extraRun = action !== "fast";
  const repeat = action === "repeat";
  const room = await import(new URL("room.js", machine).href);
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  for (const viewer of followUp ? [true, false] : [false]) {
    const clock = { now: 60 };
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
    const h = await clipChannels(1, new Map(), vm, { machineSource, viewer, workerDelay: () => delay, innerDelay: delay === 50 ? 40 : undefined,
      panelReplyMs: followUp && "panelReplyMs" in followUp ? followUp.panelReplyMs : undefined });
    const at = timeline(h, clock);
    try {
      let current = room.init({ hostTimeMs: 0 });
      function change(payload: string, hostTimeMs: number) {
        current = room.decide(current.state, { payload }, { hostTimeMs });
        assert.equal(current.status, "accepted");
        return current.publicView;
      }
      function publish(revision: number, view: PlaybackAnchor) {
        h.publish(0, revision, view.speed, view.positionMs, view.anchorServerTimeMs);
      }
      if (extraRun) {
        publish(1, change("run", 0));
        await at(100);
        publish(2, change("fast", 1100));
      } else publish(1, change("fast", 0));
      await at(260);
      const accept = !viewer && await sendMode(h, vm, clock.now, "run");
      await at(300);
      const run = change("run", 1800);
      const revision = extraRun ? 3 : 2;
      if (accept && !repeat) await accept(revision, run);
      else publish(revision, run);
      if (!viewer) {
        await at(460);
        if (repeat) {
          assert.ok(h.client.admitInput());
          const turn = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
            name: "pause", input: "controls", value: null, token: "1" }));
          assert.deepEqual(turn.requests, []);
          assert.equal(turn.lifecycle, "fulfilled");
        } else await sendMode(h, vm, clock.now, action);
        await at(500);
        if (!followUp && repeat && accept) {
          await accept(3, run);
          await at(1500);
          assert.match(h.notices.at(-1)!, /Command not sent/);
          assert.equal(h.sent.filter(f => f.kind === "command").length, 1);
          assert.equal(h.stopped(), false);
          continue;
        }
        h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "busy" });
        await flush();
        if (action === "pause") {
          assert.deepEqual(h.sent.filter(f => f.kind === "command").map(f => (f.input as { payload: string }).payload),
            ["run", "pause"]);
          assert.equal(h.notices.length, 0);
        }
      }
      if (!followUp) {
        await at(1600);
        assert.equal(h.writes.length, 6);
        assert.match(h.notices.at(-1)!, /Command busy/);
        assert.ok(h.client.admitInput());
        assert.equal(h.stopped(), false);
        continue;
      }
      const { fast, pause, sample, stopped, shaft } = followUp;
      await at(fast);
      publish(revision + 1, change("fast", fast + 1500));
      await at(pause);
      publish(revision + 2, change("pause", pause + 1500));
      await at(sample);
      const pair = h.writes.slice(-2);
      assert.deepEqual(pair.map(w => +(resolvePlaybackSeconds(w.anchor, 60000, sample + 1500) * 6).toFixed(2)),
        [shaft, shaft / 2]);
      assert.deepEqual(pair.map(w => w.at - 60), [stopped, stopped]);
      await at(1800);
      if (!viewer) assert.match(h.notices.at(-1)!, /Command busy/);
      assert.equal(h.sent.filter(f => f.kind === "command").length, viewer ? 0 : repeat ? 1 : 2);
      assert.equal(h.panelLabels.at(-1), "Drive: 0x");
      assert.ok(h.client.admitInput());
      assert.equal(h.stopped(), false);
      for (let i = 10; i < h.brokerRequests.length; i++) assert.ok(h.brokerRequests[i] - h.brokerRequests[i - 10] >= 1000);
    } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("machine: accepted after the Run snapshot releases the panel reserve without another revision", async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, {
    machineSource: await readFile(new URL("client.js", machine), "utf8"), workerDelay: () => 20
  });
  const at = timeline(h, clock);
  try {
    h.publish(0, 1, 1, 0, 0);
    await at(160);
    const fast = await sendMode(h, vm, clock.now, "fast");
    await at(200);
    await fast(2, { anchorServerTimeMs: 1200, positionMs: 1200, speed: 2 });
    await at(360);
    const run = await sendMode(h, vm, clock.now, "run");
    await at(400);
    h.publish(0, 3, 1, 1600, 1400);
    await at(550);
    assert.equal(h.panelLabels.at(-1), "Drive: 2x");
    await run(3, { anchorServerTimeMs: 1400, positionMs: 1600, speed: 1 });
    await at(750);
    assert.equal(h.panelLabels.at(-1), "Drive: 1x");
    assert.ok(h.client.admitInput());
    await at(1500);
    assert.equal(h.brokerRequests.length, 8);
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const earlyRefusal of [false, true])
test(`machine: ${earlyRefusal ? "rateLimited before Fast" : "a delayed key and a conflicting Pause"} leaves room for the competing stop`, async () => {
  const room = await import(new URL("room.js", machine).href);
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  for (const viewer of [true, false]) {
    const clock = { now: 60 };
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
    const h = await clipChannels(1, new Map(), vm, { machineSource, viewer, workerDelay: () => 20 });
    const at = timeline(h, clock);
    try {
      let current = room.init({ hostTimeMs: 0 });
      const changes = [[0, 0, "run"], [100, 1100, "fast"], [220, earlyRefusal ? 1600 : 1700, "run"],
        [earlyRefusal ? 720 : 620, 2100, "fast"], [earlyRefusal ? 850 : 800, earlyRefusal ? 2230 : 2280, "pause"]] as const;
      for (const [i, [time, hostTimeMs, payload]] of changes.entries()) {
        if (!viewer && i === 3) {
          await at(340);
          await sendMode(h, vm, clock.now, earlyRefusal ? "fast" : "pause", !earlyRefusal);
          if (earlyRefusal) {
            await at(430);
            assert.ok(h.client.admitInput());
            const repeat = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
              name: "fast", input: "controls", value: null, token: "1" }));
            assert.deepEqual(repeat.requests, []);
            assert.equal(repeat.lifecycle, "fulfilled");
            await at(500);
            const rejected = room.decide(current.state, { payload: "fast" }, { hostTimeMs: 1960 });
            assert.equal(rejected.reason, "rateLimited");
            h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "rejected",
              personal: { sdkApiVersion: 2, kind: "commandOutcome", direction: "host->client", schemaVersion: 1,
                channel: "machine", name: "mode", commandId: "fast", epoch: 1, revision: 3, ...rejected } });
            await flush();
          }
        }
        if (!viewer && time === 800) {
          await at(640);
          h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "issued", epoch: 1,
            commandId: "pause", validForMs: 5000 });
          await at(710);
          assert.ok(h.buttons().includes("pause"));
          assert.equal(h.client.admitInput(), false);
          await at(750);
          h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "conflict",
            snapshot: { sdkApiVersion: 2, kind: "snapshot", channel: "machine", direction: "host->client",
              schemaVersion: 1, epoch: 1, revision: 4, payload: current.publicView } });
          await flush();
        }
        await at(time);
        current = room.decide(current.state, { payload }, { hostTimeMs });
        assert.equal(current.status, "accepted");
        h.publish(0, i + 1, current.publicView.speed, current.publicView.positionMs, hostTimeMs);
      }
      await at(1000);
      const pair = h.writes.slice(-2);
      assert.deepEqual(pair.map(w => +(resolvePlaybackSeconds(w.anchor, 60000, earlyRefusal ? 2400 : 2500) * 6).toFixed(2)),
        earlyRefusal ? [17.16, 8.58] : [18.36, 9.18]);
      assert.deepEqual(pair.map(w => w.at - 60), earlyRefusal ? [870, 870] : [820, 820]);
      await at(1800);
      assert.equal(h.panelLabels.at(-1), "Drive: 0x");
      if (!viewer) {
        assert.match(h.notices.at(-1)!, /Drive: 0x/);
        assert.match(h.notices.at(-1)!, earlyRefusal ? /Command rejected/ : /Command conflict/);
      }
      assert.equal(h.sent.filter(f => f.kind === "command").length, viewer ? 0 : 1);
      assert.equal(h.stopped(), false);
    } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("machine: a repeated Run leaves room for rateLimited and a competing stop after late entry", async () => {
  const room = await import(new URL("room.js", machine).href);
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  for (const ownRun of [true, false]) {
    const clock = { now: 60 };
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
    const h = await clipChannels(1, new Map(), vm, { machineSource, workerDelay: () => 20 });
    const at = timeline(h, clock);
    try {
      const fast = room.decide(room.init({ hostTimeMs: 0 }).state, { payload: "fast" }, { hostTimeMs: 0 });
      h.publish(0, 1, 2, 0, 0);
      await at(160);
      const accept = ownRun && await sendMode(h, vm, clock.now, "run");
      await at(200);
      const run = room.decide(fast.state, { payload: "run" }, { hostTimeMs: 1400 });
      if (accept) await accept(2, run.publicView);
      else h.publish(0, 2, 1, run.publicView.positionMs, 1400);
      await at(400);
      const next = room.decide(run.state, { payload: "fast" }, { hostTimeMs: 1600 });
      h.publish(0, 3, 2, next.publicView.positionMs, 1600);
      for (const time of [500, 570]) {
        await at(time);
        if (!ownRun && time === 500) {
          await sendMode(h, vm, clock.now, "run");
          continue;
        }
        assert.ok(h.client.admitInput());
        const turn = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
          name: "run", input: "controls", value: null, token: "1" }));
        if (time === 570) { assert.deepEqual(turn.requests, []); continue; }
        assert.match(JSON.stringify(turn.requests), /Command not sent/);
        h.guestRequests.push(clock.now);
        h.dispatch();
        assert.equal(vm.respond(answer(turn.requests[0].requestId)).lifecycle, "fulfilled");
      }
      await at(625);
      if (!ownRun) {
        const rejected = room.decide(next.state, { payload: "run" }, { hostTimeMs: 1825 });
        assert.equal(rejected.reason, "rateLimited");
        h.receive({ ...h.sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "rejected",
          personal: { sdkApiVersion: 2, kind: "commandOutcome", direction: "host->client", schemaVersion: 1,
            channel: "machine", name: "mode", commandId: "run", epoch: 1, revision: 3, ...rejected } });
        await flush();
        assert.match(h.notices[0], /Command rejected/);
      }
      await at(700);
      const stop = room.decide(next.state, { payload: "pause" }, { hostTimeMs: 1900 });
      h.publish(0, 4, 0, stop.publicView.positionMs, 1900);
      await at(950);
      assert.deepEqual(h.writes.slice(-2).map(w => [w.at - 60, resolvePlaybackSeconds(w.anchor, 60000, 2150) * 6]),
        [[720, 21.6], [720, 10.8]]);
      assert.equal(h.sent.filter(f => f.kind === "command").length, 1);
      assert.equal(h.stopped(), false);
    } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("machine: both roles apply the room pause on the same drive timeline across irregular bursts", async () => {
  const room = await import(new URL("room.js", machine).href);
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  const bursts: { times: number[]; sample: number; join?: number; clipReplyMs?: number; ownRun?: boolean; twoOperators?: boolean; running?: boolean; positions?: number[] }[] = [
    { times: [0, 300, 600], sample: 900 },
    { times: [0, 300, 600], sample: 900, clipReplyMs: 0 },
    { times: [0, 300, 600, 750], sample: 1000, join: 400 },
    { times: [0, 300, 600, 750], sample: 1000, ownRun: true },
    { times: [0, 400, 600, 750], sample: 1000, ownRun: true },
    { times: [0, 500, 600, 750], sample: 1000, ownRun: true },
    { times: [0, 500, 650, 800], sample: 1000, join: 530, twoOperators: true },
    { times: [0, 500, 650], sample: 1000, join: 530, twoOperators: true, running: true },
    // Keep the original over-budget transport fixtures independently of room admission.
    { times: [0, 500, 800, 950, 1030], sample: 1300, positions: [0, 0, 600, 750, 910] },
    { times: [0, 200, 400, 600, 800, 950], sample: 1200, positions: [0, 0, 200, 600, 800, 1100] }
  ];
  for (const run of [100, 370, 480, 650]) for (const fast of [980, 1020, 1100]) for (const gap of [10, 79, 80, 110])
    bursts.push({ times: [0, run, fast, fast + gap], sample: 1300 });
  for (const { times, sample, join, clipReplyMs, ownRun, twoOperators, running, positions } of bursts) {
    const modes = running ? ["run", "fast"] : ["run", "fast", "run", "fast", "pause"].slice(1 - times.length);
    const angles: number[][] = [];
    for (const role of twoOperators ? ["viewer", "operator", "late", ...running ? [] : ["waiting"]] : ["viewer", "operator"]) {
      const viewer = role === "viewer";
      const clock = { now: 60 };
      const origin = clock.now;
      const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
      const h = await clipChannels(1, new Map(), vm, { machineSource, viewer, clipReplyMs, workerDelay: () => 20 });
      const at = timeline(h, clock);
      try {
        let { state, publicView: view } = room.init({ hostTimeMs: origin });
        for (const [revision, time] of times.entries()) {
          if (role === "waiting" && revision === 3) {
            await at(745);
            const admitted = sendMode(h, vm, clock.now, "pause", true);
            assert.ok(await Promise.race([admitted, flush()]), "key wait blocked the gesture");
          }
          const local = role === "waiting" ? revision === 1
            : twoOperators ? (role === "late" ? revision === 3 : role === "operator" && [1, 2].includes(revision))
            : ownRun && !viewer && revision === 1;
          if (local) await at(time - 40);
          const accept = local ? await sendMode(h, vm, clock.now, modes[revision - 1]) : undefined;
          await at(time);
          if (revision) {
            const payload = modes[revision - 1];
            if (positions) view = { anchorServerTimeMs: clock.now, positionMs: positions[revision],
              speed: payload === "pause" ? 0 : payload === "run" ? 1 : 2 };
            else ({ state, publicView: view } = room.decide(state, { payload }, { hostTimeMs: clock.now }));
          }
          if ((twoOperators ? role === "late" : viewer) && join && time < join) {
            if (times[revision + 1] < join) continue;
            await at(join);
          }
          if (accept) await accept(revision, view);
          else h.publish(0, revision, view.speed, view.positionMs, view.anchorServerTimeMs);
        }
        await at(sample);
        const pair = h.writes.slice(-2);
        const pauseAt = origin + times.at(-1)!;
        // Check the queued bursts separately from the 10 ms gaps, where the
        // preceding snapshot was already in transit before Pause arrived.
        if (times.length >= 5) assert.ok(h.writes.every(w => w.at < pauseAt || w.anchor.speed === 0),
          `${times}: stale write after Pause`);
        if (join || ownRun) assert.equal(pair[0].at, pauseAt + 20);
        if (ownRun || twoOperators) {
          assert.deepEqual(h.writes.slice(0, 4).map(w => w.anchor.speed), [1, 0.5, 2, 1]);
          if (twoOperators) {
            const fast = h.writes.slice(2, 4);
            assert.deepEqual(fast.map(w => w.at - origin), [670, 670]);
            for (const [i, write] of fast.entries()) {
              const angle = resolvePlaybackSeconds(write.anchor, 60000, origin + 750) * 360 / 60;
              assert.ok(Math.abs(angle - [2.1, 1.05][i]) < 1e-6);
            }
          }
        }
        assert.deepEqual(pair.map(w => w.name), ["shaft", "bearing"]);
        assert.equal(pair[0].at, pair[1].at);
        const degrees = pair.map(({ anchor }) => resolvePlaybackSeconds(anchor, 60000, clock.now) * 360 / 60);
        if (twoOperators) {
          const expected = running ? [5.1, 2.55] : [2.7, 1.35];
          degrees.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < 1e-6, `${role}: ${degrees}`));
        } else if (times.length === 3) {
          assert.ok(Math.abs(degrees[0] - 3.6) <= 1 && Math.abs(degrees[1] - 1.8) <= 1, `viewer=${viewer}: ${degrees}`);
          assert.equal(pair[0].at, origin + 620);
        }
        assert.deepEqual(pair.map(w => w.anchor.speed), [view.speed, view.speed / 2], `${times}: viewer=${viewer}`);
        assert.deepEqual(pair.map(w => w.anchor.positionMs), [view.positionMs, view.positionMs / 2]);
        angles.push(degrees);
        if (role === "waiting") {
          await at(1100);
          const key = h.sent.at(-1)!;
          assert.equal(key.kind, "key");
          h.receive({ ...key, version: PLUGIN_SOCKET_VERSION, status: "issued", epoch: 1, commandId: "pause", validForMs: 5000 });
          await flush();
          assert.equal((h.sent.at(-1)?.input as { expectedRevision: number }).expectedRevision, 2);
          assert.equal(h.sent.filter(f => f.kind === "command").length, 2);
        }
        await at(2300);
        assert.equal(h.drawn.at(-1), `machine:${modes.length}`);
        if (times.length === 3 && !running) assert.equal(h.brokerRequests.length, 5);
        assert.ok(h.client.admitInput());
        assert.equal(h.stopped(), false);
        for (let i = 10; i < h.brokerRequests.length; i++) assert.ok(h.brokerRequests[i] - h.brokerRequests[i - 10] >= 1000);
      } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
    }
    for (const i of [0, 1]) {
      const values = angles.map(pair => pair[i]);
      assert.ok(Math.max(...values) - Math.min(...values) <= 1, `${times}: ${angles}`);
    }
  }
});

for (const [initialDelay, gaps, clipReplyMs, warmupMs = 0] of [
  [20, [500], 20], [21, [500], 20], [20, [500, 499], 20], [20, [500, 499], 0.5],
  [20, [500, 498], 0.5], [20, [500, 497], 0.5, 23], [20, [499, 497, 497, 499], 20, 24]
] as const)
test(`machine: Fast and Pause every 500 ms keep both drives current for a minute, first delivery ${initialDelay} ms, gaps ${gaps} ms, clip reply ${clipReplyMs} ms`, async () => {
  const arrivals = [0];
  for (let i = 0; i < 119; i++) arrivals.push(arrivals[i] + gaps[i % gaps.length]);
  const early = Math.max(...gaps.map((_, i) => 1000 - gaps[i] - gaps[(i + 1) % gaps.length]));
  const machineSource = await readFile(new URL("client.js", machine), "utf8");
  for (const role of ["viewer", "idle", "operator"]) {
    const viewer = role === "viewer";
    const clock = { now: 60 };
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
    const h = await clipChannels(1, new Map(), vm, { machineSource, viewer, clipReplyMs,
      workerDelay: (_, revision) => revision ? 20 : initialDelay });
    const at = timeline(h, clock);
    try {
      for (let i = 0; i < 120; i++) {
        const pause = role === "operator" && i % 2 === 1;
        if (pause) {
          await at(arrivals[i] - 10);
          assert.ok(h.client.admitInput());
          const release = h.client.reserveInput();
          const action = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
            name: "pause", input: "controls", value: null, token: "1" }));
          const [command] = action.requests;
          assert.ok(command.operation === "shared.send");
          h.guestRequests.push(clock.now);
          h.dispatch();
          await at(arrivals[i]);
          h.publish(0, i, 0);
          await at(arrivals[i] + 10);
          assert.equal(vm.respond(answer(command.requestId)).lifecycle, "fulfilled");
          assert.equal(vm.event(JSON.stringify({ sdkApiVersion: 2, type: "shared.outcome", channel: "machine",
            version: { epoch: 1, revision: i - 1 }, name: "mode", status: "accepted", reason: null, value: null })).lifecycle, "fulfilled");
          release!();
          continue;
        }
        await at(arrivals[i]);
        h.publish(0, i, i % 2 ? 0 : 2);
      }
      await at(60000);
      assert.equal(h.drawn.length, 120, role);
      assert.equal(h.dispatched.length, 240);
      assert.equal(h.writes.length, 240);
      for (let i = 10; i < h.brokerRequests.length; i++) assert.ok(h.brokerRequests[i] - h.brokerRequests[i - 10] >= 1000);
      for (let i = 0; i < 120; i++) {
        const start = 60 + arrivals[i] + (role === "operator" && i % 2 ? 10 : 0);
        const [shaft, panel] = h.dispatched.slice(i * 2, i * 2 + 2);
        // The first short period may wait for a slot. Its writes can
        // delay the panel one period later, but the wait must not recur.
        const maxDelay = initialDelay + (i === 2 && warmupMs ? warmupMs : early > 1 ? early + 1 : 0);
        assert.ok(shaft >= start + 20 && shaft <= start + maxDelay, `${role}:${i} delay ${shaft - start}`);
        assert.deepEqual(h.writes.slice(i * 2, i * 2 + 2).map(w => w.at), [shaft, shaft]);
        const panelSlack = (i === 4 ? warmupMs : 0) + (clipReplyMs < early ? early : 0);
        assert.ok(panel >= shaft + clipReplyMs && panel <= shaft + clipReplyMs + panelSlack, `${role}:${i} panel ${panel - shaft}`);
      }
      assert.equal(h.stopped(), false);
    } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

for (const gap of [100, 499, 500])
test(`four clips: a ${gap} ms gap does not shift later four-call snapshots`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, { costs: [Array(60).fill(4)], workerDelay: () => 20 });
  const at = timeline(h, clock);
  try {
    const expected = [];
    for (let i = 0; i < 60; i++) {
      await at(i ? (i - 1) * 1000 + gap : 0);
      expected.push(i === 1 && gap < 500 ? 60 + 1040 : clock.now + 20);
      h.publish(0, i);
    }
    await at(61000);
    assert.equal(h.drawn.length, 60);
    assert.deepEqual(h.guestStarts, expected);
    assert.deepEqual(h.dispatched, expected.flatMap(time => Array(4).fill(time)));
    assert.ok(h.client.admitInput());
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const [first, second] of [[3, 4], [2, 6]])
test(`clip channels: alternating ${first}+${8-first} and ${second}+${8-second} keep input available over 60 periods`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const a = Array.from({ length: 60 }, (_, i) => i % 2 ? second : first);
  const costs = [a, a.map(cost => 8 - cost)];
  const h = await clipChannels(2, new Map(), vm, { costs, workerDelay: () => 20 });
  const at = timeline(h, clock);
  try {
    let available = 0;
    for (let i = 0; i < 60; i++) {
      await at(i * 1000);
      h.publish(0, i);
      h.publish(1, i);
      await at(i * 1000 + 500);
      if (h.client.admitInput()) available++;
    }
    await at(65000);
    assert.deepEqual([h.drawn.length, available], [120, 60]);
    for (let i = 0; i < 60; i++) assert.ok(h.dispatched[i * 8 + 7] <= 60 + i * 1000 + 100);
    assert.equal(h.dispatched.length, 480);
    for (let i = 10; i < h.dispatched.length; i++) assert.ok(h.dispatched[i] - h.dispatched[i - 10] >= 1000);
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const [cost, offset, ...periods] of [
  [3, 0, 1000], [3, 1, 1001], [3, 500, 1000], [3, 500, 999, 1001],
  [4, 0, 1000], [4, 1, 1000], [4, 100, 1000]
])
test(`clip channels: bounded latency over 60 pairs with cost ${cost}, offset ${offset} and periods ${periods}`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(2, new Map(), vm, { workerDelay: () => 20, brokerDelay: offset === 500 ? 20 : 0,
    costs: [Array(60).fill(cost), Array(60).fill(cost)] });
  const at = timeline(h, clock);
  try {
    let time = 0;
    for (let revision = 0; revision < 60; revision++) {
      await at(time);
      h.publish(0, revision);
      if (offset === 500) {
        await at(time + 61);
        assert.equal(h.drawn.at(-1), `drive0:${revision}`);
      }
      if (offset) await at(time + offset);
      h.publish(1, revision);
      await at(time + offset + (offset === 500 ? 61 : 100));
      assert.deepEqual(h.drawn.slice(-2), [`drive0:${revision}`, `drive1:${revision}`]);
      if (cost === 4) await at(time + 500);
      assert.ok(h.client.admitInput());
      time += periods[revision % periods.length];
    }
    assert.equal(h.drawn.length, 120);
    assert.equal(h.dispatched.length, 120 * cost);
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const clipReplyMs of [20, 40])
test(`four clips: panel after ${clipReplyMs} ms does not delay the next period`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, { workerDelay: () => 20, asyncPanel: true,
    costs: [Array(60).fill(5)], clipReplyMs });
  const at = timeline(h, clock);
  try {
    for (let revision = 0; revision < 60; revision++) {
      await at(revision * 1000);
      const clipsAt = clock.now + 20;
      h.publish(0, revision);
      await at(revision * 1000 + 500);
      assert.deepEqual(h.dispatched.slice(revision * 5), [...Array(4).fill(clipsAt), clipsAt + clipReplyMs]);
      assert.equal(h.drawn[revision], `drive0:${revision}`);
      assert.ok(h.client.admitInput());
    }
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const firstGap of [60, 1000]) test(`machine: no accumulated delay over 60 mode changes after a ${firstGap} ms gap`, async () => {
  let now = 60;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
  const h = await clipChannels(1, new Map(), vm, {
    machineSource: await readFile(new URL("client.js", machine), "utf8"), workerDelay: () => 20
  });
  const advance = async (ms: number) => { now += ms; h.advance(ms); await flush(); };
  try {
    h.publish(0, 0);
    for (let step = 0; step < 3; step++) await advance(20);
    // The early update waits for the first frame; later ones have a free slot.
    if (firstGap === 60) h.publish(0, 1);
    await advance(20);
    assert.equal(h.drawn[0], "machine:0");
    if (firstGap === 1000) await advance(920);
    for (let i = 1; i < 60; i++) {
      const early = i === 1 && firstGap === 60;
      if (!early) h.publish(0, i);
      assert.equal(h.starts[i], now);
      // Worker delivery, clip replies, panel acknowledgement, scene frame.
      for (let step = 0; step < 4; step++) await advance(20);
      assert.equal(h.drawn[i], `machine:${i}`);
      assert.ok(h.client.admitInput());
      await advance(early ? 900 : 920);
    }
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const [second, regular] of [[300, 310], [300, 600], [100, 1000]])
test(`machine: a burst at 0, ${second}, ${regular} ms does not shift the subsequent regular stream`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, {
    machineSource: await readFile(new URL("client.js", machine), "utf8"), workerDelay: () => 20
  });
  const at = timeline(h, clock);
  try {
    for (let revision = 0; revision < 60; revision++) {
      const time = revision < 2 ? revision * second : regular + (revision - 2) * 1000;
      await at(time);
      h.publish(0, revision);
      if (revision >= 4) assert.equal(h.starts[revision], clock.now);
      // The third snapshot may arrive before the second frame is visible.
      if (revision === 1 && regular < time + 80) continue;
      const burstLimit = regular < second + 80 ? 900 : 600;
      await at(time + (revision === 2 || revision === 3 ? burstLimit : 80));
      assert.equal(h.drawn[revision], `machine:${revision}`);
      if (revision >= 4) assert.equal(h.guestStarts[revision], 60 + time + 20);
      assert.ok(h.client.admitInput());
    }
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const [offset, cost, asyncPanel] of [
  [499, 3, false], [500, 3, false], [499, 4, false], [500, 4, false], [500, 3, true]
] as const)
test(`clip channels: staggered drives keep input available at ${offset} ms, cost=${cost}, asyncPanel=${asyncPanel}`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(2, new Map(), vm, { workerDelay: () => 20, asyncPanel,
    costs: [Array(60).fill(cost), Array(60).fill(cost)] });
  const at = timeline(h, clock);
  try {
    for (let i = 0; i < 120; i++) {
      const time = i ? offset + (i - 1) * 500 : 0;
      await at(time);
      h.publish(i % 2, Math.floor(i / 2));
      if (offset === 500) assert.equal(h.starts[i], clock.now);
      const frameDelay = asyncPanel ? 60 : 40;
      await at(time + (offset === 500 ? frameDelay : 61));
      if (offset === 500) assert.equal(h.dispatched[i * cost], 60 + time + 20);
      if (asyncPanel) assert.equal(h.dispatched[i * cost + 2], 60 + time + 40);
      assert.equal(h.drawn[i], `drive${i % 2}:${Math.floor(i / 2)}`);
      if (i) assert.ok(h.client.admitInput());
    }
    assert.equal(h.stopped(), false);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const costs of [[4, 3, 8], [4, 3, 3, 8]]) test(`clip channels: ${costs} respect the SDK window with a faster Worker`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, {
    costs: [costs], workerDelay: (_, revision) => revision ? 5 : 25
  });
  const at = timeline(h, clock);
  try {
    for (const revision of costs.keys()) {
      await at(revision * 1000);
      h.publish(0, revision);
    }
    await at((costs.length - 1) * 1000 + 50);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.drawn, costs.map((_, i) => `drive0:${i}`));
    assert.equal(h.guestStarts[1] - h.guestStarts[0], 1000);
    assert.equal(h.dispatched.at(-8)! - h.dispatched.at(-9)!, 1000);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

test("clip channels: a partial wait protects the next larger batch", async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(1, new Map(), vm, { twoClips: true, costs: [[3, 3, 3, 8]], workerDelay: () => 20 });
  const at = timeline(h, clock);
  try {
    for (const [revision, time] of [0, 100, 900, 1950].entries()) {
      await at(time);
      h.publish(0, revision);
    }
    await at(2100);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.drawn, ["drive0:0", "drive0:1", "drive0:2", "drive0:3"]);
    assert.equal(h.dispatched.at(-8)! - h.dispatched.at(-9)!, 1000);
    assert.ok(h.client.admitInput());
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const [length, fifth] of [[5, 2940], [5, 2980], [6, 2980], [9, 2980], [17, 2980]])
test(`clip channels: actual cost of snapshot ${length} after partial waits, fifth at ${fifth} ms`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const costs = Array<number>(length).fill(3);
  costs[length - 1] = 8;
  const h = await clipChannels(1, new Map(), vm, { twoClips: true, costs: [costs],
    workerDelay: (_, revision) => revision >= 5 && revision === length - 1 ? 5 : 20 });
  const at = timeline(h, clock);
  try {
    const times = costs.map((_, i) => [0, 100, 900, 1950][i] ?? fifth + (i - 4) * 1000);
    for (const [revision, time] of times.entries()) {
      await at(time);
      h.publish(0, revision);
    }
    await at(times.at(-1)! + 100);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.drawn, costs.map((_, i) => `drive0:${i}`));
    assert.equal(h.dispatched.length, 3 * (length - 1) + 8);
    const ready = Math.max(h.guestStarts.at(-1)!, h.dispatched.at(-9)! + 1000);
    assert.deepEqual(h.dispatched.slice(-8), Array(8).fill(ready));
    for (let i = 10; i < h.dispatched.length; i++) assert.ok(h.dispatched[i] - h.dispatched[i - 10] >= 1000);
    assert.ok(h.client.admitInput());
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

test("clip channels: alternating drives recover after a burst without carrying the wait between channels", async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(2, new Map(), vm, { workerDelay: () => 20 });
  const at = timeline(h, clock);
  try {
    h.publish(0, 0);
    await at(100);
    h.publish(1, 0);
    for (let i = 0; i < 60; i++) {
      const time = 700 + i * 1000;
      await at(time);
      h.publish(i % 2, 1 + Math.floor(i / 2));
      await at(time + 500);
      assert.ok(h.client.admitInput(), `input blocked at update ${i}`);
      assert.equal(h.drawn.length, i + 3);
    }
    assert.equal(h.stopped(), false);
    assert.equal(h.guestStarts.at(-1), 60 + 59700 + 20);
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const initial of [[4, 3], [8, 8]])
test(`clip channels: switching back to A respects the SDK window of B after ${initial} calls`, async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(2, new Map(), vm, { costs: [[initial[0], 8], [initial[1], 3]], workerDelay: () => 20 });
  const at = timeline(h, clock);
  try {
    for (const [time, channel, revision] of [[0, 0, 0], [100, 1, 0], [1200, 1, 1], [2300, 0, 1]]) {
      await at(time);
      h.publish(channel, revision);
    }
    await at(3100);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.drawn, ["drive0:0", "drive1:0", "drive1:1", "drive0:1"]);
    assert.ok(h.dispatched.at(-8)! - h.dispatched.at(-9)! >= 1000);
    assert.ok(h.client.admitInput());
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const [count, viewer, twoClips = false, cost = 4] of [
  [1, false], [1, false, false, 5], [2, false], [1, true], [1, false, true]
] as const)
test(`clip channels: consecutive waits with ${count} drives, viewer=${viewer}, clips=${twoClips ? 2 : 4}, cost=${cost}`, async () => {
  let now = 60;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
  // On a channel switch the first pair must actually exhaust the budget.
  const h = await clipChannels(count, new Map(), vm, { viewer, twoClips,
    costs: viewer || twoClips ? [[6, 3, 3, 8]] : count === 1 ? [[cost, cost, 3, 8]] : [[8, 3], [8, 8]] });
  const frames = Array.from({ length: 4 }, (_, i) => [i % count, Math.floor(i / count)] as const);
  const at = async (ms: number) => {
    const elapsed = 60 + ms - now;
    now += elapsed;
    h.advance(elapsed);
    await flush();
  };
  try {
    h.publish(...frames[0]);
    await at(20);
    await at(100);
    h.publish(...frames[1]);
    await at(1000);
    await at(1020);
    await at(1200);
    h.publish(...frames[2]);
    await at(2000);
    await at(2020);
    await at(2300);
    h.publish(...frames[3]);
    await at(3000);
    await at(3020);
    assert.equal(h.stopped(), false);
    const third = viewer || twoClips || (count === 1 && cost === 4) ? 1260 : 2060;
    assert.deepEqual(h.guestStarts, [60, 1060, third, 2360]);
    assert.deepEqual([...new Set(h.dispatched)], [60, 1060, third, Math.max(2360, third + 1000)]);
    assert.deepEqual(h.drawn, frames.map(([drive, revision]) => `drive${drive}:${revision}`));
    assert.ok(h.client.admitInput());
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

for (const initial of [6, 4]) test(`clip channels: deferral keeps ${initial}, 4 and 7 calls in separate SDK windows`, async () => {
  let now = 60;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
  const h = await clipChannels(1, new Map(), vm, { costs: [[initial, 4, 7]] });
  const advance = async (ms: number) => { now += ms; h.advance(ms); await flush(); };
  try {
    h.publish(0, 0);
    await advance(20);
    await advance(280);
    h.publish(0, 1);
    await advance(700);
    await advance(20);
    assert.deepEqual(h.drawn, ["drive0:0", "drive0:1"]);
    await advance(380);
    h.publish(0, 2);
    await flush();
    assert.equal(h.stopped(), false);
    assert.equal(h.client.admitInput(), false);
    await advance(600);
    await advance(20);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.drawn, ["drive0:0", "drive0:1", "drive0:2"]);
    assert.ok(h.client.admitInput());
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

test("clip channels: a faster Worker must still have room for all tracks and the panel", async () => {
  let now = 60;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
  const h = await clipChannels(2, new Map(), vm, {
    costs: [[3, 5], [3]], workerDelay: (_, revision) => revision ? 5 : 25
  });
  const advance = async (ms: number) => { now += ms; h.advance(ms); await flush(); };
  try {
    for (const index of [0, 1]) {
      h.publish(index, 0);
      await advance(25);
      await advance(20);
      await advance(455);
    }
    h.publish(0, 1);
    await advance(5);
    assert.equal(h.stopped(), false);
    assert.equal(h.client.admitInput(), false);
    await advance(20);
    await advance(5);
    await advance(20);
    assert.deepEqual(h.drawn, ["drive0:0", "drive1:0", "drive0:1"]);
    assert.ok(h.client.admitInput());
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

test("clip channels: replacing A ahead of older B preserves separate SDK windows", async () => {
  const clock = { now: 60 };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => clock.now });
  const h = await clipChannels(3, new Map(), vm, {
    // Keep A1 queued behind three full windows until A2 replaces it.
    costs: [[8, 1, 3], [8, 8], [8]],
    workerDelay: (channel, revision) => channel === "drive0" && revision === 2 ? 20 : 0
  });
  const at = timeline(h, clock);
  try {
    for (const [time, channel, revision] of [[0, 0, 0], [100, 1, 0], [200, 2, 0], [1250, 0, 1], [1300, 1, 1], [2400, 0, 2]]) {
      await at(time);
      h.publish(channel, revision);
    }
    await at(4019);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.drawn, ["drive0:0", "drive1:0", "drive2:0", "drive0:2"]);
    await at(4040);
    assert.equal(h.stopped(), false);
    assert.deepEqual(h.drawn, ["drive0:0", "drive1:0", "drive2:0", "drive0:2", "drive1:1"]);
    assert.ok(h.client.admitInput());
  } finally { h.abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
});

test("clip channels: reconcile before drawing and keep FIFO order across revisions", async () => {
  const version = { epoch: 1, revision: 0 };
  const memory: SharedMemory = new Map([["drive5", { pending: { version, name: "mode", commandId: "lost", deadline: 5000 } }]]);
  const { client, abort, shared, publish, timers, drawn, sent, receive, stopped, advance } = await clipChannels(6, memory);
  try {
    shared.forEach((_, i) => publish(i, 0));
    publish(0, 1);
    await flush();
    assert.deepEqual(drawn, ["drive0:0"]);
    assert.equal(sent[6]?.kind, "outcome");
    assert.equal(sent[6]?.commandId, "lost");
    receive({ ...sent[6], version: PLUGIN_SOCKET_VERSION, status: "rejected", personal: {
      sdkApiVersion: 2, kind: "commandOutcome", channel: "drive5", name: "mode", direction: "host->client",
      schemaVersion: 1, ...version, commandId: "lost", status: "rejected", reason: "unchanged" } });
    await flush();
    assert.equal(memory.get("drive5")?.pending, undefined);
    for (let i = 1; i <= 6; i++) {
      assert.equal(client.admitInput(), false);
      publish(0, i + 1);
      assert.equal(timers.size, 1);
      advance(1025);
      await flush();
    }
    assert.deepEqual(drawn, [...shared.map(ref => `${ref.name}:0`), "drive0:7"]);
    assert.equal(client.admitInput(), true);
    assert.equal(stopped(), false);
  } finally { abort.abort(); }
  assert.equal(timers.size, 0);
});

test("machine: a fresh VM restores a paused revision and resets both tracks after motion", async () => {
  const source = await readFile(new URL("client.js", machine), "utf8");
  for (const positionMs of [0, 61500]) {
    let now = 0;
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
    try {
      vm.init(source, {}, 2, performance.timeOrigin + 5000, true,
        { pick: false, write: true, shared: [{ name: "machine", commands: [] }] });
      function draw(epoch: number, revision: number, speed: number, position: number) {
        now += 1000;
        const batch = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "shared.snapshot", channel: "machine",
          version: { epoch, revision }, reset: epoch === 2, view: { anchorServerTimeMs: now, positionMs: position, speed } }));
        const [pair] = batch.requests;
        assert.ok(pair.operation === "scene.setClipPair");
        assert.deepEqual(structuredClone(pair.payload.map(clip => clip.value)), [
          { anchorServerTimeMs: now, positionMs: position, speed },
          { anchorServerTimeMs: now, positionMs: position / 2, speed: speed / 2 }
        ]);
        const panel = vm.respond(JSON.stringify(batch.requests.map(r => response(r.requestId))));
        assert.equal(vm.respond(answer(panel.requests[0].requestId)).lifecycle, "fulfilled");
      }
      draw(1, 2, 0, positionMs);
      draw(1, 3, 1, positionMs);
      draw(2, 0, 0, 0);
    } finally { vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("machine: fast pause, refusals and an uncertain outcome are visible without retries", async () => {
  const source = await readFile(new URL("client.js", machine), "utf8");
  let now = 0;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
  const emit = (event: object) => {
    let turn = vm.event(JSON.stringify({ sdkApiVersion: 2, ...event }));
    const calls = [];
    while (turn.requests.length) {
      calls.push(...turn.requests);
      turn = vm.respond(JSON.stringify(turn.requests.map(r => response(r.requestId))));
    }
    assert.equal(turn.lifecycle, "fulfilled");
    return calls;
  };
  const frame = { channel: "machine", version: { epoch: 1, revision: 0 } };
  const snapshot = (speed: number) => emit({ ...frame, type: "shared.snapshot", reset: false,
    view: { anchorServerTimeMs: now, positionMs: 0, speed } });
  const click = (name: string) => emit({ type: "ui.action", panel: "panel", name, input: "controls", value: null, token: "1" });
  const outcome = (status: string) => emit({ ...frame, type: "shared.outcome", name: "mode", status, reason: null, value: null });
  try {
    vm.init(source, {}, 2, performance.timeOrigin + 5000, true,
      { pick: false, write: true, shared: [{ name: "machine", commands: ["mode"] }] });
    assert.deepEqual(snapshot(0).map(r => r.operation), ["ui.set"]);
    now = 120;
    assert.equal(click("run")[0].operation, "shared.send");
    outcome("accepted");
    now = 260;
    frame.version.revision++;
    snapshot(1);
    now = 750;
    const pause = click("pause");
    assert.deepEqual(pause.map(r => r.operation), ["shared.send"]);
    assert.ok(pause[0].operation === "shared.send" && pause[0].payload.value === "pause");
    assert.match(JSON.stringify(click("fast")), /not sent/);
    assert.deepEqual(click("fast"), []);
    assert.match(JSON.stringify(outcome("busy")), /Command busy/);
    for (const status of ["rejected", "failed", "conflict", "unknown"]) {
      now += 1100;
      assert.equal(click("pause")[0].operation, "shared.send");
      const feedback = outcome(status);
      assert.deepEqual(feedback.map(r => r.operation), ["ui.set"]);
      assert.match(JSON.stringify(feedback), new RegExp(status));
    }
    now += 2000;
    frame.version.revision++;
    const locked = JSON.stringify(snapshot(1));
    assert.match(locked, /unknown/);
    assert.doesNotMatch(locked, /button|shared.send/);
    assert.deepEqual(click("pause"), []);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("machine: warn on Pause during a deferred Fast snapshot and coalesce the burst without retrying", async () => {
  const source = await readFile(new URL("client.js", machine), "utf8");
  const { channels } = JSON.parse(await readFile(new URL("manifest.json", machine), "utf8"));
  const resources = ["shaft", "bearing"].map(logicalName => ({ logicalName, hostResource: `node:${logicalName}`,
    capability: "view.scene", access: "write", property: "clip", protocolVersion: 1 } as const));
  for (const { commands, latency, race } of [
    { commands: [], latency: false }, { commands: [], latency: true }, { commands: ["mode"], latency: false },
    { commands: ["mode"], latency: false, race: true }
  ]) {
    const shared = [{ name: "machine", commands }];
    const binding: RoomPluginRuntimeBinding = {
      bindingId: "drive", generation: 1, bindingRevision: 1, pluginId: "training.machine", packageId: "example",
      version: "1.0.0", enabled: true, config: {}, approvedCapabilities: [], artifactSha256: "", contentUrl: "",
      client: { shared, ui: ["view.ui"], clientSha256: "", clientPartSha256: "",
        scene: { resources, manifestSha256: "", assetSha256: "" } }
    };
    let now = 0, stopped = false;
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
    const abort = new AbortController();
    const timers = new Map<() => void, number>();
    let receive!: (frame: Record<string, unknown>) => void, subscription!: object;
    const drawn: number[] = [];
    const notices: string[] = [];
    let visiblePanel = "";
    const times = race ? [0, 300, 1020] : [0, 300, 600, 800, 850];
    let delivery: Promise<boolean> | undefined;
    const client = sharedClient({
      listen(fn) { receive = fn; }, send(frame) { subscription = frame; return true; }
    }, binding, channels, new Map(), abort.signal, () => now, {
      schedule(fn, delay) { timers.set(fn, now + delay); return fn; },
      cancel(handle) { timers.delete(handle as () => void); }
    }, () => true, event => delivery = Promise.resolve().then(() => {
      if (event.type === "shared.conflict") {
        assert.equal(event.version.revision, 1);
        const notice = vm.event(JSON.stringify(event));
        if (notice.requests.length) {
          assert.deepEqual(notice.requests.map(r => r.operation), ["ui.set"]);
          notices.push(JSON.stringify(notice.requests[0].payload));
          client.requestDispatched();
          assert.equal(vm.respond(answer(notice.requests[0].requestId)).lifecycle, "fulfilled");
        } else assert.equal(notice.lifecycle, "fulfilled");
        return true;
      }
      assert.ok(event.type === "shared.snapshot");
      if (latency) now += event.version.revision === 0 ? 25 : 5;
      const batch = vm.event(JSON.stringify(event));
      assert.deepEqual(batch.requests.map(r => r.operation), ["scene.setClipPair"]);
      const [pair] = batch.requests;
      assert.ok(pair.operation === "scene.setClipPair");
      client.requestDispatched();
      // Keep pressure on the queue with one additional broker call per revision.
      client.requestDispatched();
      const [shaft, bearing] = pair.payload;
      assert.deepEqual({ ...shaft }, { name: "shaft", property: "clip", value: event.view });
      assert.deepEqual(structuredClone(bearing), { name: "bearing", property: "clip",
        value: { anchorServerTimeMs: times[event.version.revision], positionMs: 50 + event.version.revision * 50,
          speed: event.version.revision === 0 || event.version.revision === 4 ? 0 : race && event.version.revision === 2 ? 1 : 0.5 } });
      if (race && !event.version.revision) now = 100;
      const panel = vm.respond(JSON.stringify(batch.requests.map(r => response(r.requestId))));
      client.requestDispatched();
      assert.deepEqual(panel.requests.map(r => r.operation), ["ui.set"]);
      visiblePanel = JSON.stringify(panel.requests[0].payload);
      assert.equal(vm.respond(answer(panel.requests[0].requestId)).lifecycle, "fulfilled");
      client.snapshotProcessed(batch.requests.length + panel.requests.length + 1);
      client.acknowledge(event, 1);
      drawn.push(event.version.revision);
      return true;
    }), () => { stopped = true; });
    try {
      vm.init(source, {}, 2, performance.timeOrigin + 5000, true, { pick: false, write: true, shared });
      client.subscribe();
      const dispatch = (name: string) => {
        const action = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "panel",
          name, input: "controls", value: null, token: "1" }));
        assert.deepEqual(action.requests.map(r => r.operation), ["shared.send"]);
        client.requestDispatched();
        assert.equal(vm.respond(answer(action.requests[0].requestId)).lifecycle, "fulfilled");
      };
      const click = (name: string) => {
        assert.match(visiblePanel, new RegExp(`"name":"${name}"`));
        if (!client.admitInput()) return false;
        dispatch(name);
        return true;
      };
      for (const [revision, time] of times.entries()) {
        const queued = race && revision === 2;
        let releaseInput: (() => void) | undefined;
        if (queued) {
          now = 1010;
          assert.ok(client.admitInput());
          releaseInput = client.reserveInput();
        } else if (commands.length && (revision === 1 || revision === 2)) {
          now = time - 100;
          assert.equal(click(revision === 1 ? "run" : "fast"), true);
          const accepted = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "shared.outcome", channel: "machine",
            version: { epoch: 1, revision: revision - 1 }, name: "mode", status: "accepted", reason: null, value: null }));
          assert.equal(accepted.lifecycle, "fulfilled");
        }
        now = time;
        receive({ ...subscription, version: PLUGIN_SOCKET_VERSION, status: "snapshot",
          snapshot: { sdkApiVersion: 2, kind: "snapshot", channel: "machine", direction: "host->client",
            schemaVersion: 1, epoch: 1, revision, payload: { anchorServerTimeMs: time, positionMs: 100 + revision * 100,
              speed: commands.length && revision === 2 ? 2 : revision === 0 || revision === 4 ? 0 : 1 } } });
        if (queued) {
          dispatch("fast");
          releaseInput!();
          assert.equal(click("pause"), false);
        }
        await delivery;
        await flush();
        if (queued) {
          now = 1050;
          const failure = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "shared.outcome", channel: "machine",
            version: { epoch: 1, revision: 1 }, name: "mode", status: "conflict", reason: null, value: null }));
          assert.match(JSON.stringify(failure.requests), /Command conflict/);
          client.requestDispatched();
          assert.equal(vm.respond(answer(failure.requests[0].requestId)).lifecycle, "fulfilled");
          assert.equal(notices.length, 1);
        } else if (commands.length && revision === 2) {
          assert.deepEqual(drawn, [0, 1]);
          now = 750;
          for (let attempt = 0; attempt < 2; attempt++) {
            assert.equal(click("pause"), false);
            await delivery;
          }
          assert.equal(notices.length, 1);
          assert.match(notices[0], /Command not sent/);
        }
      }
      const initial = commands.length ? [0, 1] : [0, 1, 2];
      assert.deepEqual(drawn, initial);
      for (const deadline of race ? [1100, 1300] : commands.length ? [1000, 1200] : [latency ? 1025 : 1000]) {
        assert.deepEqual([...timers.values()], [deadline]);
        now = deadline;
        for (const fn of [...timers.keys()]) { timers.delete(fn); fn(); }
        await delivery;
      }
      assert.equal(now, race ? 1300 : commands.length ? 1200 : latency ? 1030 : 1000);
      assert.deepEqual(drawn, [...initial, race ? 2 : 4]);
      if (commands.length) assert.match(visiblePanel, race ? /Command conflict/ : /Command not sent/);
      assert.equal(stopped, false);
    } finally { abort.abort(); vm.close(); module.assertNoMemoryAllocated(); }
  }
});

async function voyagePanel() {
  const source = await readFile(new URL("../vodohod/client.js", machine), "utf8");
  const state = { now: 0, revision: 0, labels: [] as string[] };
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => state.now });
  vm.init(source, {}, 2, performance.timeOrigin + 5000, true,
    { pick: false, write: false, shared: [{ name: "voyage", motion: "hull", commands: ["mark"] }] });
  const emit = (event: object) => {
    const turn = vm.event(JSON.stringify({ sdkApiVersion: 2, ...event }));
    let batch = turn;
    let operation;
    while (batch.requests.length) {
      const [request] = batch.requests;
      operation = request.operation;
      if (request.operation === "ui.set") state.labels = request.payload.controls.map(control => control.label);
      batch = vm.respond(answer(request.requestId));
    }
    assert.equal(batch.lifecycle, "fulfilled");
    return operation;
  };
  const frame = () => ({ channel: "voyage", version: { epoch: 1, revision: state.revision } });
  const snapshot = () => emit({ ...frame(), type: "shared.snapshot", reset: false, view: { speed: 1, depth: 12, marks: state.revision } });
  const click = () => emit({ type: "ui.action", panel: "instruments", name: "mark", input: "controls",
    token: "1", value: null, motion: [{ channel: "voyage", epoch: 1, seriesId: "outbound", seq: 1, nextSeq: 2, timeMs: state.now }] });
  const outcome = (status: string) => emit({ ...frame(), type: "shared.outcome", name: "mark", status, reason: null, value: null });
  return { vm, state, snapshot, click, outcome, conflict: () => emit({ ...frame(), type: "shared.conflict" }) };
}

test("vodohod: competing snapshots preserve both owner and local refusals until the next mark", async () => {
  const { vm, state, snapshot, click, outcome, conflict } = await voyagePanel();
  try {
    snapshot();
    assert.equal(click(), "shared.send");
    assert.equal(outcome("conflict"), "ui.set");
    state.revision++;
    snapshot();
    assert.deepEqual(state.labels.slice(2, 4), ["Отметок: 1", "Команда отклонена"]);
    assert.equal(conflict(), "ui.set");
    assert.equal(conflict(), undefined);
    state.revision++;
    snapshot();
    assert.deepEqual(state.labels.slice(2, 4), ["Отметок: 2", "Команда не отправлена"]);
    state.now += 1000;
    assert.equal(click(), "shared.send");
    outcome("unknown");
    assert.deepEqual(state.labels.slice(3), ["Исход команды неизвестен. Управление заблокировано"]);
    assert.equal(outcome("busy"), undefined);
    assert.equal(click(), undefined);
    outcome("accepted");
    state.revision++;
    snapshot();
    assert.deepEqual(state.labels.slice(2), ["Отметок: 3", "Отметить позицию"]);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("vodohod: rapid marks reserve snapshot and outcome calls and resume after the window", async () => {
  const { vm, state, snapshot, click, outcome, conflict } = await voyagePanel();
  try {
    assert.equal(snapshot(), "ui.set");
    for (let i = 0; i < 5; i++) {
      state.now = 10 + 230 * i;
      const request = click();
      if (request === "shared.send") {
        state.revision++;
        assert.equal(snapshot(), "ui.set");
        assert.equal(outcome("accepted"), undefined);
      } else {
        assert.equal(state.labels[3], "Команда не отправлена: слишком частые нажатия");
      }
    }
    assert.ok(state.revision > 0 && state.revision < 5);
    state.now += 2000;
    assert.equal(click(), "shared.send");
    assert.deepEqual(state.labels.slice(3), ["Ожидается результат команды"]);
    state.revision++;
    snapshot();
    assert.deepEqual(state.labels.slice(3), ["Ожидается результат команды"]);
    outcome("accepted");
    assert.equal(conflict(), "ui.set");
    assert.equal(state.labels[3], "Команда не отправлена");
    assert.equal(click(), "shared.send");
    outcome("accepted");
    assert.deepEqual(state.labels.slice(3), ["Отметить позицию"]);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("vodohod: repeated clicks while the third mark awaits confirmation show one notice", async () => {
  const { vm, state, snapshot, click, outcome } = await voyagePanel();
  try {
    snapshot();
    for (state.now of [10, 240, 470]) {
      assert.equal(click(), "shared.send");
      state.revision++;
      snapshot();
      if (state.revision < 3) outcome("accepted");
    }
    state.now = 700;
    assert.equal(click(), "ui.set");
    assert.deepEqual(state.labels.slice(2), ["Отметок: 3", "Ожидается результат команды"]);
    state.now = 930;
    assert.equal(click(), undefined);
    state.now += 1000;
    state.revision++;
    snapshot();
    assert.deepEqual(state.labels.slice(2), ["Отметок: 4", "Ожидается результат команды"]);
    assert.equal(outcome("accepted"), "ui.set");
    assert.deepEqual(state.labels.slice(3), ["Отметить позицию"]);
    assert.equal(click(), "shared.send");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("vodohod: panels resume after a shared burst and lock on unresolved key expiry", async () => {
  const source = await readFile(new URL("../vodohod/client.js", machine), "utf8");
  const { channels } = JSON.parse(await readFile(new URL("../vodohod/manifest.json", machine), "utf8"));
  const shared = [{ name: "voyage", motion: "hull", commands: ["mark"] }];
  const binding: RoomPluginRuntimeBinding = {
    bindingId: "bridge", generation: 1, bindingRevision: 1, pluginId: "vodohod.bridge", packageId: "example",
    version: "1.0.0", enabled: true, config: {}, approvedCapabilities: [], artifactSha256: "", contentUrl: "",
    client: { shared, ui: ["view.ui"], clientSha256: "", clientPartSha256: "" }
  };
  let now = 0, revision = 0;
  const sessions: Array<{ abort: AbortController; vm: PluginVm }> = [];
  const timers = new Map<() => void, number>();
  const frame = () => ({ sdkApiVersion: 2, channel: "voyage", direction: "host->client", schemaVersion: 1, epoch: 1, revision });
  const snapshot = () => ({ ...frame(), kind: "snapshot", payload: { speed: 1, depth: 12, marks: revision } });
  function operator(memory: SharedMemory = new Map()) {
    const abort = new AbortController();
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
    sessions.push({ abort, vm });
    vm.init(source, {}, 2, performance.timeOrigin + now + 5000, true, { pick: false, write: false, shared });
    const sent: object[] = [], panels: string[] = [];
    let labels: string[] = [];
    let receive!: (frame: Record<string, unknown>) => void, stopped = false;
    const client = sharedClient({
      listen(fn) { receive = fn; }, send(message) { sent.push(message); return true; }
    }, binding, channels, memory, abort.signal, () => now, {
      schedule(fn, delay) { timers.set(fn, now + delay); return fn; },
      cancel(handle) { timers.delete(handle as () => void); }
    }, () => true, async (event, window) => {
      const turn = vm.event(JSON.stringify(event), !!window);
      if (!turn.requests.length) return turn.lifecycle === "fulfilled";
      const [panel] = turn.requests;
      assert.ok(panel.operation === "ui.set");
      client.requestDispatched();
      const done = vm.respond(answer(panel.requestId));
      assert.equal(done.lifecycle, "fulfilled");
      labels = panel.payload.controls.map(control => control.label);
      if (event.type !== "shared.snapshot") return true;
      client.snapshotProcessed(1, 1, false, window);
      client.acknowledge(event, done.deliveredSnapshots ?? 0);
      panels.push(panel.payload.controls[2].label);
      return true;
    }, () => { stopped = true; });
    client.subscribe();
    const publish = () => receive({ ...sent[0], version: PLUGIN_SOCKET_VERSION, status: "snapshot", snapshot: snapshot() });
    async function mark(loseReply = false) {
      assert.ok(client.admitInput());
      const release = client.reserveInput();
      const [command] = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "instruments",
        name: "mark", input: "controls", token: "1", value: null,
        motion: [{ channel: "voyage", epoch: 1, seriesId: "outbound", seq: 1, nextSeq: 2, timeMs: now }] })).requests;
      assert.ok(command.operation === "shared.send");
      assert.equal(command.payload.version.revision, revision);
      client.requestDispatched();
      const sending = client.send(command.payload, () => true, 5000);
      const commandId = crypto.randomUUID();
      receive({ ...sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "issued", epoch: 1, commandId, validForMs: 5000 });
      assert.ok(await sending);
      assert.equal(vm.respond(answer(command.requestId)).lifecycle, "fulfilled");
      release?.();
      if (loseReply) return;
      revision++;
      receive({ ...sent.at(-1), version: PLUGIN_SOCKET_VERSION, status: "accepted", snapshot: snapshot(),
        personal: { ...frame(), kind: "commandOutcome", name: "mark", commandId, status: "accepted" } });
      await flush();
    }
    function lookup(status: "unknown" | "rejected") {
      const request = sent.at(-1) as { kind: string; commandId: string };
      assert.equal(request.kind, "outcome");
      const pending = memory.get("voyage")!.pending!;
      assert.equal(request.commandId, pending.commandId);
      receive({ ...request, version: PLUGIN_SOCKET_VERSION, status,
        personal: { ...frame(), ...pending.version, kind: "commandOutcome", name: "mark", commandId: request.commandId, status } });
    }
    return { abort, memory, mark, publish, panels, lookup, labels: () => labels, stopped: () => stopped };
  }
  const first = operator(), second = operator();
  try {
    first.publish();
    await flush();
    for (now of [1000, 1120, 1240, 1360]) await first.mark();
    second.publish();
    await flush();
    for (now of [1500, 1700, 1880]) {
      await second.mark();
      first.publish();
      await flush();
    }
    assert.equal(first.stopped() || second.stopped(), false);
    assert.equal(first.panels.at(-1), "Отметок: 4");
    now = 2000;
    for (const [fn, time] of timers) if (time <= now) { timers.delete(fn); fn(); }
    await flush();
    assert.deepEqual(first.panels.slice(4), ["Отметок: 4", "Отметок: 7"]);
    assert.equal(second.panels.at(-1), "Отметок: 7");
    assert.equal(first.stopped() || second.stopped(), false);
    now = 3000;
    await first.mark(true);
    const expiry = now + 5000;
    while (now < expiry) {
      const next = Math.min(...timers.values());
      assert.ok(next > now && next <= expiry);
      now = next;
      for (const [fn, time] of timers) if (time <= now) { timers.delete(fn); fn(); }
      if (now < expiry) first.lookup("unknown");
      await flush();
    }
    assert.equal(timers.size, 0);
    const locked = "Исход команды неизвестен. Управление заблокировано";
    assert.deepEqual(first.labels().slice(3), [locked]);
    revision++;
    first.publish();
    await flush();
    assert.deepEqual(first.labels().slice(2), ["Отметок: 8", locked]);
    assert.equal(first.stopped(), false);
    first.abort.abort();
    const reconnected = operator(first.memory);
    reconnected.publish();
    await flush();
    assert.deepEqual(reconnected.labels().slice(3), [locked]);
    reconnected.lookup("unknown");
    await flush();
    revision++;
    reconnected.publish();
    await flush();
    assert.deepEqual(reconnected.labels().slice(2), ["Отметок: 9", locked]);
    assert.equal(reconnected.stopped(), false);
    reconnected.abort.abort();
    const resolved = operator(first.memory);
    resolved.publish();
    await flush();
    assert.deepEqual(resolved.labels().slice(3), [locked]);
    resolved.lookup("rejected");
    await flush();
    assert.deepEqual(resolved.labels().slice(3), ["Команда отклонена", "Отметить позицию"]);
    assert.equal(resolved.stopped(), false);
  } finally {
    for (const { abort, vm } of sessions) { abort.abort(); vm.close(); }
    module.assertNoMemoryAllocated();
  }
});

test("chess: rapid illegal moves leave room for both positions and a subsequent command", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/chess/client.js", import.meta.url), "utf8");
  let now = 0;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
  const frame = { channel: "board", version: { epoch: 5, revision: 0 } };
  const emit = (event: object) => {
    const turn = vm.event(JSON.stringify({ sdkApiVersion: 2, ...event }));
    if (!turn.requests.length) { assert.equal(turn.lifecycle, "fulfilled"); return; }
    assert.equal(turn.requests.length, 1);
    const request = turn.requests[0];
    assert.equal(vm.respond(answer(request.requestId)).lifecycle, "fulfilled");
    return request.operation;
  };
  const click = (name: string) => emit({ type: "ui.action", panel: "boardView", name, input: "moves", token: "1", value: null });
  const snapshot = (revision: number) => emit({ ...frame, type: "shared.snapshot", reset: false,
    version: { epoch: 5, revision }, view: `Position ${revision}` });
  try {
    vm.init(source, {}, 2, performance.timeOrigin + 5000, true, { pick: false, write: false, shared: [{ name: "board", commands: ["move"] }] });
    assert.equal(snapshot(0), "ui.set");
    let sent = 0;
    for (let i = 0; i < 5; i++) {
      now = 50 + 170 * i;
      if (!click("g2g5")) continue;
      sent++;
      now += 100;
      assert.equal(emit({ ...frame, type: "shared.outcome", name: "move", status: "rejected", reason: "illegal", value: null }), "ui.set");
    }
    assert.ok(sent > 0 && sent < 5);
    assert.equal(snapshot(1), "ui.set");
    now = 1100;
    assert.equal(click("d8h4"), "shared.send");
    assert.equal(snapshot(2), "ui.set");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: a read-only guest keeps the board handler after a denied subscription and a failed replay", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let shown;
      export function init({sdk}) {
        if ("send" in sdk.shared) throw Error();
        sdk.shared.onSnapshot("board", snapshot => { shown = snapshot.version.revision; });
        let denied;
        try { sdk.shared.onSnapshot("score", () => {}); }
        catch (error) { denied = error; }
        if (denied !== "capability-denied") throw Error();
      }
      export function onEvent(event, {sdk}) {
        if (event.type !== "shared.conflict" || event.version.revision !== shown) throw Error();
        if (shown === 17) {
          try { sdk.shared.onSnapshot("board", () => { throw "retry"; }); }
          catch (error) { if (error === "retry") return; }
          throw Error();
        }
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: false, write: false, shared: [{ name: "board", commands: [] }] });
    const frame = { sdkApiVersion: 2, channel: "board", version: { epoch: 5, revision: 17 } };
    vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: false, view: 12 }));
    const failedReplay = vm.event(JSON.stringify({ ...frame, type: "shared.conflict" }));
    assert.equal(failedReplay.lifecycle, "fulfilled");
    assert.equal(failedReplay.deliveredSnapshots, undefined);
    const next = { ...frame, version: { epoch: 5, revision: 18 } };
    vm.event(JSON.stringify({ ...next, type: "shared.snapshot", reset: false, view: 13 }));
    assert.equal(vm.event(JSON.stringify({ ...next, type: "shared.conflict" })).lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: late subscriptions replay the latest version and consume a reset once", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let draws = 0;
      export function onEvent(event, {sdk}) {
        if (!draws) {
          try { sdk.shared.onSnapshot("board", () => { throw "retry"; }); }
          catch (error) { if (error !== "retry") throw error; }
        }
        function draw(frame) {
          if (frame.view.n !== 1 || frame.version.revision !== 1 || frame.reset !== (draws === 0)) throw Error();
          frame.view.n = -1;
          draws++;
          if (draws < 3) sdk.shared.onSnapshot("board", draw);
        }
        const off = sdk.shared.onSnapshot("board", draw);
        off();
        if (draws !== event.version.revision + 3) throw Error();
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: false, write: false, shared: [{ name: "board", commands: [] }] });
    const frame = { sdkApiVersion: 2, channel: "board" };
    const draw = (revision: number, reset: boolean) => vm.event(JSON.stringify({ ...frame, type: "shared.snapshot",
      version: { epoch: 7, revision }, reset, view: { n: revision } }));
    const listen = (revision: number) => vm.event(JSON.stringify({ ...frame, type: "shared.conflict", version: { epoch: 7, revision } }));
    assert.equal(draw(0, true).deliveredResets, undefined);
    draw(1, false);
    assert.equal(listen(0).deliveredResets, 1);
    assert.equal(listen(1).deliveredResets, undefined);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: a nested registration of the same callback survives a failed replay and an older unsubscribe", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let draws = 0;
      export function onEvent(event, {sdk}) {
        function draw(frame) {
          if (++draws === 1) {
            sdk.shared.onSnapshot("board", draw);
            throw "retry";
          }
          if (frame.reset !== (draws === 3)) throw Error();
          if (draws === 3) {
            const off = sdk.shared.onSnapshot("board", draw);
            sdk.shared.onSnapshot("board", draw);
            off();
          }
        }
        try { sdk.shared.onSnapshot("board", draw); }
        catch (error) { if (error !== "retry") throw error; }
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: false, write: false, shared: [{ name: "board", commands: [] }] });
    const frame = { sdkApiVersion: 2, channel: "board", version: { epoch: 7, revision: 0 } };
    vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: true, view: 1 }));
    assert.equal(vm.event(JSON.stringify({ ...frame, type: "shared.conflict" })).deliveredResets, undefined);
    assert.equal(vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: false, view: 2,
      version: { epoch: 7, revision: 1 } })).deliveredResets, 1);
    assert.equal(vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: false, view: 3,
      version: { epoch: 7, revision: 2 } })).deliveredSnapshots, 1);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: QuickJS keeps the selected snapshot version and releases the drawing callback", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let selected, unsubscribe, draws = 0;
      export function init({sdk}) {
        unsubscribe = sdk.shared.onSnapshot("board", snapshot => {
          if (!Object.isFrozen(snapshot.version)) throw Error();
          if (++draws === 1) selected = snapshot.version;
          if (draws === 2) unsubscribe();
        });
      }
      export async function onEvent(event, {sdk}) {
        if (event.type === "scene.pick") {
          if (draws !== 2) throw Error();
          let refused = false;
          try { await sdk.shared.send("board", "move", 42, {...selected}); }
          catch { refused = true; }
          if (!refused) throw Error();
          let denied;
          try { await sdk.shared.send("board", "reset", 0, selected); }
          catch (error) { denied = error; }
          if (denied !== "capability-denied") throw Error();
          await sdk.shared.send("board", "move", 42, selected);
        }
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: true, write: false, shared: [{ name: "board", commands: ["move"] }] });
    for (const revision of [2, 3, 4]) vm.event(JSON.stringify({ sdkApiVersion: 2, type: "shared.snapshot", channel: "board",
      version: { epoch: 5, revision }, reset: false, view: 12 }));
    const turn = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "scene.pick", input: "tile" }));
    assert.equal(turn.requests.length, 1);
    const request = turn.requests[0];
    assert.ok(request.operation === "shared.send");
    assert.equal(request.payload.name, "move");
    assert.equal(request.payload.version.revision, 2);
    assert.equal(request.payload.version.epoch, 5);
    assert.equal(vm.respond(answer(request.requestId)).lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("real async init waits for broker acknowledgement and resumes a separately bounded turn", () => {
  const vm = new PluginVm(module, { approvedCapabilities: ["status.set"], clock: () => 0 });
  try {
    const first = vm.init("export async function init(c) { await c.sdk.status.set('first'); await c.sdk.status.set('second'); }");
    assert.equal(first.lifecycle, "pending"); assert.equal(statusText(first), "first");
    const second = vm.respond(answer(first.requests[0].requestId));
    assert.equal(second.lifecycle, "pending"); assert.equal(statusText(second), "second");
    assert.notEqual(second.requests[0].requestId, first.requests[0].requestId);
    const complete = vm.respond(answer(second.requests[0].requestId));
    assert.equal(complete.lifecycle, "fulfilled"); assert.deepEqual(complete.requests, []);
    assert.equal(vm.dispose().lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

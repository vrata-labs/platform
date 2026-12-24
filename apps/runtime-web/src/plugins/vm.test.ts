import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { TestQuickJSWASMModule } from "quickjs-emscripten-core";
import { createPluginQuickJS } from "./quickjs-module.js";
import { StatusAcknowledgingPluginVm as PluginVm } from "./vm-test-helper.js";
import { PluginVm as BasePluginVm, type VmTurn } from "./vm.js";
import { publicFeed } from "./public-feed.js";
import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import { PROBE_FIXTURES } from "./probe-fixtures.js";

let module: TestQuickJSWASMModule;
let compiledWasm: WebAssembly.Module;
const approvedCapabilities = ["status.set"] as const;
before(async () => {
  const binary = await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")));
  compiledWasm = await WebAssembly.compile(Uint8Array.from(binary));
  module = new TestQuickJSWASMModule(await createPluginQuickJS(compiledWasm));
});
const ready = JSON.stringify({ sdkApiVersion: 1, type: "room.ready", snapshot: { ownParticipantAlias: "own-alias", arrivalAllowed: false, seats: [] } });

test("QuickJS refuses a v2 module before top-level evaluation when delivery outlives the grant", () => {
  for (const deadline of [undefined, NaN, Infinity, performance.timeOrigin + 5000, performance.timeOrigin + 5001]) {
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 5001 });
    try { assert.throws(() => vm.init("throw 1;", {}, 2, deadline), { code: "lease_expired" }); }
    finally { vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("QuickJS stops v2 at the grant boundary after evaluation and during init", () => {
  for (const stage of ["evaluation", "init"]) {
    let now = 0;
    const context = module.newContext();
    const evaluate = context.evalCode.bind(context);
    const call = context.callFunction.bind(context);
    let invoked = false;
    context.evalCode = (...args) => {
      const result = evaluate(...args);
      if (args[1] === "room-plugin.mjs" && stage === "evaluation") now = 5;
      return result;
    };
    context.callFunction = (fn, self, ...args) => {
      const handles = Array.isArray(args[0]) ? args[0] : args.flat().filter(value => value !== undefined);
      const result = call(fn, self, handles);
      if (handles.length === 2 && context.getString(handles[0]) === "init") { invoked = true; now = 5; }
      return result;
    };
    const vm = new PluginVm({ newContext: () => context, getWasmMemory: () => module.getWasmMemory() },
      { approvedCapabilities: [], clock: () => now });
    try {
      assert.throws(() => vm.init("export function init() {}", {}, 2, performance.timeOrigin + 5), { code: "lease_expired" });
      assert.equal(invoked, stage === "init");
    } finally { vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("v2 lifecycle receives only local configuration and connection, without v1 operations", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let step = 0;
      export function init(c) {
        if (c.sdkApiVersion !== 2 || c.config.local !== true || Object.keys(c.sdk).length || !Object.isFrozen(c.sdk)) throw 1;
        step++;
      }
      export function onEvent(e, c) {
        if (step !== 1 || e.sdkApiVersion !== 2 || e.state !== "connected" || c.sdk.seating) throw 2;
        step++;
      }
      export function dispose() { if (step !== 2) throw 3; }
    `, { local: true }, 2, performance.timeOrigin + 5000);
    vm.event(JSON.stringify({ sdkApiVersion: 1, type: "room.connection", state: "connected" }));
    assert.equal(vm.dispose().lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("public data and local selection only produce series writes; the guest has no reader or URL", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let prices;
      export function init({sdk}) {
        if (typeof fetch !== "undefined" || sdk.input || sdk.data || sdk.view.refresh) throw 1;
      }
      export function onEvent(e, {sdk}) {
        if (e.url || e.periodMs || e.catalogId) throw 2;
        if (e.type === "data.public") prices = e.value;
        return sdk.view.series("chart", prices[e.type === "ui.action" ? 1 : 0], "https://other.invalid", 1).catch(() => {});
      }
    `, {}, 2, performance.timeOrigin + 5000, true, { pick: false, write: false, publicNames: ["prices"], series: true });
    const quotes = { sdkApiVersion: 2, type: "data.public", input: "prices", stale: false, value: [[1, 2], [3, 4]] };
    const select = { sdkApiVersion: 2, type: "ui.action", panel: "menu", name: "stock", input: "pick", token: "1", value: "B" };
    for (const [i, event] of [quotes, select].entries()) {
      const { requests } = vm.event(JSON.stringify(event));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].operation, "series.set");
      assert.deepEqual({ ...requests[0].payload }, { name: "chart", points: quotes.value[i] });
    }
    assert.throws(() => vm.event(JSON.stringify({ ...quotes, input: "other" })), { code: "capability_denied" });
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("public-chart example reserves budget and priority to clear the series on immediate revocation after rapid switches", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  const vm = new BasePluginVm(module, { approvedCapabilities: [] });
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const shown: Record<string, number[]> = {};
  const applySeries = (batch: VmTurn["requests"]) => {
    for (const request of batch) if (request.operation === "series.set") shown[request.payload.name] = [...request.payload.points];
  };
  const settle = (first: VmTurn) => {
    let current = first;
    applySeries(current.requests);
    const emitted = [...current.requests];
    for (let round = 0; current.lifecycle === "pending"; round++) {
      if (round >= 16 || !current.requests.length) throw new Error("public_chart_bridge_unsettled");
      current = vm.respond(JSON.stringify(current.requests.map(request => ({ sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null }))));
      applySeries(current.requests);
      emitted.push(...current.requests);
    }
    return emitted;
  };
  const quote = (stale: boolean) => JSON.stringify({ sdkApiVersion: 2, type: "data.public", input: "prices", stale,
    value: stale ? null : { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] } });
  let tokenSeq = 0;
  const click = (name: string) => JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "guide", name, input: "controls", value: null, token: String(++tokenSeq) });
  try {
    settle(vm.init(source, {}, 2, performance.timeOrigin + performance.now() + 60_000, true, { pick: false, write: false, publicNames: ["prices"], series: true }));
    settle(vm.event(quote(false)));
    assert.deepEqual(shown.chart, [7, 12, 8, 11]);

    const burstStart = Date.now();
    // Switch 1 flushes panel and Silver series after the 200 ms series interval (2 calls in the window).
    await sleep(230);
    settle(vm.event(click("silver")));
    assert.deepEqual(shown.chart, [2, 6, 3, 5]);
    // Switch 2 targets Gold after another 230 ms; non-reserved budget may coalesce it on the client.
    await sleep(230);
    settle(vm.event(click("gold")));
    assert.ok(shown.chart.length > 0);
    // Switch 3 (Silver) and immediate consent revocation both happen inside the same second.
    settle(vm.event(click("silver")));
    assert.ok(shown.chart.length > 0, "a series is still shown right before revocation");
    assert.ok(Date.now() - burstStart < 1_000, "switches and revocation stay inside one 1 s budget window");
    const clearTurn = settle(vm.event(quote(true)));
    assert.deepEqual(shown.chart, [], "revocation clears the shown series immediately");
    assert.equal(clearTurn[0]?.operation, "series.set");
    assert.deepEqual(clearTurn[0] && clearTurn[0].operation === "series.set" ? { ...clearTurn[0].payload } : null, { name: "chart", points: [] });
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("public-chart example keeps selection label and series in sync before the next snapshot", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  const vm = new BasePluginVm(module, { approvedCapabilities: [] });
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const expectedByLabel: Record<string, number[]> = {
    "gold: all prices": [7, 12, 8, 11],
    "gold: last two": [8, 11],
    "silver: all prices": [2, 6, 3, 5],
    "silver: last two": [3, 5]
  };
  let label = "";
  const shown: Record<string, number[]> = {};
  const applyBatch = (batch: VmTurn["requests"]) => {
    for (const request of batch) {
      if (request.operation === "series.set") shown[request.payload.name] = [...request.payload.points];
      if (request.operation === "ui.set") {
        for (const control of request.payload.controls) if (control.kind === "text" && control.name === "selection") label = control.label;
      }
    }
    if (shown.chart?.length) assert.deepEqual(shown.chart, expectedByLabel[label], `label "${label}" matches the shown series`);
  };
  const settle = (first: VmTurn) => {
    let current = first;
    applyBatch(current.requests);
    for (let round = 0; current.lifecycle === "pending"; round++) {
      if (round >= 16 || !current.requests.length) throw new Error("public_chart_bridge_unsettled");
      current = vm.respond(JSON.stringify(current.requests.map(request => ({ sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null }))));
      applyBatch(current.requests);
    }
  };
  const quote = JSON.stringify({ sdkApiVersion: 2, type: "data.public", input: "prices", stale: false,
    value: { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] } });
  let tokenSeq = 0;
  const click = (name: string) => JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "guide", name, input: "controls", value: null, token: String(++tokenSeq) });
  try {
    settle(vm.init(source, {}, 2, performance.timeOrigin + performance.now() + 60_000, true, { pick: false, write: false, publicNames: ["prices"], series: true, minPublicPeriodMs: 60_000 }));
    settle(vm.event(quote));
    assert.equal(label, "gold: all prices");
    assert.deepEqual(shown.chart, [7, 12, 8, 11]);

    await sleep(1_050);
    settle(vm.event(click("silver")));
    assert.equal(label, "silver: all prices");
    assert.deepEqual(shown.chart, [2, 6, 3, 5]);

    // Switch to Gold inside the series interval: before any new snapshot both label and series stay on Silver.
    settle(vm.event(click("gold")));
    assert.equal(label, "silver: all prices");
    assert.deepEqual(shown.chart, [2, 6, 3, 5]);

    // After the interval, Gold label and series flush together on a local action without a new snapshot.
    await sleep(230);
    settle(vm.event(click("gold")));
    assert.equal(label, "gold: all prices");
    assert.deepEqual(shown.chart, [7, 12, 8, 11]);

    // Same invariant for zoom inside the interval, flushed before another snapshot once budget and interval allow.
    settle(vm.event(click("zoomIn")));
    assert.equal(label, "gold: all prices");
    assert.deepEqual(shown.chart, [7, 12, 8, 11]);
    await sleep(900);
    settle(vm.event(click("gold")));
    assert.equal(label, "gold: last two");
    assert.deepEqual(shown.chart, [8, 11]);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

function chartVmHarness(source: string, clock?: () => number, minPublicPeriodMs?: number) {
  const vm = new BasePluginVm(module, { approvedCapabilities: [], clock });
  let deferred: VmTurn | undefined;
  const queued: Array<() => void> = [];
  let paused = false;
  function resumeDelivery() {
    paused = false;
    while (queued.length && !deferred) queued.shift()!();
  }
  let deferNext = false;
  const state = { label: "", zoomLabel: "", zoomAction: "", points: [] as number[], hasSeries: false, history: [] as number[][] };
  const bridgeCalls: Array<{ at: number; operation: string }> = [];
  const applyBatch = (batch: VmTurn["requests"]) => {
    for (const request of batch) {
      bridgeCalls.push({ at: Date.now(), operation: request.operation });
      if (request.operation === "series.set") {
        const points = [...request.payload.points];
        state.points = points;
        state.hasSeries = points.length > 0;
        state.history.push(points);
      }
      if (request.operation === "ui.set") {
        for (const control of request.payload.controls) {
          if (control.kind === "text" && control.name === "selection") state.label = control.label;
          if (control.kind === "button" && control.label.startsWith("Zoom ")) {
            state.zoomLabel = control.label;
            state.zoomAction = control.name;
          }
        }
      }
    }
  };
  const settle = (first: VmTurn) => {
    let current = first;
    applyBatch(current.requests);
    const emitted: VmTurn["requests"] = [...current.requests];
    if (deferNext && current.lifecycle === "pending") {
      deferNext = false;
      deferred = current;
      return emitted;
    }
    for (let round = 0; current.lifecycle === "pending"; round++) {
      if (round >= 16 || !current.requests.length) throw new Error("public_chart_bridge_unsettled");
      current = vm.respond(JSON.stringify(current.requests.map(request => ({ sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null }))));
      applyBatch(current.requests);
      emitted.push(...current.requests);
    }
    return emitted;
  };
  let tokenSeq = 0;
  return {
    state,
    bridgeCalls,
    deferReply() { deferNext = true; },
    pauseDelivery() { paused = true; },
    resumeDelivery,
    publish(deliver: () => void) {
      if (paused || deferred) queued.push(deliver);
      else deliver();
    },
    acknowledge() {
      assert.ok(deferred);
      const responses = deferred.requests.map(request => ({ sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null }));
      deferred = undefined;
      assert.equal(vm.respond(JSON.stringify(responses)).lifecycle, "fulfilled");
      resumeDelivery();
    },
    maxBridgeCallsInAnySecond() {
      const times = bridgeCalls.map(call => call.at);
      let max = 0;
      for (let i = 0; i < times.length; i++) {
        let count = 0;
        for (let j = i; j < times.length && times[j] - times[i] < 1000; j++) count++;
        if (count > max) max = count;
      }
      return max;
    },
    init: () => settle(vm.init(source, {}, 2, performance.timeOrigin + performance.now() + 60_000, true, { pick: false, write: false, publicNames: ["prices"], series: true, minPublicPeriodMs })),
    quote: (value: { gold: number[]; silver: number[] } | null) => settle(vm.event(JSON.stringify({ sdkApiVersion: 2, type: "data.public", input: "prices", stale: value === null, value }))),
    click: (name: string) => settle(vm.event(JSON.stringify({ sdkApiVersion: 2, type: "ui.action", panel: "guide", name, input: "controls", value: null, token: String(++tokenSeq) }))),
    close: () => { vm.close(); module.assertNoMemoryAllocated(); }
  };
}

function expectedPointsForPanel(label: string, zoomLabel: string, data: { gold: number[]; silver: number[] }) {
  assert.match(label, /^(gold|silver): (all prices|last two)$/);
  assert.ok(zoomLabel === "Zoom in" || zoomLabel === "Zoom out");
  const zoom = zoomLabel === "Zoom out";
  assert.equal(label.endsWith("last two"), zoom, "panel text and zoom button label agree");
  const series = label.startsWith("silver:") ? data.silver : data.gold;
  return zoom ? series.slice(-2) : [...series];
}

// Keep publicFeed, the WASM clock and PluginVm on the same timeline; only the network is simulated.
function scheduledChart(source: string, periodMs: number) {
  const h = chartVmHarness(source, Date.now, periodMs);
  const abort = new AbortController();
  let answer: ((value: unknown) => void) | undefined;
  const starts: number[] = [];
  const seriesSchema = { type: "array", minItems: 2, maxItems: 16, items: { type: "number", minimum: 0, maximum: 1000 } } as const;
  const consent = publicFeed({
    logicalName: "prices", catalogId: "metals", targetFingerprint: "a".repeat(64), protocolVersion: 1,
    url: "https://prices.example.test/prices", periodMs, maxBytes: 512,
    schema: { type: "object", properties: { gold: seriesSchema, silver: seriesSchema }, required: ["gold", "silver"] }
  }, abort.signal, () => ROOM_PLUGIN_LIMITS.bindingLeaseMs, (event, current) => {
    h.publish(() => { if (current()) h.quote(event.value as Parameters<typeof h.quote>[0]); });
  }, () => {
    const reader = {
      onmessage: null as Worker["onmessage"], onerror: null, terminate() { answer = undefined; },
      postMessage(message: unknown) {
        if (!message) return;
        starts.push(Date.now());
        const receive = reader.onmessage!;
        const send = (data: unknown) => receive.call(reader as unknown as Worker, { data } as MessageEvent);
        send({ started: true });
        answer = value => send({ stale: value === null, value });
      }
    };
    return reader;
  }, Date.now);
  function answerPoll(value: unknown) {
    assert.ok(answer, "a scheduled request is open");
    const send = answer;
    answer = undefined;
    send(value);
  }
  function respond(price: number) {
    const prices = { gold: [7, 12, 8, price], silver: [2, 6, 3, price - 6] };
    answerPoll(prices);
    return prices;
  }
  return {
    ...h, consent, starts, respond, answerPoll,
    deliver(price: number) {
      const prices = respond(price);
      assert.deepEqual(h.state.points, expectedPointsForPanel(h.state.label, h.state.zoomLabel, prices), `fresh ${price} at ${Date.now()}`);
    },
    close() { abort.abort(); h.close(); }
  };
}

test("public-chart example keeps delayed one-off quotes through a full sliding window", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  for (const [period, delays] of [
    [295, [235, 200, 0, 0, 0, 0]],
    [250, [249, 210, 80, 20, 0, 100]],
    [280, [240, 150, 100, 10, 0, 200]]
  ] as const) {
    const h = scheduledChart(source, period);
    try {
      h.init();
      t.mock.timers.tick(1100);
      h.consent(true);
      for (let i = 0; i < 4; i++) {
        t.mock.timers.tick(i ? period : 0);
        h.deliver(10);
      }
      const start = Date.now() + period;
      for (let i = 0; i <= delays.length; i++) {
        t.mock.timers.tick(start + i * period - Date.now());
        assert.equal(h.starts[i + 4], start + i * period);
        if (!i) { h.deliver(10); continue; }
        const delay = delays[i - 1];
        if (i <= 2) {
          t.mock.timers.tick(delay - 15);
          h.click(i === 1 ? "silver" : "gold");
          t.mock.timers.tick(15);
        } else t.mock.timers.tick(delay);
        h.deliver([11, 12, 13, 14, 23, 14][i - 1]);
        if (i === 5) assert.equal(h.state.points.at(-1), 23);
      }
      h.consent(false);
      assert.deepEqual(h.state.points, []);
      assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
    } finally { h.close(); }
  }
});

test("public-chart reserves a queued first quote while the panel awaits acknowledgement", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(source, ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  try {
    h.init();
    t.mock.timers.tick(1100);
    const start = Date.now();
    const at = (ms: number) => t.mock.timers.tick(start + ms - Date.now());
    h.consent(true); at(0);
    at(5); h.deferReply(); h.click("silver");
    for (const name of ["gold", "silver", "gold"]) h.publish(() => h.click(name));
    at(245); h.respond(10);
    at(250);
    at(260); h.acknowledge();
    assert.equal(h.state.points.length, 4);
    at(261); h.deliver(11);
    for (const [ms, price] of [[505, 12], [755, 13], [1005, 14]]) {
      at(ms); h.deliver(price);
    }
    at(1255);
    const spike = { gold: [7, 12, 8, 23], silver: [2, 6, 3, 23] };
    h.answerPoll(spike);
    assert.deepEqual(h.state.points, expectedPointsForPanel(h.state.label, h.state.zoomLabel, spike));
    assert.equal(h.state.points.at(-1), 23);
    h.consent(false);
    assert.deepEqual(h.state.points, []);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

for (const delay of [199, 200]) test(`public-chart reserves a queued price after stable polls and a ${delay} ms Gold delay`, async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const period = ROOM_PLUGIN_LIMITS.timerMinIntervalMs;
  const h = scheduledChart(source, period);
  try {
    h.init();
    h.consent(true);
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(i ? period : 0);
      h.deliver(10);
    }
    const start = Date.now() + period;
    const at = (ms: number) => t.mock.timers.tick(start + ms - Date.now());
    at(0);
    at(10); h.deferReply(); h.click("silver");
    h.publish(() => { t.mock.timers.tick(delay); h.click("gold"); });
    at(245); h.respond(11);
    at(250);
    at(270); h.acknowledge();
    assert.deepEqual(h.state.points, [7, 12, 8, 11]);
    at(475); h.deliver(12);
    for (const [ms, price] of [[500, 13], [750, 14], [1000, 15], [1250, 23]]) {
      at(ms); at(ms + 10); h.deliver(price);
    }
    assert.deepEqual(h.starts.slice(5).map(time => time - start), [0, 250, 500, 750, 1000, 1250]);
    assert.equal(h.state.points.at(-1), 23);
    h.consent(false);
    assert.deepEqual(h.state.points, []);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

for (const delay of [199, 200]) test(`public-chart reserves a delayed read across an empty window and ${delay} ms Gold delay`, async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(source, ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  const at = (ms: number) => t.mock.timers.tick(ms - Date.now());
  try {
    h.init();
    h.consent(true);
    at(0); h.deliver(10);
    at(250);
    at(1100); h.deferReply(); h.click("silver");
    h.publish(() => { t.mock.timers.tick(delay); h.click("gold"); });
    at(1210); h.respond(11);
    at(1215);
    at(1230); h.acknowledge();
    assert.deepEqual(h.state.points, [7, 12, 8, 11]);
    at(1440); h.deliver(12);
    for (const [ms, price] of [[1465, 13], [1715, 14], [1965, 15], [2215, 23]]) {
      at(ms); at(ms + 1); h.deliver(price);
    }
    assert.equal(h.state.points.at(-1), 23);
    h.consent(false);
    assert.deepEqual(h.state.points, []);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

test("public-chart switches locally between minute polls and keeps the choice on stale data", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(source, 60_000);
  try {
    h.init();
    t.mock.timers.tick(1100);
    h.consent(true);
    t.mock.timers.tick(0); h.deliver(11);
    t.mock.timers.tick(300); h.click("silver");
    assert.equal(h.state.label, "silver: all prices");
    assert.deepEqual(h.state.points, [2, 6, 3, 5]);
    assert.equal(h.starts.length, 1);
    t.mock.timers.tick(59_700);
    h.answerPoll(null);
    assert.deepEqual(h.state.points, []);
    assert.equal(h.state.label, "silver: all prices");
  } finally { h.close(); }
});

test("public-chart keeps a sixth price when the first acknowledgement overlaps the next poll", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(source, ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  try {
    h.init();
    t.mock.timers.tick(1100);
    const start = Date.now();
    const at = (ms: number) => t.mock.timers.tick(start + ms - Date.now());
    h.consent(true);
    at(0);
    at(240); h.deferReply(); h.deliver(10);
    at(250);
    at(275); h.acknowledge();
    at(480); h.click("silver");
    at(490); h.deliver(11);
    at(500);
    at(700); h.click("gold");
    at(720); h.deliver(12);
    at(750); h.deliver(13);
    at(1000); h.deliver(14);
    at(1250); h.deliver(23);
    assert.deepEqual(h.starts.map(time => time - start), [0, 250, 500, 750, 1000, 1250]);
    assert.equal(h.state.points.at(-1), 23);
    h.consent(false);
    assert.deepEqual(h.state.points, []);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

for (const queueMs of [0, 45]) test(`public-chart reserves a seventh quote after ${queueMs} ms in the delivery queue`, async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(source, ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  try {
    h.init();
    t.mock.timers.tick(1100);
    const start = Date.now();
    const at = (ms: number) => t.mock.timers.tick(start + ms - Date.now());
    h.consent(true);
    at(0);
    if (queueMs) h.pauseDelivery();
    at(240); h.deferReply(); h.respond(10);
    at(250);
    if (queueMs) { at(285); h.resumeDelivery(); }
    h.respond(11);
    at(500);
    assert.equal(h.state.points.at(-1), 10);
    at(queueMs ? 515 : 525); h.acknowledge();
    assert.equal(h.state.points.at(-1), 11);
    at(730); h.click("silver");
    if (queueMs) { at(735); h.click("zoomIn"); }
    at(740); h.deliver(12);
    at(750);
    at(780); h.click("gold");
    at(990); h.deliver(13);
    at(1000); h.deliver(14);
    at(1250); h.deliver(15);
    at(1500);
    if (queueMs) at(1505);
    h.deliver(23);
    assert.deepEqual(h.starts.map(time => time - start), [0, 250, 500, 750, 1000, 1250, 1500]);
    assert.equal(h.state.points.at(-1), 23);
    if (queueMs) assert.equal(h.state.label, "gold: last two");
    h.consent(false);
    assert.deepEqual(h.state.points, []);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

test("public-chart processes withdrawal before renewed consent while a draw is pending", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(source, 1500);
  try {
    h.init();
    h.consent(true);
    t.mock.timers.tick(0); h.deliver(10);
    t.mock.timers.tick(1500); h.deferReply(); h.deliver(11);
    t.mock.timers.tick(50); h.consent(false);
    t.mock.timers.tick(100); h.consent(true);
    t.mock.timers.tick(50); h.acknowledge();
    assert.deepEqual(h.state.points, []);
    t.mock.timers.tick(250); h.click("silver");
    assert.deepEqual(h.state.points, []);
    t.mock.timers.tick(1050); h.deliver(23);
    assert.equal(h.state.points.at(-1), 17);
  } finally { h.close(); }
});

test("public-chart keeps the direction of queued presses after the zoom button changes", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const h = chartVmHarness(source, Date.now);
  const prices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
  try {
    h.init();
    h.quote(prices);
    for (const count of [2, 4]) {
      t.mock.timers.tick(1100);
      const action = h.state.zoomAction;
      h.click(action);
      assert.equal(h.state.points.length, count);
      t.mock.timers.tick(1);
      h.click(action);
      h.quote(prices);
      assert.equal(h.state.points.length, count);
      assert.equal(action, count === 2 ? "zoomIn" : "zoomOut");
    }
  } finally { h.close(); }
});

test("public-chart discards a deferred metal on withdrawal before idle controls or renewed reads", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const prices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
  for (const zoom of [false, true]) {
    const h = chartVmHarness(source, Date.now);
    try {
      h.init();
      h.quote(prices);
      t.mock.timers.tick(1100);
      h.click("silver");
      t.mock.timers.tick(10);
      h.click("gold");
      h.quote(null);
      assert.equal(h.state.label, "silver: all prices");
      assert.deepEqual(h.state.points, []);
      if (zoom) h.click(h.state.zoomAction);
      assert.equal(h.state.label, zoom ? "silver: last two" : "silver: all prices");
      for (const last of [6, 7]) {
        t.mock.timers.tick(1100);
        h.quote({ ...prices, silver: [2, 6, 3, last] });
        assert.deepEqual(h.state.points, zoom ? [3, last] : [2, 6, 3, last]);
      }
    } finally { h.close(); }
  }
});

test("public-chart ignores a guest wall clock jump before the fourth withdrawal", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(`const wall = Date.now; Date.now = () => wall() + (wall() >= 970 ? 40 : 0);\n${source}`, 250);
  try {
    h.init();
    h.click("silver");
    h.click("zoomIn");
    for (let i = 0; i < 4; i++) {
      h.consent(true);
      t.mock.timers.tick(i ? 250 : 0);
      if (i < 3) h.deliver(11 + i);
      else {
        t.mock.timers.tick(220);
        h.respond(23);
        t.mock.timers.tick(12);
      }
      h.consent(false);
      assert.deepEqual(h.state.points, []);
    }
    assert.equal(Date.now(), 982);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

test("public-chart example counts all four immediate consent clears in 982 ms", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const h = scheduledChart(source, ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  try {
    h.init();
    t.mock.timers.tick(1100);
    const start = Date.now();
    const at = (ms: number) => t.mock.timers.tick(start + ms - Date.now());
    h.consent(true);
    at(0);
    h.deliver(11);
    at(210); h.click("silver");
    at(221); h.click("gold");
    for (const [i, end] of [240, 490, 730, 982].entries()) {
      if (i) {
        h.consent(true);
        at(i * 250);
        at(i * 250 + 15);
        h.deliver(11 + i);
      }
      at(end);
      h.consent(false);
      assert.deepEqual(h.state.points, []);
      assert.equal(h.bridgeCalls.at(-1)?.at, start + end);
    }
    assert.equal(h.starts.length, 4);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

test("public-chart example never reopens without a clear slot and resumes with the latest prices", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const period = ROOM_PLUGIN_LIMITS.timerMinIntervalMs;
  const h = scheduledChart(source, period);
  try {
    h.init();
    h.click("silver");
    h.click("zoomIn");
    assert.equal(h.state.label, "silver: last two");
    for (let i = 0; i < 3; i++) {
      h.consent(true);
      t.mock.timers.tick(i ? period : 0);
      h.deliver(20 + i);
      h.consent(false);
      assert.deepEqual(h.state.points, []);
    }
    // Three panel calls + three draw/clear pairs. Reopening and clearing
    // once more before the window expires would require eleven calls.
    h.consent(true);
    t.mock.timers.tick(period);
    h.respond(23);
    assert.equal(h.bridgeCalls.length, ROOM_PLUGIN_LIMITS.requestsPerSecond - 1);
    assert.deepEqual(h.state.points, []);
    t.mock.timers.tick(period + 1);
    h.deliver(24);
    assert.deepEqual(h.state.points, [3, 18]);
    h.consent(false);
    assert.deepEqual(h.state.points, []);
    assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
  } finally { h.close(); }
});

test("public-chart example removes a superseded price when only its clear slot remains", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const period = ROOM_PLUGIN_LIMITS.timerMinIntervalMs;
  const h = scheduledChart(source, period);
  try {
    h.init();
    for (const name of ["silver", "gold", "silver"]) h.click(name);
    for (let i = 0; i < 3; i++) {
      h.consent(true);
      t.mock.timers.tick(i ? period : 0);
      h.deliver(20 + i);
      if (i < 2) h.consent(false);
    }
    assert.equal(h.bridgeCalls.length, ROOM_PLUGIN_LIMITS.requestsPerSecond - 1);
    t.mock.timers.tick(period);
    h.respond(30);
    assert.deepEqual(h.state.points, []);
    h.consent(false);
    assert.equal(h.bridgeCalls.length, ROOM_PLUGIN_LIMITS.requestsPerSecond);
    h.consent(true);
    t.mock.timers.tick(period + 1);
    h.deliver(31);
    assert.deepEqual(h.state.points, [2, 6, 3, 25]);
  } finally { h.close(); }
});

test("public-chart renders fresh snapshots immediately across the local switch interval", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const prices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
  const spike = { ...prices, silver: [2, 6, 3, 23] };
  const period = 1500;
  for (const delay of [0, 199, 200, 231]) {
    const h = chartVmHarness(source, Date.now, period);
    try {
      h.init();
      h.quote(prices);
      assert.deepEqual(h.state.points, prices.gold);
      t.mock.timers.tick(period);
      h.click("silver");
      assert.deepEqual(h.state.points, prices.silver);
      assert.equal(h.state.label, "silver: all prices");
      t.mock.timers.tick(delay);
      h.quote(spike);
      assert.deepEqual(h.state.points, spike.silver, `fresh price must render in its own turn at +${delay} ms`);
      t.mock.timers.tick(period - delay);
      h.quote(prices);
      assert.deepEqual(h.state.history, [prices.gold, prices.silver, spike.silver, prices.silver]);
    } finally { h.close(); }
  }
});

test("public-chart example updates controls before consent and after revocation and applies choice on first data", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  const h = chartVmHarness(source);
  try {
    h.init();
    assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel, hasSeries: h.state.hasSeries },
      { label: "gold: all prices", zoomLabel: "Zoom in", hasSeries: false });

    h.click("silver");
    assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel, hasSeries: h.state.hasSeries },
      { label: "silver: all prices", zoomLabel: "Zoom in", hasSeries: false });
    h.click("zoomIn");
    assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel, hasSeries: h.state.hasSeries },
      { label: "silver: last two", zoomLabel: "Zoom out", hasSeries: false });
    assert.equal(h.state.history.length, 0, "no series is drawn before data consent");

    h.quote({ gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] });
    assert.deepEqual(h.state.points, [3, 5]);
    assert.equal(h.state.label, "silver: last two");

    // Immediate revocation followed by local selection and fresh data inside the interval.
    h.quote(null);
    assert.equal(h.state.hasSeries, false, "revocation clears the series at once");
    h.click("gold");
    assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel, hasSeries: h.state.hasSeries },
      { label: "gold: last two", zoomLabel: "Zoom out", hasSeries: false }, "selection after revocation updates the panel without data");

    h.quote({ gold: [7, 12, 8, 37], silver: [2, 6, 3, 37] });
    assert.equal(h.state.hasSeries, true, "first fresh answer after re-consent restores the chart at once");
    assert.deepEqual(h.state.points, [8, 37]);
    assert.equal(h.state.label, "gold: last two");
  } finally { h.close(); }
});

for (const delay of [0, 329]) {
  test(`public-chart clears four scheduled quotes with a ${delay} ms delay on the last response`, async t => {
    const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const period = ROOM_PLUGIN_LIMITS.timerMinIntervalMs;
    const h = scheduledChart(source, period);
    try {
      h.init();
      h.consent(true);
      for (let i = 0; i < 4; i++) {
        t.mock.timers.tick(i ? period : 0);
        if (i === 3) t.mock.timers.tick(delay);
        h.deliver(11 + i);
      }
      assert.deepEqual(h.starts, [0, period, 2 * period, 3 * period]);
      assert.deepEqual(h.state.history.map(points => points.at(-1)), [11, 12, 13, 14]);
      const lastDraw = 3 * period + delay;
      assert.equal(h.bridgeCalls.at(-1)?.at, lastDraw);
      h.consent(false);
      assert.deepEqual(h.bridgeCalls.at(-1), { at: lastDraw, operation: "series.set" });
      assert.deepEqual(h.state.points, []);
      assert.ok(h.maxBridgeCallsInAnySecond() <= ROOM_PLUGIN_LIMITS.requestsPerSecond);
    } finally { h.close(); }
  });
}

test("public-chart example never hides pre-consent selection changes that the panel did not show", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  const h = chartVmHarness(source);
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const prices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
  try {
    h.init();
    await sleep(1_050); // init's panel write leaves the rolling budget window.
    // Four switches fill the local budget, then Zoom in arrives last.
    for (const name of ["silver", "gold", "silver", "gold", "zoomIn"]) h.click(name);
    const panelBefore = { label: h.state.label, zoomLabel: h.state.zoomLabel };
    assert.equal(h.state.hasSeries, false);
    assert.equal(h.state.history.length, 0, "nothing is drawn before consent");
    // No data event follows before consent; panel must stay put without any flush.
    await sleep(1_700);
    assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel }, panelBefore, "pre-consent panel is unchanged while idle");

    h.quote(prices);
    assert.deepEqual(h.state.points, expectedPointsForPanel(panelBefore.label, panelBefore.zoomLabel, prices),
      "first snapshot after pre-consent clicks plots what the panel showed before consent");
    assert.ok(h.maxBridgeCallsInAnySecond() < 10);
  } finally { h.close(); }
});

test("public-chart example never hides post-revocation selection changes when local budget is exhausted", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  const h = chartVmHarness(source);
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const pricesA = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
  const pricesB = { gold: [30, 41, 50, 60], silver: [13, 22, 33, 44] };
  try {
    h.init();
    h.quote(pricesA);
    h.quote(null);
    assert.equal(h.state.hasSeries, false);
    await sleep(1_050);

    // Exact 5-click sequence after revocation with a clean budget window.
    for (const name of ["silver", "gold", "silver", "gold", "zoomIn"]) h.click(name);
    const afterFive = { label: h.state.label, zoomLabel: h.state.zoomLabel };
    assert.equal(h.state.hasSeries, false);
    await sleep(1_700);
    assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel }, afterFive);
    h.quote(pricesB);
    assert.deepEqual(h.state.points, expectedPointsForPanel(afterFive.label, afterFive.zoomLabel, pricesB),
      "first snapshot after re-consent plots the selection shown on the revoked panel");

    // Saturating burst after another revocation: more clicks than local bridge budget can publish.
    h.quote(null);
    assert.equal(h.state.hasSeries, false);
    await sleep(1_050);
    for (const name of ["silver", "gold", "silver", "gold", "zoomIn", "silver", "zoomIn", "gold", "silver", "zoomIn", "gold", "zoomIn"]) h.click(name);
    const afterStorm = { label: h.state.label, zoomLabel: h.state.zoomLabel };
    assert.equal(h.state.hasSeries, false);
    await sleep(1_700);
    assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel }, afterStorm);
    h.quote(pricesA);
    assert.deepEqual(h.state.points, expectedPointsForPanel(afterStorm.label, afterStorm.zoomLabel, pricesA),
      "snapshot after saturated revoked click storm plots the panel's visible selection");
    assert.ok(h.maxBridgeCallsInAnySecond() < 10, "bridge calls stay below platform requestsPerSecond throughout storms");
  } finally { h.close(); }
});

test("public-chart example does not drop changing fresh quotes during Silver and Gold switches", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const h = chartVmHarness(source);
  try {
    h.init();
    await sleep(1_050);
    // Poll cadence around 295 ms: Silver and Gold switches interleave with changing quotes, then one-off 23 appears once.
    const t0 = Date.now();
    const steps: Array<[number, { quote?: { gold: number[]; silver: number[] }; click?: string }]> = [
      [0, { quote: { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] } }],
      [220, { click: "silver" }],
      [270, { quote: { gold: [7, 12, 8, 12], silver: [2, 6, 3, 6] } }],
      [490, { click: "gold" }],
      [540, { quote: { gold: [7, 12, 8, 13], silver: [2, 6, 3, 7] } }],
      [810, { quote: { gold: [7, 12, 8, 23], silver: [2, 6, 3, 23] } }],
      [1080, { quote: { gold: [7, 12, 8, 15], silver: [2, 6, 3, 8] } }]
    ];
    for (const [ms, step] of steps) {
      await sleep(Math.max(0, ms - (Date.now() - t0)));
      if (step.click) h.click(step.click);
      if (step.quote) {
        h.quote(step.quote);
        assert.deepEqual(h.state.points, expectedPointsForPanel(h.state.label, h.state.zoomLabel, step.quote),
          `snapshot at ${ms} ms is drawn immediately under its panel label`);
      }
    }
    assert.ok(h.state.history.some(points => points.at(-1) === 23), "one-off price 23 was actually plotted before reverting");

    // Sustained 295 ms changing quotes with switches between polls; every fresh quote updates the plotted view at once.
    await sleep(1_100);
    for (let index = 0; index < 6; index++) {
      const quote = { gold: [7, 12, 8, 40 + index * 3], silver: [2, 6, 3, 60 + index * 3] };
      h.quote(quote);
      assert.deepEqual(h.state.points, expectedPointsForPanel(h.state.label, h.state.zoomLabel, quote),
        `sustained poll ${index} fresh values are not displaced by local switches`);
      await sleep(120);
      h.click(index % 2 === 0 ? "silver" : "gold");
      await sleep(175);
    }
    const staleTurn = h.quote(null);
    assert.equal(h.state.hasSeries, false, "revocation still clears the series immediately after changing polls and switches");
    assert.ok(staleTurn[0]?.operation === "series.set" && staleTurn[0].payload.points.length === 0, "clear is the first bridge call on stale");
    assert.ok(h.maxBridgeCallsInAnySecond() < 10, "total bridge calls stay below requestsPerSecond");
  } finally { h.close(); }
});

test("public-chart example applies repeat zoom clicks from the shown button state before next snapshot", async t => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/public-chart/client.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const prices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
  const nextPrices = { gold: [7, 12, 8, 12], silver: [2, 6, 3, 7] };
  for (const elapsed of [199, 200]) {
    const h = chartVmHarness(source, Date.now, 1500);
    try {
      h.init();
      h.quote(prices);
      t.mock.timers.tick(1050);
      h.click("silver");
      assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel, points: h.state.points },
        { label: "silver: all prices", zoomLabel: "Zoom in", points: [2, 6, 3, 5] });

      // 107 ms after Silver renders, Zoom in is deferred by the local series interval; panel still offers Zoom in.
      t.mock.timers.tick(107);
      const callsBeforeZoom = h.bridgeCalls.length;
      h.click("zoomIn");
      assert.deepEqual({ label: h.state.label, zoomLabel: h.state.zoomLabel, points: h.state.points },
        { label: "silver: all prices", zoomLabel: "Zoom in", points: [2, 6, 3, 5] }, "first zoom inside interval does not redraw yet");

      // Repeat press on the still-visible Zoom in before any new snapshot must not cancel the zoom back to false.
      t.mock.timers.tick(elapsed - 107);
      h.click("zoomIn");
      if (elapsed < 200) {
        assert.equal(h.bridgeCalls.length, callsBeforeZoom, "both zoom clicks stayed inside the interval without snapshot or writes");
        assert.equal(h.state.zoomLabel, "Zoom in", "button label still reflects shown state before flush");
        h.quote(nextPrices);
        assert.deepEqual(h.state.points, [3, 7], "next snapshot draws two points (last two) after repeated Zoom in");
      } else {
        assert.deepEqual(h.state.points, [3, 5], "repeat Zoom in after interval flushes two points without waiting for snapshot");
        h.quote(nextPrices);
        assert.deepEqual(h.state.points, [3, 7], "following snapshot keeps the chosen two-point zoom");
      }
      assert.equal(h.state.label, "silver: last two");
      assert.equal(h.state.zoomLabel, "Zoom out");
      assert.ok(h.maxBridgeCallsInAnySecond() < 10);
    } finally { h.close(); }
  }
});

test("two independent VM instances and ambient globals do not share authority", () => {
  const companion = new PluginVm(module, { approvedCapabilities, clock: () => 0 });
  const hostile = new PluginVm(module, { approvedCapabilities, clock: () => 0 });
  try {
    companion.init(PROBE_FIXTURES.healthy);
    assert.deepEqual({ ...hostile.init(PROBE_FIXTURES.globals).requests[0]?.payload }, { text: "VM globals and network unavailable" });
    hostile.close();
    assert.deepEqual({ ...companion.event(ready).requests[0]?.payload }, { text: "Welcome" });
  } finally { companion.close(); hostile.close(); module.assertNoMemoryAllocated(); }
});

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { validateRoomPluginV2Message } from "@vrata/room-plugin-sdk";
import { PluginSupervisor, type SandboxWorker, type SupervisorOptions } from "./supervisor.js";
import type { WorkerCommand, WorkerReply } from "./protocol.js";
import { SANDBOX_LIMITS } from "./limits.js";

const wasm = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const approved = ["status.set"] as const;
const request = (id: string, text = "plain") => ({ sdkApiVersion: 1, requestId: id, operation: "status.set", payload: { text } });
const turn = (requests: unknown[] = [], wasmMemoryBytes = SANDBOX_LIMITS.wasmInitialMemoryBytes) => JSON.stringify({ requests, executionMs: 1, jobs: 0, wasmMemoryBytes, lifecycle: requests.length ? "pending" : "fulfilled" });

class WorkerDouble implements SandboxWorker {
  onmessage: SandboxWorker["onmessage"] = null;
  onerror: SandboxWorker["onerror"] = null;
  onmessageerror: SandboxWorker["onmessageerror"] = null;
  commands: WorkerCommand[] = [];
  transfers: Transferable[][] = [];
  terminated = 0;
  autoCompleteResponses = true;
  postMessage(command: WorkerCommand, transfer: Transferable[]) {
    this.transfers.push([...transfer]); this.commands.push(command);
    if (command.type === "respond" && this.autoCompleteResponses) queueMicrotask(() => this.reply({ version: 1, type: "result", id: command.id, ok: true, turnJson: turn() }));
  }
  terminate() { this.terminated++; }
  reply(reply: WorkerReply) { this.onmessage?.({ data: reply } as MessageEvent<WorkerReply>); }
  hello() { this.reply({ version: 1, type: "hello" }); }
  prepared() { this.reply({ version: 1, type: "prepared", id: this.commands.at(-1)!.id, wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes }); }
  success(turnJson = turn()) { this.reply({ version: 1, type: "result", id: this.commands.at(-1)!.id, ok: true, turnJson }); }
}
function prepare(worker: WorkerDouble) { worker.hello(); worker.prepared(); }

async function quickWorker(t: TestContext, dispatch: SupervisorOptions["dispatch"]) {
  const module = await WebAssembly.compile(Uint8Array.from(await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")))));
  const scope = globalThis as unknown as { onmessage(event: MessageEvent<WorkerCommand>): void; postMessage(reply: WorkerReply): void; close(): void };
  for (const key of ["onmessage", "postMessage", "close"]) {
    const descriptor = Object.getOwnPropertyDescriptor(scope, key);
    t.after(() => { if (descriptor) Object.defineProperty(scope, key, descriptor); else Reflect.deleteProperty(scope, key); });
  }
  const worker = new WorkerDouble();
  worker.postMessage = data => queueMicrotask(() => scope.onmessage({ data } as MessageEvent<WorkerCommand>));
  let turnBytes = 0;
  scope.postMessage = reply => {
    if (reply.type === "result" && reply.ok) turnBytes = Math.max(turnBytes, Buffer.byteLength(reply.turnJson));
    worker.reply(reply);
  };
  scope.close = () => {};
  const instance = new PluginSupervisor(worker, [], undefined, { dispatch });
  t.after(() => instance.terminate());
  await import(`./worker.js?test=${encodeURIComponent(t.name)}`);
  const deadline = performance.timeOrigin + performance.now() + SANDBOX_LIMITS.bindingLeaseMs;
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  port1.onmessage = () => port1.postMessage(deadline);
  return { module, instance, deadline, port2, bytes: () => turnBytes };
}

test("shared: a near-limit SDK command crosses the QuickJS Worker and supervisor with timing metadata", async t => {
  const values: unknown[] = [];
  const { module, instance, deadline, port2, bytes } = await quickWorker(t, item => {
    assert.ok(item.operation === "shared.send");
    values.push(item.payload.value);
    return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null };
  });
  const payload = Array(4).fill("a".repeat(4040));
  validateRoomPluginV2Message({ sdkApiVersion: 2, commands: [{ channel: "board", name: "move", schemaVersion: 1,
    payloadSchema: { type: "array", minItems: 4, maxItems: 4, items: { type: "string", minBytes: 1, maxBytes: 4096 } },
    outcomeSchema: { type: "boolean" } }] }, { sdkApiVersion: 2, kind: "command", direction: "host->room",
    channel: "board", name: "move", schemaVersion: 1, commandId: "c".repeat(32), epoch: 7, expectedRevision: 0, payload });
  await instance.init(module, `
    export function onEvent(event, {sdk}) {
      sdk.shared.onSnapshot("board", async frame => {
        if (!frame.reset || frame.version.revision !== 0) throw Error();
        await sdk.shared.send("board", "move", Array(4).fill("a".repeat(4040)), frame.version);
      });
    }`, {}, 2, () => deadline, false, { pick: true, write: false, shared: [{ name: "board", commands: ["move"] }] }, port2);
  const drawn = await instance.event({ sdkApiVersion: 2, type: "shared.snapshot", channel: "board",
    version: { epoch: 7, revision: 0 }, view: 12, reset: true });
  assert.equal(drawn.deliveredResets, undefined);
  assert.equal(drawn.deliveredSnapshots, undefined);
  const replay = await instance.event({ sdkApiVersion: 2, type: "scene.pick", input: "tile" });
  assert.equal(replay.deliveredResets, 1);
  assert.equal(replay.deliveredSnapshots, 1);
  assert.ok(bytes() > SANDBOX_LIMITS.messageBytes);
  assert.deepEqual(values, [payload]);
  await instance.dispose();
});

for (const input of [true, false])
test(`shared: ${input ? "input" : "a late busy reply"} waits for a slot during a two-channel overlap`, async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const calls: number[] = [];
  const { module, instance, deadline, port2 } = await quickWorker(t, item => {
    calls.push(now);
    return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null };
  });
  await instance.init(module, `
    let version;
    const write = (sdk, label) => sdk.ui.set("panel", [{kind:"text", name:"speed", label}]);
    export function init({sdk}) {
      for (const name of ["a", "b"]) sdk.shared.onSnapshot(name, async frame => {
        if (name === "a") version = frame.version;
        await Promise.all(Array.from({length: frame.view}, () => write(sdk, name)));
      });
    }
    export async function onEvent(event, {sdk}) {
      if (event.type === "ui.action") await sdk.shared.send("a", "mode", "fast", version);
      if (event.type === "shared.outcome") await write(sdk, event.status);
    }`, {}, 2, () => deadline, true, { pick: false, write: true,
      shared: ["a", "b"].map(name => ({ name, commands: ["mode"] })) }, port2);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const draw = (channel: string, revision: number, view: number, keep: number) => instance.enqueueEvent({
    sdkApiVersion: 2, type: "shared.snapshot", channel, version: { epoch: 1, revision }, view, reset: false
  }, keep);
  const fast = () => instance.event({ sdkApiVersion: 2, type: "ui.action", panel: "panel", name: "fast", input: "controls", value: null, token: "1" });
  if (input) {
    now = 20;
    await draw("a", 0, 5, 0);
    now = 120;
    const b = draw("b", 0, 4, 5);
    await new Promise(resolve => setImmediate(resolve));
    now = 1020;
    t.mock.timers.tick(900);
    await b;
    now = 1120;
    await draw("a", 1, 4, 4);
    now = 1820;
    await draw("b", 1, 2, 8);
    now = 1850;
    const command = assert.doesNotReject(fast());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 15);
    now = 2020;
    t.mock.timers.tick(170);
    await command;
    assert.equal(calls.length, 16);
    assert.equal(calls.at(-1), now);
    assert.equal(instance.state, "ready");
    return;
  }
  await draw("a", 0, 3, 0);
  now = 75; // Second snapshot at 25 ms plus 50 ms in transit.
  await draw("b", 0, 5, 3);
  now = 200;
  await fast();
  now = 1000;
  await draw("a", 1, 4, 6);
  now = 1050;
  const reply = instance.event({ sdkApiVersion: 2, type: "shared.outcome", channel: "a", name: "mode",
    version: { epoch: 1, revision: 0 }, status: "busy", reason: null, value: null });
  const done = assert.doesNotReject(reply);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 13);
  now = 1075;
  t.mock.timers.tick(25);
  await done;
  assert.deepEqual(calls.slice(8), [200, 1000, 1000, 1000, 1000, 1075]);
  assert.equal(instance.state, "ready");
});

test("machine: distinct batches on one clock tick and a panel redraw without duplicate clips", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const calls: string[] = [];
  const { module, instance, deadline, port2 } = await quickWorker(t, item => {
    calls.push(item.operation);
    return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null };
  });
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/machine/client.js", import.meta.url), "utf8");
  await instance.init(module, source, {}, 2, () => deadline, true,
    { pick: false, write: true, shared: [{ name: "machine", commands: ["mode"] }] }, port2);
  const draw = (revision: number, keep: number, readyMs?: number, replay = false) => instance.enqueueEvent({
    sdkApiVersion: 2, type: "shared.snapshot", channel: "machine", version: { epoch: 1, revision },
    view: { anchorServerTimeMs: revision * 300, positionMs: 100, speed: revision % 2 }, reset: false
  }, keep, readyMs, replay ? "panelReplay" : undefined);
  assert.equal((await draw(0, 0)).turnCount, 3);
  now = 300;
  assert.equal((await draw(1, 2)).turnCount, 3);
  now = 600;
  assert.equal((await draw(2, 4, performance.timeOrigin + 1000)).deferredPanel, true);
  assert.deepEqual(calls.slice(4), ["scene.setClipPair"]);
  now = 1000;
  const panel = await draw(2, 3, undefined, true);
  assert.equal(panel.redrawPanel, true);
  assert.equal(panel.turnCount, 1);
  assert.deepEqual(panel.requests.map(r => r.operation), ["ui.set"]);
  assert.equal(calls.length, 5);
  await draw(3, 4);
  await draw(4, 6);
  const refusal = await instance.event({ sdkApiVersion: 2, type: "shared.outcome", channel: "machine",
    name: "mode", version: { epoch: 1, revision: 4 }, status: "busy", reason: null, value: null });
  assert.equal(refusal.deferredPanel, true);
  assert.equal(refusal.requestCount, 0);
  assert.equal(refusal.deliveredSnapshots, undefined);
  now = 2000;
  assert.equal((await draw(4, 0)).requestCount, 1);
  assert.equal(calls.at(-1), "ui.set");
});

test("shared: Worker and QuickJS expire fractional timestamps at the same deadline", async t => {
  let now = 100.1;
  t.mock.method(performance, "now", () => now);
  const calls: number[] = [];
  const { module, instance, deadline, port2 } = await quickWorker(t, item => {
    calls.push(now);
    return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null };
  });
  await instance.init(module, `
    const write = sdk => sdk.ui.set("panel", [{kind:"text", name:"speed", label:"ok"}]);
    export function init({sdk}) {
      sdk.shared.onSnapshot("drive", async () => {
        await Promise.all([write(sdk), write(sdk)]);
        await write(sdk);
      });
    }
    export function onEvent(event, {sdk}) { return write(sdk); }
  `, {}, 2, () => deadline, true, { pick: true, write: false, shared: [{ name: "drive", commands: [] }] }, port2);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const draw = (revision: number, keep: number) => instance.enqueueEvent({
    sdkApiVersion: 2, type: "shared.snapshot", channel: "drive", version: { epoch: 1, revision }, view: {}, reset: false
  }, keep);
  for (const [revision, time] of [100.1, 300.1, 500.1].entries()) {
    now = time;
    await draw(revision, revision * 3);
  }
  now = 1050.1;
  const next = assert.doesNotReject(draw(3, 6));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 9);
  now = 1100.1;
  t.mock.timers.tick(50);
  await next;
  await instance.event({ sdkApiVersion: 2, type: "scene.pick", input: "tile" });
  assert.deepEqual(calls.slice(9), Array(4).fill(now));
  assert.equal(instance.state, "ready");
});

test("shared: QuickJS waits for a larger continuation without refilling the snapshot allowance", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const calls: number[] = [];
  const { module, instance, deadline, port2 } = await quickWorker(t, item => {
    calls.push(now);
    return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null };
  });
  await instance.init(module, `
    export function init({sdk}) {
      const write = () => sdk.ui.set("panel", [{kind:"text", name:"speed", label:"ok"}]);
      sdk.shared.onSnapshot("drive", async ({view}) => {
        await write();
        await Promise.all(Array.from({length: view - 1}, write));
      });
    }`, {}, 2, () => deadline, true, { pick: false, write: false, shared: [{ name: "drive", commands: ["mode"] }] }, port2);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const draw = (revision: number, view: number, keep: number) => instance.enqueueEvent({
    sdkApiVersion: 2, type: "shared.snapshot", channel: "drive", version: { epoch: 1, revision }, view, reset: false
  }, keep);
  await draw(0, 3, 0);
  now += 100;
  const next = draw(1, 8, 3);
  await new Promise(resolve => setImmediate(resolve));
  now += 899;
  t.mock.timers.tick(899);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [100, 100, 100, 200]);
  now++;
  t.mock.timers.tick(1);
  assert.equal((await next).requestCount, 8);
  assert.deepEqual(calls.slice(4), Array(7).fill(1100));
  now += 1000;
  await assert.rejects(draw(2, SANDBOX_LIMITS.requestsPerSecond + 1, 0), { code: "bridge_rate_limit" });
  assert.equal(calls.length, 12);
});

test("shared: turn wrappers do not consume the request depth budget", async t => {
  const worker = new WorkerDouble(), values: unknown[] = [];
  const instance = new PluginSupervisor(worker, [], undefined, { dispatch(item) {
    assert.ok(item.operation === "shared.send");
    values.push(item.payload.value);
    return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null };
  } });
  t.after(() => instance.terminate());
  const boot = instance.init(wasm, "", {}, 2, () => performance.timeOrigin + performance.now() + SANDBOX_LIMITS.bindingLeaseMs,
    false, { pick: true, write: false, shared: [{ name: "board", commands: ["move"] }] });
  prepare(worker);
  worker.reply({ version: 1, type: "start-confirmed", id: worker.commands.at(-1)!.id });
  worker.success(); await boot;
  const pick = instance.event({ sdkApiVersion: 2, type: "scene.pick", input: "tile" });
  const value = [[[[[1]]]]];
  worker.success(turn([{ sdkApiVersion: 2, operation: "shared.send", requestId: "1",
    payload: { channel: "board", name: "move", version: { epoch: 5, revision: 1 }, value } }]));
  await pick;
  assert.deepEqual(values, [value]);
  // Both requests fit individually. Their combined size cannot borrow
  // the extra bytes reserved for Worker metadata.
  const oversized = instance.event({ sdkApiVersion: 2, type: "scene.pick", input: "tile" });
  const batch = ["2", "3"].map(requestId => ({ sdkApiVersion: 2, operation: "shared.send", requestId,
    payload: { channel: "board", name: "move", version: { epoch: 5, revision: 1 }, value: "" } }));
  batch[0].payload.value = "a".repeat(SANDBOX_LIMITS.messageBytes + 1 - JSON.stringify(batch).length);
  worker.success(turn(batch));
  await assert.rejects(oversized, { code: "worker_protocol" });
  assert.equal(values.length, 1);
});

test("v2 confirmation consumes the lease, then a separate watchdog bounds guest execution", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = SANDBOX_LIMITS.workerResponseDeadlineMs;
  for (const mode of ["success", "missing", "stalled", "forged"]) {
    const worker = new WorkerDouble(), instance = new PluginSupervisor(worker, []);
    const boot = instance.init(wasm, "", {}, 2, () => performance.timeOrigin + performance.now() + SANDBOX_LIMITS.bindingLeaseMs);
    prepare(worker);
    t.mock.timers.tick(response + 1);
    assert.equal(worker.terminated, 0);
    if (mode === "missing") {
      t.mock.timers.tick(SANDBOX_LIMITS.bindingLeaseMs);
      await assert.rejects(boot, { code: "lease_expired" });
    } else if (mode === "forged") {
      worker.success(); await assert.rejects(boot, { code: "worker_protocol" });
    } else {
      worker.reply({ version: 1, type: "start-confirmed", id: worker.commands.at(-1)!.id });
      if (mode === "stalled") {
        t.mock.timers.tick(response); await assert.rejects(boot, { code: "worker_timeout" });
      } else {
        worker.success(); await boot; assert.equal(instance.state, "ready"); instance.terminate();
      }
    }
  }
});

test("missing approvals reject closed; empty approvals deny a forged Worker status", async () => {
  const missing = new WorkerDouble();
  assert.throws(() => new PluginSupervisor(missing, undefined as never), { code: "invalid_input" });
  assert.equal(missing.terminated, 1);
  const worker = new WorkerDouble();
  const effects: string[] = [];
  const instance = new PluginSupervisor(worker, [], (item) => effects.push(item.payload.text));
  const rejected = assert.rejects(instance.init(wasm, ""), { code: "capability_denied" });
  prepare(worker); worker.success(turn([request("1")])); await rejected;
  assert.deepEqual(effects, []);
});

test("a guest-driven chain exhausts a finite lifecycle, not a supposedly innocent host failure", async () => {
  class ChainingWorker extends WorkerDouble {
    nextRequest = 2;
    override postMessage(command: WorkerCommand, transfer: Transferable[]) {
      this.autoCompleteResponses = false; super.postMessage(command, transfer);
      if (command.type === "respond") queueMicrotask(() => this.reply({ version: 1, type: "result", id: command.id, ok: true,
        turnJson: turn([request(String(this.nextRequest++))]) }));
    }
  }
  let now = 0, calls = 0; const worker = new ChainingWorker();
  const instance = new PluginSupervisor(worker, approved, undefined, { clock: () => now,
    dispatch: item => { calls++; now += 500; return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null }; } });
  const rejected = assert.rejects(instance.init(wasm, ""), { code: "lifecycle_timeout" });
  prepare(worker); worker.success(turn([request("1")])); await rejected;
  assert.ok(calls > 2); assert.equal(worker.terminated, 1);
});

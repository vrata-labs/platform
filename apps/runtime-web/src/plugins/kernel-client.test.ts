import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { WorkerCommand, WorkerReply } from "./protocol.js";
import { PluginKernelClient, type KernelWorker } from "./kernel-client.js";
import type { KernelCommand, KernelReply } from "./kernel-protocol.js";
import { SANDBOX_LIMITS } from "./limits.js";

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const stats = () => ({ requests: [], executionMs: 1, jobs: 0, wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes,
  lifecycle: "fulfilled" as const, maxTurnExecutionMs: 1, turnCount: 1, requestCount: 0 });
class WorkerDouble implements KernelWorker {
  onmessage: KernelWorker["onmessage"] = null; onerror: KernelWorker["onerror"] = null; onmessageerror: KernelWorker["onmessageerror"] = null;
  commands: KernelCommand[] = []; terminated = 0;
  postMessage(command: KernelCommand) { this.commands.push(command); }
  terminate() { this.terminated++; }
  reply(message: KernelReply) { this.onmessage?.({ data: message } as MessageEvent<KernelReply>); }
  id() { const command = this.commands.at(-1)!; assert.ok("id" in command); return command.id; }
  prepared() { this.reply({ version: 1, type: "prepared", id: this.id(), wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes,
    startupTiming: { moduleAgeMs: 2, prepareMs: 3 } }); }
  success() { this.reply({ version: 1, type: "result", id: this.id(), result: stats() }); }
  close() { this.reply({ version: 1, type: "closed" }); }
  requests(id: number, requestId = "1") { this.reply({ version: 1, type: "requests", actionId: id, batchId: 1,
    requestsJson: JSON.stringify([{ sdkApiVersion: 1, requestId, operation: "status.set", payload: { text: "literal" } }]) }); }
}

test("v2 rechecks authority after Worker preparation and rejects forged replies and legacy operations", async () => {
  for (const scenario of ["expired", "wrong-id", "legacy"]) {
    const live = scenario !== "expired";
    const worker = new WorkerDouble();
    const client = new PluginKernelClient(worker, [], undefined, { clock: () => 4999 });
    const boot = client.init(module, "source", {}, 2, () => live ? 5000 : undefined);
    const failed = assert.rejects(boot, { code: live ? "kernel-protocol" : "lease-expired" });
    worker.prepared(); await flush();
    const init = worker.commands.find(command => command.type === "init");
    if (live) assert.equal(init?.startDeadlineMs, performance.timeOrigin + 5000);
    if (scenario === "legacy") worker.requests(worker.id());
    if (scenario === "wrong-id") worker.reply({ version: 1, type: "result", id: worker.id() + 1, result: stats() });
    await failed;
    assert.equal(worker.commands.some(command => command.type === "init"), live);
    assert.equal(worker.commands.some(command => command.type === "respond"), false);
    worker.close();
  }
});

async function confirmStart(worker: WorkerDouble) {
  worker.prepared(); await flush();
  const init = worker.commands.find(command => command.type === "init")!;
  await new Promise<void>(resolve => {
    init.startPort!.onmessage = () => resolve();
    init.startPort!.postMessage("start");
  });
  init.startPort!.close();
}

test("a terminal redraw lets clips through before its broker reply but preserves completion order", async () => {
  const worker = new WorkerDouble();
  const calls: string[] = [], completed: number[] = [];
  let release!: () => void;
  const panel = new Promise<void>(resolve => { release = resolve; });
  const client = new PluginKernelClient(worker, [], undefined, { async dispatch(request) {
    calls.push(request.operation);
    if (request.operation === "ui.set") await panel;
    return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
  } });
  const boot = client.init(module, "source", {}, 2, () => performance.now() + 5000, true,
    { pick: false, write: true, shared: [{ name: "drive", commands: [] }] });
  await confirmStart(worker);
  worker.success(); await boot;
  const snapshot = (revision: number) => client.event({ sdkApiVersion: 2, type: "shared.snapshot", channel: "drive",
    version: { epoch: 1, revision }, view: {}, reset: false }, () => true,
    { keep: 0, notBeforeMs: 0, panelReplay: revision === 1 }).then(() => completed.push(revision));
  const replay = snapshot(1), id = worker.id();
  const pause = snapshot(2), actionId = worker.id();
  worker.reply({ version: 1, type: "result", id, result: { ...stats(), redrawPanel: true, deliveredSnapshots: 1,
    requestCount: 1, requests: [{ sdkApiVersion: 2, requestId: "1", operation: "ui.set",
      payload: { panel: "panel", controls: [{ kind: "text", name: "speed", label: "Fast" }] } }] } });
  worker.reply({ version: 1, type: "requests", actionId, batchId: 1, requestsJson: JSON.stringify([
    { sdkApiVersion: 2, requestId: "2", operation: "scene.set", payload: { name: "shaft", property: "clip",
      value: { anchorServerTimeMs: 1055, positionMs: 4510, speed: 0 } } }
  ]) });
  await flush();
  assert.deepEqual(calls, ["ui.set", "scene.set"]);
  assert.deepEqual(worker.commands.filter(c => c.type === "respond").map(c => c.actionId), [actionId]);
  worker.reply({ version: 1, type: "result", id: actionId, result: { ...stats(), requestCount: 1, turnCount: 2 } });
  await flush();
  assert.deepEqual(completed, []);
  release();
  await Promise.all([replay, pause]);
  assert.deepEqual(completed, [1, 2]);
  client.terminate(); worker.close();
});

test("a failed panel replay rejects the snapshot in transit and the remaining queue", async () => {
  const worker = new WorkerDouble();
  const client = new PluginKernelClient(worker, []);
  const boot = client.init(module, "source", {}, 2, () => performance.now() + 5000, true,
    { pick: false, write: true, shared: [{ name: "drive", commands: [] }] });
  await confirmStart(worker);
  worker.success(); await boot;
  const snapshot = (revision: number) => client.event({ sdkApiVersion: 2, type: "shared.snapshot", channel: "drive",
    version: { epoch: 1, revision }, view: {}, reset: false }, () => true,
    { keep: 0, notBeforeMs: 0, panelReplay: revision === 1 });
  const replay = snapshot(1);
  const id = worker.id();
  const pending = [replay, snapshot(2), snapshot(3)];
  assert.equal(worker.commands.filter(command => command.type === "event").length, 2);
  worker.reply({ version: 1, type: "failed", id, channel: "bridge", failure: "kernel-protocol" });
  worker.close();
  await Promise.all(pending.map(result => assert.rejects(result, { code: "kernel-protocol" })));
});

test("UI actions and scene picks keep FIFO order and stop at the host queue limit", async () => {
  const worker = new WorkerDouble();
  const client = new PluginKernelClient(worker, []);
  const boot = client.init(module, "source", {}, 2, () => performance.now() + 5000, true, { pick: true, write: false });
  await confirmStart(worker);
  worker.success(); await boot;
  const send = (i: number, canDeliver = () => true) => client.event({ sdkApiVersion: 2, type: "ui.action", name: "go", panel: "tools",
    input: "edit", value: null, token: String(i) }, canDeliver);
  const first = [send(1), send(2), send(3)];
  for (const token of ["1", "2", "3"]) {
    const command = worker.commands.at(-1)!;
    assert.ok(command.type === "event" && command.event.type === "ui.action");
    assert.equal(command.event.token, token); worker.success();
  }
  await Promise.all(first);
  let live = true;
  const pick = (input: string, current = () => true) => client.event({ sdkApiVersion: 2, type: "scene.pick", input }, current);
  const busy = send(4), stale = assert.rejects(send(5, () => live), { code: "lease-expired" });
  const oldPick = assert.rejects(pick("old", () => live), { code: "lease-expired" });
  const fresh = send(6), picks = [pick("first"), pick("second")];
  live = false;
  worker.success();
  const next = worker.commands.at(-1)!;
  assert.ok(next.type === "event" && next.event.type === "ui.action" && next.event.token === "6");
  worker.success();
  for (const input of ["first", "second"]) {
    const command = worker.commands.at(-1)!;
    assert.ok(command.type === "event" && command.event.type === "scene.pick" && command.event.input === input);
    worker.success();
  }
  await Promise.all([busy, stale, fresh, oldPick, ...picks]);
  const pending = Array.from({ length: SANDBOX_LIMITS.requestQueueSize + 1 }, (_, i) => send(i));
  assert.equal(client.state, "ready");
  const results = await Promise.allSettled([...pending, send(100)]);
  assert.ok(results.every(result => result.status === "rejected" && result.reason.code === "host_queue_limit"));
  worker.close();
});

test("withdrawal after init was queued prevents top-level evaluation in the nested QuickJS Worker", async t => {
  const wasm = await WebAssembly.compile(Uint8Array.from(await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")))));
  const outer = new WorkerDouble();
  const client = new PluginKernelClient(outer, []);
  const boot = client.init(wasm, "throw 1;", {}, 2, () => performance.now() + 5000);
  const rejected = assert.rejects(boot, { code: "instance_closed" });
  outer.prepared(); await flush();
  const init = outer.commands.find(command => command.type === "init")!;
  assert.ok(init.startPort);
  const queued = structuredClone(init, { transfer: [init.startPort] });
  client.terminate(); outer.close(); await rejected;

  const scope = globalThis as unknown as { onmessage(event: MessageEvent<WorkerCommand>): void; postMessage(reply: WorkerReply): void; close(): void };
  for (const key of ["onmessage", "postMessage", "close"]) {
    const descriptor = Object.getOwnPropertyDescriptor(scope, key);
    t.after(() => { if (descriptor) Object.defineProperty(scope, key, descriptor); else Reflect.deleteProperty(scope, key); });
  }
  let receive!: (reply: WorkerReply) => void;
  scope.postMessage = reply => { if (reply.type !== "hello") receive(reply); };
  scope.close = () => {};
  await import("./worker.js");
  function send(data: WorkerCommand) {
    return new Promise<WorkerReply>(resolve => { receive = resolve; scope.onmessage({ data } as MessageEvent<WorkerCommand>); });
  }
  assert.equal((await send({ version: 1, id: 1, type: "prepare", wasm, approvedCapabilities: [] })).type, "prepared");
  const reply = await send({ version: 1, id: queued.id, type: "init", sdkApiVersion: 2, source: queued.source, configJson: "{}",
    startDeadlineMs: queued.startDeadlineMs, startPort: structuredClone(queued.startPort!, { transfer: [queued.startPort!] }) });
  assert.deepEqual(reply, { version: 1, id: queued.id, type: "result", ok: false, failure: "lease_expired" });
});

for (const input of [true, false])
test(`broker window: ${input ? "recheck input admission after waiting" : "wait for a late shared notice"}`, async t => {
  let now = 100;
  const worker = new WorkerDouble();
  const calls: number[] = [];
  const client = new PluginKernelClient(worker, [], undefined, { clock: () => now, dispatch(request) {
    calls.push(now);
    return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
  } });
  t.after(() => { client.terminate(); worker.close(); });
  const boot = client.init(module, "source", {}, 2, () => now + 5000, true,
    { pick: false, write: true, shared: [{ name: "drive", commands: ["mode"] }] });
  await confirmStart(worker);
  worker.success(); await boot;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const version = { epoch: 1, revision: 0 };
  let id = 0;
  const batch = (actionId: number, batchId: number, length: number) => worker.reply({
    version: 1, type: "requests", actionId, batchId, requestsJson: JSON.stringify(Array.from({ length }, () => ({
      sdkApiVersion: 2, requestId: String(++id), operation: "ui.set", payload: { panel: "panel", controls: [] }
    })))
  });
  const snapshot = client.event({ sdkApiVersion: 2, type: "shared.snapshot", channel: "drive", version, view: {}, reset: false },
    () => true, { keep: 0, notBeforeMs: now });
  const first = worker.id();
  batch(first, 1, SANDBOX_LIMITS.requestsPerSecond);
  await flush();
  worker.reply({ version: 1, type: "result", id: first, result: { ...stats(), requestCount: calls.length } });
  await snapshot;
  now += 990;
  if (input) {
    const sent = worker.commands.length;
    let allowed = true;
    const action = client.event({ sdkApiVersion: 2, type: "ui.action", name: "go", panel: "panel",
      input: "edit", value: null, token: "1" }, () => allowed);
    assert.equal(worker.commands.length, sent);
    allowed = false;
    now += 10;
    t.mock.timers.tick(10);
    await assert.rejects(action, { code: "lease-expired" });
    assert.equal(worker.commands.length, sent);
    assert.equal(client.state, "ready");
    return;
  }
  const reply = client.event({ sdkApiVersion: 2, type: "shared.outcome", channel: "drive", version,
    name: "mode", status: "busy", reason: null, value: null }, () => true);
  const second = worker.id();
  batch(second, 2, 1);
  await flush();
  assert.equal(calls.length, SANDBOX_LIMITS.requestsPerSecond);
  now += 10;
  t.mock.timers.tick(10); await flush();
  assert.equal(calls.at(-1), now);
  worker.reply({ version: 1, type: "result", id: second, result: { ...stats(), requestCount: 1 } });
  await reply;
});

test("a shared key can arrive after the gesture completes only within its original deadline", async t => {
  let now = 100;
  const worker = new WorkerDouble();
  const checks: Array<() => boolean> = [];
  const client = new PluginKernelClient(worker, [], undefined, { clock: () => now, dispatch(request, signal, valid) {
    checks.push(() => !signal.aborted && valid());
    return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
  } });
  t.after(() => { client.terminate(); worker.close(); });
  const boot = client.init(module, "source", {}, 2, () => now + 5000, true,
    { pick: false, write: true, shared: [{ name: "drive", commands: ["mode"] }] });
  await confirmStart(worker);
  worker.success(); await boot;
  const action = client.event({ sdkApiVersion: 2, type: "ui.action", name: "pause", panel: "panel",
    input: "controls", value: null, token: "1" }, () => true);
  const id = worker.id();
  worker.reply({ version: 1, type: "requests", actionId: id, batchId: 1, requestsJson: JSON.stringify([
    { sdkApiVersion: 2, requestId: "1", operation: "shared.send", payload: { name: "mode", channel: "drive",
      version: { epoch: 1, revision: 2 }, value: "pause" } },
    { sdkApiVersion: 2, requestId: "2", operation: "ui.set", payload: { panel: "panel", controls: [] } }
  ]) });
  await flush();
  worker.reply({ version: 1, type: "result", id, result: { ...stats(), requestCount: 2 } });
  await action;
  now += 355;
  assert.deepEqual(checks.map(check => check()), [true, false]);
  now += SANDBOX_LIMITS.bindingLeaseMs;
  assert.equal(checks[0](), false);
});

test("broker failure aborts other native batch work and no token/binding metadata crosses the channel", async () => {
  const worker = new WorkerDouble(); let signal!: AbortSignal;
  const client = new PluginKernelClient(worker, ["status.set"], undefined, { dispatch: (request, cancellation) => {
    if (request.requestId === "1") { signal = cancellation; return new Promise(() => {}); }
    throw new Error("private-native-token-and-error");
  } });
  const boot = client.init(module, "source"); const failed = assert.rejects(boot, { code: "host_error" });
  worker.prepared(); await flush(); const id = worker.id();
  worker.reply({ version: 1, type: "requests", actionId: id, batchId: 1, requestsJson: JSON.stringify([1, 2].map(value => ({
    sdkApiVersion: 1, requestId: String(value), operation: "status.set", payload: { text: "plain" }
  }))) });
  await failed; assert.equal(signal.aborted, true);
  const bytes = JSON.stringify(worker.commands); assert.equal(bytes.includes("private-native-token"), false); assert.equal(bytes.includes("bindingId"), false);
  worker.close();
});

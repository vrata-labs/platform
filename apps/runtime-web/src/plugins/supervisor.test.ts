import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { validateRoomPluginV2Message } from "@vrata/room-plugin-sdk";
import { PluginSupervisor, type SandboxWorker } from "./supervisor.js";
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

test("shared: a near-limit SDK command crosses the QuickJS Worker and supervisor with timing metadata", async t => {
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
  const values: unknown[] = [];
  const instance = new PluginSupervisor(worker, [], undefined, { dispatch(item) {
    assert.ok(item.operation === "shared.send");
    values.push(item.payload.value);
    return { sdkApiVersion: 1, requestId: item.requestId, ok: true, result: null };
  } });
  t.after(() => instance.terminate());
  await import("./worker.js");
  const deadline = performance.timeOrigin + performance.now() + SANDBOX_LIMITS.bindingLeaseMs;
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  port1.onmessage = () => port1.postMessage(deadline);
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
  assert.ok(turnBytes > SANDBOX_LIMITS.messageBytes);
  assert.deepEqual(values, [payload]);
  await instance.dispose();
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

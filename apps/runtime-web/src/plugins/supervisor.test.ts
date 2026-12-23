import assert from "node:assert/strict";
import { test } from "node:test";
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

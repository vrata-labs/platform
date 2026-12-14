import assert from "node:assert/strict";
import { test } from "node:test";
import { ExecutionBudget, SandboxError, SANDBOX_LIMITS, type SandboxFailure } from "./limits.js";
import { type ResourceObservation, type ResourcePhase } from "./resource-probe-contract.js";
import { runResourceProbe, type ResourceProbeDependencies } from "./resource-probe-runner.js";
import type { InstanceState, PluginActionResult } from "./supervisor.js";

const wasm = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const metadata = { runId: "unit-run", startedAt: "2026-10-06T10:00:00.000Z", device: {
  category: "other" as const, userAgent: "unit", language: "ru", viewport: { width: 1280, height: 720, pixelRatio: 1 }
} };
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

/** Virtual waits exist only in this test; concurrent sleeps share one timeline,
 * rather than each caller advancing the clock independently. */
class Timeline {
  now = 0;
  private nextId = 0;
  pending = new Map<number, { due: number; finish: () => void }>();
  sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const id = ++this.nextId;
    const finish = () => { this.pending.delete(id); signal.removeEventListener("abort", finish); resolve(); };
    this.pending.set(id, { due: this.now + ms, finish });
    signal.addEventListener("abort", finish, { once: true });
  });
  advance() {
    assert.ok(this.pending.size > 0, "campaign must have bounded pending work");
    this.now = Math.min(...[...this.pending.values()].map((job) => job.due));
    for (const job of [...this.pending.values()]) if (job.due <= this.now) job.finish();
  }
  async finish<T>(promise: Promise<T>): Promise<T> {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 6000; i++) {
      await flush();
      if (done) return promise;
      this.advance();
    }
    assert.fail("campaign failed to terminate within its bounded workload");
  }
}

type TurnKind = "init" | "event" | "dispose";
type WorkKind = "healthy" | "second" | "minute";
interface Options {
  before?: (instance: SupervisorDouble, kind: TurnKind) => void;
  error?: (instance: SupervisorDouble, kind: TurnKind) => unknown;
  duration?: (instance: SupervisorDouble, kind: TurnKind) => number;
  disableBudget?: boolean;
}
class SupervisorDouble {
  state: InstanceState = "booting";
  failure: SandboxFailure | undefined;
  wasmMemoryBytes: number | undefined;
  source = "";
  kind: WorkKind = "healthy";
  events = 0;
  inFlight = 0;
  terminated = 0;
  eventStarts: number[] = [];
  calls: TurnKind[] = [];
  module: WebAssembly.Module | undefined;
  private stop = new AbortController();
  private budget = new ExecutionBudget();
  constructor(readonly id: number, readonly timeline: Timeline, readonly options: Options) {}
  async init(module: WebAssembly.Module, source: string): Promise<PluginActionResult> {
    this.module = module; this.source = source;
    this.kind = source.includes("< 30") ? "second" : source.includes("< 12") ? "minute" : "healthy";
    const result = await this.execute("init");
    this.state = "ready";
    return result;
  }
  event(event: unknown): Promise<PluginActionResult> {
    assert.deepEqual(event, { sdkApiVersion: 1, type: "room.connection", state: "connected" });
    assert.equal(this.state, "ready");
    this.events++; this.eventStarts.push(this.timeline.now);
    return this.execute("event");
  }
  async dispose(): Promise<PluginActionResult> {
    assert.equal(this.inFlight, 0, "runner must join outstanding companion ACK before dispose");
    this.state = "disposing";
    const result = await this.execute("dispose");
    this.state = "disposed"; this.terminated++;
    this.stop.abort();
    return result;
  }
  terminate() {
    if (this.state === "failed" || this.state === "disposed") return;
    this.state = "failed"; this.failure ??= "instance_closed";
    this.terminated++; this.stop.abort();
  }
  fail(code: SandboxFailure) { this.failure = code; this.terminate(); }
  private async execute(kind: TurnKind): Promise<PluginActionResult> {
    this.calls.push(kind); this.inFlight++;
    try {
      this.options.before?.(this, kind);
      const executionMs = kind === "event" ? this.kind === "second" ? 30 : this.kind === "minute" ? 12 : 1 : 1;
      const duration = this.options.duration?.(this, kind) ?? (kind === "init" ? 7 : kind === "dispose" ? 2 : executionMs);
      await this.timeline.sleep(duration, this.stop.signal);
      if (this.stop.signal.aborted) throw new SandboxError(this.failure ?? "instance_closed");
      const customError = this.options.error?.(this, kind);
      if (customError !== undefined) throw customError;
      if (kind === "event" && !this.options.disableBudget) {
        const code = this.budget.charge(this.timeline.now, executionMs);
        if (code) throw new SandboxError(code);
      }
      this.wasmMemoryBytes = SANDBOX_LIMITS.wasmInitialMemoryBytes + (this.id % 3) * 65536;
      return { requests: [], executionMs, maxTurnExecutionMs: executionMs, turnCount: 1, requestCount: 0,
        jobs: 0, wasmMemoryBytes: this.wasmMemoryBytes, lifecycle: "fulfilled" };
    } catch (error) {
      this.failure = error instanceof SandboxError ? error.code : "native_failure";
      this.terminate();
      throw error;
    } finally { this.inFlight--; }
  }
}

function harness(options: Options = {}) {
  const timeline = new Timeline(), instances: SupervisorDouble[] = [];
  const progress: { phase: ResourcePhase; completed: number; total: number }[] = [];
  let loads = 0;
  const deps: ResourceProbeDependencies = {
    async loadWasm() { loads++; await timeline.sleep(5, new AbortController().signal); return wasm; },
    createInstance() { const instance = new SupervisorDouble(instances.length, timeline, options); instances.push(instance); return instance; },
    clock: () => timeline.now, sleep: timeline.sleep, crossOriginIsolated: false,
    onProgress(phase, completed, total) { progress.push({ phase, completed, total }); }
  };
  return { timeline, instances, deps, progress, get loads() { return loads; } };
}
function clean(result: ResourceObservation, h: ReturnType<typeof harness>) {
  assert.equal(result.activeAfterCleanup, 0);
  assert.equal(result.instancesCreated, h.instances.length);
  assert.equal(result.instancesClosed, h.instances.length);
  assert.ok(h.instances.every((instance) => instance.terminated === 1 && instance.inFlight === 0));
  assert.equal(h.timeline.pending.size, 0, "all injected sleep timers and listeners are released");
}

test("a failed concurrent companion ping aborts a still-pending primary", async () => {
  const h = harness({
    error: (instance, kind) => instance.id === 0 && kind === "event" ? new SandboxError("worker_error") : undefined,
    duration: (instance, kind) => instance.id === 1 ? 100 : kind === "init" ? 7 : 1
  });
  const result = await h.timeline.finish(runResourceProbe(h.deps, metadata));
  assert.equal(result.failure, "worker_error"); assert.equal(result.abort, null);
  assert.equal(result.companionFailure, "worker_error");
  assert.equal(result.companionPings[0].failure, "worker_error"); assert.equal(result.companionPings[0].latencyMs, null);
  assert.equal(result.cycles.length, 1); assert.equal(result.cycles[0].failure, null); assert.equal(result.cycles[0].init, null);
  assert.equal(result.instancesCreated, 2); clean(result, h);
});

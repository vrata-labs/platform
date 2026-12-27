import {
  ROOM_PLUGIN_LIMITS, validateRoomPluginRequest,
  validateRoomPluginData, validateRoomPluginCapabilities, validateRoomPluginResponse, parseRoomPluginJson, RoomPluginValidationError,
  roomPluginUtf8ByteLength, type RoomPluginConfig, type RoomPluginRequest, type RoomPluginCapability
} from "@vrata/room-plugin-sdk";
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule, VmCallResult } from "quickjs-emscripten-core";
import { allowsLocalEvent, validateSandboxEvent, validateSandboxRequest, type SandboxRequest } from "./ui-protocol.js";
import { ExecutionBudget, SANDBOX_FAILURES, SANDBOX_LIMITS, SandboxError, type SandboxFailure } from "./limits.js";
import { VM_BOOTSTRAP } from "./vm-bootstrap.js";

export interface VmTurn {
  /** Bits in shared grant order, acknowledged only after the lifecycle succeeds. */
  deliveredSnapshots?: number;
  deliveredResets?: number;
  deferredPanel?: boolean;
  requests: SandboxRequest[]; executionMs: number; jobs: number;
  lifecycle: "fulfilled" | "pending";
  /** Actual WASM buffer size, NOT VM heap usage or total Worker/browser memory. */
  wasmMemoryBytes: number;
}
export interface VmOptions { clock?: () => number; approvedCapabilities: readonly RoomPluginCapability[] }

// Fixed platform program, never supplied by an author or room. It exercises the
// ESM/FFI, Promise-job and bounded status serializer paths in a disposable realm.
const TRUSTED_PREPARE_MODULE = `
  export function init(context) { return context.sdk.status.set("trusted prepare init"); }
  export async function onEvent(event, context) {
    await Promise.resolve();
    await context.sdk.status.set("trusted prepare event");
  }
  export function dispose() {}
`;

/** One QuickJS runtime/context per instance. Only bounded strings produced by
 * retained trusted closures may cross the VM boundary; never unwrapResult/dump.
 */
export class PluginVm {
  private readonly runtime: QuickJSRuntime;
  private readonly vm: QuickJSContext;
  private readonly clock: () => number;
  private readonly budget = new ExecutionBudget();
  private readonly helpers = new Map<string, QuickJSHandle>();
  private started = 0;
  get turnStartedMs() { return this.started; }
  private active = false;
  private firstComputation = true;
  private phase: "new" | "initializing" | "ready" | "event" | "disposing" | "disposed" = "new";
  private lifecycleHandle?: QuickJSHandle;
  private closed = false;
  private interrupts = 0;
  private jobs = 0;
  private interrupted?: SandboxFailure;
  private initDeadlineMs?: number;
  private bootstrapping = false;
  private readonly approvedCapabilities: readonly RoomPluginCapability[];

  static warmup(module: Pick<QuickJSWASMModule, "newContext" | "getWasmMemory">): void {
    const warm = new PluginVm(module, { approvedCapabilities: ["status.set"] });
    try { warm.prepare(); warm.prepareNativePaths(); }
    finally { warm.close(); }
  }

  private prepareNativePaths(): void {
    // Keep prepare's original start/deadline: this is not another guest turn and
    // cannot extend the existing trusted prepare budget. No guest callbacks or
    // host effects are reused; static warmup destroys this whole context/runtime.
    this.active = this.bootstrapping = true;
    try {
      this.guard();
      this.withStrings(["{}", JSON.stringify(this.approvedCapabilities)], (args) => this.call("configure", args).dispose());
      this.begin();
      const namespace = this.result(this.vm.evalCode(TRUSTED_PREPARE_MODULE, "trusted-prepare.mjs", { type: "module" }));
      try { this.settled(namespace, (exports) => this.call("bind", [exports]).dispose()); }
      finally { namespace.dispose(); }
      for (const name of ["init", "onEvent", "dispose"]) {
        const result = this.invoke(name);
        try {
          this.drain();
          const collected = this.call("collect");
          let requests: RoomPluginRequest[];
          try { requests = JSON.parse(this.vm.getString(collected)).map(validateRoomPluginRequest); }
          finally { collected.dispose(); }
          if (requests.some(request => request.operation !== "status.set")) throw new SandboxError("capability_denied");
          if (requests.length) this.withStrings([JSON.stringify(requests.map(request => ({ sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null })))],
            args => this.call("deliver", args).dispose());
          this.settled(result, (value) => this.call("validateReturn", [value]).dispose());
        }
        finally { result.dispose(); }
        this.drain();
        this.checkStickyFailure();
        const collected = this.call("collect");
        try {
          // Trusted program + the same budgeted VM serializer, never guest dump.
          const requests = JSON.parse(this.vm.getString(collected)) as unknown[];
          for (const request of requests) validateRoomPluginRequest(request);
        } finally { collected.dispose(); }
        this.guard();
      }
    } finally { this.active = this.bootstrapping = false; }
  }

  constructor(private readonly module: Pick<QuickJSWASMModule, "newContext" | "getWasmMemory">, options: VmOptions) {
    try { this.approvedCapabilities = validateRoomPluginCapabilities(options?.approvedCapabilities); }
    catch { throw new SandboxError("invalid_input"); }
    this.clock = options.clock ?? (() => performance.now());
    // newContext owns its otherwise-private runtime (the official tracked
    // newRuntime wrapper in 0.32.0 loses ownedLifetimes in module.newRuntime).
    this.vm = module.newContext();
    this.runtime = this.vm.runtime;
    this.runtime.setMemoryLimit(SANDBOX_LIMITS.vmHeapBytes);
    this.runtime.setMaxStackSize(SANDBOX_LIMITS.vmStackBytes);
    this.runtime.removeModuleLoader();
    this.runtime.setInterruptHandler(() => {
      if (!this.active) { this.interrupted = "execution_timeout"; return true; }
      this.interrupted ??= this.checkDeadline();
      if (++this.interrupts > SANDBOX_LIMITS.interruptsPerTurn) this.interrupted ??= "interrupt_limit";
      return !!this.interrupted;
    });
  }

  /** Trusted primordial capture is part of bounded boot, before guest init. */
  prepare(): void {
    if (this.closed || this.helpers.size) throw new SandboxError("invalid_lifecycle");
    this.started = this.clock();
    this.active = this.bootstrapping = true;
    this.interrupted = undefined;
    this.interrupts = 0;
    try {
      const root = this.result(this.vm.evalCode(VM_BOOTSTRAP, "platform-bootstrap.js", { type: "global" }));
      try {
        for (const name of ["configure", "bind", "begin", "invoke", "validateReturn", "collect", "deliveredSnapshots", "deliveredResets", "deferredPanel", "pending", "deliver", "code", "exceptionCode"]) this.helpers.set(name, this.vm.getProp(root, name));
      } finally { root.dispose(); }
      this.guard();
    } catch (error) {
      try { this.close(); } catch { /* Worker termination is the outer boundary. */ }
      throw error instanceof SandboxError ? error : new SandboxError("native_failure");
    } finally { this.active = this.bootstrapping = false; }
  }

  private ui = false;
  private access?: import("./ui-protocol.js").LocalAccess;
  init(source: string, config: RoomPluginConfig = {}, sdkApiVersion: 1 | 2 = 1, startDeadlineMs?: number, ui = false,
    access?: import("./ui-protocol.js").LocalAccess): VmTurn {
    if (!this.closed && !this.helpers.size) this.prepare();
    return this.turn(() => {
      if (this.phase !== "new") throw new SandboxError("invalid_lifecycle");
      if (typeof source !== "string" || source.length > ROOM_PLUGIN_LIMITS.artifactBytes || roomPluginUtf8ByteLength(source) > ROOM_PLUGIN_LIMITS.artifactBytes) throw new SandboxError("invalid_input");
      const safeConfig = validateRoomPluginData(config);
      if (safeConfig === null || Array.isArray(safeConfig) || typeof safeConfig !== "object" ||
          Object.values(safeConfig).some((value) => !["string", "number", "boolean"].includes(typeof value))) throw new SandboxError("invalid_input");
      if (sdkApiVersion !== 1 && (sdkApiVersion !== 2 || this.approvedCapabilities.length)) throw new SandboxError("invalid_input");
      this.ui = sdkApiVersion === 2 && ui === true;
      this.access = sdkApiVersion === 2 ? access : undefined;
      this.withStrings([JSON.stringify(safeConfig), JSON.stringify(this.approvedCapabilities), String(sdkApiVersion), String(this.ui),
        String(this.access?.write), String(this.access?.series), String(this.access?.minPublicPeriodMs ?? 0),
        JSON.stringify(this.access?.shared ?? [])], (args) => {
        this.call("configure", args).dispose();
      });
      this.begin();
      if (sdkApiVersion === 2) {
        if (startDeadlineMs === undefined || !Number.isFinite(startDeadlineMs)) throw new SandboxError("lease_expired");
        this.initDeadlineMs = startDeadlineMs;
        this.guard();
      }
      const namespace = this.result(this.vm.evalCode(source, "room-plugin.mjs", { type: "module" }));
      try {
        this.settled(namespace, (exports) => { this.call("bind", [exports]).dispose(); });
      } finally { namespace.dispose(); }
      this.phase = "initializing";
      this.guard();
      this.lifecycleHandle = this.invoke("init");
    });
  }

  event(eventJson: string, pacedSnapshot = false, panelReadyMs = 0, panelReplay = false): VmTurn {
    return this.turn(() => {
      if (this.phase !== "ready") throw new SandboxError("invalid_lifecycle");
      const event = validateSandboxEvent(parseRoomPluginJson(eventJson));
      if (!allowsLocalEvent(event, this.ui, this.access)) throw new SandboxError("capability_denied");
      this.begin(pacedSnapshot && event.type === "shared.snapshot", panelReadyMs, panelReplay);
      this.phase = "event";
      this.lifecycleHandle = this.invoke("onEvent", eventJson);
    });
  }

  dispose(): VmTurn {
    return this.turn(() => {
      if (this.phase !== "ready") throw new SandboxError("invalid_lifecycle");
      this.begin(); this.phase = "disposing"; this.lifecycleHandle = this.invoke("dispose");
    });
  }

  respond(responsesJson: string): VmTurn {
    return this.turn(() => {
      if (!this.lifecycleHandle || !["initializing", "event", "disposing"].includes(this.phase)) throw new SandboxError("invalid_lifecycle");
      const responses = parseRoomPluginJson(responsesJson);
      if (!Array.isArray(responses) || !responses.length || responses.length > SANDBOX_LIMITS.requestQueueSize) throw new SandboxError("invalid_input");
      const validated = responses.map(validateRoomPluginResponse);
      this.begin(); this.withStrings([JSON.stringify(validated)], args => this.call("deliver", args).dispose());
    });
  }

  /** Fatal shutdown skips guest dispose entirely. Idempotent; no restart loop. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lifecycleHandle?.dispose(); this.lifecycleHandle = undefined;
    for (const handle of this.helpers.values()) handle.dispose();
    this.helpers.clear();
    try { this.vm.dispose(); } finally { if (this.runtime.alive) this.runtime.dispose(); }
  }

  private checkDeadline(now = this.clock()): SandboxFailure | undefined {
    if (this.initDeadlineMs !== undefined && !(performance.timeOrigin + now < this.initDeadlineMs)) return "lease_expired";
    const elapsed = Math.max(0, now - this.started);
    if (elapsed > (this.bootstrapping ? SANDBOX_LIMITS.workerModuleLoadDeadlineMs : SANDBOX_LIMITS.handlerBudgetMs)) return "execution_timeout";
    if (!this.firstComputation) return this.budget.check(now, elapsed);
    return undefined;
  }

  private guard(now?: number): void {
    this.interrupted ??= this.checkDeadline(now);
    if (this.interrupted) throw new SandboxError(this.interrupted);
  }

  private turn(action: () => void): VmTurn {
    if (this.closed) throw new SandboxError("instance_closed");
    this.started = this.clock();
    this.active = true;
    this.interrupted = undefined;
    this.interrupts = this.jobs = 0;
    try {
      this.guard();
      action();
      this.drain();
      this.guard();
      this.checkStickyFailure();
      const lifecycle = this.lifecycleState();
      // collect() is the VM serializer, not JSON dump of arbitrary guest values.
      const collected = this.call("collect");
      let json: string;
      try { this.guard(); json = this.vm.getString(collected); } finally { collected.dispose(); }
      const requests = parseRoomPluginJson(json, { maxDepth: SANDBOX_LIMITS.dataDepth + 1 });
      if (!Array.isArray(requests) || requests.length > SANDBOX_LIMITS.requestQueueSize) throw new SandboxError("worker_protocol");
      const parsed = requests.map(request => this.ui || this.access?.write || this.access?.series || this.access?.shared ? validateSandboxRequest(request) : validateRoomPluginRequest(request));
      let deliveredSnapshots = 0, deliveredResets = 0, deferredPanel = false;
      if (this.access?.shared && lifecycle === "fulfilled") {
        const snapshots = this.call("deliveredSnapshots");
        try { deliveredSnapshots = this.vm.getNumber(snapshots); } finally { snapshots.dispose(); }
        const bits = this.call("deliveredResets");
        try { deliveredResets = this.vm.getNumber(bits); } finally { bits.dispose(); }
        const deferred = this.call("deferredPanel");
        try { deferredPanel = this.vm.getNumber(deferred) === 1; } finally { deferred.dispose(); }
      }
      const wasmMemoryBytes = this.module.getWasmMemory().buffer.byteLength;
      const ended = this.clock();
      this.guard(ended);
      if (lifecycle === "fulfilled") this.initDeadlineMs = undefined;
      const executionMs = Math.max(0, ended - this.started);
      if (executionMs > SANDBOX_LIMITS.handlerBudgetMs) throw new SandboxError("execution_timeout");
      if (!this.firstComputation) {
        const failure = this.budget.charge(ended, executionMs);
        if (failure) throw new SandboxError(failure);
      }
      this.firstComputation = false;
      const turn = { requests: parsed, executionMs, jobs: this.jobs, wasmMemoryBytes, lifecycle,
        ...(deliveredSnapshots ? { deliveredSnapshots } : {}),
        ...(deferredPanel ? { deferredPanel } : {}),
        ...(deliveredResets ? { deliveredResets } : {}) };
      if (this.phase === "disposed") this.close();
      return turn;
    } catch (error) {
      // Do not stringify unknown native errors or inspect live guest exceptions.
      const failure = error instanceof SandboxError ? error : new SandboxError(error instanceof RoomPluginValidationError ? "invalid_input" : "native_failure");
      try { this.close(); } catch { /* Preserve the bounded original failure. */ }
      throw failure;
    } finally { this.active = false; }
  }

  private begin(pacedSnapshot = false, panelReadyMs = 0, panelReplay = false): void {
    const now = this.vm.newNumber(this.started);
    const ready = this.vm.newNumber(panelReadyMs);
    const mode = this.phase === "event" ? this.vm.undefined : pacedSnapshot ? this.vm.true : this.vm.false;
    try { this.call("begin", [now, mode, ready, panelReplay ? this.vm.true : this.vm.false]).dispose(); } finally { now.dispose(); ready.dispose(); }
  }

  private lifecycleState(): "fulfilled" | "pending" {
    if (!this.lifecycleHandle) throw new SandboxError("invalid_lifecycle");
    const state = this.vm.getPromiseState(this.lifecycleHandle);
    if (state.type === "rejected") { this.result({ error: state.error } as VmCallResult<QuickJSHandle>); throw new SandboxError("guest_exception"); }
    if (state.type === "fulfilled") {
      try { this.call("validateReturn", [state.value]).dispose(); }
      finally { if (!state.notAPromise) state.value.dispose(); }
    }
    const pending = this.call("pending");
    let count: number;
    try { count = this.vm.getNumber(pending); } finally { pending.dispose(); }
    if (!Number.isInteger(count) || count < 0 || count > SANDBOX_LIMITS.requestQueueSize) throw new SandboxError("worker_protocol");
    if (count) return "pending";
    if (state.type === "pending") throw new SandboxError("pending_promise");
    this.lifecycleHandle.dispose(); this.lifecycleHandle = undefined;
    this.phase = this.phase === "disposing" ? "disposed" : "ready";
    return "fulfilled";
  }

  private invoke(name: string, json = "null"): QuickJSHandle {
    return this.withStrings([name, json], (args) => this.call("invoke", args));
  }

  private withStrings<T>(strings: string[], action: (handles: QuickJSHandle[]) => T): T {
    const handles: QuickJSHandle[] = [];
    try { for (const value of strings) handles.push(this.vm.newString(value)); return action(handles); }
    finally { for (const handle of handles) handle.dispose(); }
  }

  private call(name: string, args: QuickJSHandle[] = []): QuickJSHandle {
    this.guard();
    const helper = this.helpers.get(name);
    if (!helper) throw new SandboxError("invalid_lifecycle");
    return this.result(this.vm.callFunction(helper, this.vm.undefined, args));
  }

  private checkStickyFailure(): void {
    const helper = this.helpers.get("code");
    if (!helper) return;
    this.guard();
    const result = this.vm.callFunction(helper, this.vm.undefined);
    if (result.error) { result.error.dispose(); throw new SandboxError(this.interrupted ?? "guest_exception"); }
    try {
      // Trusted closure returns ONLY a fixed code, never any guest string.
      const code = this.vm.getString(result.value);
      if (code && (SANDBOX_FAILURES as readonly string[]).includes(code)) throw new SandboxError(code as SandboxFailure);
    } finally { result.value.dispose(); }
  }

  private result(result: VmCallResult<QuickJSHandle>): QuickJSHandle {
    if (!result.error) return result.value;
    try {
      this.guard();
      this.checkStickyFailure();
      const formatter = this.helpers.get("exceptionCode");
      if (formatter) {
        const diagnostic = this.vm.callFunction(formatter, this.vm.undefined, result.error);
        try {
          this.guard();
          if (!diagnostic.error) {
            const code = this.vm.getString(diagnostic.value);
            if (code === "memory_exhausted" || code === "stack_exhausted") throw new SandboxError("guest_exception", code);
          }
        } finally { diagnostic.dispose(); }
      }
      throw new SandboxError("guest_exception");
    } finally { result.error.dispose(); }
  }

  private drain(): void {
    while (this.runtime.hasPendingJob()) {
      this.guard();
      if (++this.jobs > SANDBOX_LIMITS.jobsPerTurn) throw new SandboxError("job_limit");
      const result = this.runtime.executePendingJobs(1);
      if (result.error) {
        try { this.guard(); this.checkStickyFailure(); throw new SandboxError("guest_exception"); }
        finally { result.error.dispose(); }
      }
      result.dispose();
    }
  }

  private settled(handle: QuickJSHandle, use: (value: QuickJSHandle) => void): void {
    this.drain();
    this.guard();
    const state = this.vm.getPromiseState(handle);
    if (state.type === "pending") throw new SandboxError("pending_promise");
    if (state.type === "rejected") { this.result({ error: state.error } as VmCallResult<QuickJSHandle>); return; }
    // In 0.32.0 the notAPromise branch borrows the input handle; it does not dup.
    try { use(state.value); } finally { if (!state.notAPromise) state.value.dispose(); }
  }
}

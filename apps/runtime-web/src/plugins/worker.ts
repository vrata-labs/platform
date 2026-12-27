import { parseRoomPluginJson, roomPluginUtf8ByteLength, RoomPluginValidationError, validateRoomPluginCapabilities, type RoomPluginConfig } from "@vrata/room-plugin-sdk";
import { createPluginQuickJS } from "./quickjs-module.js";
import { SANDBOX_LIMITS, SandboxError } from "./limits.js";
import { PluginVm } from "./vm.js";
import type { WorkerCommand, WorkerReply } from "./protocol.js";
import { snapshotDeadline, waitForSnapshotWindow } from "./kernel-protocol.js";

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkerCommand>) => void) | null;
  postMessage(reply: WorkerReply): void;
  close(): void;
};
let instance: PluginVm | undefined;
let prepared = false;
let initialized = false;
let disposing = false;
let busy = false;
let awaitingResponse = false;
let nextSnapshot: Extract<WorkerCommand, { type: "event" }> | undefined;
let failed = false;
const requestTimes: number[] = [];

async function confirmStart(port?: MessagePort, deadline?: number): Promise<number> {
  if (!port || deadline === undefined || !Number.isFinite(deadline)) throw new SandboxError("lease_expired");
  try {
    const current = await new Promise<number>((resolve, reject) => {
      port.onmessage = event => resolve(event.data);
      port.onmessageerror = () => reject(new SandboxError("lease_expired"));
      port.postMessage("start");
    });
    if (!Number.isFinite(current)) throw new SandboxError("lease_expired");
    return Math.min(deadline, current);
  } finally { port.close(); }
}

async function command(message: WorkerCommand): Promise<void> {
  if (failed) return;
  const id = message?.id;
  try {
    if (!Number.isSafeInteger(id) || id < 1 || message.version !== 1 || busy || (awaitingResponse && message.type !== "respond"))
      throw new SandboxError("worker_protocol");
    busy = true;
    let turn;
    if (message.type === "prepare") {
      const preparationStarted = performance.now();
      if (prepared || !(message.wasm instanceof WebAssembly.Module)) throw new SandboxError("invalid_input");
      const approvedCapabilities = validateRoomPluginCapabilities(message.approvedCapabilities);
      prepared = true;
      const module = await createPluginQuickJS(message.wasm);
      PluginVm.warmup(module);
      instance = new PluginVm(module, { approvedCapabilities });
      instance.prepare();
      scope.postMessage({ version: 1, type: "prepared", id, wasmMemoryBytes: module.getWasmMemory().buffer.byteLength,
        prepareMs: performance.now() - preparationStarted });
      return;
    }
    if (message.type === "event" && message.keep !== undefined) {
      await waitForSnapshotWindow(snapshotDeadline(requestTimes, message.keep), () => performance.now());
    }
    if (message.type === "init") {
      if (!instance || initialized || (message.sdkApiVersion !== 1 && message.sdkApiVersion !== 2) ||
          typeof message.source !== "string" || message.source.length > SANDBOX_LIMITS.artifactBytes || roomPluginUtf8ByteLength(message.source) > SANDBOX_LIMITS.artifactBytes ||
          typeof message.configJson !== "string") throw new SandboxError("invalid_input");
      initialized = true;
      const config = parseRoomPluginJson(message.configJson) as RoomPluginConfig;
      const deadline = message.sdkApiVersion === 2 ? await confirmStart(message.startPort, message.startDeadlineMs) : undefined;
      if (deadline !== undefined) scope.postMessage({ version: 1, type: "start-confirmed", id });
      turn = instance.init(message.source, config, message.sdkApiVersion, deadline, message.ui, message.scene);
    } else {
      if (!instance || !initialized) throw new SandboxError("invalid_lifecycle");
      if (message.type === "event") turn = instance.event(message.eventJson, message.keep !== undefined,
        message.panelReadyMs === undefined ? undefined : message.panelReadyMs - performance.timeOrigin, message.panelReplay);
      else if (message.type === "respond") turn = instance.respond(message.responsesJson);
      else if (message.type === "dispose") { disposing = true; turn = instance.dispose(); }
      else throw new SandboxError("worker_protocol");
    }
    if (turn.requests.length) {
      requestTimes.push(...Array(turn.requests.length).fill(instance.turnStartedMs));
      requestTimes.splice(0, Math.max(0, requestTimes.length - SANDBOX_LIMITS.requestsPerSecond));
    }
    const turnJson = JSON.stringify(turn);
    if (roomPluginUtf8ByteLength(turnJson) > SANDBOX_LIMITS.workerTurnBytes) throw new SandboxError("message_too_large");
    awaitingResponse = turn.lifecycle === "pending";
    scope.postMessage({ version: 1, type: "result", id, ok: true, turnJson });
    if (disposing && turn.lifecycle === "fulfilled") { failed = true; scope.close(); }
  } catch (error) {
    failed = true;
    // Never echo an exception, stack, source, arbitrary message or getter.
    const failure = error instanceof SandboxError ? error.code : error instanceof RoomPluginValidationError ? "invalid_input" : "native_failure";
    try { instance?.close(); } catch { /* Supervisor destroys the entire worker. */ }
    scope.postMessage({ version: 1, type: "result", id, ok: false, failure,
      ...(error instanceof SandboxError && error.exceptionHint ? { exceptionHint: error.exceptionHint } : {}) });
    scope.close();
  } finally {
    busy = false;
    if (!failed && !awaitingResponse && nextSnapshot) {
      const next = nextSnapshot;
      nextSnapshot = undefined;
      void command(next);
    }
  }
}

scope.onmessage = ({ data }) => {
  // Only transport may overlap a panel replay. Resume all its pending
  // SDK calls before entering the next snapshot, even after multiple turns.
  if ((busy || awaitingResponse) && data?.type === "event" && data.keep !== undefined && !nextSnapshot) {
    nextSnapshot = data;
    return;
  }
  void command(data);
};
scope.postMessage({ version: 1, type: "hello", moduleAgeMs: performance.now() });

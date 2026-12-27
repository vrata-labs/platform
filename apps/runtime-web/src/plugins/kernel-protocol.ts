import type { RoomPluginCapability, RoomPluginConfig } from "@vrata/room-plugin-sdk";
import type { LocalAccess, SandboxEvent } from "./ui-protocol.js";
import { SANDBOX_LIMITS, SandboxError, type GuestExceptionHint, type SandboxFailure, type SandboxHostPhase } from "./limits.js";
import type { PluginActionResult } from "./supervisor.js";

export type KernelBridgeFailure = "kernel-transport-timeout" | "kernel-unsupported" | "kernel-protocol";
/** Broker deadline and number of newer SDK calls allowed to remain in the window. */
export interface SnapshotWindow { notBeforeMs: number; keep: number; panelReadyMs?: number; panelReplay?: boolean }
export type KernelCommand =
  | { version: 1; id: number; type: "prepare"; wasm: WebAssembly.Module; approvedCapabilities: readonly RoomPluginCapability[] }
  | { version: 1; id: number; type: "init"; sdkApiVersion: 1 | 2; ui?: boolean; scene?: import("./ui-protocol.js").LocalAccess; startDeadlineMs?: number; startPort?: MessagePort; source: string; config: RoomPluginConfig }
  | { version: 1; id: number; type: "event"; event: SandboxEvent; window?: SnapshotWindow }
  | { version: 1; id: number; type: "dispose" }
  | { version: 1; type: "respond"; actionId: number; batchId: number; responsesJson: string }
  | { version: 1; type: "terminate" };
export type KernelReply =
  | { version: 1; type: "prepared"; id: number; wasmMemoryBytes: number; startupTiming: KernelStartupTiming }
  | { version: 1; type: "result"; id: number; result: PluginActionResult }
  | { version: 1; type: "failed"; id: number | null; channel: "sandbox"; failure: SandboxFailure; exceptionHint?: GuestExceptionHint; hostPhase?: SandboxHostPhase; wasmMemoryBytes?: number; startupTiming?: KernelStartupTiming }
  | { version: 1; type: "failed"; id: number | null; channel: "bridge"; failure: KernelBridgeFailure }
  | { version: 1; type: "requests"; actionId: number; batchId: number; requestsJson: string }
  | { version: 1; type: "cancel"; actionId: number; batchId: number }
  | { version: 1; type: "closed" };
export interface KernelStartupTiming { moduleAgeMs: number | null; prepareMs: number | null }

/** Transport observation is not the guest's security watchdog. The kernel's
 * 3s/500ms/5s limits remain inside the independent trusted Worker. */
export const KERNEL_TRANSPORT_TIMEOUT_MS = 10_000;
export const KERNEL_TERMINATE_ACK_MS = 3000;
export const KERNEL_EFFECT_MARGIN_MS = 1;

/** Requests are delivered in order. Expire the same prefix at each boundary. */
export function snapshotDeadline(times: readonly number[], keep: number) {
  const last = times.at(-1 - keep);
  return last === undefined ? 0 : last + 1000;
}

/** A snapshot can temporarily occupy the last SDK slot. */
export function firstSlotDeadline(times: readonly number[]) {
  return snapshotDeadline(times, SANDBOX_LIMITS.requestsPerSecond - 1);
}

export function isSharedNotice(event: SandboxEvent) {
  return event.type === "shared.outcome" || event.type === "shared.conflict";
}

export function isSharedInput(event: SandboxEvent, shared: LocalAccess["shared"]) {
  return !!shared?.length && (event.type === "ui.action" || event.type === "scene.pick");
}

export function snapshotCapacity(writable: boolean, required: number, leadingBatch = false) {
  const limit = SANDBOX_LIMITS.requestsPerSecond;
  if (required > limit) throw new SandboxError("bridge_rate_limit");
  // A single channel may use both notice slots for the leading writes.
  // Notices wait for a free slot; continuations restore the full reserve.
  return writable && !leadingBatch ? Math.max(required, limit - 2) : limit;
}

/** A continuation may spend more than the initial track reservation. Only
 * older actions can delay it: the entire snapshot has one fixed allowance. */
export function snapshotBatchDeadline(times: readonly number[], issued: number, count: number,
  shared: LocalAccess["shared"], now: number) {
  const writable = !!shared?.some(channel => channel.commands.length);
  const capacity = snapshotCapacity(writable, issued + count, !issued && shared?.length === 1);
  const reserved = snapshotDeadline(times, capacity - count);
  // Channel handoffs can redistribute an entire batch within the transport margin.
  if (shared && shared.length > 1 && reserved > now && reserved - now <= SANDBOX_LIMITS.workerResponseDeadlineMs / 2)
    return snapshotDeadline(times, SANDBOX_LIMITS.requestsPerSecond - count);
  return reserved;
}

/** Transport and the SDK window run concurrently. Timers may wake early. */
export async function waitForSnapshotWindow(notBeforeMs: number,
  clock = () => performance.timeOrigin + performance.now(),
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {
  for (;;) {
    const remaining = notBeforeMs - clock();
    if (remaining <= 0) return;
    await wait(Math.ceil(remaining));
  }
}

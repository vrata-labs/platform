import { ROOM_PLUGIN_LIMITS, type RoomPluginResponse, type RoomPluginV2CapabilitySelection } from "@vrata/room-plugin-sdk";
import { validateSandboxRequest, type SandboxRequest } from "./ui-protocol.js";
import type { createPluginUiView } from "./ui-view.js";
import type { RoomPluginRuntimeBinding } from "./runtime-dto.js";
import type { RoomPluginTokenProof } from "./token-bound.js";
import type { RoomPluginBindingLease } from "./lease.js";
import { RoomPluginRuntimeError } from "./runtime-errors.js";
import type { RoomPluginSeatOutcome } from "./seat-adapter.js";

/** Per-instance facade of the platform seat adapter; the owner is fixed by the host, not the guest. */
export interface RoomPluginSeatingPort {
  claim(seatId: string): Promise<RoomPluginSeatOutcome>;
  cancel(): void;
}

/** Inputs stay in the main-thread realm. Only serialized SDK requests/responses
 * cross the Worker boundary; no token, binding identity or permission is supplied by a guest. */
export function createRoomPluginBroker(input: {
  binding: RoomPluginRuntimeBinding;
  currentBinding(): RoomPluginRuntimeBinding | null;
  available(): boolean;
  proof(): RoomPluginTokenProof | null;
  lease: RoomPluginBindingLease;
  status(text: string): void;
  ui?: { selection: RoomPluginV2CapabilitySelection; view: ReturnType<typeof createPluginUiView> };
  scene?: ReturnType<import("./scene-adapter.js").PluginSceneAdapter["bind"]>;
  shared?: ReturnType<typeof import("./shared-client.js").sharedClient>;
  /** Absent when the room-state server cannot correlate claims: seating then stays capability-denied. */
  seating?: RoomPluginSeatingPort | null;
  setEffectEnabled?(effectId: string, enabled: boolean): boolean;
  clock?: () => number;
}) {
  const clock = input.clock ?? (() => performance.now());
  let requestTimes: number[] = [], statusTimes: number[] = [], lastNow = -Infinity;
  return (raw: SandboxRequest, signal: AbortSignal, canCommit: () => boolean = () => true, actionToken?: string,
    remainingMs: number = ROOM_PLUGIN_LIMITS.bindingLeaseMs): RoomPluginResponse | Promise<RoomPluginResponse> => {
    let request: SandboxRequest;
    try { request = validateSandboxRequest(raw); } catch { throw new RoomPluginRuntimeError("host-unavailable"); }
    const denied = (error: Extract<RoomPluginResponse, { ok: false }>["error"]): RoomPluginResponse =>
      ({ sdkApiVersion: 1, requestId: request.requestId, ok: false, error });
    if (signal.aborted || !canCommit()) return denied("cancelled");
    const binding = input.currentBinding(), expected = input.binding;
    if (!binding || binding.bindingId !== expected.bindingId || binding.generation !== expected.generation
      || binding.bindingRevision !== expected.bindingRevision || binding.artifactSha256 !== expected.artifactSha256) return denied("stale-generation");
    if (!!binding.client !== (request.sdkApiVersion === 2) || !!expected.client !== !!binding.client) return denied("capability-denied");
    if (!input.available()) return denied("offline");
    const now = clock();
    if (!Number.isFinite(now) || now < 0 || now < lastNow) throw new RoomPluginRuntimeError("host-unavailable");
    lastNow = now;
    const proof = input.proof();
    if (!proof || now >= proof.deadlineMs) return denied("lease-expired");
    const capability = request.sdkApiVersion === 2 ? (request.operation === "shared.send" ? "shared.command.send"
      : request.operation === "scene.set" || request.operation === "scene.setClipPair" ? "view.scene"
      : request.operation === "series.set" ? "view.series" : "view.ui") : request.operation;
    if (request.sdkApiVersion === 1 && (!binding.approvedCapabilities.includes(request.operation)
      || !expected.approvedCapabilities.includes(request.operation))) return denied("capability-denied");
    if (request.operation === "shared.send" && !expected.client?.shared?.some(ref =>
      ref.name === request.payload.channel && ref.commands.includes(request.payload.name))) return denied("capability-denied");
    if (!input.lease.authorize(binding, capability)) return denied("lease-expired");
    const permit = input.lease.authorize(expected, capability);
    if (!permit || !input.lease.isCurrent(permit)) return denied("lease-expired");
    requestTimes = requestTimes.filter(time => now < time + 1000);
    statusTimes = statusTimes.filter(time => now < time + 1000);
    if (requestTimes.length >= ROOM_PLUGIN_LIMITS.requestsPerSecond
      || request.operation === "status.set" && statusTimes.length >= ROOM_PLUGIN_LIMITS.statusUpdatesPerSecond) return denied("quota-exceeded");
    requestTimes.push(now);
    if (request.sdkApiVersion === 2) {
      if (request.operation === "shared.send") {
        const { payload, requestId } = request;
        if (!input.shared) return denied("capability-denied");
        const valid = () => !signal.aborted && canCommit() && input.available() && input.proof()?.token === proof.token
          && clock() < proof.deadlineMs && input.lease.isCurrent(permit);
        // Acknowledge dispatch only. The authoritative outcome arrives as a separate event,
        // including after the original Worker has been replaced.
        return input.shared.send(payload, valid, remainingMs).then((sent): RoomPluginResponse => {
          if (!valid()) return denied("lease-expired");
          return sent ? { sdkApiVersion: 1, requestId, ok: true, result: null } : denied("cancelled");
        });
      }
      if (request.operation === "scene.set" || request.operation === "scene.setClipPair") {
        if (!canCommit() || signal.aborted || !input.available() || !input.proof() || !input.lease.isCurrent(permit)) return denied("lease-expired");
        const result = input.scene?.set(request.payload);
        if (result === "lease-expired") return denied(result);
        if (!result) return denied("capability-denied");
        return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
      }
      if (request.operation === "series.set") {
        const { name, points } = request.payload;
        if (input.ui?.selection.byName[name]?.capability !== "view.series") return denied("capability-denied");
        if (!canCommit() || signal.aborted || !input.available() || !input.proof() || !input.lease.isCurrent(permit)) return denied("lease-expired");
        input.ui.view.series(name, points);
        return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
      }
      const ui = input.ui, { panel } = request.payload;
      if (!ui || ui.selection.byName[panel]?.capability !== "view.ui") return denied("capability-denied");
      const needsInput = request.operation === "ui.focus" || request.payload.controls.some(item => "input" in item);
      if (needsInput && !expected.client?.ui?.includes("input.ui")) return denied("capability-denied");
      if (request.operation === "ui.set"
        ? request.payload.controls.some(item => "input" in item && ui.selection.byName[item.input]?.capability !== "input.ui")
        : actionToken !== request.payload.token) return denied("capability-denied");
      if (!canCommit() || signal.aborted || !input.available() || !input.proof() || !input.lease.isCurrent(permit)
        || (needsInput && !input.lease.authorize(expected, "input.ui"))) return denied("lease-expired");
      if (request.operation === "ui.set") {
        ui.view.set(panel, request.payload.controls, actionToken);
      } else if (!ui.view.focus(panel, request.payload.name, request.payload.token)) return denied("capability-denied");
      return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
    }
    if (request.operation === "scene.effects.setEnabled") {
      if (!canCommit() || signal.aborted || !input.available() || !input.proof() || !input.lease.isCurrent(permit)) return denied("lease-expired");
      if (!input.setEffectEnabled?.(request.payload.effectId, request.payload.enabled)) return denied("capability-denied");
      return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
    }
    if (request.operation !== "status.set") {
      // Never simulate seating: without the platform adapter the capability stays denied.
      const seating = input.seating;
      if (!seating) return denied("capability-denied");
      if (signal.aborted || !canCommit() || !input.available() || !input.lease.isCurrent(permit) || !input.proof()) return denied("lease-expired");
      const requestId = request.requestId;
      if (request.operation === "seating.cancelPendingOwnClaim") {
        try { seating.cancel(); } catch { throw new RoomPluginRuntimeError("host-unavailable"); }
        return { sdkApiVersion: 1, requestId, ok: true, result: null };
      }
      const seatId = request.payload.seatId;
      return seating.claim(seatId).then(outcome => "error" in outcome
        ? { sdkApiVersion: 1 as const, requestId, ok: false as const, error: outcome.error }
        : { sdkApiVersion: 1 as const, requestId, ok: true as const, result: outcome.result });
    }
    statusTimes.push(now);
    if (signal.aborted || !canCommit() || !input.available() || !input.lease.isCurrent(permit) || !input.proof()) return denied("lease-expired");
    try { input.status(request.payload.text); } catch { throw new RoomPluginRuntimeError("host-unavailable"); }
    return { sdkApiVersion: 1, requestId: request.requestId, ok: true, result: null };
  };
}

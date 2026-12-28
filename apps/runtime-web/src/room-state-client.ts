import { createDefaultRoomMediaObjectsState, isGuestSceneSwitchAccess, isRoomMediaPolicy, isSceneEffectSwitchState, type GuestSceneSwitchAccess, type RoomMediaPolicy, type SceneEffectSwitchState, type RoomMediaObjectsState, type RoomPermission, type RoomRole } from "@vrata/shared-types";

import type { PresenceState } from "./index.js";
import type { AvatarReliableState, CompactPoseFrame } from "./avatar/avatar-types.js";
import { parseCompactPoseFrame } from "./avatar/avatar-pose-frame.js";
import { parseAvatarReliableState } from "./avatar/avatar-reliable-state.js";
import { identityRequirementFromClose, type IdentityRequirementReason } from "@vrata/shared-types";
import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_SOCKET_VERSION as PLUGIN_SOCKET_VERSION, validateRoomPluginLogicalName,
  validateRoomPluginV2Message } from "@vrata/room-plugin-sdk";

export interface RoomStateSnapshot {
  serverTimeMs: number;
  roomId: string;
  participants: PresenceState[];
  seatOccupancy: Record<string, string>;
  mediaObjects: RoomMediaObjectsState;
  mediaPolicy?: RoomMediaPolicy;
  sceneEffectSwitches?: SceneEffectSwitchState;
  capabilities?: { surfaceStopRevision?: boolean; seatCommandCorrelation?: boolean; whiteboardResume?: boolean };
}

export interface SeatClaimResult { seatId: string; accepted: boolean; occupantId: string | null; previousSeatId: string | null; commandId?: string }
export interface SeatReleaseResult { commandId: string; seatId: string | null; releasedSeatId: string | null }
const SEAT_COMMAND_ID = /^[A-Za-z0-9:_-]{1,64}$/;
const seatCommandId = (value: unknown) => typeof value === "string" && SEAT_COMMAND_ID.test(value) ? value : undefined;

export interface RoomStateClient {
  socket: WebSocket;
  plugins?: PluginSocket;
  clock?: RoomClock;
  close(): void;
}

export interface RoomClock {
  acquire(onFailure?: () => void): () => void;
  /** undefined while measuring, null after a failed round. */
  now(): number | null | undefined;
}

export interface PluginSocket {
  send(frame: object): boolean;
  listen(receive: (frame: Record<string, unknown>) => void, signal: AbortSignal): void;
}

const vector = (length: number) => ({ type: "array", minItems: length, maxItems: length,
  items: { type: "number", minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE } } as const);
const poseSchema = { type: "object", properties: { position: vector(3), orientation: vector(4) },
  required: ["position", "orientation"] } as const;

/** Called only after matching the subscription, generation and control snapshot. */
export function parsePluginMotion(frame: Record<string, unknown>, name: string, schemaVersion: number) {
  if (frame.status === "motion_snapshot") {
    const { referenceTimeMs, seqBoundary } = frame;
    if (typeof referenceTimeMs !== "number" || !Number.isSafeInteger(referenceTimeMs) || referenceTimeMs < 0
      || typeof seqBoundary !== "number" || !Number.isSafeInteger(seqBoundary) || seqBoundary < 0) throw Error("invalid_boundary");
    return { kind: "boundary" as const, seriesId: validateRoomPluginLogicalName(frame.seriesId), referenceTimeMs, seqBoundary };
  }
  const sample = validateRoomPluginV2Message({ sdkApiVersion: 2, measurements: [{ name, schemaVersion, schema: poseSchema }] },
    frame.measurement, { expectedDirection: "host->client" });
  if (sample.kind !== "measurement" || frame.status !== "measurement") throw Error("invalid_measurement");
  const { position, orientation } = sample.payload as { position: number[]; orientation: number[] };
  if (!position.every(value => Number.isFinite(Math.fround(value)))) throw Error("invalid_position");
  if (Math.abs(Math.hypot(...orientation) - 1) > Number.EPSILON * orientation.length) throw Error("invalid_orientation");
  return { kind: sample.kind, seriesId: sample.seriesId, seq: sample.seq, sampleTimeMs: sample.sampleTimeMs, position, orientation };
}

// Independent of the package schema and the version of the guest SDK.
export { PLUGIN_SOCKET_VERSION };

type SendableSocket = Pick<WebSocket, "OPEN" | "readyState" | "send">;

function canSend(socket: SendableSocket): boolean {
  return socket.readyState === socket.OPEN;
}

export function sendSceneEffectSwitch(client: RoomStateClient, command: { versionId: string; effectId: string; enabled: boolean }): void {
  if (canSend(client.socket)) client.socket.send(JSON.stringify({ type: "scene_effect_set", ...command }));
}

export interface RoomStateClientHandlers {
  onRoomState: (snapshot: RoomStateSnapshot) => void;
  onGuestSceneSwitchAccess?: (access?: GuestSceneSwitchAccess) => void;
  onAvatarReliableState?: (state: AvatarReliableState) => void;
  onAvatarPoseFrame?: (participantId: string, frame: CompactPoseFrame) => void;
  onSeatClaimResult?: (result: SeatClaimResult) => void;
  /** Only correlated releases are acknowledged; a server without correlation never sends this. */
  onSeatReleaseResult?: (result: SeatReleaseResult) => void;
  onAccessDenied?: (result: { accepted: boolean; permission: RoomPermission; role: RoomRole }) => void;
  onSurfaceCommandResult?: (result: SurfaceCommandResult) => void;
  onError: (error: unknown) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onIdentityRequired?: (reason: IdentityRequirementReason) => void;
}

export interface SurfaceCommandResult {
  accepted: boolean;
  permission: RoomPermission;
  role: RoomRole;
  commandId?: string;
  blockedReason?: string | null;
  surfaceId?: string | null;
  objectId?: string | null;
  objectType?: string | null;
  revision?: number | null;
}

export function createRoomStateUrl(baseHost: string, roomId: string, participantId: string, accessToken?: string): string {
  const url = new URL(baseHost);
  url.searchParams.set("roomId", roomId);
  url.searchParams.set("participantId", participantId);
  if (accessToken) {
    url.searchParams.set("accessToken", accessToken);
  }
  return url.toString();
}

function roomClock(socket: WebSocket) {
  // A median of three tolerates one delayed browser callback. Allow two
  // lost probes within one binding lease, including on the initial draw.
  const sampleCount = 3, attempts = sampleCount + 2;
  const period = ROOM_PLUGIN_LIMITS.bindingLeaseMs, timeout = period / attempts;
  const samples: { offset: number; delay: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let id = 0, remaining = 0, sentAt: number | undefined;
  let deadline = Infinity;
  let offset: number | null | undefined;
  let uncertainty = 0, nextCheck = Infinity;
  let lastTime = -Infinity;
  const consumers = new Set<{ onFailure?: () => void }>();

  function probe() {
    clearTimeout(timer);
    sentAt = undefined;
    if (!canSend(socket)) return;
    const now = performance.now();
    const expired = now >= deadline;
    if (expired || samples.length === sampleCount || !remaining) {
      deadline = Infinity;
      if (!expired && samples.length === sampleCount) {
        const median = samples.sort((a, b) => a.offset - b.offset)[1];
        offset = median.offset;
        uncertainty = median.delay / 2 + 1; // integer server timestamps
      } else {
        offset = null;
        for (const consumer of consumers) consumer.onFailure?.();
      }
      nextCheck = now + timeout;
      timer = setTimeout(start, offset === null ? timeout : period);
      return;
    }
    remaining--;
    sentAt = now;
    timer = setTimeout(probe, Math.min(timeout, deadline - now));
    try { socket.send(JSON.stringify({ type: "room_clock", probeId: ++id })); }
    catch { sentAt = undefined; } // retry on timeout unless closed
  }
  function start() {
    if (!consumers.size) return;
    if (offset === null) offset = undefined;
    samples.length = 0;
    remaining = attempts;
    deadline = performance.now() + period;
    nextCheck = Infinity;
    probe();
  }
  function stop() {
    clearTimeout(timer);
    sentAt = offset = undefined;
    deadline = Infinity;
    lastTime = -Infinity;
    nextCheck = Infinity;
    consumers.clear();
  }
  return {
    start,
    stop,
    acquire(onFailure?: () => void) {
      const consumer = { onFailure };
      consumers.add(consumer);
      if (consumers.size === 1 && canSend(socket)) start();
      return () => { if (consumers.delete(consumer) && !consumers.size) stop(); };
    },
    now() {
      if (!canSend(socket)) return undefined;
      const now = performance.now();
      // A frame can run before a delayed timeout callback.
      if (now >= deadline) probe();
      if (typeof offset !== "number") return offset;
      // A longer return path can move the new estimate behind the last frame.
      // Hold that frame only until the corrected clock catches up.
      lastTime = Math.max(lastTime, now + offset);
      return lastTime;
    },
    observe(serverTime: unknown) {
      if (typeof offset !== "number" || typeof serverTime !== "number" || !Number.isSafeInteger(serverTime)) return;
      const now = performance.now();
      // A one-way snapshot can reveal drift but cannot measure the return path.
      const age = now + offset - serverTime;
      if (now >= nextCheck && (age < -uncertainty || age > 3 * uncertainty)) start();
    },
    receive(probeId: unknown, received: unknown, server: unknown) {
      if (sentAt === undefined || probeId !== id || !canSend(socket)) return;
      const now = performance.now();
      if (now < deadline && typeof received === "number" && Number.isSafeInteger(received) && received >= 0
        && typeof server === "number" && Number.isSafeInteger(server) && server >= received) {
        const elapsed = now - sentAt;
        const delay = elapsed - (server - received);
        if (delay >= -1 && elapsed <= timeout) {
          samples.push({ offset: server + Math.max(0, delay) / 2 - now, delay: Math.max(0, delay) });
        }
      }
      probe();
    }
  };
}

export function connectRoomState(
  baseHost: string,
  roomId: string,
  participantId: string,
  handlers: RoomStateClientHandlers,
  accessToken?: string
): RoomStateClient {
  const socket = new WebSocket(createRoomStateUrl(baseHost, roomId, participantId, accessToken));
  const listeners = new Set<(frame: Record<string, unknown>) => void>();
  const plugins: PluginSocket = {
    send(frame) {
      if (!canSend(socket)) return false;
      try {
        socket.send(JSON.stringify({ type: "room_plugin", version: PLUGIN_SOCKET_VERSION, ...frame }));
        return true;
      } catch { return false; }
    },
    listen(receive, signal) {
      if (signal.aborted) return;
      listeners.add(receive);
      signal.addEventListener("abort", () => listeners.delete(receive), { once: true });
    }
  };

  const clock = roomClock(socket);
  socket.addEventListener("open", () => {
    clock.start();
    handlers.onOpen?.();
  });

  socket.addEventListener("message", (event) => {
    try {
      const payload = JSON.parse(String(event.data)) as {
        type?: string;
        probeId?: unknown;
        receivedAtMs?: unknown;
        serverTimeMs?: unknown;
        capabilities?: { surfaceStopRevision?: unknown; seatCommandCorrelation?: unknown; whiteboardResume?: unknown };
        room?: Omit<RoomStateSnapshot, "serverTimeMs">;
        access?: unknown;
        reliableState?: unknown;
        poseFrame?: unknown;
        participantId?: unknown;
        seatClaimResult?: {
          seatId?: unknown;
          accepted?: unknown;
          occupantId?: unknown;
          previousSeatId?: unknown;
          commandId?: unknown;
        };
        seatReleaseResult?: { commandId?: unknown; seatId?: unknown; releasedSeatId?: unknown };
        result?: {
          accepted?: unknown;
          permission?: unknown;
          role?: unknown;
          commandId?: unknown;
          blockedReason?: unknown;
          surfaceId?: unknown;
          objectId?: unknown;
          objectType?: unknown;
          revision?: unknown;
        };
      };
      if (payload.type === "room_clock") {
        clock.receive(payload.probeId, payload.receivedAtMs, payload.serverTimeMs);
        return;
      }
      if (payload.type === "room_plugin") {
        if (canSend(socket)) for (const receive of listeners) receive(payload);
        return;
      }
      if (payload.type === "guest_scene_switch_access") {
        handlers.onGuestSceneSwitchAccess?.(isGuestSceneSwitchAccess(payload.access) ? payload.access : undefined);
        return;
      }
      if (payload.type === "room_state" && payload.room) {
        clock.observe(payload.serverTimeMs);
        handlers.onRoomState({
          serverTimeMs: typeof payload.serverTimeMs === "number" ? payload.serverTimeMs : Date.now(),
          roomId: payload.room.roomId,
          participants: payload.room.participants,
          seatOccupancy: payload.room.seatOccupancy ?? {},
          mediaObjects: payload.room.mediaObjects ?? createDefaultRoomMediaObjectsState(payload.room.roomId),
          ...(isRoomMediaPolicy(payload.room.mediaPolicy) ? { mediaPolicy: payload.room.mediaPolicy } : {}),
          ...(isSceneEffectSwitchState(payload.room.sceneEffectSwitches) ? { sceneEffectSwitches: payload.room.sceneEffectSwitches } : {}),
          ...(payload.capabilities?.surfaceStopRevision === 1 || payload.capabilities?.seatCommandCorrelation === 1
            || payload.capabilities?.whiteboardResume === 1 ? { capabilities: {
            ...(payload.capabilities.surfaceStopRevision === 1 ? { surfaceStopRevision: true } : {}),
            ...(payload.capabilities.seatCommandCorrelation === 1 ? { seatCommandCorrelation: true } : {}),
            ...(payload.capabilities.whiteboardResume === 1 ? { whiteboardResume: true } : {}) } } : {})
        });
        return;
      }
      if (payload.type === "avatar_reliable_state" && payload.reliableState) {
        handlers.onAvatarReliableState?.(parseAvatarReliableState(payload.reliableState));
        return;
      }
      if (payload.type === "avatar_pose_preview" && payload.poseFrame) {
        const participantId = typeof payload.participantId === "string" ? payload.participantId : null;
        if (!participantId) {
          throw new Error("invalid_avatar_pose_preview_participant");
        }
        handlers.onAvatarPoseFrame?.(participantId, parseCompactPoseFrame(payload.poseFrame));
        return;
      }
      if (payload.type === "seat_claim_result" && payload.seatClaimResult) {
        const seatId = typeof payload.seatClaimResult.seatId === "string" ? payload.seatClaimResult.seatId : null;
        const accepted = payload.seatClaimResult.accepted;
        if (!seatId || typeof accepted !== "boolean") {
          throw new Error("invalid_seat_claim_result");
        }
        handlers.onSeatClaimResult?.({
          seatId,
          accepted,
          occupantId: typeof payload.seatClaimResult.occupantId === "string" ? payload.seatClaimResult.occupantId : null,
          previousSeatId: typeof payload.seatClaimResult.previousSeatId === "string" ? payload.seatClaimResult.previousSeatId : null,
          ...(seatCommandId(payload.seatClaimResult.commandId) ? { commandId: seatCommandId(payload.seatClaimResult.commandId) } : {})
        });
        return;
      }
      if (payload.type === "seat_release_result" && payload.seatReleaseResult) {
        const commandId = seatCommandId(payload.seatReleaseResult.commandId);
        if (!commandId) throw new Error("invalid_seat_release_result");
        const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
        handlers.onSeatReleaseResult?.({ commandId, seatId: text(payload.seatReleaseResult.seatId),
          releasedSeatId: text(payload.seatReleaseResult.releasedSeatId) });
        return;
      }
      if ((payload.type === "access_denied" || payload.type === "surface_command_result") && payload.result) {
        if (typeof payload.result.accepted !== "boolean" || typeof payload.result.permission !== "string" || typeof payload.result.role !== "string") {
          throw new Error("invalid_access_result");
        }
        const result = {
          accepted: payload.result.accepted,
          permission: payload.result.permission as RoomPermission,
          role: payload.result.role as RoomRole,
          commandId: typeof payload.result.commandId === "string" ? payload.result.commandId : undefined,
          blockedReason: typeof payload.result.blockedReason === "string" ? payload.result.blockedReason : payload.result.blockedReason === null ? null : undefined,
          surfaceId: typeof payload.result.surfaceId === "string" ? payload.result.surfaceId : payload.result.surfaceId === null ? null : undefined,
          objectId: typeof payload.result.objectId === "string" ? payload.result.objectId : payload.result.objectId === null ? null : undefined,
          objectType: typeof payload.result.objectType === "string" ? payload.result.objectType : payload.result.objectType === null ? null : undefined,
          revision: typeof payload.result.revision === "number" ? payload.result.revision : payload.result.revision === null ? null : undefined
        };
        if (payload.type === "access_denied") {
          handlers.onAccessDenied?.(result);
        } else {
          handlers.onSurfaceCommandResult?.(result);
        }
      }
    } catch (error) {
      handlers.onError(error);
    }
  });

  socket.addEventListener("error", handlers.onError);
  socket.addEventListener("close", (event) => {
    clock.stop();
    listeners.clear();
    const reason = identityRequirementFromClose(event.code, event.reason);
    if (reason) handlers.onIdentityRequired?.(reason);
    handlers.onClose?.();
  });

  return {
    socket,
    plugins,
    clock,
    close() {
      clock.stop();
      listeners.clear();
      socket.close();
    }
  };
}

export function sendParticipantUpdate(client: RoomStateClient, participant: PresenceState): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "participant_update", participant }));
}

export function sendAvatarReliableState(client: RoomStateClient, reliableState: AvatarReliableState): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "avatar_reliable_state", reliableState }));
}

export function sendAvatarPoseFrame(client: RoomStateClient, participantId: string, poseFrame: CompactPoseFrame): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "avatar_pose_preview", participantId, poseFrame }));
}

export function sendSeatClaim(client: RoomStateClient, seatId: string, commandId?: string): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "seat_claim", seatId, ...(seatCommandId(commandId) ? { commandId } : {}) }));
}

export function sendSeatRelease(client: RoomStateClient, seatId?: string, commandId?: string): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({ type: "seat_release", seatId, ...(seatCommandId(commandId) ? { commandId } : {}) }));
}

export function sendSurfaceCreateObjectCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId?: string;
  objectType?: string;
  probeOnly?: boolean;
} = {}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_create_object",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    objectType: input.objectType,
    probeOnly: input.probeOnly ?? true
  }));
}

export function sendSurfaceStopObjectCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId: string;
  objectId: string;
  expectedRevision?: number;
}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_stop_object",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    objectId: input.objectId,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {})
  }));
}

export function sendSurfacePatchObjectStateCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId: string;
  objectId: string;
  expectedRevision: number;
  patch: unknown;
}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_patch_object_state",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    objectId: input.objectId,
    expectedRevision: input.expectedRevision,
    patch: input.patch
  }));
}

export function sendSurfaceMediaAudioCommand(client: RoomStateClient, input: {
  commandId?: string;
  surfaceId: string;
  enabled: boolean;
}): void {
  if (!canSend(client.socket)) {
    return;
  }
  client.socket.send(JSON.stringify({
    type: "surface_set_media_audio",
    commandId: input.commandId,
    surfaceId: input.surfaceId,
    enabled: input.enabled
  }));
}

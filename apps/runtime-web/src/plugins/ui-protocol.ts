import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, isRoomPluginPlainText, roomPluginUtf8ByteLength,
  validateRoomPluginData, validateRoomPluginEvent, validateRoomPluginLogicalName, validateRoomPluginRequest,
  type RoomPluginJson, type RoomPluginEvent, type RoomPluginRequest } from "@vrata/room-plugin-sdk";
import { SandboxError } from "./limits.js";
import type { PlaybackAnchor } from "../media/video-playback-clock.js";

export type UiControl = { name: string; label: string } & (
  | { kind: "text" }
  | { kind: "metric"; value: number }
  | { kind: "button"; input: string }
  | { kind: "select"; input: string; options: string[]; value: string }
  | { kind: "number"; input: string; min: number; max: number; value: number }
);
export type UiRequest = { sdkApiVersion: 2; requestId: string } & (
  | { operation: "ui.set"; payload: { panel: string; controls: UiControl[] } }
  | { operation: "ui.focus"; payload: { panel: string; name: string; token: string } }
);
export interface MotionReference {
  channel: string; epoch: number; seriesId: string; seq: number; nextSeq: number; timeMs: number;
}
export interface UiAction {
  motion?: MotionReference[];
  sdkApiVersion: 2; type: "ui.action"; panel: string; name: string; input: string;
  value: string | number | null; token: string;
}
export interface ScenePick { sdkApiVersion: 2; type: "scene.pick"; input: string; motion?: MotionReference[] }
export interface LocalAccess {
  shared?: readonly import("./runtime-dto.js").SharedGrant[];
  pick: boolean; write: boolean; series?: boolean;
  publicNames?: readonly string[];
  minPublicPeriodMs?: number;
}
export interface PublicEvent {
  sdkApiVersion: 2; type: "data.public"; input: string; stale: boolean; value: RoomPluginJson;
}
type Position = [number, number, number];
type Rotation = [number, number, number, number];
export type SceneUpdate = { name: string } & (
  | { property: "visibility"; value: boolean }
  | { property: "clip"; value: number | PlaybackAnchor }
  | { property: "position"; value: Position }
  | { property: "rotation"; value: Rotation }
  | { property: "pose"; value: { position: Position; rotation: Rotation } }
);
type Clip = { name: string; property: "clip"; value: PlaybackAnchor };
export type ClipPair = [Clip, Clip];
type SceneRequest = { sdkApiVersion: 2; requestId: string } & (
  | { operation: "scene.set"; payload: SceneUpdate }
  | { operation: "scene.setClipPair"; payload: ClipPair }
);
interface SeriesRequest { sdkApiVersion: 2; requestId: string; operation: "series.set"; payload: { name: string; points: number[] } }
export interface SharedVersion { epoch: number; revision: number }
export interface SharedRequest {
  sdkApiVersion: 2; requestId: string; operation: "shared.send";
  payload: { channel: string; name: string; value: RoomPluginJson; version: SharedVersion };
}
export type SharedEvent = { sdkApiVersion: 2; channel: string; version: SharedVersion } & (
  | { type: "shared.snapshot"; view: RoomPluginJson; reset: boolean; recovering?: true }
  | { type: "shared.conflict" }
  | { type: "shared.outcome"; name: string; status: "accepted" | "rejected" | "conflict" | "unknown" | "busy" | "failed";
      reason: string | null; value: RoomPluginJson }
);
export type SandboxRequest = RoomPluginRequest | UiRequest | SceneRequest | SeriesRequest | SharedRequest;
export type SandboxEvent = RoomPluginEvent | UiAction | ScenePick | PublicEvent | SharedEvent;

export function allowsLocalEvent(event: SandboxEvent, ui: boolean, access?: LocalAccess) {
  if (event.sdkApiVersion === 1) return true;
  if ((event.type === "ui.action" || event.type === "scene.pick")
    && event.motion?.some(item => !access?.shared?.some(ref => ref.motion && ref.name === item.channel))) return false;
  switch (event.type) {
    case "ui.action": return ui;
    case "scene.pick": return access?.pick;
    case "data.public": return access?.publicNames?.includes(event.input);
    case "shared.conflict": case "shared.snapshot": return access?.shared?.some(ref => ref.name === event.channel);
    case "shared.outcome": return access?.shared?.some(ref => ref.name === event.channel && ref.commands.includes(event.name));
  }
}
export function allowsLocalRequest(request: Exclude<SandboxRequest, RoomPluginRequest>, ui: boolean, access?: LocalAccess) {
  switch (request.operation) {
    case "ui.set": case "ui.focus": return ui;
    case "scene.set": case "scene.setClipPair": return access?.write;
    case "series.set": return access?.series;
    case "shared.send": return access?.shared?.some(ref => ref.name === request.payload.channel && ref.commands.includes(request.payload.name));
  }
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new SandboxError("invalid_input");
}
function exact(value: object, keys: string[]) {
  check(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function token(value: string) {
  check(typeof value === "string" && value.length > 0 && value.length <= ROOM_PLUGIN_LIMITS.identifierBytes && /^[a-z0-9-]+$/.test(value));
}
function label(value: string, limit: number) {
  check(typeof value === "string" && value.trim() && isRoomPluginPlainText(value) && roomPluginUtf8ByteLength(value) <= limit);
}
function control(item: UiControl) {
  const keys = ["name", "kind", "label"];
  check(item && typeof item === "object");
  validateRoomPluginLogicalName(item.name);
  label(item.label, ROOM_PLUGIN_LIMITS.statusTextBytes);
  if (item.kind === "text") return exact(item, keys);
  if (item.kind === "metric") {
    check(Number.isFinite(item.value));
    return exact(item, [...keys, "value"]);
  }
  validateRoomPluginLogicalName(item.input);
  keys.push("input");
  if (item.kind === "button") return exact(item, keys);
  if (item.kind === "select") {
    exact(item, [...keys, "options", "value"]);
    check(Array.isArray(item.options) && item.options.length <= ROOM_PLUGIN_V2_LIMITS.enumValues
      && new Set(item.options).size === item.options.length && item.options.includes(item.value));
    for (const option of item.options) label(option, ROOM_PLUGIN_V2_LIMITS.enumValueBytes);
    return;
  }
  check(item.kind === "number");
  exact(item, [...keys, "min", "max", "value"]);
  check([item.min, item.max, item.value].every(Number.isFinite) && item.min <= item.value && item.value <= item.max);
}

function sceneUpdate(update: SceneUpdate) {
  exact(update, ["name", "property", "value"]);
  validateRoomPluginLogicalName(update.name);
  const vector = (v: number[], size: number) => check(Array.isArray(v) && v.length === size
    && v.every(n => Number.isFinite(n) && Number.isFinite(Math.fround(n))));
  const rotation = (v: Rotation) => {
    vector(v, 4);
    check(Math.abs(Math.hypot(...v) - 1) <= 1e-4);
  };
  switch (update.property) {
    case "visibility": return check(typeof update.value === "boolean");
    case "clip": {
      const anchor = update.value;
      if (typeof anchor === "number") return check(Number.isFinite(anchor) && anchor >= 0);
      exact(anchor, anchor?.loop === undefined ? ["anchorServerTimeMs", "positionMs", "speed"]
        : ["anchorServerTimeMs", "positionMs", "speed", "loop"]);
      return check(Number.isSafeInteger(anchor.anchorServerTimeMs) && anchor.anchorServerTimeMs >= 0
        && Number.isFinite(anchor.positionMs) && anchor.positionMs >= 0 && anchor.positionMs <= Number.MAX_SAFE_INTEGER
        && Number.isFinite(anchor.speed) && Number.isFinite(Math.fround(anchor.speed))
        && (anchor.loop === undefined || typeof anchor.loop === "boolean"));
    }
    case "position": return vector(update.value, 3);
    case "rotation": return rotation(update.value);
    case "pose":
      exact(update.value, ["position", "rotation"]);
      vector(update.value.position, 3);
      return rotation(update.value.rotation);
    default: throw new SandboxError("invalid_input");
  }
}

function sharedVersion(version: SharedVersion) {
  exact(version, ["epoch", "revision"]);
  check([version.epoch, version.revision].every(n => Number.isSafeInteger(n) && n >= 0));
}
export function validateSandboxRequest(raw: unknown): SandboxRequest {
  if ((raw as UiRequest | null)?.sdkApiVersion !== 2) return validateRoomPluginRequest(raw);
  const request = validateRoomPluginData(raw) as unknown as UiRequest | SceneRequest | SeriesRequest | SharedRequest;
  exact(request, ["sdkApiVersion", "requestId", "operation", "payload"]);
  check(request.sdkApiVersion === 2 && typeof request.requestId === "string" && /^[1-9]\d*$/.test(request.requestId)
    && Number.isSafeInteger(Number(request.requestId)));
  if (request.operation === "shared.send") {
    exact(request.payload, ["channel", "name", "value", "version"]);
    validateRoomPluginLogicalName(request.payload.channel);
    validateRoomPluginLogicalName(request.payload.name);
    sharedVersion(request.payload.version);
    return request;
  }
  if (request.operation === "series.set") {
    exact(request.payload, ["name", "points"]);
    validateRoomPluginLogicalName(request.payload.name);
    const { points } = request.payload;
    check(Array.isArray(points) && points.length <= ROOM_PLUGIN_V2_LIMITS.arrayItems
      && points.every(value => Number.isFinite(value) && Number.isFinite(Math.fround(value))));
    return request;
  }
  if (request.operation === "scene.setClipPair") {
    const pair = request.payload;
    check(Array.isArray(pair) && pair.length === 2);
    for (const clip of pair) {
      sceneUpdate(clip);
      check(clip.property === "clip" && typeof clip.value === "object");
    }
    check(pair[0].name !== pair[1].name && pair[0].value.anchorServerTimeMs === pair[1].value.anchorServerTimeMs);
    return request;
  }
  if (request.operation === "scene.set") {
    sceneUpdate(request.payload);
    return request;
  }
  const payload = request.payload;
  check(payload && typeof payload === "object");
  validateRoomPluginLogicalName(payload.panel);
  if (request.operation === "ui.focus") {
    exact(payload, ["panel", "name", "token"]);
    validateRoomPluginLogicalName(request.payload.name);
    token(request.payload.token);
  } else {
    check(request.operation === "ui.set");
    exact(payload, ["panel", "controls"]);
    const { controls } = request.payload;
    check(Array.isArray(controls) && controls.length <= ROOM_PLUGIN_V2_LIMITS.objectProperties);
    controls.forEach(control);
    check(new Set(controls.map(item => item.name)).size === controls.length);
  }
  return request;
}

export function validateSandboxEvent(raw: unknown): SandboxEvent {
  if ((raw as UiAction | null)?.sdkApiVersion !== 2) return validateRoomPluginEvent(raw);
  const event = validateRoomPluginData(raw) as unknown as UiAction | ScenePick | PublicEvent | SharedEvent;
  if (event.type === "shared.snapshot" || event.type === "shared.outcome" || event.type === "shared.conflict") {
    const keys = ["sdkApiVersion", "type", "channel", "version"];
    validateRoomPluginLogicalName(event.channel);
    sharedVersion(event.version);
    if (event.type === "shared.conflict") exact(event, keys);
    else if (event.type === "shared.snapshot") {
      if (Object.hasOwn(event, "recovering")) {
        check(event.recovering === true);
        keys.push("recovering");
      }
      exact(event, [...keys, "view", "reset"]);
      check(typeof event.reset === "boolean");
    } else {
      exact(event, [...keys, "name", "status", "reason", "value"]);
      validateRoomPluginLogicalName(event.name);
      check(["accepted", "rejected", "conflict", "unknown", "busy", "failed"].includes(event.status)
        && (event.reason === null || typeof event.reason === "string"));
    }
    return event;
  }
  if (event.type === "data.public") {
    exact(event, ["sdkApiVersion", "type", "input", "stale", "value"]);
    validateRoomPluginLogicalName(event.input);
    check(typeof event.stale === "boolean" && (!event.stale || event.value === null));
    return event;
  }
  const extra = Object.hasOwn(event, "motion") ? ["motion"] : [];
  if (extra.length) {
    const refs = event.motion;
    check(Array.isArray(refs) && refs.length > 0 && refs.length <= ROOM_PLUGIN_V2_LIMITS.channels);
    for (const ref of refs) {
      exact(ref, ["channel", "epoch", "seriesId", "seq", "nextSeq", "timeMs"]);
      validateRoomPluginLogicalName(ref.channel);
      validateRoomPluginLogicalName(ref.seriesId);
      check([ref.epoch, ref.seq, ref.nextSeq].every(n => Number.isSafeInteger(n) && n >= 0)
        && ref.nextSeq >= ref.seq && Number.isFinite(ref.timeMs) && ref.timeMs >= 0);
    }
    check(new Set(refs.map(ref => ref.channel)).size === refs.length);
  }
  if (event.type === "scene.pick") {
    exact(event, ["sdkApiVersion", "type", "input", ...extra]);
    validateRoomPluginLogicalName(event.input);
    return event;
  }
  exact(event, ["sdkApiVersion", "type", "panel", "name", "input", "value", "token", ...extra]);
  check(event.sdkApiVersion === 2 && event.type === "ui.action");
  for (const name of [event.panel, event.name, event.input]) validateRoomPluginLogicalName(name);
  token(event.token);
  if (typeof event.value === "string") label(event.value, ROOM_PLUGIN_V2_LIMITS.enumValueBytes);
  else check(event.value === null || Number.isFinite(event.value));
  return event;
}

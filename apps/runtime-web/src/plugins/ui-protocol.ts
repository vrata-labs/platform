import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, isRoomPluginPlainText, roomPluginUtf8ByteLength,
  validateRoomPluginData, validateRoomPluginEvent, validateRoomPluginLogicalName, validateRoomPluginRequest,
  type RoomPluginJson, type RoomPluginEvent, type RoomPluginRequest } from "@vrata/room-plugin-sdk";
import { SandboxError } from "./limits.js";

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
export interface UiAction {
  sdkApiVersion: 2; type: "ui.action"; panel: string; name: string; input: string;
  value: string | number | null; token: string;
}
export interface ScenePick { sdkApiVersion: 2; type: "scene.pick"; input: string }
export interface LocalAccess {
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
  | { property: "clip"; value: number }
  | { property: "position"; value: Position }
  | { property: "rotation"; value: Rotation }
  | { property: "pose"; value: { position: Position; rotation: Rotation } }
);
interface SceneRequest { sdkApiVersion: 2; requestId: string; operation: "scene.set"; payload: SceneUpdate }
interface SeriesRequest { sdkApiVersion: 2; requestId: string; operation: "series.set"; payload: { name: string; points: number[] } }
export type SandboxRequest = RoomPluginRequest | UiRequest | SceneRequest | SeriesRequest;
export type SandboxEvent = RoomPluginEvent | UiAction | ScenePick | PublicEvent;

export function allowsLocalEvent(event: SandboxEvent, ui: boolean, access?: LocalAccess) {
  if (event.sdkApiVersion === 1) return true;
  switch (event.type) {
    case "ui.action": return ui;
    case "scene.pick": return access?.pick;
    case "data.public": return access?.publicNames?.includes(event.input);
  }
}
export function allowsLocalRequest(request: UiRequest | SceneRequest | SeriesRequest, ui: boolean, access?: LocalAccess) {
  switch (request.operation) {
    case "ui.set": case "ui.focus": return ui;
    case "scene.set": return access?.write;
    case "series.set": return access?.series;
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
    case "clip": return check(Number.isFinite(update.value) && update.value >= 0);
    case "position": return vector(update.value, 3);
    case "rotation": return rotation(update.value);
    case "pose":
      exact(update.value, ["position", "rotation"]);
      vector(update.value.position, 3);
      return rotation(update.value.rotation);
    default: throw new SandboxError("invalid_input");
  }
}

export function validateSandboxRequest(raw: unknown): SandboxRequest {
  if ((raw as UiRequest | null)?.sdkApiVersion !== 2) return validateRoomPluginRequest(raw);
  const request = validateRoomPluginData(raw) as unknown as UiRequest | SceneRequest | SeriesRequest;
  exact(request, ["sdkApiVersion", "requestId", "operation", "payload"]);
  check(request.sdkApiVersion === 2 && typeof request.requestId === "string" && /^[1-9]\d*$/.test(request.requestId)
    && Number.isSafeInteger(Number(request.requestId)));
  if (request.operation === "series.set") {
    exact(request.payload, ["name", "points"]);
    validateRoomPluginLogicalName(request.payload.name);
    const { points } = request.payload;
    check(Array.isArray(points) && points.length <= ROOM_PLUGIN_V2_LIMITS.arrayItems
      && points.every(value => Number.isFinite(value) && Number.isFinite(Math.fround(value))));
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
  const event = validateRoomPluginData(raw) as unknown as UiAction | ScenePick | PublicEvent;
  if (event.type === "data.public") {
    exact(event, ["sdkApiVersion", "type", "input", "stale", "value"]);
    validateRoomPluginLogicalName(event.input);
    check(typeof event.stale === "boolean" && (!event.stale || event.value === null));
    return event;
  }
  if (event.type === "scene.pick") {
    exact(event, ["sdkApiVersion", "type", "input"]);
    validateRoomPluginLogicalName(event.input);
    return event;
  }
  exact(event, ["sdkApiVersion", "type", "panel", "name", "input", "value", "token"]);
  check(event.sdkApiVersion === 2 && event.type === "ui.action");
  for (const name of [event.panel, event.name, event.input]) validateRoomPluginLogicalName(name);
  token(event.token);
  if (typeof event.value === "string") label(event.value, ROOM_PLUGIN_V2_LIMITS.enumValueBytes);
  else check(event.value === null || Number.isFinite(event.value));
  return event;
}

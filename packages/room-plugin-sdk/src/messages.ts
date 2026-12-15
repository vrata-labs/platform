import {
  ROOM_PLUGIN_BROKER_ERROR_CODES,
  ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_SDK_API_VERSION,
  ROOM_PLUGIN_V2_LIMITS,
  ROOM_PLUGIN_V2_SDK_API_VERSION,
  type RoomPluginEvent,
  type RoomPluginInstanceIdentity,
  type RoomPluginRequest,
  type RoomPluginResponse
} from "./contracts.js";
import {
  ROOM_PLUGIN_V2_CAPABILITIES,
  ROOM_PLUGIN_V2_CAPABILITY_ACCESS,
  ROOM_PLUGIN_V2_CAPABILITY_SPECS,
  ROOM_PLUGIN_V2_REJECTED_CAPABILITIES,
  validateRoomPluginLogicalName,
  validateRoomPluginPositiveVersion,
  type RoomPluginV2CapabilityAccess,
  type RoomPluginV2CapabilityId
} from "./capabilities.js";
import {
  boundedPositiveInt,
  copyRoomPluginData,
  matchRoomPluginDataSchema,
  parseRoomPluginJson,
  parseRoomPluginJsonInternal,
  roomPluginDataPath,
  roomPluginFields,
  roomPluginRecord,
  roomPluginUtf8ByteLength,
  validateRoomPluginData,
  validateRoomPluginDataSchema,
  type RoomPluginDataLimits,
  type RoomPluginDataSchema,
  type RoomPluginJson
} from "./data.js";
import { fail, type RoomPluginValidationErrorCode } from "./errors.js";
import { isRoomPluginPlainText } from "./text.js";

function identifier(value: unknown, path: string, code: RoomPluginValidationErrorCode): void {
  if (!isRoomPluginPlainText(value) || !value.trim() || roomPluginUtf8ByteLength(value) > ROOM_PLUGIN_LIMITS.identifierBytes) fail(code, path);
}

/** Validates host metadata shape, not authority. Never accept this from VM request data. */
export function validateRoomPluginInstanceIdentity(value: unknown): Readonly<RoomPluginInstanceIdentity> {
  const identity = roomPluginRecord(validateRoomPluginData(value), "$", "invalid_instance_identity");
  roomPluginFields(identity, ["bindingId", "generation", "bindingRevision"], [], "$");
  identifier(identity.bindingId, "$.bindingId", "invalid_instance_identity");
  for (const field of ["generation", "bindingRevision"] as const) {
    const counter = identity[field];
    if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 0) fail("invalid_instance_identity", `$.${field}`);
  }
  return identity as unknown as Readonly<RoomPluginInstanceIdentity>;
}

function checkRequest(value: RoomPluginJson): RoomPluginRequest {
  const request = roomPluginRecord(value, "$", "invalid_request");
  roomPluginFields(request, ["sdkApiVersion", "requestId", "operation", "payload"], [], "$");
  if (request.sdkApiVersion !== ROOM_PLUGIN_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.sdkApiVersion");
  identifier(request.requestId, "$.requestId", "invalid_request");
  const payload = roomPluginRecord(request.payload, "$.payload", "invalid_request");
  switch (request.operation) {
    case "scene.effects.setEnabled":
      roomPluginFields(payload, ["effectId", "enabled"], [], "$.payload");
      if (typeof payload.effectId !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(payload.effectId)
        || typeof payload.enabled !== "boolean") fail("invalid_request", "$.payload");
      break;
    case "seating.claimSelfOnEntry":
      roomPluginFields(payload, ["seatId"], [], "$.payload");
      identifier(payload.seatId, "$.payload.seatId", "invalid_request");
      break;
    case "seating.cancelPendingOwnClaim":
      roomPluginFields(payload, [], [], "$.payload");
      break;
    case "status.set":
      roomPluginFields(payload, ["text"], [], "$.payload");
      if (!isRoomPluginPlainText(payload.text) || roomPluginUtf8ByteLength(payload.text) > ROOM_PLUGIN_LIMITS.statusTextBytes) fail("invalid_request", "$.payload.text");
      break;
    default: fail("unknown_capability", "$.operation");
  }
  return request as unknown as RoomPluginRequest;
}

export function validateRoomPluginRequest(value: unknown): RoomPluginRequest {
  return checkRequest(validateRoomPluginData(value));
}

export function parseRoomPluginRequest(input: string | Uint8Array): RoomPluginRequest {
  return checkRequest(parseRoomPluginJson(input));
}

function snapshot(value: RoomPluginJson | undefined): void {
  const data = roomPluginRecord(value, "$.snapshot", "invalid_event");
  roomPluginFields(data, ["ownParticipantAlias", "arrivalAllowed", "seats"], [], "$.snapshot");
  identifier(data.ownParticipantAlias, "$.snapshot.ownParticipantAlias", "invalid_event");
  if (typeof data.arrivalAllowed !== "boolean" || !Array.isArray(data.seats)) fail("invalid_event", "$.snapshot");
  const seen = new Set<string>();
  for (const raw of data.seats) {
    const seat = roomPluginRecord(raw, "$.snapshot.seats[]", "invalid_event");
    roomPluginFields(seat, ["id", "yaw", "occupantAlias"], [], "$.snapshot.seats[]");
    identifier(seat.id, "$.snapshot.seats[].id", "invalid_event");
    if (typeof seat.yaw !== "number" || seen.has(seat.id as string)) fail("invalid_event", "$.snapshot.seats[]");
    if (seat.occupantAlias !== null) identifier(seat.occupantAlias, "$.snapshot.seats[].occupantAlias", "invalid_event");
    seen.add(seat.id as string);
  }
}

function checkEvent(value: RoomPluginJson): RoomPluginEvent {
  const event = roomPluginRecord(value, "$", "invalid_event");
  if (event.sdkApiVersion !== ROOM_PLUGIN_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.sdkApiVersion");
  switch (event.type) {
    case "room.ready":
    case "seating.snapshot":
      roomPluginFields(event, ["sdkApiVersion", "type", "snapshot"], [], "$");
      snapshot(event.snapshot);
      break;
    case "room.connection":
      roomPluginFields(event, ["sdkApiVersion", "type", "state"], [], "$");
      if (!["connected", "reconnecting", "disconnected"].includes(event.state as string)) fail("invalid_event", "$.state");
      break;
    case "lifecycle.dispose":
      roomPluginFields(event, ["sdkApiVersion", "type", "reason"], [], "$");
      if (!["disabled", "updated", "session-ended", "lease-expired"].includes(event.reason as string)) fail("invalid_event", "$.reason");
      break;
    default: fail("invalid_event", "$.type");
  }
  return event as unknown as RoomPluginEvent;
}

export function validateRoomPluginEvent(value: unknown): RoomPluginEvent {
  return checkEvent(validateRoomPluginData(value));
}

export function parseRoomPluginEvent(input: string | Uint8Array): RoomPluginEvent {
  return checkEvent(parseRoomPluginJson(input));
}

function checkResponse(value: RoomPluginJson): RoomPluginResponse {
  const response = roomPluginRecord(value, "$", "invalid_response");
  if (response.sdkApiVersion !== ROOM_PLUGIN_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.sdkApiVersion");
  identifier(response.requestId, "$.requestId", "invalid_response");
  if (response.ok === true) {
    roomPluginFields(response, ["sdkApiVersion", "requestId", "ok", "result"], [], "$");
    if (response.result !== null && !["accepted", "busy", "cancelled", "offline"].includes(response.result as string)) fail("invalid_response", "$.result");
  } else if (response.ok === false) {
    roomPluginFields(response, ["sdkApiVersion", "requestId", "ok", "error"], [], "$");
    if (!(ROOM_PLUGIN_BROKER_ERROR_CODES as readonly string[]).includes(response.error as string)) fail("invalid_response", "$.error");
  } else fail("invalid_response", "$.ok");
  return response as unknown as RoomPluginResponse;
}

export function validateRoomPluginResponse(value: unknown): RoomPluginResponse {
  return checkResponse(validateRoomPluginData(value));
}

export function parseRoomPluginResponse(input: string | Uint8Array): RoomPluginResponse {
  return checkResponse(parseRoomPluginJson(input));
}

export const ROOM_PLUGIN_V2_MESSAGE_DIRECTIONS = Object.freeze([
  "host->client",
  "client->host",
  "host->room",
  "room->host"
] as const);
export type RoomPluginV2MessageDirection = (typeof ROOM_PLUGIN_V2_MESSAGE_DIRECTIONS)[number];

export const ROOM_PLUGIN_V2_COMMAND_OUTCOME_STATUSES = Object.freeze([
  "accepted",
  "rejected",
  "conflict",
  "busy",
  "unknown"
] as const);
export type RoomPluginV2CommandOutcomeStatus = (typeof ROOM_PLUGIN_V2_COMMAND_OUTCOME_STATUSES)[number];

const inputCapabilities = Object.freeze(["input.ui", "input.scene", "data.public.read"] as const);
const outputCapabilities = Object.freeze(["view.ui", "view.series", "view.scene", "motion.bind"] as const);
export type RoomPluginV2InputCapabilityId = (typeof inputCapabilities)[number];
export type RoomPluginV2OutputCapabilityId = (typeof outputCapabilities)[number];

export interface RoomPluginV2InputDefinition {
  readonly name: string;
  readonly schemaVersion: number;
  readonly schema: RoomPluginDataSchema;
  readonly capability?: RoomPluginV2InputCapabilityId;
}

export interface RoomPluginV2OutputDefinition {
  readonly name: string;
  readonly schemaVersion: number;
  readonly schema: RoomPluginDataSchema;
  readonly capability?: RoomPluginV2OutputCapabilityId;
}

export interface RoomPluginV2CommandDefinition {
  readonly channel: string;
  readonly name: string;
  readonly schemaVersion: number;
  readonly payloadSchema: RoomPluginDataSchema;
  readonly outcomeSchema?: RoomPluginDataSchema;
}

export interface RoomPluginV2SnapshotDefinition {
  readonly channel: string;
  readonly schemaVersion: number;
  readonly schema: RoomPluginDataSchema;
  readonly visibility?: "public" | "personal";
}

export interface RoomPluginV2MeasurementDefinition {
  readonly name: string;
  readonly schemaVersion: number;
  readonly schema: RoomPluginDataSchema;
}

export interface RoomPluginV2MessageContract {
  readonly sdkApiVersion: typeof ROOM_PLUGIN_V2_SDK_API_VERSION;
  readonly inputs?: readonly RoomPluginV2InputDefinition[];
  readonly outputs?: readonly RoomPluginV2OutputDefinition[];
  readonly commands?: readonly RoomPluginV2CommandDefinition[];
  readonly snapshots?: readonly RoomPluginV2SnapshotDefinition[];
  readonly measurements?: readonly RoomPluginV2MeasurementDefinition[];
}

export interface RoomPluginV2InputMessage {
  readonly sdkApiVersion: typeof ROOM_PLUGIN_V2_SDK_API_VERSION;
  readonly kind: "input";
  readonly direction: "host->client";
  readonly name: string;
  readonly schemaVersion: number;
  readonly payload: RoomPluginJson;
  readonly hostTimeMs?: number;
}

export interface RoomPluginV2OutputMessage {
  readonly sdkApiVersion: typeof ROOM_PLUGIN_V2_SDK_API_VERSION;
  readonly kind: "output";
  readonly direction: "client->host";
  readonly name: string;
  readonly schemaVersion: number;
  readonly payload: RoomPluginJson;
}

export interface RoomPluginV2CommandMessage {
  readonly sdkApiVersion: typeof ROOM_PLUGIN_V2_SDK_API_VERSION;
  readonly kind: "command";
  readonly direction: "client->host" | "host->room";
  readonly channel: string;
  readonly name: string;
  readonly schemaVersion: number;
  readonly commandId: string;
  readonly expectedRevision: number;
  readonly epoch?: number;
  readonly payload: RoomPluginJson;
}

export interface RoomPluginV2CommandOutcomeMessage {
  readonly sdkApiVersion: typeof ROOM_PLUGIN_V2_SDK_API_VERSION;
  readonly kind: "commandOutcome";
  readonly direction: "host->client" | "room->host";
  readonly channel: string;
  readonly name: string;
  readonly schemaVersion: number;
  readonly commandId: string;
  readonly status: RoomPluginV2CommandOutcomeStatus;
  readonly epoch?: number;
  readonly revision?: number;
  readonly reason?: string;
  readonly payload?: RoomPluginJson;
}

export interface RoomPluginV2SnapshotMessage {
  readonly sdkApiVersion: typeof ROOM_PLUGIN_V2_SDK_API_VERSION;
  readonly kind: "snapshot";
  readonly direction: "host->client" | "room->host";
  readonly channel: string;
  readonly schemaVersion: number;
  readonly epoch: number;
  readonly revision: number;
  readonly payload: RoomPluginJson;
  readonly visibility?: "public";
  readonly seriesId?: string;
  readonly referenceTimeMs?: number;
  readonly seqBoundary?: number;
}

export interface RoomPluginV2MeasurementMessage {
  readonly sdkApiVersion: typeof ROOM_PLUGIN_V2_SDK_API_VERSION;
  readonly kind: "measurement";
  readonly direction: "host->client";
  readonly name: string;
  readonly schemaVersion: number;
  readonly seriesId: string;
  readonly seq: number;
  readonly sampleTimeMs: number;
  readonly payload: RoomPluginJson;
}

export type RoomPluginV2Message =
  | RoomPluginV2InputMessage
  | RoomPluginV2OutputMessage
  | RoomPluginV2CommandMessage
  | RoomPluginV2CommandOutcomeMessage
  | RoomPluginV2SnapshotMessage
  | RoomPluginV2MeasurementMessage;

export interface RoomPluginV2MessageValidationOptions {
  expectedDirection?: RoomPluginV2MessageDirection;
  grantedAccess?: RoomPluginV2CapabilityAccess;
  grantedCapabilities?: readonly RoomPluginV2CapabilityId[];
  limits?: RoomPluginDataLimits;
}

function validateNonnegativeSafeInt(
  value: unknown,
  path: string,
  nonNumberCode: RoomPluginValidationErrorCode = "invalid_message"
): number {
  if (typeof value !== "number") fail(nonNumberCode, path);
  if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) fail("invalid_number", path);
  return value;
}

function validateContractCapability(
  value: unknown,
  allowed: readonly RoomPluginV2CapabilityId[],
  forWrite: boolean,
  path: string
): void {
  const cap = validateRoomPluginLogicalName(value, path);
  if ((ROOM_PLUGIN_V2_REJECTED_CAPABILITIES as readonly string[]).includes(cap)) {
    fail("unsupported_personal_snapshots", path);
  }
  if (!(ROOM_PLUGIN_V2_CAPABILITIES as readonly string[]).includes(cap)) {
    fail("unknown_capability", path);
  }
  const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[cap as RoomPluginV2CapabilityId];
  if (forWrite && spec.access === "read") fail("write_not_allowed", path);
  if (!(allowed as readonly string[]).includes(cap)) fail("invalid_direction", path);
}

/** Validates a v2 message contract declaring inputs, outputs, commands, snapshots and measurements. */
export function validateRoomPluginV2MessageContract(value: unknown): RoomPluginV2MessageContract {
  const raw = copyRoomPluginData(
    value,
    {
      maxBytes: ROOM_PLUGIN_V2_LIMITS.dataSchemaBytes * 4,
      maxDepth: 3 + ROOM_PLUGIN_V2_LIMITS.dataSchemaDepth * 2 + 2,
      sizeError: "invalid_data_schema"
    },
    { invalidNumber: "invalid_number", invalidData: "invalid_data_schema" }
  );
  const contract = roomPluginRecord(raw, "$", "invalid_data_schema");
  if (!Object.hasOwn(contract, "sdkApiVersion")) fail("missing_field", "$.sdkApiVersion");
  if (contract.sdkApiVersion !== ROOM_PLUGIN_V2_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.sdkApiVersion");
  roomPluginFields(contract, ["sdkApiVersion"], ["inputs", "outputs", "commands", "snapshots", "measurements"], "$");

  let totalDefinitions = 0;
  function countDefinitions(length: number, path: string): void {
    totalDefinitions += length;
    if (totalDefinitions > ROOM_PLUGIN_V2_LIMITS.messageDefinitions) fail("invalid_data_schema", path);
  }

  if (Object.hasOwn(contract, "inputs")) {
    if (!Array.isArray(contract.inputs)) fail("invalid_data_schema", "$.inputs");
    countDefinitions(contract.inputs.length, "$.inputs");
    const seen = new Set<string>();
    for (let i = 0; i < contract.inputs.length; i++) {
      const path = `$.inputs[${i}]`;
      const def = roomPluginRecord(contract.inputs[i], path, "invalid_data_schema");
      roomPluginFields(def, ["name", "schemaVersion", "schema"], ["capability"], path);
      const name = validateRoomPluginLogicalName(def.name, roomPluginDataPath(path, "name"));
      if (seen.has(name)) fail("name_conflict", roomPluginDataPath(path, "name"));
      seen.add(name);
      validateRoomPluginPositiveVersion(def.schemaVersion, roomPluginDataPath(path, "schemaVersion"));
      validateRoomPluginDataSchema(def.schema, {}, roomPluginDataPath(path, "schema"));
      if (Object.hasOwn(def, "capability")) {
        validateContractCapability(def.capability, inputCapabilities, false, roomPluginDataPath(path, "capability"));
      }
    }
  }

  if (Object.hasOwn(contract, "outputs")) {
    if (!Array.isArray(contract.outputs)) fail("invalid_data_schema", "$.outputs");
    countDefinitions(contract.outputs.length, "$.outputs");
    const seen = new Set<string>();
    for (let i = 0; i < contract.outputs.length; i++) {
      const path = `$.outputs[${i}]`;
      const def = roomPluginRecord(contract.outputs[i], path, "invalid_data_schema");
      roomPluginFields(def, ["name", "schemaVersion", "schema"], ["capability"], path);
      const name = validateRoomPluginLogicalName(def.name, roomPluginDataPath(path, "name"));
      if (seen.has(name)) fail("name_conflict", roomPluginDataPath(path, "name"));
      seen.add(name);
      validateRoomPluginPositiveVersion(def.schemaVersion, roomPluginDataPath(path, "schemaVersion"));
      validateRoomPluginDataSchema(def.schema, {}, roomPluginDataPath(path, "schema"));
      if (Object.hasOwn(def, "capability")) {
        validateContractCapability(def.capability, outputCapabilities, true, roomPluginDataPath(path, "capability"));
      }
    }
  }

  if (Object.hasOwn(contract, "commands")) {
    if (!Array.isArray(contract.commands)) fail("invalid_data_schema", "$.commands");
    countDefinitions(contract.commands.length, "$.commands");
    const seen = new Set<string>();
    for (let i = 0; i < contract.commands.length; i++) {
      const path = `$.commands[${i}]`;
      const def = roomPluginRecord(contract.commands[i], path, "invalid_data_schema");
      roomPluginFields(def, ["channel", "name", "schemaVersion", "payloadSchema"], ["outcomeSchema"], path);
      const channel = validateRoomPluginLogicalName(def.channel, roomPluginDataPath(path, "channel"));
      const name = validateRoomPluginLogicalName(def.name, roomPluginDataPath(path, "name"));
      const key = `${channel}:${name}`;
      if (seen.has(key)) fail("name_conflict", roomPluginDataPath(path, "name"));
      seen.add(key);
      validateRoomPluginPositiveVersion(def.schemaVersion, roomPluginDataPath(path, "schemaVersion"));
      validateRoomPluginDataSchema(def.payloadSchema, {}, roomPluginDataPath(path, "payloadSchema"));
      if (Object.hasOwn(def, "outcomeSchema")) {
        validateRoomPluginDataSchema(def.outcomeSchema, {}, roomPluginDataPath(path, "outcomeSchema"));
      }
    }
  }

  if (Object.hasOwn(contract, "snapshots")) {
    if (!Array.isArray(contract.snapshots)) fail("invalid_data_schema", "$.snapshots");
    countDefinitions(contract.snapshots.length, "$.snapshots");
    const seen = new Set<string>();
    for (let i = 0; i < contract.snapshots.length; i++) {
      const path = `$.snapshots[${i}]`;
      const def = roomPluginRecord(contract.snapshots[i], path, "invalid_data_schema");
      roomPluginFields(def, ["channel", "schemaVersion", "schema"], ["visibility"], path);
      const channel = validateRoomPluginLogicalName(def.channel, roomPluginDataPath(path, "channel"));
      if (seen.has(channel)) fail("name_conflict", roomPluginDataPath(path, "channel"));
      seen.add(channel);
      validateRoomPluginPositiveVersion(def.schemaVersion, roomPluginDataPath(path, "schemaVersion"));
      validateRoomPluginDataSchema(def.schema, {}, roomPluginDataPath(path, "schema"));
      if (Object.hasOwn(def, "visibility")) {
        const visPath = roomPluginDataPath(path, "visibility");
        if (def.visibility === "personal") fail("unsupported_personal_snapshots", visPath);
        if (def.visibility !== "public") fail("invalid_data_schema", visPath);
      }
    }
  }

  if (Object.hasOwn(contract, "measurements")) {
    if (!Array.isArray(contract.measurements)) fail("invalid_data_schema", "$.measurements");
    countDefinitions(contract.measurements.length, "$.measurements");
    const seen = new Set<string>();
    for (let i = 0; i < contract.measurements.length; i++) {
      const path = `$.measurements[${i}]`;
      const def = roomPluginRecord(contract.measurements[i], path, "invalid_data_schema");
      roomPluginFields(def, ["name", "schemaVersion", "schema"], [], path);
      const name = validateRoomPluginLogicalName(def.name, roomPluginDataPath(path, "name"));
      if (seen.has(name)) fail("name_conflict", roomPluginDataPath(path, "name"));
      seen.add(name);
      validateRoomPluginPositiveVersion(def.schemaVersion, roomPluginDataPath(path, "schemaVersion"));
      validateRoomPluginDataSchema(def.schema, {}, roomPluginDataPath(path, "schema"));
    }
  }

  return contract as unknown as RoomPluginV2MessageContract;
}

function validateMessageOptions(options: RoomPluginV2MessageValidationOptions): Required<RoomPluginDataLimits> {
  if (options.expectedDirection !== undefined && !(ROOM_PLUGIN_V2_MESSAGE_DIRECTIONS as readonly string[]).includes(options.expectedDirection)) {
    fail("invalid_direction", "$.direction");
  }
  if (options.grantedAccess !== undefined && !(ROOM_PLUGIN_V2_CAPABILITY_ACCESS as readonly string[]).includes(options.grantedAccess)) {
    fail("invalid_direction", "$");
  }
  if (options.grantedCapabilities !== undefined) {
    if (!Array.isArray(options.grantedCapabilities)) fail("unknown_capability", "$");
    for (const cap of options.grantedCapabilities) {
      if (typeof cap === "string" && (ROOM_PLUGIN_V2_REJECTED_CAPABILITIES as readonly string[]).includes(cap)) {
        fail("unsupported_personal_snapshots", "$");
      }
      if (typeof cap !== "string" || !(ROOM_PLUGIN_V2_CAPABILITIES as readonly string[]).includes(cap)) {
        fail("unknown_capability", "$");
      }
    }
  }
  const limits = options.limits ?? {};
  return {
    maxBytes: boundedPositiveInt(limits.maxBytes, ROOM_PLUGIN_V2_LIMITS.messageBytes, ROOM_PLUGIN_V2_LIMITS.messageBytes, "$"),
    maxDepth: boundedPositiveInt(limits.maxDepth, ROOM_PLUGIN_V2_LIMITS.dataDepth, ROOM_PLUGIN_V2_LIMITS.dataDepth, "$"),
    sizeError: limits.sizeError ?? "message_too_large"
  };
}

function checkV2Message(
  contract: RoomPluginV2MessageContract,
  value: RoomPluginJson,
  options: RoomPluginV2MessageValidationOptions
): RoomPluginV2Message {
  const message = roomPluginRecord(value, "$", "invalid_message");
  if (!Object.hasOwn(message, "sdkApiVersion")) fail("missing_field", "$.sdkApiVersion");
  if (message.sdkApiVersion !== ROOM_PLUGIN_V2_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.sdkApiVersion");
  if (!Object.hasOwn(message, "direction")) fail("missing_field", "$.direction");
  if (typeof message.direction !== "string" || !(ROOM_PLUGIN_V2_MESSAGE_DIRECTIONS as readonly string[]).includes(message.direction)) {
    fail("invalid_direction", "$.direction");
  }
  if (options.expectedDirection !== undefined && message.direction !== options.expectedDirection) {
    fail("invalid_direction", "$.direction");
  }
  if (!Object.hasOwn(message, "kind")) fail("missing_field", "$.kind");

  function requireAccess(needed: RoomPluginV2CapabilityAccess, allowedCapabilities: readonly RoomPluginV2CapabilityId[], path: string): void {
    if (needed === "write" && options.grantedAccess === "read") fail("write_not_allowed", path);
    if (options.grantedCapabilities !== undefined) {
      const permitted = options.grantedCapabilities.some(cap => (allowedCapabilities as readonly string[]).includes(cap));
      if (!permitted) fail(needed === "write" ? "write_not_allowed" : "unsupported_capability", path);
    }
  }

  switch (message.kind) {
    case "input": {
      if (message.direction !== "host->client") fail("invalid_direction", "$.direction");
      roomPluginFields(message, ["sdkApiVersion", "kind", "direction", "name", "schemaVersion", "payload"], ["hostTimeMs"], "$");
      const name = validateRoomPluginLogicalName(message.name, "$.name");
      const def = contract.inputs?.find(item => item.name === name);
      if (!def) fail("invalid_name", "$.name");
      const version = validateRoomPluginPositiveVersion(message.schemaVersion, "$.schemaVersion");
      if (version !== def.schemaVersion) fail("unsupported_version", "$.schemaVersion");
      if (Object.hasOwn(message, "hostTimeMs")) validateNonnegativeSafeInt(message.hostTimeMs, "$.hostTimeMs");
      requireAccess("read", def.capability ? [def.capability] : inputCapabilities, "$.kind");
      matchRoomPluginDataSchema(def.schema, message.payload!, "$.payload");
      break;
    }
    case "output": {
      if (message.direction !== "client->host") fail("invalid_direction", "$.direction");
      roomPluginFields(message, ["sdkApiVersion", "kind", "direction", "name", "schemaVersion", "payload"], [], "$");
      const name = validateRoomPluginLogicalName(message.name, "$.name");
      const def = contract.outputs?.find(item => item.name === name);
      if (!def) fail("invalid_name", "$.name");
      const version = validateRoomPluginPositiveVersion(message.schemaVersion, "$.schemaVersion");
      if (version !== def.schemaVersion) fail("unsupported_version", "$.schemaVersion");
      requireAccess("write", def.capability ? [def.capability] : outputCapabilities, "$.kind");
      matchRoomPluginDataSchema(def.schema, message.payload!, "$.payload");
      break;
    }
    case "command": {
      if (message.direction !== "client->host" && message.direction !== "host->room") fail("invalid_direction", "$.direction");
      roomPluginFields(
        message,
        ["sdkApiVersion", "kind", "direction", "channel", "name", "schemaVersion", "commandId", "expectedRevision", "payload"],
        ["epoch"],
        "$"
      );
      const channel = validateRoomPluginLogicalName(message.channel, "$.channel");
      const name = validateRoomPluginLogicalName(message.name, "$.name");
      const def = contract.commands?.find(item => item.channel === channel && item.name === name);
      if (!def) fail("invalid_name", "$.name");
      const version = validateRoomPluginPositiveVersion(message.schemaVersion, "$.schemaVersion");
      if (version !== def.schemaVersion) fail("unsupported_version", "$.schemaVersion");
      identifier(message.commandId, "$.commandId", "invalid_message");
      validateNonnegativeSafeInt(message.expectedRevision, "$.expectedRevision");
      if (Object.hasOwn(message, "epoch")) validateNonnegativeSafeInt(message.epoch, "$.epoch");
      requireAccess("write", message.direction === "client->host" ? ["shared.command.send"] : ["room.execute"], "$.kind");
      matchRoomPluginDataSchema(def.payloadSchema, message.payload!, "$.payload");
      break;
    }
    case "commandOutcome": {
      if (message.direction !== "host->client" && message.direction !== "room->host") fail("invalid_direction", "$.direction");
      roomPluginFields(
        message,
        ["sdkApiVersion", "kind", "direction", "channel", "name", "schemaVersion", "commandId", "status"],
        ["epoch", "revision", "reason", "payload"],
        "$"
      );
      const channel = validateRoomPluginLogicalName(message.channel, "$.channel");
      const name = validateRoomPluginLogicalName(message.name, "$.name");
      const def = contract.commands?.find(item => item.channel === channel && item.name === name);
      if (!def) fail("invalid_name", "$.name");
      const version = validateRoomPluginPositiveVersion(message.schemaVersion, "$.schemaVersion");
      if (version !== def.schemaVersion) fail("unsupported_version", "$.schemaVersion");
      identifier(message.commandId, "$.commandId", "invalid_message");
      if (typeof message.status !== "string" || !(ROOM_PLUGIN_V2_COMMAND_OUTCOME_STATUSES as readonly string[]).includes(message.status)) {
        fail("invalid_message", "$.status");
      }
      if (Object.hasOwn(message, "epoch")) validateNonnegativeSafeInt(message.epoch, "$.epoch");
      if (Object.hasOwn(message, "revision")) validateNonnegativeSafeInt(message.revision, "$.revision");
      if (Object.hasOwn(message, "reason")) identifier(message.reason, "$.reason", "invalid_message");
      if (message.direction === "host->client") {
        requireAccess("read", ["shared.command.send", "shared.snapshot.read"], "$.kind");
      } else {
        requireAccess("write", ["room.execute"], "$.kind");
      }
      if (Object.hasOwn(message, "payload")) {
        if (!def.outcomeSchema) fail("unknown_field", "$.payload");
        matchRoomPluginDataSchema(def.outcomeSchema, message.payload!, "$.payload");
      }
      break;
    }
    case "snapshot": {
      if (message.direction !== "host->client" && message.direction !== "room->host") fail("invalid_direction", "$.direction");
      roomPluginFields(
        message,
        ["sdkApiVersion", "kind", "direction", "channel", "schemaVersion", "epoch", "revision", "payload"],
        ["visibility", "seriesId", "referenceTimeMs", "seqBoundary"],
        "$"
      );
      if (Object.hasOwn(message, "visibility")) {
        if (message.visibility === "personal") fail("unsupported_personal_snapshots", "$.visibility");
        if (message.visibility !== "public") fail("invalid_message", "$.visibility");
      }
      const channel = validateRoomPluginLogicalName(message.channel, "$.channel");
      const def = contract.snapshots?.find(item => item.channel === channel);
      if (!def) fail("invalid_name", "$.channel");
      const version = validateRoomPluginPositiveVersion(message.schemaVersion, "$.schemaVersion");
      if (version !== def.schemaVersion) fail("unsupported_version", "$.schemaVersion");
      validateNonnegativeSafeInt(message.epoch, "$.epoch");
      validateNonnegativeSafeInt(message.revision, "$.revision");
      if (Object.hasOwn(message, "seriesId")) validateRoomPluginLogicalName(message.seriesId, "$.seriesId");
      if (Object.hasOwn(message, "referenceTimeMs")) validateNonnegativeSafeInt(message.referenceTimeMs, "$.referenceTimeMs");
      if (Object.hasOwn(message, "seqBoundary")) validateNonnegativeSafeInt(message.seqBoundary, "$.seqBoundary");
      if (message.direction === "host->client") {
        requireAccess("read", ["shared.snapshot.read"], "$.kind");
      } else {
        requireAccess("write", ["room.execute"], "$.kind");
      }
      matchRoomPluginDataSchema(def.schema, message.payload!, "$.payload");
      break;
    }
    case "measurement": {
      if (message.direction !== "host->client") fail("invalid_direction", "$.direction");
      roomPluginFields(
        message,
        ["sdkApiVersion", "kind", "direction", "name", "schemaVersion", "seriesId", "seq", "sampleTimeMs", "payload"],
        [],
        "$"
      );
      const name = validateRoomPluginLogicalName(message.name, "$.name");
      const def = contract.measurements?.find(item => item.name === name);
      if (!def) fail("invalid_name", "$.name");
      const version = validateRoomPluginPositiveVersion(message.schemaVersion, "$.schemaVersion");
      if (version !== def.schemaVersion) fail("unsupported_version", "$.schemaVersion");
      validateRoomPluginLogicalName(message.seriesId, "$.seriesId");
      validateNonnegativeSafeInt(message.seq, "$.seq");
      validateNonnegativeSafeInt(message.sampleTimeMs, "$.sampleTimeMs");
      requireAccess("read", ["motion.stream.read"], "$.kind");
      matchRoomPluginDataSchema(def.schema, message.payload!, "$.payload");
      break;
    }
    default:
      fail("invalid_message", "$.kind");
  }

  return message as unknown as RoomPluginV2Message;
}

/** Validates an in-memory v2 plugin message against its declared contract, direction, access and bounded schema. */
export function validateRoomPluginV2Message(
  contractInput: unknown,
  value: unknown,
  options: RoomPluginV2MessageValidationOptions = {}
): RoomPluginV2Message {
  const contract = validateRoomPluginV2MessageContract(contractInput);
  const limits = validateMessageOptions(options);
  const data = copyRoomPluginData(value, limits, { invalidNumber: "invalid_number", invalidData: "invalid_message" });
  return checkV2Message(contract, data, options);
}

/** Parses bounded UTF-8 JSON and validates it as a v2 plugin message. */
export function parseRoomPluginV2Message(
  contractInput: unknown,
  input: string | Uint8Array,
  options: RoomPluginV2MessageValidationOptions = {}
): RoomPluginV2Message {
  const contract = validateRoomPluginV2MessageContract(contractInput);
  const limits = validateMessageOptions(options);
  const data = parseRoomPluginJsonInternal(input, limits, { invalidNumber: "invalid_number", invalidData: "invalid_message" });
  return checkV2Message(contract, data, options);
}

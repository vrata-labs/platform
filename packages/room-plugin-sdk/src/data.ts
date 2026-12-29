import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS } from "./contracts.js";
import { fail, type RoomPluginValidationErrorCode } from "./errors.js";
import { isRoomPluginPlainText } from "./text.js";

export type RoomPluginJson = null | boolean | number | string | readonly RoomPluginJson[] | { readonly [key: string]: RoomPluginJson };
const unsafeKeys = new Set(["__proto__", "prototype", "constructor"]);
const schemaPropertyNamePattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/** Bounded byte counting without allocating an encoded copy of an oversized string. */
export function roomPluginUtf8ByteLength(text: string, maximum = Infinity, code: RoomPluginValidationErrorCode = "message_too_large"): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail("invalid_utf8");
      bytes += 4;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      fail("invalid_utf8");
    } else {
      bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
    }
    if (bytes > maximum) fail(code);
  }
  return bytes;
}

export function roomPluginDataPath(parent: string, key: string): string {
  return `${parent}.${key.slice(0, 48)}`.slice(0, 160);
}

/** Check size and nesting before JSON.parse. Duplicate JSON keys are not last-write-wins. */
function preflightJson(text: string, maximumDepth: number): void {
  const stack: { kind: string; expectingKey: boolean; keys: Set<string> }[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const start = i;
      while (++i < text.length) {
        if (text[i] === "\\") i++;
        else if (text[i] === '"') break;
      }
      const frame = stack[stack.length - 1];
      if (frame?.kind === "{" && frame.expectingKey) {
        let key: unknown;
        try { key = JSON.parse(text.slice(start, i + 1)); } catch { fail("invalid_json"); }
        if (typeof key !== "string") fail("invalid_json");
        if (frame.keys.has(key)) fail("duplicate_field");
        frame.keys.add(key);
        frame.expectingKey = false;
      }
    } else if (char === "{" || char === "[") {
      stack.push({ kind: char, expectingKey: char === "{", keys: new Set() });
      if (stack.length > maximumDepth) fail("nesting_too_deep");
    } else if (char === "}" || char === "]") {
      stack.pop();
    } else if (char === "," && stack[stack.length - 1]?.kind === "{") {
      stack[stack.length - 1].expectingKey = true;
    }
  }
}

export interface RoomPluginDataLimits {
  maxBytes?: number;
  maxDepth?: number;
  sizeError?: RoomPluginValidationErrorCode;
}

export interface RoomPluginDataErrorCodes {
  invalidNumber?: RoomPluginValidationErrorCode;
  invalidData?: RoomPluginValidationErrorCode;
}

export function boundedPositiveInt(value: number | undefined, hardMax: number, defaultValue: number, path = "$"): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > hardMax) {
    fail("invalid_number", path);
  }
  return value;
}

export function copyRoomPluginData(
  value: unknown,
  limits: RoomPluginDataLimits = {},
  codes: RoomPluginDataErrorCodes = {},
  numberMode: "preserve" | "json" = "preserve"
): RoomPluginJson {
  const maximum = limits.maxBytes ?? ROOM_PLUGIN_LIMITS.messageBytes;
  const depthLimit = limits.maxDepth ?? ROOM_PLUGIN_LIMITS.dataDepth;
  const sizeError = limits.sizeError ?? "message_too_large";
  const invalidNumber = codes.invalidNumber ?? "invalid_data";
  const invalidData = codes.invalidData ?? "invalid_data";
  const ancestors = new Set<object>();
  let bytes = 0;
  function add(amount: number): void {
    bytes += amount;
    if (bytes > maximum) fail(sizeError);
  }
  function stringBytes(text: string): number {
    roomPluginUtf8ByteLength(text, maximum, sizeError);
    return roomPluginUtf8ByteLength(JSON.stringify(text), maximum, sizeError);
  }
  function copy(input: unknown, depth: number, path: string): RoomPluginJson {
    if (input === null) { add(4); return null; }
    if (typeof input === "boolean") { add(input ? 4 : 5); return input; }
    if (typeof input === "number") {
      if (!Number.isFinite(input)) fail(invalidNumber, path);
      add(JSON.stringify(input).length);
      return numberMode === "json" && input === 0 ? 0 : input;
    }
    if (typeof input === "string") { add(stringBytes(input)); return input; }
    if (typeof input !== "object") fail(invalidData, path);
    if (depth > depthLimit) fail("nesting_too_deep", path);
    if (ancestors.has(input)) fail(invalidData, path);
    const array = Array.isArray(input);
    const proto = Object.getPrototypeOf(input);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) fail(invalidData, path);
    ancestors.add(input);
    add(2);
    const keys = Reflect.ownKeys(input);
    const output: RoomPluginJson[] | Record<string, RoomPluginJson> = array ? [] : Object.create(null);
    let index = 0;
    for (const key of keys) {
      if (typeof key !== "string") fail(invalidData, path);
      if (array && key === "length") continue;
      const childPath = roomPluginDataPath(path, key);
      if (unsafeKeys.has(key)) fail("unsafe_key", childPath);
      const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
      if (!("value" in descriptor) || !descriptor.enumerable) fail(invalidData, childPath);
      if (array && key !== String(index)) fail(invalidData, childPath);
      if (index++ > 0) add(1);
      if (!array) add(stringBytes(key) + 1);
      const child = copy(descriptor.value, depth + 1, childPath);
      if (array) (output as RoomPluginJson[]).push(child);
      else (output as Record<string, RoomPluginJson>)[key] = child;
    }
    if (array && index !== Object.getOwnPropertyDescriptor(input, "length")!.value) fail(invalidData, path);
    ancestors.delete(input);
    return Object.freeze(output);
  }
  return copy(value, 1, "$");
}

/**
 * Copies only JSON data. Does not call getters, toJSON, valueOf or user iterators.
 * Native callers must not pass VM handles/proxies; the VM must bound serialization first.
 */
export function validateRoomPluginData(value: unknown, limits: RoomPluginDataLimits = {}): RoomPluginJson {
  return copyRoomPluginData(value, limits);
}

export function parseRoomPluginJsonInternal(
  input: string | Uint8Array,
  limits: RoomPluginDataLimits = {},
  codes: RoomPluginDataErrorCodes = {}
): RoomPluginJson {
  const maximum = limits.maxBytes ?? ROOM_PLUGIN_LIMITS.messageBytes;
  const sizeError = limits.sizeError ?? "message_too_large";
  let text: string;
  if (typeof input === "string") {
    roomPluginUtf8ByteLength(input, maximum, sizeError);
    text = input;
  } else if (input instanceof Uint8Array) {
    if (input.byteLength > maximum) fail(sizeError);
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input); }
    catch { fail("invalid_utf8"); }
  } else {
    fail(codes.invalidData ?? "invalid_data");
  }
  preflightJson(text, limits.maxDepth ?? ROOM_PLUGIN_LIMITS.dataDepth);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { fail("invalid_json"); }
  return copyRoomPluginData(parsed, limits, codes);
}

/** Only bounded UTF-8 input is parsed. A BOM and unpaired Unicode surrogates are rejected. */
export function parseRoomPluginJson(input: string | Uint8Array, limits: RoomPluginDataLimits = {}): RoomPluginJson {
  return parseRoomPluginJsonInternal(input, limits);
}

export function roomPluginRecord(value: unknown, path: string, code: RoomPluginValidationErrorCode = "invalid_data"): Record<string, RoomPluginJson> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(code, path);
  return value as Record<string, RoomPluginJson>;
}

export function roomPluginFields(record: Record<string, unknown>, required: readonly string[], optional: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!required.includes(key) && !optional.includes(key)) fail("unknown_field", roomPluginDataPath(path, key));
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) fail("missing_field", roomPluginDataPath(path, key));
  }
}

export interface RoomPluginDataSchemaLimits {
  maxSchemaBytes?: number;
  maxSchemaDepth?: number;
  maxSchemaNodes?: number;
  maxObjectProperties?: number;
  maxArrayItems?: number;
  maxStringBytes?: number;
  maxEnumValues?: number;
  maxEnumValueBytes?: number;
}

interface RoomPluginDataSchemaBase {
  readonly nullable?: boolean;
}

export interface RoomPluginDataStringSchema extends RoomPluginDataSchemaBase {
  readonly type: "string";
  /** UTF-8 byte limits, not JavaScript string.length. */
  readonly minBytes: number;
  readonly maxBytes: number;
  readonly plainText?: boolean;
}

export interface RoomPluginDataNumberSchema extends RoomPluginDataSchemaBase {
  readonly type: "number";
  readonly minimum: number;
  readonly maximum: number;
  readonly integer?: boolean;
}

export interface RoomPluginDataBooleanSchema extends RoomPluginDataSchemaBase {
  readonly type: "boolean";
}

export interface RoomPluginDataNullSchema {
  readonly type: "null";
}

export interface RoomPluginDataEnumSchema extends RoomPluginDataSchemaBase {
  readonly type: "enum";
  readonly values: readonly string[];
}

export interface RoomPluginDataArraySchema extends RoomPluginDataSchemaBase {
  readonly type: "array";
  readonly items: RoomPluginDataSchema;
  readonly minItems: number;
  readonly maxItems: number;
}

export interface RoomPluginDataObjectSchema extends RoomPluginDataSchemaBase {
  readonly type: "object";
  readonly properties: Readonly<Record<string, RoomPluginDataSchema>>;
  readonly required?: readonly string[];
}

export type RoomPluginDataSchema =
  | RoomPluginDataStringSchema
  | RoomPluginDataNumberSchema
  | RoomPluginDataBooleanSchema
  | RoomPluginDataNullSchema
  | RoomPluginDataEnumSchema
  | RoomPluginDataArraySchema
  | RoomPluginDataObjectSchema;

/**
 * Validates a bounded, declarative, non-executable data schema.
 * Rejects functions, regexes, $ref, combinators, defaults, unknown keywords, unsafe keys and excessive depth/size.
 */
export function validateRoomPluginDataSchema(
  value: unknown,
  limits: RoomPluginDataSchemaLimits = {},
  basePath = "$"
): RoomPluginDataSchema {
  const maxSchemaBytes = boundedPositiveInt(limits.maxSchemaBytes, ROOM_PLUGIN_V2_LIMITS.dataSchemaBytes, ROOM_PLUGIN_V2_LIMITS.dataSchemaBytes, basePath);
  const maxSchemaDepth = boundedPositiveInt(limits.maxSchemaDepth, ROOM_PLUGIN_V2_LIMITS.dataSchemaDepth, ROOM_PLUGIN_V2_LIMITS.dataSchemaDepth, basePath);
  const maxSchemaNodes = boundedPositiveInt(limits.maxSchemaNodes, ROOM_PLUGIN_V2_LIMITS.dataSchemaNodes, ROOM_PLUGIN_V2_LIMITS.dataSchemaNodes, basePath);
  const maxObjectProperties = boundedPositiveInt(limits.maxObjectProperties, ROOM_PLUGIN_V2_LIMITS.objectProperties, ROOM_PLUGIN_V2_LIMITS.objectProperties, basePath);
  const maxArrayItems = boundedPositiveInt(limits.maxArrayItems, ROOM_PLUGIN_V2_LIMITS.arrayItems, ROOM_PLUGIN_V2_LIMITS.arrayItems, basePath);
  const maxStringBytes = boundedPositiveInt(limits.maxStringBytes, ROOM_PLUGIN_V2_LIMITS.stringBytes, ROOM_PLUGIN_V2_LIMITS.stringBytes, basePath);
  const maxEnumValues = boundedPositiveInt(limits.maxEnumValues, ROOM_PLUGIN_V2_LIMITS.enumValues, ROOM_PLUGIN_V2_LIMITS.enumValues, basePath);
  const maxEnumValueBytes = boundedPositiveInt(limits.maxEnumValueBytes, ROOM_PLUGIN_V2_LIMITS.enumValueBytes, ROOM_PLUGIN_V2_LIMITS.enumValueBytes, basePath);

  const raw = copyRoomPluginData(
    value,
    { maxBytes: maxSchemaBytes, maxDepth: maxSchemaDepth * 2 + 2, sizeError: "invalid_data_schema" },
    { invalidNumber: "invalid_number", invalidData: "invalid_data_schema" }
  );

  let nodes = 0;
  function visit(node: RoomPluginJson, depth: number, path: string): void {
    if (++nodes > maxSchemaNodes) fail("invalid_data_schema", path);
    if (depth > maxSchemaDepth) fail("nesting_too_deep", path);
    const record = roomPluginRecord(node, path, "invalid_data_schema");
    if (Object.hasOwn(record, "nullable") && typeof record.nullable !== "boolean") {
      fail("invalid_data_schema", roomPluginDataPath(path, "nullable"));
    }
    switch (record.type) {
      case "string": {
        roomPluginFields(record, ["type", "minBytes", "maxBytes"], ["nullable", "plainText"], path);
        if (Object.hasOwn(record, "plainText") && typeof record.plainText !== "boolean") {
          fail("invalid_data_schema", roomPluginDataPath(path, "plainText"));
        }
        if (
          typeof record.minBytes !== "number" || typeof record.maxBytes !== "number" ||
          !Number.isSafeInteger(record.minBytes) || !Number.isSafeInteger(record.maxBytes) ||
          record.minBytes < 0 || record.maxBytes < record.minBytes || record.maxBytes > maxStringBytes
        ) {
          fail("invalid_data_schema", path);
        }
        break;
      }
      case "number": {
        roomPluginFields(record, ["type", "minimum", "maximum"], ["nullable", "integer"], path);
        if (Object.hasOwn(record, "integer") && typeof record.integer !== "boolean") {
          fail("invalid_data_schema", roomPluginDataPath(path, "integer"));
        }
        if (typeof record.minimum !== "number" || typeof record.maximum !== "number") {
          fail("invalid_data_schema", path);
        }
        if (record.minimum > record.maximum) fail("invalid_data_schema", path);
        if (record.integer === true && (!Number.isSafeInteger(record.minimum) || !Number.isSafeInteger(record.maximum))) {
          fail("invalid_data_schema", path);
        }
        break;
      }
      case "boolean":
        roomPluginFields(record, ["type"], ["nullable"], path);
        break;
      case "null":
        roomPluginFields(record, ["type"], [], path);
        break;
      case "enum": {
        roomPluginFields(record, ["type", "values"], ["nullable"], path);
        if (!Array.isArray(record.values) || record.values.length === 0 || record.values.length > maxEnumValues) {
          fail("invalid_data_schema", roomPluginDataPath(path, "values"));
        }
        const seen = new Set<string>();
        for (const choice of record.values) {
          if (typeof choice !== "string" || !choice.length || roomPluginUtf8ByteLength(choice) > maxEnumValueBytes || seen.has(choice)) {
            fail("invalid_data_schema", roomPluginDataPath(path, "values"));
          }
          seen.add(choice);
        }
        break;
      }
      case "array": {
        roomPluginFields(record, ["type", "items", "minItems", "maxItems"], ["nullable"], path);
        if (
          typeof record.minItems !== "number" || typeof record.maxItems !== "number" ||
          !Number.isSafeInteger(record.minItems) || !Number.isSafeInteger(record.maxItems) ||
          record.minItems < 0 || record.maxItems < record.minItems || record.maxItems > maxArrayItems
        ) {
          fail("invalid_data_schema", path);
        }
        visit(record.items, depth + 1, roomPluginDataPath(path, "items"));
        break;
      }
      case "object": {
        roomPluginFields(record, ["type", "properties"], ["required", "nullable"], path);
        const propsPath = roomPluginDataPath(path, "properties");
        const props = roomPluginRecord(record.properties, propsPath, "invalid_data_schema");
        const keys = Object.keys(props);
        if (keys.length > maxObjectProperties) fail("invalid_data_schema", propsPath);
        for (const [propName, propSchema] of Object.entries(props)) {
          const propPath = roomPluginDataPath(propsPath, propName);
          if (unsafeKeys.has(propName)) fail("unsafe_key", propPath);
          if (!schemaPropertyNamePattern.test(propName)) fail("invalid_name", propPath);
          visit(propSchema, depth + 1, propPath);
        }
        if (Object.hasOwn(record, "required")) {
          const reqPath = roomPluginDataPath(path, "required");
          if (!Array.isArray(record.required)) fail("invalid_data_schema", reqPath);
          const seenReq = new Set<string>();
          for (const reqKey of record.required) {
            if (typeof reqKey !== "string" || !Object.hasOwn(props, reqKey) || seenReq.has(reqKey)) {
              fail("invalid_data_schema", reqPath);
            }
            seenReq.add(reqKey);
          }
        }
        break;
      }
      default:
        fail("invalid_data_schema", roomPluginDataPath(path, "type"));
    }
  }

  visit(raw, 1, basePath);
  return raw as unknown as RoomPluginDataSchema;
}

export function matchRoomPluginDataSchema(schema: RoomPluginDataSchema, value: RoomPluginJson, path: string): void {
  if (value === null) {
    if (schema.type === "null" || schema.nullable === true) return;
    fail("schema_validation_failed", path);
  }
  switch (schema.type) {
    case "null":
      fail("schema_validation_failed", path);
    case "boolean":
      if (typeof value !== "boolean") fail("schema_validation_failed", path);
      return;
    case "string": {
      if (typeof value !== "string") fail("schema_validation_failed", path);
      if (schema.plainText === true && !isRoomPluginPlainText(value)) fail("schema_validation_failed", path);
      const bytes = roomPluginUtf8ByteLength(value);
      if (bytes < schema.minBytes || bytes > schema.maxBytes) fail("schema_validation_failed", path);
      return;
    }
    case "number":
      if (typeof value !== "number") fail("schema_validation_failed", path);
      if (!Number.isFinite(value)) fail("invalid_number", path);
      if (schema.integer === true && !Number.isSafeInteger(value)) fail("invalid_number", path);
      if (value < schema.minimum || value > schema.maximum) fail("invalid_number", path);
      return;
    case "enum":
      if (typeof value !== "string" || !schema.values.includes(value)) fail("schema_validation_failed", path);
      return;
    case "array":
      if (!Array.isArray(value)) fail("schema_validation_failed", path);
      if (value.length < schema.minItems || value.length > schema.maxItems) fail("schema_validation_failed", path);
      for (let i = 0; i < value.length; i++) {
        matchRoomPluginDataSchema(schema.items, value[i]!, roomPluginDataPath(path, String(i)));
      }
      return;
    case "object": {
      if (typeof value !== "object" || Array.isArray(value)) fail("schema_validation_failed", path);
      const record = value as Record<string, RoomPluginJson>;
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(schema.properties, key)) fail("unknown_field", roomPluginDataPath(path, key));
      }
      if (schema.required) {
        for (const reqKey of schema.required) {
          if (!Object.hasOwn(record, reqKey)) fail("missing_field", roomPluginDataPath(path, reqKey));
        }
      }
      for (const [key, propValue] of Object.entries(record)) {
        matchRoomPluginDataSchema(schema.properties[key]!, propValue, roomPluginDataPath(path, key));
      }
      return;
    }
  }
}

function resolveV2ValueLimits(limits: RoomPluginDataLimits, path: string): Required<RoomPluginDataLimits> {
  return {
    maxBytes: boundedPositiveInt(limits.maxBytes, ROOM_PLUGIN_V2_LIMITS.messageBytes, ROOM_PLUGIN_V2_LIMITS.messageBytes, path),
    maxDepth: boundedPositiveInt(limits.maxDepth, ROOM_PLUGIN_V2_LIMITS.dataDepth, ROOM_PLUGIN_V2_LIMITS.dataDepth, path),
    sizeError: limits.sizeError ?? "message_too_large"
  };
}

/** Validates plain data against a bounded declarative schema. No coercion, defaults or executable checks. */
export function validateRoomPluginDataValue(
  schemaInput: unknown,
  value: unknown,
  limits: RoomPluginDataLimits = {},
  basePath = "$"
): RoomPluginJson {
  const schema = validateRoomPluginDataSchema(schemaInput);
  const resolved = resolveV2ValueLimits(limits, basePath);
  const data = copyRoomPluginData(value, resolved, { invalidNumber: "invalid_number", invalidData: "invalid_data" });
  matchRoomPluginDataSchema(schema, data, basePath);
  return data;
}

/** Parses bounded UTF-8 JSON and validates it against a bounded declarative schema. */
export function parseRoomPluginDataValue(
  schemaInput: unknown,
  input: string | Uint8Array,
  limits: RoomPluginDataLimits = {},
  basePath = "$"
): RoomPluginJson {
  const schema = validateRoomPluginDataSchema(schemaInput);
  const resolved = resolveV2ValueLimits(limits, basePath);
  const data = parseRoomPluginJsonInternal(input, resolved, { invalidNumber: "invalid_number", invalidData: "invalid_data" });
  matchRoomPluginDataSchema(schema, data, basePath);
  return data;
}

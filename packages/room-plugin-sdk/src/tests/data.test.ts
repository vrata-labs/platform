import test from "node:test";
import assert from "node:assert/strict";
import { ROOM_PLUGIN_V2_LIMITS } from "../contracts.js";
import {
  parseRoomPluginDataValue,
  validateRoomPluginData,
  validateRoomPluginDataSchema,
  validateRoomPluginDataValue,
  type RoomPluginDataSchema
} from "../data.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";

function error(action: () => unknown, code: RoomPluginValidationErrorCode, path?: string): void {
  assert.throws(action, (cause: unknown) =>
    cause instanceof RoomPluginValidationError
    && cause.code === code
    && (path === undefined || cause.path === path));
}

const telemetrySchema: RoomPluginDataSchema = {
  type: "object",
  properties: {
    label: { type: "string", minBytes: 1, maxBytes: 32, plainText: true },
    mode: { type: "enum", values: ["idle", "run", "brake"] },
    active: { type: "boolean" },
    step: { type: "number", minimum: 0, maximum: 1000, integer: true },
    pose: { type: "array", minItems: 3, maxItems: 3, items: { type: "number", minimum: -100, maximum: 100 } },
    note: { type: "string", minBytes: 0, maxBytes: 64, nullable: true }
  },
  required: ["label", "mode", "active", "step", "pose"]
};

test("bounded declarative data schemas validate plain values and preserve immutability", () => {
  const schema = validateRoomPluginDataSchema(telemetrySchema);
  assert.equal(schema.type, "object");

  const valid = {
    label: "Вал-1",
    mode: "run",
    active: true,
    step: 42,
    pose: [1.25, -0.5, 10],
    note: null
  };
  const checked = validateRoomPluginDataValue(schema, valid);
  assert.deepEqual(JSON.parse(JSON.stringify(checked)), valid);
  assert.equal(Object.isFrozen(checked), true);
  assert.equal(Object.getPrototypeOf(checked), null);

  const parsed = parseRoomPluginDataValue(schema, JSON.stringify(valid));
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), valid);

  const bytes = new TextEncoder().encode(JSON.stringify({ ...valid, note: "ok" }));
  assert.deepEqual(JSON.parse(JSON.stringify(parseRoomPluginDataValue(schema, bytes))), { ...valid, note: "ok" });

  // Null schema and nullable primitive checks.
  assert.equal(validateRoomPluginDataValue({ type: "null" }, null), null);
  error(() => validateRoomPluginDataValue({ type: "null" }, 0), "schema_validation_failed");
  error(() => validateRoomPluginDataValue({ type: "string", minBytes: 1, maxBytes: 8 }, null), "schema_validation_failed");

  // UTF-8 byte limits count bytes, not UTF-16 code units ("Ж" is 2 UTF-8 bytes).
  const utf8Schema: RoomPluginDataSchema = { type: "string", minBytes: 2, maxBytes: 4, plainText: true };
  assert.equal(validateRoomPluginDataValue(utf8Schema, "ЖЖ"), "ЖЖ");
  error(() => validateRoomPluginDataValue(utf8Schema, "ЖЖЖ"), "schema_validation_failed");
  error(() => validateRoomPluginDataValue(utf8Schema, "a\nb"), "schema_validation_failed");
});

test("executable schemas, combinators, refs, getters and non-plain objects are rejected", () => {
  // Forbidden schema keywords (no regexes, refs, expressions, combinators, defaults, open objects).
  for (const forbidden of [
    { type: "string", minBytes: 0, maxBytes: 16, pattern: "^[a-z]+$" },
    { type: "string", minBytes: 0, maxBytes: 16, $ref: "#/defs/name" },
    { type: "string", minBytes: 0, maxBytes: 16, format: "uri" },
    { type: "string", minBytes: 0, maxBytes: 16, default: "x" },
    { type: "string", minBytes: 0, maxBytes: 16, expression: "value.length > 0" },
    { type: "object", properties: {}, additionalProperties: true },
    { type: "object", properties: {}, oneOf: [{ type: "boolean" }] },
    { type: "object", properties: {}, allOf: [{ type: "boolean" }] },
    { type: "object", properties: {}, anyOf: [{ type: "boolean" }] }
  ]) {
    error(() => validateRoomPluginDataSchema(forbidden), "unknown_field");
  }

  // Non-plain / executable JS values in schema or data.
  error(() => validateRoomPluginDataSchema({ type: "string", minBytes: 0, maxBytes: 16, validate: () => true }), "invalid_data_schema");
  error(() => validateRoomPluginDataSchema({ type: "string", minBytes: 0, maxBytes: 16, regex: /abc/ }), "invalid_data_schema");
  const withGetter = { type: "boolean" };
  Object.defineProperty(withGetter, "nullable", { enumerable: true, get: () => true });
  error(() => validateRoomPluginDataSchema(withGetter), "invalid_data_schema");

  const cyclic: Record<string, unknown> = { type: "object", properties: {} };
  (cyclic.properties as Record<string, unknown>).self = cyclic;
  error(() => validateRoomPluginDataSchema(cyclic), "invalid_data_schema");

  // Unsafe keys in schema and data.
  const protoSchemaJson = '{"type":"object","properties":{"__proto__":{"type":"boolean"}}}';
  error(() => validateRoomPluginDataSchema(JSON.parse(protoSchemaJson)), "unsafe_key");
  error(() => validateRoomPluginDataSchema({ type: "object", properties: { constructor: { type: "boolean" } } }), "unsafe_key");
  error(() => parseRoomPluginDataValue(telemetrySchema, '{"__proto__":{},"label":"a","mode":"idle","active":true,"step":0,"pose":[0,0,0]}'), "unsafe_key");

  // Unknown fields and missing required fields in data.
  error(() => validateRoomPluginDataValue(telemetrySchema, {
    label: "x", mode: "idle", active: true, step: 1, pose: [0, 0, 0], extra: 1
  }), "unknown_field", "$.extra");
  error(() => validateRoomPluginDataValue(telemetrySchema, {
    label: "x", mode: "idle", active: true, pose: [0, 0, 0]
  }), "missing_field", "$.step");
});

test("schema and data enforce strict depth, size and duplicate-key bounds", () => {
  // Schema nesting depth: depth 6 passes, depth 7 fails.
  function nestedSchema(depth: number): Record<string, unknown> {
    if (depth === 1) return { type: "boolean" };
    return { type: "object", properties: { child: nestedSchema(depth - 1) } };
  }
  assert.equal(validateRoomPluginDataSchema(nestedSchema(ROOM_PLUGIN_V2_LIMITS.dataSchemaDepth)).type, "object");
  error(() => validateRoomPluginDataSchema(nestedSchema(ROOM_PLUGIN_V2_LIMITS.dataSchemaDepth + 1)), "nesting_too_deep");

  // Tighter schema depth and node limits.
  error(() => validateRoomPluginDataSchema(nestedSchema(3), { maxSchemaDepth: 2 }), "nesting_too_deep");
  const manyProps: Record<string, RoomPluginDataSchema> = {};
  for (let i = 0; i < 6; i++) manyProps[`p${i}`] = { type: "boolean" };
  error(() => validateRoomPluginDataSchema({ type: "object", properties: manyProps }, { maxSchemaNodes: 5 }), "invalid_data_schema");
  error(() => validateRoomPluginDataSchema({ type: "object", properties: manyProps }, { maxObjectProperties: 4 }), "invalid_data_schema");

  // Oversized schema rejected.
  const hugeEnumValues = Array.from({ length: ROOM_PLUGIN_V2_LIMITS.enumValues }, (_, i) => `v${i}_${"a".repeat(240)}`);
  error(() => validateRoomPluginDataSchema({ type: "enum", values: hugeEnumValues }, { maxSchemaBytes: 2048 }), "invalid_data_schema");

  // Data depth limit enforced for both in-memory objects and raw JSON text.
  const depth6Schema = validateRoomPluginDataSchema(nestedSchema(6));
  function nestedValue(depth: number): unknown {
    if (depth === 1) return true;
    return { child: nestedValue(depth - 1) };
  }
  assert.deepEqual(JSON.parse(JSON.stringify(validateRoomPluginDataValue(depth6Schema, nestedValue(6)))), nestedValue(6));
  error(() => validateRoomPluginDataValue(depth6Schema, nestedValue(6), { maxDepth: 4 }), "nesting_too_deep");
  error(() => parseRoomPluginDataValue(depth6Schema, JSON.stringify(nestedValue(6)), { maxDepth: 4 }), "nesting_too_deep");
  // Excessive JSON nesting rejected even before matching a flat schema.
  error(() => parseRoomPluginDataValue({ type: "boolean" }, "[".repeat(ROOM_PLUGIN_V2_LIMITS.dataDepth + 1) + "]".repeat(ROOM_PLUGIN_V2_LIMITS.dataDepth + 1)), "nesting_too_deep");

  // Data size limit enforced before and after JSON decoding.
  const stringSchema: RoomPluginDataSchema = { type: "string", minBytes: 0, maxBytes: ROOM_PLUGIN_V2_LIMITS.stringBytes };
  error(() => validateRoomPluginDataValue(stringSchema, "a".repeat(200), { maxBytes: 128 }), "message_too_large");
  error(() => parseRoomPluginDataValue(stringSchema, new Uint8Array(ROOM_PLUGIN_V2_LIMITS.messageBytes + 1).fill(0xff)), "message_too_large");
  // Duplicate JSON keys rejected before parsing.
  error(() => parseRoomPluginDataValue(telemetrySchema, '{"label":"a","label":"b","mode":"idle","active":true,"step":0,"pose":[0,0,0]}'), "duplicate_field");
  // Caller cannot loosen limits past platform hard caps.
  error(() => validateRoomPluginDataValue(stringSchema, "ok", { maxBytes: ROOM_PLUGIN_V2_LIMITS.messageBytes + 1 }), "invalid_number");
  error(() => validateRoomPluginDataValue(stringSchema, "ok", { maxDepth: ROOM_PLUGIN_V2_LIMITS.dataDepth + 1 }), "invalid_number");
});

test("invalid numbers (NaN, Infinity, overflow, unsafe integers, floats and out-of-range) are rejected", () => {
  const floatSchema: RoomPluginDataSchema = { type: "number", minimum: -10, maximum: 10 };
  const intSchema: RoomPluginDataSchema = { type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, integer: true };

  // Schema bounds reject non-finite or inverted numbers.
  error(() => validateRoomPluginDataSchema({ type: "number", minimum: Number.NaN, maximum: 10 }), "invalid_number");
  error(() => validateRoomPluginDataSchema({ type: "number", minimum: 0, maximum: Number.POSITIVE_INFINITY }), "invalid_number");
  error(() => validateRoomPluginDataSchema({ type: "number", minimum: Number.NEGATIVE_INFINITY, maximum: 0 }), "invalid_number");
  error(() => validateRoomPluginDataSchema({ type: "number", minimum: 10, maximum: 5 }), "invalid_data_schema");
  error(() => validateRoomPluginDataSchema({ type: "number", minimum: 0.5, maximum: 10, integer: true }), "invalid_data_schema");

  // Data values reject NaN, Infinity, -Infinity, JSON overflow 1e309/-1e309.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    error(() => validateRoomPluginDataValue(floatSchema, bad), "invalid_number");
    error(() => validateRoomPluginDataValue(telemetrySchema, {
      label: "x", mode: "idle", active: true, step: 1, pose: [0, bad, 0]
    }), "invalid_number");
    // v1 validateRoomPluginData keeps its original invalid_data contract.
    error(() => validateRoomPluginData({ value: bad }), "invalid_data");
  }
  error(() => parseRoomPluginDataValue(floatSchema, "1e309"), "invalid_number");
  error(() => parseRoomPluginDataValue(floatSchema, "-1e309"), "invalid_number");

  // Out-of-range and integer violations.
  error(() => validateRoomPluginDataValue(floatSchema, 10.001), "invalid_number");
  error(() => validateRoomPluginDataValue(floatSchema, -10.001), "invalid_number");
  error(() => validateRoomPluginDataValue(intSchema, 1.5), "invalid_number");
  error(() => validateRoomPluginDataValue(intSchema, -1), "invalid_number");
  error(() => validateRoomPluginDataValue(intSchema, Number.MAX_SAFE_INTEGER + 1), "invalid_number");
  assert.equal(validateRoomPluginDataValue(intSchema, Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(validateRoomPluginDataValue(floatSchema, -10), -10);
});

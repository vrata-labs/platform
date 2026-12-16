import test from "node:test";
import assert from "node:assert/strict";
import { ROOM_PLUGIN_V2_LIMITS } from "../contracts.js";
import {
  parseRoomPluginV2Message,
  validateRoomPluginRequest,
  validateRoomPluginV2Message,
  validateRoomPluginV2MessageContract,
  type RoomPluginV2MessageContract
} from "../messages.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";

function error(action: () => unknown, code: RoomPluginValidationErrorCode, path?: string): void {
  assert.throws(action, (cause: unknown) =>
    cause instanceof RoomPluginValidationError
    && cause.code === code
    && (path === undefined || cause.path === path));
}
const claim = { sdkApiVersion: 1, requestId: "r1", operation: "seating.claimSelfOnEntry", payload: { seatId: "seat-1" } };

const v2Contract: RoomPluginV2MessageContract = {
  sdkApiVersion: 2,
  inputs: [
    {
      name: "part",
      schemaVersion: 1,
      capability: "input.scene",
      schema: {
        type: "object",
        properties: { partId: { type: "string", minBytes: 1, maxBytes: 32, plainText: true } },
        required: ["partId"]
      }
    },
    {
      name: "prices",
      schemaVersion: 2,
      capability: "data.public.read",
      schema: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        items: {
          type: "object",
          properties: {
            symbol: { type: "enum", values: ["A", "B"] },
            price: { type: "number", minimum: 0, maximum: 100000 }
          },
          required: ["symbol", "price"]
        }
      }
    }
  ],
  outputs: [
    {
      name: "hint",
      schemaVersion: 1,
      capability: "view.ui",
      schema: {
        type: "object",
        properties: { text: { type: "string", minBytes: 0, maxBytes: 128, plainText: true } },
        required: ["text"]
      }
    }
  ],
  commands: [
    {
      channel: "board",
      name: "move",
      schemaVersion: 3,
      payloadSchema: {
        type: "object",
        properties: {
          from: { type: "string", minBytes: 2, maxBytes: 2, plainText: true },
          to: { type: "string", minBytes: 2, maxBytes: 2, plainText: true }
        },
        required: ["from", "to"]
      },
      outcomeSchema: {
        type: "object",
        properties: { check: { type: "boolean" } },
        required: ["check"]
      }
    },
    {
      channel: "model",
      name: "drive",
      schemaVersion: 1,
      payloadSchema: {
        type: "object",
        properties: {
          throttle: { type: "number", minimum: -1, maximum: 1 },
          rudder: { type: "number", minimum: -1, maximum: 1 }
        },
        required: ["throttle", "rudder"]
      }
    }
  ],
  snapshots: [
    {
      channel: "board",
      schemaVersion: 3,
      visibility: "public",
      schema: {
        type: "object",
        properties: {
          turn: { type: "enum", values: ["white", "black"] },
          plies: { type: "number", minimum: 0, maximum: 1000, integer: true }
        },
        required: ["turn", "plies"]
      }
    }
  ],
  measurements: [
    {
      name: "model.pose",
      schemaVersion: 2,
      schema: {
        type: "object",
        properties: {
          position: { type: "array", minItems: 3, maxItems: 3, items: { type: "number", minimum: -1000, maximum: 1000 } },
          speed: { type: "number", minimum: 0, maximum: 100 }
        },
        required: ["position", "speed"]
      }
    }
  ]
};

test("plugin cannot inject participant, generation, room, token or arbitrary pose commands", () => {
  for (const key of ["participantId", "roomId", "bindingRevision", "generation", "token"]) {
    error(() => validateRoomPluginRequest({ ...claim, [key]: "forged" }), "unknown_field");
    error(() => validateRoomPluginRequest({ ...claim, payload: { ...claim.payload, [key]: "forged" } }), "unknown_field");
  }
  error(() => validateRoomPluginRequest({ ...claim, operation: "pose.set", payload: { x: 1, y: 2, z: 3 } }), "unknown_capability");
  error(() => validateRoomPluginRequest({ ...claim, sdkApiVersion: 2 }), "unsupported_sdk_api_version");
  error(() => validateRoomPluginRequest({ ...claim, payload: null }), "invalid_request");
  error(() => validateRoomPluginRequest({ ...claim, payload: { seatId: 1 } }), "invalid_request");
  error(() => validateRoomPluginRequest({ ...claim, requestId: "" }), "invalid_request");
});

test("v2 validates input, output, command, commandOutcome, snapshot and measurement messages against bounded schemas", () => {
  const inputMsg = validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "input", direction: "host->client", name: "part", schemaVersion: 1,
    hostTimeMs: 1200, payload: { partId: "shaft-1" }
  }, { expectedDirection: "host->client", grantedAccess: "read", grantedCapabilities: ["input.scene"] });
  assert.equal(inputMsg.kind, "input");

  const quotesMsg = parseRoomPluginV2Message(v2Contract, JSON.stringify({
    sdkApiVersion: 2, kind: "input", direction: "host->client", name: "prices", schemaVersion: 2,
    payload: [{ symbol: "A", price: 101.25 }]
  }), { expectedDirection: "host->client", grantedAccess: "read", grantedCapabilities: ["data.public.read"] });
  assert.equal(quotesMsg.kind, "input");

  const outputMsg = validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "output", direction: "client->host", name: "hint", schemaVersion: 1,
    payload: { text: "Установите подшипник" }
  }, { expectedDirection: "client->host", grantedAccess: "write", grantedCapabilities: ["view.ui"] });
  assert.equal(outputMsg.kind, "output");

  const commandMsg = parseRoomPluginV2Message(v2Contract, JSON.stringify({
    sdkApiVersion: 2, kind: "command", direction: "client->host", channel: "board", name: "move",
    schemaVersion: 3, commandId: "cmd-1", expectedRevision: 17, epoch: 2, payload: { from: "e2", to: "e4" }
  }), { expectedDirection: "client->host", grantedAccess: "write", grantedCapabilities: ["shared.command.send"] });
  assert.equal(commandMsg.kind, "command");

  const outcomeMsg = validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "commandOutcome", direction: "host->client", channel: "board", name: "move",
    schemaVersion: 3, commandId: "cmd-1", status: "accepted", epoch: 2, revision: 18, payload: { check: false }
  }, { expectedDirection: "host->client", grantedAccess: "write", grantedCapabilities: ["shared.command.send"] });
  assert.equal(outcomeMsg.kind, "commandOutcome");

  const snapshotMsg = validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "board", schemaVersion: 3,
    epoch: 2, revision: 18, visibility: "public", seriesId: "s1", referenceTimeMs: 5000, seqBoundary: 10,
    payload: { turn: "black", plies: 1 }
  }, { expectedDirection: "host->client", grantedAccess: "read", grantedCapabilities: ["shared.snapshot.read"] });
  assert.equal(snapshotMsg.kind, "snapshot");

  const measurementMsg = parseRoomPluginV2Message(v2Contract, JSON.stringify({
    sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: "model.pose", schemaVersion: 2,
    seriesId: "run-1", seq: 42, sampleTimeMs: 6500, payload: { position: [1, 0, -2.5], speed: 4.5 }
  }), { expectedDirection: "host->client", grantedAccess: "read", grantedCapabilities: ["motion.stream.read"] });
  assert.equal(measurementMsg.kind, "measurement");
});

test("v2 enforces direction, read-does-not-expand-write, independent versions and hidden-hand rejection", () => {
  // Wrong directions for every message kind.
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "input", direction: "client->host", name: "part", schemaVersion: 1, payload: { partId: "a" }
  }), "invalid_direction", "$.direction");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "output", direction: "host->client", name: "hint", schemaVersion: 1, payload: { text: "hi" }
  }), "invalid_direction", "$.direction");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "command", direction: "host->client", channel: "board", name: "move",
    schemaVersion: 3, commandId: "c1", expectedRevision: 0, payload: { from: "e2", to: "e4" }
  }), "invalid_direction", "$.direction");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "snapshot", direction: "client->host", channel: "board", schemaVersion: 3,
    epoch: 0, revision: 0, payload: { turn: "white", plies: 0 }
  }), "invalid_direction", "$.direction");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "measurement", direction: "client->host", name: "model.pose", schemaVersion: 2,
    seriesId: "s1", seq: 0, sampleTimeMs: 0, payload: { position: [0, 0, 0], speed: 0 }
  }), "invalid_direction", "$.direction");
  // Expected boundary direction catches spoofing.
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "board", schemaVersion: 3,
    epoch: 0, revision: 0, payload: { turn: "white", plies: 0 }
  }, { expectedDirection: "client->host" }), "invalid_direction", "$.direction");

  // Read permission never expands to write (neither via grantedAccess nor read-only capability list).
  const moveCommand = {
    sdkApiVersion: 2, kind: "command", direction: "client->host", channel: "board", name: "move",
    schemaVersion: 3, commandId: "c1", expectedRevision: 0, payload: { from: "e2", to: "e4" }
  };
  const hintOutput = {
    sdkApiVersion: 2, kind: "output", direction: "client->host", name: "hint", schemaVersion: 1, payload: { text: "hi" }
  };
  error(() => validateRoomPluginV2Message(v2Contract, moveCommand, { grantedAccess: "read" }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, hintOutput, { grantedAccess: "read" }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, moveCommand, {
    grantedCapabilities: ["shared.snapshot.read", "data.public.read", "motion.stream.read"]
  }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, hintOutput, {
    grantedCapabilities: ["input.ui", "data.public.read"]
  }), "write_not_allowed", "$.kind");

  // Snapshot read permission never grants access to a personal command outcome.
  const moveOutcome = {
    sdkApiVersion: 2, kind: "commandOutcome", direction: "host->client", channel: "board", name: "move",
    schemaVersion: 3, commandId: "c1", status: "accepted", epoch: 2, revision: 18, payload: { check: false }
  };
  error(() => validateRoomPluginV2Message(v2Contract, moveOutcome, {
    expectedDirection: "host->client", grantedAccess: "read"
  }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, moveOutcome, {
    expectedDirection: "host->client", grantedCapabilities: ["shared.snapshot.read"]
  }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, moveOutcome, {
    expectedDirection: "host->client", grantedAccess: "read", grantedCapabilities: ["shared.snapshot.read"]
  }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, moveOutcome, {
    expectedDirection: "host->client", grantedAccess: "write", grantedCapabilities: ["shared.snapshot.read"]
  }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, moveOutcome, {
    expectedDirection: "host->client", grantedAccess: "read", grantedCapabilities: ["shared.command.send"]
  }), "write_not_allowed", "$.kind");
  assert.equal(validateRoomPluginV2Message(v2Contract, moveOutcome, {
    expectedDirection: "host->client", grantedCapabilities: ["shared.command.send"]
  }).kind, "commandOutcome");

  // Room-side commandOutcome still requires room.execute with write access.
  const roomOutcome = { ...moveOutcome, direction: "room->host" as const };
  error(() => validateRoomPluginV2Message(v2Contract, roomOutcome, {
    expectedDirection: "room->host", grantedAccess: "read"
  }), "write_not_allowed", "$.kind");
  error(() => validateRoomPluginV2Message(v2Contract, roomOutcome, {
    expectedDirection: "room->host", grantedCapabilities: ["shared.snapshot.read", "shared.command.send"]
  }), "write_not_allowed", "$.kind");
  assert.equal(validateRoomPluginV2Message(v2Contract, roomOutcome, {
    expectedDirection: "room->host", grantedAccess: "write", grantedCapabilities: ["room.execute"]
  }).kind, "commandOutcome");

  // Output definition in contract cannot bind to a read capability.
  error(() => validateRoomPluginV2MessageContract({
    sdkApiVersion: 2,
    outputs: [{ name: "bad", schemaVersion: 1, capability: "data.public.read", schema: { type: "boolean" } }]
  }), "write_not_allowed");

  // Independent sdkApiVersion and per-message schemaVersion mismatches.
  error(() => validateRoomPluginV2Message(v2Contract, { ...moveCommand, sdkApiVersion: 1 }), "unsupported_sdk_api_version", "$.sdkApiVersion");
  error(() => validateRoomPluginV2Message(v2Contract, { ...moveCommand, schemaVersion: 2 }), "unsupported_version", "$.schemaVersion");
  error(() => validateRoomPluginV2Message(v2Contract, { ...hintOutput, schemaVersion: 9 }), "unsupported_version", "$.schemaVersion");

  // Hidden hand / personal snapshots rejected in both contract and messages.
  error(() => validateRoomPluginV2MessageContract({
    sdkApiVersion: 2,
    snapshots: [{ channel: "hand", schemaVersion: 1, visibility: "personal", schema: { type: "boolean" } }]
  }), "unsupported_personal_snapshots", "$.snapshots[0].visibility");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "board", schemaVersion: 3,
    epoch: 0, revision: 0, visibility: "personal", payload: { turn: "white", plies: 0 }
  }), "unsupported_personal_snapshots", "$.visibility");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "board", schemaVersion: 3,
    epoch: 0, revision: 0, payload: { turn: "white", plies: 0 }
  }, { grantedCapabilities: ["shared.personalSnapshots" as unknown as "shared.snapshot.read"] }), "unsupported_personal_snapshots");
});

test("v2 rejects name conflicts, spoofing fields, invalid numbers, oversized messages and deep nesting", () => {
  // Contract name conflicts across every section.
  error(() => validateRoomPluginV2MessageContract({
    sdkApiVersion: 2,
    inputs: [
      { name: "dup", schemaVersion: 1, schema: { type: "boolean" } },
      { name: "dup", schemaVersion: 1, schema: { type: "boolean" } }
    ]
  }), "name_conflict", "$.inputs[1].name");
  error(() => validateRoomPluginV2MessageContract({
    sdkApiVersion: 2,
    outputs: [
      { name: "dup", schemaVersion: 1, schema: { type: "boolean" } },
      { name: "dup", schemaVersion: 1, schema: { type: "boolean" } }
    ]
  }), "name_conflict", "$.outputs[1].name");
  error(() => validateRoomPluginV2MessageContract({
    sdkApiVersion: 2,
    commands: [
      { channel: "board", name: "move", schemaVersion: 1, payloadSchema: { type: "boolean" } },
      { channel: "board", name: "move", schemaVersion: 2, payloadSchema: { type: "boolean" } }
    ]
  }), "name_conflict", "$.commands[1].name");
  error(() => validateRoomPluginV2MessageContract({
    sdkApiVersion: 2,
    snapshots: [
      { channel: "board", schemaVersion: 1, schema: { type: "boolean" } },
      { channel: "board", schemaVersion: 1, schema: { type: "boolean" } }
    ]
  }), "name_conflict", "$.snapshots[1].channel");
  error(() => validateRoomPluginV2MessageContract({
    sdkApiVersion: 2,
    measurements: [
      { name: "model.pose", schemaVersion: 1, schema: { type: "boolean" } },
      { name: "model.pose", schemaVersion: 1, schema: { type: "boolean" } }
    ]
  }), "name_conflict", "$.measurements[1].name");

  // Unknown logical names and anti-spoofing fields.
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "input", direction: "host->client", name: "unknown", schemaVersion: 1, payload: {}
  }), "invalid_name", "$.name");
  for (const key of ["participantId", "roomId", "generation", "token", "role"]) {
    error(() => validateRoomPluginV2Message(v2Contract, {
      sdkApiVersion: 2, kind: "output", direction: "client->host", name: "hint", schemaVersion: 1,
      payload: { text: "ok" }, [key]: "forged"
    }), "unknown_field");
    error(() => validateRoomPluginV2Message(v2Contract, {
      sdkApiVersion: 2, kind: "output", direction: "client->host", name: "hint", schemaVersion: 1,
      payload: { text: "ok", [key]: "forged" }
    }), "unknown_field");
  }
  // Outcome payload forbidden when command did not declare outcomeSchema.
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "commandOutcome", direction: "host->client", channel: "model", name: "drive",
    schemaVersion: 1, commandId: "c1", status: "accepted", payload: { secret: 1 }
  }), "unknown_field", "$.payload");

  // Invalid numbers in counters and payloads.
  for (const badCounter of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    error(() => validateRoomPluginV2Message(v2Contract, {
      sdkApiVersion: 2, kind: "command", direction: "client->host", channel: "board", name: "move",
      schemaVersion: 3, commandId: "c1", expectedRevision: badCounter, payload: { from: "e2", to: "e4" }
    }), "invalid_number");
    error(() => validateRoomPluginV2Message(v2Contract, {
      sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: "model.pose", schemaVersion: 2,
      seriesId: "s1", seq: badCounter, sampleTimeMs: 100, payload: { position: [0, 0, 0], speed: 0 }
    }), "invalid_number");
  }
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "command", direction: "client->host", channel: "model", name: "drive",
    schemaVersion: 1, commandId: "c1", expectedRevision: 0, payload: { throttle: 2, rudder: 0 }
  }), "invalid_number", "$.payload.throttle");
  error(() => parseRoomPluginV2Message(v2Contract, JSON.stringify({
    sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: "model.pose", schemaVersion: 2,
    seriesId: "s1", seq: 1, sampleTimeMs: 10, payload: { position: [0, 0, 0], speed: 1 }
  }).replace("\"speed\":1", "\"speed\":1e309")), "invalid_number");

  // Size and nesting bounds on v2 messages.
  error(() => parseRoomPluginV2Message(v2Contract, new Uint8Array(ROOM_PLUGIN_V2_LIMITS.messageBytes + 1).fill(0x20)), "message_too_large");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "output", direction: "client->host", name: "hint", schemaVersion: 1,
    payload: { text: "a".repeat(120) }
  }, { limits: { maxBytes: 120 } }), "message_too_large");
  error(() => validateRoomPluginV2Message(v2Contract, {
    sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: "model.pose", schemaVersion: 2,
    seriesId: "s1", seq: 1, sampleTimeMs: 10, payload: { position: [0, 0, 0], speed: 1 }
  }, { limits: { maxDepth: 2 } }), "nesting_too_deep");
});

import test from "node:test";
import assert from "node:assert/strict";
import { validateRoomPluginRequest } from "../messages.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";

function error(action: () => unknown, code: RoomPluginValidationErrorCode): void {
  assert.throws(action, (cause: unknown) => cause instanceof RoomPluginValidationError && cause.code === code);
}
const claim = { sdkApiVersion: 1, requestId: "r1", operation: "seating.claimSelfOnEntry", payload: { seatId: "seat-1" } };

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

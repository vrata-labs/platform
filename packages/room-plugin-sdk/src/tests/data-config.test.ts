import test from "node:test";
import assert from "node:assert/strict";
import { parseRoomPluginJson, validateRoomPluginData } from "../data.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";

function error(action: () => unknown, code: RoomPluginValidationErrorCode): void {
  assert.throws(action, (cause: unknown) => cause instanceof RoomPluginValidationError && cause.code === code);
}

test("prototype pollution keys are rejected at every nesting level", () => {
  for (const key of ["__proto__", "prototype", "constructor"]) {
    const value = JSON.parse(`{"safe":{"${key}":{"polluted":true}}}`);
    error(() => validateRoomPluginData(value), "unsafe_key");
    error(() => parseRoomPluginJson(JSON.stringify(value)), "unsafe_key");
  }
  assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
});

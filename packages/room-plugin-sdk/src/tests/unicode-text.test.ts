import test from "node:test";
import assert from "node:assert/strict";
import {
  isRoomPluginPlainText, parseRoomPluginRequest,
  validateRoomPluginRequest,
  RoomPluginValidationError, type RoomPluginValidationErrorCode
} from "../index.js";
import { createRoomPluginArtifact } from "../artifact.js";

const forbiddenCodePoints = [
  0x0000, 0x0009, 0x000a, 0x007f, 0x0085,
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
  0x2066, 0x2067, 0x2068, 0x2069,
  0x200e, 0x200f, 0x061c, 0x2028, 0x2029, 0xfeff,
  0x200b, 0x200c, 0x200d, 0x00ad
];
const moduleSource = "export function dispose() {}";
const manifest = {
  schemaVersion: 1, sdkApiVersion: 1, id: "welcome-status", version: "1.0.0",
  displayName: "Приветствие", requestedCapabilities: ["status.set"], configSchema: {}
} as const;
const status = (text: string) => ({ sdkApiVersion: 1, requestId: "request-1", operation: "status.set", payload: { text } });

function rejected(action: () => unknown, code: RoomPluginValidationErrorCode, label: string): void {
  assert.throws(action, (cause: unknown) => cause instanceof RoomPluginValidationError && cause.code === code, label);
}

test("Unicode controls, directional formatting and separators fail plain-text policy and status validation", () => {
  for (const codePoint of forbiddenCodePoints) {
    const label = `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
    const text = `Обычный${String.fromCodePoint(codePoint)}статус`;
    assert.equal(isRoomPluginPlainText(text), false, label);
    assert.equal(isRoomPluginPlainText(text), false, `${label}: repeated check`);
    rejected(() => validateRoomPluginRequest(status(text)), "invalid_request", label);
    rejected(() => parseRoomPluginRequest(JSON.stringify(status(text))), "invalid_request", `${label}: JSON path`);
    rejected(() => createRoomPluginArtifact({ ...manifest, displayName: text }, moduleSource), "invalid_manifest", `${label}: displayName`);
  }
});

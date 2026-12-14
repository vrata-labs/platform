import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { validateRoomPluginArtifact } from "../artifact.js";
import { type RoomPluginManifest } from "../contracts.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";

const entry = "export function init(context) { return context.sdk.status.set('Welcome'); }\n";
const manifest: Omit<RoomPluginManifest, "entrySha256"> = {
  schemaVersion: 1, sdkApiVersion: 1, id: "welcome-status", version: "1.0.0", displayName: "Welcome status",
  requestedCapabilities: ["status.set"],
  configSchema: { greeting: { type: "string", required: false, minLength: 1, maxLength: 256 } }
};
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function raw(source = entry): Record<string, any> {
  return { manifest: { ...manifest, entrySha256: sha(source) }, entry: source };
}
function error(action: () => unknown, code: RoomPluginValidationErrorCode): void {
  assert.throws(action, (cause: unknown) => cause instanceof RoomPluginValidationError && cause.code === code);
}
function invalid(change: (value: Record<string, any>) => void, code: RoomPluginValidationErrorCode): void {
  const value = raw();
  change(value);
  error(() => validateRoomPluginArtifact(JSON.stringify(value)), code);
}

test("unknown and repeated capabilities cannot be smuggled through nested objects", () => {
  for (const capabilities of [["network.fetch"], [["status.set"]], { "status.set": true }, null, [null]]) {
    invalid(v => { v.manifest.requestedCapabilities = capabilities; }, "unknown_capability");
  }
  invalid(v => { v.manifest.requestedCapabilities = ["status.set", "status.set"]; }, "duplicate_capability");
  const value = raw();
  value.manifest.requestedCapabilities = [];
  assert.deepEqual([...validateRoomPluginArtifact(JSON.stringify(value)).artifact.manifest.requestedCapabilities], []);
});

test("multi-fault artifacts preserve manifest, entry hash, artifact hash then syntax precedence", () => {
  const value = raw("export const broken = ;");
  value.manifest.schemaVersion = 2; value.manifest.entrySha256 = "0".repeat(64);
  error(() => validateRoomPluginArtifact(JSON.stringify(value), "1".repeat(64)), "unsupported_schema_version");
  value.manifest.schemaVersion = 1;
  error(() => validateRoomPluginArtifact(JSON.stringify(value), "1".repeat(64)), "entry_checksum_mismatch");
  value.manifest.entrySha256 = sha(value.entry);
  error(() => validateRoomPluginArtifact(JSON.stringify(value), "1".repeat(64)), "artifact_checksum_mismatch");
  error(() => validateRoomPluginArtifact(JSON.stringify(value)), "invalid_module");
});

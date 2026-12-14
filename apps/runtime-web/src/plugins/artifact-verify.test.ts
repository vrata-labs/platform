import test from "node:test";
import assert from "node:assert/strict";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import { verifyRoomPluginArtifact } from "./artifact-verify.js";
import { roomPluginContentPath, type RoomPluginRuntimeBinding } from "./runtime-dto.js";

const built = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: "external.status", version: "1.0.0", displayName: "External status",
  requestedCapabilities: ["status.set"], configSchema: { greeting: { type: "string", required: true, minLength: 1, maxLength: 32 } } },
  "globalThis.mustNotExecute = true; export function init() {} // Привет ☕\r\n");
const binding = (): RoomPluginRuntimeBinding => ({ bindingId: "11111111-1111-4111-8111-111111111111", packageId: "22222222-2222-4222-8222-222222222222",
  pluginId: built.artifact.manifest.id, version: "1.0.0", artifactSha256: built.artifactSha256, enabled: true, generation: 1, bindingRevision: 1,
  config: { greeting: "<b>literal</b>" }, approvedCapabilities: ["status.set"], contentUrl: roomPluginContentPath("room", "22222222-2222-4222-8222-222222222222") });
test("insecure hosts fail closed instead of using an unverified hashing fallback", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
  try { await assert.rejects(verifyRoomPluginArtifact(built.bytes, binding()), { code: "insecure-context" }); }
  finally { if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor); else Reflect.deleteProperty(globalThis, "crypto"); }
});

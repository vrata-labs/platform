import test from "node:test";
import assert from "node:assert/strict";
import { createRoomPluginArtifact, createRoomPluginV2Artifact, extractRoomPluginV2ClientArtifact, roomPluginSha256 } from "@vrata/room-plugin-sdk/artifact";
import { verifyRoomPluginArtifact } from "./artifact-verify.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginClientPath, roomPluginContentPath, type RoomPluginRuntimeBinding } from "./runtime-dto.js";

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

test("v2 independently checks the delivery bytes, source package, decoded client, settings and supported operations", async () => {
  const manifest = { schemaVersion: 2, sdkApiVersion: 2, id: built.artifact.manifest.id, version: "1.0.0",
    displayName: "Local", configSchema: built.artifact.manifest.configSchema } as const;
  const deliver = (pkg: ReturnType<typeof createRoomPluginV2Artifact>) => {
    const { bytes, clientSha256, clientPartSha256 } = extractRoomPluginV2ClientArtifact(pkg);
    return { bytes, grant: { ...binding(), artifactSha256: pkg.artifactSha256, approvedCapabilities: [], client: { clientSha256, clientPartSha256 } } };
  };
  const source = "export function init() {} // Привет";
  const { bytes, grant } = deliver(createRoomPluginV2Artifact(manifest, source));
  await assert.rejects(verifyRoomPluginArtifact(bytes, { ...grant, artifactSha256: "a".repeat(64) }), { code: "integrity-failed" });
  await assert.rejects(verifyRoomPluginArtifact(bytes, { ...grant, config: {} }), { code: "invalid-artifact" });
  const forged = new TextEncoder().encode(new TextDecoder().decode(bytes).replace("Привет", "Подмена"));
  await assert.rejects(verifyRoomPluginArtifact(forged, { ...grant, client: { ...grant.client, clientPartSha256: roomPluginSha256(forged) } }),
    { code: "integrity-failed" });
  const required = deliver(createRoomPluginV2Artifact({ ...manifest, capabilities: [
    { name: "panel", capability: "view.ui", version: 1, access: "write", required: true }
  ] }, source));
  await assert.rejects(verifyRoomPluginArtifact(required.bytes, required.grant), { code: "unsupported-version" });
});

test("external command fallback follows installation access even when the viewer has no commands", async () => {
  const { bindingId, packageId, pluginId, version } = binding();
  const pkg = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: pluginId, version,
    displayName: "Counter", configSchema: {}, capabilities: [
      { name: "read", capability: "shared.snapshot.read", required: true, version: 1, access: "read" },
      { name: "send", capability: "shared.command.send", required: false, version: 1, access: "write",
        fallback: { mode: "display", capability: "view.ui", capabilityVersion: 1 } }
    ], channels: [{ name: "count", owner: "external", connection: "source", protocolVersion: 2, stateVersion: 1,
      commands: [{ name: "start", schemaVersion: 1, payloadSchema: { type: "null" } }],
      publicSnapshot: { schemaVersion: 1, schema: { type: "boolean" } } }] }, "export function init() {}");
  const { bytes, clientSha256, clientPartSha256 } = extractRoomPluginV2ClientArtifact(pkg);
  const viewer = (readOnly: boolean, commands: string[] = []) => parseRoomPluginRuntimeSnapshot(JSON.stringify({
    schemaVersion: 2, sdkApiVersion: 2, revision: 1, leaseExpiresAtMs: 1000, bindings: [{
      schemaVersion: 2, bindingId, packageId, pluginId, version, generation: 1, bindingRevision: 1,
      available: true, config: {}, approvedCapabilities: [], artifactSha256: pkg.artifactSha256, clientSha256, clientPartSha256,
      contentUrl: roomPluginClientPath("room", packageId, bindingId, 1), shared: [{ name: "count", commands }],
      ...(readOnly ? { externalReadOnly: true, ui: ["view.ui"] } : { ui: [] })
    }]
  }), "room").bindings[0];
  const read = await verifyRoomPluginArtifact(bytes, viewer(true));
  assert.equal(read.selection?.byName.send.capability, "view.ui");
  assert.deepEqual(read.selection?.activeFallbackModes, ["display"]);
  const write = await verifyRoomPluginArtifact(bytes, viewer(false));
  assert.equal(write.selection?.byName.send.capability, "shared.command.send");
  assert.throws(() => viewer(true, ["start"]), { code: "invalid-runtime-config" });
});

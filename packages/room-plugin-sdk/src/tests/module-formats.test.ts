import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esm from "../index.js";
import * as esmArtifact from "../artifact.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "package.json"));

const isGraphError = (ctor: Function, code: string) => (cause: unknown): boolean =>
  cause instanceof ctor && typeof cause === "object" && cause !== null && "code" in cause && cause.code === code;

test("require/import use distinct graphs with matching public values and shared errors within each graph", () => {
  const cjs = require("@vrata/room-plugin-sdk");
  const cjsArtifact = require("@vrata/room-plugin-sdk/artifact");
  assert.match(require.resolve("@vrata/room-plugin-sdk"), /[/\\]dist[/\\]commonjs[/\\]index\.js$/);
  assert.match(fileURLToPath(import.meta.resolve("@vrata/room-plugin-sdk")), /[/\\]dist[/\\]index\.js$/);
  assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort());
  assert.deepEqual(Object.keys(cjsArtifact).sort(), Object.keys(esmArtifact).sort());
  assert.deepEqual(cjs.ROOM_PLUGIN_LIMITS, esm.ROOM_PLUGIN_LIMITS);
  assert.equal(cjs.ROOM_PLUGIN_V2_SCHEMA_VERSION, esm.ROOM_PLUGIN_V2_SCHEMA_VERSION);
  assert.equal(cjs.ROOM_PLUGIN_V2_SDK_API_VERSION, esm.ROOM_PLUGIN_V2_SDK_API_VERSION);
  assert.deepEqual(cjs.ROOM_PLUGIN_SUPPORTED_SCHEMA_VERSIONS, esm.ROOM_PLUGIN_SUPPORTED_SCHEMA_VERSIONS);
  assert.throws(() => cjsArtifact.validateRoomPluginArtifact("bad"), error => error instanceof cjs.RoomPluginValidationError);
  assert.throws(() => esmArtifact.validateRoomPluginArtifact("bad"), error => error instanceof esm.RoomPluginValidationError);
});

test("v2 artifacts round-trip identically from ESM and CommonJS and reject tampering or unknown versions", () => {
  const cjs = require("@vrata/room-plugin-sdk");
  const cjsArtifact = require("@vrata/room-plugin-sdk/artifact");
  const manifestInput = {
    schemaVersion: 2 as const,
    sdkApiVersion: 2 as const,
    id: "dual-format-v2",
    version: "1.0.0",
    displayName: "Dual format v2",
    configSchema: { label: { type: "string" as const, required: false, minLength: 1, maxLength: 64 } }
  };
  const client = "export function init(context) { return context.config.label ?? 'ok'; }\n";

  const esmCreated = esmArtifact.createRoomPluginV2Artifact(manifestInput, client);
  const cjsCreated = cjsArtifact.createRoomPluginV2Artifact(manifestInput, client);
  assert.deepEqual(cjsCreated.bytes, esmCreated.bytes);
  assert.equal(cjsCreated.artifactSha256, esmCreated.artifactSha256);
  assert.equal(cjsCreated.clientSha256, esmCreated.clientSha256);

  const esmValidated = esmArtifact.validateAnyRoomPluginArtifact(cjsCreated.bytes, cjsCreated.artifactSha256);
  const cjsValidated = cjsArtifact.validateAnyRoomPluginArtifact(esmCreated.bytes, esmCreated.artifactSha256);
  assert.equal(esmValidated.schemaVersion, 2);
  if (esmValidated.schemaVersion !== 2) assert.fail("expected v2");
  assert.equal(cjsValidated.schemaVersion, 2);
  assert.equal(cjsValidated.clientSha256, esmValidated.clientSha256);

  const esmEnvelope = esm.parseAnyRoomPluginArtifactEnvelope(cjsCreated.bytes);
  const cjsEnvelope = cjs.parseAnyRoomPluginArtifactEnvelope(esmCreated.bytes);
  assert.equal(esmEnvelope.schemaVersion, 2);
  if (esmEnvelope.schemaVersion !== 2) assert.fail("expected v2");
  assert.equal(cjsEnvelope.schemaVersion, 2);
  assert.deepEqual(cjsEnvelope.clientBytes, esmEnvelope.clientBytes);

  // Strict v1 rejects v2 in both module graphs.
  assert.throws(() => cjsArtifact.validateRoomPluginArtifact(cjsCreated.bytes), isGraphError(cjs.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => esmArtifact.validateRoomPluginArtifact(esmCreated.bytes), isGraphError(esm.RoomPluginValidationError, "unsupported_schema_version"));

  // Tampered client module and unknown schemaVersion fail with each graph's RoomPluginValidationError.
  const tamperedClient = JSON.stringify({
    manifest: { ...esmCreated.artifact.manifest },
    client: client + " "
  });
  assert.throws(() => cjsArtifact.validateAnyRoomPluginArtifact(tamperedClient), isGraphError(cjs.RoomPluginValidationError, "entry_checksum_mismatch"));
  assert.throws(() => esmArtifact.validateAnyRoomPluginArtifact(tamperedClient), isGraphError(esm.RoomPluginValidationError, "entry_checksum_mismatch"));
  assert.throws(() => cjsArtifact.validateRoomPluginV2Artifact(cjsCreated.bytes, "0".repeat(64)), isGraphError(cjs.RoomPluginValidationError, "artifact_checksum_mismatch"));
  assert.throws(() => esmArtifact.validateRoomPluginV2Artifact(esmCreated.bytes, "0".repeat(64)), isGraphError(esm.RoomPluginValidationError, "artifact_checksum_mismatch"));

  const unknownVersion = JSON.stringify({
    manifest: { ...esmCreated.artifact.manifest, schemaVersion: 3 },
    client
  });
  assert.throws(() => cjsArtifact.validateAnyRoomPluginArtifact(unknownVersion), isGraphError(cjs.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => esmArtifact.validateAnyRoomPluginArtifact(unknownVersion), isGraphError(esm.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => cjs.parseAnyRoomPluginArtifactEnvelope(unknownVersion), isGraphError(cjs.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => esm.parseAnyRoomPluginArtifactEnvelope(unknownVersion), isGraphError(esm.RoomPluginValidationError, "unsupported_schema_version"));
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRoomPluginArtifact,
  createRoomPluginV2Artifact,
  validateAnyRoomPluginArtifact,
  validateAnyRoomPluginManifest,
  validateRoomPluginArtifact,
  validateRoomPluginManifest,
  validateRoomPluginV2Artifact,
  validateRoomPluginV2Manifest
} from "../artifact.js";
import { ROOM_PLUGIN_LIMITS, type RoomPluginManifest, type RoomPluginV2Manifest } from "../contracts.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";
import {
  parseAnyRoomPluginArtifactEnvelope,
  parseRoomPluginArtifactEnvelope,
  parseRoomPluginV2ArtifactEnvelope
} from "../manifest.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const entry = "export function init(context) { return context.sdk.status.set('Welcome'); }\n";
const manifest: Omit<RoomPluginManifest, "entrySha256"> = {
  schemaVersion: 1, sdkApiVersion: 1, id: "welcome-status", version: "1.0.0", displayName: "Welcome status",
  requestedCapabilities: ["status.set"],
  configSchema: { greeting: { type: "string", required: false, minLength: 1, maxLength: 256 } }
};
const v2Client = "export function init(context) { return context.config.greeting ?? 'Привет'; }\r\n";
const v2Manifest: Omit<RoomPluginV2Manifest, "clientSha256"> = {
  schemaVersion: 2, sdkApiVersion: 2, id: "local-trainer", version: "1.0.0", displayName: "Тренажёр сборки",
  configSchema: {
    greeting: { type: "string", required: false, minLength: 1, maxLength: 128 },
    steps: { type: "number", required: true, minimum: 1, maximum: 10 },
    hints: { type: "boolean", required: false },
    mode: { type: "enum", required: false, values: ["practice", "exam"] }
  }
};
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
function raw(source = entry): Record<string, any> {
  return { manifest: { ...manifest, entrySha256: sha(source) }, entry: source };
}
function rawV2(source = v2Client): Record<string, any> {
  return { manifest: { ...v2Manifest, clientSha256: sha(source) }, client: source };
}
function error(action: () => unknown, code: RoomPluginValidationErrorCode, path?: string): void {
  assert.throws(action, (cause: unknown) =>
    cause instanceof RoomPluginValidationError
    && cause.code === code
    && (path === undefined || cause.path === path));
}
function invalid(change: (value: Record<string, any>) => void, code: RoomPluginValidationErrorCode): void {
  const value = raw();
  change(value);
  error(() => validateRoomPluginArtifact(JSON.stringify(value)), code);
}
function invalidV2(change: (value: Record<string, any>) => void, code: RoomPluginValidationErrorCode, path?: string): void {
  const value = rawV2();
  change(value);
  error(() => validateRoomPluginV2Artifact(JSON.stringify(value)), code, path);
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(value)), code, path);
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

test("v1 packaging stays byte-for-byte identical and is accepted by strict v1 and version-aware validators", () => {
  const expectedJson = JSON.stringify({
    entry,
    manifest: {
      configSchema: { greeting: { maxLength: 256, minLength: 1, required: false, type: "string" } },
      displayName: "Welcome status",
      entrySha256: sha(entry),
      id: "welcome-status",
      requestedCapabilities: ["status.set"],
      schemaVersion: 1,
      sdkApiVersion: 1,
      version: "1.0.0"
    }
  }) + "\n";
  const created = createRoomPluginArtifact(manifest, entry);
  assert.deepEqual(created.bytes, new TextEncoder().encode(expectedJson));
  assert.equal(created.artifactSha256, sha(expectedJson));

  const exampleDir = join(root, "examples/welcome-status");
  const exampleManifest = JSON.parse(readFileSync(join(exampleDir, "manifest.json"), "utf8")) as Omit<RoomPluginManifest, "entrySha256">;
  const exampleEntry = readFileSync(join(exampleDir, "entry.bundle.mjs"), "utf8");
  const checkedInBytes = new Uint8Array(readFileSync(join(exampleDir, "welcome-status.vrata-plugin.json")));
  const reproduced = createRoomPluginArtifact(exampleManifest, exampleEntry);
  assert.deepEqual(reproduced.bytes, checkedInBytes);
  assert.equal(reproduced.artifactSha256, sha(checkedInBytes));

  const anyValidated = validateAnyRoomPluginArtifact(checkedInBytes, reproduced.artifactSha256);
  assert.equal(anyValidated.schemaVersion, 1);
  if (anyValidated.schemaVersion !== 1) assert.fail("expected v1");
  assert.equal(anyValidated.artifactSha256, reproduced.artifactSha256);
  assert.equal(anyValidated.entrySha256, reproduced.entrySha256);
  assert.deepEqual(anyValidated.bytes, checkedInBytes);

  const anyEnvelope = parseAnyRoomPluginArtifactEnvelope(checkedInBytes);
  assert.equal(anyEnvelope.schemaVersion, 1);
  if (anyEnvelope.schemaVersion !== 1) assert.fail("expected v1");
  assert.equal(anyEnvelope.byteLength, checkedInBytes.byteLength);
  assert.equal(anyEnvelope.entryByteLength, reproduced.entryByteLength);
});

test("v2 packaging and validation check client module, config schema, hashes and preserve exact bytes", () => {
  const packed = createRoomPluginV2Artifact(v2Manifest, v2Client);
  const packedAgain = createRoomPluginV2Artifact(v2Manifest, v2Client);
  assert.equal(packed.schemaVersion, 2);
  assert.deepEqual(packed.bytes, packedAgain.bytes);
  assert.equal(packed.artifactSha256, packedAgain.artifactSha256);
  assert.equal(packed.clientSha256, sha(v2Client));
  assert.equal(packed.clientByteLength, Buffer.byteLength(v2Client, "utf8"));
  assert.equal(packed.byteLength, packed.bytes.byteLength);
  assert.equal(packed.artifact.client, v2Client);

  const mutableInput = new Uint8Array(packed.bytes);
  const validated = validateRoomPluginV2Artifact(mutableInput, packed.artifactSha256);
  mutableInput[0] = 0;
  assert.deepEqual(validated.bytes, packed.bytes);

  const anyValidated = validateAnyRoomPluginArtifact(packed.bytes, packed.artifactSha256);
  assert.equal(anyValidated.schemaVersion, 2);
  if (anyValidated.schemaVersion !== 2) assert.fail("expected v2");
  assert.equal(anyValidated.clientSha256, packed.clientSha256);
  assert.equal(anyValidated.artifactSha256, packed.artifactSha256);

  const envelope = parseRoomPluginV2ArtifactEnvelope(packed.bytes);
  assert.equal(envelope.schemaVersion, 2);
  assert.equal(envelope.clientByteLength, packed.clientByteLength);
  assert.deepEqual(envelope.clientBytes, new TextEncoder().encode(v2Client));
  const anyEnvelope = parseAnyRoomPluginArtifactEnvelope(packed.bytes);
  assert.equal(anyEnvelope.schemaVersion, 2);
  if (anyEnvelope.schemaVersion !== 2) assert.fail("expected v2");
  assert.deepEqual(anyEnvelope.clientBytes, envelope.clientBytes);

  // Outer formatting changes artifactSha256 without changing clientSha256.
  const pretty = JSON.stringify(rawV2(), null, 2);
  const validatedPretty = validateRoomPluginV2Artifact(pretty);
  assert.equal(validatedPretty.clientSha256, packed.clientSha256);
  assert.notEqual(validatedPretty.artifactSha256, packed.artifactSha256);
  error(() => validateRoomPluginV2Artifact(pretty, packed.artifactSha256), "artifact_checksum_mismatch");

  // Config schema checks apply strictly to v2.
  invalidV2(v => { v.manifest.configSchema = { bad: { type: "string", required: false, minLength: 10, maxLength: 5 } }; }, "invalid_config_schema");
  invalidV2(v => { v.manifest.configSchema = { bad: { type: "enum", required: false, values: [] } }; }, "invalid_config_schema");
  invalidV2(v => { v.manifest.configSchema = { bad: { type: "enum", required: false, values: ["a", "a"] } }; }, "invalid_config_schema");
  invalidV2(v => { v.manifest.configSchema = { bad: { type: "boolean", required: false, extra: true } }; }, "unknown_field");
});

test("version detection is separated from strict v1/v2 and rejects unknown versions", () => {
  const v1Packed = createRoomPluginArtifact(manifest, entry);
  const v2Packed = createRoomPluginV2Artifact(v2Manifest, v2Client);

  error(() => validateRoomPluginArtifact(v2Packed.bytes), "unsupported_schema_version", "$.manifest.schemaVersion");
  error(() => parseRoomPluginArtifactEnvelope(v2Packed.bytes), "unsupported_schema_version", "$.manifest.schemaVersion");
  error(() => validateRoomPluginManifest(v2Packed.artifact.manifest), "unsupported_schema_version", "$.manifest.schemaVersion");
  error(() => createRoomPluginArtifact(v2Manifest as unknown as Omit<RoomPluginManifest, "entrySha256">, entry), "unsupported_schema_version", "$.manifest.schemaVersion");

  error(() => validateRoomPluginV2Artifact(v1Packed.bytes), "unsupported_schema_version", "$.manifest.schemaVersion");
  error(() => parseRoomPluginV2ArtifactEnvelope(v1Packed.bytes), "unsupported_schema_version", "$.manifest.schemaVersion");
  error(() => validateRoomPluginV2Manifest(v1Packed.artifact.manifest), "unsupported_schema_version", "$.manifest.schemaVersion");
  error(() => createRoomPluginV2Artifact(manifest as unknown as Omit<RoomPluginV2Manifest, "clientSha256">, v2Client), "unsupported_schema_version", "$.manifest.schemaVersion");

  assert.equal(validateAnyRoomPluginManifest(v1Packed.artifact.manifest).schemaVersion, 1);
  assert.equal(validateAnyRoomPluginManifest(v2Packed.artifact.manifest).schemaVersion, 2);

  for (const unknownVersion of [0, 3, 99, 1.5, "2", null, true]) {
    const value = rawV2();
    value.manifest.schemaVersion = unknownVersion;
    error(() => validateAnyRoomPluginArtifact(JSON.stringify(value)), "unsupported_schema_version", "$.manifest.schemaVersion");
    error(() => parseAnyRoomPluginArtifactEnvelope(JSON.stringify(value)), "unsupported_schema_version", "$.manifest.schemaVersion");
    error(() => validateAnyRoomPluginManifest(value.manifest), "unsupported_schema_version", "$.manifest.schemaVersion");
  }
  const missingVersion = rawV2();
  delete missingVersion.manifest.schemaVersion;
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(missingVersion)), "missing_field", "$.manifest.schemaVersion");
  error(() => validateAnyRoomPluginManifest(missingVersion.manifest), "missing_field", "$.manifest.schemaVersion");

  for (const badSdkApi of [1, 3, "2", null]) {
    invalidV2(v => { v.manifest.sdkApiVersion = badSdkApi; }, "unsupported_sdk_api_version", "$.manifest.sdkApiVersion");
  }
});

test("v2 rejects tampered module or bundle hashes and preserves multi-fault precedence", () => {
  const packed = createRoomPluginV2Artifact(v2Manifest, v2Client);
  const tamperedClient = rawV2(v2Client + " ");
  tamperedClient.manifest.clientSha256 = packed.clientSha256;
  error(() => validateRoomPluginV2Artifact(JSON.stringify(tamperedClient)), "entry_checksum_mismatch", "$.manifest.clientSha256");
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(tamperedClient)), "entry_checksum_mismatch", "$.manifest.clientSha256");

  invalidV2(v => { v.manifest.clientSha256 = "A".repeat(64); }, "invalid_hash", "$.manifest.clientSha256");
  invalidV2(v => { v.manifest.clientSha256 = "not-a-hash"; }, "invalid_hash", "$.manifest.clientSha256");

  const tamperedBundle = new Uint8Array(packed.bytes.byteLength + 1);
  tamperedBundle.set(packed.bytes);
  tamperedBundle[packed.bytes.byteLength] = 0x20;
  error(() => validateRoomPluginV2Artifact(tamperedBundle, packed.artifactSha256), "artifact_checksum_mismatch");
  error(() => validateAnyRoomPluginArtifact(tamperedBundle, packed.artifactSha256), "artifact_checksum_mismatch");

  const multiFault = rawV2("export const broken = ;");
  multiFault.manifest.schemaVersion = 3;
  multiFault.manifest.sdkApiVersion = 1;
  multiFault.manifest.clientSha256 = "0".repeat(64);
  error(() => validateRoomPluginV2Artifact(JSON.stringify(multiFault), "1".repeat(64)), "unsupported_schema_version", "$.manifest.schemaVersion");
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(multiFault), "1".repeat(64)), "unsupported_schema_version", "$.manifest.schemaVersion");
  multiFault.manifest.schemaVersion = 2;
  error(() => validateRoomPluginV2Artifact(JSON.stringify(multiFault), "1".repeat(64)), "unsupported_sdk_api_version", "$.manifest.sdkApiVersion");
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(multiFault), "1".repeat(64)), "unsupported_sdk_api_version", "$.manifest.sdkApiVersion");
  multiFault.manifest.sdkApiVersion = 2;
  error(() => validateRoomPluginV2Artifact(JSON.stringify(multiFault), "1".repeat(64)), "entry_checksum_mismatch", "$.manifest.clientSha256");
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(multiFault), "1".repeat(64)), "entry_checksum_mismatch", "$.manifest.clientSha256");
  multiFault.manifest.clientSha256 = sha(multiFault.client);
  error(() => validateRoomPluginV2Artifact(JSON.stringify(multiFault), "1".repeat(64)), "artifact_checksum_mismatch");
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(multiFault), "1".repeat(64)), "artifact_checksum_mismatch");
  error(() => validateRoomPluginV2Artifact(JSON.stringify(multiFault)), "invalid_module", "$.client");
  error(() => validateAnyRoomPluginArtifact(JSON.stringify(multiFault)), "invalid_module", "$.client");
});

test("v2 enforces size bounds before parsing and after decoding", () => {
  // Raw bytes larger than limit fail before UTF-8 decoding or JSON parsing.
  const oversizedInvalidUtf8 = new Uint8Array(ROOM_PLUGIN_LIMITS.artifactBytes + 1).fill(0xff);
  error(() => parseRoomPluginV2ArtifactEnvelope(oversizedInvalidUtf8), "artifact_too_large");
  error(() => parseAnyRoomPluginArtifactEnvelope(oversizedInvalidUtf8), "artifact_too_large");
  error(() => validateRoomPluginV2Artifact(oversizedInvalidUtf8), "artifact_too_large");
  error(() => validateAnyRoomPluginArtifact(oversizedInvalidUtf8), "artifact_too_large");

  const oversizedInvalidJson = "{" + "x".repeat(ROOM_PLUGIN_LIMITS.artifactBytes);
  error(() => validateRoomPluginV2Artifact(oversizedInvalidJson), "artifact_too_large");
  error(() => validateAnyRoomPluginArtifact(oversizedInvalidJson), "artifact_too_large");

  // Input fits before parsing, but decoded canonical JSON exceeds the 1 MiB bound (1e20 expands by +17 bytes).
  const marker = "CLIENT_PAD";
  const skeleton = JSON.stringify({
    manifest: {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "size-check",
      version: "1.0.0",
      displayName: "Size check",
      configSchema: { limit: { type: "number", required: false, minimum: 0, maximum: 1e20 } },
      clientSha256: "0".repeat(64)
    },
    client: `/*${marker}*/export const ok = 1;`
  }).replace("100000000000000000000", "1e20");
  const pad = ROOM_PLUGIN_LIMITS.artifactBytes - 5 - (Buffer.byteLength(skeleton, "utf8") - marker.length);
  const clientSource = `/*${"a".repeat(pad)}*/export const ok = 1;`;
  const expandedJson = skeleton.replace("0".repeat(64), sha(clientSource)).replace(marker, "a".repeat(pad));
  assert.equal(Buffer.byteLength(expandedJson, "utf8"), ROOM_PLUGIN_LIMITS.artifactBytes - 5);
  error(() => parseRoomPluginV2ArtifactEnvelope(expandedJson), "artifact_too_large");
  error(() => validateRoomPluginV2Artifact(expandedJson), "artifact_too_large");
  error(() => validateAnyRoomPluginArtifact(expandedJson), "artifact_too_large");

  // Same byte size without post-decode expansion succeeds.
  const exactFitJson = expandedJson.replace("1e20", "1000");
  assert.equal(Buffer.byteLength(exactFitJson, "utf8"), ROOM_PLUGIN_LIMITS.artifactBytes - 5);
  assert.equal(validateRoomPluginV2Artifact(exactFitJson).schemaVersion, 2);

  // Packaging rejects a client module whose escaped JSON bundle exceeds the limit.
  const quoteHeavyClient = `export const s = "${"\\\"".repeat(Math.floor(ROOM_PLUGIN_LIMITS.artifactBytes / 3))}";`;
  assert.ok(Buffer.byteLength(quoteHeavyClient, "utf8") < ROOM_PLUGIN_LIMITS.artifactBytes);
  error(() => createRoomPluginV2Artifact(v2Manifest, quoteHeavyClient), "artifact_too_large");
});

test("v2 rejects forbidden imports, invalid or missing client modules, and disallowed fields", () => {
  for (const forbidden of [
    "import x from 'pkg'; export function init() { return x; }",
    "export function init() { return import('pkg'); }",
    "export * from 'pkg';",
    "export { a } from 'pkg';",
    "export const u = import.meta.url;"
  ]) {
    error(() => createRoomPluginV2Artifact(v2Manifest, forbidden), "module_import_forbidden", "$.client");
    const value = rawV2(forbidden);
    error(() => validateRoomPluginV2Artifact(JSON.stringify(value)), "module_import_forbidden", "$.client");
    error(() => validateAnyRoomPluginArtifact(JSON.stringify(value)), "module_import_forbidden", "$.client");
  }

  // Comments and string literals mentioning import remain valid.
  const commentImport = "export function init() { /* import 'x' */ return \"import('y')\"; }\n";
  assert.equal(createRoomPluginV2Artifact(v2Manifest, commentImport).schemaVersion, 2);

  // Required non-empty client module.
  invalidV2(v => { delete v.client; }, "missing_field", "$.client");
  for (const badClient of [null, 123, {}, "", "   \r\n\t "]) {
    invalidV2(v => { v.client = badClient; }, "invalid_module", "$.client");
  }
  error(() => createRoomPluginV2Artifact(v2Manifest, ""), "invalid_module", "$.client");
  error(() => createRoomPluginV2Artifact(v2Manifest, "   \n"), "invalid_module", "$.client");

  // Disallowed fields in envelope and manifest (including v1-only and future fields).
  invalidV2(v => { v.entry = v2Client; }, "unknown_field", "$.entry");
  invalidV2(v => { v.room = "export function decide() {}"; }, "unknown_field", "$.room");
  invalidV2(v => { v.extra = true; }, "unknown_field", "$.extra");
  invalidV2(v => { v.manifest.entrySha256 = sha(v2Client); }, "unknown_field", "$.manifest.entrySha256");
  invalidV2(v => { v.manifest.requestedCapabilities = ["status.set"]; }, "unknown_field", "$.manifest.requestedCapabilities");
  invalidV2(v => { v.manifest.roomSha256 = sha("room"); }, "unknown_field", "$.manifest.roomSha256");
  invalidV2(v => { v.manifest.extra = 1; }, "unknown_field", "$.manifest.extra");
  error(() => createRoomPluginV2Artifact({ ...v2Manifest, clientSha256: sha(v2Client) } as unknown as Omit<RoomPluginV2Manifest, "clientSha256">, v2Client), "unknown_field", "$.manifest.clientSha256");

  // Unsafe keys and duplicate keys in JSON are rejected.
  const withProto = JSON.stringify(rawV2()).replace("\"client\":", "\"__proto__\":{},\"client\":");
  error(() => validateRoomPluginV2Artifact(withProto), "unsafe_key");
  const withDuplicateClient = JSON.stringify(rawV2()).replace("\"client\":", "\"client\":\"export const a = 1;\",\"client\":");
  error(() => validateRoomPluginV2Artifact(withDuplicateClient), "duplicate_field");
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRoomPluginArtifact,
  createRoomPluginV2Artifact,
  extractRoomPluginV2ClientArtifact,
  validateAnyRoomPluginArtifact,
  validateAnyRoomPluginManifest,
  validateRoomPluginArtifact,
  validateRoomPluginManifest,
  validateRoomPluginV2Artifact,
  validateRoomPluginV2ClientArtifact,
  validateRoomPluginV2Manifest
} from "../artifact.js";
import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, type RoomPluginManifest, type RoomPluginV2Channel, type RoomPluginV2Manifest, type RoomPluginV2ManifestInput } from "../contracts.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";
import {
  parseAnyRoomPluginArtifactEnvelope,
  parseRoomPluginArtifactEnvelope,
  parseRoomPluginV2ArtifactEnvelope,
  parseRoomPluginV2ClientArtifactEnvelope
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

test("v2 packages preserve SDK requirements and bind the declared fallback to the artifact hash", () => {
  const chart = { name: "chart", capability: "view.series", version: 1, access: "write",
    required: false, fallback: { mode: "table_only", capability: "view.ui", capabilityVersion: 1 } } as const;
  const capabilities = [{ name: "quotes", capability: "data.public.read", access: "read",
    resource: "market.quotes", version: 1, required: true }, chart] as const;
  const packed = createRoomPluginV2Artifact({ ...v2Manifest, capabilities }, v2Client);
  const parsed = validateRoomPluginV2Artifact(packed.bytes, packed.artifactSha256);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.artifact.manifest.capabilities)), capabilities);
  const alternate = createRoomPluginV2Artifact({ ...v2Manifest, capabilities: [capabilities[0],
    { ...chart, fallback: { mode: "hidden" } }] }, v2Client);
  assert.notEqual(alternate.artifactSha256, packed.artifactSha256);
  error(() => createRoomPluginV2Artifact({ ...v2Manifest, capabilities: [chart, chart] }, v2Client), "name_conflict");
  invalidV2(v => { v.manifest.capabilities = [{ ...chart, required: true }]; }, "invalid_capability_fallback");
  invalidV2(v => { v.manifest.capabilities = [{ ...chart, snapshotScope: "personal" }]; }, "unsupported_personal_snapshots");
  invalid(v => { v.manifest.capabilities = capabilities; }, "unknown_field");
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

  // Disallowed fields in envelope and manifest (including v1-only and unpaired room fields).
  invalidV2(v => { v.entry = v2Client; }, "unknown_field", "$.entry");
  invalidV2(v => { v.room = "export function decide() {}"; }, "missing_field", "$.manifest.roomSha256");
  invalidV2(v => { v.extra = true; }, "unknown_field", "$.extra");
  invalidV2(v => { v.manifest.entrySha256 = sha(v2Client); }, "unknown_field", "$.manifest.entrySha256");
  invalidV2(v => { v.manifest.requestedCapabilities = ["status.set"]; }, "unknown_field", "$.manifest.requestedCapabilities");
  invalidV2(v => { v.manifest.roomSha256 = sha("room"); }, "missing_field", "$.manifest.channels");
  invalidV2(v => { v.manifest.extra = 1; }, "unknown_field", "$.manifest.extra");
  error(() => createRoomPluginV2Artifact({ ...v2Manifest, clientSha256: sha(v2Client) } as unknown as RoomPluginV2ManifestInput, v2Client), "unknown_field", "$.manifest.clientSha256");
  error(() => createRoomPluginV2Artifact({ ...v2Manifest, roomSha256: sha("export function init() {}") } as unknown as RoomPluginV2ManifestInput, v2Client), "unknown_field", "$.manifest.roomSha256");

  // Unsafe keys and duplicate keys in JSON are rejected.
  const withProto = JSON.stringify(rawV2()).replace("\"client\":", "\"__proto__\":{},\"client\":");
  error(() => validateRoomPluginV2Artifact(withProto), "unsafe_key");
  const withDuplicateClient = JSON.stringify(rawV2()).replace("\"client\":", "\"client\":\"export const a = 1;\",\"client\":");
  error(() => validateRoomPluginV2Artifact(withDuplicateClient), "duplicate_field");
});

const roomBoardChannel: RoomPluginV2Channel = {
  name: "board",
  owner: "room",
  stateVersion: 1,
  commands: [
    {
      name: "move",
      schemaVersion: 1,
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
        properties: { acceptedMove: { type: "string", minBytes: 4, maxBytes: 5, plainText: true } },
        required: ["acceptedMove"]
      }
    }
  ],
  publicSnapshot: {
    schemaVersion: 1,
    visibility: "public",
    schema: {
      type: "object",
      properties: {
        turn: { type: "enum", values: ["white", "black"] },
        plies: { type: "number", minimum: 0, maximum: 500, integer: true }
      },
      required: ["turn", "plies"]
    }
  }
};

const externalModelChannel: RoomPluginV2Channel = {
  name: "model",
  owner: "external",
  connection: "simulator",
  protocolVersion: 1,
  stateVersion: 2,
  commands: [],
  publicSnapshot: {
    schemaVersion: 1,
    schema: {
      type: "object",
      properties: { speed: { type: "number", minimum: 0, maximum: 100 } },
      required: ["speed"]
    }
  }
};

test("v2 normalizes negative zero in manifest copies without rewriting the hashed bytes or v1 metadata", () => {
  const configSchema = { limit: { type: "number", minimum: 0, maximum: 10, required: false } } as const;
  const packed = createRoomPluginV2Artifact({ ...v2Manifest, configSchema, channels: [roomBoardChannel] },
    v2Client, "export function decide() {}");
  const raw = new TextDecoder().decode(packed.bytes).replaceAll('"minimum":0', '"minimum":-0');
  const bytes = new TextEncoder().encode(raw);
  assert.notEqual(sha(bytes), packed.artifactSha256);
  const parsed = validateRoomPluginV2Artifact(bytes, sha(raw));
  assert.deepEqual(parsed.bytes, new TextEncoder().encode(raw));
  assert.deepEqual(parsed.artifact.manifest, packed.artifact.manifest);
  const input = JSON.parse(raw).manifest;
  assert.deepEqual(validateRoomPluginV2Manifest(input), packed.artifact.manifest);
  assert.deepEqual(validateAnyRoomPluginManifest(input), packed.artifact.manifest);
  assert.equal(input.configSchema.limit.minimum, -0);
  const part = extractRoomPluginV2ClientArtifact(bytes, sha(raw));
  assert.equal(part.sourceArtifactSha256, sha(raw));
  assert.deepEqual(part.artifact.manifest, packed.artifact.manifest);
  const clientRaw = new TextDecoder().decode(part.bytes).replaceAll('"minimum":0', '"minimum":-0');
  const client = parseRoomPluginV2ClientArtifactEnvelope(clientRaw);
  assert.deepEqual(client.artifact.manifest, packed.artifact.manifest);
  assert.equal(sha(client.bytes), sha(clientRaw));

  const legacy = JSON.stringify({ manifest: { ...manifest, configSchema, entrySha256: sha(entry) }, entry })
    .replace('"minimum":0', '"minimum":-0');
  const v1 = validateAnyRoomPluginArtifact(legacy);
  assert.equal(v1.schemaVersion, 1);
  assert.deepEqual(structuredClone(v1.artifact.manifest.configSchema.limit), { ...configSchema.limit, minimum: -0 });
});

test("v2 two-part artifact validates room module, per-part hashes, channel contracts and extracts verifiable client part without room source", () => {
  const serverMarker = "SERVER_ONLY_CHESS_SECRET_MARKER_8812";
  const roomSource = `const marker = "${serverMarker}";\nexport function decide(state) { return { state, publicView: { turn: "white", plies: 0 }, marker }; }\n`;
  const twoPartManifest: RoomPluginV2ManifestInput = {
    ...v2Manifest,
    id: "chess-two-part",
    displayName: "Шахматы",
    channels: [roomBoardChannel]
  };

  const packed = createRoomPluginV2Artifact(twoPartManifest, v2Client, roomSource);
  const packedAgain = createRoomPluginV2Artifact(twoPartManifest, v2Client, roomSource);
  assert.deepEqual(packed.bytes, packedAgain.bytes);
  assert.equal(packed.schemaVersion, 2);
  assert.equal(packed.clientSha256, sha(v2Client));
  assert.equal(packed.roomSha256, sha(roomSource));
  assert.equal(packed.roomByteLength, Buffer.byteLength(roomSource, "utf8"));
  assert.equal(packed.artifact.room, roomSource);
  assert.equal(packed.artifact.manifest.roomSha256, sha(roomSource));

  const validated = validateAnyRoomPluginArtifact(packed.bytes, packed.artifactSha256);
  assert.equal(validated.schemaVersion, 2);
  if (validated.schemaVersion !== 2) assert.fail("expected v2");
  assert.equal(validated.roomSha256, packed.roomSha256);
  assert.equal(validated.clientSha256, packed.clientSha256);

  const envelope = parseRoomPluginV2ArtifactEnvelope(packed.bytes);
  assert.deepEqual(envelope.roomBytes, new TextEncoder().encode(roomSource));
  assert.equal(envelope.roomByteLength, packed.roomByteLength);

  // Extract verifiable client-only delivery artifact without any room source.
  const extractedFromBytes = extractRoomPluginV2ClientArtifact(packed.bytes, packed.artifactSha256);
  const extractedFromValidated = extractRoomPluginV2ClientArtifact(packed);
  assert.deepEqual(extractedFromBytes.bytes, extractedFromValidated.bytes);
  assert.equal(extractedFromBytes.sourceArtifactSha256, packed.artifactSha256);
  assert.equal(extractedFromBytes.clientSha256, packed.clientSha256);
  assert.equal(extractedFromBytes.clientPartSha256, sha(extractedFromBytes.bytes));
  assert.equal(extractedFromBytes.artifact.client, v2Client);

  const extractedText = new TextDecoder().decode(extractedFromBytes.bytes);
  assert.equal(extractedText.includes(serverMarker), false, "room source marker must not appear in extracted client part");
  assert.equal(Object.hasOwn(JSON.parse(extractedText), "room"), false);

  const verifiedClientPart = validateRoomPluginV2ClientArtifact(extractedFromBytes.bytes, {
    expectedClientPartSha256: extractedFromBytes.clientPartSha256,
    expectedSourceArtifactSha256: packed.artifactSha256,
    expectedClientSha256: packed.clientSha256
  });
  assert.equal(verifiedClientPart.clientSha256, packed.clientSha256);
  assert.equal(parseRoomPluginV2ClientArtifactEnvelope(extractedFromBytes.bytes).clientByteLength, packed.clientByteLength);

  // Extracted client part cannot be mistaken for a full artifact and rejects injected room field.
  error(() => validateRoomPluginV2Artifact(extractedFromBytes.bytes), "unknown_field", "$.sourceArtifactSha256");
  const injectedRoom = JSON.stringify({ ...JSON.parse(extractedText), room: roomSource });
  error(() => parseRoomPluginV2ClientArtifactEnvelope(injectedRoom), "unknown_field", "$.room");
  error(() => validateRoomPluginV2ClientArtifact(injectedRoom), "unknown_field", "$.room");

  // Client-only artifact with an external-owned channel needs no room module.
  const externalManifest: RoomPluginV2ManifestInput = {
    ...v2Manifest,
    id: "external-sim",
    displayName: "Внешняя модель",
    channels: [externalModelChannel]
  };
  const externalPacked = createRoomPluginV2Artifact(externalManifest, v2Client);
  assert.equal(externalPacked.roomSha256, null);
  assert.equal(externalPacked.roomByteLength, null);
  assert.equal(externalPacked.artifact.room, undefined);
  const externalExtracted = extractRoomPluginV2ClientArtifact(externalPacked.bytes);
  assert.equal(externalExtracted.sourceArtifactSha256, externalPacked.artifactSha256);
  assert.equal(externalExtracted.clientSha256, externalPacked.clientSha256);
});

test("v2 rejects channel owner conflicts, missing room pairings, personal snapshot declarations and single-module tampering", () => {
  const roomSource = "export function decide(state) { return { state, publicView: { turn: 'white', plies: 0 } }; }\n";

  // Duplicate channel name (competing owners) -> owner_conflict.
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [roomBoardChannel, { ...externalModelChannel, name: "board" }]
  }, v2Client, roomSource), "owner_conflict", "$.manifest.channels[1].name");

  // Duplicate channel name with same owner -> owner_conflict.
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [roomBoardChannel, { ...roomBoardChannel }]
  }, v2Client, roomSource), "owner_conflict", "$.manifest.channels[1].name");

  // Multiple owners array on one channel -> owner_conflict.
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [{ ...roomBoardChannel, owner: ["room", "external"] as unknown as "room" }]
  }, v2Client, roomSource), "owner_conflict", "$.manifest.channels[0].owner");

  // Room-owned channel with external connection -> owner_conflict.
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [{ ...roomBoardChannel, connection: "simulator" } as unknown as RoomPluginV2Channel]
  }, v2Client, roomSource), "owner_conflict", "$.manifest.channels[0].connection");

  // Client cannot own a shared channel.
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [{ ...roomBoardChannel, owner: "client" as unknown as "room" }]
  }, v2Client), "invalid_manifest", "$.manifest.channels[0].owner");

  // Room-owned channel without room module is rejected.
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [roomBoardChannel]
  }, v2Client), "missing_field", "$.manifest.roomSha256");

  // Room module without any room-owned channel is rejected.
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [externalModelChannel]
  }, v2Client, roomSource), "invalid_manifest", "$.manifest.channels");
  error(() => createRoomPluginV2Artifact(v2Manifest, v2Client, roomSource), "missing_field", "$.manifest.channels");

  // Invalid stateVersion, duplicate command names and personal snapshots are rejected.
  for (const badStateVersion of [0, "1"]) {
    error(() => createRoomPluginV2Artifact({
      ...v2Manifest,
      channels: [{ ...roomBoardChannel, stateVersion: badStateVersion as unknown as number }]
    }, v2Client, roomSource), "unsupported_version", "$.manifest.channels[0].stateVersion");
  }
  for (const badStateVersion of [-1, 1.5, Number.NaN]) {
    error(() => createRoomPluginV2Artifact({
      ...v2Manifest,
      channels: [{ ...roomBoardChannel, stateVersion: badStateVersion }]
    }, v2Client, roomSource), badStateVersion !== badStateVersion ? "invalid_data" : "invalid_number");
  }
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [{ ...roomBoardChannel, commands: [roomBoardChannel.commands[0]!, roomBoardChannel.commands[0]!] }]
  }, v2Client, roomSource), "name_conflict", "$.manifest.channels[0].commands[1].name");
  error(() => createRoomPluginV2Artifact({
    ...v2Manifest,
    channels: [{ ...roomBoardChannel, publicSnapshot: { ...roomBoardChannel.publicSnapshot, visibility: "personal" as unknown as "public" } }]
  }, v2Client, roomSource), "unsupported_personal_snapshots", "$.manifest.channels[0].publicSnapshot.visibility");

  // Invalid or importing room module fails at $.room.
  error(() => createRoomPluginV2Artifact({ ...v2Manifest, channels: [roomBoardChannel] }, v2Client, "   \n"), "invalid_module", "$.room");
  error(() => createRoomPluginV2Artifact({ ...v2Manifest, channels: [roomBoardChannel] }, v2Client, "import x from 'y'; export const a = x;"), "module_import_forbidden", "$.room");

  // Single-module tampering in a two-part artifact.
  const packed = createRoomPluginV2Artifact({ ...v2Manifest, channels: [roomBoardChannel] }, v2Client, roomSource);
  const parsed = JSON.parse(new TextDecoder().decode(packed.bytes));

  // Missing room field when manifest declares roomSha256.
  const missingRoom = { manifest: parsed.manifest, client: parsed.client };
  error(() => validateRoomPluginV2Artifact(JSON.stringify(missingRoom)), "missing_field", "$.room");

  // Tamper only room module -> room_checksum_mismatch.
  const tamperedRoom = JSON.stringify({ ...parsed, room: roomSource + " " });
  error(() => validateRoomPluginV2Artifact(tamperedRoom), "room_checksum_mismatch", "$.manifest.roomSha256");
  error(() => validateAnyRoomPluginArtifact(tamperedRoom), "room_checksum_mismatch", "$.manifest.roomSha256");
  error(() => extractRoomPluginV2ClientArtifact(tamperedRoom), "room_checksum_mismatch", "$.manifest.roomSha256");

  // Tamper only client module -> entry_checksum_mismatch.
  const tamperedClient = JSON.stringify({ ...parsed, client: v2Client + " " });
  error(() => validateRoomPluginV2Artifact(tamperedClient), "entry_checksum_mismatch", "$.manifest.clientSha256");
  error(() => extractRoomPluginV2ClientArtifact(tamperedClient), "entry_checksum_mismatch", "$.manifest.clientSha256");

  // Tamper extracted client part and check expectation guards.
  const extracted = extractRoomPluginV2ClientArtifact(packed.bytes);
  const extractedObj = JSON.parse(new TextDecoder().decode(extracted.bytes));
  const tamperedExtracted = JSON.stringify({ ...extractedObj, client: v2Client + " " });
  error(() => validateRoomPluginV2ClientArtifact(tamperedExtracted), "entry_checksum_mismatch", "$.manifest.clientSha256");
  error(() => validateRoomPluginV2ClientArtifact(extracted.bytes, { expectedSourceArtifactSha256: "0".repeat(64) }), "artifact_checksum_mismatch", "$.sourceArtifactSha256");
  error(() => validateRoomPluginV2ClientArtifact(extracted.bytes, { expectedClientSha256: "0".repeat(64) }), "entry_checksum_mismatch", "$.manifest.clientSha256");
  error(() => validateRoomPluginV2ClientArtifact(extracted.bytes, { expectedClientPartSha256: "0".repeat(64) }), "artifact_checksum_mismatch");

  // Extracting from v1 fails explicitly.
  const v1Packed = createRoomPluginArtifact(manifest, entry);
  error(() => extractRoomPluginV2ClientArtifact(v1Packed.bytes), "unsupported_schema_version", "$.manifest.schemaVersion");
});

function makeV2ManifestInputWithBytes(targetBytes: number): RoomPluginV2ManifestInput {
  const fullValues = Array.from({ length: 32 }, (_, k) => `v${String(k).padStart(2, "0")}_${"a".repeat(240)}`);
  const commands: Array<{ name: string; schemaVersion: number; payloadSchema: { type: "enum"; values: string[] } }> = [];
  for (let i = 0; i < 16; i++) {
    commands.push({
      name: `c${String(i).padStart(2, "0")}`,
      schemaVersion: 1,
      payloadSchema: { type: "enum", values: fullValues }
    });
  }
  const tailValues = Array.from({ length: 14 }, (_, k) => `t${String(k).padStart(2, "0")}_${"a".repeat(200)}`);
  const padIndex = tailValues.length;
  tailValues.push("p_");
  commands.push({
    name: "c16",
    schemaVersion: 1,
    payloadSchema: { type: "enum", values: tailValues }
  });
  const candidate: RoomPluginV2ManifestInput = {
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "manifest-limit-test",
    version: "1.0.0",
    displayName: "Manifest limit",
    configSchema: {},
    channels: [
      {
        name: "model",
        owner: "external",
        connection: "sim",
        stateVersion: 1,
        commands,
        publicSnapshot: {
          schemaVersion: 1,
          schema: { type: "boolean" }
        }
      }
    ]
  };
  const baseBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
  const delta = targetBytes - baseBytes;
  assert.ok(delta >= 0 && delta <= 250, `unexpected manifest padding delta ${delta} (base=${baseBytes}, target=${targetBytes})`);
  tailValues[padIndex] = `p_${"a".repeat(delta)}`;
  assert.equal(Buffer.byteLength(JSON.stringify(candidate), "utf8"), targetBytes);
  return candidate;
}

test("v2 enforces identical-module rejection, unified manifest limit and separate delivered client envelope limit", () => {
  const roomSource = "export function decide(state) { return { state, publicView: { turn: 'white', plies: 0 } }; }\n";

  // Client and room modules cannot be identical (nor share identical hashes).
  error(() => createRoomPluginV2Artifact({ ...v2Manifest, channels: [roomBoardChannel] }, v2Client, v2Client), "invalid_module", "$.manifest.roomSha256");
  const sameHashManifest = {
    ...v2Manifest,
    channels: [roomBoardChannel],
    clientSha256: sha(v2Client),
    roomSha256: sha(v2Client)
  };
  error(() => validateRoomPluginV2Manifest(sameHashManifest), "invalid_module", "$.manifest.roomSha256");
  error(() => validateAnyRoomPluginManifest(sameHashManifest), "invalid_module", "$.manifest.roomSha256");
  const sameModuleArtifact = JSON.stringify({ manifest: sameHashManifest, client: v2Client, room: v2Client });
  error(() => parseRoomPluginV2ArtifactEnvelope(sameModuleArtifact), "invalid_module", "$.manifest.roomSha256");
  error(() => validateRoomPluginV2Artifact(sameModuleArtifact), "invalid_module", "$.manifest.roomSha256");
  error(() => validateAnyRoomPluginArtifact(sameModuleArtifact), "invalid_module", "$.manifest.roomSha256");
  error(() => extractRoomPluginV2ClientArtifact(sameModuleArtifact), "invalid_module", "$.manifest.roomSha256");
  const sameModuleDifferentHash = JSON.stringify({
    manifest: { ...v2Manifest, channels: [roomBoardChannel], clientSha256: sha(v2Client), roomSha256: sha(roomSource) },
    client: v2Client,
    room: v2Client
  });
  error(() => parseRoomPluginV2ArtifactEnvelope(sameModuleDifferentHash), "invalid_module", "$.room");
  error(() => validateRoomPluginV2Artifact(sameModuleDifferentHash), "invalid_module", "$.room");
  const sameHashClientPart = JSON.stringify({
    manifest: sameHashManifest,
    client: v2Client,
    sourceArtifactSha256: "0".repeat(64)
  });
  error(() => parseRoomPluginV2ClientArtifactEnvelope(sameHashClientPart), "invalid_module", "$.manifest.roomSha256");
  error(() => validateRoomPluginV2ClientArtifact(sameHashClientPart), "invalid_module", "$.manifest.roomSha256");

  // Unified v2 manifest size limit (ROOM_PLUGIN_V2_LIMITS.manifestBytes) applies across manifest, artifact and client-part paths.
  const clientHashOverhead = `,"clientSha256":"${"0".repeat(64)}"`.length;
  const maxManifestInput = makeV2ManifestInputWithBytes(ROOM_PLUGIN_V2_LIMITS.manifestBytes - clientHashOverhead);
  const maxManifestPacked = createRoomPluginV2Artifact(maxManifestInput, v2Client);
  assert.equal(Buffer.byteLength(JSON.stringify(maxManifestPacked.artifact.manifest), "utf8"), ROOM_PLUGIN_V2_LIMITS.manifestBytes);
  assert.equal(validateRoomPluginV2Manifest(maxManifestPacked.artifact.manifest).schemaVersion, 2);
  assert.equal(validateAnyRoomPluginManifest(maxManifestPacked.artifact.manifest).schemaVersion, 2);
  assert.equal(validateRoomPluginV2Artifact(maxManifestPacked.bytes, maxManifestPacked.artifactSha256).schemaVersion, 2);
  const maxManifestClientPart = extractRoomPluginV2ClientArtifact(maxManifestPacked.bytes, maxManifestPacked.artifactSha256);
  assert.equal(validateRoomPluginV2ClientArtifact(maxManifestClientPart.bytes).clientSha256, maxManifestPacked.clientSha256);

  const overByOneManifestInput = makeV2ManifestInputWithBytes(ROOM_PLUGIN_V2_LIMITS.manifestBytes - clientHashOverhead + 1);
  error(() => createRoomPluginV2Artifact(overByOneManifestInput, v2Client), "artifact_too_large");
  const overManifest = { ...overByOneManifestInput, clientSha256: sha(v2Client) };
  assert.equal(Buffer.byteLength(JSON.stringify(overManifest), "utf8"), ROOM_PLUGIN_V2_LIMITS.manifestBytes + 1);
  error(() => validateRoomPluginV2Manifest(overManifest), "artifact_too_large");
  error(() => validateAnyRoomPluginManifest(overManifest), "artifact_too_large");
  const overManifestArtifact = JSON.stringify({ manifest: overManifest, client: v2Client });
  assert.ok(Buffer.byteLength(overManifestArtifact, "utf8") < ROOM_PLUGIN_LIMITS.artifactBytes);
  error(() => parseRoomPluginV2ArtifactEnvelope(overManifestArtifact), "artifact_too_large");
  error(() => parseAnyRoomPluginArtifactEnvelope(overManifestArtifact), "artifact_too_large");
  error(() => validateRoomPluginV2Artifact(overManifestArtifact), "artifact_too_large");
  error(() => validateAnyRoomPluginArtifact(overManifestArtifact), "artifact_too_large");
  const overManifestClientPart = JSON.stringify({ manifest: overManifest, client: v2Client, sourceArtifactSha256: "0".repeat(64) });
  error(() => parseRoomPluginV2ClientArtifactEnvelope(overManifestClientPart), "artifact_too_large");
  error(() => validateRoomPluginV2ClientArtifact(overManifestClientPart), "artifact_too_large");

  // Maximum permissible client-only v2 package (1 MiB) can be created, validated, extracted and delivered using clientEnvelopeBytes.
  const probeClient = "/**/export const ok = 1;";
  const probePacked = createRoomPluginV2Artifact(v2Manifest, probeClient);
  const maxPad = ROOM_PLUGIN_LIMITS.artifactBytes - probePacked.byteLength;
  const maxClient = `/*${"a".repeat(maxPad)}*/export const ok = 1;`;
  const maxPacked = createRoomPluginV2Artifact(v2Manifest, maxClient);
  assert.equal(maxPacked.byteLength, ROOM_PLUGIN_LIMITS.artifactBytes);
  assert.equal(validateRoomPluginV2Artifact(maxPacked.bytes, maxPacked.artifactSha256).byteLength, ROOM_PLUGIN_LIMITS.artifactBytes);
  assert.equal(validateAnyRoomPluginArtifact(maxPacked.bytes, maxPacked.artifactSha256).byteLength, ROOM_PLUGIN_LIMITS.artifactBytes);

  const extractedFromMaxPacked = extractRoomPluginV2ClientArtifact(maxPacked.bytes, maxPacked.artifactSha256);
  assert.ok(extractedFromMaxPacked.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes);
  assert.equal(extractedFromMaxPacked.byteLength, ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes - 1);
  assert.equal(parseRoomPluginV2ClientArtifactEnvelope(extractedFromMaxPacked.bytes).clientByteLength, maxPacked.clientByteLength);
  const verifiedMaxPackedClient = validateRoomPluginV2ClientArtifact(extractedFromMaxPacked.bytes, {
    expectedClientPartSha256: extractedFromMaxPacked.clientPartSha256,
    expectedSourceArtifactSha256: maxPacked.artifactSha256,
    expectedClientSha256: maxPacked.clientSha256
  });
  assert.equal(verifiedMaxPackedClient.clientSha256, maxPacked.clientSha256);

  // Over-limit client-only artifact (+1 byte) is still rejected.
  error(() => createRoomPluginV2Artifact(v2Manifest, `/*${"a".repeat(maxPad + 1)}*/export const ok = 1;`), "artifact_too_large");

  // Maximal full v2 artifact without trailing LF (exact 1 MiB JSON) extracts to exact clientEnvelopeBytes (1 MiB + 91).
  const maxNoNlClient = `/*${"a".repeat(maxPad + 1)}*/export const ok = 1;`;
  const maxNoNlJson = JSON.stringify({ manifest: { ...v2Manifest, clientSha256: sha(maxNoNlClient) }, client: maxNoNlClient });
  assert.equal(Buffer.byteLength(maxNoNlJson, "utf8"), ROOM_PLUGIN_LIMITS.artifactBytes);
  const validatedMaxNoNl = validateRoomPluginV2Artifact(maxNoNlJson);
  const extractedExactMax = extractRoomPluginV2ClientArtifact(maxNoNlJson, validatedMaxNoNl.artifactSha256);
  assert.equal(extractedExactMax.byteLength, ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes);
  assert.equal(
    validateRoomPluginV2ClientArtifact(extractedExactMax.bytes, {
      expectedClientPartSha256: extractedExactMax.clientPartSha256,
      expectedSourceArtifactSha256: validatedMaxNoNl.artifactSha256,
      expectedClientSha256: validatedMaxNoNl.clientSha256
    }).byteLength,
    ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes
  );

  // Delivered client envelope rejects > clientEnvelopeBytes before UTF-8 decoding and rejects manifest+client > artifactBytes.
  const oversizedClientEnvelope = new Uint8Array(ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes + 1).fill(0xff);
  error(() => parseRoomPluginV2ClientArtifactEnvelope(oversizedClientEnvelope), "artifact_too_large");
  error(() => validateRoomPluginV2ClientArtifact(oversizedClientEnvelope), "artifact_too_large");
  const paddedOverClientEnvelope = new Uint8Array(extractedExactMax.bytes.byteLength + 1);
  paddedOverClientEnvelope.set(extractedExactMax.bytes);
  paddedOverClientEnvelope[extractedExactMax.bytes.byteLength] = 0x20;
  error(() => parseRoomPluginV2ClientArtifactEnvelope(paddedOverClientEnvelope), "artifact_too_large");
  error(() => validateRoomPluginV2ClientArtifact(paddedOverClientEnvelope), "artifact_too_large");

  const smuggledClient = `/*${"a".repeat(maxPad + 2)}*/export const ok = 1;`;
  const smuggledClientEnvelope = JSON.stringify({
    manifest: { ...v2Manifest, clientSha256: sha(smuggledClient) },
    client: smuggledClient,
    sourceArtifactSha256: "0".repeat(64)
  });
  assert.equal(Buffer.byteLength(smuggledClientEnvelope, "utf8"), ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes);
  error(() => parseRoomPluginV2ClientArtifactEnvelope(smuggledClientEnvelope), "artifact_too_large");
  error(() => validateRoomPluginV2ClientArtifact(smuggledClientEnvelope), "artifact_too_large");
});

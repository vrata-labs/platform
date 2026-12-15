import {
  ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_SCHEMA_VERSION,
  ROOM_PLUGIN_SDK_API_VERSION,
  ROOM_PLUGIN_V2_SCHEMA_VERSION,
  ROOM_PLUGIN_V2_SDK_API_VERSION,
  type AnyRoomPluginManifest,
  type RoomPluginArtifact,
  type RoomPluginManifest,
  type RoomPluginV2Artifact,
  type RoomPluginV2Manifest
} from "./contracts.js";
import { validateRoomPluginCapabilities, validateRoomPluginConfigSchema } from "./config.js";
import { parseRoomPluginJson, roomPluginFields, roomPluginRecord, roomPluginUtf8ByteLength, validateRoomPluginData, type RoomPluginJson } from "./data.js";
import { fail } from "./errors.js";
import { isRoomPluginPlainText } from "./text.js";

const pluginIdPattern = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const pluginVersionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export function validateRoomPluginSha256(value: unknown, path = "$"): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) fail("invalid_hash", path);
  return value;
}

function validateCommonManifestFields(manifest: Record<string, RoomPluginJson>): void {
  if (typeof manifest.id !== "string" || !pluginIdPattern.test(manifest.id) || manifest.id.length > 64) fail("invalid_manifest", "$.manifest.id");
  if (typeof manifest.version !== "string" || manifest.version.length > 32 || !pluginVersionPattern.test(manifest.version)) fail("invalid_manifest", "$.manifest.version");
  if (!isRoomPluginPlainText(manifest.displayName) || !manifest.displayName.trim() || roomPluginUtf8ByteLength(manifest.displayName) > 128) fail("invalid_manifest", "$.manifest.displayName");
}

function validateV1ManifestRecord(manifest: Record<string, RoomPluginJson>): RoomPluginManifest {
  if (Object.hasOwn(manifest, "schemaVersion") && manifest.schemaVersion !== ROOM_PLUGIN_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  roomPluginFields(manifest, ["schemaVersion", "sdkApiVersion", "id", "version", "displayName", "requestedCapabilities", "configSchema", "entrySha256"], [], "$.manifest");
  if (manifest.sdkApiVersion !== ROOM_PLUGIN_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.manifest.sdkApiVersion");
  validateCommonManifestFields(manifest);
  validateRoomPluginCapabilities(manifest.requestedCapabilities);
  validateRoomPluginConfigSchema(manifest.configSchema);
  validateRoomPluginSha256(manifest.entrySha256, "$.manifest.entrySha256");
  return manifest as unknown as RoomPluginManifest;
}

function validateV2ManifestRecord(manifest: Record<string, RoomPluginJson>): RoomPluginV2Manifest {
  if (Object.hasOwn(manifest, "schemaVersion") && manifest.schemaVersion !== ROOM_PLUGIN_V2_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  roomPluginFields(manifest, ["schemaVersion", "sdkApiVersion", "id", "version", "displayName", "configSchema", "clientSha256"], [], "$.manifest");
  if (manifest.sdkApiVersion !== ROOM_PLUGIN_V2_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.manifest.sdkApiVersion");
  validateCommonManifestFields(manifest);
  validateRoomPluginConfigSchema(manifest.configSchema);
  validateRoomPluginSha256(manifest.clientSha256, "$.manifest.clientSha256");
  return manifest as unknown as RoomPluginV2Manifest;
}

export function validateRoomPluginManifest(value: unknown): RoomPluginManifest {
  const manifest = roomPluginRecord(validateRoomPluginData(value, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" }), "$.manifest", "invalid_manifest");
  return validateV1ManifestRecord(manifest);
}

export function validateRoomPluginV2Manifest(value: unknown): RoomPluginV2Manifest {
  const manifest = roomPluginRecord(validateRoomPluginData(value, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" }), "$.manifest", "invalid_manifest");
  return validateV2ManifestRecord(manifest);
}

export function validateAnyRoomPluginManifest(value: unknown): AnyRoomPluginManifest {
  const manifest = roomPluginRecord(validateRoomPluginData(value, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" }), "$.manifest", "invalid_manifest");
  if (!Object.hasOwn(manifest, "schemaVersion")) fail("missing_field", "$.manifest.schemaVersion");
  switch (manifest.schemaVersion) {
    case ROOM_PLUGIN_SCHEMA_VERSION:
      return validateV1ManifestRecord(manifest);
    case ROOM_PLUGIN_V2_SCHEMA_VERSION:
      return validateV2ManifestRecord(manifest);
    default:
      fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
}

export interface RoomPluginArtifactEnvelope {
  artifact: RoomPluginArtifact;
  /** Owned exact input; parsing alone does not establish either checksum. */
  bytes: Uint8Array;
  entryBytes: Uint8Array;
  byteLength: number;
  entryByteLength: number;
}

export interface RoomPluginV2ArtifactEnvelope {
  schemaVersion: typeof ROOM_PLUGIN_V2_SCHEMA_VERSION;
  artifact: RoomPluginV2Artifact;
  /** Owned exact input; parsing alone does not establish either checksum. */
  bytes: Uint8Array;
  clientBytes: Uint8Array;
  byteLength: number;
  clientByteLength: number;
}

export type AnyRoomPluginArtifactEnvelope =
  | ({ schemaVersion: typeof ROOM_PLUGIN_SCHEMA_VERSION } & RoomPluginArtifactEnvelope)
  | RoomPluginV2ArtifactEnvelope;

function parseRawEnvelope(input: string | Uint8Array): { envelope: Record<string, RoomPluginJson>; bytes: Uint8Array } {
  if (typeof input === "string") roomPluginUtf8ByteLength(input, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
  else if (!(input instanceof Uint8Array)) fail("invalid_data");
  else if (input.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes) fail("artifact_too_large");
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  const envelope = roomPluginRecord(parseRoomPluginJson(bytes, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" }), "$", "invalid_manifest");
  return { envelope, bytes };
}

function readEnvelopeSchemaVersion(envelope: Record<string, RoomPluginJson>): { present: boolean; version: unknown } {
  if (!Object.hasOwn(envelope, "manifest")) return { present: false, version: undefined };
  const rawManifest = envelope.manifest;
  if (rawManifest === null || typeof rawManifest !== "object" || Array.isArray(rawManifest)) return { present: false, version: undefined };
  const manifest = rawManifest as Record<string, RoomPluginJson>;
  if (!Object.hasOwn(manifest, "schemaVersion")) return { present: false, version: undefined };
  return { present: true, version: manifest.schemaVersion };
}

function parseV1EnvelopeRecord(envelope: Record<string, RoomPluginJson>, bytes: Uint8Array): RoomPluginArtifactEnvelope {
  const detected = readEnvelopeSchemaVersion(envelope);
  if (detected.present && detected.version !== ROOM_PLUGIN_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  roomPluginFields(envelope, ["manifest", "entry"], [], "$");
  const manifest = roomPluginRecord(envelope.manifest, "$.manifest", "invalid_manifest");
  validateV1ManifestRecord(manifest);
  if (typeof envelope.entry !== "string") fail("invalid_module", "$.entry");
  const entryBytes = new TextEncoder().encode(envelope.entry);
  return Object.freeze({
    artifact: envelope as unknown as RoomPluginArtifact,
    bytes,
    entryBytes,
    byteLength: bytes.byteLength,
    entryByteLength: entryBytes.byteLength
  });
}

function parseV2EnvelopeRecord(envelope: Record<string, RoomPluginJson>, bytes: Uint8Array): RoomPluginV2ArtifactEnvelope {
  const detected = readEnvelopeSchemaVersion(envelope);
  if (detected.present && detected.version !== ROOM_PLUGIN_V2_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  roomPluginFields(envelope, ["manifest", "client"], [], "$");
  const manifest = roomPluginRecord(envelope.manifest, "$.manifest", "invalid_manifest");
  validateV2ManifestRecord(manifest);
  if (typeof envelope.client !== "string" || !envelope.client.trim()) fail("invalid_module", "$.client");
  roomPluginUtf8ByteLength(envelope.client, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
  const clientBytes = new TextEncoder().encode(envelope.client);
  if (clientBytes.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes) fail("artifact_too_large", "$.client");
  return Object.freeze({
    schemaVersion: ROOM_PLUGIN_V2_SCHEMA_VERSION,
    artifact: envelope as unknown as RoomPluginV2Artifact,
    bytes,
    clientBytes,
    byteLength: bytes.byteLength,
    clientByteLength: clientBytes.byteLength
  });
}

/** Browser-safe bounded shape validation for strict v1 artifacts. The caller must verify both hashes;
 * Node packaging additionally validates module syntax without executing it. */
export function parseRoomPluginArtifactEnvelope(input: string | Uint8Array): RoomPluginArtifactEnvelope {
  const { envelope, bytes } = parseRawEnvelope(input);
  return parseV1EnvelopeRecord(envelope, bytes);
}

/** Browser-safe bounded shape validation for strict v2 artifacts. The caller must verify both hashes;
 * Node packaging additionally validates module syntax without executing it. */
export function parseRoomPluginV2ArtifactEnvelope(input: string | Uint8Array): RoomPluginV2ArtifactEnvelope {
  const { envelope, bytes } = parseRawEnvelope(input);
  return parseV2EnvelopeRecord(envelope, bytes);
}

/** Browser-safe version-dispatching envelope parser. Separates v1/v2 detection from strict v1 parsing. */
export function parseAnyRoomPluginArtifactEnvelope(input: string | Uint8Array): AnyRoomPluginArtifactEnvelope {
  const { envelope, bytes } = parseRawEnvelope(input);
  if (!Object.hasOwn(envelope, "manifest")) fail("missing_field", "$.manifest");
  const manifest = roomPluginRecord(envelope.manifest, "$.manifest", "invalid_manifest");
  if (!Object.hasOwn(manifest, "schemaVersion")) fail("missing_field", "$.manifest.schemaVersion");
  switch (manifest.schemaVersion) {
    case ROOM_PLUGIN_SCHEMA_VERSION: {
      const parsed = parseV1EnvelopeRecord(envelope, bytes);
      return Object.freeze({ schemaVersion: ROOM_PLUGIN_SCHEMA_VERSION, ...parsed });
    }
    case ROOM_PLUGIN_V2_SCHEMA_VERSION:
      return parseV2EnvelopeRecord(envelope, bytes);
    default:
      fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
}

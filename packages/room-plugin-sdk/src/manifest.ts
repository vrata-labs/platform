import {
  ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_SCHEMA_VERSION,
  ROOM_PLUGIN_SDK_API_VERSION,
  ROOM_PLUGIN_V2_CHANNEL_OWNERS,
  ROOM_PLUGIN_V2_LIMITS,
  ROOM_PLUGIN_V2_SCHEMA_VERSION,
  ROOM_PLUGIN_V2_SDK_API_VERSION,
  type AnyRoomPluginManifest,
  type RoomPluginArtifact,
  type RoomPluginManifest,
  type RoomPluginV2Artifact,
  type RoomPluginV2ClientArtifact,
  type RoomPluginV2Manifest
} from "./contracts.js";
import { validateRoomPluginLogicalName, validateRoomPluginPositiveVersion, validateRoomPluginV2CapabilityRequirements } from "./capabilities.js";
import { validateRoomPluginCapabilities, validateRoomPluginConfigSchema } from "./config.js";
import {
  copyRoomPluginData,
  parseRoomPluginJson,
  roomPluginDataPath,
  roomPluginFields,
  roomPluginRecord,
  roomPluginUtf8ByteLength,
  validateRoomPluginData,
  validateRoomPluginDataSchema,
  type RoomPluginJson
} from "./data.js";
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

function validateV2Channels(value: unknown, hasRoomSha256: boolean): void {
  if (!Array.isArray(value) || value.length > ROOM_PLUGIN_V2_LIMITS.channels) {
    fail("invalid_manifest", "$.manifest.channels");
  }
  const seenChannels = new Set<string>();
  let totalCommands = 0;
  let hasRoomOwnedChannel = false;
  for (let i = 0; i < value.length; i++) {
    const path = `$.manifest.channels[${i}]`;
    const channel = roomPluginRecord(value[i], path, "invalid_manifest");
    if (!Object.hasOwn(channel, "name")) fail("missing_field", roomPluginDataPath(path, "name"));
    const name = validateRoomPluginLogicalName(channel.name, roomPluginDataPath(path, "name"));
    if (seenChannels.has(name)) fail("owner_conflict", roomPluginDataPath(path, "name"));
    seenChannels.add(name);

    const ownerPath = roomPluginDataPath(path, "owner");
    if (!Object.hasOwn(channel, "owner")) fail("missing_field", ownerPath);
    if (Array.isArray(channel.owner)) fail("owner_conflict", ownerPath);
    if (typeof channel.owner !== "string" || !(ROOM_PLUGIN_V2_CHANNEL_OWNERS as readonly string[]).includes(channel.owner)) {
      fail("invalid_manifest", ownerPath);
    }

    if (channel.owner === "room") {
      if (Object.hasOwn(channel, "connection")) fail("owner_conflict", roomPluginDataPath(path, "connection"));
      if (Object.hasOwn(channel, "protocolVersion")) fail("owner_conflict", roomPluginDataPath(path, "protocolVersion"));
      roomPluginFields(channel, ["name", "owner", "stateVersion", "commands", "publicSnapshot"], [], path);
      if (!hasRoomSha256) fail("missing_field", "$.manifest.roomSha256");
      hasRoomOwnedChannel = true;
    } else {
      roomPluginFields(channel, ["name", "owner", "connection", "stateVersion", "commands", "publicSnapshot"], ["protocolVersion"], path);
      validateRoomPluginLogicalName(channel.connection, roomPluginDataPath(path, "connection"));
      if (Object.hasOwn(channel, "protocolVersion")) {
        validateRoomPluginPositiveVersion(channel.protocolVersion, roomPluginDataPath(path, "protocolVersion"));
      }
    }

    validateRoomPluginPositiveVersion(channel.stateVersion, roomPluginDataPath(path, "stateVersion"));

    const commandsPath = roomPluginDataPath(path, "commands");
    if (!Array.isArray(channel.commands)) fail("invalid_manifest", commandsPath);
    totalCommands += channel.commands.length;
    if (totalCommands > ROOM_PLUGIN_V2_LIMITS.messageDefinitions) fail("invalid_manifest", commandsPath);
    const seenCommands = new Set<string>();
    for (let j = 0; j < channel.commands.length; j++) {
      const cmdPath = `${commandsPath}[${j}]`;
      const cmd = roomPluginRecord(channel.commands[j], cmdPath, "invalid_manifest");
      roomPluginFields(cmd, ["name", "schemaVersion", "payloadSchema"], ["outcomeSchema"], cmdPath);
      const cmdName = validateRoomPluginLogicalName(cmd.name, roomPluginDataPath(cmdPath, "name"));
      if (seenCommands.has(cmdName)) fail("name_conflict", roomPluginDataPath(cmdPath, "name"));
      seenCommands.add(cmdName);
      validateRoomPluginPositiveVersion(cmd.schemaVersion, roomPluginDataPath(cmdPath, "schemaVersion"));
      validateRoomPluginDataSchema(cmd.payloadSchema, {}, roomPluginDataPath(cmdPath, "payloadSchema"));
      if (Object.hasOwn(cmd, "outcomeSchema")) {
        validateRoomPluginDataSchema(cmd.outcomeSchema, {}, roomPluginDataPath(cmdPath, "outcomeSchema"));
      }
    }

    const snapPath = roomPluginDataPath(path, "publicSnapshot");
    const snap = roomPluginRecord(channel.publicSnapshot, snapPath, "invalid_manifest");
    roomPluginFields(snap, ["schemaVersion", "schema"], ["visibility"], snapPath);
    validateRoomPluginPositiveVersion(snap.schemaVersion, roomPluginDataPath(snapPath, "schemaVersion"));
    validateRoomPluginDataSchema(snap.schema, {}, roomPluginDataPath(snapPath, "schema"));
    if (Object.hasOwn(snap, "visibility")) {
      const visPath = roomPluginDataPath(snapPath, "visibility");
      if (snap.visibility === "personal") fail("unsupported_personal_snapshots", visPath);
      if (snap.visibility !== "public") fail("invalid_manifest", visPath);
    }
  }
  if (hasRoomSha256 && !hasRoomOwnedChannel) fail("invalid_manifest", "$.manifest.channels");
}

function validateV2ManifestRecord(manifest: Record<string, RoomPluginJson>): RoomPluginV2Manifest {
  if (Object.hasOwn(manifest, "schemaVersion") && manifest.schemaVersion !== ROOM_PLUGIN_V2_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  // JSON and JSONB persist -0 as 0. Normalize only the v2 metadata copy, never the hashed bytes.
  const normalized = copyRoomPluginData(manifest, {
    maxBytes: ROOM_PLUGIN_V2_LIMITS.manifestBytes,
    maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth,
    sizeError: "artifact_too_large"
  }, {}, "json");
  roomPluginFields(
    manifest,
    ["schemaVersion", "sdkApiVersion", "id", "version", "displayName", "configSchema", "clientSha256"],
    ["roomSha256", "channels", "capabilities"],
    "$.manifest"
  );
  if (manifest.sdkApiVersion !== ROOM_PLUGIN_V2_SDK_API_VERSION) fail("unsupported_sdk_api_version", "$.manifest.sdkApiVersion");
  validateCommonManifestFields(manifest);
  validateRoomPluginConfigSchema(manifest.configSchema);
  validateRoomPluginSha256(manifest.clientSha256, "$.manifest.clientSha256");
  if (Object.hasOwn(manifest, "capabilities")) validateRoomPluginV2CapabilityRequirements(manifest.capabilities);
  const hasRoomSha256 = Object.hasOwn(manifest, "roomSha256");
  if (hasRoomSha256) {
    validateRoomPluginSha256(manifest.roomSha256, "$.manifest.roomSha256");
    if (manifest.roomSha256 === manifest.clientSha256) fail("invalid_module", "$.manifest.roomSha256");
  }
  if (Object.hasOwn(manifest, "channels")) {
    validateV2Channels(manifest.channels, hasRoomSha256);
  } else if (hasRoomSha256) {
    fail("missing_field", "$.manifest.channels");
  }
  return normalized as unknown as RoomPluginV2Manifest;
}

export function validateRoomPluginManifest(value: unknown): RoomPluginManifest {
  const manifest = roomPluginRecord(validateRoomPluginData(value, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" }), "$.manifest", "invalid_manifest");
  return validateV1ManifestRecord(manifest);
}

export function validateRoomPluginV2Manifest(value: unknown): RoomPluginV2Manifest {
  const manifest = roomPluginRecord(
    validateRoomPluginData(value, { maxBytes: ROOM_PLUGIN_V2_LIMITS.manifestBytes, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth, sizeError: "artifact_too_large" }),
    "$.manifest",
    "invalid_manifest"
  );
  return validateV2ManifestRecord(manifest);
}

export function validateAnyRoomPluginManifest(value: unknown): AnyRoomPluginManifest {
  const manifest = roomPluginRecord(
    validateRoomPluginData(value, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth, sizeError: "artifact_too_large" }),
    "$.manifest",
    "invalid_manifest"
  );
  if (!Object.hasOwn(manifest, "schemaVersion")) fail("missing_field", "$.manifest.schemaVersion");
  switch (manifest.schemaVersion) {
    case ROOM_PLUGIN_SCHEMA_VERSION:
      validateRoomPluginData(manifest, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, maxDepth: ROOM_PLUGIN_LIMITS.dataDepth, sizeError: "artifact_too_large" });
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
  /** Owned exact input; parsing alone does not establish checksums. */
  bytes: Uint8Array;
  clientBytes: Uint8Array;
  roomBytes: Uint8Array | null;
  byteLength: number;
  clientByteLength: number;
  roomByteLength: number | null;
}

export interface RoomPluginV2ClientArtifactEnvelope {
  schemaVersion: typeof ROOM_PLUGIN_V2_SCHEMA_VERSION;
  artifact: RoomPluginV2ClientArtifact;
  /** Owned exact input; parsing alone does not establish checksums. */
  bytes: Uint8Array;
  clientBytes: Uint8Array;
  byteLength: number;
  clientByteLength: number;
}

export type AnyRoomPluginArtifactEnvelope =
  | ({ schemaVersion: typeof ROOM_PLUGIN_SCHEMA_VERSION } & RoomPluginArtifactEnvelope)
  | RoomPluginV2ArtifactEnvelope;

function parseRawEnvelope(
  input: string | Uint8Array,
  maxDepth: number = ROOM_PLUGIN_LIMITS.dataDepth,
  maxBytes: number = ROOM_PLUGIN_LIMITS.artifactBytes
): { envelope: Record<string, RoomPluginJson>; bytes: Uint8Array } {
  if (typeof input === "string") roomPluginUtf8ByteLength(input, maxBytes, "artifact_too_large");
  else if (!(input instanceof Uint8Array)) fail("invalid_data");
  else if (input.byteLength > maxBytes) fail("artifact_too_large");
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  const envelope = roomPluginRecord(parseRoomPluginJson(bytes, { maxBytes, maxDepth, sizeError: "artifact_too_large" }), "$", "invalid_manifest");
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
  roomPluginFields(envelope, ["manifest", "client"], ["room"], "$");
  const manifest = validateV2ManifestRecord(roomPluginRecord(envelope.manifest, "$.manifest", "invalid_manifest"));
  if (typeof envelope.client !== "string" || !envelope.client.trim()) fail("invalid_module", "$.client");
  roomPluginUtf8ByteLength(envelope.client, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
  const clientBytes = new TextEncoder().encode(envelope.client);
  if (clientBytes.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes) fail("artifact_too_large", "$.client");

  const hasRoom = Object.hasOwn(envelope, "room");
  const hasRoomSha256 = Object.hasOwn(manifest, "roomSha256");
  if (hasRoom && !hasRoomSha256) fail("missing_field", "$.manifest.roomSha256");
  if (!hasRoom && hasRoomSha256) fail("missing_field", "$.room");
  let roomBytes: Uint8Array | null = null;
  if (hasRoom) {
    if (typeof envelope.room !== "string" || !envelope.room.trim()) fail("invalid_module", "$.room");
    if (envelope.room === envelope.client) fail("invalid_module", "$.room");
    roomPluginUtf8ByteLength(envelope.room, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
    roomBytes = new TextEncoder().encode(envelope.room);
    if (roomBytes.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes) fail("artifact_too_large", "$.room");
  }

  return Object.freeze({
    schemaVersion: ROOM_PLUGIN_V2_SCHEMA_VERSION,
    artifact: Object.freeze(Object.assign(Object.create(null), envelope, { manifest })) as RoomPluginV2Artifact,
    bytes,
    clientBytes,
    roomBytes,
    byteLength: bytes.byteLength,
    clientByteLength: clientBytes.byteLength,
    roomByteLength: roomBytes === null ? null : roomBytes.byteLength
  });
}

function parseV2ClientEnvelopeRecord(envelope: Record<string, RoomPluginJson>, bytes: Uint8Array): RoomPluginV2ClientArtifactEnvelope {
  const detected = readEnvelopeSchemaVersion(envelope);
  if (detected.present && detected.version !== ROOM_PLUGIN_V2_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  roomPluginFields(envelope, ["manifest", "client", "sourceArtifactSha256"], [], "$");
  const manifest = validateV2ManifestRecord(roomPluginRecord(envelope.manifest, "$.manifest", "invalid_manifest"));
  validateRoomPluginSha256(envelope.sourceArtifactSha256, "$.sourceArtifactSha256");
  if (typeof envelope.client !== "string" || !envelope.client.trim()) fail("invalid_module", "$.client");
  roomPluginUtf8ByteLength(envelope.client, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
  const clientBytes = new TextEncoder().encode(envelope.client);
  if (clientBytes.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes) fail("artifact_too_large", "$.client");
  // The extra delivery allowance covers only mandatory envelope metadata, not a larger manifest+client payload.
  validateRoomPluginData(
    { manifest, client: envelope.client },
    { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth, sizeError: "artifact_too_large" }
  );
  return Object.freeze({
    schemaVersion: ROOM_PLUGIN_V2_SCHEMA_VERSION,
    artifact: Object.freeze(Object.assign(Object.create(null), envelope, { manifest })) as RoomPluginV2ClientArtifact,
    bytes,
    clientBytes,
    byteLength: bytes.byteLength,
    clientByteLength: clientBytes.byteLength
  });
}

/** Browser-safe bounded shape validation for strict v1 artifacts. The caller must verify both hashes;
 * Node packaging additionally validates module syntax without executing it. */
export function parseRoomPluginArtifactEnvelope(input: string | Uint8Array): RoomPluginArtifactEnvelope {
  const { envelope, bytes } = parseRawEnvelope(input, ROOM_PLUGIN_LIMITS.dataDepth);
  return parseV1EnvelopeRecord(envelope, bytes);
}

/** Browser-safe bounded shape validation for strict v2 artifacts. The caller must verify all hashes;
 * Node packaging additionally validates module syntax without executing it. */
export function parseRoomPluginV2ArtifactEnvelope(input: string | Uint8Array): RoomPluginV2ArtifactEnvelope {
  const { envelope, bytes } = parseRawEnvelope(input, ROOM_PLUGIN_V2_LIMITS.artifactDepth);
  return parseV2EnvelopeRecord(envelope, bytes);
}

/** Browser-safe bounded shape validation for extracted v2 client delivery artifacts. Rejects any room source field. */
export function parseRoomPluginV2ClientArtifactEnvelope(input: string | Uint8Array): RoomPluginV2ClientArtifactEnvelope {
  const { envelope, bytes } = parseRawEnvelope(input, ROOM_PLUGIN_V2_LIMITS.artifactDepth, ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes);
  return parseV2ClientEnvelopeRecord(envelope, bytes);
}

/** Browser-safe version-dispatching envelope parser. Separates v1/v2 detection from strict v1 parsing. */
export function parseAnyRoomPluginArtifactEnvelope(input: string | Uint8Array): AnyRoomPluginArtifactEnvelope {
  const { envelope, bytes } = parseRawEnvelope(input, ROOM_PLUGIN_V2_LIMITS.artifactDepth);
  if (!Object.hasOwn(envelope, "manifest")) fail("missing_field", "$.manifest");
  const manifest = roomPluginRecord(envelope.manifest, "$.manifest", "invalid_manifest");
  if (!Object.hasOwn(manifest, "schemaVersion")) fail("missing_field", "$.manifest.schemaVersion");
  switch (manifest.schemaVersion) {
    case ROOM_PLUGIN_SCHEMA_VERSION: {
      validateRoomPluginData(envelope, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, maxDepth: ROOM_PLUGIN_LIMITS.dataDepth, sizeError: "artifact_too_large" });
      const parsed = parseV1EnvelopeRecord(envelope, bytes);
      return Object.freeze({ schemaVersion: ROOM_PLUGIN_SCHEMA_VERSION, ...parsed });
    }
    case ROOM_PLUGIN_V2_SCHEMA_VERSION:
      return parseV2EnvelopeRecord(envelope, bytes);
    default:
      fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
}

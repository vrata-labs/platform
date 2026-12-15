import { createHash } from "node:crypto";
import { parse } from "acorn";
import {
  ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_SCHEMA_VERSION,
  ROOM_PLUGIN_V2_SCHEMA_VERSION,
  type RoomPluginArtifact,
  type RoomPluginManifest,
  type RoomPluginV2Artifact,
  type RoomPluginV2Manifest
} from "./contracts.js";
import { roomPluginFields, roomPluginRecord, roomPluginUtf8ByteLength, validateRoomPluginData } from "./data.js";
import { fail } from "./errors.js";
import {
  parseAnyRoomPluginArtifactEnvelope,
  parseRoomPluginArtifactEnvelope,
  parseRoomPluginV2ArtifactEnvelope,
  validateRoomPluginManifest,
  validateRoomPluginSha256,
  validateRoomPluginV2Manifest,
  type RoomPluginArtifactEnvelope,
  type RoomPluginV2ArtifactEnvelope
} from "./manifest.js";
export {
  validateAnyRoomPluginManifest,
  validateRoomPluginManifest,
  validateRoomPluginSha256,
  validateRoomPluginV2Manifest
} from "./manifest.js";

export interface ValidatedRoomPluginArtifact {
  artifact: RoomPluginArtifact;
  /** Hash of exact input bytes, including whitespace and key ordering. */
  artifactSha256: string;
  entrySha256: string;
  byteLength: number;
  entryByteLength: number;
  /** Owned copy of the validated input, suitable for immutable blob storage. */
  bytes: Uint8Array;
}

export interface ValidatedRoomPluginV2Artifact {
  schemaVersion: typeof ROOM_PLUGIN_V2_SCHEMA_VERSION;
  artifact: RoomPluginV2Artifact;
  /** Hash of exact input bytes, including whitespace and key ordering. */
  artifactSha256: string;
  clientSha256: string;
  byteLength: number;
  clientByteLength: number;
  /** Owned copy of the validated input, suitable for immutable blob storage. */
  bytes: Uint8Array;
}

export type AnyValidatedRoomPluginArtifact =
  | ({ schemaVersion: typeof ROOM_PLUGIN_SCHEMA_VERSION } & ValidatedRoomPluginArtifact)
  | ValidatedRoomPluginV2Artifact;

export function roomPluginSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Parse syntax only. Never loads, evaluates or executes a plugin module. */
export function validateRoomPluginModule(entry: unknown, path = "$.entry"): asserts entry is string {
  if (typeof entry !== "string" || !entry.trim()) fail("invalid_module", path);
  roomPluginUtf8ByteLength(entry, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
  let tree: unknown;
  try {
    tree = parse(entry, { ecmaVersion: 2020, sourceType: "module" });
  } catch {
    // Syntax errors and parser stack exhaustion are bounded diagnostics, not source echoes.
    fail("invalid_module", path);
  }
  const pending: unknown[] = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    const record = node as Record<string, unknown>;
    if (record.type === "ImportDeclaration" || record.type === "ImportExpression" ||
      ((record.type === "ExportAllDeclaration" || record.type === "ExportNamedDeclaration") && record.source !== null && record.source !== undefined) ||
      (record.type === "MetaProperty" && (record.meta as Record<string, unknown>).name === "import")) {
      fail("module_import_forbidden", path);
    }
    for (const child of Object.values(record)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item && typeof item === "object") pending.push(item);
      } else if (child && typeof child === "object") pending.push(child);
    }
  }
}

function verifyV1Envelope(parsed: RoomPluginArtifactEnvelope, expectedArtifactSha256?: string): ValidatedRoomPluginArtifact {
  const { artifact, bytes, entryBytes } = parsed;
  const manifest = artifact.manifest;
  const entrySha256 = roomPluginSha256(entryBytes);
  if (manifest.entrySha256 !== entrySha256) fail("entry_checksum_mismatch", "$.manifest.entrySha256");
  const artifactSha256 = roomPluginSha256(bytes);
  if (expectedArtifactSha256 !== undefined && validateRoomPluginSha256(expectedArtifactSha256) !== artifactSha256) fail("artifact_checksum_mismatch");
  validateRoomPluginModule(artifact.entry, "$.entry");
  return Object.freeze({
    artifact,
    artifactSha256,
    entrySha256,
    byteLength: bytes.byteLength,
    entryByteLength: entryBytes.byteLength,
    bytes
  });
}

function verifyV2Envelope(parsed: RoomPluginV2ArtifactEnvelope, expectedArtifactSha256?: string): ValidatedRoomPluginV2Artifact {
  const { artifact, bytes, clientBytes } = parsed;
  const manifest = artifact.manifest;
  const clientSha256 = roomPluginSha256(clientBytes);
  if (manifest.clientSha256 !== clientSha256) fail("entry_checksum_mismatch", "$.manifest.clientSha256");
  const artifactSha256 = roomPluginSha256(bytes);
  if (expectedArtifactSha256 !== undefined && validateRoomPluginSha256(expectedArtifactSha256) !== artifactSha256) fail("artifact_checksum_mismatch");
  validateRoomPluginModule(artifact.client, "$.client");
  return Object.freeze({
    schemaVersion: ROOM_PLUGIN_V2_SCHEMA_VERSION,
    artifact,
    artifactSha256,
    clientSha256,
    byteLength: bytes.byteLength,
    clientByteLength: clientBytes.byteLength,
    bytes
  });
}

/** Shared by external packaging tools and the author API for strict v1 artifacts. Requires original upload bytes. */
export function validateRoomPluginArtifact(input: string | Uint8Array, expectedArtifactSha256?: string): ValidatedRoomPluginArtifact {
  return verifyV1Envelope(parseRoomPluginArtifactEnvelope(input), expectedArtifactSha256);
}

/** Shared by external packaging tools and the author API for strict v2 artifacts. Requires original upload bytes. */
export function validateRoomPluginV2Artifact(input: string | Uint8Array, expectedArtifactSha256?: string): ValidatedRoomPluginV2Artifact {
  return verifyV2Envelope(parseRoomPluginV2ArtifactEnvelope(input), expectedArtifactSha256);
}

/** Version-dispatching artifact validator. Separates v1/v2 detection from strict v1 validation. */
export function validateAnyRoomPluginArtifact(input: string | Uint8Array, expectedArtifactSha256?: string): AnyValidatedRoomPluginArtifact {
  const parsed = parseAnyRoomPluginArtifactEnvelope(input);
  if (parsed.schemaVersion === ROOM_PLUGIN_SCHEMA_VERSION) {
    return Object.freeze({ schemaVersion: ROOM_PLUGIN_SCHEMA_VERSION, ...verifyV1Envelope(parsed, expectedArtifactSha256) });
  }
  return verifyV2Envelope(parsed, expectedArtifactSha256);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) result[key] = canonical((value as Record<string, unknown>)[key]);
    return result;
  }
  return value;
}

/** Deterministic UTF-8 packaging of already bundled v1 JS. No build/install scripts or URLs. */
export function createRoomPluginArtifact(manifestInput: Omit<RoomPluginManifest, "entrySha256">, entry: string): ValidatedRoomPluginArtifact {
  const manifest = roomPluginRecord(validateRoomPluginData(manifestInput, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" }), "$.manifest", "invalid_manifest");
  if (Object.hasOwn(manifest, "schemaVersion") && manifest.schemaVersion !== ROOM_PLUGIN_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  roomPluginFields(manifest, ["schemaVersion", "sdkApiVersion", "id", "version", "displayName", "requestedCapabilities", "configSchema"], [], "$.manifest");
  if (typeof entry !== "string") fail("invalid_module", "$.entry");
  roomPluginUtf8ByteLength(entry, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
  const withChecksum = { ...manifest, entrySha256: roomPluginSha256(new TextEncoder().encode(entry)) };
  validateRoomPluginManifest(withChecksum);
  // Bound escaped JSON too: 1 MiB of source can exceed 1 MiB when placed in JSON.
  const envelope = validateRoomPluginData({ manifest: withChecksum, entry }, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" });
  return validateRoomPluginArtifact(JSON.stringify(canonical(envelope)) + "\n");
}

/** Deterministic UTF-8 packaging of already bundled v2 client JS. No build/install scripts or URLs. */
export function createRoomPluginV2Artifact(manifestInput: Omit<RoomPluginV2Manifest, "clientSha256">, client: string): ValidatedRoomPluginV2Artifact {
  const manifest = roomPluginRecord(validateRoomPluginData(manifestInput, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" }), "$.manifest", "invalid_manifest");
  if (Object.hasOwn(manifest, "schemaVersion") && manifest.schemaVersion !== ROOM_PLUGIN_V2_SCHEMA_VERSION) {
    fail("unsupported_schema_version", "$.manifest.schemaVersion");
  }
  roomPluginFields(manifest, ["schemaVersion", "sdkApiVersion", "id", "version", "displayName", "configSchema"], [], "$.manifest");
  if (typeof client !== "string") fail("invalid_module", "$.client");
  roomPluginUtf8ByteLength(client, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large");
  const withChecksum = { ...manifest, clientSha256: roomPluginSha256(new TextEncoder().encode(client)) };
  validateRoomPluginV2Manifest(withChecksum);
  if (!client.trim()) fail("invalid_module", "$.client");
  // Bound escaped JSON too: 1 MiB of source can exceed 1 MiB when placed in JSON.
  const envelope = validateRoomPluginData({ manifest: withChecksum, client }, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes, sizeError: "artifact_too_large" });
  return validateRoomPluginV2Artifact(JSON.stringify(canonical(envelope)) + "\n");
}

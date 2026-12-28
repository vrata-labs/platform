import {
  ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_V2_CAPABILITIES,
  ROOM_PLUGIN_V2_CAPABILITY_ACCESS,
  ROOM_PLUGIN_V2_CAPABILITY_SPECS,
  ROOM_PLUGIN_V2_CHANNEL_OWNERS,
  ROOM_PLUGIN_V2_LIMITS,
  ROOM_PLUGIN_V2_SCENE_CAPABILITIES,
  isRoomPluginPlainText,
  roomPluginUtf8ByteLength,
  selectRoomPluginV2Capabilities,
  validateAnyRoomPluginManifest,
  validateRoomPluginCapabilities,
  validateRoomPluginConfig,
  validateRoomPluginData,
  validateRoomPluginLogicalName,
  validateRoomPluginPositiveVersion,
  validateRoomPluginSha256,
  type AnyRoomPluginManifest,
  type RoomPluginSchemaVersion,
  type RoomPluginV2CapabilityAccess,
  type RoomPluginV2CapabilityId,
  type RoomPluginV2ChannelOwner,
  type RoomPluginV2HostCapability,
  type RoomPluginV2Manifest
} from "@vrata/room-plugin-sdk";
import {
  ROOM_PLUGIN_ACCESS_ROLES,
  ROOM_PLUGIN_BINDING_CATALOG_KINDS,
  ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
  ROOM_PLUGIN_BINDING_OWNERS,
  RoomPluginStorageError,
  type RoomPluginAccessRole,
  type RoomPluginBindingCatalogKind,
  type RoomPluginBindingCatalogRef,
  type RoomPluginBindingChannelDescriptor,
  type RoomPluginBindingChannelPermissions,
  type RoomPluginBindingDescriptorV2,
  type RoomPluginBindingOwner,
  type RoomPluginBindingResourceRef,
  type RoomPluginBindingScenePin,
  type RoomPluginPackage,
  type RoomPluginPackageState,
  type StoredRoomPluginBinding
} from "./contracts.js";

const PACKAGE_STATES = new Set<RoomPluginPackageState>(["reserved", "ready", "cleanup-pending", "deleted"]);
export const SCENE_CAPABILITIES: ReadonlySet<RoomPluginV2CapabilityId> = new Set(ROOM_PLUGIN_V2_SCENE_CAPABILITIES);
const CATALOG_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
export function isPluginCatalogId(value: unknown): value is string {
  return typeof value === "string" && CATALOG_ID_PATTERN.test(value) && !/^(?:https?|wss?|ftp|file|data):/i.test(value);
}

const DESCRIPTOR_REQUIRED_FIELDS = Object.freeze([
  "descriptorVersion",
  "readRoles",
  "operationRoles",
  "capabilities",
  "scene",
  "resources",
  "catalogRefs",
  "policyFingerprint",
  "owner",
  "stateVersion",
  "channels"
] as const);
const DESCRIPTOR_OPTIONAL_FIELDS = Object.freeze(["fallbackModes"] as const);

function invalidBinding(): never {
  throw new RoomPluginStorageError("plugin_invalid_binding");
}

function toPlainJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map(toPlainJson) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) out[key] = toPlainJson(child);
    return out as T;
  }
  return value;
}

/** Rejects NUL bytes in keys/strings identically across Memory and PostgreSQL JSONB. */
export function assertPersistedJsonNoNul(value: unknown, maxDepth: number): void {
  let remaining = ROOM_PLUGIN_LIMITS.artifactBytes;
  const reject = (): never => { throw new RoomPluginStorageError("plugin_invalid_persisted_text"); };
  const visit = (node: unknown, depth: number): void => {
    if (--remaining < 0) reject();
    if (typeof node === "string") { if (node.includes("\0")) reject(); return; }
    if (node === null || typeof node !== "object") return;
    if (depth > maxDepth) reject();
    for (const [key, child] of Object.entries(node)) {
      if (key.includes("\0")) reject();
      visit(child, depth + 1);
    }
  };
  visit(value, 0);
}

function expectPlainRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalidBinding();
  return value as Record<string, unknown>;
}

function expectFields(record: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of Object.keys(record)) {
    if (!required.includes(key) && !optional.includes(key)) invalidBinding();
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) invalidBinding();
  }
}

function expectSha256(value: unknown): string {
  try { return validateRoomPluginSha256(value); } catch { invalidBinding(); }
}

function expectLogicalName(value: unknown): string {
  try { return validateRoomPluginLogicalName(value); } catch { invalidBinding(); }
}

function expectPositiveVersion(value: unknown): number {
  try { return validateRoomPluginPositiveVersion(value); } catch { invalidBinding(); }
}

function expectNonnegativeSafeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidBinding();
  return value;
}

function expectRoleList(value: unknown): RoomPluginAccessRole[] {
  if (!Array.isArray(value) || value.length > ROOM_PLUGIN_ACCESS_ROLES.length) invalidBinding();
  const seen = new Set<RoomPluginAccessRole>();
  const roles: RoomPluginAccessRole[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !(ROOM_PLUGIN_ACCESS_ROLES as readonly string[]).includes(item)) invalidBinding();
    const role = item as RoomPluginAccessRole;
    if (seen.has(role)) invalidBinding();
    seen.add(role);
    roles.push(role);
  }
  return roles;
}

function expectOperationRoles(value: unknown): Record<string, RoomPluginAccessRole[]> {
  const record = expectPlainRecord(value);
  const entries = Object.entries(record);
  if (entries.length > ROOM_PLUGIN_V2_LIMITS.messageDefinitions) invalidBinding();
  const output: Record<string, RoomPluginAccessRole[]> = {};
  for (const [operation, rawRoles] of entries) {
    const name = expectLogicalName(operation);
    output[name] = expectRoleList(rawRoles);
  }
  return output;
}

function expectCapabilityList(value: unknown): RoomPluginV2CapabilityId[] {
  if (!Array.isArray(value) || value.length > ROOM_PLUGIN_V2_LIMITS.capabilities) invalidBinding();
  const seen = new Set<RoomPluginV2CapabilityId>();
  const capabilities: RoomPluginV2CapabilityId[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !(ROOM_PLUGIN_V2_CAPABILITIES as readonly string[]).includes(item)) invalidBinding();
    const capability = item as RoomPluginV2CapabilityId;
    if (seen.has(capability)) invalidBinding();
    seen.add(capability);
    capabilities.push(capability);
  }
  return capabilities;
}

function expectAccess(value: unknown): RoomPluginV2CapabilityAccess {
  if (typeof value !== "string" || !(ROOM_PLUGIN_V2_CAPABILITY_ACCESS as readonly string[]).includes(value)) invalidBinding();
  return value as RoomPluginV2CapabilityAccess;
}

function expectScenePin(value: unknown): RoomPluginBindingScenePin | null {
  if (value === null) return null;
  const record = expectPlainRecord(value);
  expectFields(record, ["version"], ["contentHash"]);
  if (!isRoomPluginPlainText(record.version) || !record.version.trim() || roomPluginUtf8ByteLength(record.version) > 256) {
    invalidBinding();
  }
  const pin: RoomPluginBindingScenePin = Object.hasOwn(record, "contentHash")
    ? { version: record.version, contentHash: expectSha256(record.contentHash) }
    : { version: record.version };
  return pin;
}

function expectResources(
  value: unknown,
  enabledCapabilities: ReadonlySet<RoomPluginV2CapabilityId>,
  scene: RoomPluginBindingScenePin | null
): RoomPluginBindingResourceRef[] {
  if (!Array.isArray(value) || value.length > ROOM_PLUGIN_V2_LIMITS.capabilities) invalidBinding();
  const seenNames = new Set<string>();
  const seenWriteTargets = new Set<string>();
  let usesSceneCapability = false;
  for (const capability of enabledCapabilities) {
    if (SCENE_CAPABILITIES.has(capability)) usesSceneCapability = true;
  }
  const resources: RoomPluginBindingResourceRef[] = [];
  for (const raw of value) {
    const record = expectPlainRecord(raw);
    expectFields(record, ["logicalName", "capability", "hostResource", "access"], ["property", "protocolVersion"]);
    const logicalName = expectLogicalName(record.logicalName);
    if (seenNames.has(logicalName)) invalidBinding();
    seenNames.add(logicalName);
    if (typeof record.capability !== "string" || !(ROOM_PLUGIN_V2_CAPABILITIES as readonly string[]).includes(record.capability)) {
      invalidBinding();
    }
    const capability = record.capability as RoomPluginV2CapabilityId;
    if (!enabledCapabilities.has(capability)) invalidBinding();
    if (!isRoomPluginPlainText(record.hostResource) || !record.hostResource.trim()
      || roomPluginUtf8ByteLength(record.hostResource) > ROOM_PLUGIN_LIMITS.identifierBytes) {
      invalidBinding();
    }
    const access = expectAccess(record.access);
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
    if (spec.access !== access) invalidBinding();
    const property = Object.hasOwn(record, "property") ? expectLogicalName(record.property) : undefined;
    const protocolVersion = Object.hasOwn(record, "protocolVersion") ? expectPositiveVersion(record.protocolVersion) : undefined;
    if (access === "write") {
      const targetKey = `${record.hostResource}\u001f${property ?? ""}`;
      if (seenWriteTargets.has(targetKey)) invalidBinding();
      seenWriteTargets.add(targetKey);
    }
    if (SCENE_CAPABILITIES.has(capability)) usesSceneCapability = true;
    resources.push({
      logicalName,
      capability,
      hostResource: record.hostResource,
      access,
      ...(property !== undefined ? { property } : {}),
      ...(protocolVersion !== undefined ? { protocolVersion } : {})
    });
  }
  if (usesSceneCapability && scene === null) invalidBinding();
  return resources;
}

function expectCatalogRefs(value: unknown): { list: RoomPluginBindingCatalogRef[]; byLogicalName: Map<string, RoomPluginBindingCatalogRef> } {
  if (!Array.isArray(value) || value.length > ROOM_PLUGIN_V2_LIMITS.capabilities) invalidBinding();
  const byLogicalName = new Map<string, RoomPluginBindingCatalogRef>();
  const list: RoomPluginBindingCatalogRef[] = [];
  for (const raw of value) {
    const record = expectPlainRecord(raw);
    expectFields(record, ["logicalName", "catalogId", "kind", "protocolVersion", "targetFingerprint", "access"]);
    const logicalName = expectLogicalName(record.logicalName);
    if (byLogicalName.has(logicalName)) invalidBinding();
    if (!isPluginCatalogId(record.catalogId)) invalidBinding();
    if (typeof record.kind !== "string" || !(ROOM_PLUGIN_BINDING_CATALOG_KINDS as readonly string[]).includes(record.kind)) {
      invalidBinding();
    }
    const kind = record.kind as RoomPluginBindingCatalogKind;
    const protocolVersion = expectPositiveVersion(record.protocolVersion);
    const targetFingerprint = expectSha256(record.targetFingerprint);
    const access = expectAccess(record.access);
    if (kind === "public-data" && access !== "read") invalidBinding();
    const ref: RoomPluginBindingCatalogRef = { logicalName, catalogId: record.catalogId, kind, protocolVersion, targetFingerprint, access };
    byLogicalName.set(logicalName, ref);
    list.push(ref);
  }
  return { list, byLogicalName };
}

function expectChannelPermissions(value: unknown): RoomPluginBindingChannelPermissions {
  const record = expectPlainRecord(value);
  expectFields(record, ["readRoles", "operationRoles"]);
  return {
    readRoles: expectRoleList(record.readRoles),
    operationRoles: expectOperationRoles(record.operationRoles)
  };
}

/** Validates an immutable v1 or v2 plugin manifest persisted in room_plugin_packages (no source or secrets). */
export function validatePersistedRoomPluginManifest(
  raw: unknown,
  expected?: { pluginId: string; version: string }
): AnyRoomPluginManifest {
  const validated = validateAnyRoomPluginManifest(raw);
  assertPersistedJsonNoNul(
    validated,
    validated.schemaVersion === 2 ? ROOM_PLUGIN_V2_LIMITS.artifactDepth : ROOM_PLUGIN_LIMITS.dataDepth
  );
  if (expected && (validated.id !== expected.pluginId || validated.version !== expected.version)) {
    invalidBinding();
  }
  return toPlainJson(validated);
}

export interface BindingAvailability {
  motionChannels?: ReadonlySet<string>;
  availableCapabilities: readonly Pick<RoomPluginV2HostCapability, "capability" | "versions">[];
  availableResources: RoomPluginBindingDescriptorV2["resources"];
  availableCatalogRefs: RoomPluginBindingDescriptorV2["catalogRefs"];
}

function capabilityResources(resources: BindingAvailability["availableResources"], refs: BindingAvailability["availableCatalogRefs"]) {
  // Public inputs are pinned catalog targets, never generic host resources.
  if (resources.some(ref => ref.capability === "data.public.read")) invalidBinding();
  return [
    ...resources,
    ...refs.filter(ref => ref.kind === "public-data").map(ref => ({ ...ref, capability: "data.public.read" as const }))
  ];
}

// A moving channel must declare a required stream. Every optional stream
// needs its own resource, even when no channel has that name.
export function channelRequirements(manifest: RoomPluginV2Manifest, moving?: ReadonlySet<string>) {
  const requirements = manifest.capabilities ?? [];
  if (moving) {
    const declared = requirements.filter(req => req.capability === "motion.stream.read" && req.required);
    if (declared.length !== moving.size || declared.some(req => !moving.has(req.name))) invalidBinding();
  }
  return requirements.map(req => req.capability === "motion.stream.read" && !req.required
    ? { ...req, resource: req.resource ?? req.name } : req);
}

function checkCapabilitySelection(manifest: RoomPluginV2Manifest, descriptor: RoomPluginBindingDescriptorV2,
  availability?: BindingAvailability, storage?: "read" | "write"): RoomPluginBindingDescriptorV2 {
  const requirements = channelRequirements(manifest, availability?.motionChannels);
  const bound = capabilityResources(descriptor.resources, descriptor.catalogRefs);
  // On read, replay only the recorded grants. Admission instead uses the independent
  // host inventory, including primary modes that the proposed descriptor omitted.
  const available = availability
    ? capabilityResources(availability.availableResources, availability.availableCatalogRefs) : bound;
  const offers = availability ? availability.availableCapabilities : descriptor.capabilities.map(capability => ({
    capability, versions: ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability].supportedVersions
  }));
  let selection, aggregate;
  try {
    // SDK resource names are logical aliases. Physical node/property and catalog
    // identities are checked separately against the exact trusted records.
    const host = offers.map(({ capability, versions }) => ({
      capability, versions, access: ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability].access,
      resources: available.filter(ref => ref.capability === capability).map(ref => ({
        name: ref.logicalName, access: ref.access,
        ...(ref.protocolVersion !== undefined ? { protocolVersion: ref.protocolVersion } : {})
      }))
    }));
    selection = selectRoomPluginV2Capabilities(requirements, host);
    // R replays package-wide offers. Translate only derived modes on disk;
    // the same grants must satisfy both readers without changing the manifest.
    if (descriptor.owner === "external" && descriptor.capabilities.includes("motion.stream.read")
      && requirements.some(req => !req.required && req.capability === "motion.stream.read")) {
      aggregate = selectRoomPluginV2Capabilities(manifest.capabilities, host);
      if (aggregate.enabledCapabilities.length !== descriptor.capabilities.length
        || aggregate.enabledCapabilities.some(id => !descriptor.capabilities.includes(id))) invalidBinding();
    }
  } catch {
    invalidBinding();
  }
  const modes = descriptor.fallbackModes ?? [];
  const expected = storage === "read" && aggregate ? aggregate : selection;
  if (selection.enabledCapabilities.length !== descriptor.capabilities.length
    || selection.enabledCapabilities.some(id => !descriptor.capabilities.includes(id))
    || expected.activeFallbackModes.length !== modes.length
    || expected.activeFallbackModes.some(mode => !modes.includes(mode))) invalidBinding();
  const grants = new Map(bound.map(ref => [ref.logicalName, ref]));
  if (grants.size !== bound.length) invalidBinding();
  for (const entry of selection.capabilities) {
    const ref = grants.get(entry.name);
    if (ref && (ref.capability !== entry.capability || ref.access !== entry.access
      || entry.hostResource !== ref.logicalName || entry.protocolVersion !== (ref.protocolVersion ?? null))) invalidBinding();
    grants.delete(entry.name);
    if (!ref && entry.hostResource !== null) invalidBinding();
  }
  if (grants.size !== 0) invalidBinding();
  if (!aggregate || !storage) return descriptor;
  return { ...descriptor, fallbackModes: (storage === "write" ? aggregate : selection).activeFallbackModes };
}

/** Validates a versioned v2 binding JSONB descriptor and optionally cross-checks it against its v2 manifest. */
export function validateRoomPluginBindingDescriptor(
  raw: unknown,
  manifest?: RoomPluginV2Manifest,
  availability?: BindingAvailability,
  storage?: "read" | "write"
): RoomPluginBindingDescriptorV2 {
  let copied: unknown;
  try {
    copied = validateRoomPluginData(raw, {
      maxBytes: ROOM_PLUGIN_V2_LIMITS.manifestBytes,
      maxDepth: ROOM_PLUGIN_V2_LIMITS.dataDepth
    });
  } catch {
    invalidBinding();
  }
  assertPersistedJsonNoNul(copied, ROOM_PLUGIN_V2_LIMITS.dataDepth);
  const record = expectPlainRecord(copied);
  expectFields(record, DESCRIPTOR_REQUIRED_FIELDS, DESCRIPTOR_OPTIONAL_FIELDS);
  if (record.descriptorVersion !== ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION) invalidBinding();

  const readRoles = expectRoleList(record.readRoles);
  const operationRoles: Record<string, RoomPluginBindingChannelPermissions["operationRoles"]> = {};
  let commandCount = 0;
  for (const [channel, commands] of Object.entries(expectPlainRecord(record.operationRoles))) {
    const name = expectLogicalName(channel);
    const roles = expectOperationRoles(commands);
    commandCount += Object.keys(roles).length;
    if (commandCount > ROOM_PLUGIN_V2_LIMITS.messageDefinitions) invalidBinding();
    operationRoles[name] = roles;
  }
  const capabilities = expectCapabilityList(record.capabilities);
  let fallbackModes: string[] | undefined;
  if (Object.hasOwn(record, "fallbackModes")) {
    if (!Array.isArray(record.fallbackModes) || record.fallbackModes.length > ROOM_PLUGIN_V2_LIMITS.capabilities) {
      invalidBinding();
    }
    const seenModes = new Set<string>();
    fallbackModes = [];
    for (const mode of record.fallbackModes) {
      const name = expectLogicalName(mode);
      if (seenModes.has(name)) invalidBinding();
      seenModes.add(name);
      fallbackModes.push(name);
    }
  }
  const scene = expectScenePin(record.scene);
  const resources = expectResources(record.resources, new Set(capabilities), scene);
  const { list: catalogRefs, byLogicalName: catalogByName } = expectCatalogRefs(record.catalogRefs);
  const policyFingerprint = expectSha256(record.policyFingerprint);
  if (typeof record.owner !== "string" || !(ROOM_PLUGIN_BINDING_OWNERS as readonly string[]).includes(record.owner)) {
    invalidBinding();
  }
  const owner = record.owner as RoomPluginBindingOwner;
  const stateVersion = expectNonnegativeSafeInt(record.stateVersion);

  if (!Array.isArray(record.channels) || record.channels.length > ROOM_PLUGIN_V2_LIMITS.channels) invalidBinding();
  const seenChannels = new Set<string>();
  let hasRoomOwner = false;
  let hasExternalOwner = false;
  const channels: RoomPluginBindingChannelDescriptor[] = [];
  for (const rawChannel of record.channels) {
    const channelRecord = expectPlainRecord(rawChannel);
    expectFields(channelRecord, ["name", "owner", "stateVersion", "snapshotSchemaVersion", "permissions"], ["catalogRef", "protocolVersion"]);
    const name = expectLogicalName(channelRecord.name);
    if (seenChannels.has(name)) invalidBinding();
    seenChannels.add(name);
    if (typeof channelRecord.owner !== "string" || !(ROOM_PLUGIN_V2_CHANNEL_OWNERS as readonly string[]).includes(channelRecord.owner)) {
      invalidBinding();
    }
    const channelOwner = channelRecord.owner as RoomPluginV2ChannelOwner;
    const channelStateVersion = expectPositiveVersion(channelRecord.stateVersion);
    const snapshotSchemaVersion = expectPositiveVersion(channelRecord.snapshotSchemaVersion);
    const permissions = expectChannelPermissions(channelRecord.permissions);
    let catalogRef: string | undefined;
    let protocolVersion: number | undefined;
    if (channelOwner === "room") {
      if (Object.hasOwn(channelRecord, "catalogRef") || Object.hasOwn(channelRecord, "protocolVersion")) invalidBinding();
      hasRoomOwner = true;
    } else {
      if (!Object.hasOwn(channelRecord, "catalogRef")) invalidBinding();
      catalogRef = expectLogicalName(channelRecord.catalogRef);
      const linked = catalogByName.get(catalogRef);
      if (!linked || linked.kind !== "external-api") invalidBinding();
      if (Object.hasOwn(channelRecord, "protocolVersion")) {
        protocolVersion = expectPositiveVersion(channelRecord.protocolVersion);
        if (protocolVersion !== linked.protocolVersion) invalidBinding();
      }
      if (Object.values(permissions.operationRoles).some(roles => roles.length > 0) && linked.access !== "write") {
        invalidBinding();
      }
      hasExternalOwner = true;
    }
    channels.push({
      name,
      owner: channelOwner,
      stateVersion: channelStateVersion,
      snapshotSchemaVersion,
      ...(catalogRef !== undefined ? { catalogRef } : {}),
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
      permissions
    });
  }

  if (hasRoomOwner && !capabilities.includes("room.execute")) invalidBinding();
  if (capabilities.includes("data.public.read") !== catalogRefs.some(ref => ref.kind === "public-data")) invalidBinding();
  if (catalogRefs.some(ref => ref.kind === "external-api" && !channels.some(channel => channel.catalogRef === ref.logicalName))) {
    invalidBinding();
  }

  for (const name of Object.keys(operationRoles)) {
    if (!seenChannels.has(name)) invalidBinding();
  }

  if (owner === "client") {
    if (stateVersion !== 0 || channels.length !== 0) invalidBinding();
  } else if (owner === "room") {
    if (stateVersion < 1 || channels.length === 0 || !hasRoomOwner || hasExternalOwner) invalidBinding();
  } else if (owner === "external") {
    if (stateVersion < 1 || channels.length === 0 || hasRoomOwner || !hasExternalOwner) invalidBinding();
  } else {
    if (stateVersion < 1 || channels.length === 0 || !hasRoomOwner || !hasExternalOwner) invalidBinding();
  }

  if (manifest !== undefined) {
    const manifestChannels = manifest.channels ?? [];
    if (channels.length !== manifestChannels.length) invalidBinding();
    const manifestByName = new Map(manifestChannels.map(item => [item.name, item]));
    for (const channel of channels) {
      const declared = manifestByName.get(channel.name);
      if (!declared || declared.owner !== channel.owner || declared.stateVersion !== channel.stateVersion
        || declared.publicSnapshot.schemaVersion !== channel.snapshotSchemaVersion) {
        invalidBinding();
      }
      if (declared.owner === "external") {
        if (channel.catalogRef !== declared.connection) invalidBinding();
        if (declared.protocolVersion !== undefined && channel.protocolVersion !== declared.protocolVersion) {
          invalidBinding();
        }
      }
      const declaredCommands = new Set(declared.commands.map(cmd => cmd.name));
      if (Object.hasOwn(operationRoles, channel.name)) {
        for (const operation of Object.keys(operationRoles[channel.name])) {
          if (!declaredCommands.has(operation)) invalidBinding();
        }
      }
      for (const operation of Object.keys(channel.permissions.operationRoles)) {
        if (!declaredCommands.has(operation)) invalidBinding();
      }
    }
    if (manifest.roomSha256 !== undefined && !hasRoomOwner) invalidBinding();
    if (manifest.roomSha256 === undefined && hasRoomOwner) invalidBinding();
  }

  const descriptor = toPlainJson<RoomPluginBindingDescriptorV2>({
    descriptorVersion: ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
    readRoles,
    operationRoles,
    capabilities,
    ...(fallbackModes !== undefined ? { fallbackModes } : {}),
    scene,
    resources,
    catalogRefs,
    policyFingerprint,
    owner,
    stateVersion,
    channels
  });
  return manifest ? checkCapabilitySelection(manifest, descriptor, availability, storage) : descriptor;
}

/** Validates a complete room_plugin_packages record identically in Postgres and Memory adapters. */
export function validatePersistedRoomPluginPackage(value: RoomPluginPackage): RoomPluginPackage {
  if (typeof value.tenantId !== "string" || !value.tenantId || value.tenantId.includes("\0")
    || typeof value.roomId !== "string" || !value.roomId || value.roomId.includes("\0")
    || typeof value.packageId !== "string" || !value.packageId || value.packageId.includes("\0")
    || typeof value.pluginId !== "string" || !value.pluginId || value.pluginId.includes("\0")
    || typeof value.version !== "string" || !value.version || value.version.includes("\0")
    || typeof value.storageKey !== "string" || !value.storageKey || value.storageKey.includes("\0")) {
    invalidBinding();
  }
  const artifactSha256 = expectSha256(value.artifactSha256);
  if (!Number.isSafeInteger(value.byteLength) || value.byteLength < 1 || value.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes) {
    invalidBinding();
  }
  const backendFingerprint = value.backendFingerprint === null ? null : expectSha256(value.backendFingerprint);
  if (!PACKAGE_STATES.has(value.state) || typeof value.uploadSettled !== "boolean") invalidBinding();
  if (value.state !== "reserved" && !value.uploadSettled) {
    throw new RoomPluginStorageError("plugin_invalid_transition");
  }
  if (typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))) invalidBinding();
  const manifest = validatePersistedRoomPluginManifest(value.manifest, { pluginId: value.pluginId, version: value.version });
  return {
    tenantId: value.tenantId,
    roomId: value.roomId,
    packageId: value.packageId,
    pluginId: value.pluginId,
    version: value.version,
    artifactSha256,
    byteLength: value.byteLength,
    manifest,
    storageKey: value.storageKey,
    backendFingerprint,
    state: value.state,
    uploadSettled: value.uploadSettled,
    createdAt: new Date(value.createdAt).toISOString()
  };
}

export function validateBindingConfig(manifest: AnyRoomPluginManifest, value: unknown) {
  const config = validateRoomPluginConfig(manifest.configSchema, value);
  if (manifest.schemaVersion === 1) return config;

  // Match JSONB before comparing a disable request with the stored binding.
  const normalized = { ...config };
  for (const key of Object.keys(normalized)) {
    if (Object.is(normalized[key], -0)) normalized[key] = 0;
  }
  return normalized;
}

/** Validates a room_plugin_bindings record against its target package (v1 => NULL descriptor, v2 => v2 descriptor). */
export function validatePersistedRoomPluginBinding(
  value: StoredRoomPluginBinding,
  pkg: RoomPluginPackage,
  direction: "read" | "write" = "read"
): StoredRoomPluginBinding {
  if (value.tenantId !== pkg.tenantId || value.roomId !== pkg.roomId || value.packageId !== pkg.packageId
    || value.pluginId !== pkg.pluginId || value.version !== pkg.version || value.artifactSha256 !== pkg.artifactSha256) {
    invalidBinding();
  }
  if (typeof value.bindingId !== "string" || !value.bindingId || value.bindingId.includes("\0") || typeof value.enabled !== "boolean") {
    invalidBinding();
  }
  const generation = expectNonnegativeSafeInt(value.generation);
  const bindingRevision = expectNonnegativeSafeInt(value.bindingRevision);
  let configCopy: unknown;
  try {
    if (pkg.manifest.schemaVersion === 2) {
      configCopy = validateBindingConfig(pkg.manifest, value.config);
      assertPersistedJsonNoNul(configCopy, ROOM_PLUGIN_LIMITS.dataDepth);
    } else {
      configCopy = validateRoomPluginData(value.config, { maxBytes: ROOM_PLUGIN_LIMITS.configBytes });
    }
  } catch {
    invalidBinding();
  }
  if (configCopy === null || typeof configCopy !== "object" || Array.isArray(configCopy)) invalidBinding();
  if (pkg.manifest.schemaVersion === 1) assertPersistedJsonNoNul(configCopy, ROOM_PLUGIN_LIMITS.dataDepth);
  const config = toPlainJson(configCopy) as StoredRoomPluginBinding["config"];

  if (pkg.manifest.schemaVersion === 1) {
    if (value.descriptor !== undefined && value.descriptor !== null) invalidBinding();
    const approvedCapabilities = [...validateRoomPluginCapabilities(value.approvedCapabilities)];
    return {
      tenantId: value.tenantId,
      roomId: value.roomId,
      packageId: value.packageId,
      pluginId: value.pluginId,
      version: value.version,
      artifactSha256: value.artifactSha256,
      bindingId: value.bindingId,
      generation,
      bindingRevision,
      enabled: value.enabled,
      approvedCapabilities,
      config
    };
  }

  if (value.descriptor === undefined || value.descriptor === null) invalidBinding();
  if (!Array.isArray(value.approvedCapabilities) || value.approvedCapabilities.length !== 0) invalidBinding();
  const descriptor = validateRoomPluginBindingDescriptor(value.descriptor, pkg.manifest, undefined, direction);
  return {
    tenantId: value.tenantId,
    roomId: value.roomId,
    packageId: value.packageId,
    pluginId: value.pluginId,
    version: value.version,
    artifactSha256: value.artifactSha256,
    bindingId: value.bindingId,
    generation,
    bindingRevision,
    enabled: value.enabled,
    approvedCapabilities: [],
    config,
    descriptor
  };
}

/** Mirrors PostgreSQL room_plugin_package_immutable trigger transition rules for Memory parity. */
export function assertValidPackageTransition(
  current: Pick<RoomPluginPackage, "state" | "uploadSettled">,
  next: { state?: RoomPluginPackageState; uploadSettled?: boolean }
): void {
  const nextSettled = next.uploadSettled ?? current.uploadSettled;
  const nextState = next.state ?? current.state;
  if (nextSettled !== current.uploadSettled && !(current.state === "reserved" && !current.uploadSettled && nextSettled)) {
    throw new RoomPluginStorageError("plugin_invalid_transition");
  }
  if (nextState !== current.state) {
    const allowed =
      (current.state === "reserved" && (nextState === "ready" || nextState === "cleanup-pending"))
      || (current.state === "ready" && nextState === "cleanup-pending")
      || (current.state === "cleanup-pending" && nextState === "deleted");
    if (!allowed || !nextSettled) {
      throw new RoomPluginStorageError("plugin_invalid_transition");
    }
  }
}

export function assertValidPluginSchemaThreshold(value: unknown, minimumProtocol: unknown): RoomPluginSchemaVersion {
  if ((value !== 1 && value !== 2) || (value >= 2 && (!Number.isInteger(minimumProtocol) || Number(minimumProtocol) < 2))) {
    throw new Error("room_plugin_schema_version_invalid");
  }
  return value;
}

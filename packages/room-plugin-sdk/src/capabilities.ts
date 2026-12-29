import { ROOM_PLUGIN_V2_LIMITS } from "./contracts.js";
import {
  copyRoomPluginData,
  roomPluginDataPath,
  roomPluginFields,
  roomPluginRecord,
  type RoomPluginJson
} from "./data.js";
import { fail } from "./errors.js";

const logicalNameSegmentPattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const unsafeNameSegments = new Set(["__proto__", "prototype", "constructor"]);

export const ROOM_PLUGIN_V2_CAPABILITY_ACCESS = Object.freeze(["read", "write"] as const);
export type RoomPluginV2CapabilityAccess = (typeof ROOM_PLUGIN_V2_CAPABILITY_ACCESS)[number];

export const ROOM_PLUGIN_V2_MESSAGE_KINDS = Object.freeze([
  "input",
  "output",
  "command",
  "commandOutcome",
  "snapshot",
  "measurement"
] as const);
export type RoomPluginV2MessageKind = (typeof ROOM_PLUGIN_V2_MESSAGE_KINDS)[number];

export const ROOM_PLUGIN_V2_CAPABILITIES = Object.freeze([
  "input.ui",
  "input.scene",
  "view.ui",
  "view.series",
  "view.scene",
  "data.public.read",
  "shared.snapshot.read",
  "shared.command.send",
  "room.execute",
  "motion.stream.read",
  "motion.bind"
] as const);
export type RoomPluginV2CapabilityId = (typeof ROOM_PLUGIN_V2_CAPABILITIES)[number];

export const ROOM_PLUGIN_V2_SCENE_CAPABILITIES: readonly RoomPluginV2CapabilityId[] =
  Object.freeze(["view.scene", "input.scene", "motion.bind"] as const);

/** Explicitly out-of-scope v2 capabilities that must never be advertised or enabled. */
export const ROOM_PLUGIN_V2_REJECTED_CAPABILITIES = Object.freeze([
  "shared.personalSnapshots"
] as const);
export type RoomPluginV2RejectedCapabilityId = (typeof ROOM_PLUGIN_V2_REJECTED_CAPABILITIES)[number];

export interface RoomPluginV2CapabilitySpec {
  readonly id: RoomPluginV2CapabilityId;
  readonly access: RoomPluginV2CapabilityAccess;
  readonly messageKinds: readonly RoomPluginV2MessageKind[];
  readonly supportedVersions: readonly number[];
}

function defineCapabilitySpec(
  id: RoomPluginV2CapabilityId,
  access: RoomPluginV2CapabilityAccess,
  messageKinds: readonly RoomPluginV2MessageKind[],
  supportedVersions: readonly number[]
): RoomPluginV2CapabilitySpec {
  return Object.freeze({
    id,
    access,
    messageKinds: Object.freeze(messageKinds),
    supportedVersions: Object.freeze(supportedVersions)
  });
}

export const ROOM_PLUGIN_V2_CAPABILITY_SPECS: Readonly<Record<RoomPluginV2CapabilityId, RoomPluginV2CapabilitySpec>> = Object.freeze({
  "input.ui": defineCapabilitySpec("input.ui", "read", ["input"], [1]),
  "input.scene": defineCapabilitySpec("input.scene", "read", ["input"], [1]),
  "view.ui": defineCapabilitySpec("view.ui", "write", ["output"], [1]),
  "view.series": defineCapabilitySpec("view.series", "write", ["output"], [1]),
  "view.scene": defineCapabilitySpec("view.scene", "write", ["output"], [1]),
  "data.public.read": defineCapabilitySpec("data.public.read", "read", ["input"], [1]),
  "shared.snapshot.read": defineCapabilitySpec("shared.snapshot.read", "read", ["snapshot"], [1]),
  "shared.command.send": defineCapabilitySpec("shared.command.send", "write", ["command", "commandOutcome"], [1]),
  "room.execute": defineCapabilitySpec("room.execute", "write", ["command", "commandOutcome", "snapshot"], [1]),
  "motion.stream.read": defineCapabilitySpec("motion.stream.read", "read", ["measurement"], [1]),
  "motion.bind": defineCapabilitySpec("motion.bind", "write", ["output"], [1])
});

export interface RoomPluginV2CapabilityFallback {
  readonly mode: string;
  readonly capability?: string;
  readonly capabilityVersion?: number;
}

export interface RoomPluginV2CapabilityRequirement {
  readonly name: string;
  readonly capability: string;
  readonly version: number;
  readonly access: RoomPluginV2CapabilityAccess;
  readonly required: boolean;
  readonly fallback?: RoomPluginV2CapabilityFallback;
  readonly resource?: string;
  readonly snapshotScope?: "public" | "personal";
}

export interface RoomPluginV2HostResource {
  readonly name: string;
  readonly access: RoomPluginV2CapabilityAccess;
  readonly protocolVersion?: number;
}

export interface RoomPluginV2HostCapability {
  readonly capability: RoomPluginV2CapabilityId;
  readonly versions: readonly number[];
  readonly access: RoomPluginV2CapabilityAccess;
  readonly resources?: readonly RoomPluginV2HostResource[];
}

export interface RoomPluginV2ResourceBinding {
  readonly logicalName: string;
  readonly hostResource: string;
  readonly grantedAccess: RoomPluginV2CapabilityAccess;
  readonly protocolVersion?: number;
}

export interface RoomPluginV2SelectedCapability {
  readonly name: string;
  readonly status: "enabled" | "fallback";
  readonly capability: RoomPluginV2CapabilityId | null;
  readonly version: number | null;
  readonly access: RoomPluginV2CapabilityAccess;
  readonly fallbackMode: string | null;
  readonly hostResource: string | null;
  readonly protocolVersion: number | null;
}

export interface RoomPluginV2CapabilitySelection {
  readonly capabilities: readonly RoomPluginV2SelectedCapability[];
  readonly byName: Readonly<Record<string, RoomPluginV2SelectedCapability>>;
  readonly enabledCapabilities: readonly RoomPluginV2CapabilityId[];
  readonly activeFallbackModes: readonly string[];
}

export function validateRoomPluginLogicalName(value: unknown, path = "$"): string {
  if (typeof value !== "string" || !value.length || value.length > ROOM_PLUGIN_V2_LIMITS.logicalNameBytes) {
    fail("invalid_name", path);
  }
  const segments = value.split(".");
  if (segments.length < 1 || segments.length > 3) fail("invalid_name", path);
  for (const segment of segments) {
    if (!logicalNameSegmentPattern.test(segment) || unsafeNameSegments.has(segment)) {
      fail("invalid_name", path);
    }
  }
  return value;
}

export function validateRoomPluginPositiveVersion(value: unknown, path = "$"): number {
  if (typeof value !== "number") fail("unsupported_version", path);
  if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) fail("invalid_number", path);
  if (value < 1) fail("unsupported_version", path);
  return value;
}

function validateAccessValue(value: unknown, path: string): RoomPluginV2CapabilityAccess {
  if (typeof value !== "string" || !(ROOM_PLUGIN_V2_CAPABILITY_ACCESS as readonly string[]).includes(value)) {
    fail("invalid_direction", path);
  }
  return value as RoomPluginV2CapabilityAccess;
}

function isKnownCapability(id: string): id is RoomPluginV2CapabilityId {
  return (ROOM_PLUGIN_V2_CAPABILITIES as readonly string[]).includes(id);
}

function isRejectedCapability(id: string): id is RoomPluginV2RejectedCapabilityId {
  return (ROOM_PLUGIN_V2_REJECTED_CAPABILITIES as readonly string[]).includes(id);
}

function copyCapabilityInput(value: unknown): RoomPluginJson {
  return copyRoomPluginData(
    value,
    { maxBytes: ROOM_PLUGIN_V2_LIMITS.dataSchemaBytes, maxDepth: ROOM_PLUGIN_V2_LIMITS.dataDepth, sizeError: "message_too_large" },
    { invalidNumber: "invalid_number", invalidData: "invalid_data" }
  );
}

export function validateRoomPluginV2CapabilityRequirements(value: unknown): readonly RoomPluginV2CapabilityRequirement[] {
  const raw = copyCapabilityInput(value);
  if (!Array.isArray(raw) || raw.length > ROOM_PLUGIN_V2_LIMITS.capabilities) fail("invalid_data", "$.capabilities");
  const seenNames = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const path = `$.capabilities[${i}]`;
    const record = roomPluginRecord(raw[i], path, "invalid_data");
    roomPluginFields(
      record,
      ["name", "capability", "version", "access", "required"],
      ["fallback", "resource", "snapshotScope"],
      path
    );
    const name = validateRoomPluginLogicalName(record.name, roomPluginDataPath(path, "name"));
    if (seenNames.has(name)) fail("name_conflict", roomPluginDataPath(path, "name"));
    seenNames.add(name);

    const capability = validateRoomPluginLogicalName(record.capability, roomPluginDataPath(path, "capability"));
    const version = validateRoomPluginPositiveVersion(record.version, roomPluginDataPath(path, "version"));
    const access = validateAccessValue(record.access, roomPluginDataPath(path, "access"));
    if (typeof record.required !== "boolean") fail("invalid_data", roomPluginDataPath(path, "required"));

    if (Object.hasOwn(record, "resource")) {
      validateRoomPluginLogicalName(record.resource, roomPluginDataPath(path, "resource"));
    }

    if (Object.hasOwn(record, "snapshotScope")) {
      const scopePath = roomPluginDataPath(path, "snapshotScope");
      if (record.snapshotScope === "personal") fail("unsupported_personal_snapshots", scopePath);
      if (record.snapshotScope !== "public") fail("invalid_data", scopePath);
    }

    if (isKnownCapability(capability)) {
      const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
      if (spec.access === "read" && access === "write") fail("write_not_allowed", roomPluginDataPath(path, "access"));
      if (spec.access === "write" && access === "read") fail("invalid_direction", roomPluginDataPath(path, "access"));
    }

    if (record.required) {
      if (Object.hasOwn(record, "fallback")) fail("invalid_capability_fallback", roomPluginDataPath(path, "fallback"));
    } else {
      const fbPath = roomPluginDataPath(path, "fallback");
      if (!Object.hasOwn(record, "fallback")) fail("invalid_capability_fallback", fbPath);
      const fallback = roomPluginRecord(record.fallback, fbPath, "invalid_capability_fallback");
      roomPluginFields(fallback, ["mode"], ["capability", "capabilityVersion"], fbPath);
      validateRoomPluginLogicalName(fallback.mode, roomPluginDataPath(fbPath, "mode"));
      if (Object.hasOwn(fallback, "capability")) {
        const fbCapPath = roomPluginDataPath(fbPath, "capability");
        const fbCap = validateRoomPluginLogicalName(fallback.capability, fbCapPath);
        if (isRejectedCapability(fbCap)) fail("unsupported_personal_snapshots", fbCapPath);
        if (!Object.hasOwn(fallback, "capabilityVersion")) {
          fail("invalid_capability_fallback", roomPluginDataPath(fbPath, "capabilityVersion"));
        }
        const fbVersion = validateRoomPluginPositiveVersion(fallback.capabilityVersion, roomPluginDataPath(fbPath, "capabilityVersion"));
        if (fbCap === capability && fbVersion === version) fail("invalid_capability_fallback", fbCapPath);
        if (isKnownCapability(fbCap) && access === "read" && ROOM_PLUGIN_V2_CAPABILITY_SPECS[fbCap].access === "write") {
          fail("write_not_allowed", fbCapPath);
        }
      } else if (Object.hasOwn(fallback, "capabilityVersion")) {
        fail("invalid_capability_fallback", roomPluginDataPath(fbPath, "capabilityVersion"));
      }
    }
  }
  return raw as unknown as readonly RoomPluginV2CapabilityRequirement[];
}

export function validateRoomPluginV2HostCapabilities(value: unknown): readonly RoomPluginV2HostCapability[] {
  const raw = copyCapabilityInput(value);
  if (!Array.isArray(raw) || raw.length > ROOM_PLUGIN_V2_LIMITS.capabilities) fail("invalid_data", "$.hostCapabilities");
  const seenCapabilities = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const path = `$.hostCapabilities[${i}]`;
    const record = roomPluginRecord(raw[i], path, "invalid_data");
    roomPluginFields(record, ["capability", "versions", "access"], ["resources"], path);
    const capPath = roomPluginDataPath(path, "capability");
    const capability = validateRoomPluginLogicalName(record.capability, capPath);
    if (isRejectedCapability(capability)) fail("unsupported_personal_snapshots", capPath);
    if (!isKnownCapability(capability)) fail("unknown_capability", capPath);
    if (seenCapabilities.has(capability)) fail("duplicate_capability", capPath);
    seenCapabilities.add(capability);

    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
    const access = validateAccessValue(record.access, roomPluginDataPath(path, "access"));
    if (spec.access === "read" && access === "write") fail("write_not_allowed", roomPluginDataPath(path, "access"));
    if (spec.access === "write" && access === "read") fail("invalid_direction", roomPluginDataPath(path, "access"));

    const versionsPath = roomPluginDataPath(path, "versions");
    if (!Array.isArray(record.versions) || record.versions.length === 0 || record.versions.length > ROOM_PLUGIN_V2_LIMITS.capabilities) {
      fail("unsupported_version", versionsPath);
    }
    const seenVersions = new Set<number>();
    for (let j = 0; j < record.versions.length; j++) {
      const version = validateRoomPluginPositiveVersion(record.versions[j], `${versionsPath}[${j}]`);
      if (!spec.supportedVersions.includes(version)) fail("unsupported_version", `${versionsPath}[${j}]`);
      if (seenVersions.has(version)) fail("unsupported_version", `${versionsPath}[${j}]`);
      seenVersions.add(version);
    }

    if (Object.hasOwn(record, "resources")) {
      const resourcesPath = roomPluginDataPath(path, "resources");
      if (!Array.isArray(record.resources) || record.resources.length > ROOM_PLUGIN_V2_LIMITS.messageDefinitions) {
        fail("invalid_data", resourcesPath);
      }
      const seenResources = new Set<string>();
      for (let j = 0; j < record.resources.length; j++) {
        const resPath = `${resourcesPath}[${j}]`;
        const resource = roomPluginRecord(record.resources[j], resPath, "invalid_data");
        roomPluginFields(resource, ["name", "access"], ["protocolVersion"], resPath);
        const resName = validateRoomPluginLogicalName(resource.name, roomPluginDataPath(resPath, "name"));
        if (seenResources.has(resName)) fail("name_conflict", roomPluginDataPath(resPath, "name"));
        seenResources.add(resName);
        const resAccess = validateAccessValue(resource.access, roomPluginDataPath(resPath, "access"));
        if (spec.access === "read" && resAccess === "write") fail("write_not_allowed", roomPluginDataPath(resPath, "access"));
        if (Object.hasOwn(resource, "protocolVersion")) {
          validateRoomPluginPositiveVersion(resource.protocolVersion, roomPluginDataPath(resPath, "protocolVersion"));
        }
      }
    }
  }
  return raw as unknown as readonly RoomPluginV2HostCapability[];
}

export function validateRoomPluginV2ResourceBindings(value: unknown): readonly RoomPluginV2ResourceBinding[] {
  const raw = copyCapabilityInput(value);
  if (!Array.isArray(raw) || raw.length > ROOM_PLUGIN_V2_LIMITS.capabilities) fail("invalid_data", "$.resourceBindings");
  const seenLogicalNames = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const path = `$.resourceBindings[${i}]`;
    const record = roomPluginRecord(raw[i], path, "invalid_data");
    roomPluginFields(record, ["logicalName", "hostResource", "grantedAccess"], ["protocolVersion"], path);
    const logicalName = validateRoomPluginLogicalName(record.logicalName, roomPluginDataPath(path, "logicalName"));
    if (seenLogicalNames.has(logicalName)) fail("name_conflict", roomPluginDataPath(path, "logicalName"));
    seenLogicalNames.add(logicalName);

    validateRoomPluginLogicalName(record.hostResource, roomPluginDataPath(path, "hostResource"));
    const grantedAccess = validateAccessValue(record.grantedAccess, roomPluginDataPath(path, "grantedAccess"));
    if (Object.hasOwn(record, "protocolVersion")) {
      validateRoomPluginPositiveVersion(record.protocolVersion, roomPluginDataPath(path, "protocolVersion"));
    }
  }
  return raw as unknown as readonly RoomPluginV2ResourceBinding[];
}

interface NamedAssignments {
  readonly requiredFor: ReadonlySet<RoomPluginV2CapabilityId>;
}

interface ResolvedCapabilityMode {
  readonly entry: RoomPluginV2SelectedCapability;
  readonly capability: RoomPluginV2CapabilityId;
  readonly resourcePath: string | null;
}

function resolveCapabilityMode(params: {
  req: RoomPluginV2CapabilityRequirement;
  reqPath: string;
  binding: RoomPluginV2ResourceBinding | undefined;
  namedAssignments?: NamedAssignments;
  offering: RoomPluginV2HostCapability;
  version: number;
  status: "enabled" | "fallback";
  fallbackMode: string | null;
  allowMissingResource: boolean;
  accessErrorPath: string;
}): ResolvedCapabilityMode | null {
  const { req, reqPath, binding, offering, version, status, fallbackMode, allowMissingResource, accessErrorPath } = params;

  if (req.access === "read" && offering.access === "write") {
    fail("write_not_allowed", accessErrorPath);
  }
  if (status === "enabled" && req.access === "write" && offering.access === "read") {
    fail("write_not_allowed", accessErrorPath);
  }
  const effectiveAccess: RoomPluginV2CapabilityAccess = status === "enabled" ? req.access : offering.access;

  let hostResource: string | null = null;
  let protocolVersion: number | null = null;
  let resourcePath: string | null = null;

  if (binding !== undefined) {
    resourcePath = roomPluginDataPath("$.resourceBindings", req.name);
    if (offering.resources !== undefined) {
      const hostRes = offering.resources.find(item => item.name === binding.hostResource);
      if (!hostRes) {
        if (!allowMissingResource) {
          if (effectiveAccess === "write" && binding.grantedAccess === "read") {
            fail("write_not_allowed", resourcePath);
          }
          fail("unsupported_capability", resourcePath);
        }
        return null;
      }
      if (effectiveAccess === "write" && (binding.grantedAccess === "read" || hostRes.access === "read")) {
        fail("write_not_allowed", resourcePath);
      }
      if (binding.protocolVersion !== undefined && hostRes.protocolVersion !== binding.protocolVersion) {
        fail("unsupported_version", resourcePath);
      }
      hostResource = hostRes.name;
      protocolVersion = binding.protocolVersion ?? hostRes.protocolVersion ?? null;
    } else {
      if (effectiveAccess === "write" && binding.grantedAccess === "read") {
        fail("write_not_allowed", resourcePath);
      }
      hostResource = binding.hostResource;
      protocolVersion = binding.protocolVersion ?? null;
    }
  } else {
    resourcePath = roomPluginDataPath(reqPath, "resource");
    const hostRes = offering.resources?.find(item => item.name === req.name);
    const required = ROOM_PLUGIN_V2_SCENE_CAPABILITIES.includes(offering.capability)
      || offering.capability === "data.public.read"
      || params.namedAssignments?.requiredFor.has(offering.capability)
      || (status === "enabled" && req.resource !== undefined);
    if (!hostRes && required) {
      if (!allowMissingResource) fail("unsupported_capability", resourcePath);
      return null;
    }
    if (effectiveAccess === "write" && hostRes?.access === "read") fail("write_not_allowed", resourcePath);
    hostResource = hostRes?.name ?? null;
    protocolVersion = hostRes?.protocolVersion ?? null;
  }

  // When the author declared a resource that the installer binding redirected to a
  // different host resource, ownership conflicts are reported at the declared
  // requirement resource rather than at the binding that resolved it.
  if (status === "enabled" && binding !== undefined && req.resource !== undefined && hostResource !== null && req.resource !== hostResource) {
    resourcePath = roomPluginDataPath(reqPath, "resource");
  }

  return {
    entry: Object.freeze({
      name: req.name,
      status,
      capability: offering.capability,
      version,
      access: effectiveAccess,
      fallbackMode,
      hostResource,
      protocolVersion
    }),
    capability: offering.capability,
    resourcePath
  };
}

/**
 * Matches plugin capability requirements against advertised host capabilities and optional installer bindings.
 * - Unknown required capabilities and hidden-hand personal snapshots fail explicitly.
 * - Optional capabilities activate only their declared fallback mode/capability without escalating read to write.
 * - Active primary and fallback modes apply the same resource, access, version and single-writer ownership checks.
 * - Without an explicit binding, host assignments are keyed by capability and requirement name.
 *   Scene and public data modes require one. namedAssignments can add further requirements.
 *   The author's resource hint requires an assignment only for the primary mode.
 * - Fallback modes without a host capability never receive a resource.
 * - Read permissions never satisfy write requirements.
 */
export function selectRoomPluginV2Capabilities(
  requirementsInput: unknown,
  hostCapabilitiesInput: unknown,
  resourceBindingsInput?: unknown,
  namedAssignments?: NamedAssignments
): RoomPluginV2CapabilitySelection {
  const requirements = validateRoomPluginV2CapabilityRequirements(requirementsInput);
  const hostCapabilities = validateRoomPluginV2HostCapabilities(hostCapabilitiesInput);
  const resourceBindings = resourceBindingsInput === undefined ? [] : validateRoomPluginV2ResourceBindings(resourceBindingsInput);
  if (namedAssignments && resourceBindings.length) fail("invalid_data", "$.resourceBindings");

  const requirementNames = new Set(requirements.map(req => req.name));
  const bindingByName = new Map<string, RoomPluginV2ResourceBinding>();
  for (const binding of resourceBindings) {
    if (!requirementNames.has(binding.logicalName)) {
      fail("invalid_name", roomPluginDataPath("$.resourceBindings", binding.logicalName));
    }
    bindingByName.set(binding.logicalName, binding);
  }

  const hostById = new Map<RoomPluginV2CapabilityId, RoomPluginV2HostCapability>();
  for (const offering of hostCapabilities) {
    hostById.set(offering.capability, offering);
  }

  const selected: RoomPluginV2SelectedCapability[] = [];
  const byName: Record<string, RoomPluginV2SelectedCapability> = Object.create(null);
  const enabledSet = new Set<RoomPluginV2CapabilityId>();
  const fallbackModesSet = new Set<string>();
  const seenResolvedWriteResources = new Set<string>();

  function commitActiveCapability(resolved: ResolvedCapabilityMode): void {
    const { entry, capability, resourcePath } = resolved;
    if (entry.access === "write" && entry.hostResource !== null) {
      if (seenResolvedWriteResources.has(entry.hostResource)) {
        fail("owner_conflict", resourcePath ?? roomPluginDataPath("$.capabilities", entry.name));
      }
      seenResolvedWriteResources.add(entry.hostResource);
    }
    selected.push(entry);
    byName[entry.name] = entry;
    enabledSet.add(capability);
    if (entry.fallbackMode !== null) {
      fallbackModesSet.add(entry.fallbackMode);
    }
  }

  for (let i = 0; i < requirements.length; i++) {
    const req = requirements[i]!;
    const path = `$.capabilities[${i}]`;
    const binding = bindingByName.get(req.name);

    if (isRejectedCapability(req.capability)) {
      if (req.required) fail("unsupported_personal_snapshots", roomPluginDataPath(path, "capability"));
    }

    const offering = isKnownCapability(req.capability) ? hostById.get(req.capability) : undefined;
    let resolvedPrimary: ResolvedCapabilityMode | null = null;
    let versionMismatch = false;

    if (offering !== undefined) {
      if (!offering.versions.includes(req.version)) {
        versionMismatch = true;
      } else {
        resolvedPrimary = resolveCapabilityMode({
          req,
          reqPath: path,
          binding,
          namedAssignments,
          offering,
          version: req.version,
          status: "enabled",
          fallbackMode: null,
          allowMissingResource: !req.required,
          accessErrorPath: roomPluginDataPath(path, "access")
        });
      }
    }

    if (resolvedPrimary !== null) {
      commitActiveCapability(resolvedPrimary);
      continue;
    }

    if (req.required) {
      if (versionMismatch) fail("unsupported_version", roomPluginDataPath(path, "version"));
      fail("unsupported_capability", roomPluginDataPath(path, "capability"));
    }

    const fallback = req.fallback!;
    if (fallback.capability === undefined) {
      const entry: RoomPluginV2SelectedCapability = Object.freeze({
        name: req.name,
        status: "fallback",
        capability: null,
        version: null,
        access: req.access,
        fallbackMode: fallback.mode,
        hostResource: null,
        protocolVersion: null
      });
      selected.push(entry);
      byName[req.name] = entry;
      fallbackModesSet.add(fallback.mode);
      continue;
    }

    const fbPath = roomPluginDataPath(path, "fallback");
    const fbOffering = isKnownCapability(fallback.capability) ? hostById.get(fallback.capability) : undefined;
    if (fbOffering === undefined) fail("unsupported_capability", roomPluginDataPath(fbPath, "capability"));
    if (!fbOffering.versions.includes(fallback.capabilityVersion!)) {
      fail("unsupported_version", roomPluginDataPath(fbPath, "capabilityVersion"));
    }
    const resolvedFallback = resolveCapabilityMode({
      req,
      reqPath: path,
      binding,
      namedAssignments,
      offering: fbOffering,
      version: fallback.capabilityVersion!,
      status: "fallback",
      fallbackMode: fallback.mode,
      allowMissingResource: false,
      accessErrorPath: roomPluginDataPath(fbPath, "capability")
    });
    if (resolvedFallback === null) fail("unsupported_capability", roomPluginDataPath(fbPath, "capability"));
    commitActiveCapability(resolvedFallback);
  }

  return Object.freeze({
    capabilities: Object.freeze(selected),
    byName: Object.freeze(byName),
    enabledCapabilities: Object.freeze([...enabledSet]),
    activeFallbackModes: Object.freeze([...fallbackModesSet])
  });
}

/** Checks that a negotiated capability binding exists, is active, and authorizes the requested access level. */
export function assertRoomPluginV2CapabilityAccess(
  selection: RoomPluginV2CapabilitySelection,
  requirementName: string,
  requiredAccess: RoomPluginV2CapabilityAccess
): RoomPluginV2SelectedCapability {
  validateRoomPluginLogicalName(requirementName, "$.name");
  validateAccessValue(requiredAccess, "$.access");
  if (!Object.hasOwn(selection.byName, requirementName)) {
    fail("unsupported_capability", roomPluginDataPath("$.capabilities", requirementName));
  }
  const entry = selection.byName[requirementName]!;
  if (entry.capability === null) {
    fail("unsupported_capability", roomPluginDataPath("$.capabilities", requirementName));
  }
  if (requiredAccess === "write" && entry.access !== "write") {
    fail("write_not_allowed", roomPluginDataPath("$.capabilities", requirementName));
  }
  return entry;
}

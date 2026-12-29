import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, ROOM_PLUGIN_V2_SDK_API_VERSION, parseRoomPluginJson, validateRoomPluginCapabilities, validateRoomPluginData,
  ROOM_PLUGIN_V2_CAPABILITY_SPECS, ROOM_PLUGIN_V2_LIMITS, validateRoomPluginLogicalName, type RoomPluginV2HostCapability,
  isPluginPublicUrl, validateRoomPluginDataSchema, validateRoomPluginSha256, type RoomPluginBinding, type RoomPluginConfig } from "@vrata/room-plugin-sdk";
import { RoomPluginRuntimeError } from "./runtime-errors.js";
import { isSceneEffectId, type SceneBundleIntegrity, type SceneResource } from "@vrata/shared-types";

type SceneAssignment = { logicalName: string; hostResource: string; protocolVersion: number } & (
  | { capability: "input.scene"; access: "read" }
  | { capability: "motion.bind"; access: "write"; property: "pose" }
  | { capability: "view.scene"; access: "write"; property: keyof SceneResource["properties"] }
);
export interface SceneGrant extends SceneBundleIntegrity { resources: readonly SceneAssignment[] }

export { ROOM_PLUGIN_RUNTIME_CONFIG_BYTES };
export interface RoomPluginRuntimeBinding extends RoomPluginBinding {
  packageId: string; contentUrl: string;
  client?: Readonly<{ clientSha256: string; clientPartSha256: string; ui?: readonly UiCapability[]; scene?: SceneGrant;
    publicInputs?: readonly PublicInput[]; shared?: readonly SharedGrant[]; externalReadOnly?: true }>;
}
export interface SharedGrant { name: string; commands: readonly string[]; motion?: string }

function parseShared(raw: unknown): readonly SharedGrant[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > ROOM_PLUGIN_V2_LIMITS.channels) invalid();
  const grants = raw.map(item => {
    const ref = record(item);
    const motion = Object.hasOwn(ref, "motion") ? validateRoomPluginLogicalName(ref.motion) : undefined;
    fields(ref, motion ? ["name", "commands", "motion"] : ["name", "commands"]);
    if (!Array.isArray(ref.commands) || ref.commands.length > ROOM_PLUGIN_V2_LIMITS.messageDefinitions) invalid();
    const commands = ref.commands.map(name => validateRoomPluginLogicalName(name)).sort();
    if (new Set(commands).size !== commands.length) invalid();
    return Object.freeze({ name: validateRoomPluginLogicalName(ref.name), commands: Object.freeze(commands), ...(motion ? { motion } : {}) });
  });
  if (new Set(grants.map(ref => ref.name)).size !== grants.length) invalid();
  return Object.freeze(grants.sort((a, b) => a.name < b.name ? -1 : 1));
}
type UiCapability = "view.ui" | "input.ui" | "view.series";
export type PublicInput = ReturnType<typeof parsePublicInput>;

export function publicTarget(raw: unknown, server = false) {
  const { catalogId, protocolVersion, targetFingerprint } = record(raw);
  if (typeof catalogId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(catalogId)
    || /^(?:https?|wss?|ftp|file|data):/i.test(catalogId) || typeof protocolVersion !== "number"
    || (server ? !Number.isSafeInteger(protocolVersion) || protocolVersion < 1
      : !ROOM_PLUGIN_V2_CAPABILITY_SPECS["data.public.read"].supportedVersions.includes(protocolVersion))) invalid();
  return { catalogId, protocolVersion, targetFingerprint: validateRoomPluginSha256(targetFingerprint) };
}
function parsePublicInput(raw: unknown) {
  const ref = record(raw);
  fields(ref, ["catalogId", "protocolVersion", "targetFingerprint", "logicalName", "url", "periodMs", "maxBytes", "schema"]);
  const { url } = ref, periodMs = counter(ref.periodMs), maxBytes = counter(ref.maxBytes);
  if (!isPluginPublicUrl(url) || periodMs < ROOM_PLUGIN_LIMITS.timerMinIntervalMs || periodMs > 0x7fffffff
    || !maxBytes || maxBytes > ROOM_PLUGIN_V2_LIMITS.messageBytes) invalid();
  return Object.freeze({ ...publicTarget(ref), logicalName: validateRoomPluginLogicalName(ref.logicalName),
    url, periodMs, maxBytes, schema: validateRoomPluginDataSchema(ref.schema) });
}
export function localOfferings(binding: RoomPluginRuntimeBinding) {
  const offerings: RoomPluginV2HostCapability[] = (binding.client?.ui ?? []).map(capability => {
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
    return { capability, versions: spec.supportedVersions, access: spec.access };
  });
  for (const capability of ["view.scene", "input.scene", "motion.bind"] as const) {
    const resources = binding.client?.scene?.resources.filter(item => item.capability === capability);
    if (!resources?.length) continue;
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
    offerings.push({ capability, versions: spec.supportedVersions, access: spec.access,
      resources: resources.map(({ logicalName: name, access, protocolVersion }) => ({ name, access, protocolVersion })) });
  }
  const inputs = binding.client?.publicInputs;
  if (inputs?.length) {
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS["data.public.read"];
    offerings.push({ capability: "data.public.read", versions: spec.supportedVersions, access: spec.access,
      resources: inputs.map(({ logicalName: name, protocolVersion }) => ({ name, protocolVersion, access: spec.access })) });
  }
  if (binding.client?.shared) {
    // A viewer can have no commands on a writable installation.
    const source = binding.client.scene?.resources.some(ref => ref.capability === "motion.bind") ? "motion.stream.read" : "room.execute";
    for (const capability of ["shared.snapshot.read", "shared.command.send", source] as const) {
      if (capability === "shared.command.send" && binding.client.externalReadOnly) continue;
      const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
      offerings.push({ capability, versions: spec.supportedVersions, access: spec.access });
    }
  }
  return offerings;
}

function parseScene(raw: unknown): SceneGrant {
  const scene = record(raw);
  fields(scene, ["manifestSha256", "assetSha256", "resources"]);
  if (!Array.isArray(scene.resources) || !scene.resources.length || scene.resources.length > ROOM_PLUGIN_V2_LIMITS.capabilities) invalid();
  const names = new Set<string>();
  const resources = scene.resources.map(item => {
    const ref = record(item);
    const write = ref.capability === "view.scene" || ref.capability === "motion.bind";
    fields(ref, ["logicalName", "hostResource", "protocolVersion", "access", "capability", ...(write ? ["property"] : [])]);
    const name = validateRoomPluginLogicalName(ref.logicalName);
    if (names.has(name) || typeof ref.hostResource !== "string" || !ref.hostResource.startsWith("node:")
      || !isSceneEffectId(ref.hostResource.slice(5))) invalid();
    names.add(name);
    if (ref.capability !== "view.scene" && ref.capability !== "input.scene" && ref.capability !== "motion.bind") invalid();
    if (ref.capability === "motion.bind" && ref.property !== "pose") invalid();
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[ref.capability];
    if (ref.access !== spec.access || !spec.supportedVersions.includes(counter(ref.protocolVersion))
      || (write && typeof ref.property !== "string")) invalid();
    // The loaded scene validates the exact property and its units before init.
    const assignment = { logicalName: name, hostResource: ref.hostResource, protocolVersion: counter(ref.protocolVersion),
      capability: ref.capability, access: ref.access, ...(write ? { property: ref.property } : {}) };
    return Object.freeze(assignment) as SceneAssignment;
  });
  // Lease identity depends on assignments, not their serialization order.
  resources.sort((a, b) => a.logicalName < b.logicalName ? -1 : a.logicalName > b.logicalName ? 1 : 0);
  return Object.freeze({ manifestSha256: validateRoomPluginSha256(scene.manifestSha256),
    assetSha256: validateRoomPluginSha256(scene.assetSha256), resources: Object.freeze(resources) });
}
export interface RoomPluginRuntimeSnapshot {
  schemaVersion: 1 | 2; sdkApiVersion: 1 | 2; revision: number; leaseExpiresAtMs: number;
  /** Upper bound from the authenticated HTTP Date header, never from JSON. */
  readonly serverTimeUpperMs?: number;
  bindings: readonly RoomPluginRuntimeBinding[];
  unavailable?: readonly string[];
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function invalid(): never { throw new RoomPluginRuntimeError("invalid-runtime-config"); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, names: string[]): void {
  if (Object.keys(value).length !== names.length || names.some(name => !Object.hasOwn(value, name))) invalid();
}
function counter(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}
export function roomPluginContentPath(roomId: string, packageId: string): string {
  return `/api/rooms/${encodeURIComponent(roomId)}/plugins/packages/${encodeURIComponent(packageId)}/content`;
}
export function roomPluginClientPath(roomId: string, packageId: string, bindingId: string, generation: number): string {
  return `${roomPluginContentPath(roomId, packageId)}?schemaVersion=2&bindingId=${encodeURIComponent(bindingId)}&generation=${generation}`;
}

/** Host-only DTO. Never pass the native binding identity or URL into the VM. */
export function parseRoomPluginRuntimeSnapshot(bytes: string | Uint8Array, roomId: string): RoomPluginRuntimeSnapshot {
  try {
    const root = record(parseRoomPluginJson(bytes, { maxBytes: ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth }));
    const { schemaVersion, sdkApiVersion } = root;
    if (schemaVersion === undefined) invalid();
    if (schemaVersion !== 1 && schemaVersion !== 2) throw new RoomPluginRuntimeError("unsupported-version");
    if (sdkApiVersion === undefined) invalid();
    if ((sdkApiVersion !== 1 && sdkApiVersion !== ROOM_PLUGIN_V2_SDK_API_VERSION)
      || schemaVersion !== sdkApiVersion) throw new RoomPluginRuntimeError("unsupported-version");
    fields(root, ["schemaVersion", "sdkApiVersion", "revision", "leaseExpiresAtMs", "bindings"]);
    const revision = counter(root.revision), leaseExpiresAtMs = counter(root.leaseExpiresAtMs);
    if (!leaseExpiresAtMs || !Array.isArray(root.bindings) || root.bindings.length > ROOM_PLUGIN_LIMITS.enabledPluginsPerRoom) invalid();
    const bindingIds = new Set<string>(), pluginIds = new Set<string>(), packageIds = new Set<string>();
    const unavailable: string[] = [], bindings: RoomPluginRuntimeBinding[] = [];
    for (const input of root.bindings) {
      const value = record(input);
      const format = schemaVersion === 1 ? 1 : value.schemaVersion;
      const identity = ["bindingId", "packageId", "pluginId", "version", "artifactSha256", "generation", "bindingRevision"];
      if (schemaVersion === 2) identity.push("schemaVersion");
      if (typeof value.bindingId !== "string" || !uuid.test(value.bindingId) || bindingIds.has(value.bindingId)
        || typeof value.packageId !== "string" || !uuid.test(value.packageId) || packageIds.has(value.packageId)
        || typeof value.pluginId !== "string" || value.pluginId.length > 64 || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(value.pluginId) || pluginIds.has(value.pluginId)
        || typeof value.version !== "string" || value.version.length > 32 || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value.version)) invalid();
      const generation = counter(value.generation), bindingRevision = counter(value.bindingRevision);
      if (bindingRevision > revision) invalid();
      const artifactSha256 = validateRoomPluginSha256(value.artifactSha256);
      bindingIds.add(value.bindingId); packageIds.add(value.packageId); pluginIds.add(value.pluginId);
      if ((format !== 1 && format !== 2) || (format === 2 && value.available === false)) {
        if (counter(format) < 2) invalid();
        if (format === 2) fields(value, [...identity, "available"]);
        unavailable.push(value.pluginId);
        continue;
      }
      const delivery = format === 2 ? ["available", "clientSha256", "clientPartSha256"] : ["enabled"];
      let ui: readonly UiCapability[] | undefined;
      if (format === 2 && Object.hasOwn(value, "ui")) {
        delivery.push("ui");
        if (!Array.isArray(value.ui) || value.ui.some(id => id !== "view.ui" && id !== "input.ui" && id !== "view.series")
          || new Set(value.ui).size !== value.ui.length) invalid();
        ui = Object.freeze([...value.ui].sort());
      }
      const scene = format === 2 && Object.hasOwn(value, "scene") ? parseScene(value.scene) : undefined;
      const shared = format === 2 && Object.hasOwn(value, "shared") ? parseShared(value.shared) : undefined;
      if (shared) delivery.push("shared");
      if (shared && Object.hasOwn(value, "externalReadOnly")) {
        if (value.externalReadOnly !== true || shared.some(ref => ref.commands.length)) invalid();
        delivery.push("externalReadOnly");
      }
      let publicInputs: readonly PublicInput[] | undefined;
      if (format === 2 && Object.hasOwn(value, "publicInputs")) {
        delivery.push("publicInputs");
        const refs = value.publicInputs;
        if (!Array.isArray(refs) || !refs.length || refs.length > ROOM_PLUGIN_V2_LIMITS.capabilities) invalid();
        publicInputs = Object.freeze(refs.map(parsePublicInput).sort((a, b) => a.logicalName < b.logicalName ? -1 : 1));
        if (new Set(publicInputs.map(ref => ref.logicalName)).size !== refs.length) invalid();
      }
      if (scene) delivery.push("scene");
      fields(value, [...identity, ...delivery, "config", "approvedCapabilities", "contentUrl"]);
      const contentUrl = format === 2 ? roomPluginClientPath(roomId, value.packageId, value.bindingId, generation)
        : roomPluginContentPath(roomId, value.packageId);
      if (value.contentUrl !== contentUrl || (format === 2 ? value.available !== true : value.enabled !== true)) invalid();
      const approvedCapabilities = validateRoomPluginCapabilities(value.approvedCapabilities);
      if (format === 2 && (!generation || !bindingRevision || approvedCapabilities.length)) invalid();
      const config = record(validateRoomPluginData(value.config, { maxBytes: ROOM_PLUGIN_LIMITS.configBytes }));
      if (Object.keys(config).length > ROOM_PLUGIN_LIMITS.configFields
        || Object.values(config).some(item => !["string", "number", "boolean"].includes(typeof item))) invalid();
      bindings.push(Object.freeze({ bindingId: value.bindingId, packageId: value.packageId, pluginId: value.pluginId,
        version: value.version, artifactSha256, enabled: true, generation, bindingRevision, config: config as RoomPluginConfig,
        approvedCapabilities, contentUrl, ...(format === 2 ? { client: Object.freeze({
          clientSha256: validateRoomPluginSha256(value.clientSha256), clientPartSha256: validateRoomPluginSha256(value.clientPartSha256),
          ...(value.externalReadOnly === true ? { externalReadOnly: true as const } : {}),
          ...(publicInputs ? { publicInputs } : {}), ...(ui ? { ui } : {}), ...(scene ? { scene } : {}), ...(shared ? { shared } : {})
        }) } : {}) }));
    }
    return Object.freeze({ schemaVersion, sdkApiVersion, revision, leaseExpiresAtMs, bindings: Object.freeze(bindings),
      ...(unavailable.length ? { unavailable: Object.freeze(unavailable) } : {}) });
  } catch (error) {
    if (error instanceof RoomPluginRuntimeError) throw error;
    invalid();
  }
}

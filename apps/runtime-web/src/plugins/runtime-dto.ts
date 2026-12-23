import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_SDK_API_VERSION, parseRoomPluginJson, validateRoomPluginCapabilities, validateRoomPluginData,
  ROOM_PLUGIN_V2_CAPABILITY_SPECS,
  validateRoomPluginSha256, type RoomPluginBinding, type RoomPluginConfig } from "@vrata/room-plugin-sdk";
import { RoomPluginRuntimeError } from "./runtime-errors.js";

export const ROOM_PLUGIN_RUNTIME_CONFIG_BYTES = 64 * 1024;
export interface RoomPluginRuntimeBinding extends RoomPluginBinding {
  packageId: string; contentUrl: string;
  client?: Readonly<{ clientSha256: string; clientPartSha256: string; ui?: readonly UiCapability[] }>;
}
type UiCapability = "view.ui" | "input.ui";
export function uiOfferings(binding: RoomPluginRuntimeBinding) {
  return (binding.client?.ui ?? []).map(capability => {
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
    return { capability, versions: spec.supportedVersions, access: spec.access };
  });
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
    const root = record(parseRoomPluginJson(bytes, { maxBytes: ROOM_PLUGIN_RUNTIME_CONFIG_BYTES }));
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
        if (!Array.isArray(value.ui) || value.ui.some(id => id !== "view.ui" && id !== "input.ui")
          || new Set(value.ui).size !== value.ui.length) invalid();
        ui = Object.freeze([...value.ui].sort());
      }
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
          ...(ui ? { ui } : {})
        }) } : {}) }));
    }
    return Object.freeze({ schemaVersion, sdkApiVersion, revision, leaseExpiresAtMs, bindings: Object.freeze(bindings),
      ...(unavailable.length ? { unavailable: Object.freeze(unavailable) } : {}) });
  } catch (error) {
    if (error instanceof RoomPluginRuntimeError) throw error;
    invalid();
  }
}

import { ROOM_PLUGIN_V2_CAPABILITY_SPECS, selectRoomPluginV2Capabilities } from "./capabilities.js";
import type { RoomPluginV2Manifest } from "./contracts.js";
import { fail } from "./errors.js";

export const LOCAL_PLUGIN_CAPABILITIES = ["input.ui", "view.ui", "input.scene", "view.scene"] as const;
export const ROOM_PLUGIN_SOCKET_VERSION = 1;
export const ROOM_PLUGIN_SHARED_ACCEPT = "application/json; profile=vrata-shared-v1";
/** Complete runtime list including grants, scene assignments and resolved public inputs. */
export const ROOM_PLUGIN_RUNTIME_CONFIG_BYTES = 64 * 1024;
export const ROOM_PLUGIN_EXECUTION_PATH = "/api/internal/plugins/room-execution";
export const ROOM_PLUGIN_EXECUTION_CAPABILITIES = [...LOCAL_PLUGIN_CAPABILITIES,
  "shared.snapshot.read", "shared.command.send", "room.execute"] as const;
/** Additional offers are covered by the selected capabilities in the approved descriptor. */
export function localPluginCapabilities(publicInputs: boolean) {
  const outputs = [...LOCAL_PLUGIN_CAPABILITIES, "view.series"] as const;
  return publicInputs ? [...outputs, "data.public.read" as const] : outputs;
}
/** Exact canonical DNS endpoint shared by the operator catalog and the browser host. */
export function isPluginPublicUrl(url: unknown): url is string {
  if (typeof url !== "string" || !URL.canParse(url)) return false;
  const address = new URL(url);
  return address.protocol === "https:" && address.href === url && !address.username && !address.password && !/[?#]/.test(url)
    && address.port !== "0" && address.hostname.length <= 253 && /^[a-z0-9.-]+$/.test(address.hostname)
    && address.hostname.includes(".") && !/(?:\.localhost|\.local|\.\d+)$/.test(address.hostname)
    && address.hostname.split(".").every(label => label && !label.startsWith("-") && !label.endsWith("-") && label.length <= 63);
}
export interface LocalPluginTarget {
  capability: "input.scene" | "view.scene";
  hostResource: string;
  property?: string;
}
export interface LocalPluginPolicy {
  roomPolicyFingerprint?: string;
  roles: readonly string[];
  targets: readonly LocalPluginTarget[];
  /** Assignment indices continue after scene targets. No network coordinates in author metadata. */
  publicTargets?: readonly { catalogId: string; protocolVersion: number; targetFingerprint: string }[];
  scene: { version: string; contentHash: string } | null;
  policyFingerprint: string;
}
export interface LocalPluginChoice {
  channels?: readonly { name: string; readRoles: readonly string[]; operationRoles: Readonly<Record<string, readonly string[]>> }[];
  readRoles: readonly string[];
  assignments: Readonly<Record<string, number>>;
}

/** The panel and the authority independently resolve the same choices. Indices only
 * name entries in the current inventory; consent covers the resolved identities. */
export function localPluginDescriptor(manifest: RoomPluginV2Manifest, policy: LocalPluginPolicy, choice: LocalPluginChoice) {
  const room = !!manifest.channels?.length;
  if (room !== !!manifest.roomSha256 || room !== !!choice.channels ||
      (room && (!policy.roomPolicyFingerprint || choice.channels?.length !== manifest.channels?.length))) fail("unsupported_capability");
  const readRoles = policy.roles.filter(role => choice.readRoles.includes(role));
  if (!readRoles.length || readRoles.length !== choice.readRoles.length) fail("invalid_data");
  const channels = (manifest.channels ?? []).map(channel => {
    const grant = choice.channels?.find(ref => ref.name === channel.name);
    if (!grant || channel.owner !== "room") fail("unsupported_capability");
    const readers = readRoles.filter(role => grant.readRoles.includes(role));
    if (!readers.length || readers.length !== grant.readRoles.length ||
        Object.keys(grant.operationRoles).length !== channel.commands.length) fail("invalid_data");
    const operationRoles = Object.fromEntries(channel.commands.map(({ name }) => {
      if (!Object.hasOwn(grant.operationRoles, name)) fail("invalid_data");
      const writers = readers.filter(role => grant.operationRoles[name].includes(role));
      if (writers.length !== grant.operationRoles[name].length) fail("invalid_data");
      return [name, writers];
    }));
    return { name: channel.name, owner: channel.owner, stateVersion: channel.stateVersion,
      snapshotSchemaVersion: channel.publicSnapshot.schemaVersion, permissions: { readRoles: readers, operationRoles } };
  });
  if (room && readRoles.some(role => !channels.some(c => c.permissions.readRoles.includes(role)))) fail("invalid_data");
  const catalogRefs = (manifest.capabilities ?? []).flatMap(req => {
    if (!Object.hasOwn(choice.assignments, req.name)) return [];
    const index = choice.assignments[req.name];
    if (!Number.isSafeInteger(index) || index < 0) fail("invalid_data");
    if (index < policy.targets.length) return [];
    const target = policy.publicTargets?.[index - policy.targets.length];
    if (!target) fail("invalid_data");
    return [{ ...target, logicalName: req.name, kind: "public-data" as const, access: "read" as const }];
  });
  const resources = (manifest.capabilities ?? []).flatMap(req => {
    if (!Object.hasOwn(choice.assignments, req.name)) return [];
    const index = choice.assignments[req.name];
    if (index >= policy.targets.length) return [];
    const target = policy.targets[index];
    if (!Number.isSafeInteger(index) || !target || !policy.scene) fail("invalid_data");
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[target.capability];
    const protocolVersion = req.capability === target.capability && spec.supportedVersions.includes(req.version)
      ? req.version : req.fallback?.capability === target.capability ? req.fallback.capabilityVersion : undefined;
    if (!protocolVersion || !spec.supportedVersions.includes(protocolVersion)) fail("unsupported_version");
    return [{ ...target, logicalName: req.name, access: spec.access, protocolVersion }];
  });
  if (resources.length + catalogRefs.length !== Object.keys(choice.assignments).length) fail("invalid_data");
  const assignments = [...resources, ...catalogRefs.map(ref => ({ ...ref, capability: "data.public.read" as const }))];
  const capabilities = room ? ROOM_PLUGIN_EXECUTION_CAPABILITIES : localPluginCapabilities(catalogRefs.length > 0);
  const offers = capabilities.map(capability => {
    const spec = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
    return { capability, versions: spec.supportedVersions, access: spec.access,
      resources: assignments.filter(ref => ref.capability === capability).map(ref => ({
        name: ref.logicalName, access: ref.access, protocolVersion: ref.protocolVersion
      })) };
  });
  const selection = selectRoomPluginV2Capabilities(manifest.capabilities ?? [], offers);
  if (room && (!selection.enabledCapabilities.includes("room.execute") ||
    !selection.enabledCapabilities.includes("shared.snapshot.read") ||
    (channels.some(c => Object.values(c.permissions.operationRoles).some(roles => roles.length)) &&
      !selection.enabledCapabilities.includes("shared.command.send")))) fail("unsupported_capability");
  if (catalogRefs.some(ref => selection.byName[ref.logicalName]?.capability !== "data.public.read")) fail("invalid_data");
  // The host dispatches UI input only from controls in a granted panel.
  if (selection.enabledCapabilities.includes("input.ui") && !selection.enabledCapabilities.includes("view.ui")) {
    fail("unsupported_capability");
  }
  const writes = new Set<string>();
  for (const ref of resources) {
    const key = JSON.stringify([ref.hostResource, ref.property]);
    if (selection.byName[ref.logicalName]?.capability !== ref.capability || (ref.access === "write" && writes.has(key))) fail("invalid_data");
    if (ref.access === "write") writes.add(key);
  }
  const operationRoles = Object.fromEntries(channels.map(c => [c.name, c.permissions.operationRoles]));
  return { descriptorVersion: 2 as const, readRoles, operationRoles, owner: room ? "room" as const : "client" as const,
    stateVersion: Math.max(0, ...channels.map(c => c.stateVersion)), channels, catalogRefs, resources, scene: resources.length ? policy.scene : null,
    policyFingerprint: room ? policy.roomPolicyFingerprint! : policy.policyFingerprint,
    capabilities: selection.enabledCapabilities, fallbackModes: selection.activeFallbackModes };
}

export function canonicalPluginDescriptor(descriptor: object): string {
  return JSON.stringify(descriptor, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

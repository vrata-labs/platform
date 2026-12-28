import { ROOM_PLUGIN_V2_CAPABILITY_SPECS, selectRoomPluginV2Capabilities } from "./capabilities.js";
import type { RoomPluginV2Manifest } from "./contracts.js";
import { fail } from "./errors.js";

export const LOCAL_PLUGIN_CAPABILITIES = ["input.ui", "view.ui", "input.scene", "view.scene"] as const;
export const ROOM_PLUGIN_SOCKET_VERSION = 1;
export const ROOM_PLUGIN_SHARED_ACCEPT = "application/json; profile=vrata-shared-v1";
export const ROOM_PLUGIN_EXTERNAL_ACCEPT = "application/json; profile=vrata-shared-v2";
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
  capability: "input.scene" | "view.scene" | "motion.bind";
  hostResource: string;
  property?: string;
}
interface ServerTarget {
  catalogId: string; protocolVersion: number; targetFingerprint: string;
  methods: readonly string[]; recovery?: boolean; motion?: boolean;
}
export interface LocalPluginPolicy {
  serverTargets?: readonly ServerTarget[];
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

function channelPermissions(channel: NonNullable<RoomPluginV2Manifest["channels"]>[number],
  grant: NonNullable<LocalPluginChoice["channels"]>[number], readRoles: string[]) {
  const readers = readRoles.filter(role => grant.readRoles.includes(role));
  if (!readers.length || readers.length !== grant.readRoles.length ||
      Object.keys(grant.operationRoles).length !== channel.commands.length) fail("invalid_data");
  const operationRoles = Object.fromEntries(channel.commands.map(({ name }) => {
    if (!Object.hasOwn(grant.operationRoles, name)) fail("invalid_data");
    const writers = readers.filter(role => grant.operationRoles[name].includes(role));
    if (writers.length !== grant.operationRoles[name].length) fail("invalid_data");
    // Existing external approvals hash the submitted order; room approvals use policy order.
    return [name, channel.owner === "external" ? [...grant.operationRoles[name]] : writers];
  }));
  return { readRoles: readers, operationRoles };
}

/** The panel and the authority independently resolve the same choices. Indices only
 * name entries in the current inventory; consent covers the resolved identities. */
export function localPluginDescriptor(manifest: RoomPluginV2Manifest, policy: LocalPluginPolicy, choice: LocalPluginChoice) {
  if (manifest.channels?.some(c => c.owner === "external")) return externalDescriptor(manifest, policy, choice);
  const room = !!manifest.channels?.length;
  if (room !== !!manifest.roomSha256 || room !== !!choice.channels ||
      (room && (!policy.roomPolicyFingerprint || choice.channels?.length !== manifest.channels?.length))) fail("unsupported_capability");
  const readRoles = policy.roles.filter(role => choice.readRoles.includes(role));
  if (!readRoles.length || readRoles.length !== choice.readRoles.length) fail("invalid_data");
  const channels = (manifest.channels ?? []).map(channel => {
    const grant = choice.channels?.find(ref => ref.name === channel.name);
    if (!grant || channel.owner !== "room") fail("unsupported_capability");
    return { name: channel.name, owner: channel.owner, stateVersion: channel.stateVersion,
      snapshotSchemaVersion: channel.publicSnapshot.schemaVersion, permissions: channelPermissions(channel, grant, readRoles) };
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
  const resources = sceneAssignments(manifest, policy, choice);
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

function sceneAssignments(manifest: RoomPluginV2Manifest, policy: LocalPluginPolicy, choice: LocalPluginChoice) {
  return (manifest.capabilities ?? []).flatMap(req => {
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
}

// A moving channel must declare a required stream. Every optional stream
// needs its own resource, even when no channel has that name.
export function channelRequirements(manifest: RoomPluginV2Manifest, moving?: ReadonlySet<string>) {
  const requirements = manifest.capabilities ?? [];
  if (moving) {
    const declared = requirements.filter(req => req.capability === "motion.stream.read" && req.required);
    if (declared.length !== moving.size || declared.some(req => !moving.has(req.name))) invalid();
  }
  return requirements.map(req => req.capability === "motion.stream.read" && !req.required
    ? { ...req, resource: req.resource ?? req.name } : req);
}

const offers = (["input.ui", "view.ui", "view.scene", "shared.snapshot.read", "motion.stream.read", "motion.bind", "shared.command.send"] as const).map(capability => {
  const { supportedVersions: versions, access } = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
  return { capability, versions, access };
});
export function externalCapabilities(writes: boolean, motion: boolean) {
  return offers.filter(c => (writes || c.capability !== "shared.command.send") &&
    (motion ? c.capability !== "view.scene" : c.capability !== "motion.stream.read" && c.capability !== "motion.bind"));
}

function invalid(): never { fail("invalid_data"); }

// Server assignments follow scene and public targets in the installer inventory.
function externalDescriptor(manifest: RoomPluginV2Manifest, policy: LocalPluginPolicy, choice: LocalPluginChoice) {
  const { channels, roomSha256 } = manifest;
  if (!policy.roomPolicyFingerprint || roomSha256 || !channels?.length || choice.channels?.length !== channels.length) invalid();
  const writes = choice.channels.some(c => Object.values(c.operationRoles).some(roles => roles.length));

  const targetFor = (connection: string) => policy.serverTargets?.[choice.assignments[connection] - policy.targets.length
    - (policy.publicTargets?.length ?? 0)];
  const moving = new Set(channels.filter(c => c.owner === "external" && targetFor(c.connection)?.motion)
    .map(c => c.name));
  const resources = sceneAssignments(manifest, policy, choice);
  const host = externalCapabilities(writes, moving.size > 0).map(offer => ({ ...offer,
    resources: resources.filter(ref => ref.capability === offer.capability).map(ref => ({
      name: ref.logicalName, access: ref.access, protocolVersion: ref.protocolVersion })) }));
  const selection = selectRoomPluginV2Capabilities(channelRequirements(manifest, moving), host);
  // A motion.bind resource names its source stream. The installer chooses the physical node.
  const bound = new Set<string>();
  for (const ref of resources) {
    const active = selection.byName[ref.logicalName];
    if (active?.capability !== ref.capability || active.status !== "enabled") invalid();
    // Snapshot-driven clients may animate clips, never write stream poses.
    if (ref.capability === "view.scene" && ref.property === "clip" && !moving.size) continue;
    // A fallback has no stream assignment of its own.
    if (ref.capability !== "motion.bind") invalid();
    const stream = manifest.capabilities?.find(req => req.name === ref.logicalName)?.resource;
    if (!stream || !moving.has(stream) || bound.has(stream) || ref.property !== "pose") invalid();
    bound.add(stream);
  }
  if (resources.length && (bound.size !== moving.size || new Set(resources.map(ref => ref.hostResource)).size !== resources.length)) invalid();
  const capabilities = selection.enabledCapabilities;
  const streams = selection.capabilities.filter(c => c.capability === "motion.stream.read");
  // The reader and room require an explicit stream contract for each moving channel.
  if (streams.some(c => !moving.has(c.name) || c.status !== "enabled")) invalid();
  if (writes !== capabilities.includes("shared.command.send")) invalid();
  if (!capabilities.includes("shared.snapshot.read") || (capabilities.includes("input.ui") && !capabilities.includes("view.ui"))) invalid();
  const readRoles = policy.roles.filter(role => choice.readRoles.includes(role));
  if (!readRoles.length || readRoles.length !== choice.readRoles.length) invalid();
  const refs = new Map<string, Pick<ServerTarget, "catalogId" | "protocolVersion" | "targetFingerprint"> & { logicalName: string; kind: "external-api"; access: "read" | "write" }>();
  let writer: string | undefined;
  const resolved = channels.map(channel => {
    const grant = choice.channels!.find(item => item.name === channel.name);
    if (!grant || channel.owner !== "external" || !Object.hasOwn(choice.assignments, channel.connection)) invalid();
    const target = targetFor(channel.connection);
    if (!target?.methods.includes("GET") || channel.protocolVersion !== target.protocolVersion) invalid();
    const permissions = channelPermissions(channel, grant, readRoles);
    const writable = Object.values(permissions.operationRoles).some(roles => roles.length);
    // The owner fences the entire binding and reports outstanding keys across its channels.
    if (writable) {
      if (!target.recovery || !target.methods.includes("POST") || (writer && writer !== target.catalogId)) invalid();
      writer = target.catalogId;
    }
    const { catalogId, protocolVersion, targetFingerprint } = target;
    refs.set(channel.connection, { logicalName: channel.connection, kind: "external-api",
      access: writable ? "write" : refs.get(channel.connection)?.access ?? "read",
      catalogId, protocolVersion, targetFingerprint });
    return { name: channel.name, owner: channel.owner, stateVersion: channel.stateVersion, catalogRef: channel.connection,
      protocolVersion, snapshotSchemaVersion: channel.publicSnapshot.schemaVersion,
      permissions };
  });
  if (resources.length + refs.size !== Object.keys(choice.assignments).length || readRoles.some(role =>
    !resolved.some(c => c.permissions.readRoles.includes(role)))) invalid();
  return { descriptorVersion: 2 as const, readRoles, operationRoles: Object.fromEntries(resolved.map(c => [c.name, c.permissions.operationRoles])),
    capabilities, fallbackModes: selection.activeFallbackModes, owner: "external" as const, channels: resolved,
    stateVersion: Math.max(...resolved.map(c => c.stateVersion)), scene: resources.length ? policy.scene : null, resources,
    catalogRefs: [...refs.values()], policyFingerprint: policy.roomPolicyFingerprint };
}

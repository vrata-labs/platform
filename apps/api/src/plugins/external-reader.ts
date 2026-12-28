import { ROOM_PLUGIN_V2_CAPABILITY_SPECS, selectRoomPluginV2Capabilities, validateRoomPluginLogicalName, validateRoomPluginV2Message,
  type LocalPluginChoice, type LocalPluginPolicy, type RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { RoomPluginStorageError, type RoomPluginBindingCatalogRef } from "./contracts.js";
import { serverConnections, type MotionPolicy } from "./server-connections.js";
import { channelRequirements } from "./format.js";

const offers = (["input.ui", "view.ui", "shared.snapshot.read", "motion.stream.read", "shared.command.send"] as const).map(capability => {
  const { supportedVersions: versions, access } = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
  return { capability, versions, access };
});
export function externalCapabilities(writes: boolean, motion: boolean) {
  return offers.filter(c => (writes || c.capability !== "shared.command.send") && (motion || c.capability !== "motion.stream.read"));
}

function invalid(): never { throw new RoomPluginStorageError("plugin_invalid_binding"); }

// Server assignments follow scene and public targets in the installer inventory.
export function externalDescriptor(manifest: RoomPluginV2Manifest, policy: LocalPluginPolicy, choice: LocalPluginChoice) {
  const { channels, roomSha256 } = manifest;
  if (!policy.roomPolicyFingerprint || roomSha256 || !channels?.length || choice.channels?.length !== channels.length) invalid();
  const writes = choice.channels.some(c => Object.values(c.operationRoles).some(roles => roles.length));
  const catalog = serverConnections();
  const targetFor = (connection: string) => catalog.targets[choice.assignments[connection] - policy.targets.length
    - (policy.publicTargets?.length ?? 0)];
  const moving = new Set(channels.filter(c => c.owner === "external" && catalog.motionPolicy(targetFor(c.connection)?.catalogId))
    .map(c => c.name));
  const selection = selectRoomPluginV2Capabilities(channelRequirements(manifest, moving), externalCapabilities(writes, moving.size > 0));
  const capabilities = selection.enabledCapabilities;
  const streams = selection.capabilities.filter(c => c.capability === "motion.stream.read");
  // The reader and room require an explicit stream contract for each moving channel.
  if (streams.some(c => !moving.has(c.name) || c.status !== "enabled")) invalid();
  if (writes !== capabilities.includes("shared.command.send")) invalid();
  if (!capabilities.includes("shared.snapshot.read") || (capabilities.includes("input.ui") && !capabilities.includes("view.ui"))) invalid();
  const readRoles = policy.roles.filter(role => choice.readRoles.includes(role));
  if (!readRoles.length || readRoles.length !== choice.readRoles.length) invalid();
  const refs = new Map<string, RoomPluginBindingCatalogRef>();
  let writer: string | undefined;
  const resolved = channels.map(channel => {
    const grant = choice.channels!.find(item => item.name === channel.name);
    if (!grant || channel.owner !== "external" || !Object.hasOwn(choice.assignments, channel.connection)) invalid();
    const target = targetFor(channel.connection);
    if (!target?.methods.includes("GET") || channel.protocolVersion !== target.protocolVersion) invalid();
    const readers = readRoles.filter(role => grant.readRoles.includes(role));
    if (!readers.length || readers.length !== grant.readRoles.length || Object.keys(grant.operationRoles).length !== channel.commands.length
      || channel.commands.some(c => !Object.hasOwn(grant.operationRoles, c.name)
        || grant.operationRoles[c.name].some(role => !readers.includes(role)))) invalid();
    const commands = channel.commands.filter(c => grant.operationRoles[c.name].length);
    const writable = commands.length > 0;
    // The owner fences the entire binding and reports outstanding keys across its channels.
    if (writable) {
      if (!catalog.supportsChannelRecovery(target.catalogId, { ...channel, commands }, manifest.sdkApiVersion)
        || (writer && writer !== target.catalogId)) invalid();
      writer = target.catalogId;
    }
    const { catalogId, protocolVersion, targetFingerprint } = target;
    refs.set(channel.connection, { logicalName: channel.connection, kind: "external-api",
      access: writable ? "write" : refs.get(channel.connection)?.access ?? "read",
      catalogId, protocolVersion, targetFingerprint });
    return { name: channel.name, owner: channel.owner, stateVersion: channel.stateVersion, catalogRef: channel.connection,
      protocolVersion, snapshotSchemaVersion: channel.publicSnapshot.schemaVersion,
      permissions: { readRoles: readers, operationRoles: grant.operationRoles } };
  });
  if (refs.size !== Object.keys(choice.assignments).length || readRoles.some(role =>
    !resolved.some(c => c.permissions.readRoles.includes(role)))) invalid();
  return { descriptorVersion: 2, readRoles, operationRoles: Object.fromEntries(resolved.map(c => [c.name, c.permissions.operationRoles])),
    capabilities, fallbackModes: selection.activeFallbackModes, owner: "external", channels: resolved,
    stateVersion: Math.max(...resolved.map(c => c.stateVersion)), scene: null, resources: [],
    catalogRefs: [...refs.values()], policyFingerprint: policy.roomPolicyFingerprint };
}

export interface ExternalRead {
  ref: RoomPluginBindingCatalogRef;
  manifest: RoomPluginV2Manifest;
  scope: { tenantId: string; roomInstance: string; bindingId: string; generation: number; channel: string };
}

function vector(value: unknown, length: number): number[] {
  if (!Array.isArray(value) || value.length !== length || !value.every(Number.isFinite)) invalid();
  return value;
}

function pose(value: unknown, policy: MotionPolicy) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2
    || !("position" in value) || !("orientation" in value)) invalid();
  const [x, y, z] = vector(value.position, 3).map(v => v * policy.metresPerUnit);
  const [i, j, k, w] = vector(value.orientation, 4);
  // Scale first: even finite components can overflow or round a subnormal norm.
  const scale = Math.max(Math.abs(i), Math.abs(j), Math.abs(k), Math.abs(w));
  if (![x, y, z].every(Number.isFinite) || !scale) invalid();
  // Right-handed Z-up to Y-up: rotate both the vector and quaternion basis about X.
  const position = policy.upAxis === "Z" ? [x, z, -y] : [x, y, z];
  const rotation = policy.upAxis === "Z" ? [i, k, -j, w] : [i, j, k, w];
  const scaled = rotation.map(v => v / scale);
  const norm = Math.hypot(...scaled);
  return { position, orientation: scaled.map(v => v / norm) };
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readMotion(value: unknown, policy: MotionPolicy, manifest: RoomPluginV2Manifest, name: string) {
  const stream = manifest.capabilities?.find(c => c.name === name && c.required && c.capability === "motion.stream.read");
  if (!stream || !value || typeof value !== "object" || !("seriesId" in value)
    || !("referenceTimeMs" in value) || !("seqBoundary" in value)) invalid();
  const { seriesId, referenceTimeMs, seqBoundary } = value;
  validateRoomPluginLogicalName(seriesId, "$.seriesId");
  // Only room-state owns the clock used for freshness and socket delivery.
  if (!counter(referenceTimeMs) || !counter(seqBoundary)
    || Object.keys(value).length !== ("sample" in value ? 4 : 3)) invalid();
  const boundary = { seriesId, referenceTimeMs, seqBoundary, intervalMs: policy.intervalMs };
  if (!("sample" in value)) return boundary;
  const s = value.sample;
  if (!s || typeof s !== "object" || Object.keys(s).length !== 4 || !("seriesId" in s) || s.seriesId !== seriesId
    || !("seq" in s) || !counter(s.seq) || s.seq <= seqBoundary || !("payload" in s)
    || !("sampleTimeMs" in s) || !counter(s.sampleTimeMs) || s.sampleTimeMs < referenceTimeMs) invalid();
  return { ...boundary, measurement: { sdkApiVersion: manifest.sdkApiVersion, kind: "measurement", direction: "host->client",
    name, schemaVersion: stream.version, seriesId, seq: s.seq, sampleTimeMs: s.sampleTimeMs, payload: pose(s.payload, policy) } };
}

export async function readExternal({ ref, manifest, scope }: ExternalRead, signal: AbortSignal, catalog = serverConnections()) {
  const channel = manifest.channels?.find(c => c.name === scope.channel);
  if (channel?.owner !== "external" || channel.connection !== ref.logicalName
    || channel.protocolVersion !== ref.protocolVersion) invalid();
  const response = await catalog.call(ref, "GET", undefined, { signal, scope });
  if (!response || typeof response !== "object" || !("protocolVersion" in response) || !("stateVersion" in response)) invalid();
  const { protocolVersion, stateVersion, motion, ...snapshot } = response as Record<string, unknown>;
  if (protocolVersion !== ref.protocolVersion || stateVersion !== channel.stateVersion) invalid();
  const policy = catalog.motionPolicy(ref.catalogId);
  if (!policy && ("motion" in response || manifest.capabilities?.some(c =>
    c.required && c.capability === "motion.stream.read" && c.name === scope.channel))) invalid();
  const parsed = validateRoomPluginV2Message({ sdkApiVersion: manifest.sdkApiVersion,
    snapshots: [{ channel: channel.name, ...channel.publicSnapshot }] }, snapshot, { expectedDirection: "host->client" });
  if (parsed.kind !== "snapshot") invalid();
  return { snapshot: parsed, ...(policy ? { motion: readMotion(motion, policy, manifest, scope.channel) } : {}) };
}

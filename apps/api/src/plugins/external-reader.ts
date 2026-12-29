import { localPluginDescriptor, validateRoomPluginLogicalName, validateRoomPluginV2Message,
  type LocalPluginChoice, type LocalPluginPolicy, type RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { RoomPluginStorageError, type RoomPluginBindingCatalogRef } from "./contracts.js";
import { serverConnections, type MotionPolicy } from "./server-connections.js";

function invalid(): never { throw new RoomPluginStorageError("plugin_invalid_binding"); }

export function externalDescriptor(manifest: RoomPluginV2Manifest, policy: LocalPluginPolicy, choice: LocalPluginChoice): ReturnType<typeof localPluginDescriptor> {
  const catalog = serverConnections();
  const descriptor = localPluginDescriptor(manifest, { ...policy, serverTargets: catalog.targets }, choice);
  for (const channel of manifest.channels ?? []) {
    if (channel.owner !== "external") invalid();
    const roles = descriptor.operationRoles[channel.name];
    const commands = channel.commands.filter(c => roles[c.name].length);
    const target = descriptor.catalogRefs.find(ref => ref.logicalName === channel.connection);
    if (!target || (commands.length && !catalog.supportsChannelRecovery(target.catalogId,
      { ...channel, commands }, manifest.sdkApiVersion))) invalid();
  }
  return descriptor;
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

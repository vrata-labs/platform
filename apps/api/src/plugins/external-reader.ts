import { ROOM_PLUGIN_V2_CAPABILITY_SPECS, selectRoomPluginV2Capabilities, validateRoomPluginV2Message,
  type LocalPluginChoice, type LocalPluginPolicy, type RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { RoomPluginStorageError, type RoomPluginBindingCatalogRef } from "./contracts.js";
import { serverConnections } from "./server-connections.js";

export const readCapabilities = (["input.ui", "view.ui", "shared.snapshot.read"] as const).map(capability => {
  const { supportedVersions: versions, access } = ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability];
  return { capability, versions, access };
});
export const writeCapabilities = [...readCapabilities, { capability: "shared.command.send" as const,
  versions: ROOM_PLUGIN_V2_CAPABILITY_SPECS["shared.command.send"].supportedVersions, access: "write" as const }];

function invalid(): never { throw new RoomPluginStorageError("plugin_invalid_binding"); }

// Server assignments follow scene and public targets in the installer inventory.
export function externalDescriptor(manifest: RoomPluginV2Manifest, policy: LocalPluginPolicy, choice: LocalPluginChoice) {
  const { channels, roomSha256 } = manifest;
  if (!policy.roomPolicyFingerprint || roomSha256 || !channels?.length || choice.channels?.length !== channels.length) invalid();
  const writes = choice.channels.some(c => Object.values(c.operationRoles).some(roles => roles.length));
  const selection = selectRoomPluginV2Capabilities(manifest.capabilities ?? [], writes ? writeCapabilities : readCapabilities);
  const capabilities = selection.enabledCapabilities;
  if (writes !== capabilities.includes("shared.command.send")) invalid();
  if (!capabilities.includes("shared.snapshot.read") || (capabilities.includes("input.ui") && !capabilities.includes("view.ui"))) invalid();
  const readRoles = policy.roles.filter(role => choice.readRoles.includes(role));
  if (!readRoles.length || readRoles.length !== choice.readRoles.length) invalid();
  const refs = new Map<string, RoomPluginBindingCatalogRef>();
  let writer: string | undefined;
  const resolved = channels.map(channel => {
    const grant = choice.channels!.find(item => item.name === channel.name);
    if (!grant || channel.owner !== "external" || !Object.hasOwn(choice.assignments, channel.connection)) invalid();
    const index = choice.assignments[channel.connection] - policy.targets.length - (policy.publicTargets?.length ?? 0);
    const catalog = serverConnections();
    const target = catalog.targets[index];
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

export async function readExternal({ ref, manifest, scope }: ExternalRead, signal: AbortSignal, catalog = serverConnections()) {
  const channel = manifest.channels?.find(c => c.name === scope.channel);
  if (channel?.owner !== "external" || channel.connection !== ref.logicalName
    || channel.protocolVersion !== ref.protocolVersion) invalid();
  const response = await catalog.call(ref, "GET", undefined, { signal, scope });
  if (!response || typeof response !== "object" || !("protocolVersion" in response) || !("stateVersion" in response)) invalid();
  const { protocolVersion, stateVersion, ...snapshot } = response;
  if (protocolVersion !== ref.protocolVersion || stateVersion !== channel.stateVersion) invalid();
  const parsed = validateRoomPluginV2Message({ sdkApiVersion: manifest.sdkApiVersion,
    snapshots: [{ channel: channel.name, ...channel.publicSnapshot }] }, snapshot, { expectedDirection: "host->client" });
  if (parsed.kind !== "snapshot") invalid();
  return parsed;
}

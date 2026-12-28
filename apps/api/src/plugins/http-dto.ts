import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, ROOM_PLUGIN_V2_SDK_API_VERSION, parseRoomPluginJson, validateRoomPluginCapabilities,
  validateRoomPluginData, type AnyRoomPluginManifest, type RoomPluginConfig } from "@vrata/room-plugin-sdk";
import { validateRoomPluginSha256 } from "@vrata/room-plugin-sdk/artifact";
import type { RoomPluginAuthorLibrary, RoomPluginRuntimeSnapshot } from "./access-contracts.js";
import { RoomPluginStorageError, type RoomPluginBindingInput, type RoomPluginPackage, type StoredRoomPluginBinding } from "./contracts.js";
import { ROOM_PLUGIN_STORAGE_LIMITS } from "./policy.js";
import { publicInputs } from "./public-inputs.js";
import { serverConnections } from "./server-connections.js";

export const ROOM_PLUGIN_BINDING_HTTP_BYTES = ROOM_PLUGIN_STORAGE_LIMITS.bindingEnvelopeBytes + ROOM_PLUGIN_STORAGE_LIMITS.choiceBytes + 128;

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new RoomPluginStorageError("plugin_invalid_binding");
  return input as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, required: string[], optional: string[] = []): void {
  if (Object.keys(value).some(key => !required.includes(key) && !optional.includes(key)) || required.some(key => !Object.hasOwn(value, key))) {
    throw new RoomPluginStorageError("plugin_invalid_binding");
  }
}
function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new RoomPluginStorageError("plugin_invalid_binding");
  return value;
}
export function parseRoomPluginBindingHttpBody(bytes: Uint8Array): { expectedRevision: number; input: RoomPluginBindingInput } {
  const body = record(parseRoomPluginJson(bytes, { maxBytes: ROOM_PLUGIN_BINDING_HTTP_BYTES }));
  const v2 = body.schemaVersion === 2;
  fields(body, ["expectedRevision", "packageId", "version", "artifactSha256", "enabled", "config", "approvedCapabilities"],
    v2 ? ["schemaVersion", "bindingApproval", "choice"] : ["capabilityApproval"]);
  const expectedRevision = revision(body.expectedRevision);
  if (typeof body.packageId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.packageId)
    || typeof body.version !== "string" || body.version.length > 32 || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(body.version)
    || typeof body.enabled !== "boolean") throw new RoomPluginStorageError("plugin_invalid_binding");
  const config = record(validateRoomPluginData(body.config, { maxBytes: ROOM_PLUGIN_LIMITS.configBytes }));
  if (Object.keys(config).length > ROOM_PLUGIN_LIMITS.configFields || Object.entries(config).some(([key, value]) =>
    !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) || !["string", "number", "boolean"].includes(typeof value))) {
    throw new RoomPluginStorageError("plugin_invalid_binding");
  }
  const input: RoomPluginBindingInput = { packageId: body.packageId, version: body.version,
    artifactSha256: validateRoomPluginSha256(body.artifactSha256), enabled: body.enabled,
    config: config as RoomPluginConfig, approvedCapabilities: validateRoomPluginCapabilities(body.approvedCapabilities) };
  if (v2) {
    if (input.approvedCapabilities.length) throw new RoomPluginStorageError("plugin_invalid_binding");
    input.schemaVersion = 2;
    if (body.choice !== undefined) {
      const choice = record(body.choice);
      fields(choice, ["readRoles", "assignments"], ["channels"]);
      if (!input.enabled || !Array.isArray(choice.readRoles) || !choice.readRoles.every(role => typeof role === "string")) {
        throw new RoomPluginStorageError("plugin_invalid_binding");
      }
      const assignments = Object.fromEntries(Object.entries(record(choice.assignments)).map(([key, index]) => [key, revision(index)]));
      input.choice = { readRoles: choice.readRoles, assignments };
      if (choice.channels !== undefined) {
        if (!Array.isArray(choice.channels)) throw new RoomPluginStorageError("plugin_invalid_binding");
        const roles = (value: unknown): string[] => {
          if (!Array.isArray(value) || !value.every(role => typeof role === "string")) throw new RoomPluginStorageError("plugin_invalid_binding");
          return value;
        };
        input.choice.channels = choice.channels.map(raw => {
          const channel = record(raw);
          fields(channel, ["name", "readRoles", "operationRoles"]);
          if (typeof channel.name !== "string") throw new RoomPluginStorageError("plugin_invalid_binding");
          return { name: channel.name, readRoles: roles(channel.readRoles),
            operationRoles: Object.fromEntries(Object.entries(record(channel.operationRoles)).map(([key, value]) => [key, roles(value)])) };
        });
      }
    }
    if (body.bindingApproval !== undefined) {
      const approval = record(body.bindingApproval);
      fields(approval, ["artifactSha256", "descriptorSha256"]);
      if (approval.artifactSha256 !== input.artifactSha256) throw new RoomPluginStorageError("plugin_capability_approval_required");
      input.bindingApproval = { artifactSha256: input.artifactSha256, descriptorSha256: validateRoomPluginSha256(approval.descriptorSha256) };
    } else if (input.enabled) throw new RoomPluginStorageError("plugin_capability_approval_required");
  } else if (body.capabilityApproval !== undefined) {
    const approval = record(body.capabilityApproval); fields(approval, ["artifactSha256", "capabilities"]);
    input.capabilityApproval = { artifactSha256: validateRoomPluginSha256(approval.artifactSha256),
      capabilities: validateRoomPluginCapabilities(approval.capabilities) };
  }
  validateRoomPluginData(input, { maxBytes: ROOM_PLUGIN_STORAGE_LIMITS.bindingEnvelopeBytes + (input.choice ? ROOM_PLUGIN_STORAGE_LIMITS.choiceBytes : 0) });
  return { expectedRevision, input };
}
export function parseRoomPluginUnbindHttpBody(bytes: Uint8Array): number {
  const body = record(parseRoomPluginJson(bytes, { maxBytes: 128 }));
  fields(body, ["expectedRevision"]); return revision(body.expectedRevision);
}

function manifestDto(value: AnyRoomPluginManifest) {
  if (value.schemaVersion === 2) return structuredClone(value);
  if (value.schemaVersion !== 1) throw new RoomPluginStorageError("plugin_invalid_binding");
  return { schemaVersion: value.schemaVersion, sdkApiVersion: value.sdkApiVersion, id: value.id,
    version: value.version, displayName: value.displayName, requestedCapabilities: [...value.requestedCapabilities],
    configSchema: structuredClone(value.configSchema), entrySha256: value.entrySha256 };
}
export function roomPluginPackageHttpDto(value: Readonly<RoomPluginPackage>) {
  return { packageId: value.packageId, pluginId: value.pluginId, version: value.version, artifactSha256: value.artifactSha256,
    byteLength: value.byteLength, manifest: manifestDto(value.manifest), state: value.state,
    uploadSettled: value.uploadSettled, createdAt: value.createdAt };
}
export function roomPluginBindingHttpDto(value: StoredRoomPluginBinding) {
  return { bindingId: value.bindingId, packageId: value.packageId, pluginId: value.pluginId, version: value.version,
    artifactSha256: value.artifactSha256, enabled: value.enabled, generation: value.generation, bindingRevision: value.bindingRevision,
    config: structuredClone(value.config), approvedCapabilities: [...value.approvedCapabilities] };
}
export function roomPluginLibraryHttpDto(value: RoomPluginAuthorLibrary, format: 1 | 2 = 1) {
  const packages = value.packages.filter(pkg => pkg.manifest.schemaVersion === 1 || format === 2);
  const bindings = value.bindings.filter(binding => !binding.descriptor || format === 2);
  const targets = format === 2 && value.local ? serverConnections().targets : [];
  const local = targets.length ? { ...value.local, serverTargets: structuredClone(targets) } : value.local;
  return { ...(format === 2 ? { schemaVersion: format, ...(local ? { local } : {}) } : {}), packages: packages.map(roomPluginPackageHttpDto),
    bindings: bindings.map(binding => ({ ...roomPluginBindingHttpDto(binding),
      ...(binding.descriptor ? { descriptor: structuredClone(binding.descriptor) } : {}) })),
    revision: value.revision };
}
function runtimeFits(dto: ReturnType<typeof runtimeDto>) {
  return Buffer.byteLength(JSON.stringify(dto)) <= ROOM_PLUGIN_RUNTIME_CONFIG_BYTES;
}

/** Upper bound across participants, including multiple roles and later lease renewals. */
function sharedRuntimeFits(roomId: string, bindings: RoomPluginRuntimeSnapshot["bindings"], withExternal: boolean) {
  const enabled = bindings.filter(binding => binding.enabled);
  if (!enabled.some(binding => binding.descriptor?.channels.length)) return true;
  const local: NonNullable<RoomPluginRuntimeSnapshot["local"]> = new Map();
  const parts = new Map<string, string>();
  const hash = "0".repeat(64);
  for (const { descriptor, packageId, artifactSha256 } of enabled) {
    // Keep the unavailable entry in the response, but reserve no client data for it.
    if (!descriptor || (!withExternal && descriptor.owner === "external")) continue;
    if (descriptor.catalogRefs.some(ref => ref.kind === "public-data" && !publicInputs().available(ref))) continue;
    const poses = descriptor.resources.filter(ref => ref.capability === "motion.bind").map(ref => ref.logicalName);
    const shared = descriptor.channels.map(({ name, permissions }, index) => ({
      ...(poses[index] ? { motion: poses[index] } : {}),
      name, commands: Object.keys(permissions.operationRoles).filter(key => permissions.operationRoles[key].length)
    }));
    parts.set(artifactSha256, hash);
    local.set(packageId, { clientSha256: hash, ...(shared.length ? { shared } : {}),
      ...(descriptor.scene ? { scene: { manifestSha256: hash, assetSha256: hash } } : {}) });
  }
  const dto = runtimeDto(roomId, { bindings: enabled, local,
    revision: Number.MAX_SAFE_INTEGER, leaseExpiresAtMs: Number.MAX_SAFE_INTEGER }, 2, parts, true, true);
  return runtimeFits(dto);
}

export function assertSharedRuntimeFits(roomId: string, bindings: StoredRoomPluginBinding[]) {
  if (!sharedRuntimeFits(roomId, bindings, true)) throw new RoomPluginStorageError("plugin_runtime_config_too_large");
}

export function roomPluginRuntimeHttpDto(roomId: string, value: RoomPluginRuntimeSnapshot, format: 1 | 2 = 1,
  parts?: ReadonlyMap<string, string>, withPublicInputs = false, withShared = false, withExternal = false) {
  // A catalog entry can return without a binding write. Reserve commands only for shared clients.
  const hasInputs = withPublicInputs && value.bindings.some(b => b.descriptor?.capabilities.includes("data.public.read"));
  const reserveCommands = hasInputs && withShared && value.bindings.some(b => b.enabled && b.descriptor?.channels.length
    && (withExternal || b.descriptor.owner !== "external"));
  const deferInputs = reserveCommands && !sharedRuntimeFits(roomId, value.bindings, withExternal);
  const dto = runtimeDto(roomId, value, format, parts, withPublicInputs, withShared, deferInputs);
  if (hasInputs && !reserveCommands && !runtimeFits(dto)) {
    return runtimeDto(roomId, value, format, parts, withPublicInputs, withShared, true);
  }
  return dto;
}

function runtimeDto(roomId: string, value: RoomPluginRuntimeSnapshot, format: 1 | 2,
  parts: ReadonlyMap<string, string> | undefined, withPublicInputs: boolean, withShared: boolean, deferInputs = false) {
  return { schemaVersion: format, sdkApiVersion: format === 2 ? ROOM_PLUGIN_V2_SDK_API_VERSION : 1,
    revision: value.revision, leaseExpiresAtMs: value.leaseExpiresAtMs,
    bindings: value.bindings.filter(binding => binding.enabled && (!binding.descriptor || format === 2)).map(binding => {
      const local = value.local?.get(binding.packageId), clientPartSha256 = parts?.get(binding.artifactSha256);
      const inputs = binding.descriptor?.catalogRefs.filter(ref => ref.kind === "public-data") ?? [];
      if (binding.descriptor && local && !(deferInputs && inputs.length)
        && (!binding.descriptor.channels.length || withShared) && (withPublicInputs
        || (!inputs.length && !binding.descriptor.capabilities.includes("view.series")))) {
        // A missing hash after re-admission is retryable. An unavailable entry withdraws this generation.
        if (!clientPartSha256) throw new RoomPluginStorageError("plugin_package_not_ready");
        const ui = binding.descriptor.capabilities.filter(id => id === "input.ui" || id === "view.ui" || id === "view.series");
        const { enabled: _enabled, ...identity } = roomPluginBindingHttpDto(binding);
        return { ...identity, schemaVersion: 2, available: true, clientPartSha256, clientSha256: local.clientSha256, ui,
          ...(binding.descriptor.owner === "external" && !binding.descriptor.capabilities.includes("shared.command.send")
            ? { externalReadOnly: true } : {}),
          ...(local.shared ? { shared: local.shared } : {}),
          ...(inputs.length ? { publicInputs: inputs.map(publicInputs().resolve) } : {}),
          ...(local.scene ? { scene: { ...local.scene, resources: binding.descriptor.resources } } : {}),
          contentUrl: `/api/rooms/${encodeURIComponent(roomId)}/plugins/packages/${binding.packageId}/content?schemaVersion=2&bindingId=${binding.bindingId}&generation=${binding.generation}` };
      }
      if (binding.descriptor) return { schemaVersion: 2, bindingId: binding.bindingId, pluginId: binding.pluginId,
        packageId: binding.packageId, version: binding.version, generation: binding.generation,
        bindingRevision: binding.bindingRevision, artifactSha256: binding.artifactSha256, available: false };
      return { ...(format === 2 ? { schemaVersion: 1 } : {}), ...roomPluginBindingHttpDto(binding),
        contentUrl: `/api/rooms/${encodeURIComponent(roomId)}/plugins/packages/${encodeURIComponent(binding.packageId)}/content` };
    }) };
}

import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_SDK_API_VERSION, parseRoomPluginJson, validateRoomPluginCapabilities,
  validateRoomPluginData, type AnyRoomPluginManifest, type RoomPluginConfig } from "@vrata/room-plugin-sdk";
import { validateRoomPluginSha256 } from "@vrata/room-plugin-sdk/artifact";
import type { RoomPluginAuthorLibrary, RoomPluginRuntimeSnapshot } from "./access-contracts.js";
import { RoomPluginStorageError, type RoomPluginBindingInput, type RoomPluginPackage, type StoredRoomPluginBinding } from "./contracts.js";
import { ROOM_PLUGIN_STORAGE_LIMITS } from "./policy.js";
import { publicInputs } from "./public-inputs.js";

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
      fields(choice, ["readRoles", "assignments"]);
      if (!input.enabled || !Array.isArray(choice.readRoles) || !choice.readRoles.every(role => typeof role === "string")) {
        throw new RoomPluginStorageError("plugin_invalid_binding");
      }
      const assignments = Object.fromEntries(Object.entries(record(choice.assignments)).map(([key, index]) => [key, revision(index)]));
      input.choice = { readRoles: choice.readRoles, assignments };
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
  return { ...(format === 2 ? { schemaVersion: format, ...(value.local ? { local: value.local } : {}) } : {}), packages: packages.map(roomPluginPackageHttpDto),
    bindings: bindings.map(binding => ({ ...roomPluginBindingHttpDto(binding),
      ...(binding.descriptor ? { descriptor: structuredClone(binding.descriptor) } : {}) })),
    revision: value.revision };
}
export function roomPluginRuntimeHttpDto(roomId: string, value: RoomPluginRuntimeSnapshot, format: 1 | 2 = 1,
  parts?: ReadonlyMap<string, string>, withPublicInputs = false) {
  return { schemaVersion: format, sdkApiVersion: format === 2 ? ROOM_PLUGIN_V2_SDK_API_VERSION : 1,
    revision: value.revision, leaseExpiresAtMs: value.leaseExpiresAtMs,
    bindings: value.bindings.filter(binding => binding.enabled && (!binding.descriptor || format === 2)).map(binding => {
      const local = value.local?.get(binding.packageId), clientPartSha256 = parts?.get(binding.artifactSha256);
      if (binding.descriptor && local && (withPublicInputs
        || (!binding.descriptor.catalogRefs.length && !binding.descriptor.capabilities.includes("view.series")))) {
        // A missing hash after re-admission is retryable. An unavailable entry withdraws this generation.
        if (!clientPartSha256) throw new RoomPluginStorageError("plugin_package_not_ready");
        const ui = binding.descriptor.capabilities.filter(id => id === "input.ui" || id === "view.ui" || id === "view.series");
        const { enabled: _enabled, ...identity } = roomPluginBindingHttpDto(binding);
        return { ...identity, schemaVersion: 2, available: true, clientPartSha256, clientSha256: local.clientSha256, ui,
          ...(binding.descriptor.catalogRefs.length ? { publicInputs: binding.descriptor.catalogRefs.map(publicInputs().resolve) } : {}),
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

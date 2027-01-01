import { localPolicy, resolveLocalPlugin, type PluginScene } from "./local-binding.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { bindingDescriptorSha256, resolvePluginBinding, type RoomPluginBindingPolicy } from "./access-policy.js";
import { ROOM_PLUGIN_LIMITS, validateRoomPluginCapabilities, validateRoomPluginData } from "@vrata/room-plugin-sdk";
import { validateAnyRoomPluginArtifact, validateRoomPluginArtifact, validateRoomPluginSha256, type ValidatedRoomPluginArtifact,
  type ValidatedRoomPluginV2Artifact } from "@vrata/room-plugin-sdk/artifact";
import { validateBindingConfig, validatePersistedRoomPluginManifest } from "./format.js";
import { RoomPluginStorageError, type RoomPluginBindingDescriptor, type RoomPluginBindingInput, type RoomPluginRepository, type RoomPluginScope,
  type RoomPluginStorage, type RoomPluginTransaction, type RoomPluginPackage } from "./contracts.js";
import { ROOM_PLUGIN_STORAGE_LIMITS } from "./policy.js";

/** Server persistence boundary for already SDK-validated/copied JSON, not raw bodies or entry source.
 * PostgreSQL JSONB cannot represent U+0000. Reject it identically in both adapters; never normalize text.
 */
export function assertRoomPluginPersistedText(validated: unknown): void {
  let remaining = ROOM_PLUGIN_LIMITS.artifactBytes;
  const invalid = () => { throw new RoomPluginStorageError("plugin_invalid_persisted_text"); };
  const visit = (value: unknown, depth: number): void => {
    if (--remaining < 0) invalid();
    if (typeof value === "string") { if (value.includes("\0")) invalid(); return; }
    if (value === null || typeof value !== "object") return;
    if (depth > ROOM_PLUGIN_LIMITS.dataDepth) invalid();
    // SDK validation has already removed accessors/functions/proxies and bounded strings and collection sizes.
    for (const [key, child] of Object.entries(value)) {
      if (key.includes("\0")) invalid();
      visit(child, depth + 1);
    }
  };
  visit(validated, 0);
}

export function roomPluginPrefix(scope: RoomPluginScope): string {
  // Encode all UTF-8 bytes, not URI dots/slashes: legacy room identifiers need not be path-safe.
  const segment = (value: string) => {
    if (typeof value !== "string" || !value || Buffer.byteLength(value) > 512) throw new RoomPluginStorageError("room_not_found");
    return Buffer.from(value).toString("hex");
  };
  return `room-plugins/${segment(scope.tenantId)}/${segment(scope.roomId)}/`;
}

function writable(tx: RoomPluginTransaction): void {
  if (tx.state.deleting) throw new RoomPluginStorageError("room_plugin_cleanup_pending");
}
function revision(tx: RoomPluginTransaction, expected: number): void {
  if (!Number.isSafeInteger(expected) || expected < 0 || tx.state.revision !== expected) throw new RoomPluginStorageError("plugin_revision_conflict");
}
function advance(tx: RoomPluginTransaction): number {
  if (tx.state.revision >= Number.MAX_SAFE_INTEGER) throw new RoomPluginStorageError("plugin_revision_exhausted");
  return ++tx.state.revision;
}
async function requirePackage(tx: RoomPluginTransaction, id: string): Promise<RoomPluginPackage> {
  const value = await tx.getPackage(id);
  if (!value) throw new RoomPluginStorageError("plugin_package_not_found");
  return value;
}
async function snapshot(tx: RoomPluginTransaction) { return { revision: tx.state.revision, bindings: await tx.listBindings() }; }

export interface RoomPluginUploadPolicy {
  validate(bytes: Uint8Array, expectedHash?: string): ValidatedRoomPluginArtifact | ValidatedRoomPluginV2Artifact;
  assertWritable(version: RoomPluginPackage["manifest"]["schemaVersion"], threshold: RoomPluginTransaction["pluginSchemaVersion"]): void;
}

// Unscoped storage has no admission transaction and remains v1-only.
export const legacyUploadPolicy: RoomPluginUploadPolicy = {
  validate: validateRoomPluginArtifact,
  assertWritable(version) {
    if (version !== 1) throw new RoomPluginStorageError("plugin_invalid_transition");
  }
};

export const authorUploadPolicy: RoomPluginUploadPolicy = {
  validate: validateAnyRoomPluginArtifact,
  assertWritable(version, threshold) {
    if (version !== 1 && !(version === 2 && threshold === 2)) {
      throw new RoomPluginStorageError("plugin_invalid_transition");
    }
  }
};

export function createRoomPluginStorage(repository: RoomPluginRepository, options: {
  local?: { scene?: PluginScene; removeV2?: boolean; room?: boolean; external?: boolean };
  resumeSettledUploads?: boolean; uploadPolicy?: RoomPluginUploadPolicy; bindingPolicy?: RoomPluginBindingPolicy
} = {}): RoomPluginStorage {
  const uploads = options.uploadPolicy ?? legacyUploadPolicy;
  const transact = <T>(scope: RoomPluginScope, operation: (tx: RoomPluginTransaction, owned: RoomPluginScope) => Promise<T>, readOnly = false) => {
    const owned = { tenantId: scope.tenantId, roomId: scope.roomId };
    roomPluginPrefix(owned);
    return repository.transaction(owned, tx => operation(tx, owned), { readOnly });
  };
  return {
    async reservePackage(scope, bytes, backendFingerprint) {
      const validated = uploads.validate(bytes);
      validateRoomPluginSha256(backendFingerprint);
      const manifest = validated.artifact.manifest;
      if (manifest.schemaVersion === 1) assertRoomPluginPersistedText(manifest);
      else validatePersistedRoomPluginManifest(manifest);
      return transact(scope, async (tx, owned) => {
        writable(tx);
        uploads.assertWritable(manifest.schemaVersion, tx.pluginSchemaVersion);
        const existing = await tx.findVersion(manifest.id, manifest.version);
        if (existing) {
          if (existing.artifactSha256 !== validated.artifactSha256) throw new RoomPluginStorageError("plugin_version_conflict");
          if (existing.state === "ready") return { package: existing, created: false };
          if (existing.state === "reserved") {
            if (options.resumeSettledUploads && existing.uploadSettled) return { package: existing, created: false };
            throw new RoomPluginStorageError("plugin_upload_pending");
          }
          // A deleted version remains an immutable tombstone; reinstall through a new release version.
          throw new RoomPluginStorageError("plugin_invalid_transition");
        }
        const quota = await tx.quota();
        if (quota.lifetimeCount >= ROOM_PLUGIN_STORAGE_LIMITS.lifetimePackagesPerRoom) throw new RoomPluginStorageError("plugin_history_quota_exceeded");
        if (quota.count >= ROOM_PLUGIN_LIMITS.packagesPerRoom || quota.bytes + validated.byteLength > ROOM_PLUGIN_LIMITS.roomArtifactBytes) {
          throw new RoomPluginStorageError("plugin_quota_exceeded");
        }
        const packageId = randomUUID();
        const value: RoomPluginPackage = { ...owned, packageId, pluginId: manifest.id, version: manifest.version,
          artifactSha256: validated.artifactSha256, byteLength: validated.byteLength, manifest,
          storageKey: `${roomPluginPrefix(owned)}${packageId}/${validated.artifactSha256}.vrata-plugin.json`,
          state: "reserved", uploadSettled: false, backendFingerprint, createdAt: new Date().toISOString() };
        await tx.insertPackage(value);
        return { package: value, created: true };
      });
    },
    confirmPackageUpload: (scope, id) => transact(scope, async tx => {
      const value = await requirePackage(tx, id);
      uploads.assertWritable(value.manifest.schemaVersion, tx.pluginSchemaVersion);
      if (value.uploadSettled) return;
      if (value.state !== "reserved") throw new RoomPluginStorageError("plugin_invalid_transition");
      await tx.setUploadSettled(id);
    }),
    publishPackage: (scope, id) => transact(scope, async tx => {
      const value = await requirePackage(tx, id);
      uploads.assertWritable(value.manifest.schemaVersion, tx.pluginSchemaVersion);
      if (!value.uploadSettled) throw new RoomPluginStorageError("plugin_upload_pending");
      if (value.state === "ready" || value.state === "cleanup-pending") return value;
      if (value.state !== "reserved") throw new RoomPluginStorageError("plugin_invalid_transition");
      const state = tx.state.deleting ? "cleanup-pending" : "ready";
      await tx.setPackageState(id, state);
      return { ...value, state };
    }),
    failPackageUpload: (scope, id) => transact(scope, async tx => {
      const value = await requirePackage(tx, id);
      if (!tx.state.deleting) uploads.assertWritable(value.manifest.schemaVersion, tx.pluginSchemaVersion);
      // A writer-confirmed recovery may have already published the successful PUT.
      if (value.state !== "reserved") return value;
      await tx.setUploadSettled(id);
      await tx.setPackageState(id, "cleanup-pending");
      return { ...value, state: "cleanup-pending", uploadSettled: true };
    }),
    listPackages: scope => transact(scope, tx => tx.listPackages(), true),
    getPackage: (scope, id) => transact(scope, tx => tx.getPackage(id), true),
    readBindings: scope => transact(scope, snapshot, true),
    async readRevision(scope) {
      const owned = { tenantId: scope.tenantId, roomId: scope.roomId };
      roomPluginPrefix(owned);
      return repository.readRevision ? repository.readRevision(owned) : transact(owned, async tx => tx.state.revision, true);
    },
    async putBinding(scope, pluginId, raw, expected) {
      const maxBytes = ROOM_PLUGIN_STORAGE_LIMITS.bindingEnvelopeBytes;
      const data = validateRoomPluginData(raw, { maxBytes: maxBytes + ROOM_PLUGIN_STORAGE_LIMITS.choiceBytes });
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new RoomPluginStorageError("plugin_invalid_binding");
      const input = data as unknown as RoomPluginBindingInput;
      if (!input.choice) validateRoomPluginData(input, { maxBytes });
      const keys = Object.keys(input);
      const v2 = input.schemaVersion === 2;
      const approvalFields = v2 ? ["schemaVersion", "bindingApproval", "choice"] : ["capabilityApproval"];
      if (keys.some(key => !["packageId", "version", "artifactSha256", "enabled", "config", "approvedCapabilities", ...approvalFields].includes(key)) ||
        typeof input.packageId !== "string" || typeof input.version !== "string" || typeof input.enabled !== "boolean") {
        throw new RoomPluginStorageError("plugin_invalid_binding");
      }
      validateRoomPluginSha256(input.artifactSha256);
      const capabilities = validateRoomPluginCapabilities(input.approvedCapabilities);
      return transact(scope, async (tx, owned) => {
        writable(tx); revision(tx, expected);
        const value = await requirePackage(tx, input.packageId);
        if (value.state !== "ready" || !value.uploadSettled) throw new RoomPluginStorageError("plugin_package_not_ready");
        if (value.pluginId !== pluginId || value.version !== input.version || value.artifactSha256 !== input.artifactSha256 ||
          value.manifest.schemaVersion !== (v2 ? 2 : 1)) throw new RoomPluginStorageError("plugin_invalid_binding");
        const manifest = value.manifest;
        if (manifest.schemaVersion === 1 && capabilities.some(capability => !manifest.requestedCapabilities.includes(capability))) {
          throw new RoomPluginStorageError("plugin_invalid_binding");
        }
        const config = validateBindingConfig(manifest, input.config);
        assertRoomPluginPersistedText(config);
        const bindings = await tx.listBindings();
        const previous = bindings.find(binding => binding.pluginId === pluginId);
        let descriptor: RoomPluginBindingDescriptor | undefined;
        if (v2) {
          if ((!options.bindingPolicy && !options.local) || tx.pluginSchemaVersion !== 2 || capabilities.length) {
            throw new RoomPluginStorageError("plugin_invalid_binding");
          }
          const approval = input.bindingApproval;
          // Revocation must still work when the scene or operator target has disappeared.
          if (!input.enabled && approval === undefined && previous?.descriptor && previous.packageId === value.packageId
            && isDeepStrictEqual(previous.config, config)) {
            descriptor = previous.descriptor;
          } else {
            descriptor = options.bindingPolicy ? resolvePluginBinding(options.bindingPolicy, value)
              : resolveLocalPlugin(value, localPolicy(tx, value.roomId, options.local?.scene, options.local?.room,
                options.local?.external), options.local?.scene, input.choice);
            if (!approval || Object.keys(approval).some(key => !["artifactSha256", "descriptorSha256"].includes(key))
              || approval.artifactSha256 !== value.artifactSha256 || approval.descriptorSha256 !== bindingDescriptorSha256(descriptor)) {
              throw new RoomPluginStorageError("plugin_capability_approval_required");
            }
          }
        } else if (previous?.descriptor) throw new RoomPluginStorageError("plugin_invalid_binding");
        const gained = previous && capabilities.some(capability => !previous.approvedCapabilities.includes(capability));
        if (gained || input.capabilityApproval !== undefined) {
          const approval = input.capabilityApproval;
          if (!approval || Object.keys(approval).some(key => !["artifactSha256", "capabilities"].includes(key)) || approval.artifactSha256 !== value.artifactSha256) {
            throw new RoomPluginStorageError("plugin_capability_approval_required");
          }
          const explicitlyApproved = validateRoomPluginCapabilities(approval.capabilities);
          if (explicitlyApproved.length !== capabilities.length || capabilities.some(capability => !explicitlyApproved.includes(capability))) {
            throw new RoomPluginStorageError("plugin_capability_approval_required");
          }
        }
        // A disabled, scene-bound room application can restart with the exact
        // approved settings. Start a new instance; there is no state transfer.
        const restartsRoomApplication = previous && !previous.enabled && previous.packageId === value.packageId
          && descriptor?.scene && previous.descriptor?.scene && descriptor.channels.length > 0
          && descriptor.channels.every(channel => channel.owner === "room")
          && bindingDescriptorSha256(previous.descriptor) === bindingDescriptorSha256(descriptor)
          && isDeepStrictEqual(previous.config, config);
        if (!options.bindingPolicy && input.enabled && previous &&
            (previous.descriptor?.channels.length || descriptor?.channels.length) && !restartsRoomApplication) {
          throw new RoomPluginStorageError("plugin_invalid_binding");
        }
        if (input.enabled && descriptor?.resources.some(ref => ref.access === "write" && bindings.some(other =>
          other.enabled && other.pluginId !== pluginId && other.descriptor?.resources.some(target =>
            target.access === "write" && target.hostResource === ref.hostResource && target.property === ref.property)))) {
          throw new RoomPluginStorageError("plugin_invalid_binding");
        }
        if (input.enabled && bindings.filter(binding => binding.enabled && binding.pluginId !== pluginId).length >= ROOM_PLUGIN_LIMITS.enabledPluginsPerRoom) {
          throw new RoomPluginStorageError("plugin_quota_exceeded");
        }
        const nextRevision = advance(tx);
        await tx.saveBinding({ ...owned, packageId: value.packageId, pluginId, version: value.version, artifactSha256: value.artifactSha256,
          bindingId: input.enabled && restartsRoomApplication ? randomUUID() : previous?.bindingId ?? randomUUID(),
          generation: nextRevision, bindingRevision: nextRevision,
          enabled: input.enabled, approvedCapabilities: capabilities, config, ...(descriptor ? { descriptor } : {}) });
        await tx.saveState();
        return snapshot(tx);
      });
    },
    removeBinding: (scope, pluginId, expected) => transact(scope, async tx => {
      writable(tx); revision(tx, expected);
      const previous = await tx.getBinding(pluginId);
      if (options.local?.removeV2) {
        if (tx.pluginSchemaVersion !== 2 || !previous?.descriptor || previous.enabled) throw new RoomPluginStorageError("plugin_invalid_binding");
      } else if (previous?.descriptor) throw new RoomPluginStorageError("plugin_invalid_binding");
      if (previous) {
        await tx.deleteBinding(pluginId); advance(tx); await tx.saveState();
      }
      return snapshot(tx);
    }),
    beginPackageDeletion: (scope, id) => transact(scope, async tx => {
      const value = await requirePackage(tx, id);
      if ((await tx.listBindings()).some(binding => binding.packageId === id)) throw new RoomPluginStorageError("plugin_package_bound");
      if (value.state === "reserved" || !value.uploadSettled) throw new RoomPluginStorageError("plugin_upload_pending");
      if (value.manifest.schemaVersion !== 1 && (!options.local || tx.pluginSchemaVersion !== 2)) throw new RoomPluginStorageError("plugin_package_not_found");
      if (value.state === "deleted" || value.state === "cleanup-pending") return value;
      await tx.setPackageState(id, "cleanup-pending");
      return { ...value, state: "cleanup-pending" };
    }),
    confirmPackageDeletion: (scope, id) => transact(scope, async tx => {
      const value = await requirePackage(tx, id);
      if (!tx.state.deleting) uploads.assertWritable(value.manifest.schemaVersion, tx.pluginSchemaVersion);
      if (value.state === "deleted") return;
      if (value.state !== "cleanup-pending") throw new RoomPluginStorageError("plugin_invalid_transition");
      if (!value.uploadSettled) throw new RoomPluginStorageError("plugin_upload_pending");
      await tx.setPackageState(id, "deleted");
    }),
    beginRoomDeletion: scope => transact(scope, async tx => {
      if (!tx.state.deleting) {
        tx.state.cleanupPackageIds = (await tx.listPackages()).map(value => value.packageId);
        const bindings = await tx.listBindings();
        if (bindings.length) { await tx.deleteBinding(); advance(tx); }
        tx.state.deleting = true;
        tx.state.deletionId = randomUUID();
        await tx.saveState();
      }
      const packages: RoomPluginPackage[] = [];
      for (const id of tx.state.cleanupPackageIds) packages.push(await requirePackage(tx, id));
      for (const value of packages) {
        // A committed room deletion may retire a settled reservation whose publisher disappeared.
        // An unsettled writer remains reserved: neither restart nor readable bytes prove termination.
        if (value.state === "ready" || value.state === "reserved" && value.uploadSettled) {
          await tx.setPackageState(value.packageId, "cleanup-pending"); value.state = "cleanup-pending";
        }
      }
      return { deletionId: tx.state.deletionId!, packages };
    })
  };
}

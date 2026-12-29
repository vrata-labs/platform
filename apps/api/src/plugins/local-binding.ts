import { createHash } from "node:crypto";
import { readRoomSceneFile } from "@vrata/asset-pipeline";
import { externalCapabilities, LOCAL_PLUGIN_CAPABILITIES, localPluginCapabilities, ROOM_PLUGIN_V2_CAPABILITY_SPECS, localPluginDescriptor, ROOM_PLUGIN_EXECUTION_CAPABILITIES,
  type LocalPluginChoice, type LocalPluginPolicy } from "@vrata/room-plugin-sdk";
import { roomSceneHashFromManifestPath, type SceneBundleIntegrity } from "@vrata/shared-types";
import { activeRoomSceneHash, readVerifiedSceneArchive } from "../room-scene-files.js";
import type { Storage } from "../storage-contracts.js";
import { bindingDescriptorSha256, resolvePluginBinding, SceneResourceInventory } from "./access-policy.js";
import { ROOM_PLUGIN_ACCESS_ROLES, RoomPluginStorageError, type RoomPluginPackage, type RoomPluginTransaction,
  type StoredRoomPluginBinding } from "./contracts.js";
import { validateRoomPluginBindingDescriptor } from "./format.js";
import { ROOM_PLUGIN_STORAGE_LIMITS } from "./policy.js";
import { publicInputs } from "./public-inputs.js";
import { externalDescriptor } from "./external-reader.js";
import { serverConnections } from "./server-connections.js";

const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const availableCapabilities = LOCAL_PLUGIN_CAPABILITIES.map(capability => ({ capability,
  versions: ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability].supportedVersions }));
const policyFingerprint = digest(JSON.stringify({ roles: ROOM_PLUGIN_ACCESS_ROLES, availableCapabilities }));
const serverCapabilities = ROOM_PLUGIN_EXECUTION_CAPABILITIES.map(capability => ({ capability,
  versions: ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability].supportedVersions }));
export const serverPolicyFingerprint = digest(JSON.stringify({ roles: ROOM_PLUGIN_ACCESS_ROLES, availableCapabilities: serverCapabilities }));

export function serverBindingPolicy(tx: RoomPluginTransaction, binding: StoredRoomPluginBinding, scene?: PluginScene) {
  const descriptor = binding.descriptor;
  if (!descriptor || descriptor.policyFingerprint !== serverPolicyFingerprint) return null;
  // A transient archive read failure must not look like permanent removal of this generation.
  if (descriptor.scene?.contentHash && descriptor.scene.contentHash !== scene?.hash
    && roomSceneHashFromManifestPath(binding.roomId, tx.sceneBundleUrl) === descriptor.scene.contentHash) {
    throw new RoomPluginStorageError("plugin_package_not_ready");
  }
  const currentScene = localPolicy(tx, binding.roomId, scene).scene;
  if (descriptor.owner === "external") {
    const catalog = serverConnections();
    const { targets } = catalog;
    const availableCatalogRefs = descriptor.catalogRefs.filter(ref => ref.kind === "external-api"
      && targets.some(t => t.catalogId === ref.catalogId && t.targetFingerprint === ref.targetFingerprint
        && t.protocolVersion === ref.protocolVersion && t.methods.includes("GET") && (ref.access === "read" || t.recovery)));
    const motionChannels = new Set(descriptor.channels.filter(channel => availableCatalogRefs.some(ref =>
      ref.logicalName === channel.catalogRef && catalog.motionPolicy(ref.catalogId))).map(channel => channel.name));
    const availableCapabilities = externalCapabilities(availableCatalogRefs.some(ref => ref.access === "write"), motionChannels.size > 0);
    return { descriptor, currentScene, availableCapabilities, availableCatalogRefs, motionChannels, availableResources: descriptor.resources, sceneInventory: scene?.inventory };
  }
  return { descriptor, currentScene, availableCapabilities: serverCapabilities, availableCatalogRefs: [],
    availableResources: descriptor.resources, sceneInventory: scene?.inventory };
}
export interface PluginScene extends SceneBundleIntegrity {
  hash: string;
  inventory: SceneResourceInventory;
}
// Only immutable checked metadata is reused. Every admission still checks the locked room pointer.
const inventories = new Map<string, PluginScene | null>();
function remember(key: string, scene: PluginScene | null) {
  if (inventories.size >= ROOM_PLUGIN_STORAGE_LIMITS.cachedSceneInventories) inventories.delete(inventories.keys().next().value!);
  inventories.set(key, scene);
  return scene ?? undefined;
}
export async function loadPluginScene(storage: Storage, roomId: string): Promise<PluginScene | undefined> {
  try {
    const room = await storage.getRoom(roomId);
    const hash = room && activeRoomSceneHash(room);
    if (!room || !hash) return;
    const key = JSON.stringify([room.tenantId, roomId, hash]);
    const hit = inventories.get(key);
    if (hit !== undefined) return hit ?? undefined;
    const archive = await readVerifiedSceneArchive(storage, room, hash);
    const bytes = archive && readRoomSceneFile(archive, "scene.json");
    if (!archive || !bytes) return;
    const manifest = JSON.parse(bytes.toString("utf8"));
    if (manifest.sceneResources === undefined) return remember(key, null);
    if (typeof manifest.glbPath !== "string") return;
    const model = readRoomSceneFile(archive, manifest.glbPath);
    if (!model) return;
    const scene = { hash, manifestSha256: digest(bytes), assetSha256: digest(model),
      inventory: new SceneResourceInventory({ version: hash, contentHash: hash }, manifest, model) };
    return remember(key, scene);
  } catch { return undefined; } // Loss of the scene must not block revocation or v1.
}

export function localPolicy(tx: RoomPluginTransaction, roomId: string, scene?: PluginScene, room = false, external = true): LocalPluginPolicy {
  const active = scene && roomSceneHashFromManifestPath(roomId, tx.sceneBundleUrl) === scene.hash ? scene : undefined;
  const { targets } = publicInputs();
  return { roles: ROOM_PLUGIN_ACCESS_ROLES, policyFingerprint, targets: active?.inventory.targets(external) ?? [],
    ...(room ? { roomPolicyFingerprint: serverPolicyFingerprint } : {}),
    ...(targets.length ? { publicTargets: structuredClone(targets) } : {}),
    scene: active ? { version: active.hash, contentHash: active.hash } : null };
}

export function resolveLocalPlugin(pkg: RoomPluginPackage, policy: LocalPluginPolicy, scene?: PluginScene, choice?: LocalPluginChoice) {
  if (!choice || pkg.manifest.schemaVersion !== 2) throw new RoomPluginStorageError("plugin_invalid_binding");
  const external = pkg.manifest.channels?.some(channel => channel.owner === "external");
  const descriptor = validateRoomPluginBindingDescriptor(external ? externalDescriptor(pkg.manifest, policy, choice)
    : localPluginDescriptor(pkg.manifest, policy, choice), pkg.manifest);
  const availableCatalogRefs = descriptor.catalogRefs.map(ref => {
    if (ref.kind === "public-data") publicInputs().resolve(ref);
    return ref;
  });
  const capabilities = external ? externalCapabilities(descriptor.capabilities.includes("shared.command.send"),
    availableCatalogRefs.some(ref => !!serverConnections().motionPolicy(ref.catalogId)))
    : descriptor.owner === "room" ? serverCapabilities : localPluginCapabilities(availableCatalogRefs.length > 0).map(capability => ({ capability,
    versions: ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability].supportedVersions }));
  return resolvePluginBinding(() => ({ descriptor, availableCapabilities: capabilities, currentScene: policy.scene,
    sceneInventory: scene?.inventory, availableResources: descriptor.resources, availableCatalogRefs }), pkg);
}

export function admitsLocalPlugin(tx: RoomPluginTransaction, binding: StoredRoomPluginBinding, pkg: RoomPluginPackage, scene?: PluginScene | null) {
  const descriptor = binding.descriptor;
  if (tx.pluginSchemaVersion !== 2 || !descriptor || !["client", "room", "external"].includes(descriptor.owner)
    || !tx.sessionRoles?.some(role => descriptor.readRoles.includes(role))) return false;
  // The locked room still points at the approved archive, but the lookup failed or raced a scene change.
  if (scene !== undefined && descriptor.scene?.contentHash && descriptor.scene.contentHash !== scene?.hash
    && roomSceneHashFromManifestPath(pkg.roomId, tx.sceneBundleUrl) === descriptor.scene.contentHash) {
    throw new RoomPluginStorageError("plugin_package_not_ready");
  }
  try {
    const policy = localPolicy(tx, pkg.roomId, scene ?? undefined, descriptor.channels.length > 0);
    const assignments = Object.fromEntries(descriptor.resources.map(ref => [ref.logicalName, policy.targets.findIndex(target =>
      target.capability === ref.capability && target.hostResource === ref.hostResource && target.property === ref.property)]));
    for (const ref of descriptor.catalogRefs) {
      if (ref.kind === "external-api") {
        const index = serverConnections().targets.findIndex(target => target.catalogId === ref.catalogId);
        if (index < 0) return false;
        assignments[ref.logicalName] = policy.targets.length + (policy.publicTargets?.length ?? 0) + index;
        continue;
      }
      const index = policy.publicTargets?.findIndex(target => target.catalogId === ref.catalogId);
      if (index === undefined || index < 0) return false;
      assignments[ref.logicalName] = policy.targets.length + index;
    }
    const current = resolveLocalPlugin(pkg, policy, scene ?? undefined, { readRoles: descriptor.readRoles, assignments,
      ...(descriptor.channels.length ? { channels: descriptor.channels.map(({ name, permissions }) => ({ name, ...permissions })) } : {}) });
    if (current.capabilities.includes("motion.stream.read") && !current.resources.some(ref => ref.capability === "motion.bind")) return false;
    return bindingDescriptorSha256(current) === bindingDescriptorSha256(descriptor);
  } catch { return false; }
}

import { canonicalPluginDescriptor, type LocalPluginTarget } from "@vrata/room-plugin-sdk";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { checkSceneGlb, type SceneResource } from "@vrata/shared-types";
import { assertActorSession } from "../identity/authority.js";
import type { RoomEffectActor, RoomEffectGuard } from "../identity/effect-write-guard.js";
import type { RoomRecord } from "../storage-contracts.js";
import { RoomPluginAccessError, type RoomPluginAuthorActor, type RoomPluginSessionActor } from "./access-contracts.js";
import { RoomPluginStorageError, type RoomPluginAccessRole, type RoomPluginBindingDescriptor, type RoomPluginBindingResourceRef, type RoomPluginBindingScenePin,
  type RoomPluginPackage, type StoredRoomPluginBinding } from "./contracts.js";
import { type BindingAvailability, SCENE_CAPABILITIES, validateRoomPluginBindingDescriptor } from "./format.js";

/** Build from the trusted scene revision before taking the room lock. Never retain mutable manifest data. */
export class SceneResourceInventory {
  readonly #pin: RoomPluginBindingScenePin;
  readonly #nodes = new Map<string, SceneResource>();

  constructor(pin: RoomPluginBindingScenePin, manifest: unknown, model: Buffer) {
    this.#pin = { ...pin };
    for (const resource of checkSceneGlb(manifest, model).resources) {
      this.#nodes.set(`node:${resource.id}`, structuredClone(resource));
    }
  }

  targets(external = true): LocalPluginTarget[] {
    const targets: LocalPluginTarget[] = [];
    for (const [hostResource, node] of this.#nodes) {
      if (node.actions.includes("pick")) targets.push({ capability: "input.scene", hostResource });
      for (const property of Object.keys(node.properties)) {
        targets.push({ capability: "view.scene", hostResource, property });
        if (external && property === "pose") targets.push({ capability: "motion.bind", hostResource, property });
      }
    }
    return targets;
  }

  allows(scene: RoomPluginBindingDescriptor["scene"], ref: RoomPluginBindingResourceRef): boolean {
    if (!isDeepStrictEqual(this.#pin, scene)) return false;
    const node = this.#nodes.get(ref.hostResource);
    if (!node) return false;
    if (ref.capability === "input.scene") return ref.property === undefined && node.actions.includes("pick");
    if (!ref.property || !Object.hasOwn(node.properties, ref.property)) return false;
    return ref.capability === "view.scene" || (ref.capability === "motion.bind" && ref.property === "pose");
  }
}

/** Synchronous server-side lookup under the room fence. No request fields are policy inputs. */
export type RoomPluginBindingPolicy = (key: Pick<RoomPluginPackage, "tenantId" | "roomId" | "pluginId" | "packageId" | "artifactSha256">) => (BindingAvailability & {
  descriptor: RoomPluginBindingDescriptor;
  currentScene: RoomPluginBindingDescriptor["scene"];
  sceneInventory?: SceneResourceInventory;
}) | null;

/** JSONB may reorder object keys. Arrays retain the exact order presented for approval. */
export function bindingDescriptorSha256(descriptor: RoomPluginBindingDescriptor): string {
  return createHash("sha256").update(canonicalPluginDescriptor(descriptor)).digest("hex");
}

export function resolvePluginBinding(policy: RoomPluginBindingPolicy, pkg: RoomPluginPackage): RoomPluginBindingDescriptor {
  const { tenantId, roomId, pluginId, packageId, artifactSha256, manifest } = pkg;
  const current = policy({ tenantId, roomId, pluginId, packageId, artifactSha256 });
  if (!current || manifest.schemaVersion !== 2) throw new RoomPluginStorageError("plugin_invalid_binding");
  const descriptor = validateRoomPluginBindingDescriptor(current.descriptor, manifest, current);
  const { scene, resources, catalogRefs } = descriptor;
  if ((scene && !isDeepStrictEqual(scene, current.currentScene))
    || resources.some(ref => SCENE_CAPABILITIES.has(ref.capability) && !current.sceneInventory?.allows(scene, ref))
    || resources.some(ref => !current.availableResources.some(item => isDeepStrictEqual(item, ref)))
    || catalogRefs.some(ref => !current.availableCatalogRefs.some(item => isDeepStrictEqual(item, ref)))) {
    throw new RoomPluginStorageError("plugin_invalid_binding");
  }
  return descriptor;
}

export function pluginSessionRoles(current: RoomEffectActor): RoomPluginAccessRole[] {
  const roles: RoomPluginAccessRole[] = [current.role === "admin" ? "administrator" : current.role];
  if (current.isOwner) roles.push("owner");
  if (current.roomAdministratorAssignmentId) roles.push("administrator");
  return roles;
}

export type PluginChannelAction = { channel: string; kind: "read" } | { channel: string; kind: "command"; operation: string };

export function allowsPluginChannel(binding: StoredRoomPluginBinding, roles: readonly RoomPluginAccessRole[],
  action: PluginChannelAction): boolean {
  const descriptor = binding.descriptor;
  if (!binding.enabled || !descriptor) return false;
  const channel = descriptor.channels.find(item => item.name === action.channel);
  if (!channel) return false;
  const permissions = channel.permissions;
  if (action.kind === "read") {
    return descriptor.capabilities.includes("shared.snapshot.read")
      && roles.some(role => descriptor.readRoles.includes(role) && permissions.readRoles.includes(role));
  }
  if (action.kind !== "command" || typeof action.operation !== "string"
    || !descriptor.capabilities.includes("shared.command.send")) return false;
  if (!Object.hasOwn(descriptor.operationRoles, channel.name)) return false;
  const bindingRoles = descriptor.operationRoles[channel.name];
  if (!Object.hasOwn(bindingRoles, action.operation) || !Object.hasOwn(permissions.operationRoles, action.operation)) return false;
  return roles.some(role => permissions.operationRoles[action.operation].includes(role)
    && bindingRoles[action.operation].includes(role));
}

export function assertPluginIdentityFloor(minimum: number): void {
  if (!Number.isSafeInteger(minimum) || minimum < 2) throw new RoomPluginAccessError("plugin_identity_not_active");
}

export function pluginSessionGuard(actor: RoomPluginSessionActor, author = false): RoomEffectGuard {
  if (actor?.actorType !== "room-session" || !actor.proof) throw new RoomPluginAccessError("plugin_identity_not_active");
  return { ...actor.proof, expiresAtSeconds: actor.expiresAtSeconds, permission: "room.join",
    expectedRole: actor.serverAuthority?.role, expectedIsOwner: actor.serverAuthority?.isOwner,
    expectedAuthorityRevision: actor.serverAuthority?.revision,
    expectNoRoomAdministratorAssignment: !!actor.serverAuthority && actor.roomAdministratorAssignmentId === undefined,
    roomAdministratorAssignmentId: author || actor.serverAuthority ? actor.roomAdministratorAssignmentId : undefined };
}

export function assertPluginAuthor(current: RoomEffectActor, roomType: RoomRecord["roomType"], demo = false): void {
  if (demo || (current.role !== "host" && !(roomType === "personal" && current.isOwner) && !current.roomAdministratorAssignmentId)) {
    throw new RoomPluginAccessError("plugin_author_forbidden");
  }
}

export function assertPluginClock(actor: RoomPluginAuthorActor | undefined, now: () => number): void {
  if (actor?.actorType === "room-session") assertActorSession(actor, now());
}

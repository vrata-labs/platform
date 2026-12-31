import type { RoomPluginSchemaVersion } from "@vrata/room-plugin-sdk";
import { RoomPluginStorageError, type RoomPluginPackage, type RoomPluginRoomState, type RoomPluginScope,
  type RoomPluginRepository, type RoomPluginTransaction, type StoredRoomPluginBinding } from "./contracts.js";
import { assertValidPackageTransition, assertValidPluginSchemaThreshold,
  validatePersistedRoomPluginBinding, validatePersistedRoomPluginPackage } from "./format.js";
import { createRoomPluginStorage } from "./storage.js";
import { createRoomPluginAccess } from "./access.js";
import { assertPluginIdentityFloor, pluginSessionRoles } from "./access-policy.js";
import type { RoomEffectActor } from "../identity/effect-write-guard.js";
import { assertManagedAccessWindow } from "../identity/authority.js";
import type { RoomRecord } from "../storage-contracts.js";
import type { RoomPluginAuthorActor } from "./access-contracts.js";
import type { RoomMonitorChange } from "@vrata/shared-types";

interface MemoryRoomPlugins extends RoomPluginRoomState {
  packages: Map<string, RoomPluginPackage>;
  bindings: Map<string, StoredRoomPluginBinding>;
}
interface MemoryRoomLock { tail: Promise<void>; readers: Set<Promise<void>>; writers: number }

export function createMemoryRoomPlugins(getRoom: (roomId: string) => Pick<RoomRecord, "tenantId" | "sceneBundleUrl" | "referenceSceneArchiveUrl"> | undefined,
  access?: { minimum(): number; pluginSchemaVersion?(): RoomPluginSchemaVersion;
    check(actor: RoomPluginAuthorActor, author: boolean, server: boolean): string | void | RoomEffectActor; now(): number;
    roomInstance?(roomId: string): string | undefined;
    managedWindow?(roomId: string): RoomEffectActor["managedAccess"];
    recordPageChange?(roomId: string, change: RoomMonitorChange): void }) {
  const rooms = new Map<string, MemoryRoomPlugins>();
  const locks = new Map<string, MemoryRoomLock>();
  const key = (scope: RoomPluginScope) => JSON.stringify([scope.tenantId, scope.roomId]);
  async function withLock<T>(id: string, readOnly: boolean | undefined, operation: () => T | Promise<T>): Promise<T> {
    const lock = locks.get(id) ?? { tail: Promise.resolve(), readers: new Set<Promise<void>>(), writers: 0 };
    locks.set(id, lock);
    // Readers share the preceding writer fence; writers wait for all already-admitted readers.
    const previous = readOnly ? lock.tail : Promise.all([lock.tail, ...lock.readers]).then(() => undefined);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    if (readOnly) lock.readers.add(held);
    else { lock.writers++; lock.tail = previous.then(() => held); }
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (readOnly) lock.readers.delete(held);
      else lock.writers--;
      if (!lock.readers.size && !lock.writers) locks.delete(id);
    }
  }
  const repository: RoomPluginRepository = {
    async readRevision(scope) { return rooms.get(key(scope))?.revision ?? 0; },
    async transaction(scope, operation, options) {
      const id = key(scope);
      return withLock(id, options?.readOnly, async () => {
        let pluginSchemaVersion: RoomPluginSchemaVersion | undefined;
        let sessionRoles: RoomPluginTransaction["sessionRoles"];
        const roomInstance = access?.roomInstance?.(scope.roomId);
        const checkAccess = () => {
          if (!options?.access) return;
          if ("handler" in options.access) {
            if (options.access.handler !== null || !roomInstance
              || roomInstance !== access?.roomInstance?.(scope.roomId)) throw new Error("plugin_instance_changed");
            assertManagedAccessWindow(access.managedWindow?.(scope.roomId), access.now());
          }
          const minimum = access?.minimum() ?? 1;
          assertPluginIdentityFloor(minimum);
          pluginSchemaVersion = assertValidPluginSchemaThreshold(access?.pluginSchemaVersion?.() ?? 1, minimum);
          if (options.access.actor) {
            if (!access) throw new Error("plugin_access_not_configured");
            const current = access.check(options.access.actor, options.access.author === true, "handler" in options.access);
            if (typeof current !== "object") return current;
            if (options.access.channel && options.access.actor.actorType === "room-session") sessionRoles = pluginSessionRoles(current);
            return current.identity.identityId;
          }
        };
        const actorId = checkAccess();
        if (getRoom(scope.roomId)?.tenantId !== scope.tenantId) throw new RoomPluginStorageError("room_not_found");
        // Work on a private copy so a validation/error rolls back all metadata, like Postgres.
        const data: MemoryRoomPlugins = structuredClone(rooms.get(id) ?? { revision: 0, deleting: false, deletionId: null,
          cleanupPackageIds: [], packages: new Map(), bindings: new Map() });
        const state: RoomPluginRoomState = { revision: data.revision, deleting: data.deleting,
          deletionId: data.deletionId, cleanupPackageIds: [...data.cleanupPackageIds] };
        const writing = () => { checkAccess(); if (options?.readOnly) throw new Error("plugin_read_only_transaction"); };
        const validateBinding = (value: StoredRoomPluginBinding, direction: "read" | "write" = "read") => {
          const pkg = data.packages.get(value.packageId);
          if (!pkg) throw new RoomPluginStorageError("plugin_invalid_binding");
          return validatePersistedRoomPluginBinding(value, pkg, direction);
        };
        let pageChange: RoomMonitorChange | undefined;
        const tx: RoomPluginTransaction = {
          supportsRoomExecution: async generation => generation === null,
          roomInstance,
          get managedCutoffMs() { return access?.managedWindow?.(scope.roomId)?.cutoffMs; },
          get sceneBundleUrl() {
            const room = getRoom(scope.roomId);
            return room?.referenceSceneArchiveUrl ?? room?.sceneBundleUrl;
          },
          state,
          ...(pluginSchemaVersion !== undefined ? { pluginSchemaVersion } : {}),
          actorId: actorId ?? undefined,
          get sessionRoles() { return sessionRoles; },
          ...((options?.access?.actor?.actorType === "page-session" || options?.pageDeletion) && access?.recordPageChange ? {
            async recordPageChange(result) {
              writing();
              pageChange = { operation: "room-plugin", result, at: new Date(access.now()).toISOString() };
            }
          } : {}),
          checkAccess,
          async saveState() {
            writing();
            data.revision = state.revision;
            data.deleting = state.deleting;
            data.deletionId = state.deletionId;
            data.cleanupPackageIds = [...state.cleanupPackageIds];
          },
          async findVersion(pluginId, version) {
            const pkg = [...data.packages.values()].find(value => value.pluginId === pluginId && value.version === version);
            return structuredClone(pkg ?? null);
          },
          async getPackage(packageId) { return structuredClone(data.packages.get(packageId) ?? null); },
          async listPackages(includeDeleted = false) {
            return structuredClone([...data.packages.values()]
              .filter(value => includeDeleted || value.state !== "deleted")
              .sort((a, b) => a.packageId < b.packageId ? -1 : a.packageId > b.packageId ? 1 : 0));
          },
          async quota() { const values = [...data.packages.values()].filter(value => value.state !== "deleted"); return { count: values.length, bytes: values.reduce((sum, value) => sum + value.byteLength, 0), lifetimeCount: data.packages.size }; },
          async insertPackage(value) {
            writing();
            const normalized = validatePersistedRoomPluginPackage(value);
            if (normalized.tenantId !== scope.tenantId || normalized.roomId !== scope.roomId) {
              throw new RoomPluginStorageError("plugin_invalid_binding");
            }
            if (data.packages.has(normalized.packageId)
              || [...data.packages.values()].some(existing => existing.pluginId === normalized.pluginId && existing.version === normalized.version)) {
              throw new RoomPluginStorageError("plugin_version_conflict");
            }
            const storageKeyTaken = [...data.packages.values()].some(existing => existing.storageKey === normalized.storageKey)
              || [...rooms.entries()].some(([roomKey, roomData]) => roomKey !== id
                && [...roomData.packages.values()].some(existing => existing.storageKey === normalized.storageKey));
            if (storageKeyTaken) throw new RoomPluginStorageError("plugin_version_conflict");
            data.packages.set(normalized.packageId, structuredClone(normalized));
          },
          async setPackageState(packageId, state) {
            writing();
            const current = data.packages.get(packageId);
            if (!current) throw new RoomPluginStorageError("plugin_package_not_found");
            assertValidPackageTransition(current, { state });
            current.state = state;
          },
          async setUploadSettled(packageId) {
            writing();
            const current = data.packages.get(packageId);
            if (!current) throw new RoomPluginStorageError("plugin_package_not_found");
            assertValidPackageTransition(current, { uploadSettled: true });
            current.uploadSettled = true;
          },
          async listBindings() {
            return [...data.bindings.values()].map(value => validateBinding(value))
              .sort((a, b) => a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0);
          },
          async getBinding(pluginId) {
            const value = data.bindings.get(pluginId);
            return value ? validateBinding(value) : null;
          },
          async saveBinding(value) {
            writing();
            const normalized = validateBinding(value, "write");
            data.bindings.set(normalized.pluginId, structuredClone(normalized));
          },
          async deleteBinding(pluginId) { writing(); if (pluginId === undefined) data.bindings.clear(); else data.bindings.delete(pluginId); }
        };
        const result = await operation(tx);
        if (getRoom(scope.roomId)?.tenantId !== scope.tenantId) throw new RoomPluginStorageError("room_not_found");
        checkAccess();
        if (!options?.readOnly) rooms.set(id, structuredClone(data));
        if (pageChange) access?.recordPageChange?.(scope.roomId, pageChange);
        return structuredClone(result);
      });
    }
  };
  return {
    storage: createRoomPluginStorage(repository),
    access: createRoomPluginAccess(repository, access?.now),
    repository,
    withSceneChange<T>(scope: RoomPluginScope, write: (revokeBindings: () => void) => T): Promise<T> {
      const id = key(scope);
      return withLock(id, false, () => write(() => {
        const data = rooms.get(id);
        const boundToScene = [...(data?.bindings.values() ?? [])]
          .filter(binding => binding.enabled && binding.descriptor?.scene?.contentHash);
        if (!data || !boundToScene.length) return;
        if (data.revision >= Number.MAX_SAFE_INTEGER) throw new RoomPluginStorageError("plugin_revision_exhausted");
        const revision = ++data.revision;
        for (const binding of boundToScene) {
          binding.enabled = false;
          binding.generation = revision;
          binding.bindingRevision = revision;
        }
      }));
    },
    countEnabled(scope: RoomPluginScope): number {
      const data = rooms.get(key(scope));
      if (!data) return 0;
      return [...data.bindings.values()].filter(binding => binding.enabled && data.packages.get(binding.packageId)?.state === "ready").length;
    },
    assertDeletionIntent(scope: RoomPluginScope, deletionId: string) {
      const data = rooms.get(key(scope));
      if (getRoom(scope.roomId)?.tenantId !== scope.tenantId) throw new RoomPluginStorageError("room_not_found");
      if (!data?.deleting || data.deletionId !== deletionId) throw new RoomPluginStorageError("room_plugin_cleanup_pending");
    },
    /** Synchronous room-delete guard; never yields between inspection and the caller's map deletion. */
    assertRoomDeletable(scope: RoomPluginScope, deletionId?: string) {
      const id = key(scope);
      if (locks.has(id)) throw new RoomPluginStorageError("room_plugin_cleanup_pending");
      const data = rooms.get(id);
      if (deletionId !== undefined && data?.deletionId !== deletionId) throw new RoomPluginStorageError("room_plugin_cleanup_pending");
      if (data && ([...data.packages.values()].some(value => value.state !== "deleted") || data.bindings.size)) {
        throw new RoomPluginStorageError("room_plugin_cleanup_pending");
      }
      rooms.delete(id);
    }
  };
}

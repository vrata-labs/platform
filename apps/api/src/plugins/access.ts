import { extractRoomPluginV2ClientArtifact, validateRoomPluginArtifact, validateRoomPluginV2Artifact } from "@vrata/room-plugin-sdk/artifact";
import { admitsLocalPlugin, localPolicy, serverBindingPolicy, type PluginScene } from "./local-binding.js";
import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import { assertSharedRuntimeFits } from "./http-dto.js";
import type { ServerPluginSnapshot } from "./access-contracts.js";
import { isDeepStrictEqual } from "node:util";
import { RoomPluginAccessError, type RoomPluginAccessFactory, type RoomPluginAuthorActor, type RoomPluginCleanupTicket,
  type RoomPluginContentAccess, type RoomPluginContentTicket, type RoomPluginRuntimeSnapshot,
  type RoomPluginSessionActor, type RoomPluginUploadTicket } from "./access-contracts.js";
import { ROOM_PLUGIN_ACCESS_ROLES, RoomPluginStorageError, type RoomPluginPackage, type RoomPluginRepository, type RoomPluginScope,
  type RoomPluginTransaction, type StoredRoomPluginBinding } from "./contracts.js";
import { allowsPluginChannel, bindingDescriptorSha256, pluginSessionGuard, resolvePluginBinding,
  type RoomPluginBindingPolicy } from "./access-policy.js";
import { authorUploadPolicy, createRoomPluginStorage, roomPluginPrefix } from "./storage.js";

interface Upload { scope: RoomPluginScope; package: RoomPluginPackage; owner: object; disposition: RoomPluginUploadTicket["disposition"];
  outcome?: "acked" | "rejected" }
interface Cleanup { scope: RoomPluginScope; package: RoomPluginPackage; pageDeletion?: boolean }

function invalidTicket(): never { throw new RoomPluginAccessError("plugin_ticket_invalid"); }
const open = (tx: RoomPluginTransaction) => { if (tx.state.deleting) throw new RoomPluginStorageError("room_plugin_cleanup_pending"); };
const check = (tx: RoomPluginTransaction) => tx.checkAccess?.();
function release<T>(tx: RoomPluginTransaction, send: (value: T) => undefined, value: T, current?: () => boolean): void {
  if (typeof send !== "function" || send.constructor.name === "AsyncFunction") throw new Error("plugin_release_callback_not_synchronous");
  check(tx);
  if (current && !current()) throw new RoomPluginAccessError("plugin_binding_changed");
  if (send(value) !== undefined) throw new Error("plugin_release_callback_not_synchronous");
}
function samePackage(current: RoomPluginPackage, admitted: RoomPluginPackage): boolean {
  return current.tenantId === admitted.tenantId && current.roomId === admitted.roomId && current.packageId === admitted.packageId
    && current.pluginId === admitted.pluginId && current.version === admitted.version && current.artifactSha256 === admitted.artifactSha256
    && current.storageKey === admitted.storageKey && current.backendFingerprint === admitted.backendFingerprint && current.byteLength === admitted.byteLength;
}
async function ticketPackage(tx: RoomPluginTransaction, admitted: RoomPluginPackage): Promise<RoomPluginPackage> {
  const current = await tx.getPackage(admitted.packageId);
  if (!current || !samePackage(current, admitted)) invalidTicket();
  return current;
}
function bound(binding: StoredRoomPluginBinding, value: RoomPluginPackage | null): value is RoomPluginPackage {
  return binding.enabled && value !== null && value.state === "ready" && value.uploadSettled
    && binding.tenantId === value.tenantId && binding.roomId === value.roomId && binding.packageId === value.packageId
    && binding.pluginId === value.pluginId && binding.version === value.version && binding.artifactSha256 === value.artifactSha256;
}
function sameBinding(current: StoredRoomPluginBinding, admitted: StoredRoomPluginBinding): boolean {
  return current.bindingId === admitted.bindingId && current.generation === admitted.generation && current.bindingRevision === admitted.bindingRevision
    && current.packageId === admitted.packageId && current.pluginId === admitted.pluginId && current.version === admitted.version
    && current.artifactSha256 === admitted.artifactSha256;
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}
/** Non-enumerable server-only members prevent accidental JSON DTO serialization. Ticket identity is checked separately. */
function opaque<T>(members: object): T {
  const ticket = Object.create(null);
  for (const [key, value] of Object.entries(members)) Object.defineProperty(ticket, key, { value: freeze(structuredClone(value)) });
  return Object.freeze(ticket) as T;
}

type ContentTransaction = <T>(operation: (tx: RoomPluginTransaction) => Promise<T>) => Promise<T>;

function boundContent<T>(transact: ContentTransaction,
  allowed: (tx: RoomPluginTransaction, binding: StoredRoomPluginBinding, pkg: RoomPluginPackage) => boolean,
  select: (bytes: Uint8Array, pkg: RoomPluginPackage) => T, current?: () => boolean): RoomPluginContentAccess<T> {
  // Each reader owns a separate ticket namespace, including readers for different parts of one package.
  const tickets = new WeakSet<RoomPluginContentTicket>();
  return {
    async prepareBoundContent(packageId) {
      const admitted = await transact(async tx => {
        const pkg = await tx.getPackage(packageId);
        const binding = pkg && await tx.getBinding(pkg.pluginId);
        check(tx);
        if (!binding || !bound(binding, pkg) || !allowed(tx, binding, pkg)) {
          throw new RoomPluginAccessError("plugin_content_not_bound");
        }
        return { package: pkg, binding, revision: tx.state.revision };
      });
      const ticket = opaque<RoomPluginContentTicket>(admitted);
      tickets.add(ticket);
      return ticket;
    },
    async releaseBoundContent(ticket, original, send) {
      if (!tickets.has(ticket)) invalidTicket();
      const bytes = new Uint8Array(original);
      const part = select(bytes, ticket.package);
      if (bytes.byteLength !== ticket.package.byteLength) throw new RoomPluginAccessError("plugin_binding_changed");
      await transact(async tx => {
        const pkg = await tx.getPackage(ticket.package.packageId);
        const binding = await tx.getBinding(ticket.binding.pluginId);
        check(tx);
        if (tx.state.revision !== ticket.revision || !binding || !bound(binding, pkg)
          || !sameBinding(binding, ticket.binding) || !samePackage(pkg, ticket.package)
          || !isDeepStrictEqual(binding.descriptor, ticket.binding.descriptor)
          || !isDeepStrictEqual(pkg.manifest, ticket.package.manifest) || !allowed(tx, binding, pkg)) {
          throw new RoomPluginAccessError("plugin_binding_changed");
        }
        release(tx, send, part, current);
      });
    }
  };
}

type ModuleTarget = Pick<StoredRoomPluginBinding, "tenantId" | "roomId" | "bindingId" | "generation">;

// Not installed on the R access factory, even when reading a database already at threshold 2.
function moduleReader<T>(repository: RoomPluginRepository, policy: RoomPluginBindingPolicy, target: ModuleTarget,
  actor: RoomPluginSessionActor | undefined,
  admit: (tx: RoomPluginTransaction, binding: StoredRoomPluginBinding) => boolean,
  select: (bytes: Uint8Array, pkg: RoomPluginPackage) => T) {
  const { tenantId, roomId, bindingId, generation } = target;
  const transact: ContentTransaction = operation => repository.transaction({ tenantId, roomId },
    async tx => { open(tx); return operation(tx); }, { readOnly: true, access: actor ? { actor, channel: true } : {} });
  return boundContent(transact, (tx, binding, pkg) => {
    if (tx.pluginSchemaVersion !== 2 || pkg.manifest.schemaVersion !== 2 || !binding.descriptor
      || binding.tenantId !== tenantId || binding.roomId !== roomId
      || binding.bindingId !== bindingId || binding.generation !== generation) return false;
    return bindingDescriptorSha256(resolvePluginBinding(policy, pkg)) === bindingDescriptorSha256(binding.descriptor)
      && admit(tx, binding);
  }, select);
}

export function clientModuleReader(repository: RoomPluginRepository, policy: RoomPluginBindingPolicy,
  target: ModuleTarget, original: RoomPluginSessionActor) {
  const actor = structuredClone(original);
  pluginSessionGuard(actor);
  if (actor.proof.tenantId !== target.tenantId || actor.proof.roomId !== target.roomId) invalidTicket();
  return moduleReader(repository, policy, target, actor,
    (tx, binding) => tx.sessionRoles?.some(role => binding.descriptor!.readRoles.includes(role)) === true,
    clientPart);
}

function clientPart(bytes: Uint8Array, pkg: RoomPluginPackage) {
  const client = extractRoomPluginV2ClientArtifact(bytes, pkg.artifactSha256);
  if (!isDeepStrictEqual(structuredClone(client.artifact.manifest), pkg.manifest)) invalidTicket();
  const { sourceArtifactSha256, clientPartSha256, clientSha256 } = client;
  return { bytes: client.bytes, sourceArtifactSha256, clientPartSha256, clientSha256 };
}

/** Internal only. The service must still own this exact binding generation at release. */
export function roomModuleReader(repository: RoomPluginRepository, policy: RoomPluginBindingPolicy,
  target: ModuleTarget, active: (scope: ModuleTarget) => boolean) {
  return moduleReader(repository, policy, target, undefined, (_tx, binding) => {
    const { tenantId, roomId, bindingId, generation, descriptor } = binding;
    return descriptor!.capabilities.includes("room.execute") && descriptor!.channels.some(channel => channel.owner === "room")
      && active({ tenantId, roomId, bindingId, generation }) === true;
  }, roomPart);
}

function roomPart(bytes: Uint8Array, pkg: RoomPluginPackage) {
  const { artifact, roomSha256 } = validateRoomPluginV2Artifact(bytes, pkg.artifactSha256);
  if (!artifact.room || !roomSha256 || !isDeepStrictEqual(structuredClone(artifact.manifest), pkg.manifest)) invalidTicket();
  return { bytes: new TextEncoder().encode(artifact.room), roomSha256 };
}

export function createRoomPluginAccess(repository: RoomPluginRepository, now = Date.now,
  uploadPolicy = authorUploadPolicy, bindingPolicy?: RoomPluginBindingPolicy): RoomPluginAccessFactory {
  const uploads = new WeakMap<object, Upload>();
  const cleanups = new WeakMap<object, Cleanup>();
  const cleanupTicket = (value: RoomPluginPackage, pageDeletion?: boolean): RoomPluginCleanupTicket => {
    const ticket = opaque<RoomPluginCleanupTicket>({ package: value });
    cleanups.set(ticket, { scope: { tenantId: value.tenantId, roomId: value.roomId }, package: structuredClone(value), pageDeletion });
    return ticket;
  };
  const upload = (ticket: RoomPluginUploadTicket, owner?: object): Upload => {
    const value = uploads.get(ticket);
    if (!value || owner && value.owner !== owner) invalidTicket();
    return value;
  };
  // These tickets complete previously authorized I/O. Only author transactions can publish or change bindings.
  const continuation = <T>(value: Cleanup, operation: (tx: RoomPluginTransaction) => Promise<T>) =>
    repository.transaction(value.scope, tx => {
      // Committed room deletion must still drain outstanding writers after a policy restore.
      if (!tx.state.deleting && value.package.manifest.schemaVersion === 2) {
        uploadPolicy.assertWritable(value.package.manifest.schemaVersion, tx.pluginSchemaVersion);
      }
      return operation(tx);
    }, {
      pageDeletion: value.pageDeletion,
      // Lock the v2 threshold without requiring the original author's now-revocable session.
      access: value.package.manifest.schemaVersion === 2 ? {} : undefined
    });
  // Reuse T04 reducers on the already-held transaction. This facade never escapes and never calls the pool again.
  const metadata = (tx: RoomPluginTransaction, scene?: PluginScene, removeV2 = false, room = false, external = true) =>
    createRoomPluginStorage({ transaction: (_scope, operation) => operation(tx) },
      { resumeSettledUploads: true, uploadPolicy, bindingPolicy, local: { scene, removeV2, room, external } });
  const actorScope = (actor: RoomPluginAuthorActor): RoomPluginScope => {
    if (actor?.actorType !== "room-session" && actor?.actorType !== "administrator" && actor?.actorType !== "page-session") {
      throw new RoomPluginAccessError("plugin_author_forbidden");
    }
    if (actor.actorType === "room-session") pluginSessionGuard(actor);
    const scope = actor.actorType === "room-session" ? actor.proof : actor.scope;
    const owned = { tenantId: scope.tenantId, roomId: scope.roomId };
    roomPluginPrefix(owned);
    return owned;
  };
  return {
    uploadPolicy,
    server(original, registration, scene) {
      pluginSessionGuard(original);
      const actor = structuredClone(original), scope = actorScope(actor), handler = structuredClone(registration);
      const leaseLimit = (tx: RoomPluginTransaction) => Math.min(now() + ROOM_PLUGIN_LIMITS.bindingLeaseMs,
        actor.expiresAtSeconds * 1000, tx.managedCutoffMs ?? Infinity);
      const transact: ContentTransaction = operation => repository.transaction(scope, async tx => {
        open(tx);
        if (!tx.roomInstance || tx.pluginSchemaVersion !== 2) throw new RoomPluginAccessError("plugin_content_not_bound");
        return operation(tx);
      }, { readOnly: true, access: { actor, channel: true, handler } });
      const eligible = (tx: RoomPluginTransaction, binding: StoredRoomPluginBinding, pkg: RoomPluginPackage) => {
        const descriptor = binding.descriptor;
        if (!descriptor || pkg.manifest.schemaVersion !== 2) return false;
        if (descriptor.owner === "external") {
          if (!descriptor.capabilities.includes("shared.snapshot.read") || pkg.manifest.roomSha256
            || (!handler && descriptor.capabilities.includes("shared.command.send"))) return false;
        } else if (!descriptor.capabilities.includes("room.execute") || !descriptor.channels.some(c => c.owner === "room")
          || !pkg.manifest.roomSha256) return false;
        const policy = bindingPolicy ?? (() => serverBindingPolicy(tx, binding, scene));
        try {
          return bindingDescriptorSha256(resolvePluginBinding(policy, pkg)) === bindingDescriptorSha256(descriptor);
        } catch (error) {
          if (error instanceof RoomPluginStorageError && error.code === "plugin_invalid_binding") return false;
          throw error;
        }
      };
      return {
        async authorize(request, capture, phase) {
          const { roomInstance, revision, bindingId, generation, packageId, artifactSha256, descriptorSha256,
            leaseExpiresAtMs, action } = structuredClone(request);
          if (!actor.serverAuthority || !Number.isSafeInteger(leaseExpiresAtMs) || now() >= leaseExpiresAtMs
            || (action.kind !== "command" && action.kind !== "subscribe" && action.kind !== "outcome")
            || (action.kind === "outcome" && action.senderIdentityId !== actor.proof.identityId)) return false;
          const allowed = await transact(async tx => {
            // Only a result already received from the owner may outlive an unrelated library edit.
            const releasing = phase === "external-result" && action.kind === "outcome";
            if (tx.roomInstance !== roomInstance || (releasing ? tx.state.revision < revision : tx.state.revision !== revision)) return false;
            const pkg = await tx.getPackage(packageId);
            if (!pkg || pkg.artifactSha256 !== artifactSha256) return false;
            const binding = await tx.getBinding(pkg.pluginId);
            if (!binding?.descriptor || binding.bindingId !== bindingId || binding.generation !== generation
              || !bound(binding, pkg) || bindingDescriptorSha256(binding.descriptor) !== descriptorSha256
              || (action.kind === "outcome" && !binding.descriptor.capabilities.includes("shared.command.send"))
              || !eligible(tx, binding, pkg)) return false;
            const channel = binding.descriptor.channels.find(c => c.name === action.channel);
            if (!channel || (releasing && channel.owner !== "external")) return false;
            if (channel.owner === "external" && action.kind !== "subscribe") {
              const ref = binding.descriptor.catalogRefs.find(r => r.logicalName === channel.catalogRef);
              if (!handler || ref?.access !== "write" || (action.kind === "command" && !capture)) return false;
            }
            // Memory authority can change during either read. No await between the fence and the matrix.
            check(tx);
            const permitted = now() < leaseExpiresAtMs && leaseExpiresAtMs <= leaseLimit(tx)
              && (channel.owner !== "external" || allowsPluginChannel(binding, tx.sessionRoles ?? [], { kind: "read", channel: channel.name }))
              && allowsPluginChannel(binding, tx.sessionRoles ?? [], action.kind === "command"
                ? action : { kind: "read", channel: action.channel });
            if (permitted && capture) {
              const ref = binding.descriptor.catalogRefs.find(r => r.logicalName === channel.catalogRef);
              if (!ref || channel.owner !== "external" || pkg.manifest.schemaVersion !== 2) return false;
              capture({ ref, manifest: pkg.manifest, scope: { tenantId: scope.tenantId, roomInstance,
                bindingId, generation, channel: channel.name } });
            }
            return permitted;
          });
          return allowed && now() < leaseExpiresAtMs;
        },
        snapshot: send => transact(async tx => {
          const candidates: { binding: StoredRoomPluginBinding; pkg: RoomPluginPackage }[] = [];
          const bindings: ServerPluginSnapshot["bindings"] = [];
          const installed = await tx.listBindings();
          for (const binding of installed) {
            if (!binding.enabled || !binding.descriptor?.channels.length) continue;
            const pkg = await tx.getPackage(binding.packageId);
            if (bound(binding, pkg)) candidates.push({ binding, pkg });
          }
          // In memory the scene can change across awaits. Check every grant synchronously up to release.
          for (const { binding, pkg } of candidates) {
            if (!binding.descriptor || pkg.manifest.schemaVersion !== 2 || !eligible(tx, binding, pkg)) continue;
            const { bindingId, generation, packageId, artifactSha256, config } = binding;
            bindings.push({ bindingId, generation, packageId, artifactSha256, config, manifest: pkg.manifest,
              ...(binding.descriptor.owner === "external" && binding.descriptor.capabilities.includes("shared.command.send")
                ? { externalCommandEnabled: true } : {}),
              channels: binding.descriptor.channels.map(({ name: channel, permissions }) => ({
                name: channel,
                readers: ROOM_PLUGIN_ACCESS_ROLES.filter(role => allowsPluginChannel(binding, [role], { kind: "read", channel })),
                commands: Object.keys(permissions.operationRoles).sort().map(operation => ({
                  name: operation, roles: ROOM_PLUGIN_ACCESS_ROLES.filter(role =>
                    allowsPluginChannel(binding, [role], { kind: "command", channel, operation }))
                }))
              })),
              ...(pkg.manifest.roomSha256 ? { roomSha256: pkg.manifest.roomSha256 } : {}),
              descriptorSha256: bindingDescriptorSha256(binding.descriptor) });
          }
          release(tx, send, { roomInstance: tx.roomInstance!, revision: tx.state.revision, bindings,
            installedBindingIds: installed.map(binding => binding.bindingId),
            leaseExpiresAtMs: leaseLimit(tx) });
        }),
        module(target) {
          const { roomInstance, revision, bindingId, generation, leaseExpiresAtMs } = target;
          return boundContent(transact, (tx, binding, pkg) => tx.roomInstance === roomInstance && tx.state.revision === revision
            && binding.bindingId === bindingId && binding.generation === generation && now() < leaseExpiresAtMs
            && leaseExpiresAtMs <= leaseLimit(tx)
            && !!(pkg.manifest.schemaVersion === 2 && pkg.manifest.roomSha256)
            && eligible(tx, binding, pkg), roomPart, () => now() < leaseExpiresAtMs);
        }
      };
    },
    author(original, client) {
      const shared = client?.shared ?? true;
      const external = client?.external ?? true;
      const visible = (binding?: StoredRoomPluginBinding | null) =>
        (!binding?.descriptor?.channels.length || shared) && (binding?.descriptor?.owner !== "external" || external);
      const actor = structuredClone(original), scope = actorScope(actor), owner = {};
      const transact = <T>(operation: (tx: RoomPluginTransaction) => Promise<T>, readOnly = false) =>
        repository.transaction(scope, async tx => { open(tx); return operation(tx); }, { readOnly, access: { actor, author: true } });
      return {
        authorize: () => transact(async tx => tx.actorId, true),
        async reservePackage(bytes, fingerprint) {
          const result = await transact(tx => metadata(tx).reservePackage(scope, bytes, fingerprint));
          const disposition = result.created ? "write" : result.package.state === "ready" ? "ready" : "resume";
          const ticket = opaque<RoomPluginUploadTicket>({ package: result.package, disposition });
          uploads.set(ticket, { scope, package: structuredClone(result.package), owner, disposition });
          return ticket;
        },
        async publishPackage(ticket) {
          const admitted = upload(ticket, owner);
          return transact(async tx => {
            const current = await ticketPackage(tx, admitted.package);
            if (current.state !== "ready" && current.state !== "reserved") throw new RoomPluginStorageError("plugin_invalid_transition");
            const result = current.state === "ready" ? "unchanged" : "updated";
            const value = await metadata(tx).publishPackage(scope, current.packageId);
            await tx.recordPageChange?.(result);
            return value;
          });
        },
        async putBinding(pluginId, input, expected, scene, generation) {
          const owned = input.schemaVersion === 2 ? structuredClone(input) : input;
          return transact(async tx => {
            if (!visible(await tx.getBinding(pluginId))) {
              throw new RoomPluginStorageError("plugin_invalid_binding");
            }
            const room = shared && generation !== undefined && await tx.supportsRoomExecution?.(generation);
            const result = await metadata(tx, scene, false, room, external).putBinding(scope, pluginId, owned, expected);
            const updated = result.bindings.find(binding => binding.pluginId === pluginId);
            if (!visible(updated)) throw new RoomPluginStorageError("plugin_invalid_binding");
            // Still inside the room transaction: reject the whole change before publication.
            if (owned.enabled && (!room || generation === null)) {
              const descriptor = updated?.descriptor;
              if (descriptor?.owner === "external" && descriptor.capabilities.includes("shared.command.send")) {
                throw new RoomPluginStorageError("plugin_invalid_binding");
              }
            }
            if (owned.enabled && !bindingPolicy) assertSharedRuntimeFits(scope.roomId, result.bindings);
            await tx.recordPageChange?.(result.revision === expected ? "unchanged" : "updated");
            return result;
          });
        },
        removeBinding: (pluginId, expected, format) => transact(async tx => {
          const previous = await tx.getBinding(pluginId);
          if (!visible(previous)) throw new RoomPluginStorageError("plugin_invalid_binding");
          const result = await metadata(tx, undefined, format === 2).removeBinding(scope, pluginId, expected);
          await tx.recordPageChange?.(previous ? "updated" : "unchanged");
          return { ...result, previous: previous ? { version: previous.version, artifactSha256: previous.artifactSha256 } : undefined };
        }),
        async beginPackageDeletion(packageId, format = 1) {
          const value = await transact(async tx => {
            const current = await tx.getPackage(packageId);
            if (!current || current.manifest.schemaVersion !== format) throw new RoomPluginStorageError("plugin_package_not_found");
            if (format === 2) {
              if (!current.uploadSettled || (current.state !== "cleanup-pending"
                && !(current.state === "ready" && tx.pluginSchemaVersion === 2))) {
                throw new RoomPluginStorageError("plugin_package_not_found");
              }
              uploadPolicy.assertWritable(format, tx.pluginSchemaVersion);
            }
            return metadata(tx).beginPackageDeletion(scope, packageId);
          });
          return cleanupTicket(value, actor.actorType === "page-session");
        },
        releaseLibrary: (send, scene, generation) => transact(async tx => {
          const packages = await tx.listPackages(), bindings = await tx.listBindings();
          const room = shared && generation !== undefined && await tx.supportsRoomExecution?.(generation);
          release(tx, send, { revision: tx.state.revision, packages,
            bindings: bindings.filter(visible),
            ...(tx.pluginSchemaVersion === 2 ? { local: localPolicy(tx, scope.roomId, scene, room, external) } : {}) });
        }, true)
      };
    },
    runtime(original, scene) {
      // Administrator tokens do not become room runtime credentials, even if a JS caller bypasses the type.
      pluginSessionGuard(original);
      const actor: RoomPluginSessionActor = structuredClone(original), scope = actorScope(actor);
      const transact = <T>(operation: (tx: RoomPluginTransaction) => Promise<T>) =>
        repository.transaction(scope, async tx => { open(tx); return operation(tx); }, { readOnly: true, access: { actor } });
      const localRead: ContentTransaction = operation => repository.transaction(scope,
        async tx => { open(tx); return operation(tx); }, { readOnly: true, access: { actor, channel: true } });
      return {
        client: (bindingId, generation) => boundContent(localRead, (tx, binding, pkg) =>
          binding.bindingId === bindingId && binding.generation === generation && admitsLocalPlugin(tx, binding, pkg, scene),
          clientPart),
        async allowsChannel(pluginId, bindingId, generation, action) {
          if (!bindingPolicy) return false;
          const requested = structuredClone(action);
          return repository.transaction(scope, async tx => {
            open(tx);
            if (tx.pluginSchemaVersion !== 2) return false;
            const binding = await tx.getBinding(pluginId);
            if (!binding?.descriptor || binding.bindingId !== bindingId || binding.generation !== generation) return false;
            const pkg = await tx.getPackage(binding.packageId);
            if (!bound(binding, pkg)) return false;
            check(tx);
            if (!allowsPluginChannel(binding, tx.sessionRoles ?? [], requested)) return false;
            try {
              return bindingDescriptorSha256(resolvePluginBinding(bindingPolicy, pkg)) === bindingDescriptorSha256(binding.descriptor);
            } catch (error) {
              if (error instanceof RoomPluginStorageError && error.code === "plugin_invalid_binding") return false;
              throw error;
            }
          }, { readOnly: true, access: { actor, channel: true } });
        },
        releaseSnapshot: (send, withShared = false, withExternal = false) => localRead(async tx => {
          const candidates: { binding: StoredRoomPluginBinding; pkg: RoomPluginPackage }[] = [];
          const local: NonNullable<RoomPluginRuntimeSnapshot["local"]> = new Map();
          for (const binding of await tx.listBindings()) {
            const pkg = await tx.getPackage(binding.packageId);
            if (!bound(binding, pkg)) continue;
            candidates.push({ binding, pkg });
          }
          // Memory refreshes session roles on checkAccess. Do not await between this check and release.
          check(tx);
          for (const { binding, pkg } of candidates) {
            if (!withShared && binding.descriptor?.channels.length) continue;
            if (!withExternal && binding.descriptor?.owner === "external") continue;
            if (pkg.manifest.schemaVersion === 2 && admitsLocalPlugin(tx, binding, pkg, scene)) {
              const roles = tx.sessionRoles ?? [];
              const poses = new Map(pkg.manifest.capabilities?.filter(req => req.capability === "motion.bind" && req.resource &&
                binding.descriptor!.resources.some(ref => ref.capability === req.capability && ref.logicalName === req.name
                  && ref.protocolVersion === req.version))
                .map(req => [req.resource, req.name]));
              const shared = binding.descriptor!.channels.filter(({ name }) =>
                allowsPluginChannel(binding, roles, { kind: "read", channel: name })).map(({ name, permissions }) => ({
                  name, ...(poses.has(name) ? { motion: poses.get(name) } : {}), commands: Object.keys(permissions.operationRoles).filter(operation =>
                    allowsPluginChannel(binding, roles, { kind: "command", channel: name, operation }))
                }));
              local.set(binding.packageId, { clientSha256: pkg.manifest.clientSha256,
                ...(shared.length ? { shared } : {}),
                ...(binding.descriptor?.scene && scene ? { scene: { manifestSha256: scene.manifestSha256, assetSha256: scene.assetSha256 } } : {}) });
            }
          }
          const leaseExpiresAtMs = Math.min(now() + ROOM_PLUGIN_LIMITS.bindingLeaseMs, actor.expiresAtSeconds * 1000);
          release(tx, send, { revision: tx.state.revision, bindings: candidates.map(item => item.binding),
            leaseExpiresAtMs, ...(local.size ? { local } : {}) });
        }),
        ...boundContent(transact, (_tx, binding, pkg) => !binding.descriptor && pkg.manifest.schemaVersion === 1,
          (bytes, pkg) => validateRoomPluginArtifact(bytes, pkg.artifactSha256).bytes)
      };
    },
    continuation: {
      async settleUpload(ticket, outcome) {
        const admitted = upload(ticket);
        if (admitted.disposition !== "write" || !["acked", "rejected"].includes(outcome)
          || admitted.outcome && admitted.outcome !== outcome) invalidTicket();
        // The caller asserts the original writer's known terminal result, not blob existence or elapsed time.
        admitted.outcome = outcome;
        const value = await continuation(admitted, async tx => {
          const current = await ticketPackage(tx, admitted.package);
          if (current.state === "reserved") {
            if (!current.uploadSettled) await tx.setUploadSettled(current.packageId);
            if (outcome === "rejected" || tx.state.deleting) {
              await tx.setPackageState(current.packageId, "cleanup-pending");
              return { ...current, state: "cleanup-pending" as const, uploadSettled: true };
            }
            return null;
          }
          return current.state === "cleanup-pending" && current.uploadSettled ? current : null;
        });
        return value ? cleanupTicket(value) : null;
      },
      async abandonUnpublished(ticket) {
        const admitted = upload(ticket);
        const value = await continuation(admitted, async tx => {
          const current = await ticketPackage(tx, admitted.package);
          // A concurrent authorized resume may have published: never compensate a now-ready artifact.
          if (current.state === "ready" || current.state === "deleted") return null;
          if (!current.uploadSettled) throw new RoomPluginStorageError("plugin_upload_pending");
          if (current.state === "reserved") await tx.setPackageState(current.packageId, "cleanup-pending");
          return { ...current, state: "cleanup-pending" as const };
        });
        return value ? cleanupTicket(value) : null;
      },
      async confirmDeletion(ticket) {
        const admitted = cleanups.get(ticket);
        if (!admitted) invalidTicket();
        await continuation(admitted, async tx => {
          const current = await ticketPackage(tx, admitted.package);
          const result = current.state === "deleted" ? "unchanged" : "updated";
          await metadata(tx).confirmPackageDeletion(admitted.scope, admitted.package.packageId);
          if (admitted.pageDeletion) await tx.recordPageChange?.(result);
        });
      }
    }
  };
}

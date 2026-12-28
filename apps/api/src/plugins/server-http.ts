import type { ServerResponse } from "node:http";
import { IdentityStorageError } from "../identity/contracts.js";
import type { VerifiedRoomRequestV2 } from "../identity/http-authority.js";
import type { Storage } from "../storage-contracts.js";
import { json } from "../http-responses.js";
import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import { PluginHandlerReplaced, type PluginHandler, type ServerPluginAuthorization } from "./access-contracts.js";
import type { RoomPluginBlobStorage } from "./blob-storage.js";
import { loadPluginScene } from "./local-binding.js";
import { releasePackagePart } from "./package-http-service.js";
import { readExternal, type ExternalRead } from "./external-reader.js";
import { isExternalUuid as uuid, recoverExternal, writeExternal } from "./external-writer.js";

interface ServerRequest {
  handler: PluginHandler;
  roomInstance: string;
  sessionId: string;
  readExternal?: true;
  writeExternal?: { command: unknown; expiresAtMs: number; keyExpiresAtMs: number; connection: string };
  recoverExternal?: { attempt: number; commandId?: string };
  authorize?: Omit<ServerPluginAuthorization, "roomInstance"> & {
    identityId: string; authorityRevision: number; roomAdministratorAssignmentId: string | null;
  };
  module?: { bindingId: string; generation: number; packageId: string; revision: number; leaseExpiresAtMs: number };
}

function validAuthorization(value: NonNullable<ServerRequest["authorize"]>) {
  const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  if (!uuid(value?.bindingId) || !uuid(value.packageId) || !hash(value.artifactSha256) || !hash(value.descriptorSha256)
    || Object.keys(value).some(key => !["bindingId", "packageId", "artifactSha256", "descriptorSha256",
      "generation", "revision", "leaseExpiresAtMs", "identityId", "authorityRevision", "roomAdministratorAssignmentId", "action"].includes(key))
    || !Number.isSafeInteger(value.generation) || !Number.isSafeInteger(value.revision)
    || !Number.isSafeInteger(value.leaseExpiresAtMs) || !Number.isSafeInteger(value.authorityRevision)
    || typeof value.identityId !== "string" || typeof value.action?.channel !== "string") return false;
  const action = value.action;
  switch (action.kind) {
    case "subscribe": return Object.keys(action).length === 2;
    case "outcome": return Object.keys(action).length === 3 && typeof action.senderIdentityId === "string";
    case "command": return Object.keys(action).length === 3 && typeof action.operation === "string";
    default: return false;
  }
}

/** Entered only after service authentication and resolution of the original RS2 session. */
export async function releaseServerPlugins(storage: Storage, session: VerifiedRoomRequestV2, input: unknown,
  response: ServerResponse, getBlobs: () => RoomPluginBlobStorage) {
  response.setHeader("cache-control", "no-store");
  const { handler, roomInstance, sessionId, module, authorize, readExternal: read, writeExternal: write,
    recoverExternal: recovery } = (input ?? {}) as ServerRequest;
  if (!roomInstance || roomInstance !== session.roomInstance || sessionId !== session.sessionId
    || (authorize !== undefined && (module !== undefined || !validAuthorization(authorize)))
    || (read !== undefined && (read !== true || authorize?.action.kind !== "subscribe"))
    || (write !== undefined && (!handler || authorize?.action.kind !== "command" || !Number.isSafeInteger(write?.expiresAtMs)
      || !Number.isSafeInteger(write.keyExpiresAtMs) || write.keyExpiresAtMs < write.expiresAtMs || !uuid(write?.connection)))
    || (recovery !== undefined && (!handler || authorize?.action.kind !== "outcome" || !recovery || typeof recovery !== "object"
      || !Number.isSafeInteger(recovery.attempt) || recovery.attempt < 1
      || Array.isArray(recovery) || (recovery.commandId !== undefined && !uuid(recovery.commandId))))
    || (handler !== null && (!uuid(handler?.instanceId) || typeof handler.generation !== "string"
      || !/^[1-9]\d{0,18}$/.test(handler.generation)))
    || (module !== undefined && (!uuid(module?.bindingId) || !uuid(module?.packageId)
      || !Number.isSafeInteger(module.generation) || !Number.isSafeInteger(module.revision)
      || !Number.isSafeInteger(module.leaseExpiresAtMs)))) {
    return json(response, 400, { error: "invalid_plugin_request" });
  }
  const { tenantId, roomId } = session.room;
  const { identityId, participantId, authEpoch } = session.identity;
  const actor = { actorType: "room-session" as const, proof: { tenantId, roomId, identityId, participantId, authEpoch },
    expiresAtSeconds: session.expiresAtSeconds };
  const denied = () => json(response, 403, { error: "plugin_action_denied" });
  let deliveryUnknown = false;
  try {
    if (authorize) {
      if (authorize.identityId !== identityId || authorize.authorityRevision !== session.authority.revision
        || authorize.roomAdministratorAssignmentId !== (session.roomAdministratorAssignmentId ?? null)) return denied();
      const { leaseExpiresAtMs } = authorize;
      const remaining = leaseExpiresAtMs - Date.now();
      if (remaining <= 0 || remaining > ROOM_PLUGIN_LIMITS.bindingLeaseMs) return denied();
      const cancellation = new AbortController();
      const cancel = () => cancellation.abort();
      response.once("close", cancel);
      const decide = async (capture?: (target: ExternalRead) => void, action = authorize.action,
        phase?: "external-result") => {
        const scene = await loadPluginScene(storage, roomId);
        if (Date.now() >= leaseExpiresAtMs || response.destroyed || cancellation.signal.aborted) return false;
        return storage.roomPluginAccess.server({ ...actor,
          serverAuthority: { role: session.role, isOwner: session.isOwner, revision: session.authority.revision },
          roomAdministratorAssignmentId: session.roomAdministratorAssignmentId
        }, handler, scene).authorize({ ...authorize, roomInstance, action }, capture, phase);
      };
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<false>(resolve => { timer = setTimeout(() => { cancel(); resolve(false); }, remaining); });
        let target: ExternalRead | undefined;
        const allowed = await Promise.race([decide(read || write || recovery ? value => { target = value; } : undefined), timeout]);
        if (!allowed || Date.now() >= leaseExpiresAtMs || response.destroyed) return denied();
        if (recovery && handler) {
          if (!target) return denied();
          const result = await Promise.race([recoverExternal(target, handler, participantId, leaseExpiresAtMs,
            cancellation.signal, () => decide(() => {}), recovery.attempt, recovery.commandId), timeout]);
          if (!result) return denied();
          const current = await Promise.race([decide(), timeout]);
          if (!current) {
            // An unrelated library edit invalidates the cut, but not the binding's outstanding keys.
            if (!await Promise.race([decide(undefined, authorize.action, "external-result"), timeout])
              || response.destroyed || Date.now() >= leaseExpiresAtMs) return denied();
          }
          if (response.destroyed || Date.now() >= leaseExpiresAtMs) return denied();
          if ("disputed" in result) return json(response, 200, { allowed: false, ...result });
          if (!current) return json(response, 200, { allowed: false, pending: result.pending });
          return json(response, 200, { allowed: true, leaseExpiresAtMs, result });
        }
        if (write && handler && authorize.action.kind === "command") {
          const expires = Math.min(leaseExpiresAtMs, write.expiresAtMs);
          if (!target || Date.now() >= expires) return denied();
          const result = await writeExternal(target, write.command, authorize.action.operation, handler, participantId,
            expires, cancellation.signal, () => decide(() => {}), write.connection, write.keyExpiresAtMs);
          if (result.status === "denied") return denied();
          deliveryUnknown = true;
          const outcome = { kind: "outcome" as const, channel: authorize.action.channel, senderIdentityId: identityId };
          if (!await Promise.race([decide(undefined, outcome, "external-result"), timeout]) || response.destroyed || Date.now() >= expires) {
            return json(response, 503, { error: "plugin_outcome_unavailable" });
          }
          return json(response, 200, { allowed: true, leaseExpiresAtMs, result });
        }
        if (read) {
          if (!target) return denied();
          // HTTPS must never hold the room lock. Recheck the whole grant after I/O.
          const snapshot = await Promise.race([readExternal(target, cancellation.signal), timeout]);
          if (!snapshot || !await Promise.race([decide(), timeout]) || response.destroyed || Date.now() >= leaseExpiresAtMs) return denied();
          return json(response, 200, { allowed: true, leaseExpiresAtMs, snapshot });
        }
        return json(response, 200, { allowed: true, leaseExpiresAtMs });
      } finally {
        clearTimeout(timer);
        response.off("close", cancel);
        cancel();
      }
    }
    const server = storage.roomPluginAccess.server({ ...actor,
      roomAdministratorAssignmentId: session.role !== "host" && !session.isOwner ? session.roomAdministratorAssignmentId : undefined
    }, handler, await loadPluginScene(storage, roomId));
    if (module) {
      await releasePackagePart(server.module({ ...module, roomInstance }), getBlobs, module.packageId, 2, part => {
        response.writeHead(200, { "content-type": "application/octet-stream", "x-room-sha256": part.roomSha256 });
        response.end(part.bytes);
      });
    } else {
      await server.snapshot(snapshot => {
        if (snapshot.roomInstance !== roomInstance) throw new Error("plugin_instance_changed");
        json(response, 200, { ...snapshot, handler, tenantId, roomId, sessionId, issuedAtMs: Date.now() });
      });
    }
  } catch (error) {
    if (response.headersSent) throw error;
    const delivery = deliveryUnknown ? { deliveryUnknown } : {};
    if (error instanceof PluginHandlerReplaced) return json(response, 409, { error: "surface_handler_replaced", ...delivery });
    if (error instanceof IdentityStorageError && error.code === "room_blocked") {
      return json(response, 403, { error: "room_access_denied", ...delivery });
    }
    if (deliveryUnknown) return json(response, 503, { error: "plugin_outcome_unavailable" });
    if (authorize && error instanceof IdentityStorageError) return denied();
    json(response, 503, { error: "plugin_configuration_unavailable", ...(write ? { deliveryUnknown: false } : {}) });
  }
}

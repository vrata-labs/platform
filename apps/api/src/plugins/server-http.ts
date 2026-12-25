import type { ServerResponse } from "node:http";
import { IdentityStorageError } from "../identity/contracts.js";
import type { VerifiedRoomRequestV2 } from "../identity/http-authority.js";
import type { Storage } from "../storage-contracts.js";
import { json } from "../http-responses.js";
import { PluginHandlerReplaced, type PluginHandler } from "./access-contracts.js";
import type { RoomPluginBlobStorage } from "./blob-storage.js";
import { loadPluginScene } from "./local-binding.js";
import { releasePackagePart } from "./package-http-service.js";

const uuid = (id: unknown) => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
interface ServerRequest {
  handler: PluginHandler;
  roomInstance: string;
  sessionId: string;
  module?: { bindingId: string; generation: number; packageId: string; revision: number; leaseExpiresAtMs: number };
}

/** Entered only after service authentication and resolution of the original RS2 session. */
export async function releaseServerPlugins(storage: Storage, session: VerifiedRoomRequestV2, input: unknown,
  response: ServerResponse, getBlobs: () => RoomPluginBlobStorage) {
  response.setHeader("cache-control", "no-store");
  const { handler, roomInstance, sessionId, module } = (input ?? {}) as ServerRequest;
  if (!roomInstance || roomInstance !== session.roomInstance || sessionId !== session.sessionId
    || (handler !== null && (!uuid(handler?.instanceId) || typeof handler.generation !== "string"
      || !/^[1-9]\d{0,18}$/.test(handler.generation)))
    || (module !== undefined && (!uuid(module?.bindingId) || !uuid(module?.packageId)
      || !Number.isSafeInteger(module.generation) || !Number.isSafeInteger(module.revision)
      || !Number.isSafeInteger(module.leaseExpiresAtMs)))) {
    return json(response, 400, { error: "invalid_plugin_request" });
  }
  const { tenantId, roomId } = session.room;
  const { identityId, participantId, authEpoch } = session.identity;
  try {
    const server = storage.roomPluginAccess.server({ actorType: "room-session",
      proof: { tenantId, roomId, identityId, participantId, authEpoch }, expiresAtSeconds: session.expiresAtSeconds,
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
    if (error instanceof PluginHandlerReplaced) return json(response, 409, { error: "surface_handler_replaced" });
    if (error instanceof IdentityStorageError && error.code === "room_blocked") {
      return json(response, 403, { error: "room_access_denied" });
    }
    json(response, 503, { error: "plugin_configuration_unavailable" });
  }
}

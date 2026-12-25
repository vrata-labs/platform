import { createHash } from "node:crypto";
import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import type { createDocumentSurfaceGuard } from "../document-surface-guard.js";
import { verificationTimeoutMs, verifySessionPath, type VerifiedRoomSessionV2 } from "../identity-v2-session.js";

export class RoomAccessDenied extends Error {}

export interface ServerBinding {
  bindingId: string;
  generation: number;
  packageId: string;
  config: Record<string, unknown>;
  artifactSha256: string;
  descriptorSha256: string;
  roomSha256: string;
}

type Registration = Pick<ReturnType<typeof createDocumentSurfaceGuard>, "registration" | "superseded">;
type Handler = Awaited<ReturnType<Registration["registration"]>>;
interface Snapshot {
  tenantId: string;
  roomId: string;
  roomInstance: string;
  sessionId: string;
  handler: Handler;
  revision: number;
  bindings: ServerBinding[];
  issuedAtMs: number;
  leaseExpiresAtMs: number;
}

function valid(snapshot: Snapshot, session: VerifiedRoomSessionV2, handler: Handler) {
  const hash = (value: string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const uuid = (value: string) => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  return snapshot?.roomId === session.roomId && snapshot.tenantId === session.tenantId
    && snapshot.roomInstance === session.roomInstance && snapshot.sessionId === session.sessionId
    && (handler === null ? snapshot.handler === null : snapshot.handler?.generation === handler.generation
      && snapshot.handler.instanceId === handler.instanceId)
    && Number.isSafeInteger(snapshot.revision) && snapshot.revision >= 0
    && Number.isSafeInteger(snapshot.issuedAtMs) && Number.isSafeInteger(snapshot.leaseExpiresAtMs)
    && snapshot.leaseExpiresAtMs <= session.expiresAtSeconds * 1000 && snapshot.leaseExpiresAtMs > snapshot.issuedAtMs
    && Array.isArray(snapshot.bindings) && snapshot.bindings.every(b => uuid(b.bindingId) && uuid(b.packageId)
      && Number.isSafeInteger(b.generation) && b.generation > 0 && b.generation <= snapshot.revision
      && hash(b.artifactSha256) && hash(b.roomSha256) && hash(b.descriptorSha256)
      && b.config && typeof b.config === "object" && !Array.isArray(b.config))
    && new Set(snapshot.bindings.map(b => b.bindingId)).size === snapshot.bindings.length;
}

export function createConfigurationReader(options: {
  baseUrl: string; internalToken: string | null; guard: Registration; fetch?: typeof fetch;
}) {
  const endpoint = new URL(verifySessionPath, options.baseUrl);
  return async (session: VerifiedRoomSessionV2, sessionToken: string, lifetime: AbortSignal) => {
    const { roomId, participantId, sessionId, roomInstance } = session;
    const { internalToken, guard } = options;
    if (!internalToken || !roomInstance) throw new Error("plugin_authority_required");
    const handler = await guard.registration();
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(verificationTimeoutMs)]);
    async function request(requestSignal: AbortSignal, module?: Pick<ServerBinding, "bindingId" | "generation" | "packageId">
      & { revision: number; leaseExpiresAtMs: number }) {
      requestSignal.throwIfAborted();
      const response = await (options.fetch ?? fetch)(endpoint, {
        method: "POST", cache: "no-store", redirect: "error", signal: requestSignal,
        headers: { "content-type": "application/json", "x-vrata-internal-token": internalToken! },
        body: JSON.stringify({ roomId, participantId, sessionToken, pluginRequest: { roomInstance, sessionId, handler, module } })
      });
      if (response.status === 410 || response.status === 423) {
        void response.body?.cancel().catch(() => undefined);
        throw new RoomAccessDenied();
      }
      if (response.status === 403 || response.status === 409) {
        const { error } = await response.json() as { error?: string };
        if (response.status === 403 && error === "room_access_denied") throw new RoomAccessDenied();
        if (response.status === 409 && error === "surface_handler_replaced") guard.superseded();
      }
      if (!response.ok) throw new Error("plugin_configuration_unavailable");
      return response;
    }
    // Count network time against the lease. The two processes need not share a wall clock.
    const started = performance.now();
    const snapshot = await (await request(signal)).json() as Snapshot;
    if (!valid(snapshot, session, handler)) throw new Error("invalid_plugin_configuration");
    const { revision, leaseExpiresAtMs } = snapshot;
    return {
      snapshot, deadline: started + Math.min(ROOM_PLUGIN_LIMITS.bindingLeaseMs, leaseExpiresAtMs - snapshot.issuedAtMs),
      async load({ bindingId, generation, packageId, roomSha256 }: ServerBinding, loading: AbortSignal) {
        const response = await request(AbortSignal.any([signal, loading]), { bindingId, generation, packageId, revision, leaseExpiresAtMs });
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (response.headers.get("x-room-sha256") !== roomSha256 || createHash("sha256").update(bytes).digest("hex") !== roomSha256) {
          throw new Error("invalid_plugin_module");
        }
        return bytes;
      }
    };
  };
}

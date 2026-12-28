import { createHash } from "node:crypto";
import { ROOM_PLUGIN_LIMITS, type RoomPluginV2Manifest, type RoomPluginV2CommandMessage } from "@vrata/room-plugin-sdk";
import type { createDocumentSurfaceGuard } from "../document-surface-guard.js";
import { verificationTimeoutMs, verifySessionPath, type VerifiedRoomSessionV2 } from "../identity-v2-session.js";

export class RoomAccessDenied extends Error {
  constructor(readonly deliveryUnknown = false) { super(); }
}
export class ActionDenied extends Error {}
export class SessionDenied extends Error {}

export type PluginAction =
  | { kind: "command"; channel: string; operation: string }
  | { kind: "subscribe"; channel: string }
  | { kind: "outcome"; channel: string; senderIdentityId: string };

// Allocate before crossing the API boundary, across queues, renewals and API replicas.
let recoveryAttempt = 0;
export type ExternalRequest = { command: RoomPluginV2CommandMessage; deadline: number; connection: string }
  | { recover: true; commandId?: string };

export interface ServerBinding {
  manifest: RoomPluginV2Manifest;
  externalCommandEnabled?: true;
  channels: { name: string; readers: string[]; commands: { name: string; roles: string[] }[] }[];
  bindingId: string;
  generation: number;
  packageId: string;
  config: Record<string, unknown>;
  artifactSha256: string;
  descriptorSha256: string;
  roomSha256?: string;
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
  installedBindingIds: string[];
  bindings: ServerBinding[];
  issuedAtMs: number;
  leaseExpiresAtMs: number;
}

function validRoles(roles: string[]) {
  return Array.isArray(roles) && roles.every(role => typeof role === "string");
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
    && Array.isArray(snapshot.installedBindingIds) && snapshot.installedBindingIds.every(uuid)
    && Array.isArray(snapshot.bindings) && snapshot.bindings.every(b => uuid(b.bindingId) && uuid(b.packageId)
      && snapshot.installedBindingIds.includes(b.bindingId) && Array.isArray(b.channels)
      && b.channels.every(c => typeof c.name === "string" && validRoles(c.readers) && Array.isArray(c.commands)
        && c.commands.every(command => typeof command.name === "string" && validRoles(command.roles)))
      && Number.isSafeInteger(b.generation) && b.generation > 0 && b.generation <= snapshot.revision
      && hash(b.artifactSha256) && hash(b.descriptorSha256)
      && (b.roomSha256 !== undefined ? hash(b.roomSha256) : b.manifest?.channels?.length
        && b.manifest.channels.every(c => c.owner === "external" && c.protocolVersion !== undefined)
        && (b.channels.every(c => c.commands.every(command => !command.roles.length))
          || (!!handler && b.externalCommandEnabled === true && b.manifest.capabilities?.some(c =>
            c.capability === "shared.command.send" || c.fallback?.capability === "shared.command.send"))))
      && b.manifest?.roomSha256 === b.roomSha256
      && b.config && typeof b.config === "object" && !Array.isArray(b.config))
    && new Set(snapshot.bindings.map(b => b.bindingId)).size === snapshot.bindings.length;
}

export function createConfigurationReader(options: {
  baseUrl: string; internalToken: string | null; guard: Registration; fetch?: typeof fetch;
}) {
  const endpoint = new URL(verifySessionPath, options.baseUrl);
  return async (session: VerifiedRoomSessionV2, sessionToken: string, lifetime: AbortSignal) => {
    const { roomId, roomInstance } = session;
    const { internalToken, guard } = options;
    if (!internalToken || !roomInstance) throw new Error("plugin_authority_required");
    const handler = await guard.registration();
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(verificationTimeoutMs)]);
    async function request(requestSignal: AbortSignal, optionsForRequest: {
      module?: Pick<ServerBinding, "bindingId" | "generation" | "packageId"> & { revision: number; leaseExpiresAtMs: number };
      actor?: VerifiedRoomSessionV2;
      token?: string;
      authorize?: object;
      readExternal?: true;
      writeExternal?: { command: RoomPluginV2CommandMessage; expiresAtMs: number; keyExpiresAtMs: number; connection: string };
      recoverExternal?: { attempt: number; commandId?: string };
    } = {}) {
      const { actor = session, token = sessionToken, module, authorize } = optionsForRequest;
      requestSignal.throwIfAborted();
      const response = await (options.fetch ?? fetch)(endpoint, {
        method: "POST", cache: "no-store", redirect: "error", signal: requestSignal,
        headers: { "content-type": "application/json", "x-vrata-internal-token": internalToken! },
        body: JSON.stringify({ roomId, participantId: actor.participantId, sessionToken: token,
          pluginRequest: { roomInstance, sessionId: actor.sessionId, handler, module, authorize,
            readExternal: optionsForRequest.readExternal, writeExternal: optionsForRequest.writeExternal,
            recoverExternal: optionsForRequest.recoverExternal } })
      });
      if (response.status === 410 || response.status === 423) {
        void response.body?.cancel().catch(() => undefined);
        throw new RoomAccessDenied();
      }
      if (response.status === 401) {
        void response.body?.cancel().catch(() => undefined);
        throw new SessionDenied();
      }
      if (response.status === 403 || response.status === 409
        || (optionsForRequest.writeExternal && (response.status === 400 || response.status === 503))) {
        const { error, deliveryUnknown } = await response.json() as { error?: string; deliveryUnknown?: boolean };
        if (response.status === 403 && error === "room_access_denied") throw new RoomAccessDenied(deliveryUnknown);
        if (response.status === 409 && error === "surface_handler_replaced") guard.superseded();
        if (deliveryUnknown !== true) {
          if (response.status === 403 && error === "plugin_action_denied") throw new ActionDenied();
          // The internal verification endpoint rejects these requests before calling the adapter.
          if (optionsForRequest.writeExternal && (
            (response.status === 403 && error === "forbidden")
            || (response.status === 400 && (error === "invalid_identity_session_request" || error === "invalid_plugin_request"))
            || (response.status === 409 && error === "identity_required")
            || (response.status === 503 && error === "plugin_configuration_unavailable" && deliveryUnknown === false)
          )) throw new ActionDenied();
        }
      }
      if (!response.ok) throw new Error("plugin_configuration_unavailable");
      return response;
    }
    // Count network time against the lease. The two processes need not share a wall clock.
    const started = performance.now();
    const snapshot = await (await request(signal)).json() as Snapshot;
    const received = performance.now();
    if (!valid(snapshot, session, handler)) throw new Error("invalid_plugin_configuration");
    const { revision, leaseExpiresAtMs } = snapshot;
    const deadline = started + Math.min(ROOM_PLUGIN_LIMITS.bindingLeaseMs, leaseExpiresAtMs - snapshot.issuedAtMs);
    const sessionDeadline = (actor: VerifiedRoomSessionV2) =>
      Math.min(deadline, started + (actor.expiresAtSeconds * 1000 - snapshot.issuedAtMs));
    return {
      snapshot, deadline, sessionDeadline,
      async authorize(binding: ServerBinding, actor: VerifiedRoomSessionV2, token: string, action: PluginAction,
        cancelled: AbortSignal, receive?: (value: unknown) => void,
        external?: ExternalRequest) {
        const write = external && "command" in external ? external : undefined;
        const recoverExternal = external && "recover" in external
          ? { attempt: ++recoveryAttempt, commandId: external.commandId } : undefined;
        const { bindingId, generation, packageId, artifactSha256, descriptorSha256 } = binding;
        const { identityId, authorityRevision, roomAdministratorAssignmentId } = actor;
        const expires = Math.min(leaseExpiresAtMs, actor.expiresAtSeconds * 1000);
        // Both timestamps come from the API, including when the sender expires before the renewing socket.
        const timeoutAt = performance.now() + verificationTimeoutMs;
        const until = Math.min(sessionDeadline(actor), timeoutAt, write?.deadline ?? Infinity);
        if (actor.tenantId !== snapshot.tenantId || actor.roomId !== roomId || actor.roomInstance !== roomInstance
          || performance.now() >= until) {
          if (write) receive?.({ status: "denied" });
          return 0;
        }
        // A renewal may have been requested by a different socket. Use only the sender's proof.
        const controller = new AbortController();
        const signal = AbortSignal.any([cancelled, controller.signal]);
        // A POST can settle after its grant expires. Bound transport separately from disclosure.
        const timer = setTimeout(() => controller.abort(), Math.ceil((write ? timeoutAt : until) - performance.now()));
        try {
          const decision = async () => {
            // Translate a local key deadline back to API time without adding the configuration round trip.
            const writeExternal = write && { command: write.command, connection: write.connection,
              keyExpiresAtMs: snapshot.issuedAtMs + Math.floor(write.deadline - received),
              expiresAtMs: snapshot.issuedAtMs + Math.floor(until - received) };
            const response = await request(signal, { actor, token, writeExternal, recoverExternal,
              readExternal: receive && !external ? true : undefined, authorize: {
              bindingId, generation, packageId, artifactSha256, descriptorSha256, revision, leaseExpiresAtMs: expires,
              identityId, authorityRevision, roomAdministratorAssignmentId: roomAdministratorAssignmentId ?? null, action
            } });
            const result = await response.json() as { allowed: boolean; leaseExpiresAtMs: number; snapshot?: unknown; motion?: unknown;
              result?: unknown; pending?: unknown; disputed?: unknown };
            if (recoverExternal && result.allowed === false) {
              receive?.({ pending: result.pending, disputed: result.disputed });
              return 0;
            }
            if (result.allowed !== true || result.leaseExpiresAtMs !== expires || signal.aborted) return 0;
            if (write) receive?.(result.result);
            // Recovery may still fence writes after the grant lapses. Only a live grant permits disclosure.
            if (recoverExternal) {
              const cut = result.result as { keyExpiresAtMs?: number } | undefined;
              // Charge the configuration round trip against the original key, just like the lease.
              const expiry = cut?.keyExpiresAtMs;
              const keyDeadline = expiry !== undefined && Number.isSafeInteger(expiry)
                ? started + (expiry - snapshot.issuedAtMs) : undefined;
              receive?.({ ...cut, keyDeadline });
            }
            if (performance.now() >= until) return 0;
            if (!write && !recoverExternal) receive?.({ snapshot: result.snapshot, motion: result.motion });
            return until;
          };
          return await Promise.race([decision(), new Promise<number>(resolve => {
            signal.addEventListener("abort", () => resolve(0), { once: true });
          })]);
        } catch (error) {
          if (error instanceof SessionDenied) {
            if (write) receive?.({ status: "denied" });
            return 0;
          }
          throw error;
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
      },
      async load({ bindingId, generation, packageId, roomSha256 }: ServerBinding, loading: AbortSignal) {
        const response = await request(AbortSignal.any([signal, loading]), {
          module: { bindingId, generation, packageId, revision, leaseExpiresAtMs }
        });
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (response.headers.get("x-room-sha256") !== roomSha256 || createHash("sha256").update(bytes).digest("hex") !== roomSha256) {
          throw new Error("invalid_plugin_module");
        }
        return bytes;
      }
    };
  };
}

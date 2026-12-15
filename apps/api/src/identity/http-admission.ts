import { capTokenTtlSeconds, managedRoomCutoffMs } from "../room-session-control.js";
import { identityMayUsePrivateRoom, isPrivateGuestIdentity, participantAccessProjection } from "../private-room-guest-access.js";
import type { RoomRecord, Storage } from "../storage-contracts.js";
import { IdentityStorageError, isAssignmentOnlyAdministratorIdentity } from "./contracts.js";
import { createRoomIdentityService } from "./service.js";

export interface V2AdmissionRequest {
  identityProtocolVersion?: unknown;
  roomId?: unknown;
  participantId?: unknown;
  displayName?: unknown;
  requestedRole?: unknown;
  inviteToken?: unknown;
  identityCredential?: unknown;
  waitingCredential?: unknown;
  recoveryCredential?: unknown;
  sessionToken?: unknown;
}

export type V2AdmissionResult = { status: 200 | 202 | 400 | 401 | 403 | 404 | 409 | 410 | 426 | 429; body: Record<string, unknown> };
const deny = (status: V2AdmissionResult["status"], reason: string): V2AdmissionResult => ({ status, body: { error: "identity_required", reason } });
const V2_ROOM_SESSION_LIFETIME_SECONDS = 900;

/** A room session of a portal-managed room never outlives the room's effective cutoff. */
export function v2RoomSessionLifetimeSeconds(room: RoomRecord | null, nowMs: number): number {
  return capTokenTtlSeconds(room, V2_ROOM_SESSION_LIFETIME_SECONDS, Math.floor(nowMs / 1000));
}

/** At floor 2 every credential here is a possession proof, never a public participant ID. */
export async function admitV2RoomSession(input: {
  storage: Storage;
  room: RoomRecord | null;
  payload: V2AdmissionRequest | null;
  bearer?: string | null;
  secret: string;
  hashInvite(token: string): string;
  now?: () => number;
  release?(result: V2AdmissionResult): void;
}): Promise<V2AdmissionResult> {
  const payload = input.payload;
  if (payload?.identityProtocolVersion !== 2) return deny(426, "identity_upgrade_required");
  if (!input.room || typeof payload.roomId !== "string" || payload.roomId !== input.room.roomId) return { status: 404, body: { error: "room_not_found" } };
  if (input.room.sharedDemo && !input.room.sharedDemo.enabled) return { status: 404, body: { error: "room_not_found" } };
  if (input.room.sharedDemo && (payload.inviteToken !== undefined || payload.waitingCredential !== undefined || payload.recoveryCredential !== undefined)) {
    return { status: 403, body: { error: "room_access_denied", reason: "invite_required" } };
  }
  const scope = { tenantId: input.room.tenantId, roomId: input.room.roomId };
  if (input.bearer || payload.sessionToken) return deny(426, "identity_upgrade_required");
  const rawDisplayName = typeof payload.displayName === "string" ? payload.displayName : "";
  const displayName = rawDisplayName.trim().replace(/\s+/g, " ").slice(0, 80);
  if (rawDisplayName && !displayName) return { status: 400, body: { error: "invalid_display_name" } };
  const sessionLifetimeSeconds = v2RoomSessionLifetimeSeconds(input.room, (input.now ?? Date.now)());
  if (sessionLifetimeSeconds <= 0) return { status: 410, body: { error: "room_access_denied", reason: "access_expired" } };
  const cutoffMs = managedRoomCutoffMs(input.room);
  const now = input.now ?? Date.now;
  const service = createRoomIdentityService(input.storage.roomIdentities, input.secret, now,
    { identityLifetimeSeconds: 86_400, sessionLifetimeSeconds: V2_ROOM_SESSION_LIFETIME_SECONDS,
      allowLegacyCustomAccountProof: input.room.managed?.kind === "custom",
      ...(cutoffMs === null ? {} : { sessionDeadlineSeconds: Math.floor(cutoffMs / 1000) }) });
  try {
    let issued: Awaited<ReturnType<typeof service.admit>>;
    let sourceExpiresAtSeconds: number | undefined;
    if (payload.identityCredential !== undefined) {
      const renewed = await service.renewCredential(payload.identityCredential, scope);
      sourceExpiresAtSeconds = renewed.sourceExpiresAtSeconds;
      issued = renewed;
    } else if (payload.waitingCredential !== undefined) {
      issued = await service.redeemWaiting(payload.waitingCredential, scope);
    } else if (payload.recoveryCredential !== undefined) {
      issued = await service.redeemRecovery(payload.recoveryCredential, scope);
    } else if (input.room.managed) {
      // A portal-managed room admits new identities only through a grant exchange.
      return { status: 403, body: { error: "room_access_denied", reason: "grant_required" } };
    } else {
      if (typeof payload.inviteToken !== "undefined"
        && (typeof payload.inviteToken !== "string" || !/^[A-Za-z0-9_-]{20,200}$/.test(payload.inviteToken))) {
        return { status: 400, body: { error: "invalid_invite" } };
      }
      const inviteTokenHash = payload.inviteToken ? input.hashInvite(payload.inviteToken) : undefined;
      try {
        issued = await service.admit({ ...scope, displayName, inviteTokenHash });
      } catch (error) {
        if (!(error instanceof IdentityStorageError) || error.code !== "waiting_room_pending" || !inviteTokenHash) throw error;
        const pending = await service.beginWaiting({ ...scope, inviteTokenHash, displayName,
          expiresAt: new Date((input.now ?? Date.now)() + 900_000).toISOString() });
        return { status: 202, body: { error: "room_access_denied", reason: "waiting_room_pending",
          accessRequestId: pending.requestId, waitingCredential: pending.credential, expiresAt: pending.expiresAt } };
      }
    }
    if (!await identityMayUsePrivateRoom(input.storage, input.room, issued.identity.provenance)) {
      return { status: 403, body: { error: "room_access_denied", reason: "grant_revoked" } };
    }
    const session = await service.issueSession(issued.credential, scope);
    const result: V2AdmissionResult = { status: 200, body: {
      identityProtocolVersion: 2, participantId: issued.identity.participantId,
      identityCredential: issued.credential, token: session.sessionToken, sessionId: session.sessionId,
      expiresInSeconds: session.expiresInSeconds, role: session.role, isOwner: session.isOwner,
      isRoomPageOwner: session.authority.ownerIdentityId === session.identity.identityId,
      ...(session.isRoomPageAdministrator ? { isRoomPageAdministrator: true } : {}),
      ...(session.roomAdministratorAssignmentId ? { isRoomAdministrator: true } : {}),
      ...(session.roomAdministratorRevision === undefined ? {} : { roomAdministratorRevision: session.roomAdministratorRevision }),
      authorityRevision: session.authority.revision,
      ...participantAccessProjection(session.role, session.permissions, isPrivateGuestIdentity(input.room, issued.identity.provenance))
    } };
    if (!isAssignmentOnlyAdministratorIdentity(session.identity)) return result;
    if (sourceExpiresAtSeconds === undefined) throw new IdentityStorageError("identity_not_active");
    // Recheck the generation that admitted this identity at response release.
    return await input.storage.withRoomIdentityEffect({ ...session.identity, permission: "room.join",
      roomAdministratorAssignmentId: session.identity.provenance.assignmentId,
      expiresAtSeconds: Math.min(sourceExpiresAtSeconds, session.expiresAtSeconds),
      expectedRole: session.role, expectedIsOwner: session.isOwner }, async scoped => {
      scoped.releaseResponse(() => input.release?.(result));
      return result;
    });
  } catch (error) {
    if (!(error instanceof IdentityStorageError)) throw error;
    if (error.code === "waiting_room_pending") return { status: 202, body: { error: "room_access_denied", reason: "waiting_room_pending" } };
    if (error.code === "waiting_room_rejected") return { status: 403, body: { error: "room_access_denied", reason: "waiting_room_rejected" } };
    if (error.code === "waiting_room_capacity_reached") return { status: 429, body: { error: "room_access_denied", reason: "waiting_room_full" } };
    if (error.code === "shared_demo_full") return { status: 429, body: { error: "room_access_denied", reason: "capacity_full" } };
    if (error.code === "identity_capacity_reached") return { status: 429, body: { error: "room_access_denied", reason: "room_identity_full" } };
    if (error.code === "room_blocked") return { status: 403, body: { error: "room_access_denied", reason: "room_locked" } };
    if (error.code === "room_not_found") return { status: 404, body: { error: "room_not_found" } };
    if (error.code === "identity_not_active" && input.room.sharedDemo && payload.identityCredential !== undefined) {
      return deny(409, "shared_demo_visit_ended");
    }
    // The managed window closed while the request waited for storage.
    if (error.code === "identity_session_expired" && cutoffMs !== null) return { status: 410, body: { error: "room_access_denied", reason: "access_expired" } };
    return deny(error.code === "identity_forbidden" ? 403 : 409,
      error.code === "identity_forbidden" ? "invite_required" : "identity_recovery_required");
  }
}

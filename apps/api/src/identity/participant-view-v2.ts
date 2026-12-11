import { participantAccessProjection } from "../private-room-guest-access.js";
import type { RoomIdentityEffectStorage, Storage } from "../storage-contracts.js";
import { IdentityStorageError, type RoomIdentityView } from "./contracts.js";
import { IdentityBoundaryError } from "./legacy-boundary.js";
import type { VerifiedRoomRequestV2 } from "./http-authority.js";

export function assertParticipantViewDeadline(expiresAtSeconds: number, now: () => number = Date.now): void {
  const at = now();
  if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(expiresAtSeconds) || expiresAtSeconds < 1
    || !Number.isSafeInteger(expiresAtSeconds * 1000)) {
    throw new IdentityBoundaryError(503, "identity_authority_unavailable");
  }
  if (at >= expiresAtSeconds * 1000) throw new IdentityBoundaryError(401, "identity_session_expired");
}

/** MAC-verified subject and deadline are lookup pins; current rights and all
 * displayed authority slots come from one read-only persistence snapshot. */
export async function readParticipantSessionViewV2(storage: Pick<Storage, "roomIdentities">,
  verified: VerifiedRoomRequestV2, now: () => number = Date.now) {
  const { tenantId, roomId, identityId, participantId, authEpoch } = verified.identity;
  const expiresAtSeconds = verified.expiresAtSeconds;
  assertParticipantViewDeadline(expiresAtSeconds, now);
  let view;
  try { view = await storage.roomIdentities.resolveView({ tenantId, roomId, identityId, participantId, authEpoch }); }
  catch (error) { throw new IdentityBoundaryError(503, "identity_authority_unavailable", error); }
  assertParticipantViewDeadline(expiresAtSeconds, now);
  return participantSessionPayload(view, verified);
}

export async function releaseParticipantSessionViewV2(scoped: RoomIdentityEffectStorage, verified: VerifiedRoomRequestV2,
  send: (view: ReturnType<typeof participantSessionPayload>) => void): Promise<void> {
  if (!scoped.resolveParticipantView) throw new IdentityBoundaryError(503, "identity_authority_unavailable");
  let view;
  try {
    const result = scoped.resolveParticipantView();
    // PostgreSQL holds the room lock while awaiting SQL. Memory must read and send in one turn.
    view = result instanceof Promise ? await result : result;
  } catch (error) {
    if (error instanceof IdentityStorageError) throw error;
    throw new IdentityBoundaryError(503, "identity_authority_unavailable", error);
  }
  const payload = participantSessionPayload(view, verified);
  scoped.releaseResponse(() => send(payload));
}

function participantSessionPayload(view: RoomIdentityView | null, verified: VerifiedRoomRequestV2) {
  if (!view) throw new IdentityBoundaryError(409, "identity_recovery_required");
  const protectedTargets = view.removeProtectedParticipantIds;
  return {
    authorityRevision: view.authority.revision,
    // Runtime viewers need current control state, not moderation/audit details
    // about other participants or arbitrary removal reasons.
    state: { lockedAt: view.authority.lifecycle.lockedAt, endedAt: view.authority.lifecycle.endedAt,
      hostParticipantId: view.slots.host?.participantId ?? null,
      presenterParticipantId: view.slots.presenter?.participantId ?? null },
    ownerParticipantId: view.slots.owner?.participantId ?? null,
    slots: view.slots,
    ...(view.roomAdministratorRevision === undefined ? {} : { roomAdministratorRevision: view.roomAdministratorRevision }),
    ...(view.roomAdministratorRevision !== undefined && view.isOwner && !verified.room.managed ? { canManageRoomAdministrators: true } : {}),
    // Older clients also use the personal-room list to hide role changes. Keep that field's scope unchanged.
    removeProtectedParticipantIds: verified.room.roomType === "personal" ? protectedTargets : undefined,
    removeOnlyProtectedParticipantIds: verified.room.roomType === "standard" ? protectedTargets : undefined,
    ...(verified.room.managed?.kind === "custom" ? { canTransferRoomOwnership: false } : {}),
    participant: { participantId: view.identity.participantId, role: view.role,
      isOwner: view.isOwner, isRoomPageOwner: view.authority.ownerIdentityId === view.identity.identityId,
      status: "active" as const, reason: null,
      ...(view.isRoomPageAdministrator ? { isRoomPageAdministrator: true } : {}),
      ...(view.roomAdministratorAssignmentId ? { isRoomAdministrator: true } : {}),
      ...participantAccessProjection(view.role, view.permissions, verified.privateGuest === true) }
  };
}

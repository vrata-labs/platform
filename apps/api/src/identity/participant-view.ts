import { getRoomPermissions, type RoomRole } from "@vrata/shared-types";
import { activeIdentity, assertRoomActive, identityIsActive, identityWasRemoved, isRuntimeOwner, supportsStandardRoomOwner } from "./authority.js";
import { IdentityAuthorityViewUnavailable, IdentityStorageError, type IdentitySelection, type IdentityTransaction, type RoomIdentityProof, type RoomIdentityRecord, type RoomIdentityView } from "./contracts.js";

export function participantViewSelection(identityId: string): IdentitySelection {
  return { identityIds: [identityId], authoritySlots: true, administratorTargets: true, pageAdministrators: true, roomAdministratorRevision: true };
}

export function projectParticipantView(state: IdentityTransaction, proof: RoomIdentityProof): RoomIdentityView | null {
  let identity: RoomIdentityView["identity"];
  try { assertRoomActive(state); identity = activeIdentity(state, proof); }
  catch (error) { if (error instanceof IdentityStorageError) return null; throw error; }
  const slot = (id: string | null) => {
    if (!id) return null;
    const participant = state.identities.get(id);
    if (!participant || participant.identityId !== id || participant.revokedAt || identityWasRemoved(state, participant.participantId)
      || participant.tenantId !== proof.tenantId || participant.roomId !== proof.roomId) throw new IdentityAuthorityViewUnavailable();
    return { participantId: participant.participantId, displayName: participant.displayName };
  };
  const role = state.authority.hostIdentityId === identity.identityId ? "host"
    : state.authority.presenterIdentityId === identity.identityId ? "presenter" : identity.baseRole;
  const assignmentId = state.roomAdministratorAssignments?.get(identity.identityId);
  const roomAdministratorAssignmentId = state.room.roomType === "personal" ? assignmentId : undefined;
  const isOwner = isRuntimeOwner(state, identity.identityId);
  const removeProtectedParticipantIds = protectedRemovalTargets(state, identity, role, isOwner, roomAdministratorAssignmentId);
  return { identity, authority: state.authority, role, permissions: getRoomPermissions(role),
    isOwner,
    ...(removeProtectedParticipantIds.length ? { removeProtectedParticipantIds } : {}),
    ...(state.roomAdministratorRevision === undefined ? {} : { roomAdministratorRevision: state.roomAdministratorRevision }),
    ...(roomAdministratorAssignmentId ? { roomAdministratorAssignmentId } : {}),
    ...(assignmentId && !roomAdministratorAssignmentId ? { isRoomPageAdministrator: true } : {}),
    slots: { host: slot(state.authority.hostIdentityId), presenter: slot(state.authority.presenterIdentityId),
      owner: state.room.roomType === "personal" ? slot(state.authority.ownerIdentityId) : null } };
}

/** Mirrors the room-session rules of `transitionIdentityAuthority` so meeting controls never offer a command the server rejects. */
function protectedRemovalTargets(state: IdentityTransaction, viewer: RoomIdentityRecord, role: RoomRole, isOwner: boolean,
  roomAdministratorAssignmentId: string | undefined): string[] {
  const personalModerator = state.room.roomType === "personal" && !isOwner && (role === "host" || roomAdministratorAssignmentId);
  const standardHost = role === "host" && supportsStandardRoomOwner(state.room, state.roomManaged);
  if (!personalModerator && !standardHost) return [];
  return [...state.identities.values()].filter(record => record !== viewer && record.tenantId === state.room.tenantId
    && record.roomId === state.room.roomId && identityIsActive(state, record)
    && (state.roomAdministratorAssignments?.has(record.identityId)
      || standardHost && record.identityId === state.authority.ownerIdentityId)).map(record => record.participantId);
}

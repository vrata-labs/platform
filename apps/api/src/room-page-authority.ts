import { activeIdentity, supportsStandardRoomOwner } from "./identity/authority.js";
import { IdentityStorageError, type IdentityTransaction, type RoomIdentityProof } from "./identity/contracts.js";

export type RoomPageAuthority =
  | { role: "owner" | "viewer"; assignmentId: null }
  | { role: "administrator"; assignmentId: string };

/** Page access deliberately does not require the meeting to accept new participants. */
export function resolveRoomPageAuthority(state: IdentityTransaction | null, proof: RoomIdentityProof): RoomPageAuthority | null {
  if (!state || state.minimumProtocol < 2) return null;
  try {
    const identity = activeIdentity(state, proof);
    if (identity.provenance.kind === "standalone-room-administrator") return null;
    if (state.authority.ownerIdentityId === identity.identityId
      && (state.room.roomType === "personal" || supportsStandardRoomOwner(state.room, state.roomManaged))) {
      return { role: "owner", assignmentId: null };
    }
    const assignmentId = state.roomAdministratorAssignments?.get(identity.identityId);
    if (assignmentId) return { role: "administrator", assignmentId };
    switch (identity.provenance.kind) {
      case "invite":
      case "waiting-room":
      case "personal-owner":
      case "administrator-recovery":
        return { role: "viewer", assignmentId: null };
      default:
        return null;
    }
  } catch (error) {
    if (error instanceof IdentityStorageError && error.code === "identity_not_active") return null;
    throw error;
  }
}

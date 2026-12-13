import type { RoomRole } from "@vrata/shared-types";
import type { RoomSessionControlState } from "../storage-contracts.js";
import { IdentityStorageError, isAssignmentOnlyAdministratorIdentity, isManagedRoomAdministratorProvenance, type IdentityManagedAccessWindow, type IdentityTransaction, type RoomIdentityActor, type RoomIdentityLifecycle, type RoomIdentityProof, type RoomIdentityRecord } from "./contracts.js";

export function fail(code: ConstructorParameters<typeof IdentityStorageError>[0]): never { throw new IdentityStorageError(code); }
export const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f]/.test(value);
export const validAccountSubject = (value: unknown): value is string => typeof value === "string" && /^acct_[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
/** A guest of a portal grant never holds host rights (platform-integration-v1, section 1): only an account can host a managed room. */
export function portalGuest(identity: RoomIdentityRecord): boolean {
  return identity.provenance.kind === "grant" && identity.provenance.role === "guest";
}
export const validCounter = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 2_147_483_647;

export function allowsAnonymousRoomAdmission(room: { roomType?: string | null; visibility?: string | null; guestAllowed?: boolean }): boolean {
  return room.roomType !== "personal" && (room.visibility === "public" || room.visibility === "unlisted") && room.guestAllowed === true;
}

export function supportsStandardRoomOwner(room: { roomId: string; roomType?: string | null }, managed: boolean): boolean {
  return room.roomType === "standard" && !managed && room.roomId !== "demo-room" && room.roomId !== "avatar-fitting-room";
}

/** Standard room ownership authorizes pages, not the personal workspace or meeting APIs. */
export function isRuntimeOwner(state: IdentityTransaction, identityId: string): boolean {
  return state.room.roomType === "personal" && state.authority.ownerIdentityId === identityId;
}

export function runtimeIdentityRole(state: IdentityTransaction, identity: RoomIdentityRecord): RoomRole {
  if (isAssignmentOnlyAdministratorIdentity(identity)) return identity.baseRole;
  return state.authority.hostIdentityId === identity.identityId ? "host"
    : state.authority.presenterIdentityId === identity.identityId ? "presenter" : identity.baseRole;
}

export function hostSlotIsPristine(state: IdentityTransaction): boolean {
  const { hostIdentityId, ownerIdentityId, revision } = state.authority;
  // An owner-only bootstrap can be the sole authority change before the first host invite.
  return hostIdentityId === null && (revision === 0 || (revision === 1 && ownerIdentityId !== null && state.room.roomType === "standard"));
}

export function markIdentityRevoked(state: IdentityTransaction, target: RoomIdentityRecord, at: string): void {
  if (!validCounter(target.authEpoch) || target.authEpoch === 2_147_483_647) fail("identity_not_active");
  target.authEpoch++;
  target.revokedAt = at;
  if (isManagedRoomAdministratorProvenance(target.provenance)) state.requestManagedMediaRotation = true;
}

export function identityLifecycle(input?: RoomSessionControlState | null): RoomIdentityLifecycle {
  const removed = input?.removedParticipants ?? {};
  if (typeof removed !== "object" || Array.isArray(removed) || !Object.keys(removed).every(validId)) fail("invalid_identity_input");
  return {
    lockedAt: input?.lockedAt ?? null, lockedBy: input?.lockedBy ?? null,
    endedAt: input?.endedAt ?? null, endedBy: input?.endedBy ?? null,
    presenterGrantedAt: input?.presenterGrantedAt ?? null, presenterGrantedBy: input?.presenterGrantedBy ?? null,
    presenterRevokedAt: input?.presenterRevokedAt ?? null, presenterRevokedBy: input?.presenterRevokedBy ?? null,
    removedParticipants: structuredClone(removed)
  };
}

export function identityWasRemoved(state: IdentityTransaction, participantId: string): boolean {
  return Object.hasOwn(state.authority.lifecycle.removedParticipants, participantId);
}

export function identityIsActive(state: IdentityTransaction, identity: RoomIdentityRecord): boolean {
  return !identity.revokedAt && !identityWasRemoved(state, identity.participantId)
    && (!isAssignmentOnlyAdministratorIdentity(identity)
      || (Boolean(identity.provenance.assignmentId)
        && state.roomAdministratorAssignments?.get(identity.identityId) === identity.provenance.assignmentId));
}

export function assertRoomActive(state: IdentityTransaction): void {
  if (state.room.status === "disabled" || state.room.disabledAt || state.authority.lifecycle.endedAt) fail("room_blocked");
}

export function assertManagedAccessWindow(window: IdentityManagedAccessWindow | undefined, nowMs: number): void {
  if (window && (window.status !== "active" || !(nowMs < window.cutoffMs))) fail("room_blocked");
}

/** The authenticated session deadline is separate from the durable identity.
 * Sample after lock waits and before mutation; expiry is renewable, not revoke. */
export function assertActorSession(actor: RoomIdentityActor, nowMs: number): void {
  if (actor?.actorType !== "room-session") return;
  if (!Number.isSafeInteger(actor.expiresAtSeconds) || actor.expiresAtSeconds <= 0
    || !Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs >= actor.expiresAtSeconds * 1000) {
    fail("identity_session_expired");
  }
}

/** Possession expiry is distinct from renewable RS2 session expiry. */
export function assertIdentityProofDeadline(expiresAtSeconds: number, nowMs: number): void {
  if (!Number.isSafeInteger(expiresAtSeconds) || expiresAtSeconds <= 0 || !Number.isSafeInteger(expiresAtSeconds * 1000)
    || !Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs >= expiresAtSeconds * 1000) {
    fail("identity_not_active");
  }
}

export function activeIdentity(state: IdentityTransaction, proof: RoomIdentityProof): RoomIdentityRecord {
  const identity = state.identities.get(proof.identityId);
  if (!identity || identity.tenantId !== proof.tenantId || identity.roomId !== proof.roomId
    || identity.participantId !== proof.participantId || identity.authEpoch !== proof.authEpoch
    || !identityIsActive(state, identity)) fail("identity_not_active");
  return identity;
}

export function checkRevision(state: IdentityTransaction, expected: number): void {
  if (!validCounter(expected) || state.authority.revision !== expected) fail("authority_conflict");
}

export function bumpAuthority(state: IdentityTransaction): void {
  if (!validCounter(state.authority.revision) || state.authority.revision === 2_147_483_647) fail("authority_conflict");
  state.authority.revision++;
}

import { activeIdentity, assertActorSession, assertManagedAccessWindow, assertRoomActive, bumpAuthority, checkRevision, fail, markIdentityRevoked, portalGuest, validId } from "./authority.js";
import { isAssignmentOnlyAdministratorIdentity, type IdentityTransaction, type RoomIdentityActor, type RoomIdentityCommand } from "./contracts.js";
import { assertRoomAdministratorPin, runtimeRoomAdministratorAssignment } from "./room-administrators.js";

/** Only the page façade constructs this actor, while holding the room and page-session fences. */
export type RoomPageTransitionActor = {
  actorType: "room-page";
  actorId: string;
  participantId?: string;
  accountSubject?: string;
  role: "owner" | "administrator";
};

/** Runs under the same parent-room lock as admission, recovery and revocation. */
export function transitionIdentityAuthority(state: IdentityTransaction, actor: RoomIdentityActor | RoomPageTransitionActor, expectedRevision: number, command: RoomIdentityCommand, now: string): void {
  assertRoomActive(state);
  const page = actor?.actorType === "room-page" ? actor : null;
  if (actor?.actorType !== "room-page") assertActorSession(actor, Date.parse(now));
  checkRevision(state, expectedRevision);
  const admin = actor?.actorType === "admin-token" && actor.role === "admin" && validId(actor.actorId);
  const identity = actor?.actorType === "room-session" ? activeIdentity(state, actor.proof) : null;
  if (!admin && !identity && !page) fail("identity_forbidden");
  if (!command || !["lock", "unlock", "end", "grant-presenter", "revoke-presenter", "transfer-host", "transfer-owner", "remove"].includes(command.type)) fail("invalid_identity_input");
  const slot = command.type === "transfer-owner" ? state.authority.ownerIdentityId : state.authority.hostIdentityId;
  const assignmentOnly = identity !== null && isAssignmentOnlyAdministratorIdentity(identity);
  const personalOwner = !assignmentOnly && state.room.roomType === "personal" && identity?.identityId === state.authority.ownerIdentityId;
  const delegated = actor?.actorType === "room-session" && identity !== null &&
    assertRoomAdministratorPin(actor.roomAdministratorAssignmentId, runtimeRoomAdministratorAssignment(state, identity));
  if (page || delegated || assignmentOnly) assertManagedAccessWindow(state.managedAccess, Date.parse(now));
  if (delegated && command.type === "transfer-owner") fail("identity_forbidden");
  if (!page && !admin && !delegated && !personalOwner && (assignmentOnly || identity?.identityId !== slot)) fail("identity_forbidden");
  if (!page && command.type === "end" && state.room.roomType === "personal" && !admin && !personalOwner && !delegated) fail("identity_forbidden");
  if (page && command.type === "transfer-owner" && (page.role !== "owner" || state.roomManaged)) fail("identity_forbidden");
  const actorId = identity?.participantId ?? (actor as { actorId: string }).actorId;
  const control = state.authority.lifecycle;
  const revokePresenter = () => {
    state.authority.presenterIdentityId = null;
    control.presenterRevokedAt = now;
    control.presenterRevokedBy = actorId;
  };
  if (command.type === "lock") {
    control.lockedAt = now; control.lockedBy = actorId;
  } else if (command.type === "unlock") {
    control.lockedAt = null; control.lockedBy = null;
  } else if (command.type === "end") {
    control.endedAt = now; control.endedBy = actorId; revokePresenter();
  } else {
    if (!("targetParticipantId" in command)) fail("invalid_identity_input");
    if (!validId(command.targetParticipantId)) fail("invalid_identity_input");
    const target = [...state.identities.values()].find(value => value.participantId === command.targetParticipantId);
    if (!target) fail("identity_not_active");
    activeIdentity(state, target);
    // Account-bound admission never occupies an owner, host or presenter slot.
    if (isAssignmentOnlyAdministratorIdentity(target) && (command.type === "grant-presenter" || command.type === "transfer-host"
      || command.type === "transfer-owner" || command.type === "remove" && target.provenance.kind === "standalone-room-administrator")) {
      fail("identity_forbidden");
    }
    // Protect the target regardless of how the current host got authority.
    const protectedAdministrator = !admin && !personalOwner && page?.role !== "owner" && state.roomAdministratorAssignments?.has(target.identityId);
    if (protectedAdministrator && (command.type === "grant-presenter" || command.type === "transfer-host" || command.type === "remove")) {
      fail("identity_forbidden");
    }
    switch (command.type) {
      case "grant-presenter":
        if (target.identityId === state.authority.hostIdentityId) fail("identity_forbidden");
        state.authority.presenterIdentityId = target.identityId;
        control.presenterGrantedAt = now; control.presenterGrantedBy = actorId;
        control.presenterRevokedAt = null; control.presenterRevokedBy = null;
        break;
      case "revoke-presenter":
        if (target.identityId !== state.authority.presenterIdentityId) fail("authority_conflict");
        revokePresenter();
        break;
      case "transfer-host":
        if (target.identityId === state.authority.hostIdentityId) fail("invalid_identity_input");
        if (portalGuest(target)) fail("identity_forbidden");
        state.authority.hostIdentityId = target.identityId;
        if (target.identityId === state.authority.presenterIdentityId) revokePresenter();
        break;
      case "transfer-owner":
        if (state.room.roomType !== "personal" || target.identityId === state.authority.ownerIdentityId) fail("identity_forbidden");
        state.authority.ownerIdentityId = target.identityId;
        break;
      case "remove": {
        const ownerSubject = state.managedAccess?.ownerSubject;
        const managedOwner = delegated && ownerSubject && target.provenance.kind === "grant"
          && "subject" in target.provenance && target.provenance.subject === ownerSubject;
        const pageProtected = page && (target.participantId === page.participantId
          || ("subject" in target.provenance && (target.provenance.subject === page.accountSubject
            || target.provenance.subject === ownerSubject)));
        if (target.identityId === identity?.identityId || target.identityId === state.authority.ownerIdentityId || pageProtected
          || managedOwner) fail("identity_forbidden");
        if (command.reason !== undefined && typeof command.reason !== "string") fail("invalid_identity_input");
        markIdentityRevoked(state, target, now);
        control.removedParticipants = { ...control.removedParticipants,
          [target.participantId]: { removedAt: now, removedBy: actorId, reason: command.reason?.trim().slice(0, 120) || null } };
        if (target.identityId === state.authority.presenterIdentityId) revokePresenter();
        for (const key of ["hostIdentityId", "ownerIdentityId"] as const) if (state.authority[key] === target.identityId) state.authority[key] = null;
        break;
      }
    }
  }
  bumpAuthority(state);
}

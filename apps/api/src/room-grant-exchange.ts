import { IdentityStorageError } from "./identity/contracts.js";
import { v2RoomSessionLifetimeSeconds } from "./identity/http-admission.js";
import { completeGrantRevocation } from "./grant-revocation.js";
import { createRoomIdentityService } from "./identity/service.js";
import { getManagedAccessBlockReason, managedRoomCutoffMs } from "./room-session-control.js";
import { assignmentOnlyAdministratorKey, operatorCustomAdministratorKey } from "./assignment-only-administrator-key.js";
import { privateRoomGuestGrantActive } from "./private-room-guest-access.js";
import { resolveReturnUrls, type ReturnTargets } from "./return-targets.js";
import { grantCodeHash, isGrantCode } from "./room-grants.js";
import { isRoomSlug, UUID_PATTERN } from "./room-input.js";
import type { ManagedRoomGrantConsumeResult, RoomRecord, Storage } from "./storage-contracts.js";

const IDENTITY_LIFETIME_SECONDS = 86_400;

type ExchangeCode = "invalid_request" | "room_not_found" | "grant_invalid" | "grant_revoked" | "room_closed" | "access_expired" | "room_paused"
  | "capacity_full" | "rate_limited" | "dependency_unavailable";

const STATUS: Record<ExchangeCode, number> = {
  invalid_request: 400, room_not_found: 404, grant_invalid: 409, grant_revoked: 410, room_closed: 410, access_expired: 410,
  room_paused: 423, capacity_full: 503, rate_limited: 429, dependency_unavailable: 503
};

export interface ExchangeResult {
  status: number;
  body: Record<string, unknown>;
  retryAfterSeconds?: number;
}

function failure(code: ExchangeCode, message: string, requestId: string, retryAfterSeconds?: number): ExchangeResult {
  const retryable = code === "rate_limited" || code === "capacity_full" || code === "dependency_unavailable";
  return {
    status: STATUS[code],
    body: { error: { code, message, requestId, retryable, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } },
    ...(retryAfterSeconds ? { retryAfterSeconds } : {})
  };
}

type ExchangeInput = {
  storage: Storage;
  payload: unknown;
  secret: string;
  requestId: string;
  reserveAdmission(): Promise<boolean>;
  /** Sends a delegated success while the assignment is still protected by the room lock. */
  release?: (result: ExchangeResult) => void;
  /** VRATA_RETURN_TARGETS: the portal's allowlist that turns the grant's returnContext into the way back. */
  returnTargets?: ReturnTargets;
  now?: () => number;
};

const grantRefused = (code: Extract<ManagedRoomGrantConsumeResult, { ok: false }>["code"], requestId: string) => {
  const messages = {
    grant_invalid: "The invitation is used up or not valid for this room",
    grant_revoked: "The invitation was withdrawn",
    capacity_full: "The room is full",
    room_closed: "The room is closed",
    access_expired: "Room access has expired",
    room_paused: "The room is paused"
  };
  return failure(code, messages[code], requestId, code === "capacity_full" ? 60 : undefined);
};

const exchangeIdentityService = (input: ExchangeInput, cutoffMs: number | null) =>
  createRoomIdentityService(input.storage.roomIdentities, input.secret, input.now ?? Date.now, {
    identityLifetimeSeconds: IDENTITY_LIFETIME_SECONDS, sessionLifetimeSeconds: 900,
    ...(cutoffMs === null ? {} : { sessionDeadlineSeconds: Math.floor(cutoffMs / 1000) })
  });

async function exchangeStandaloneEntry(input: ExchangeInput, room: RoomRecord, requestedRoomId: string, code: string): Promise<ExchangeResult> {
  const entries = input.storage.managedRoomAdministrators?.standaloneEntries;
  if (room.roomType !== "standard" || !entries) return failure("room_not_found", "Room not found", input.requestId);
  if (!await input.reserveAdmission()) return failure("rate_limited", "Too many entries from this network", input.requestId, 60);
  const scope = { tenantId: room.tenantId, roomId: room.roomId };
  const codeHash = grantCodeHash(assignmentOnlyAdministratorKey(input.secret), code);
  const service = exchangeIdentityService(input, managedRoomCutoffMs(room));
  const consumed = await entries.consume(scope, codeHash);
  if (!consumed.ok) return grantRefused(consumed.code, input.requestId);
  let issued: Awaited<ReturnType<typeof service.issueStandaloneAdministratorCredential>>;
  try {
    issued = await service.issueStandaloneAdministratorCredential(consumed.proof, consumed.assignmentId);
  } catch (error) {
    await consumed.releaseUse().catch(() => undefined);
    if (error instanceof IdentityStorageError) {
      if (error.code === "room_blocked") return grantRefused("room_closed", input.requestId);
      if (error.code === "identity_not_active") return grantRefused("grant_revoked", input.requestId);
    }
    throw error;
  }
  // The credential has been signed: session issuance, the fence and HTTP delivery cannot reopen the code.
  try {
    const session = await service.issueSession(issued.credential, scope);
    if (session.roomAdministratorAssignmentId !== consumed.assignmentId) return grantRefused("grant_revoked", input.requestId);
    const returnUrls = input.returnTargets ? resolveReturnUrls(input.returnTargets, consumed.returnContext) : null;
    return await releaseAssignmentExchange(input, session, consumed.assignmentId, { status: 200, body: {
      roomId: room.roomId, requestedRoomId, participantId: session.identity.participantId, role: session.role,
      sessionToken: session.sessionToken, sessionExpiresAt: new Date(session.expiresAtSeconds * 1000).toISOString(),
      identityProtocolVersion: 2, identityCredential: issued.credential,
      ...(consumed.returnContext ? { returnContext: consumed.returnContext } : {}),
      ...(returnUrls ? { returnUrls } : {})
    } });
  } catch (error) {
    if (error instanceof IdentityStorageError && error.code === "identity_not_active") return grantRefused("grant_revoked", input.requestId);
    throw error;
  }
}

/**
 * The runtime trades the code from the URL fragment for a v2 identity. Assignment entry becomes
 * irreversible as soon as the first identity credential is signed.
 */
export async function exchangeRoomGrant(input: ExchangeInput): Promise<ExchangeResult> {
  const { storage, requestId } = input;
  const now = input.now ?? Date.now;
  const payload = input.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return failure("invalid_request", "Request body must be a JSON object", requestId);
  const { roomId, code, displayName: rawDisplayName, ...rest } = payload as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return failure("invalid_request", `Unexpected fields: ${Object.keys(rest).join(", ")}`, requestId);
  if (!isRoomSlug(roomId)) return failure("invalid_request", "roomId must be a room UUID or slug", requestId);
  if (!isGrantCode(code)) return failure("invalid_request", "code is not a grant code", requestId);
  const displayName = typeof rawDisplayName === "string" ? rawDisplayName.trim().replace(/\s+/g, " ").slice(0, 40) : "";
  if (rawDisplayName !== undefined && (typeof rawDisplayName !== "string" || !displayName)) return failure("invalid_request", "displayName must have 1 to 40 characters", requestId);

  if (await storage.identityProtocol.minimum() < 2) return failure("dependency_unavailable", "Room identity v2 is not active on this platform", requestId, 30);
  const room = await storage.getRoom(roomId);
  if (!room) return failure("room_not_found", "Room not found", requestId);
  if (!room.managed) return exchangeStandaloneEntry(input, room, roomId, code);
  if (!UUID_PATTERN.test(roomId)) return failure("invalid_request", "A managed room requires a room UUID", requestId);
  if (!await input.reserveAdmission()) return failure("rate_limited", "Too many entries from this network", requestId, 60);

  const administratorKey = assignmentOnlyAdministratorKey(input.secret);
  const consumed = await storage.consumeManagedRoomGrant(roomId, grantCodeHash(input.secret, code), grantCodeHash(administratorKey, code),
    room.managed.kind === "custom" ? grantCodeHash(operatorCustomAdministratorKey(input.secret), code) : undefined);
  if (!consumed.ok) return grantRefused(consumed.code, requestId);
  const { grant, operatorCustomEntry } = consumed;
  const assignmentId = grant.administratorAssignmentId;
  if (assignmentId && !consumed.releaseAssignmentUse) throw new Error("assignment_grant_reservation_missing");
  const releaseUse = consumed.releaseAssignmentUse ?? (() => storage.releaseManagedRoomGrantUse(grant.grantId));
  const privateGuest = consumed.room.managed?.kind === "custom" && grant.role === "guest";
  if (privateGuest && !privateRoomGuestGrantActive(consumed.room, grant)) {
    await releaseUse();
    return failure("grant_revoked", "The invitation was withdrawn", requestId);
  }
  const cutoffMs = managedRoomCutoffMs(consumed.room);
  if (v2RoomSessionLifetimeSeconds(consumed.room, now()) <= 0) {
    await releaseUse();
    return failure("access_expired", "Room access has expired", requestId);
  }
  const scope = { tenantId: consumed.room.tenantId, roomId: consumed.room.roomId };
  const account = grant.subject && grant.role !== "guest" ? { subject: grant.subject, role: grant.role } : null;
  // A revoke of this account that has not reached its identities yet is finished first, so this entry never resumes
  // a generation the portal already ended (and a late finisher never ends this entry).
  if (account && !operatorCustomEntry) {
    try {
      for (const revoked of await storage.listIncompleteManagedAccountRevocations(roomId, account.subject)) await completeGrantRevocation(storage, revoked);
    } catch (error) {
      if (assignmentId) await releaseUse().catch(() => undefined);
      throw error;
    }
  }
  let service: ReturnType<typeof createRoomIdentityService>;
  let issued: Awaited<ReturnType<typeof service.admitGrant>> & { resumed?: boolean };
  try {
    service = exchangeIdentityService(input, cutoffMs);
    // Account and assignment visits resume their respective generations; a guest always starts a new one.
    issued = account
      ? await service.admitAccountGrant({ ...scope, displayName: displayName || grant.displayName || "Participant", grantId: grant.grantId, role: account.role, subject: account.subject,
        owner: !assignmentId && consumed.room.roomType === "personal" && consumed.room.managed?.ownerSubject === account.subject,
        administratorAssignmentId: assignmentId, operatorCustomEntry })
      : await service.admitGrant({ ...scope, displayName: displayName || grant.displayName || "Guest", grantId: grant.grantId });
  } catch (error) {
    await releaseUse().catch(() => undefined);
    if (error instanceof IdentityStorageError && error.code === "room_blocked") return failure("room_closed", "The room does not admit new participants", requestId);
    if (error instanceof IdentityStorageError && error.code === "identity_capacity_reached") return failure("capacity_full", "The room is full", requestId, 60);
    if (assignmentId && error instanceof IdentityStorageError && error.code === "identity_forbidden") {
      const block = getManagedAccessBlockReason(await storage.getRoom(roomId), now());
      return block ? failure(block, "The room does not admit new participants", requestId)
        : failure("grant_revoked", "The invitation was withdrawn", requestId);
    }
    throw error;
  }
  const withdraw = () => storage.roomIdentities.revoke(scope, issued.identity.identityId, issued.identity.authEpoch).catch(() => undefined);
  try {
    await storage.recordManagedRoomGrantIdentity(grant.grantId, issued.identity.identityId);
  } catch (error) {
    // A guest identity the grant cannot revoke later must not stay usable. An account generation needs no link: a
    // revoke finds it by the account and the grant that created it, and another device may already use it.
    if (!account) await withdraw();
    // The assignment code is already spent at this point, even when the response never reaches the client.
    if (!assignmentId) await storage.releaseManagedRoomGrantUse(grant.grantId).catch(() => undefined);
    throw error;
  }
  // A revoke reads the identities of the grant after it marked the grant revoked. Reading the grant after the
  // identity is recorded closes the gap: either the revoke lists this identity, or this exchange sees the revoke.
  const current = await storage.getManagedRoomGrant(grant.grantId);
  if (!current || current.revokedAt) {
    // Only what this exchange created: a resumed generation belongs to another entry, which the revoke judges itself.
    if (!issued.resumed) await withdraw();
    return failure("grant_revoked", "The invitation was withdrawn", requestId);
  }
  let session: Awaited<ReturnType<typeof service.issueSession>>;
  try {
    session = await service.issueSession(issued.credential, scope);
  } catch (error) {
    if (error instanceof IdentityStorageError && error.code === "identity_session_expired") return failure("access_expired", "Room access has expired", requestId);
    if (assignmentId && error instanceof IdentityStorageError && error.code === "identity_not_active") {
      return failure("grant_revoked", "The invitation was withdrawn", requestId);
    }
    throw error;
  }
  if (assignmentId && session.roomAdministratorAssignmentId !== assignmentId) {
    return failure("grant_revoked", "The invitation was withdrawn", requestId);
  }
  const returnUrls = input.returnTargets ? resolveReturnUrls(input.returnTargets, grant.returnContext) : null;
  const result = {
    status: 200,
    body: {
      roomId: scope.roomId,
      participantId: issued.identity.participantId,
      // The role the room gives now: a host grant makes only the first host (identity v2 rules).
      role: session.role,
      sessionToken: session.sessionToken,
      sessionExpiresAt: new Date(session.expiresAtSeconds * 1000).toISOString(),
      ...(cutoffMs === null ? {} : { cutoff: new Date(cutoffMs).toISOString() }),
      identityProtocolVersion: 2,
      identityCredential: issued.credential,
      ...(grant.returnContext ? { returnContext: grant.returnContext } : {}),
      ...(returnUrls ? { returnUrls } : {})
    }
  };
  if (!assignmentId) return result;
  return releaseAssignmentExchange(input, session, assignmentId, result);
}

async function releaseAssignmentExchange(input: ExchangeInput, session: Awaited<ReturnType<ReturnType<typeof createRoomIdentityService>["issueSession"]>>,
  assignmentId: string, result: ExchangeResult): Promise<ExchangeResult> {
  const { storage, requestId } = input;
  try {
    return await storage.withRoomIdentityEffect({ ...session.identity, permission: "room.join",
      roomAdministratorAssignmentId: assignmentId, expiresAtSeconds: session.expiresAtSeconds }, async (scoped, current) => {
      result.body.role = current.role;
      scoped.releaseResponse(() => input.release?.(result));
      return result;
    });
  } catch (error) {
    if (!(error instanceof IdentityStorageError)) throw error;
    if (error.code === "identity_session_expired") return failure("access_expired", "Room access has expired", requestId);
    if (error.code === "room_blocked" || error.code === "room_not_found") {
      const block = getManagedAccessBlockReason(await storage.getRoom(session.identity.roomId), (input.now ?? Date.now)()) ?? "room_closed";
      return failure(block, "The room does not admit new participants", requestId);
    }
    if (error.code === "identity_not_active" || error.code === "identity_forbidden") {
      return failure("grant_revoked", "The invitation was withdrawn", requestId);
    }
    throw error;
  }
}

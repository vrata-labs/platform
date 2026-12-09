import { createHash, createHmac, randomUUID } from "node:crypto";
import { isRoomAdministratorAssignmentId, ROOM_PAGE_FEATURE_FLAGS as FEATURE_KEYS, ROOM_PAGE_AVATAR_FLAGS as AVATAR_KEYS,
  ROOM_PAGE_SESSION_ACTIONS as SESSION_ACTIONS, type RoomMonitorChange, type RoomPageControls, type RoomPageFlag, type RoomPageControlRequest } from "@vrata/shared-types";
import { referenceTemplateContract } from "@vrata/templates";
import { isHostControlsEnabled, isRoomAccessPolicyEnabled } from "./feature-flags.js";
import { fail, validAccountSubject, validCounter, validId } from "./identity/authority.js";
import type { RoomIdentityCommand, RoomIdentityProof } from "./identity/contracts.js";
import { assertV2InviteInput, hashInviteTokenWithSecret } from "./identity/invite-policy.js";
import type { RoomAdministratorCommand } from "./identity/room-administrators.js";
import { allowsPrivateRoomGuest, isPrivateRoomGuestAccess, privateRoomGuestAccessApproved, type PrivateRoomGuestAccess } from "./private-room-guest-access.js";
import { grantCodeHash, grantEntryUrl } from "./room-grants.js";
import type { ManagedRosterCommand } from "./storage-managed-room-administrators.js";
import type { RoomSceneLibraryStorage } from "./storage-room-scene-library.js";
import type { ManagedRoomGrantInput, RoomInviteRecord, RoomPageSource, RoomRecord, Storage } from "./storage-contracts.js";

type Manager = "owner" | "administrator";
export type PageControlActor =
  | { role: Manager; proof: RoomIdentityProof; expiresAtSeconds: number }
  | { role: Manager; accountSubject: string };

const FLAG_KEYS = [...FEATURE_KEYS, ...AVATAR_KEYS] as const;
type Flag = (typeof FLAG_KEYS)[number];

export type PageControlCommand =
  | Exclude<RoomPageControlRequest, { type: "session" }>
  | { type: "session"; action: RoomIdentityCommand; expectedRevision: number };

export function parsePageControlCommand(input: unknown): PageControlCommand | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { type, field, value, expectedRevision, action, target, requestId, role, waitingRoom, decision } = input as Record<string, unknown>;
  const hasOnly = (...keys: string[]) => Object.keys(input).every(key => key === "type" || keys.includes(key));
  switch (type) {
    case "set-flag":
      return hasOnly("field", "value", "expectedRevision") && (field === "guestAllowed" || FLAG_KEYS.includes(field as Flag))
        && typeof value === "boolean" && typeof expectedRevision === "string" && /^[a-f0-9]{64}$/.test(expectedRevision)
        ? { type, field: field as Flag | "guestAllowed", value, expectedRevision } : null;
    case "guest-access":
      return hasOnly("value", "expectedRevision") && isPrivateRoomGuestAccess(value) && validCounter(expectedRevision)
        ? { type, value, expectedRevision } : null;
    case "session": {
      if (!hasOnly("action", "target", "expectedRevision") || !validCounter(expectedRevision)) return null;
      if (action === "lock" || action === "unlock" || action === "end") {
        return target === undefined ? { type, action: { type: action }, expectedRevision } : null;
      }
      return SESSION_ACTIONS.includes(action as RoomIdentityCommand["type"]) && validId(target)
        ? { type, action: { type: action as Exclude<RoomIdentityCommand, { type: "lock" | "unlock" | "end" }>["type"], targetParticipantId: target },
          expectedRevision } : null;
    }
    case "assign-administrator":
      return hasOnly("target", "expectedRevision") && validId(target) && validCounter(expectedRevision) ? { type, target, expectedRevision } : null;
    case "revoke-administrator":
      return hasOnly("target", "expectedRevision") && isRoomAdministratorAssignmentId(target) && validCounter(expectedRevision) ? { type, target, expectedRevision } : null;
    case "create-invite":
      return hasOnly("requestId", "role", "waitingRoom", "expectedRevision") && isRoomAdministratorAssignmentId(requestId)
        && (role === "guest" || role === "member") && typeof waitingRoom === "boolean"
        && (expectedRevision === undefined || validCounter(expectedRevision)) ? { type, requestId, role, waitingRoom, expectedRevision } : null;
    case "revoke-invite":
      return hasOnly("target") && isRoomAdministratorAssignmentId(target) ? { type, target } : null;
    case "waiting-decision":
      return hasOnly("target", "decision") && isRoomAdministratorAssignmentId(target) && (decision === "approved" || decision === "rejected")
        ? { type, target, decision } : null;
    default:
      return null;
  }
}

type LocalInvite = Pick<RoomInviteRecord, "inviteId" | "roomId" | "role" | "tokenHash" | "waitingRoomEnabled" | "expiresAt" | "createdAt" | "createdBy">;
export interface PageControlStorage extends Pick<Storage, "getRoom" | "roomAdministrators" | "roomIdentities"
  | "listRoomInvites" | "revokeRoomInvite" | "listWaitingRoomRequests" | "updateWaitingRoomRequest"
  | "listSceneBundles" | "listSceneBundleVersions" | "setRoomSceneBundleUrl" | "getPrivateSceneVersion"
  | "registerPrivateSceneVersion" | "publishPrivateScene">, RoomSceneLibraryStorage {
  pageParticipants(roomId: string): Promise<RoomPageControls["participants"]>;
  updatePageRoom(room: RoomRecord, patch: Partial<RoomRecord>): Promise<RoomRecord>;
  createPageInvite(input: LocalInvite): Promise<RoomInviteRecord | null>;
  recordPageChange(roomId: string, operation: RoomMonitorChange["operation"], result: RoomMonitorChange["result"]): Promise<void>;
  managed?: {
    roster(command: ManagedRosterCommand): ReturnType<typeof import("./storage-managed-room-administrators.js").executeManagedOwnerRoster>;
    updateGuest(revision: number, value: PrivateRoomGuestAccess, operationId: string): ReturnType<Storage["updateManagedRoomAccess"]>;
    hasGuestInvite(id: string): Promise<boolean>;
    issueGuestInvite(input: ManagedRoomGrantInput): ReturnType<Storage["issueManagedRoomGrant"]>;
  };
}

export type PageControlEffect<T> = (storage: PageControlStorage, page: RoomPageSource, actor: PageControlActor,
  assertCurrent: () => void) => Promise<T>;

export interface PageControlsContext {
  inviteLink(roomId: string, token: string): string;
  secret(): string;
}

function policy(room: RoomRecord, page: RoomPageSource, role: Manager) {
  const standalone = !page.managed;
  const custom = room.managed?.kind === "custom";
  const owner = role === "owner";
  const writable = !page.managedPageReadOnly;
  const active = writable && !page.disabled && !page.ended;
  const session = active && isHostControlsEnabled() && (standalone || custom);
  const transferOwner = session && standalone && room.roomType === "personal" && owner;
  return {
    settings: writable && standalone && owner,
    directGuest: writable && standalone && owner && isRoomAccessPolicyEnabled() && room.roomType !== "personal"
      && (page.roomVisibility === "public" || page.roomVisibility === "unlisted"),
    guestAccess: writable && custom && privateRoomGuestAccessApproved(room),
    localInvites: active && standalone,
    managedInvite: active && custom && privateRoomGuestAccessApproved(room) && allowsPrivateRoomGuest(room.managed?.guestAccess, "invite"),
    roster: owner && ((active && standalone) || (writable && custom)),
    sessionActions: session ? SESSION_ACTIONS.filter(action => action !== "transfer-owner" || transferOwner) : [],
    liveMeeting: active
  };
}

function roomFlags(room: RoomRecord) {
  return {
    voice: room.features.voice, spatialAudio: room.features.spatialAudio, screenShare: room.features.screenShare,
    avatarsEnabled: room.avatarConfig?.avatarsEnabled ?? false,
    avatarFallbackCapsulesEnabled: room.avatarConfig?.avatarFallbackCapsulesEnabled ?? false,
    avatarSeatsEnabled: room.avatarConfig?.avatarSeatsEnabled ?? false,
    guestAllowed: room.guestAllowed === true
  };
}

function settingsRevision(room: RoomRecord, page: RoomPageSource) {
  return createHash("sha256").update(JSON.stringify([room.templateId, room.templateVersion, room.roomType, page.roomVisibility, roomFlags(room)])).digest("hex");
}

function localOwner(actor: Extract<PageControlActor, { proof: RoomIdentityProof }>) {
  return { actorType: "room-session" as const, proof: actor.proof, expiresAtSeconds: actor.expiresAtSeconds };
}

async function getRoom(storage: PageControlStorage, roomId: string, page: RoomPageSource) {
  const room = await storage.getRoom(roomId);
  if (!room || room.tenantId !== page.tenantId) fail("room_not_found");
  return room;
}

export async function readPageControls(storage: PageControlStorage, roomId: string, page: RoomPageSource, actor: PageControlActor): Promise<RoomPageControls> {
  const room = await getRoom(storage, roomId, page);
  const capabilities = policy(room, page, actor.role);
  const reference = referenceTemplateContract(room.templateSnapshot);
  const flags = roomFlags(room);
  const authority = capabilities.sessionActions.length ? await storage.roomIdentities.authority(room) : null;
  const roster = !capabilities.roster ? null : "proof" in actor
    ? await storage.roomAdministrators.execute(localOwner(actor), { type: "list" })
    : await storage.managed?.roster({ type: "list" });
  const invites = capabilities.localInvites ? await storage.listRoomInvites(roomId) : [];
  const waiting = capabilities.localInvites ? await storage.listWaitingRoomRequests(roomId) : [];
  const participants = capabilities.sessionActions.length || (capabilities.roster && !page.managed) ? await storage.pageParticipants(roomId) : [];
  return {
    capabilities, revision: settingsRevision(room, page),
    settings: {
      flags: Object.entries(flags).map(([field, value]) => {
        const editable = field === "guestAllowed" ? capabilities.directGuest : capabilities.settings;
        const source = page.managed ? "portal" : "room";
        const restriction = editable ? null : source === "portal" ? "portal-policy" : actor.role !== "owner" ? "owner-only"
          : field === "guestAllowed" ? "admission-policy" : "room-unavailable";
        return { field: field as RoomPageFlag, value, source, editable, restriction };
      }),
      template: { id: room.templateId, version: room.templateVersion, source: "template",
        settings: reference?.defaults.settings ?? null, surfaces: reference?.defaults.surfaces.map(({ label, allowedObjectTypes }) => ({ label, allowedObjectTypes })) ?? [] },
      admission: { visibility: page.roomVisibility, source: page.managed ? "portal" : "operator" },
      managed: room.managed ? {
        kind: room.managed.kind, status: room.managed.status, accessUntil: room.managed.accessUntil, revision: room.managed.revision,
        guestAccess: room.managed.kind === "custom" ? (privateRoomGuestAccessApproved(room) ? room.managed.guestAccess ?? "owner" : "owner") : null,
        mediaModes: room.managed.mediaModes ?? null, features: room.managed.features ?? null, source: "portal"
      } : null,
      remoteBrowser: { value: room.remoteBrowserUrlPolicy ?? "allowlist", source: page.managed ? "portal" : "operator" }
    },
    session: authority ? { revision: authority.revision, locked: page.locked, ended: page.ended,
      presenterParticipantId: authority.presenterIdentityId ? (await storage.roomIdentities.get(room, authority.presenterIdentityId))?.participantId ?? null : null } : null,
    participants,
    roster: roster?.type === "list" ? { revision: roster.revision,
      items: roster.items.map(item => ({
        assignmentId: item.assignmentId, label: "subject" in item ? item.subject : item.displayName
      })) } : null,
    invites: invites.filter(invite => !invite.revokedAt && Date.parse(invite.expiresAt) > Date.now())
      .map(({ inviteId, role, expiresAt, waitingRoomEnabled }) => ({ inviteId, role, expiresAt, waitingRoomEnabled })),
    waiting: waiting.filter(item => item.status === "pending").map(({ requestId, displayName }) => ({ requestId, displayName }))
  };
}

function failIfConflict(expected: number | string, actual: number | string | undefined) {
  if (expected !== actual) fail("authority_conflict");
}

function attemptKey(context: PageControlsContext, roomId: string, actorId: string, requestId: string) {
  const bytes = createHmac("sha256", context.secret()).update(JSON.stringify(["room-page-invite", roomId, actorId, requestId])).digest();
  const hex = bytes.toString("hex");
  return { token: bytes.toString("base64url"), id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}` };
}

export async function applyPageControls(storage: PageControlStorage, roomId: string, page: RoomPageSource, actor: PageControlActor,
  command: PageControlCommand, context: PageControlsContext, assertCurrent: () => void) {
  const room = await getRoom(storage, roomId, page);
  const capabilities = policy(room, page, actor.role);
  const actorId = "proof" in actor ? actor.proof.participantId : actor.accountSubject;
  const at = Date.now();
  assertCurrent();
  switch (command.type) {
    case "set-flag": {
      if (command.field === "guestAllowed" ? !capabilities.directGuest : !capabilities.settings) fail("identity_forbidden");
      failIfConflict(command.expectedRevision, settingsRevision(room, page));
      const { field, value } = command;
      if (roomFlags(room)[field] === value) break;
      const patch: Partial<RoomRecord> = field === "guestAllowed" ? { guestAllowed: value }
        : FEATURE_KEYS.includes(field as (typeof FEATURE_KEYS)[number]) ? { features: { ...room.features, [field]: value } }
        : { avatarConfig: { ...room.avatarConfig, avatarsEnabled: room.avatarConfig?.avatarsEnabled ?? false,
          avatarFallbackCapsulesEnabled: room.avatarConfig?.avatarFallbackCapsulesEnabled ?? false,
          avatarQualityProfile: room.avatarConfig?.avatarQualityProfile ?? "desktop-standard", [field]: value } };
      await storage.updatePageRoom(room, patch);
      break;
    }
    case "guest-access": {
      if (!capabilities.guestAccess || !storage.managed) fail("identity_forbidden");
      failIfConflict(command.expectedRevision, room.managed?.revision);
      if (room.managed?.guestAccess !== command.value) {
        const updated = await storage.managed.updateGuest(command.expectedRevision, command.value, randomUUID());
        if (!updated || typeof updated === "string") fail("authority_conflict");
      }
      break;
    }
    case "session": {
      const { action, expectedRevision } = command;
      if (!capabilities.sessionActions.includes(action.type)) fail("identity_forbidden");
      if ("targetParticipantId" in action) {
        if (action.type !== "revoke-presenter" && !(await storage.pageParticipants(roomId))
          .some(participant => participant.participantId === action.targetParticipantId)) fail("room_not_found");
        if (action.type === "transfer-owner" && "proof" in actor && action.targetParticipantId === actor.proof.participantId) fail("identity_forbidden");
      }
      await storage.roomIdentities.transitionFromPage(room, { actorType: "room-page", role: actor.role, actorId,
        ...("proof" in actor ? { participantId: actorId } : { accountSubject: actorId }) }, expectedRevision, action, assertCurrent);
      break;
    }
    case "assign-administrator":
    case "revoke-administrator": {
      if (!capabilities.roster) fail("identity_forbidden");
      const { expectedRevision, target } = command;
      if ("proof" in actor) {
        const change: RoomAdministratorCommand = command.type === "assign-administrator"
          ? { type: "assign", participantId: target, expectedRevision } : { type: "revoke", assignmentId: target, expectedRevision };
        await storage.roomAdministrators.execute(localOwner(actor), change);
      } else {
        if (!storage.managed) fail("identity_forbidden");
        if (command.type === "assign-administrator" && (!validAccountSubject(target) || target === actor.accountSubject)) fail("invalid_identity_input");
        const result = await storage.managed.roster(command.type === "assign-administrator"
          ? { type: "assign", subject: target, expectedRevision } : { type: "revoke", assignmentId: target, expectedRevision });
        if (result.type === "revision_mismatch") fail("authority_conflict");
        if (result.type === "room_administrator_assignment_not_found") fail("room_not_found");
      }
      break;
    }
    case "create-invite": {
      const { id, token } = attemptKey(context, roomId, actorId, command.requestId);
      const expiresAt = new Date(at + 3_600_000).toISOString();
      if ("proof" in actor) {
        if (!capabilities.localInvites || command.expectedRevision !== undefined) fail("identity_forbidden");
        const tokenHash = hashInviteTokenWithSecret(token, context.secret());
        const input = { inviteId: id, roomId, role: command.role, tokenHash, waitingRoomEnabled: command.waitingRoom,
          expiresAt, createdAt: new Date(at).toISOString(), createdBy: actorId };
        assertV2InviteInput(input, () => at);
        const invite = await storage.createPageInvite(input);
        if (!invite) return { actorId };
        return { actorId, inviteLink: context.inviteLink(roomId, token), expiresAt: invite.expiresAt };
      }
      if (!capabilities.managedInvite || !storage.managed || command.role !== "guest" || command.waitingRoom) fail("identity_forbidden");
      failIfConflict(command.expectedRevision ?? -1, room.managed?.revision);
      const codeHash = grantCodeHash(context.secret(), token);
      const previous = await storage.managed.hasGuestInvite(id);
      assertCurrent();
      if (previous) return { actorId };
      const inviteLink = grantEntryUrl(process.env.RUNTIME_BASE_URL, roomId, token);
      if (!inviteLink) fail("identity_forbidden");
      const invite = await storage.managed.issueGuestInvite({ grantId: id, roomId, codeHash, role: "guest", purpose: "invite",
        maxUses: 1, expiresAt, expectedRoomRevision: command.expectedRevision, operationId: id });
      if (!invite || typeof invite === "string") fail("identity_forbidden");
      return { actorId, inviteLink, expiresAt: invite.expiresAt };
    }
    case "revoke-invite":
      if (!capabilities.localInvites) fail("identity_forbidden");
      if (!await storage.revokeRoomInvite(roomId, command.target, new Date(at).toISOString(), actorId)) fail("room_not_found");
      break;
    case "waiting-decision":
      if (!capabilities.localInvites) fail("identity_forbidden");
      if (!await storage.updateWaitingRoomRequest(roomId, command.target, {
        status: command.decision, decidedAt: new Date(at).toISOString(), decidedBy: actorId
      })) fail("room_not_found");
      break;
  }
  return { actorId };
}

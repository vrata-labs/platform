import type { RoomMediaModes } from "./room-media-modes.js";
import type { RoomTemplateSettings } from "./room-template.js";

export const ROOM_PAGE_FEATURE_FLAGS = ["voice", "spatialAudio", "screenShare"] as const;
export const ROOM_PAGE_AVATAR_FLAGS = ["avatarsEnabled", "avatarFallbackCapsulesEnabled", "avatarSeatsEnabled"] as const;
export type RoomPageFlag = (typeof ROOM_PAGE_FEATURE_FLAGS)[number] | (typeof ROOM_PAGE_AVATAR_FLAGS)[number] | "guestAllowed";
export type RoomPageGuestAccess = "owner" | "invite" | "public";
export const ROOM_PAGE_SESSION_ACTIONS = ["lock", "unlock", "end", "grant-presenter", "revoke-presenter", "transfer-host", "remove", "transfer-owner"] as const;
export type RoomPageSessionAction = (typeof ROOM_PAGE_SESSION_ACTIONS)[number];

export type RoomPageControlRequest =
  | { type: "set-flag"; field: RoomPageFlag; value: boolean; expectedRevision: string }
  | { type: "guest-access"; value: RoomPageGuestAccess; expectedRevision: number }
  | { type: "session"; action: RoomPageSessionAction; target?: string; expectedRevision: number }
  | { type: "assign-administrator" | "revoke-administrator"; target: string; expectedRevision: number }
  | { type: "create-invite"; requestId: string; role: "guest" | "member"; waitingRoom: boolean; expectedRevision?: number }
  | { type: "revoke-invite"; target: string }
  | { type: "waiting-decision"; target: string; decision: "approved" | "rejected" };

export interface RoomPageControls {
  revision: string;
  capabilities: {
    settings: boolean;
    directGuest: boolean;
    guestAccess: boolean;
    localInvites: boolean;
    managedInvite: boolean;
    roster: boolean;
    sessionActions: RoomPageSessionAction[];
    liveMeeting: boolean;
  };
  settings: {
    flags: { field: RoomPageFlag; value: boolean; source: "room" | "portal"; editable: boolean;
      restriction: "portal-policy" | "owner-only" | "admission-policy" | "room-unavailable" | null }[];
    template: {
      id: string; version: string; source: "template"; settings: RoomTemplateSettings | null;
      surfaces: { label: string; allowedObjectTypes: string[] }[];
    };
    admission: { visibility: string | null; source: "operator" | "portal" };
    managed: {
      kind: "reference" | "custom" | "demo-instance"; status: "active" | "paused" | "closed"; accessUntil: string;
      revision: number; guestAccess: RoomPageGuestAccess | null; mediaModes: RoomMediaModes | null;
      features: { voice: boolean; screenShare: boolean; documents: boolean } | null; source: "portal";
    } | null;
    remoteBrowser: { value: "allowlist" | "public-https"; source: "operator" | "portal" };
  };
  session: { revision: number; locked: boolean; ended: boolean; presenterParticipantId: string | null } | null;
  participants: { participantId: string; displayName: string | null }[];
  roster: { revision: number; items: { assignmentId: string; label: string }[] } | null;
  invites: { inviteId: string; role: string; expiresAt: string; waitingRoomEnabled: boolean }[];
  waiting: { requestId: string; displayName: string }[];
}

import test from "node:test";
import assert from "node:assert/strict";
import { getRoomPermissions } from "@vrata/shared-types";
import { parseParticipantAuthority } from "./participant-authority.js";

const self = () => ({ participantId: "self", status: "active", role: "presenter", permissions: getRoomPermissions("presenter"), isOwner: false });

test("participant access derives capabilities from explicit permissions, never a stronger role or flags", () => {
  const value = { ...self(), permissions: ["room.join", "document.view", "document.upload"], access: { canStartScreenShare: true, canManageRoomSession: true } };
  const parsed = parseParticipantAuthority(value, 4, "self")!;
  assert.equal(parsed.access.role, "presenter"); assert.equal(parsed.access.canStartScreenShare, false);
  assert.equal(parsed.access.canManageRoomSession, false); assert.equal(parsed.access.canPresentDocuments, false);
  value.permissions.push("screen-share.start"); assert.equal(parsed.access.permissions.includes("screen-share.start"), false);
});

test("standard page ownership stays separate from personal-room VR ownership", () => {
  const parsed = parseParticipantAuthority({ ...self(), role: "member", permissions: getRoomPermissions("member"), isRoomPageOwner: true }, 9, "self")!;
  assert.equal(parsed.isOwner, false); assert.equal(parsed.isRoomPageOwner, true);
  assert.equal(parsed.access.role, "member"); assert.equal(parsed.access.canManageRoomSession, false);
  assert.equal(parseParticipantAuthority({ ...self(), isRoomPageOwner: "true" }, 9, "self")!.isRoomPageOwner, false);
});

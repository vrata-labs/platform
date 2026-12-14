import assert from "node:assert/strict";
import test from "node:test";
import { getStandardRoomTemplateVersionContract } from "./standard-room-definitions.js";
import { materializeReferenceTemplate } from "./materialization.js";

const personal = getStandardRoomTemplateVersionContract("personal-room-basic", "1.0.0")!;

test("personal invariants reject conflicting overrides instead of silently correcting them", () => {
  assert.throws(() => materializeReferenceTemplate(personal, {}), /missing_personal_room_owner/);
  for (const [input, reason] of [
    [{ roomType: "standard" }, "template_room_type_conflict"],
    [{ visibility: "public" }, "personal_room_must_be_private"],
    [{ guestAllowed: true }, "personal_room_guest_access_forbidden"],
    [{ sceneBundleUrl: "https://other.example/scene.json" }, "reference_scene_override_not_allowed"]
  ] as const) assert.throws(() => materializeReferenceTemplate(personal, { ownerParticipantId: "owner-123", ...input }), new RegExp(reason));
  const result = materializeReferenceTemplate(personal, { ownerParticipantId: "owner-123" });
  assert.equal(result.roomType, "personal");
  assert.equal(result.visibility, "private");
  assert.equal(result.guestAllowed, false);
});

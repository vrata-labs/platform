import assert from "node:assert/strict";
import test from "node:test";
import { displayOwnerParticipantId, personalRoomInviteFields } from "./template-picker.js";
import { type RoomRecord } from "./index.js";

test("current authority presentation takes precedence over frozen legacy owner metadata", () => {
  type OwnerRoom = Pick<RoomRecord, "roomType" | "ownerParticipantId" | "currentOwnerParticipantId">;
  const cases: Array<[OwnerRoom, string | null, { role?: "member" }]> = [
    [{ roomType: "personal", ownerParticipantId: null, currentOwnerParticipantId: "new-owner" }, "new-owner", {}],
    [{ roomType: "personal", ownerParticipantId: null, currentOwnerParticipantId: null }, null, { role: "member" }],
    [{ roomType: "personal", ownerParticipantId: "legacy-owner", currentOwnerParticipantId: null }, null, { role: "member" }],
    [{ roomType: "personal", ownerParticipantId: "legacy-owner", currentOwnerParticipantId: "new-owner" }, "new-owner", {}],
    [{ roomType: "personal", ownerParticipantId: "legacy-owner" }, "legacy-owner", {}],
    [{ roomType: "standard", ownerParticipantId: null, currentOwnerParticipantId: null }, null, {}]
  ];
  const before = structuredClone(cases);
  for (const [room, owner, fields] of cases) { assert.equal(displayOwnerParticipantId(room), owner); assert.deepEqual(personalRoomInviteFields(room), fields); }
  assert.deepEqual(cases, before);
});

import test from "node:test";
import assert from "node:assert/strict";
import { meetingPersonRole, type MeetingPeopleAuthority } from "./meeting-people.js";

const authority = (): MeetingPeopleAuthority => ({ identityProtocolVersion: 2, stateKnown: true, selfRole: "member",
  hostParticipantId: "host", presenterParticipantId: "speaker", ownerParticipantId: "owner" });

test("current authority slots override stale privileged presence labels", () => {
  const view = authority();
  assert.equal(meetingPersonRole({ participantId: "speaker", role: "guest" }, "self", view), "presenter");
  assert.equal(meetingPersonRole({ participantId: "host", role: "member" }, "self", view), "host");
  assert.equal(meetingPersonRole({ participantId: "old-speaker", role: "presenter" }, "self", view), null);
  assert.equal(meetingPersonRole({ participantId: "not-the-host", role: "host" }, "self", view), null);
  assert.equal(meetingPersonRole({ participantId: "member", role: "member" }, "self", view), "member");
});

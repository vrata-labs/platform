import assert from "node:assert/strict";
import test from "node:test";
import { mustEvictUserMedia } from "./media-source-permissions.js";

test("selected lineage evicts revoked, absent and other-epoch identities and every retired generation", () => {
  const authority = { revision: 4, roomActive: true, publisherParticipantIds: [], removedParticipantIds: [],
    participants: { current: { epoch: 2, active: true }, revoked: { epoch: 3, active: false } } };
  assert.equal(mustEvictUserMedia(authority, { participantId: "current", epoch: 2 }), false);
  assert.equal(mustEvictUserMedia(authority, { participantId: "current", epoch: 1 }), true, "recovered lineage");
  assert.equal(mustEvictUserMedia(authority, { participantId: "current", epoch: 3 }), true);
  // Codec 2 has no epoch: recovery stays indistinguishable, revocation and absence do not.
  assert.equal(mustEvictUserMedia(authority, { participantId: "current" }), false);
  assert.equal(mustEvictUserMedia(authority, { participantId: "revoked" }), true);
  assert.equal(mustEvictUserMedia(authority, { participantId: "revoked", epoch: 3 }), true);
  assert.equal(mustEvictUserMedia(authority, { participantId: "absent" }), true);
  assert.equal(mustEvictUserMedia(authority, { participantId: "toString" }), true, "no prototype lookup");
  assert.equal(mustEvictUserMedia(authority, { participantId: "current", epoch: 2 }, true), true, "retired generation");
});

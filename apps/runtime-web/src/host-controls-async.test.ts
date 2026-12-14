import assert from "node:assert/strict";
import test from "node:test";
import { createRoomAccessDebugState, getRoomPermissions } from "@vrata/shared-types";
import { createHostControlsHarness, makeHostParticipant } from "./testing/host-controls-harness.js";

test("administrator revocation supersedes old renewal without removing independent host controls", async t => {
  const h = createHostControlsHarness(t);
  h.state.activeIdentityProtocolVersion = 2;
  h.state.debugState.personalRoom.roomType = "personal";
  h.state.debugState.access = createRoomAccessDebugState("host");
  h.hooks.access = access => { h.state.debugState.access = access; };
  const hostPermissions = getRoomPermissions("host");
  const granted = {
    participantId: "self", role: "host" as const, isOwner: false, isRoomAdministrator: true,
    permissions: hostPermissions,
    authorityRevision: 7, roomAdministratorRevision: 1
  };
  const view = { authorityRevision: 7, ownerParticipantId: "owner", state: { hostParticipantId: "self" }, removeProtectedParticipantIds: ["peer"] };
  h.realtime([makeHostParticipant("peer", "Administrator"), makeHostParticipant("guest", "Guest")]);
  await h.respond({ ...view, roomAdministratorRevision: 1,
    participant: { ...granted, status: "active" } });
  assert.equal(h.runtime.peopleAuthority().selfIsRoomAdministrator, true);
  assert.ok(h.runtime.commandSnapshot("end", null));
  assert.equal(h.runtime.commandSnapshot("transfer-owner", "peer"), null);
  assert.equal(h.runtime.commandSnapshot("remove-participant", "peer"), null);
  assert.ok(h.runtime.commandSnapshot("remove-participant", "guest"));

  await h.respond({ ...view, roomAdministratorRevision: 2,
    participant: { ...granted, isRoomAdministrator: undefined, permissions: hostPermissions, status: "active" } });
  assert.equal(h.runtime.peopleAuthority().selfIsRoomAdministrator, false);
  assert.ok(h.runtime.commandSnapshot("lock", null));
  for (const action of ["transfer-host", "grant-presenter"] as const) {
    assert.equal(h.runtime.commandSnapshot(action, "peer"), null);
    assert.ok(h.runtime.commandSnapshot(action, "guest"));
  }
  assert.equal(h.runtime.commandSnapshot("end", null), null);
  assert.equal(h.elements.endSessionButton.hidden, true);
  assert.deepEqual(h.state.debugState.access.permissions, hostPermissions);
  assert.equal(h.runtime.acceptRenewedAuthority(granted), null);
  assert.equal(h.runtime.peopleAuthority().selfIsRoomAdministrator, false);
});

test("standard host cannot remove the page owner or administrator but may still give them meeting roles", async t => {
  const h = createHostControlsHarness(t);
  h.state.activeIdentityProtocolVersion = 2;
  h.state.debugState.access = createRoomAccessDebugState("host");
  h.hooks.access = access => { h.state.debugState.access = access; };
  const participant = { participantId: "self", role: "host" as const, isOwner: false, permissions: getRoomPermissions("host"),
    status: "active" as const };
  await h.respond({ authorityRevision: 3, ownerParticipantId: null, state: { hostParticipantId: "self" }, participant,
    removeOnlyProtectedParticipantIds: ["page-admin", "page-owner"] });
  assert.equal(h.runtime.commandSnapshot("transfer-host", "page-owner"), null, "protection does not mark a participant present");
  h.realtime([makeHostParticipant("page-owner", "Owner"), makeHostParticipant("page-admin", "Administrator"), makeHostParticipant("guest", "Guest")]);
  for (const target of ["page-owner", "page-admin"]) {
    assert.equal(h.runtime.commandSnapshot("remove-participant", target), null);
    for (const action of ["transfer-host", "grant-presenter"] as const) assert.ok(h.runtime.commandSnapshot(action, target));
  }
  assert.ok(h.runtime.commandSnapshot("remove-participant", "guest"));

  // A previous API sends no protection field in a standard room.
  await h.respond({ authorityRevision: 4, ownerParticipantId: null, state: { hostParticipantId: "self" },
    participant });
  assert.ok(h.runtime.commandSnapshot("grant-presenter", "page-admin"));
  assert.ok(h.runtime.commandSnapshot("remove-participant", "page-owner"));
});

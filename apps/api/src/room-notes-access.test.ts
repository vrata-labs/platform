import assert from "node:assert/strict";
import test from "node:test";
import type { RoomNoteScope } from "./storage.js";
import { createRoomNotesHarness, makeNotesExchange } from "./testing/room-notes-harness.js";

test("admin private requests require an explicit owner; shared requests ignore it", (t) => {
  const h = createRoomNotesHarness(t); h.actor.actorType = "admin-token";
  function owner(scope: RoomNoteScope, path: string) {
    const e = makeNotesExchange("GET", path);
    const result = h.access.resolveAuthorizedRoomNoteOwner(e.request, e.response, { roomId: "demo-room", scope, actor: h.actor, url: e.url, permission: "notes.view", action: "notes.read" });
    return { e, result };
  }
  assert.equal(owner("private", "/?participantId=%20other%20").result, "other");
  const missing = owner("private", "/"); assert.equal(missing.result, undefined);
  assert.deepEqual(missing.e.output.json(), { error: "missing_private_note_owner" });
  assert.equal(h.metrics.notesSaveFailuresTotal.get("missing_private_note_owner"), 1);
  assert.equal(owner("shared", "/?participantId=other").result, null);
});

test("archive visibility and audit fields do not expose extra actor permissions", (t) => {
  const h = createRoomNotesHarness(t); const e = makeNotesExchange("GET", "/");
  const shared = h.access.emptyRoomNote("demo-room", "shared");
  const privateNote = h.access.emptyRoomNote("demo-room", "private", "other");
  assert.equal(h.access.roomNoteVisibleToActor(shared, h.actor), true);
  assert.equal(h.access.roomNoteVisibleToActor(privateNote, h.actor), false);
  privateNote.ownerParticipantId = h.actor.participantId;
  assert.equal(h.access.roomNoteVisibleToActor(privateNote, h.actor), true);
  h.access.writeRoomNotesAudit({ request: e.request, roomId: "demo-room", scope: "private", action: "notes.read", result: "allowed", actor: h.actor });
  const { timestamp, ...audit } = h.logs[0]!;
  assert.equal(typeof timestamp, "string");
  assert.deepEqual(audit, { service: "api", event: "room_notes_audit", requestId: "notes-request",
    action: "notes.read", roomId: "demo-room", scope: "private", result: "allowed", reason: undefined,
    actor: { actorType: "room-session", actorId: "member-1", role: "member", tenantId: "demo-tenant", roomId: "demo-room", participantId: "member-1", sessionId: "session-1" }
  });
});

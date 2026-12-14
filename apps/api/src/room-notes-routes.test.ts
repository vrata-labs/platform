import assert from "node:assert/strict";
import test from "node:test";
import type { RoomNoteRecord, RoomNoteVersionRecord } from "./storage.js";
import { createRoomNotesHarness } from "./testing/room-notes-harness.js";

const root = "/api/rooms/demo-room/notes";

test("save/read/delete retains exact records, creation status, history and soft deletion", async (t) => {
  const h = createRoomNotesHarness(t);
  const empty = await h.send("GET", `${root}/shared`);
  assert.deepEqual(empty.json(), { note: h.access.emptyRoomNote("demo-room", "shared") });
  for (const [content, status] of [["first", 201], ["", 200]] as const) {
    const r = await h.send("PUT", `${root}/shared`, { content });
    assert.equal(r.status, status);
    const { note } = r.json() as { note: RoomNoteRecord };
    assert.equal(note.content, content); assert.equal(note.updatedBy, "member-1");
    assert.deepEqual((await h.send("GET", `${root}/shared`)).json(), { note });
  }
  assert.equal(h.metrics.notesCreatedTotal.get("shared"), 1);
  assert.equal(h.metrics.notesSavedTotal.get("shared:saved"), 2);
  assert.equal((await h.send("DELETE", `${root}/shared`)).status, 200);
  assert.equal(h.metrics.notesVersionsCreatedTotal, 3);
  assert.deepEqual((await h.send("GET", `${root}/shared`)).json(), empty.json());
  const versions = (await h.send("GET", `${root}/shared/versions`)).json() as { items: RoomNoteVersionRecord[] };
  assert.deepEqual(versions.items.map(v => v.action), ["delete", "save", "save"]);
  assert.equal((await h.send("DELETE", `${root}/private`)).status, 404);
});

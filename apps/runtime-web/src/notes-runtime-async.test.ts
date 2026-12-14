import assert from "node:assert/strict";
import test from "node:test";
import { note, notesHarness, settle, version } from "./testing/notes-runtime-harness.js";

test("revoked edit permission preserves a local draft and still allows changing to private notes", async t => {
  const h = notesHarness(t);
  await h.runtime.loadActiveNote();
  h.elements.notesEditor.value = "unsaved shared note";
  h.setPermissions("notes.view");
  const drafts: unknown[] = [];
  h.context.preserveDraft = draft => { drafts.push(draft); return true; };
  h.calls.length = 0;
  assert.equal(await h.runtime.changeNotesScope("private"), true);
  assert.deepEqual(drafts, [{ scope: "shared", content: "unsaved shared note" }]);
  assert.equal(h.calls.some(call => call.name === "saveRoomNote"), false);
  assert.equal(h.state.activeNotesScope, "private");
  assert.equal(h.elements.notesEditor.disabled, false);
});

test("revoked permission between loading note and history prevents the history request", async (t) => {
  const h = notesHarness(t);
  h.state.notesVersions = [version()];
  h.handlers.fetchRoomNote = async () => { h.setPermissions(); return note(); };
  await h.runtime.loadActiveNote();
  assert.deepEqual(h.calls.map((call) => call.name), ["fetchRoomNote"]);
  assert.ok(Array.isArray(h.state.notesVersions));
  assert.equal(h.state.notesVersions.length, 0);
  assert.equal(h.elements.notesPanelEl.hidden, true);
});

test("private notes may save with view permission while shared notes require edit", async (t) => {
  const h = notesHarness(t);
  h.setPermissions("notes.view");
  h.elements.notesEditor.value = "private edit";
  await h.runtime.saveActiveNote();
  assert.equal(h.calls.length, 0);
  h.state.activeNotesScope = "private";
  await h.runtime.saveActiveNote();
  await settle();
  assert.equal(h.calls[0].name, "saveRoomNote");
  assert.equal(h.calls[0].args[2], "private");
});

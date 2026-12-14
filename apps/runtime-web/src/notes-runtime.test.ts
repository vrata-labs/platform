import assert from "node:assert/strict";
import test from "node:test";
import { note, notesHarness } from "./testing/notes-runtime-harness.js";

test("preview preserves heading/list/code ordering and inserts untrusted markup as text", async (t) => {
  const h = notesHarness(t);
  const text = "# Title\n\n- one\n- two\n\n<script>alert(1)</script>\n\n```\n<b>code</b>\n```\n\n- end";
  h.handlers.fetchRoomNote = async () => note(text);
  await h.runtime.loadActiveNote();
  const children = h.elements.notesPreviewEl.children;
  assert.deepEqual(children.map((el) => el.tagName), ["h1", "ul", "p", "pre", "ul"]);
  assert.deepEqual(children[1].children.map((el) => el.textContent), ["one", "two"]);
  assert.equal(children[2].textContent, "<script>alert(1)</script>");
  assert.equal(children[3].textContent, "<b>code</b>");
  assert.equal(children[4].children[0].textContent, "end");
  assert.equal(h.context.debugState.notes.contentLength, text.length);
});

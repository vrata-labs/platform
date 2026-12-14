import assert from "node:assert/strict";
import test from "node:test";
import type { DocumentMediaProbe } from "./document-media-probe.js";
import type { RuntimeDocumentLibrary, RuntimeDocumentRecord } from "./index.js";
import { createDocumentLibraryHarness } from "./testing/document-library-harness.js";
import { deferred, makeDocument } from "./testing/document-surface-actions-harness.js";

test("terminal access loss discards a pending list and prevents late document UI publication", async (t) => {
  const h = createDocumentLibraryHarness(t), delayed = deferred<RuntimeDocumentLibrary>();
  h.hooks.listRoomDocuments = () => delayed.promise;
  const pending = h.runtime.loadRoomDocuments();
  h.context.sessionControlBlocked = true; h.runtime.invalidate(); h.runtime.clearFeedback(); h.runtime.renderDocumentsUi();
  delayed.resolve({ items: [makeDocument("pdf", "late-private")], uploadPolicy: null }); await pending;
  assert.deepEqual(h.context.roomDocuments, []); assert.equal(h.context.documentsPanelEl.hidden, true);
  assert.equal(h.context.documentUploadButton.disabled, true);
});

test("upload observes refreshed tokens after probing and the latest list after uploading", async (t) => {
  const h = createDocumentLibraryHarness(t);
  const probe = deferred<DocumentMediaProbe | null>(); const upload = deferred<RuntimeDocumentRecord>();
  const file = new File(["video"], "test.mp4"); h.context.documentUploadInput.files = [file];
  h.hooks.probeDocumentMedia = () => probe.promise; h.hooks.uploadRoomDocument = () => upload.promise;
  const pending = h.runtime.uploadSelectedDocument();
  assert.equal(h.context.documentUploadButton.disabled, true); assert.deepEqual(h.calls("upload"), []);
  h.context.roomStateAccessToken = "token-2";
  probe.resolve({ kind: "video", widthPx: 640, heightPx: 480, durationMs: 9000 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const call = h.calls("upload")[0]!;
  assert.deepEqual(call.slice(0, 5), ["https://example.invalid", "room", "token-2", file,
    { kind: "video", widthPx: 640, heightPx: 480, durationMs: 9000 }]);
  assert.ok(call[5] instanceof AbortSignal);
  assert.equal((call[5] as AbortSignal).aborted, false);
  const untouched = makeDocument("pdf", "untouched");
  h.context.roomDocuments = [makeDocument("video", "uploaded"), untouched];
  const uploaded = makeDocument("video", "uploaded"); upload.resolve(uploaded); await pending;
  assert.deepEqual(h.context.roomDocuments, [uploaded, untouched]);
  assert.equal(h.context.selectedDocumentId, "uploaded"); assert.equal(h.context.documentUploadInput.value, "");
  assert.equal(h.context.documentUploadButton.disabled, false);
  assert.equal(h.context.documentStatusEl.textContent, "Document uploaded: uploaded.video");
  assert.equal(h.dom.storage.getItem("vrata.documents.selected.room"), "uploaded");
});

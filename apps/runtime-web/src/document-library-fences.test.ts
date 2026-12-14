import test from "node:test";
import assert from "node:assert/strict";
import type { RuntimeDocumentLibrary, RuntimeDocumentRecord } from "./index.js";
import { createDocumentLibraryHarness } from "./testing/document-library-harness.js";
import { deferred, makeDocument } from "./testing/document-surface-actions-harness.js";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const library = (items: RuntimeDocumentRecord[]): RuntimeDocumentLibrary => ({ items, uploadPolicy: null });

test("permission promotion does not cancel an authorized pending upload", async t => {
  const h = createDocumentLibraryHarness(t);
  h.context.debugState.access.permissions = ["document.view", "document.upload", "document.download", "document.present"];
  h.runtime.renderDocumentsUi(); await tick();
  h.context.documentUploadInput.files = [new File(["pdf"], "new.pdf")];
  const delayed = deferred<RuntimeDocumentRecord>(); h.hooks.uploadRoomDocument = () => delayed.promise;
  const pending = h.runtime.uploadSelectedDocument(); await tick();
  const signal = h.calls("upload")[0]![5] as AbortSignal;
  h.context.debugState.access.permissions.push("document.delete"); h.runtime.renderDocumentsUi();
  assert.equal(signal.aborted, false);
  delayed.resolve(makeDocument("pdf", "promoted")); await pending;
  assert.equal(h.context.selectedDocumentId, "promoted");
});

test("loss of delete permission leaves authorized pending upload and download untouched", async t => {
  const h = createDocumentLibraryHarness(t), original = makeDocument("pdf", "original");
  h.context.roomDocuments = [original]; h.context.documentUploadInput.files = [new File(["pdf"], "new.pdf")];
  const uploading = deferred<RuntimeDocumentRecord>(), downloading = deferred<{ blob: Blob; filename: string }>();
  h.hooks.uploadRoomDocument = () => uploading.promise; h.hooks.downloadRoomDocument = () => downloading.promise;
  const upload = h.runtime.uploadSelectedDocument(); await tick(); const download = h.runtime.downloadSelectedDocument();
  h.context.debugState.access.permissions = h.context.debugState.access.permissions.filter(permission => permission !== "document.delete");
  h.runtime.renderDocumentsUi();
  assert.equal((h.calls("upload")[0]![5] as AbortSignal).aborted, false);
  assert.equal((h.calls("download")[0]![3] as AbortSignal).aborted, false);
  uploading.resolve(makeDocument("pdf", "new")); await upload;
  downloading.resolve({ blob: new Blob(["original"]), filename: "original.pdf" }); await download;
  assert.equal(h.context.roomDocuments.length, 2); assert.equal(h.dom.blobs.length, 1); assert.equal(h.calls("list").length, 0);
});

test("pagehide clears busy UI and persisted pageshow reloads the authoritative library", async t => {
  const h = createDocumentLibraryHarness(t); h.context.roomDocuments = [makeDocument("pdf", "old")];
  const delayed = deferred<{ blob: Blob; filename: string }>(); h.hooks.downloadRoomDocument = () => delayed.promise;
  const pending = h.runtime.downloadSelectedDocument(); assert.equal(h.context.documentOperationProgressEl.hidden, false);
  h.runtime.onPageHide(); await pending;
  assert.equal(h.context.documentOperationProgressEl.hidden, true);
  assert.equal(h.context.documentsPanelEl.getAttribute("aria-busy"), "false");
  assert.doesNotMatch(h.context.documentStatusEl.textContent, /Downloading/);
  const latest = makeDocument("pdf", "after-cache"); h.hooks.listRoomDocuments = async () => library([latest]);
  await h.runtime.onPageShow({ persisted: true }); assert.deepEqual(h.context.roomDocuments, [latest]);
  delayed.resolve({ blob: new Blob(["old"]), filename: "old.pdf" }); await tick(); assert.equal(h.dom.blobs.length, 0);
});

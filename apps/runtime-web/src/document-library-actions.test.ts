import test from "node:test";
import assert from "node:assert/strict";
import { createDocumentLibraryActions, type DocumentLibraryContext } from "./document-library-actions.js";
import { createDocumentFeedback, DocumentUploadError } from "./document-feedback.js";
import { deferred, makeDocument } from "./testing/document-surface-actions-harness.js";
import { type RuntimeDocumentLibrary } from "./index.js";

function harness(timeoutMs = 60_000) {
  const feedback = createDocumentFeedback();
  let allowed = true;
  let fileCleared = false;
  const context: DocumentLibraryContext = {
    apiBaseUrl: "https://room.test", roomId: "room", roomStateAccessToken: "test-session",
    roomDocuments: [], selectedDocumentId: "", documentsLoading: false, documentUploadInFlight: false,
    documentOperationsInFlight: { download: false, delete: false }, uploadPolicy: null,
    canViewDocuments: () => allowed, canUploadDocuments: () => allowed,
    canDownloadDocuments: () => allowed, canDeleteDocuments: () => allowed,
    selectedDocument: () => context.roomDocuments[0] ?? null, saveDownload: () => {},
    selectedFile: () => new File(["%PDF"], "slides.pdf", { type: "application/pdf" }),
    clearFile: () => { fileCleared = true; },
    setDocumentStatus: (message, code) => feedback.set(message, code), renderDocumentsUi: () => {},
    listRoomDocuments: async () => ({ items: [], uploadPolicy: null }), uploadRoomDocument: async () => makeDocument("pdf", "new"),
    downloadRoomDocument: async () => ({ blob: new Blob(["pdf"]), filename: "download.pdf" }),
    deleteRoomDocument: async () => makeDocument("pdf"),
    probeDocumentMedia: async () => null
  };
  const status = () => feedback.read({ visible: allowed, enabled: true, uploading: context.documentUploadInFlight,
    loading: context.documentsLoading, count: context.roomDocuments.length });
  return { context, feedback, status, actions: createDocumentLibraryActions(context, timeoutMs),
    revoke: () => { allowed = false; }, fileCleared: () => fileCleared };
}

test("upload failure survives permission polling and finally renders without losing its code", async () => {
  const h = harness();
  h.context.uploadRoomDocument = async () => { throw new DocumentUploadError(400, "unsupported_document_mime"); };
  await h.actions.uploadSelectedDocument();
  for (let i = 0; i < 5; i++) {
    h.context.renderDocumentsUi();
    h.feedback.keepOrSet(h.status().message);
    assert.match(h.status().message, /Unsupported file format/);
    assert.equal(h.status().errorCode, "unsupported_document_mime");
  }
  assert.equal(h.context.documentUploadInFlight, false);
  assert.equal(h.fileCleared(), false);
  h.context.uploadRoomDocument = async () => makeDocument("pdf", "new");
  await h.actions.uploadSelectedDocument();
  assert.deepEqual(h.status(), { message: "Document uploaded: new.pdf", errorCode: null });
  assert.equal(h.context.selectedDocumentId, "new");
  assert.equal(h.fileCleared(), true);
});

test("permission loss while probing prevents the request and stale list results cannot publish after invalidation", async () => {
  const h = harness();
  const probe = deferred<null>();
  const list = deferred<RuntimeDocumentLibrary>();
  let requests = 0;
  h.context.probeDocumentMedia = () => probe.promise;
  h.context.listRoomDocuments = () => list.promise;
  h.context.uploadRoomDocument = async () => { requests++; return makeDocument("pdf"); };
  const loading = h.actions.loadRoomDocuments();
  const upload = h.actions.uploadSelectedDocument();
  h.revoke();
  h.actions.invalidate();
  probe.resolve(null);
  list.resolve({ items: [makeDocument("pdf")], uploadPolicy: null });
  await Promise.all([loading, upload]);
  assert.equal(requests, 0);
  assert.equal(h.context.documentsLoading, false);
  assert.equal(h.context.documentUploadInFlight, false);
  assert.deepEqual(h.context.roomDocuments, []);
  assert.equal(h.status().message, "Documents permission required");
});

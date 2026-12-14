import assert from "node:assert/strict";
import test from "node:test";
import { createDocumentLibraryHarness } from "./testing/document-library-harness.js";
import { makeDocument } from "./testing/document-surface-actions-harness.js";

test("document permissions and connection status are read live", (t) => {
  const h = createDocumentLibraryHarness(t); h.context.roomDocuments = [makeDocument("pdf")];
  h.runtime.renderDocumentsUi(); assert.equal(h.runtime.canPresentDocuments(), true);
  h.context.roomStateConnected = false;
  h.runtime.renderDocumentsUi(); assert.equal(h.runtime.canPresentDocuments(), false);
  assert.equal(h.context.documentSurfaceButton.disabled, true); assert.equal(h.context.documentDownloadButton.disabled, false);
  h.context.roomStateConnected = true;
  h.context.debugState.access.permissions = ["document.view"];
  h.runtime.renderDocumentsUi();
  assert.equal(h.context.documentUploadButton.disabled, true); assert.equal(h.context.documentDownloadButton.disabled, true);
  assert.equal(h.context.documentDeleteButton.disabled, true); assert.equal(h.runtime.canPresentDocuments(), false);
  h.context.runtimeFlags = { documentsEnabled: false };
  h.runtime.renderDocumentsUi(); assert.equal(h.context.documentsPanelEl.hidden, true);
});

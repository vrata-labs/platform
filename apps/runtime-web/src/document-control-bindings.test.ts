import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import type { MediaObjectInstance, PdfPresentationState } from "@vrata/shared-types";
import { bindDocumentControls, type DocumentControlBindingsContext } from "./document-control-bindings.js";
import { DocumentTestElement } from "./testing/document-ui-dom.js";
import { createDocumentSurfaceViewHarness } from "./testing/document-surface-view-harness.js";

function harness(t: TestContext) {
  const { dom, view, state: viewState, context: ui } = createDocumentSurfaceViewHarness(t);
  const state = { pdf: null as MediaObjectInstance<PdfPresentationState> | null };
  const events: Array<{ name: string; args: unknown[] }> = [];
  const action = (name: string) => async function (this: unknown, ...args: unknown[]) {
    assert.equal(this, undefined); events.push({ name, args });
  };
  const context = {
    ...view,
    roomId: "room", selectedDocumentId: "initial",
    documentSelect: new DocumentTestElement(), documentUploadButton: new DocumentTestElement(),
    documentDownloadButton: new DocumentTestElement(), documentSurfaceButton: new DocumentTestElement(),
    documentDeleteButton: new DocumentTestElement(), presentationPrevButton: new DocumentTestElement(),
    documentRefreshButton: new DocumentTestElement(), loadRoomDocuments: action("refresh"),
    presentationNextButton: new DocumentTestElement(), presentationLargeButton: new DocumentTestElement(),
    presentationStopButton: new DocumentTestElement(), documentMediaPlayButton: new DocumentTestElement(),
    documentMediaFitButton: new DocumentTestElement(), documentMediaLoopInput: new DocumentTestElement(),
    documentMediaSeekInput: ui.documentMediaSeekInput, documentMediaStopButton: new DocumentTestElement(),
    renderDocumentsUi() { events.push({ name: "render", args: [context.selectedDocumentId] }); },
    uploadSelectedDocument: action("upload"), downloadSelectedDocument: action("download"),
    selectDocumentForSurface: action("selectSurface"), deleteSelectedDocument: action("delete"),
    goToPresentationPage: action("page"), togglePresentationDisplayMode: action("display"),
    stopCurrentPresentation: action("stopPdf"), toggleDocumentMediaPlayback: action("play"),
    toggleDocumentMediaFit: action("fit"), patchCurrentDocumentMedia: action("patch"),
    stopCurrentDocumentMedia: action("stopMedia"),
    currentPdfPresentationObject() { return state.pdf; },
    documentMediaInputEventId(kind: string) { return `event:${kind}`; }
  } satisfies DocumentControlBindingsContext;
  bindDocumentControls(context);
  return { dom, state, context, events, view, viewState, ui };
}

test("document selection updates the live binding and storage before rendering", (t) => {
  const h = harness(t); h.context.documentSelect.value = "new"; h.context.documentSelect.change();
  assert.equal(h.context.selectedDocumentId, "new");
  h.context.documentSelect.value = ""; h.context.documentSelect.change();
  assert.equal(h.context.selectedDocumentId, "");
  assert.deepEqual(h.dom.storage.writes, [["vrata.documents.selected.room", "new"], ["vrata.documents.selected.room", null]]);
  assert.deepEqual(h.events, [{ name: "render", args: ["new"] }, { name: "render", args: [""] }]);
});

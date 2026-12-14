import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ImageViewerState, MediaObjectInstance, VideoPlayerState } from "@vrata/shared-types";
import { createDocumentMediaPendingPatch } from "./document-media-pending.js";
import { createDocumentSurfaceActions } from "./document-surface-actions.js";
import { createDocumentSurfaceView } from "./document-surface-view.js";
import { accepted, createHarness, deferred, makeObject } from "./testing/document-surface-actions-harness.js";
import { createDocumentSurfaceViewHarness } from "./testing/document-surface-view-harness.js";
import type { SurfaceCommandResult } from "./room-state-client.js";

// Real actions and view share one room-state object, the busy flag and the pending request,
// as they do in main.ts. Room-state replaces the object; the command answer arrives separately.
function mediaControls<K extends "video" | "image">(t: TestContext, kind: K) {
  const clock = { nowMs: 10000 };
  t.mock.method(Date, "now", () => clock.nowMs);
  const actionsHarness = createHarness(kind);
  const viewHarness = createDocumentSurfaceViewHarness(t);
  const pending = createDocumentMediaPendingPatch();
  type State = K extends "video" ? VideoPlayerState : ImageViewerState;
  let object = makeObject(kind) as unknown as MediaObjectInstance<State>;
  const deliver = (next: MediaObjectInstance<State>) => {
    object = next;
    if (kind === "video") {
      actionsHarness.state.video = next as unknown as MediaObjectInstance<VideoPlayerState>;
      viewHarness.state.video = next as unknown as MediaObjectInstance<VideoPlayerState>;
    } else {
      actionsHarness.state.image = next as unknown as MediaObjectInstance<ImageViewerState>;
      viewHarness.state.image = next as unknown as MediaObjectInstance<ImageViewerState>;
    }
  };
  deliver(object);
  viewHarness.context.documentMediaPending = pending;
  Object.defineProperty(viewHarness.context, "presentationActionInFlight", { get: () => actionsHarness.context.presentationActionInFlight });
  const view = createDocumentSurfaceView(viewHarness.context);
  actionsHarness.context.documentMediaPending = pending;
  actionsHarness.context.renderDocumentMediaControls = () => view.renderDocumentMediaControls();
  const actions = createDocumentSurfaceActions(actionsHarness.context);
  const command = deferred<SurfaceCommandResult>();
  actionsHarness.hooks.commands.patchVideoPlayerObject = () => command.promise;
  actionsHarness.hooks.commands.patchImageViewerObject = () => command.promise;
  return {
    clock, actions, view, command, ui: viewHarness.context,
    status: actionsHarness.context.documentMediaStatusEl,
    // Room-state publishes the applied patch as the next revision.
    confirm: (state: Partial<State>) => deliver({ ...object, revision: object.revision + 1, state: { ...object.state, ...state } })
  };
}

test("loop click keeps the requested value through an early command answer until room-state confirms it", async (t) => {
  const h = mediaControls(t, "video");
  h.view.renderDocumentMediaControls();
  assert.equal(h.ui.documentMediaLoopInput.checked, false);
  assert.equal(h.ui.documentMediaLoopInput.disabled, false);
  h.ui.documentMediaLoopInput.checked = true;
  const click = h.actions.patchCurrentDocumentMedia({ type: "set-loop", loop: true, inputEventId: "loop-1" });
  assert.equal(h.ui.documentMediaLoopInput.checked, true);
  assert.equal(h.ui.documentMediaLoopInput.disabled, true);
  h.command.resolve(accepted({ revision: 13 })); await click;
  // Accepted, but room-state has not delivered revision 13 yet: no snap back, controls stay locked.
  assert.equal(h.ui.documentMediaLoopInput.checked, true);
  assert.equal(h.ui.documentMediaLoopInput.disabled, true);
  h.clock.nowMs += 250; h.view.renderDocumentMediaControls();
  assert.equal(h.ui.documentMediaLoopInput.checked, true);
  assert.equal(h.ui.documentMediaPlayButton.disabled, true);
  assert.equal(h.ui.documentMediaSeekInput.disabled, true);
  h.confirm({ loop: true, lastInputEventId: "loop-1" }); h.view.renderDocumentMediaControls();
  assert.equal(h.ui.documentMediaLoopInput.checked, true);
  assert.equal(h.ui.documentMediaLoopInput.disabled, false);
  assert.equal(h.status.textContent, "initial");
});

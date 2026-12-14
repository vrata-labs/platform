import assert from "node:assert/strict";
import test from "node:test";
import { accepted, createHarness, deferred, makeObject } from "./testing/document-surface-actions-harness.js";
import type { SurfaceCommandResult } from "./room-state-client.js";

test("presentation patches preserve identity, revision, and busy render ordering", async () => {
  const h = createHarness(); h.state.pdf = makeObject("pdf");
  const patch = { type: "go-to-page" as const, page: 4, inputEventId: "event" };
  const result = deferred<SurfaceCommandResult>();
  h.hooks.commands.patchPdfPresentationObject = () => result.promise;
  const pending = h.actions.patchCurrentPresentation(patch);
  assert.equal(h.context.presentationActionInFlight, true);
  assert.deepEqual(h.calls("renderPresentation"), [[true]]);
  assert.equal(h.calls("patchPdfPresentationObject")[0]![3], patch);
  result.resolve(accepted()); await pending;
  assert.deepEqual(h.calls("renderPresentation"), [[true], [false]]);
  assert.deepEqual(h.calls("patchPdfPresentationObject")[0]!.slice(0, 3), ["pdf-object", "object-surface", 12]);
});

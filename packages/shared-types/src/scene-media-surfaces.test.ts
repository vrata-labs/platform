import test from "node:test";
import assert from "node:assert/strict";
import { parseSceneMediaSurfaceDefinitions } from "./scene-media-surfaces.js";

test("legacy and F3 surface identities normalize, duplicates and unsafe IDs fail atomically", () => {
  assert.deepEqual(parseSceneMediaSurfaceDefinitions([{ id: "workspace-main", allowedObjectTypes: ["markdown-board"] }]), [{ surfaceId: "workspace-main", label: "workspace-main", allowedObjectTypes: ["markdown-board"] }]);
  for (const value of [[{ surfaceId: "__proto__" }], [{ surfaceId: "constructor" }], [{ id: "same" }, { surfaceId: "same" }], [{ surfaceId: "x", allowedObjectTypes: [42] }], Array.from({ length: 17 }, (_, i) => ({ id: `surface-${i}` }))]) {
    assert.throws(() => parseSceneMediaSurfaceDefinitions(value));
  }
});

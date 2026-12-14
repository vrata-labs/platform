import assert from "node:assert/strict";
import test from "node:test";

import { planRemoteBrowserXrPointer } from "./remote-browser-xr-input.js";

test("remote browser XR clears a held pointer when browser deactivates", () => {
  assert.deepEqual(planRemoteBrowserXrPointer({
    browserActive: false,
    pointerActive: true,
    triggerPressed: true,
    confirmInteraction: false,
    hasHit: false,
    hasLastHit: true
  }), {
    kind: "pointer-up",
    nextPointerActive: false,
    useLastHit: true
  });
});

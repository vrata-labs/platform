import test from "node:test";
import assert from "node:assert/strict";

import { resolveQualityProfile } from "./index.js";

test("resolveQualityProfile maps vr to xr", () => {
  assert.equal(resolveQualityProfile("vr"), "xr");
});

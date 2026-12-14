import test from "node:test";
import assert from "node:assert/strict";
import { createRoomAccessFromPermissions } from "./access.js";

test("access projection does not restore capabilities from a stronger role label", () => {
  const access = createRoomAccessFromPermissions("host", ["room.join", "audio.join", "surface.view"]);
  assert.equal(access.role, "host");
  for (const [key, value] of Object.entries(access)) if (key.startsWith("can")) assert.equal(value, false, key);
  assert.deepEqual(access.permissions, ["room.join", "audio.join", "surface.view"]);
});

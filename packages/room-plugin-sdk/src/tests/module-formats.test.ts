import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esm from "../index.js";
import * as esmArtifact from "../artifact.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "package.json"));

test("require/import use distinct graphs with matching public values and shared errors within each graph", () => {
  const cjs = require("@vrata/room-plugin-sdk");
  const cjsArtifact = require("@vrata/room-plugin-sdk/artifact");
  assert.match(require.resolve("@vrata/room-plugin-sdk"), /[/\\]dist[/\\]commonjs[/\\]index\.js$/);
  assert.match(fileURLToPath(import.meta.resolve("@vrata/room-plugin-sdk")), /[/\\]dist[/\\]index\.js$/);
  assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort());
  assert.deepEqual(Object.keys(cjsArtifact).sort(), Object.keys(esmArtifact).sort());
  assert.deepEqual(cjs.ROOM_PLUGIN_LIMITS, esm.ROOM_PLUGIN_LIMITS);
  assert.throws(() => cjsArtifact.validateRoomPluginArtifact("bad"), error => error instanceof cjs.RoomPluginValidationError);
  assert.throws(() => esmArtifact.validateRoomPluginArtifact("bad"), error => error instanceof esm.RoomPluginValidationError);
});

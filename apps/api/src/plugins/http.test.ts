import assert from "node:assert/strict";
import test from "node:test";
import { RoomPluginAccessError } from "./access-contracts.js";
import { pluginHttpFixture, pluginHttpRequest, pluginHttpResponse } from "./http-test-helper.js";
import { handleRoomPluginHttp } from "./http.js";

const base = "https://example.test/api/rooms/room/plugins/";
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
function bindingInput(f: ReturnType<typeof pluginHttpFixture>, expectedRevision = 0) {
  return { expectedRevision, packageId: f.value.packageId, version: "1.0.0", artifactSha256: f.value.artifactSha256,
    enabled: true, config: { label: "hello" }, approvedCapabilities: ["status.set"] };
}
async function call(f: ReturnType<typeof pluginHttpFixture>, method: string, path: string,
  body?: Uint8Array, headers?: Record<string, string>) {
  const request = pluginHttpRequest(method, headers, body), result = pluginHttpResponse();
  const handled = await handleRoomPluginHttp(request, result.response, new URL(base + path), f.deps);
  return { ...result, request, handled };
}

test("mutations never release metadata or ACK to a former Host after the final author release denies", async () => {
  const f = pluginHttpFixture(), put = f.author.putBinding;
  f.author.putBinding = async (...args) => { const result = await put(...args); f.setDenial(new RoomPluginAccessError("plugin_author_forbidden")); return result; };
  const result = await call(f, "PUT", "bindings/fixture", encode(bindingInput(f)));
  assert.equal(result.captured.statusCode, 403); assert.deepEqual(result.json(), { error: "plugin_author_forbidden" });
  assert.equal(result.captured.sends, 1); assert.doesNotMatch(result.captured.bytes.toString(), /revision|bindings|packages|manifest/);
});

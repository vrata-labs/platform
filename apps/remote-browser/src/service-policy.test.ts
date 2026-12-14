import assert from "node:assert/strict";
import test from "node:test";
import { resolveRemoteBrowserFrameTokenSecret } from "./service-policy.js";

test("remote browser frame secret fails closed in production", () => {
  assert.equal(resolveRemoteBrowserFrameTokenSecret({ NODE_ENV: "production" }), null);
  assert.equal(resolveRemoteBrowserFrameTokenSecret({ NODE_ENV: "development" }), "dev-remote-browser-secret");
  assert.equal(resolveRemoteBrowserFrameTokenSecret({ NODE_ENV: "production", REMOTE_BROWSER_TOKEN_SECRET: "configured" }), "configured");
});

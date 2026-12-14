import assert from "node:assert/strict";
import test from "node:test";
import { identityAdmissionOriginHash } from "./admission-origin.js";

const basic = { peerAddress: "172.18.0.3", signingSecret: "private-testing-key", proxySecret: "trusted-proxy-key-32-bytes-or-longer" };

test("a direct-port caller cannot forge its network origin with forwarded headers", () => {
  const direct = identityAdmissionOriginHash({ ...basic, proxyAddress: undefined, proxyToken: undefined });
  assert.equal(identityAdmissionOriginHash({ ...basic, proxyAddress: "198.51.100.8", proxyToken: "wrong" }), direct);
  assert.equal(identityAdmissionOriginHash({ ...basic, proxyAddress: "198.51.100.8", proxyToken: undefined }), direct);
  assert.equal(identityAdmissionOriginHash({ ...basic, proxyAddress: "not-an-ip", proxyToken: basic.proxySecret }), direct);
  assert.equal(identityAdmissionOriginHash({ ...basic, proxySecret: "development-default", proxyAddress: "198.51.100.8",
    proxyToken: "development-default" }), direct, "a known or short proxy token cannot authorize client-IP overrides");
  assert.notEqual(direct, basic.peerAddress);
  assert.match(direct, /^[a-f0-9]{64}$/);
});

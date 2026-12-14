import test from "node:test";
import assert from "node:assert/strict";
import { REMOTE_BROWSER_PUBLIC_HTTPS_SESSION_PATH } from "@vrata/shared-types";

import {
  startRemoteBrowserService
} from "./index.js";

test("remote browser production service requires auth and bound session identity", async () => {
  const server = startRemoteBrowserService(4043, {
    NODE_ENV: "production",
    REMOTE_BROWSER_ENABLED: "true",
    REMOTE_BROWSER_INTERNAL_TOKEN: "internal-test-token"
  });
  try {
    const notReady = await fetch("http://127.0.0.1:4043/health/ready");
    assert.equal(notReady.status, 503);
    assert.equal(((await notReady.json()) as { configured?: boolean }).configured, false);
    const unauthorized = await fetch("http://127.0.0.1:4043/api/sessions", { method: "POST" });
    assert.equal(unauthorized.status, 403);
    const unavailable = await fetch(`http://127.0.0.1:4043${REMOTE_BROWSER_PUBLIC_HTTPS_SESSION_PATH}`, {
      method: "POST", headers: { "x-vrata-internal-token": "internal-test-token" },
      body: JSON.stringify({ tenantId: "tenant", roomId: "room", surfaceId: "surface", objectId: "object",
        sessionId: "remote-browser:object", executorInstanceId: "remote-browser:object:instance:1", policyRevision: "rule-revision" })
    });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error, "executor_unavailable");
    const invalidBinding = await fetch("http://127.0.0.1:4043/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-vrata-internal-token": "internal-test-token" },
      body: JSON.stringify({ sessionId: "remote-browser:other", executorInstanceId: "remote-browser:object-1:instance:generation-1", mediaParticipantId: "remote-browser:object-1:instance:generation-1", roomId: "room-1", objectId: "object-1", url: "https://example.com" })
    });
    assert.equal(invalidBinding.status, 400);
    assert.equal(((await invalidBinding.json()) as { error?: string }).error, "invalid_session_binding");
    const metricsText = await (await fetch("http://127.0.0.1:4043/metrics")).text();
    assert.match(metricsText, /vrata_remote_browser_denied_total\{reason="forbidden"\} 1/);
    assert.match(metricsText, /vrata_remote_browser_denied_total\{reason="invalid_binding"\} 1/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

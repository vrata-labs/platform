import test from "node:test";
import assert from "node:assert/strict";
import { REMOTE_BROWSER_PUBLIC_HTTPS_SESSION_PATH } from "@vrata/shared-types";

import {
  startRemoteBrowserService
} from "./index.js";
import { createRemoteBrowserDisplayHealthChecker } from "./display-health.js";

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

test("remote browser /health and /health/ready reflect X11 display availability while /health/live stays up", async () => {
  let displayAvailable = false;
  const checkDisplayHealth = createRemoteBrowserDisplayHealthChecker(async (display) => {
    assert.equal(display, ":42");
    return displayAvailable ? { ready: true } : { ready: false, reason: "display_unavailable" };
  });
  const server = startRemoteBrowserService(
    0,
    {
      NODE_ENV: "production",
      REMOTE_BROWSER_ENABLED: "true",
      REMOTE_BROWSER_TOKEN_SECRET: "token-secret-test",
      REMOTE_BROWSER_INTERNAL_TOKEN: "internal-test-token",
      DISPLAY: ":42"
    },
    undefined,
    { checkDisplayHealth }
  );
  try {
    await new Promise<void>((resolve) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const liveWhenBroken = await fetch(`${baseUrl}/health/live`);
    assert.equal(liveWhenBroken.status, 200);
    assert.equal(((await liveWhenBroken.json()) as { status?: string }).status, "live");

    const healthWhenBroken = await fetch(`${baseUrl}/health`);
    assert.equal(healthWhenBroken.status, 503);
    const healthBrokenBody = (await healthWhenBroken.json()) as { status?: string; displayReady?: boolean; displayReason?: string };
    assert.equal(healthBrokenBody.status, "unhealthy");
    assert.equal(healthBrokenBody.displayReady, false);
    assert.equal(healthBrokenBody.displayReason, "display_unavailable");

    const readyWhenBroken = await fetch(`${baseUrl}/health/ready`);
    assert.equal(readyWhenBroken.status, 503);
    const readyBrokenBody = (await readyWhenBroken.json()) as { status?: string; configured?: boolean; displayReady?: boolean; displayReason?: string };
    assert.equal(readyBrokenBody.status, "not_ready");
    assert.equal(readyBrokenBody.configured, true);
    assert.equal(readyBrokenBody.displayReady, false);
    assert.equal(readyBrokenBody.displayReason, "display_unavailable");

    displayAvailable = true;

    const healthWhenReady = await fetch(`${baseUrl}/health`);
    assert.equal(healthWhenReady.status, 200);
    const healthReadyBody = (await healthWhenReady.json()) as { status?: string; displayReady?: boolean; displayReason?: string };
    assert.equal(healthReadyBody.status, "ok");
    assert.equal(healthReadyBody.displayReady, true);
    assert.equal(healthReadyBody.displayReason, undefined);

    const readyWhenReady = await fetch(`${baseUrl}/health/ready`);
    assert.equal(readyWhenReady.status, 200);
    const readyOkBody = (await readyWhenReady.json()) as { status?: string; configured?: boolean; displayReady?: boolean };
    assert.equal(readyOkBody.status, "ready");
    assert.equal(readyOkBody.configured, true);
    assert.equal(readyOkBody.displayReady, true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

import test from "node:test";
import assert from "node:assert/strict";

import { detectBrowserMediaCapabilities } from "./media-capabilities.js";
import { formatClientCompatibilityStatus, resolveClientCompatibility } from "./client-capabilities.js";

test("resolveClientCompatibility keeps mobile entry available without optional media APIs", () => {
  const limitedMedia = detectBrowserMediaCapabilities({
    isSecureContext: true,
    mediaDevices: {
      enumerateDevices() {}
    },
    rtcPeerConnection() {}
  });
  const summary = resolveClientCompatibility({
    resolvedJoinMode: "mobile",
    media: limitedMedia,
    xr: { available: false, canEnterVr: false },
    enterVrFeatureEnabled: true,
    webGlAvailable: true,
    webSocketAvailable: true,
    touchInputAvailable: true
  });

  assert.equal(summary.resolvedJoinMode, "mobile");
  assert.equal(summary.entryBlocked, false);
  assert.equal(summary.degradedMode, "media_limited");
  assert.deepEqual(summary.warnings, ["audio_input_unavailable", "screen_share_unavailable", "xr_unavailable"]);
  assert.match(formatClientCompatibilityStatus(summary), /mobile mode, degraded: microphone unavailable, screen share unavailable, VR unavailable/);
});

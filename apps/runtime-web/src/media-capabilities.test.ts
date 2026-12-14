import test from "node:test";
import assert from "node:assert/strict";

import { detectBrowserMediaCapabilities, formatUnsupportedMediaCapabilities, recordDisplayCaptureUnsupported } from "./media-capabilities.js";

test("an observed unsupported capture stays unavailable without disabling audio or inventing a missing API", () => {
  const capabilities = detectBrowserMediaCapabilities({ isSecureContext: true,
    mediaDevices: { getDisplayMedia() {}, getUserMedia() {}, enumerateDevices() {} }, rtcPeerConnection() {} });
  const audio = capabilities.audioInput;
  recordDisplayCaptureUnsupported(capabilities);
  assert.deepEqual(capabilities.screenShare, { supported: false, reason: "display_capture_unsupported" });
  assert.equal(capabilities.getDisplayMedia, true); assert.equal(capabilities.audioInput, audio); assert.equal(audio.supported, true);
  recordDisplayCaptureUnsupported(capabilities);
  assert.match(formatUnsupportedMediaCapabilities(capabilities), /screen capture unavailable in this browser environment/);
  const insecure = detectBrowserMediaCapabilities({ isSecureContext: false });
  recordDisplayCaptureUnsupported(insecure); assert.equal(insecure.screenShare.reason, "insecure_context");
});

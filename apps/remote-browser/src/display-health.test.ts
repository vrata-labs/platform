import test from "node:test";
import assert from "node:assert/strict";

import {
  createRemoteBrowserDisplayHealthChecker,
  resolveRemoteBrowserHeadless
} from "./display-health.js";

test("headless resolution matches DISPLAY/WAYLAND_DISPLAY and REMOTE_BROWSER_HEADLESS", () => {
  assert.equal(resolveRemoteBrowserHeadless({}), true);
  assert.equal(resolveRemoteBrowserHeadless({ DISPLAY: ":12" }), false);
  assert.equal(resolveRemoteBrowserHeadless({ WAYLAND_DISPLAY: "wayland-0" }), false);
  assert.equal(resolveRemoteBrowserHeadless({ DISPLAY: ":12", REMOTE_BROWSER_HEADLESS: "true" }), true);
  assert.equal(resolveRemoteBrowserHeadless({ DISPLAY: "   " }), true);
});

test("display health skips probing when disabled, headless, or Wayland-only", async () => {
  let probeCalls = 0;
  const check = createRemoteBrowserDisplayHealthChecker(async () => {
    probeCalls += 1;
    return { ready: false, reason: "display_unavailable" };
  });

  assert.deepEqual(await check({ DISPLAY: ":99" }, { enabled: false }), {
    required: false,
    mode: "disabled",
    ready: true
  });
  assert.deepEqual(await check({ DISPLAY: ":99", REMOTE_BROWSER_HEADLESS: "true" }, { enabled: true }), {
    required: false,
    mode: "headless",
    ready: true
  });
  assert.deepEqual(await check({}, { enabled: true }), {
    required: false,
    mode: "headless",
    ready: true
  });
  assert.deepEqual(await check({ WAYLAND_DISPLAY: "wayland-0" }, { enabled: true }), {
    required: false,
    mode: "wayland",
    ready: true
  });
  assert.equal(probeCalls, 0);
});

test("display health probes X11 display, deduplicates concurrent calls, and maps failures", async () => {
  let probeCalls = 0;
  const seenDisplays: string[] = [];
  let releaseProbe: (() => void) | undefined;

  const check = createRemoteBrowserDisplayHealthChecker(async (display) => {
    probeCalls += 1;
    seenDisplays.push(display);
    await new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    return { ready: true };
  });

  const first = check({ DISPLAY: " :17 " }, { enabled: true });
  const second = check({ DISPLAY: ":17" }, { enabled: true });
  assert.equal(probeCalls, 1);
  releaseProbe?.();
  const [r1, r2] = await Promise.all([first, second]);
  assert.deepEqual(r1, { required: true, mode: "x11", ready: true });
  assert.deepEqual(r2, { required: true, mode: "x11", ready: true });
  assert.deepEqual(seenDisplays, [":17"]);

  const unavailable = createRemoteBrowserDisplayHealthChecker(async () => ({
    ready: false,
    reason: "display_unavailable"
  }));
  assert.deepEqual(await unavailable({ DISPLAY: ":99" }, { enabled: true }), {
    required: true,
    mode: "x11",
    ready: false,
    reason: "display_unavailable"
  });

  const timedOut = createRemoteBrowserDisplayHealthChecker(async () => ({
    ready: false,
    reason: "display_check_timeout"
  }));
  assert.deepEqual(await timedOut({ DISPLAY: ":99" }, { enabled: true }), {
    required: true,
    mode: "x11",
    ready: false,
    reason: "display_check_timeout"
  });
});

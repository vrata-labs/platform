import assert from "node:assert/strict";
import test from "node:test";
import type { VideoPlayerState } from "@vrata/shared-types";
import { resolveVideoTargetSeconds } from "./video-playback-clock.js";

test("video keeps its position until playback starts and only wraps when looping", () => {
  const video: VideoPlayerState = {
    status: "active", documentId: "movie", filename: "movie.mp4", checksum: null, contentType: "video/mp4",
    widthPx: 640, heightPx: 480, durationMs: 2000, playbackState: "playing", positionMs: 1500,
    anchorServerTimeMs: 10_000, loop: false, fitMode: "contain", lastInputEventId: null
  };
  assert.equal(resolveVideoTargetSeconds(video, 9000), 1.5);
  assert.equal(resolveVideoTargetSeconds({ ...video, anchorServerTimeMs: null }, 11_000), 1.5);
  assert.equal(resolveVideoTargetSeconds({ ...video, playbackState: "paused" }, 11_000), 1.5);
  assert.equal(resolveVideoTargetSeconds(video, 11_000), 2);
  assert.equal(resolveVideoTargetSeconds({ ...video, loop: true }, 11_000), 0.5);
  assert.equal(resolveVideoTargetSeconds({ ...video, durationMs: 0 }, 11_000), 0);
});

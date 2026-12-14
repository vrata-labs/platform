import test from "node:test";
import assert from "node:assert/strict";

import { createAvatarPoseBuffer, pushAvatarPoseFrame, sampleAvatarPoseBuffer } from "./avatar-pose-buffer.js";

function createFrame(seq: number, sentAtMs: number) {
  return {
    seq,
    sentAtMs,
    flags: 0,
    root: { x: seq, y: 0, z: seq, yaw: 0, vx: 0, vz: 0 },
    head: { x: seq, y: 1.6, z: seq, qx: 0, qy: 0, qz: 0, qw: 1 },
    leftHand: { x: seq, y: 1.2, z: seq, qx: 0, qy: 0, qz: 0, qw: 1, gesture: 1 },
    rightHand: { x: seq, y: 1.2, z: seq, qx: 0, qy: 0, qz: 0, qw: 1, gesture: 1 },
    locomotion: { mode: 1, speed: 1, angularVelocity: 0 }
  };
}

test("a late anchor after a receiver stall does not delay playback of later frames", () => {
  const buffer = createAvatarPoseBuffer();
  pushAvatarPoseFrame(buffer, createFrame(1, 100), 105);
  pushAvatarPoseFrame(buffer, createFrame(2, 200), 205);
  // The receiver thread was blocked for ~2 s: every buffered frame expired by TTL and
  // the next frame (sent at 300) is handled 2 s late, becoming the new anchor.
  pushAvatarPoseFrame(buffer, createFrame(3, 300), 2_305);
  assert.deepEqual(buffer.frames.map((frame) => frame.seq), [3]);
  // Following frames arrive on time again; each must play within the playback delay.
  pushAvatarPoseFrame(buffer, createFrame(4, 2_400), 2_405);
  pushAvatarPoseFrame(buffer, createFrame(5, 2_500), 2_505);
  for (const frame of buffer.frames) {
    assert.ok(frame.sentAtMs <= 2_505, `frame ${frame.seq} scheduled ahead of arrival`);
  }
  assert.equal(sampleAvatarPoseBuffer(buffer, 2_505).previous?.seq, 5);
  assert.equal(sampleAvatarPoseBuffer(buffer, 2_405 + 50).previous?.seq, 4);
});

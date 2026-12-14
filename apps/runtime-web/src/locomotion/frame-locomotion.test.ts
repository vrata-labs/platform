import test from "node:test";
import assert from "node:assert/strict";

import type { InputIntents } from "../input/input-intents.js";
import type { LocalPose } from "../local/local-pose.js";
import {
  planFrameLocomotionMovement} from "./frame-locomotion.js";

const idleIntents: InputIntents = {
  move: { x: 0, z: 0 },
  snapTurn: { axis: 0 },
  aimRay: false,
  confirmInteraction: false,
  source: "desktop"
};

const pose: LocalPose = {
  position: { x: 0, y: 0, z: 0 },
  yaw: 0,
  pitch: 0
};

test("frame locomotion releases missing seat anchor and falls through to standing movement", () => {
  const plan = planFrameLocomotionMovement({
    pose,
    frameContext: {
      source: "xr",
      intents: { ...idleIntents, source: "xr", move: { x: 0, z: -1 } }
    },
    deltaSeconds: 1,
    floorY: 0,
    currentSeatId: "missing-seat",
    seatRootPosition: null,
    lastAppliedSeatLockId: "missing-seat",
    cameraForward: { x: 0, z: -1 },
    desktopFastMove: false
  });

  assert.equal(plan.kind, "standing");
  if (plan.kind !== "standing") {
    throw new Error("expected standing plan");
  }
  assert.deepEqual(plan.commands, [
    { type: "release_local_seat" },
    { type: "move_flat_to", position: { x: 0, z: -2.4 }, reason: "xr_move" }
  ]);
  assert.equal(plan.movementReason, "xr_move");
  assert.equal(plan.debugLocomotionMode, null);
  assert.equal(plan.avatarTurnRate, 0);
  assert.equal(plan.pose.position.x, 0);
  assert.equal(plan.pose.position.z, -2.4);
});

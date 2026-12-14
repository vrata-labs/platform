import test from "node:test";
import assert from "node:assert/strict";

import { resolveLocomotionMode, stepLocalLocomotion } from "./local-locomotion.js";
import type { InputIntents } from "../input/input-intents.js";

const idleIntents: InputIntents = {
  move: { x: 0, z: 0 },
  snapTurn: { axis: 0 },
  aimRay: false,
  confirmInteraction: false,
  source: "desktop"
};

const pose = {
  position: { x: 0, y: 0, z: 0 },
  yaw: 0,
  pitch: 0
};

test("seated floor confirm releases seat and applies teleport transition", () => {
  const result = stepLocalLocomotion({
    pose,
    mode: resolveLocomotionMode({ seatId: "seat-a", floorY: 0 }),
    intents: { ...idleIntents, confirmInteraction: true },
    deltaSeconds: 0.016,
    speed: 2,
    worldMove: { x: 0, z: 0 },
    interactionTarget: { kind: "floor", point: { x: 2, y: 0, z: -3 } }
  });

  assert.deepEqual(result.commands, [{ type: "send_seat_release", seatId: "seat-a" }]);
  assert.equal(result.mode.kind, "standing");
  assert.deepEqual(result.pose.position, { x: 2, y: 0, z: -3 });
});

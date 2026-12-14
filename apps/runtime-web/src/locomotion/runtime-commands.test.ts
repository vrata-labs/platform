import test from "node:test";
import assert from "node:assert/strict";

import { planInteractionCommands } from "./runtime-commands.js";

test("interaction planner teleports standing users without seat release", () => {
  const result = planInteractionCommands({
    target: { kind: "floor", point: { x: 2, y: 0, z: -3 } },
    mode: { kind: "standing", floorY: 0 },
    pendingSeatId: null,
    seatingAvailable: true,
    nowMs: 1000,
    lastInteractionConfirmAtMs: 0
  });

  assert.deepEqual(result.commands, [
    { type: "teleport_to_floor", point: { x: 2, y: 0, z: -3 } },
    { type: "status", message: "Teleported" }
  ]);
});

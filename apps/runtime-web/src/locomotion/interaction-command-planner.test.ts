import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import {
  createInteractionCommandPlanner} from "./interaction-command-planner.js";

test("interaction command planner releases seated users before floor teleport", () => {
  const planner = createInteractionCommandPlanner();
  const target = { kind: "floor" as const, point: new THREE.Vector3(2, 0, -3) };

  const commands = planner.plan({
    target,
    currentSeatId: "seat-a",
    pendingSeatId: null,
    floorY: 0,
    seatingAvailable: true,
    nowMs: 1000
  });

  assert.deepEqual(commands.map((command) => command.type), [
    "telemetry",
    "send_seat_release",
    "release_local_seat",
    "teleport_to_floor",
    "status"
  ]);
  const teleportCommand = commands.find((command) => command.type === "teleport_to_floor");
  assert.ok(teleportCommand);
  if (teleportCommand.type === "teleport_to_floor") {
    assert.equal(teleportCommand.point.x, 2);
    assert.equal(teleportCommand.point.z, -3);
  }
});

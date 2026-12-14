import test from "node:test";
import assert from "node:assert/strict";

import type { SceneBundleSeatAnchor } from "../scene-bundle.js";
import {
  planMissingCurrentSeatAnchorCommands} from "./seat-anchor-reconcile.js";

function anchor(id: string): SceneBundleSeatAnchor {
  return {
    id,
    position: { x: 1, y: 0, z: -2 },
    yaw: 0,
    seatHeight: 0.5,
    radius: 0.8,
    label: `Seat ${id}`
  };
}

test("planMissingCurrentSeatAnchorCommands waits for anchors and releases missing seats", () => {
  const seatMap = new Map([["seat-a", anchor("seat-a")]]);

  assert.deepEqual(planMissingCurrentSeatAnchorCommands({ currentSeatId: null, anchorsReady: true, seatAnchorMap: seatMap }), []);
  assert.deepEqual(planMissingCurrentSeatAnchorCommands({ currentSeatId: "seat-a", anchorsReady: true, seatAnchorMap: seatMap }), []);
  assert.deepEqual(planMissingCurrentSeatAnchorCommands({ currentSeatId: "missing", anchorsReady: false, seatAnchorMap: seatMap }), []);
  assert.deepEqual(planMissingCurrentSeatAnchorCommands({ currentSeatId: "missing", anchorsReady: true, seatAnchorMap: seatMap }), [
    { type: "send_seat_release", seatId: "missing" },
    { type: "release_local_seat" },
    { type: "status", message: "Seat anchor unavailable, returned to standing" }
  ]);
});

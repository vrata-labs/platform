import test from "node:test";
import assert from "node:assert/strict";
import { createSeatingController } from "./seating-controller.js";

import {
  planSeatReclaimOnReconnect} from "./seat-reclaim.js";

test("reconnect resends a locally released seat until authoritative occupancy acknowledges it", () => {
  const controller = createSeatingController({ participantId: "p1" });
  controller.applyOccupancy({ seatOccupancy: { "seat-a": "p1" } });
  controller.releaseLocal();
  controller.applyOccupancy({ seatOccupancy: { "seat-a": "p1" } });
  assert.equal(controller.getCurrentSeatId(), null);
  const input = () => ({ currentSeatId: controller.getCurrentSeatId(), pendingReleaseSeatIds: controller.getPendingReleaseSeatIds(), seatingEnabled: true, roomStateClientAvailable: true });
  const expected = { seatId: null, commands: [{ type: "send_seat_release", seatId: "seat-a" }], retryDelayMs: null };
  assert.deepEqual(planSeatReclaimOnReconnect(input()), expected);
  assert.deepEqual(planSeatReclaimOnReconnect(input()), expected);
  controller.applyOccupancy({ seatOccupancy: {} });
  assert.deepEqual(planSeatReclaimOnReconnect(input()), { seatId: null, commands: [], retryDelayMs: null });
});

test("new seat intent, acknowledgement by another occupant, and reset clear pending releases", () => {
  const controller = createSeatingController({ participantId: "p1" });
  for (const reset of [
    () => controller.requestSeatClaim("seat-a"),
    () => controller.forceSeated("seat-a"),
    () => controller.applyOccupancy({ seatOccupancy: { "seat-a": "p2" } }),
    () => controller.reset()
  ]) {
    controller.forceSeated("seat-a");
    controller.releaseLocal();
    const detached = controller.getPendingReleaseSeatIds();
    detached.push("not-a-pending-seat");
    assert.deepEqual(controller.getPendingReleaseSeatIds(), ["seat-a"]);
    reset();
    assert.deepEqual(controller.getPendingReleaseSeatIds(), []);
  }
});

import test from "node:test";
import assert from "node:assert/strict";

import { createSeatingController } from "./seating-controller.js";

test("in-flight pre-release room snapshots cannot reseat a teleported participant", () => {
  const seating = createSeatingController({ participantId: "p-1" });
  seating.applyOccupancy({ seatOccupancy: { "seat-a": "p-1" } });
  seating.releaseLocal();
  assert.equal(seating.applyOccupancy({ seatOccupancy: { "seat-a": "p-1" } }).currentSeatId, null);
  assert.equal(seating.applyOccupancy({ seatOccupancy: { "seat-a": "p-1" } }).currentSeatId, null);
  seating.applyOccupancy({ seatOccupancy: {} });
  seating.requestSeatClaim("seat-a");
  assert.equal(seating.applyOccupancy({ seatOccupancy: { "seat-a": "p-1" } }).currentSeatId, "seat-a");
});

test("release suppression does not prevent claiming another seat or an explicit same-seat reclaim", () => {
  const seating = createSeatingController({ participantId: "p-1" });
  seating.forceSeated("seat-a");
  seating.releaseLocal();
  seating.requestSeatClaim("seat-b");
  assert.equal(seating.applyOccupancy({ seatOccupancy: { "seat-a": "p-1" } }).pendingSeatId, "seat-b");
  assert.equal(seating.applyOccupancy({ seatOccupancy: { "seat-b": "p-1" } }).currentSeatId, "seat-b");
  seating.releaseLocal();
  seating.requestSeatClaim("seat-b");
  assert.equal(seating.applyOccupancy({ seatOccupancy: { "seat-b": "p-1" } }).currentSeatId, "seat-b");
});

test("cancel → early empty snapshot → late accept never seats; only the release acknowledgement lifts suppression", () => {
  const seating = createSeatingController({ participantId: "p-1" });
  seating.requestSeatClaim("seat-a");
  const cancelled = seating.cancelPending("release:1");
  assert.deepEqual(cancelled.commands, [{ type: "send_seat_release", seatId: "seat-a", commandId: "release:1" }]);
  assert.equal(cancelled.snapshot.pendingSeatId, null);
  // An older snapshot from before the server processed the claim arrives first.
  assert.equal(seating.applyOccupancy({ seatOccupancy: {} }).currentSeatId, null);
  // The late accept and its broadcast still cannot produce a seated state or pose.
  assert.equal(seating.applyOccupancy({ seatOccupancy: { "seat-a": "p-1" } }).currentSeatId, null);
  assert.deepEqual(seating.getPendingCorrelatedReleases(), [{ seatId: "seat-a", commandId: "release:1" }]);
  seating.applyOccupancy({ seatOccupancy: {} });
  seating.acknowledgeRelease("release:1");
  assert.deepEqual(seating.getPendingCorrelatedReleases(), []);
  assert.equal(seating.applyOccupancy({ seatOccupancy: {} }).currentSeatId, null);
});

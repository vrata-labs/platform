import test from "node:test";
import assert from "node:assert/strict";

import {
  applyAcceptedSeatClaimToOccupancy} from "./seat-occupancy.js";

test("applyAcceptedSeatClaimToOccupancy moves local occupancy after accepted claim", () => {
  const result = applyAcceptedSeatClaimToOccupancy(
    { "seat-a": "p-1", "seat-c": "p-2" },
    {
      participantId: "p-1",
      result: {
        seatId: "seat-b",
        accepted: true,
        previousSeatId: "seat-a"
      }
    }
  );

  assert.deepEqual(result, { "seat-b": "p-1", "seat-c": "p-2" });
});

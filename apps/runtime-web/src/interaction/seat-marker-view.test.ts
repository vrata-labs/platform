import test from "node:test";
import assert from "node:assert/strict";

import type { SceneBundleSeatAnchor } from "../scene-bundle.js";
import { SEAT_MARKER_COLORS } from "./seat-marker-geometry.js";
import { createSeatMarkerViewController, type SeatMarkerVisualState } from "./seat-marker-view.js";

function anchor(id = "seat", yaw = 0): SceneBundleSeatAnchor {
  return { id, position: { x: 1, y: 0.1, z: -2 }, yaw, seatHeight: 0.5, radius: 0.8 };
}
function state(overrides: Partial<SeatMarkerVisualState> = {}): SeatMarkerVisualState {
  return { hoveredSeatId: null, currentSeatId: null, pendingSeatId: null, occupancy: {}, timeSeconds: 0, ...overrides };
}
function near(actual: number, expected: number, epsilon = 1e-6): void {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} != ${expected}`);
}

test("authoritative occupied/current wins over hover and pending, and released/rejected seats recover", () => {
  const controller = createSeatMarkerViewController(); controller.rebuild([anchor()]);
  const marker = controller.getMarker("seat")!;
  controller.update(state({ hoveredSeatId: "seat", pendingSeatId: "seat" }));
  assert.equal(marker.top.material.color.getHex(), SEAT_MARKER_COLORS.pending);
  assert.equal(marker.group.visible, true);
  for (const authoritative of [{ currentSeatId: "seat" }, { occupancy: { seat: "other" } }]) {
    controller.update(state({ hoveredSeatId: "seat", pendingSeatId: "seat", ...authoritative, timeSeconds: 1 }));
    assert.equal(marker.group.visible, false);
    assert.equal(marker.hit.userData.seatMarkerBlocked, true);
  }
  controller.update(state({ timeSeconds: 2 }));
  assert.equal(marker.group.visible, true);
  assert.equal(marker.hit.userData.seatMarkerBlocked, false);
  assert.equal(marker.top.material.color.getHex(), SEAT_MARKER_COLORS.free);
  near(marker.top.material.opacity, 0.19);
  controller.update(state({ pendingSeatId: "seat", timeSeconds: 3 }));
  controller.update(state({ timeSeconds: 4 }));
  // Cancellation clears amber immediately; the remaining emphasis fades out in 150ms.
  assert.notEqual(marker.top.material.color.getHex(), SEAT_MARKER_COLORS.pending);
  assert.equal(marker.group.visible, true);
  assert.equal(marker.hit.userData.seatMarkerBlocked, false);
  const cancellingOpacity = marker.top.material.opacity;
  controller.update(state({ timeSeconds: 4.075 }));
  assert.ok(marker.top.material.opacity < cancellingOpacity && marker.top.material.opacity > 0.19);
  controller.update(state({ timeSeconds: 4.15 }));
  assert.equal(marker.top.material.color.getHex(), SEAT_MARKER_COLORS.free);
  near(marker.top.material.opacity, 0.19);
  controller.clear();
});

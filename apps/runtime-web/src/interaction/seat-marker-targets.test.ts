import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import type { SceneBundleSeatAnchor } from "../scene-bundle.js";
import { createInteractionCommandPlanner } from "../locomotion/interaction-command-planner.js";
import { resolveInteractionTargetForRay } from "./interaction-frame.js";
import { resolveInteractionTargetFromRay, resolveSeatMarkerTarget } from "./interaction-targets.js";
import { createSeatMarkerViewController, type SeatMarkerVisualState } from "./seat-marker-view.js";

const seat: SceneBundleSeatAnchor = {
  id: "seat", position: { x: 0, y: 0, z: -2 }, yaw: 0, seatHeight: 0.5, radius: 0.8
};
function state(overrides: Partial<SeatMarkerVisualState> = {}): SeatMarkerVisualState {
  return { hoveredSeatId: null, currentSeatId: null, pendingSeatId: null, occupancy: {}, timeSeconds: 0, ...overrides };
}
function fixture(seats = [seat]) {
  const view = createSeatMarkerViewController(); view.rebuild(seats);
  const targetPoint = new THREE.Vector3(0, 0.66, -2);
  const origin = new THREE.Vector3(0, 1.6, 0);
  const input = {
    ray: new THREE.Ray(origin, targetPoint.clone().sub(origin).normalize()),
    seatMarkerHitMeshes: view.hitMeshes,
    seatAnchorMap: new Map(seats.map(anchor => [anchor.id, anchor])),
    raycaster: new THREE.Raycaster(), seatAnchors: seats, teleportFloorY: 0, maxDistance: 18
  };
  return { view, input };
}

test("occupied/current collider blocks floor fall-through and stale forced-seat hover", () => {
  const { view, input } = fixture();
  assert.equal(resolveInteractionTargetFromRay(input).kind, "seat");
  for (const snapshot of [state({ occupancy: { seat: "other" } }), state({ currentSeatId: "seat" })]) {
    view.update(snapshot);
    assert.equal(view.getMarker("seat")!.group.visible, false);
    // The invisible target remains in the hit list; removing it would expose the floor.
    assert.equal(resolveSeatMarkerTarget(input)?.seatAnchor.id, "seat");
    assert.deepEqual(resolveInteractionTargetFromRay(input), { kind: "none" });
    assert.deepEqual(resolveInteractionTargetForRay({ ...input,
      pickScene: ray => ({ kind: "scene-pick", point: ray.at(3, new THREE.Vector3()), actions: [] })
    }), { kind: "none" });
    assert.deepEqual(resolveInteractionTargetForRay({ ...input, forcedSeatId: "seat" }), { kind: "none" });
    const planner = createInteractionCommandPlanner();
    assert.deepEqual(planner.plan({
      target: resolveInteractionTargetFromRay(input), currentSeatId: null, pendingSeatId: null,
      floorY: 0, seatingAvailable: true, nowMs: 1000
    }), []);
  }
  view.update(state());
  assert.equal(resolveInteractionTargetFromRay(input).kind, "seat");
  view.clear();
});

test("pending confirmation is not duplicated and hiding own marker preserves floor release and transfer", () => {
  const next = { ...seat, id: "next", position: { x: 3, y: 0, z: -2 } };
  const { view, input } = fixture([seat, next]);
  const planner = createInteractionCommandPlanner();
  const context = { currentSeatId: null, pendingSeatId: "seat", floorY: 0, seatingAvailable: true, nowMs: 1000 };
  assert.deepEqual(planner.plan({ ...context, target: resolveInteractionTargetFromRay(input) }), []);
  view.update(state({ currentSeatId: "seat", occupancy: { seat: "self" } }));
  input.ray.set(new THREE.Vector3(3, 1.6, 0), new THREE.Vector3(0, 0.6 - 1.6, -2).normalize());
  const transfer = planner.plan({ ...context, target: resolveInteractionTargetFromRay(input), currentSeatId: "seat", pendingSeatId: null, nowMs: 2000 });
  assert.ok(transfer.some(command => command.type === "send_seat_claim" && command.seatId === "next"));
  input.ray.set(new THREE.Vector3(5, 1.6, 0), new THREE.Vector3(0, -1, 0));
  const floor = resolveInteractionTargetFromRay(input);
  assert.equal(floor.kind, "floor");
  const release = planner.plan({ ...context, target: floor, currentSeatId: "seat", pendingSeatId: null, nowMs: 3000 });
  assert.ok(release.some(command => command.type === "send_seat_release" && command.seatId === "seat"));
  assert.ok(release.some(command => command.type === "release_local_seat"));
  assert.ok(release.some(command => command.type === "teleport_to_floor"));
  view.clear();
});

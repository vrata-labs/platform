import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import type { SceneBundleSeatAnchor } from "../scene-bundle.js";
import { resolveInteractionTargetFromRay } from "./interaction-targets.js";

function seatAnchor(id: string): SceneBundleSeatAnchor {
  return {
    id,
    position: { x: 0, y: 0, z: -2 },
    yaw: 0,
    seatHeight: 0.5,
    radius: 0.8
  };
}

function seatMarkerMesh(seatAnchorId: string | null): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicMaterial());
  mesh.position.set(0, 0.5, -2);
  if (seatAnchorId !== null) {
    mesh.userData.seatAnchorId = seatAnchorId;
  }
  mesh.updateMatrixWorld(true);
  return mesh;
}

function forwardRay(): THREE.Ray {
  return new THREE.Ray(new THREE.Vector3(0, 0.5, 0), new THREE.Vector3(0, 0, -1));
}

test("resolveInteractionTargetFromRay prioritizes marker seats over floor fallback", () => {
  const anchor = seatAnchor("seat-marker");
  const target = resolveInteractionTargetFromRay({
    ray: forwardRay(),
    seatMarkerHitMeshes: [seatMarkerMesh(anchor.id)],
    seatAnchorMap: new Map([[anchor.id, anchor]]),
    raycaster: new THREE.Raycaster(),
    seatAnchors: [],
    teleportFloorY: 0,
    maxDistance: 18
  });

  assert.equal(target.kind, "seat");
  if (target.kind === "seat") {
    assert.equal(target.seatId, anchor.id);
  }
});

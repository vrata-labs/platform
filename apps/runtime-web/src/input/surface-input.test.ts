import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import {
  resolveSurfaceHitFromPlanePoint,
  resolveSurfaceHitFromRay} from "./surface-input.js";

test("F3 near-contact distance does not limit remote ray reach", () => {
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
  surface.position.set(0, 0, -2);
  surface.updateMatrixWorld(true);
  const definition = {
    surfaceId: "debug-main",
    object: surface,
    widthPx: 200,
    heightPx: 100,
    widthM: 2,
    heightM: 2,
    maxDistanceM: 0.05,
    inputEnabled: true
  };

  const rayHit = resolveSurfaceHitFromRay({
    ray: new THREE.Ray(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)),
    surfaces: [definition],
    raycaster: new THREE.Raycaster(),
    source: "mouse"
  });
  const nearContactHit = resolveSurfaceHitFromPlanePoint({
    point: new THREE.Vector3(0, 0, -1.949),
    surfaces: [definition],
    source: "xr-controller"
  });

  assert.ok(rayHit);
  assert.equal(rayHit.distanceM, 2);
  assert.equal(nearContactHit, null);
});

import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { resolveLocalAvatarHandTargets } from "./avatar-xr-hands.js";

function spatial(x: number, y: number, z: number) {
  const object = new THREE.Object3D();
  object.position.set(x, y, z);
  object.updateMatrixWorld(true);
  return object;
}

test("resolveLocalAvatarHandTargets keeps lateral spread after strafe-like world shift", () => {
  const leftGrip = spatial(-0.35, 1.2, 0.25);
  const rightGrip = spatial(0.35, 1.2, 0.25);
  leftGrip.position.x += 2;
  rightGrip.position.x += 2;
  leftGrip.updateMatrixWorld(true);
  rightGrip.updateMatrixWorld(true);

  const result = resolveLocalAvatarHandTargets({
    presenting: true,
    inputSources: [{ handedness: "left" }, { handedness: "right" }],
    grips: [leftGrip, rightGrip],
    controllers: [null, null]
  });

  assert.equal(result.leftHand !== null && result.rightHand !== null, true);
  assert.equal((result.rightHand!.x - result.leftHand!.x) > 0.6, true);
});

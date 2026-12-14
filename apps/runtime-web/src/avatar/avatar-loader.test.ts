import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { createAvatarModelLoader } from "./avatar-loader.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";

test("model loader retries a failed request and cleans up a response after room exit", async () => {
  type Model = { scene: THREE.Group; scenes: THREE.Group[] };
  let finish!: (model: Model) => void;
  let attempts = 0;
  const models = createAvatarModelLoader({
    loadGltf: (url) => {
      attempts++;
      assert.equal(url, "https://example.com/assets/avatars/models/north.v1.glb");
      if (attempts === 1) return Promise.reject(new Error("offline"));
      return new Promise((resolve) => { finish = resolve; });
    }
  });
  const preset = {
    model: { url: "models/north.v1.glb", baseUrl: "https://example.com/assets/avatars/catalog.v1.json", packed: false }
  } as LoadedAvatarPreset;
  await assert.rejects(models.load(preset), /offline/);

  let disposed = false;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  mesh.geometry.addEventListener("dispose", () => { disposed = true; });
  const scene = new THREE.Group().add(mesh);
  const load = models.load(preset);
  await Promise.resolve();
  models.dispose();
  finish({ scene, scenes: [scene] });
  assert.equal(await load, null);
  assert.equal(disposed, true);
  assert.equal(attempts, 2);
});

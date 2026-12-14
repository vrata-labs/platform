import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { AVATAR_SELECTION_KEY, createLocalAvatarController } from "./avatar-controller.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";

function createPreset(avatarId: string): LoadedAvatarPreset {
  return {
    preset: {
      avatarId,
      label: avatarId,
      recipeId: avatarId,
      validation: {
        triangleCount: 1000,
        materialCount: 1,
        textureCount: 1,
        morphTargets: ["blink"],
        animationClips: ["idle"],
        skeletonSignature: "humanoid-v1/base"
      }
    },
    recipe: {
      schemaVersion: 1,
      avatarId,
      rig: "humanoid-v1",
      bodyVariant: "base",
      headVariant: "round",
      hairVariant: "short",
      outfitVariant: "hoodie",
      palette: {
        skin: "#f2d1b3",
        primary: "#355c7d",
        accent: "#f67280"
      },
      accessories: []
    }
  };
}

test("local avatar ignores a superseded load, retains selection on failure and ignores a load after disposal", async () => {
  const north = createPreset("preset-01");
  north.model = { url: "https://example.com/north.v1.glb", packed: false };
  const fallback = createPreset("preset-02");
  const pending: Array<(error: Error) => void> = [];
  const selection = new Map<string, string>([["noah.avatarPresetId", "preset-01"]]);
  const controller = createLocalAvatarController({
    presets: [north, fallback],
    diagnosticsInput: {
      catalogId: null, packUrl: null, packFormat: null, presetCount: 2,
      validatorSummary: [], sandboxEntryPoint: "/assets/avatars/catalog.v1.json"
    },
    storage: {
      getItem: (key) => selection.get(key) ?? null,
      setItem: (key, value) => { selection.set(key, value); }
    },
    models: {
      load: () => new Promise((_, reject) => { pending.push(reject); }),
      dispose: () => assert.fail("the room owns the shared loader")
    }
  });
  assert.equal(controller.diagnostics.modelState, "loading");
  const scene = new THREE.Scene().add(controller.root);
  assert.equal(controller.selectAvatar("preset-02"), true);
  assert.equal(controller.selectAvatar("missing"), false);
  assert.equal(controller.selectAvatar("preset-02"), false);
  pending[0]!(new Error("stale"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.diagnostics.modelState, "procedural");
  assert.equal(controller.diagnostics.modelError, null);
  assert.equal(controller.snapshot.avatarId, "preset-02");
  assert.equal(selection.get(AVATAR_SELECTION_KEY), "preset-02");
  assert.equal(controller.root.parent, scene);

  assert.equal(controller.selectAvatar("preset-01"), true);
  pending[1]!(new Error("404"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.diagnostics.modelState, "failed");
  assert.equal(controller.diagnostics.modelError, "avatar_model_load_failed");
  assert.equal(controller.selectedAvatarId, "preset-01");
  assert.equal(selection.get("noah.avatarPresetId"), "preset-01");
  assert.equal(controller.root.getObjectByName("rigged-avatar"), undefined);

  controller.selectAvatar("preset-02");
  controller.selectAvatar("preset-01");
  controller.dispose();
  pending[2]!(new Error("after leave"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.diagnostics.modelError, null);
  assert.equal(scene.children.length, 0);
  assert.equal(controller.selectAvatar("preset-02"), false);
});

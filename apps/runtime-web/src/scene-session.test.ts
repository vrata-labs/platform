import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { createEmptySceneDiagnostics } from "./scene-debug.js";
import { startSceneBundleSession } from "./scene-session.js";

test("room-scoped boot refetches a changed binding once if the selected model was replaced during load", async () => {
  const selected = "https://example.com/old/scene.json";
  const replacement = "https://example.com/new/scene.json";
  const roomFile = async () => new Response(null, { status: 404 });
  const sources: string[] = [];
  let refreshes = 0;
  const result = await startSceneBundleSession({
    scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), bundleUrl: selected, roomFile,
    requestedCleanSceneMode: false, sceneFitEnabled: false, previousSceneDebug: createEmptySceneDiagnostics(),
    applySceneMaterialDebugMode() {}, applySceneRenderProfile() {}, applyCleanSceneMode() {},
    applySceneDebugFit() {}, setFallbackEnvironmentVisible() {},
    async refreshRoomBinding() {
      refreshes++;
      return { bundleUrl: replacement, roomFile };
    },
    async loadSceneBundleImpl(input) {
      sources.push(input.bundleUrl);
      if (input.bundleUrl === selected) throw new Error("failed_to_load_scene_asset:404");
      return {
        group: new THREE.Group(),
        manifest: { schemaVersion: 1, sceneId: "replacement", label: "New scene", source: "fixture", glbPath: "scene.glb", spawnPoints: [] },
        spawnPointApplied: false, spawnPointId: null, spawnPoint: null,
        assetUrl: "https://example.com/new/scene.glb", assetType: "glb", loadMs: 1, missingAssets: []
      };
    }
  });
  assert.deepEqual(sources, [selected, replacement]);
  assert.equal(refreshes, 1);
  assert.equal(result.sceneBundleState, "loaded");
  assert.equal(result.sceneDebug.bundleUrl, replacement);
});

import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import { createEmptySceneDiagnostics } from "./scene-debug.js";
import { startSceneBundleSession } from "./scene-session.js";
import { sceneDigest } from "./scene-integrity.js";

test("room ZIP inherits only checksum-verified template surfaces and retains its own model", async () => {
  const manifest = { schemaVersion: 1 as const, sceneId: "archive", label: "ZIP", source: "fixture", glbPath: "scene.glb", spawnPoints: [] };
  const bytes = JSON.stringify({ ...manifest, glbPath: "original.glb", mediaSurfaces: [
    { surfaceId: "screen", widthM: 2, heightM: 1, transform: { x: 0, y: 1, z: -2 } }
  ] });
  const url = `data:application/json,${encodeURIComponent(bytes)}`;
  const load = (manifestSha256: string) => startSceneBundleSession({
    scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), bundleUrl: "https://example.com/archive/scene.json",
    roomFile: async () => new Response(null, { status: 404 }),
    requiredSurfaces: [{ surfaceId: "screen", label: "Screen", purpose: "presentation", allowedObjectTypes: [] }],
    templateSurfaceSource: { url, manifestSha256 },
    requestedCleanSceneMode: false, sceneFitEnabled: false, previousSceneDebug: createEmptySceneDiagnostics(),
    applySceneMaterialDebugMode() {}, applySceneRenderProfile() {}, applyCleanSceneMode() {},
    applySceneDebugFit() {}, setFallbackEnvironmentVisible() {},
    async loadSceneBundleImpl() {
      return { group: new THREE.Group(), manifest, spawnPointApplied: false, spawnPointId: null, spawnPoint: null,
        assetUrl: "https://example.com/archive/scene.glb", assetType: "glb", loadMs: 1, missingAssets: [] };
    }
  });
  const loaded = await load(await sceneDigest(new TextEncoder().encode(bytes).buffer));
  assert.equal(loaded.sceneBundleState, "loaded");
  assert.equal(loaded.sceneManifest?.glbPath, "scene.glb");
  assert.equal(loaded.sceneManifest?.mediaSurfaces?.[0]?.surfaceId, "screen");
  const corrupted = await load("0".repeat(64));
  assert.equal(corrupted.sceneBundleState, "failed");
  assert.equal(corrupted.sceneDebug.failureReason, "scene_manifest_checksum_mismatch");
});

test("room-scoped boot refetches a changed binding once if the selected model was replaced during load", async () => {
  const selected = "https://example.com/old/scene.json";
  const replacement = "https://example.com/new/scene.json";
  const roomFile = async () => new Response(null, { status: 404 });
  const inherited = {
    surfaceId: "workspace-main", representation: "platform-runtime-plane", position: { x: 0, y: 1, z: -2 },
    yaw: 0, widthM: 2, heightM: 1, pixelDimensions: { width: 800, height: 400 }, frontFace: "local-positive-z",
    input: { enabled: true, maxDistanceM: 4 }
  };
  const sources: string[] = [];
  let refreshes = 0;
  const result = await startSceneBundleSession({
    scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), bundleUrl: selected, roomFile,
    requestedCleanSceneMode: false, sceneFitEnabled: false, previousSceneDebug: createEmptySceneDiagnostics(),
    applySceneMaterialDebugMode() {}, applySceneRenderProfile() {}, applyCleanSceneMode() {},
    applySceneDebugFit() {}, setFallbackEnvironmentVisible() {},
    async refreshRoomBinding() {
      refreshes++;
      return {
        bundleUrl: replacement, roomFile, templateMediaSurfaces: [inherited],
        requiredSurfaces: [{ surfaceId: "workspace-main", label: "Screen", purpose: "presentation", allowedObjectTypes: [] }]
      };
    },
    async loadSceneBundleImpl(input) {
      sources.push(input.bundleUrl);
      if (input.bundleUrl === selected) throw new Error("failed_to_load_scene_asset:404");
      assert.equal(input.templateSurfaces, true);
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
  assert.equal(result.sceneManifest?.mediaSurfaces?.[0]?.surfaceId, inherited.surfaceId);
});

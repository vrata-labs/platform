import test from "node:test";
import assert from "node:assert/strict";

import { loadSceneBundle } from "./scene-loader.js";
import { AnimationMixer, Vector3 } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { sceneResourceCases } from "@vrata/shared-types/testing/scene-resources";

test("Three.js can assign the explicit target name to an unnamed mesh node", async () => {
  for (const [fixture, target] of [["mesh generates target name", "Part_1"],
    ["shared mesh generates instance name", "Part_1_instance_0"]]) {
    const { model } = sceneResourceCases().find(item => item.name === fixture)!;
    const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(model).buffer, "");
    assert.equal(scene.getObjectsByProperty("name", target).length, 2, fixture);
  }
  const { model } = sceneResourceCases().find(item => item.name === "floor link instance group")!;
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(model).buffer, "");
  assert.equal(scene.getObjectByName("_instance_0")?.parent?.name, "Part");
});

test("Three.js propagates malformed ancestors, degenerate axes and unclamped BYTE keys", async () => {
  const fixtures = sceneResourceCases();
  async function parse(name: string) {
    const { model } = fixtures.find(item => item.name === name)!;
    return new GLTFLoader().parseAsync(new Uint8Array(model).buffer, "");
  }
  const ancestor = await parse("invalid ancestor");
  ancestor.scene.updateMatrixWorld(true);
  assert.ok(ancestor.scene.getObjectByName("Part")!.matrixWorld.elements.some(Number.isNaN));
  const matrix = await parse("underflow matrix");
  assert.ok(Number.isNaN(matrix.scene.getObjectByName("Part")!.quaternion.length()));
  for (const name of ["BYTE minimum", "BYTE unit"]) {
    const { scene, animations } = await parse(name);
    const mixer = new AnimationMixer(scene);
    mixer.clipAction(animations[0]).play();
    mixer.update(0.5);
    const part = scene.getObjectByName("Part")!;
    const length = name === "BYTE minimum" ? Math.fround(128 / 127) : 1;
    assert.equal(part.quaternion.length(), length);
    assert.equal(part.getWorldScale(new Vector3()).y, 2 * length ** 2 - 1);
  }
});

test("scene resource GLBs: runtime resolves the same active nodes and tracks as import", async () => {
  for (const { name, manifest, model, ok } of sceneResourceCases()) {
    const load = loadSceneBundle({ bundleUrl: "https://example.com/scene.json",
      roomFile: async url => url.endsWith(".glb") ? new Response(new Uint8Array(model)) : Response.json(manifest) });
    if (!ok) {
      await assert.rejects(load, /invalid_scene_resources/, name);
      continue;
    }
    const loaded = await load;
    for (const resource of loaded.manifest.sceneResources ?? []) {
      assert.equal(loaded.group.getObjectsByProperty("name", resource.node).length, 1, name);
    }
    assert.deepEqual(loaded.manifest.sceneResources, "sceneResources" in manifest ? manifest.sceneResources : undefined, name);
    if (name === "renamed effect") {
      assert.ok(loaded.effects);
      assert.equal(loaded.group.getObjectByName("Machine_1")?.parent?.name, "Part");
    }
  }
});

test("GLB progress arrives before the response body finishes and read failures still reject", { timeout: 5000 }, async () => {
  const originalFetch = globalThis.fetch;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const asset = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    { headers: { "content-length": "32" } });
  globalThis.fetch = async (input) => {
    if (String(input).endsWith(".glb")) return asset;
    const manifest = Response.json({
      schemaVersion: 1, sceneId: "stream", label: "Stream", source: "test", glbPath: "scene.glb", spawnPoints: []
    });
    Object.defineProperty(manifest, "url", { value: "https://example.com/scene.json" });
    return manifest;
  };
  try {
    let reportProgress!: (progress: [number, number | null]) => void;
    const progress = new Promise<[number, number | null]>(resolve => { reportProgress = resolve; });
    const scene = loadSceneBundle({
      bundleUrl: "https://example.com/scene.json",
      onAssetProgress: (loaded, expected) => reportProgress([loaded, expected])
    });
    const failure = assert.rejects(scene, /stream interrupted/);
    stream.enqueue(new Uint8Array(8));
    assert.deepEqual(await Promise.race([progress, scene]), [8, 32]);
    stream.error(new Error("stream interrupted"));
    await failure;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

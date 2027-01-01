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

test("redirected glTF supports both resource locations and reports missing textures for the selected scene", async t => {
  const { model } = sceneResourceCases().find(item => item.name === "mesh generates target name")!;
  const bytes = Buffer.from(model);
  const binaryOffset = 20 + bytes.readUInt32LE(12);
  const gltf = JSON.parse(bytes.toString("utf8", 20, binaryOffset));
  gltf.buffers[0].uri = "scene.bin";
  const manifestUrl = "https://example.com/room/scene.json";
  const requestedModel = new URL("scene.gltf", manifestUrl).href;
  const redirectedModel = "https://example.com/assets/scene.gltf";
  const resolvedTexture = new URL("paint.png", redirectedModel).href;
  const requestedTexture = new URL("paint.png", requestedModel).href;
  const textured = structuredClone(gltf);
  textured.images = [{ uri: "paint.png" }];
  textured.textures = [{ source: 0 }];
  textured.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
  textured.meshes[0].primitives[0].material = 0;
  for (const { name, bufferModels, texture, missing, requests } of [
    { name: "complete redirected scene", bufferModels: [redirectedModel], texture: "none", missing: [], requests: 3 },
    { name: "late error from the abandoned attempt", bufferModels: [requestedModel], texture: "late", missing: [], requests: 6 },
    { name: "working redirected scene with a missing texture", bufferModels: [redirectedModel], texture: "missing", missing: [resolvedTexture], requests: 6 },
    { name: "old base supplies the missing texture", bufferModels: [redirectedModel, requestedModel], texture: "legacy", missing: [], requests: 6 }
  ]) {
    await t.test(name, { timeout: 5000 }, async t => {
      let startFallback!: () => void;
      const fallbackStarted = new Promise<void>(resolve => { startFallback = resolve; });
      if (texture !== "none") {
        Object.assign(globalThis, {
          self: globalThis,
          async createImageBitmap(blob: Blob) {
            if (!blob.size) throw new Error("Missing texture bytes");
            return { width: 1, height: 1 };
          }
        });
        t.after(() => {
          Reflect.deleteProperty(globalThis, "self");
          Reflect.deleteProperty(globalThis, "createImageBitmap");
        });
      }
      const fetch = t.mock.method(globalThis, "fetch", async (input: string | Request) => {
        const url = input instanceof Request ? input.url : input;
        if (url === manifestUrl) {
          const manifest = Response.json({
            schemaVersion: 1, sceneId: "redirect", label: "Redirect", source: "fixture", glbPath: "scene.gltf", spawnPoints: []
          });
          Object.defineProperty(manifest, "url", { value: manifestUrl });
          return manifest;
        }
        if (url === requestedModel) {
          const asset = Response.json(texture === "none" ? gltf : textured);
          Object.defineProperty(asset, "url", { value: redirectedModel });
          return asset;
        }
        if (url === resolvedTexture && texture === "late") await fallbackStarted;
        if (url === requestedTexture && texture !== "missing") {
          startFallback();
          // Let the first attempt record its delayed 404 before the fallback finishes.
          await new Promise<void>(resolve => setImmediate(resolve));
          return new Response("paint");
        }
        if (!bufferModels.some(base => url === new URL("scene.bin", base).href)) return new Response(null, { status: 404 });
        const buffer = new Response(new Uint8Array(bytes.subarray(binaryOffset + 8)));
        // Three.js implements browser ProgressEvent handling when a body stream is present.
        Object.defineProperty(buffer, "body", { value: undefined });
        return buffer;
      });
      const loaded = await loadSceneBundle({ bundleUrl: manifestUrl });
      assert.equal(loaded.group.getObjectsByProperty("name", "Part_1").length, 2);
      assert.deepEqual(loaded.missingAssets, missing);
      assert.equal(fetch.mock.callCount(), requests);
    });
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

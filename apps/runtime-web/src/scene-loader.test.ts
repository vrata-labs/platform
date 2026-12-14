import test from "node:test";
import assert from "node:assert/strict";

import { loadSceneBundle } from "./scene-loader.js";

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

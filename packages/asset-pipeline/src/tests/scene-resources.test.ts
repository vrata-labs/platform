import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sceneResourceCases } from "@vrata/shared-types/testing/scene-resources";
import { isCatalogSceneModel, validateSceneBundlePath } from "../scene-bundle-validator.js";

test("scene resource GLBs: directory import and catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "vrata-resources-"));
  try {
    for (const { name, manifest, model, ok } of sceneResourceCases()) {
      await writeFile(join(root, "scene.json"), JSON.stringify(manifest));
      await writeFile(join(root, "scene.glb"), model);
      const result = await validateSceneBundlePath(root);
      assert.equal(result.ok, ok, `${name}: ${JSON.stringify(result.issues)}`);
      if (!ok) assert.ok(result.issues.some(issue => issue.code === "invalid_scene_resources"), name);
      assert.equal(await isCatalogSceneModel("scene.glb", model, async () => assert.fail(), manifest), ok, name);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

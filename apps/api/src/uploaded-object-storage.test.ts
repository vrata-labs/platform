import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  writeDocumentObject,
  publishSceneBundleFiles} from "./uploaded-object-storage.js";
import type { DocumentUploadStorage } from "./upload-storage-config.js";

type LocalStorage = Extract<DocumentUploadStorage, { type: "local" }>;

const payload = Buffer.from([0, 1, 127, 128, 255]);

async function temporaryDirectory(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "vrata-object-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function localStorage(t: TestContext): Promise<LocalStorage> {
  return { type: "local", provider: "minio-default", root: join(await temporaryDirectory(t), "objects"), publicBaseUrl: "https://assets.example.invalid/uploaded" };
}

function forbidFetch(t: TestContext): void {
  t.mock.method(globalThis, "fetch", () => assert.fail("local storage must not call fetch"));
}

test("scene publication recursively copies files, skips symlinks and overwrites destinations", async (t) => {
  forbidFetch(t);
  const storage = await localStorage(t);
  const source = await temporaryDirectory(t);
  await mkdir(join(source, "nested"));
  await writeFile(join(source, "scene.json"), "{}");
  await writeFile(join(source, "nested", "scene.glb"), payload);
  await symlink(join(source, "scene.json"), join(source, "linked.json"));
  await symlink(join(source, "nested"), join(source, "linked-directory"));
  await writeDocumentObject(storage, "scenes/v1/nested/scene.glb", Buffer.from("old"), "text/plain");
  assert.equal(await publishSceneBundleFiles(storage, source, "scenes/v1"), undefined);
  assert.deepEqual(await readdir(join(storage.root, "scenes/v1")), ["nested", "scene.json"]);
  assert.deepEqual(await readFile(join(storage.root, "scenes/v1/nested/scene.glb")), payload);
  assert.equal(await readFile(join(storage.root, "scenes/v1/scene.json"), "utf8"), "{}");
  assert.deepEqual(await readFile(join(source, "nested/scene.glb")), payload);
});

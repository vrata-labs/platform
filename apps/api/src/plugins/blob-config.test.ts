import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import test from "node:test";
import { createUploadStorageConfig } from "../upload-storage-config.js";
import { documentObjectStores } from "../document-storage.js";
import { roomPluginUploadStorage } from "./blob-config.js";

const minio = { NODE_ENV: "production", MINIO_ROOT_USER: "test-key", MINIO_ROOT_PASSWORD: "test-secret", MINIO_ENDPOINT: "http://minio:9000",
  MINIO_BUCKET: "public-assets", MINIO_PUBLIC_BASE_URL: "https://storage.example.test", ROOM_PLUGIN_BUCKET: "private-plugins" };
test("private bucket selection leaves the public scene storage and documents in the private bucket", t => {
  const old = { ...process.env }; t.after(() => { process.env = old; });
  Object.assign(process.env, minio); delete process.env.DOCUMENT_PROVIDER; delete process.env.SCENE_BUNDLE_PROVIDER;
  const config = createUploadStorageConfig("/runtime/public", () => "https://app.example.test");
  const scene = config.getSceneBundleUploadStorage({} as IncomingMessage);
  assert.equal(scene.type, "s3"); if (scene.type !== "s3") assert.fail();
  assert.equal(scene.bucket, "public-assets");
  const plugins = roomPluginUploadStorage("/runtime/public");
  const documents = documentObjectStores("/runtime/public");
  assert.ok(plugins.type === "s3" && documents.current.type === "s3" && documents.legacy?.type === "s3");
  assert.equal(documents.current.bucket, plugins.bucket);
  assert.equal(documents.legacy.bucket, "public-assets");
});

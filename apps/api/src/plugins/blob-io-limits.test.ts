import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import { MemoryStorage } from "../storage.js";
import type { DocumentUploadStorage } from "../upload-storage-config.js";
import { createRoomPluginBlobStorage } from "./blob-storage.js";
import { createRoomPluginPackageService, deleteRoomWithPluginCleanup, RoomPluginOperationPending } from "./package-service.js";

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
const bytes = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: "atomic", version: "1.0.0",
  displayName: "Atomic", requestedCapabilities: ["status.set"], configSchema: {} }, "export function init() {}").bytes;
const s3: DocumentUploadStorage = { type: "s3", provider: "s3-compatible", endpoint: "https://objects.example.test/",
  region: "test-region", bucket: "private-bucket", accessKeyId: "storage-key", secretAccessKey: "secret-not-in-fingerprint" };

test("aborted PUT may finish later; neither the deadline nor its late completion releases the reservation", { timeout: 15_000 }, async t => {
  const late = deferred();
  const keepAlive = setInterval(() => undefined, 100); t.after(() => clearInterval(keepAlive));
  let aborted = false, calls = 0, completed = false;
  t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    calls++; options.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
    await late.promise; completed = true; return new Response(null, { status: 200 });
  });
  const adapter = createRoomPluginBlobStorage(s3, { requestTimeoutMs: 20 });
  const storage = new MemoryStorage(), scope = { tenantId: "demo-tenant", roomId: "demo-room" };
  const service = createRoomPluginPackageService(storage.roomPlugins, adapter);
  await assert.rejects(service.savePackage(scope, bytes), RoomPluginOperationPending);
  const value = (await storage.roomPlugins.listPackages(scope))[0];
  assert.equal(aborted, true); assert.equal(value.uploadSettled, false);
  await assert.rejects(service.reconcileUpload(scope, value.packageId), { code: "plugin_upload_pending" });
  await assert.rejects(deleteRoomWithPluginCleanup(storage, scope, () => adapter), { code: "plugin_upload_pending" });
  late.resolve(); await delay(20); assert.equal(completed, true);
  assert.equal((await storage.roomPlugins.getPackage(scope, value.packageId))?.uploadSettled, false);
  assert.equal(calls, 1);
  assert.ok(await storage.getRoom(scope.roomId));
});

import assert from "node:assert/strict";
import test from "node:test";
import { RoomPluginBlobWriteUncertain } from "./blob-storage.js";
import { RoomPluginBlobIoError } from "./blob-errors.js";
import { createMemoryRoomPlugins } from "./memory.js";
import { createMixedLibraryFixture } from "./rw-storage-fixture.test-helper.js";
import { RoomFenceCommitUncertain } from "../identity/fence-transaction.js";
import { type RoomPluginUploadTicket } from "./access-contracts.js";
import { pluginHttpFixture } from "./http-test-helper.js";
import { createRoomPluginHttpPackageService } from "./package-http-service.js";

function databaseError(code: string): Error & { code: string } {
  return Object.assign(new Error("injected database transport failure"), { code });
}

function isolatedWriter(threshold: 1 | 2 = 2) {
  const f = pluginHttpFixture();
  const scope = { tenantId: "tenant", roomId: "room" };
  const adapter = createMemoryRoomPlugins(() => scope, {
    minimum: () => 2, pluginSchemaVersion: () => threshold, check: () => undefined, now: Date.now
  });
  const { access } = adapter;
  const service = createRoomPluginHttpPackageService(access, f.deps.getBlobs);
  const author = access.author(f.actor);
  const bytes = createMixedLibraryFixture(scope).byKey.v2RoomChess.artifact.bytes;
  return { ...f, bytes, save: (input: Uint8Array = bytes) => service.savePackage(author, input, 2),
    list: () => adapter.storage.listPackages(scope) };
}

test("isolated v2 writer requires compatible readers and publishes immutable verified bytes once", async () => {
  const blocked = isolatedWriter(1);
  await assert.rejects(blocked.save(), /plugin_invalid_transition/);
  assert.deepEqual(await blocked.list(), []);
  assert.equal(blocked.objects.size, 0);
  const f = isolatedWriter();
  const ready = await f.save();
  assert.equal(ready.state, "ready");
  assert.equal(ready.manifest.schemaVersion, 2);
  assert.deepEqual(f.objects.get(ready.storageKey), f.bytes);
  assert.equal((await f.save()).packageId, ready.packageId);
  // The same valid envelope with different exact bytes is a conflicting release.
  const different = Buffer.concat([f.bytes, Buffer.from("\n")]);
  await assert.rejects(f.save(different), /plugin_version_conflict/);
  assert.deepEqual(await f.list(), [ready]);
  assert.equal(f.calls.filter(call => call === "put").length, 1);
});

test("v2 never publishes after an interrupted PUT or a mismatched stored hash, including on retry", async () => {
  const interrupted = isolatedWriter();
  const put = interrupted.blobs.put;
  interrupted.blobs.put = async (...args) => {
    await put(...args);
    throw new RoomPluginBlobWriteUncertain(new Error("lost acknowledgement"));
  };
  await assert.rejects(interrupted.save(), /plugin_operation_pending/);
  await assert.rejects(interrupted.save(), /plugin_upload_pending/);
  const [unsettled] = await interrupted.list();
  assert.equal(unsettled.state, "reserved");
  assert.equal(unsettled.uploadSettled, false);
  assert.ok(!interrupted.calls.includes("read"));
  assert.ok(!interrupted.calls.includes("delete"));

  const corrupt = isolatedWriter();
  corrupt.blobs.read = async () => Buffer.concat([corrupt.bytes, Buffer.from("\n")]);
  await assert.rejects(corrupt.save(), { code: "artifact_checksum_mismatch" });
  await assert.rejects(corrupt.save(), /plugin_invalid_transition/);
  assert.deepEqual(await corrupt.list(), []);
  assert.equal(corrupt.objects.size, 0);
  assert.equal(corrupt.calls.filter(call => call === "put").length, 1);

  const resumed = isolatedWriter();
  const unavailable = new RoomPluginBlobIoError("read", new Error("temporary read failure"));
  resumed.blobs.read = async () => { throw unavailable; };
  await assert.rejects(resumed.save(), error => error === unavailable);
  assert.ok(!resumed.calls.includes("delete"));
  resumed.blobs.read = async () => Buffer.from("truncated");
  await assert.rejects(resumed.save(), { code: "artifact_checksum_mismatch" });
  assert.equal(resumed.objects.size, 0);

  const raced = isolatedWriter();
  const read = raced.blobs.read;
  raced.blobs.read = async () => {
    raced.blobs.read = read;
    assert.equal((await raced.save()).state, "ready");
    return Buffer.from("truncated");
  };
  await assert.rejects(raced.save(), { code: "artifact_checksum_mismatch" });
  assert.equal((await raced.save()).state, "ready");
  assert.ok(!raced.calls.includes("delete"));
});
function trackTerminalSettlement(f: ReturnType<typeof pluginHttpFixture>, outcome: "acked" | "rejected",
  operation: typeof f.access.continuation.settleUpload): void {
  const reserve = f.author.reservePackage;
  let originalTicket: RoomPluginUploadTicket | undefined;
  f.author.reservePackage = async (...args) => { originalTicket = await reserve(...args); return originalTicket; };
  f.access.continuation.settleUpload = async (ticket, actualOutcome) => {
    assert.strictEqual(ticket, originalTicket, "each settlement attempt must use the original opaque ticket");
    assert.equal(actualOutcome, outcome, "a terminal writer outcome must never change between attempts");
    return operation(ticket, actualOutcome);
  };
}

test("lost settlement COMMIT acknowledgements replay the original ACK idempotently and preserve concurrent ready publication", async () => {
  const f = pluginHttpFixture(), settle = f.access.continuation.settleUpload;
  let attempts = 0;
  trackTerminalSettlement(f, "acked", async (ticket, outcome) => {
    attempts++;
    const result = await settle(ticket, outcome);
    if (attempts === 1) f.value.state = "ready";
    if (attempts < 3) throw new RoomFenceCommitUncertain(databaseError("ECONNRESET"));
    assert.equal(result, null); return result;
  });
  const result = await createRoomPluginHttpPackageService(f.access, f.deps.getBlobs).savePackage(f.author, f.bytes);
  assert.equal(attempts, 3); assert.equal(result.state, "ready"); assert.equal(f.value.uploadSettled, true);
  assert.deepEqual(f.calls, ["authorize", "config", "reserve", "put", "settle-acked", "settle-acked", "settle-acked", "publish"]);
  assert.equal(f.calls.includes("abandon"), false); assert.equal(f.calls.includes("delete"), false);
  assert.deepEqual(f.objects.get(f.value.storageKey), f.bytes);
});

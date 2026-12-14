import assert from "node:assert/strict";
import test from "node:test";
import { RoomFenceCommitUncertain } from "../identity/fence-transaction.js";
import { type RoomPluginUploadTicket } from "./access-contracts.js";
import { pluginHttpFixture } from "./http-test-helper.js";
import { createRoomPluginHttpPackageService } from "./package-http-service.js";

function databaseError(code: string): Error & { code: string } {
  return Object.assign(new Error("injected database transport failure"), { code });
}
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

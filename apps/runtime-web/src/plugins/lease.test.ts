import test from "node:test";
import assert from "node:assert/strict";
import { RoomPluginBindingLease } from "./lease.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath } from "./runtime-dto.js";

const raw = { bindingId: "11111111-1111-4111-8111-111111111111", packageId: "22222222-2222-4222-8222-222222222222",
  pluginId: "external.status", version: "1.0.0", artifactSha256: "a".repeat(64), enabled: true, generation: 1, bindingRevision: 1,
  config: {}, approvedCapabilities: ["status.set"], contentUrl: roomPluginContentPath("room", "22222222-2222-4222-8222-222222222222") };
const snapshot = (revision = 1, bindings = [raw]) => parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 1,
  sdkApiVersion: 1, revision, leaseExpiresAtMs: Number.MAX_SAFE_INTEGER, bindings }), "room");
const identity = snapshot().bindings[0];
const proof = (deadlineMs = 900_000) => ({ token: "native-proof", deadlineMs });

test("a renewal in flight cannot extend a lease issued with the old token's bound", () => {
  let now = 0; const lease = new RoomPluginBindingLease(() => now); const old = lease.beginRequest(proof(1000))!;
  now = 900; assert.ok(lease.accept(old, snapshot())); const oldPermit = lease.permit(identity)!;
  const renewed = lease.beginRequest(proof(900_000))!; assert.ok(lease.accept(renewed, snapshot()));
  now = 1000; assert.equal(lease.isCurrent(oldPermit), false); assert.ok(lease.permit(identity));
});
test("a fresh bounded revalidation can resume after expiry without reviving older effect permits", () => {
  let now = 0; const lease = new RoomPluginBindingLease(() => now); assert.ok(lease.accept(lease.beginRequest(proof())!, snapshot()));
  const oldPermit = lease.permit(identity)!;
  now = 4000; const fresh = lease.beginRequest(proof())!;
  now = 6000; assert.equal(lease.isCurrent(oldPermit), false); assert.ok(lease.accept(fresh, snapshot()));
  assert.equal(lease.permit(identity)!.deadlineMs, 9000); assert.equal(lease.isCurrent(oldPermit), false);
});
test("expired permits never revive after a shorter intervening lease and fresh revalidation", () => {
  let now = 0; const lease = new RoomPluginBindingLease(() => now); assert.ok(lease.accept(lease.beginRequest(proof())!, snapshot()));
  const permit = lease.permit(identity)!;
  now = 100; assert.ok(lease.accept(lease.beginRequest(proof(3000))!, snapshot()));
  now = 3500; assert.ok(lease.accept(lease.beginRequest(proof())!, snapshot()));
  assert.equal(lease.isCurrent(permit), false); assert.ok(lease.permit(identity));
});

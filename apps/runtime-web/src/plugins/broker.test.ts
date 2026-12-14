import test from "node:test";
import assert from "node:assert/strict";
import type { RoomPluginResponse } from "@vrata/room-plugin-sdk";
import { createRoomPluginBroker, type RoomPluginSeatingPort } from "./broker.js";
import { RoomPluginBindingLease } from "./lease.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, type RoomPluginRuntimeBinding } from "./runtime-dto.js";

const makeBinding = (): RoomPluginRuntimeBinding => parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 1, sdkApiVersion: 1, revision: 1, leaseExpiresAtMs: 1,
  bindings: [{ bindingId: "11111111-1111-4111-8111-111111111111", packageId: "22222222-2222-4222-8222-222222222222", pluginId: "external.status", version: "1.0.0",
    artifactSha256: "a".repeat(64), enabled: true, generation: 1, bindingRevision: 1, config: {}, approvedCapabilities: ["status.set", "seating.claimSelfOnEntry"],
    contentUrl: roomPluginContentPath("room", "22222222-2222-4222-8222-222222222222") }] }), "room").bindings[0];
const request = (id = "1", text = "<b>literal</b>") => ({ sdkApiVersion: 1, requestId: id, operation: "status.set", payload: { text } } as const);
function fixture(seating?: RoomPluginSeatingPort) {
  let now = 0, available = true, tokenDeadline = 900_000;
  const binding = makeBinding(); let current: RoomPluginRuntimeBinding | null = binding;
  const lease = new RoomPluginBindingLease(() => now), effects: string[] = [], abort = new AbortController();
  const proof = () => now < tokenDeadline ? { token: "native-private-proof", deadlineMs: tokenDeadline } : null;
  assert.ok(lease.accept(lease.beginRequest(proof()!)!, { schemaVersion: 1, sdkApiVersion: 1, revision: 1, leaseExpiresAtMs: 1, bindings: [binding] }));
  const dispatch = createRoomPluginBroker({ binding, currentBinding: () => current, available: () => available, proof, lease, clock: () => now,
    status: text => effects.push(text), seating });
  // Status and denials are synchronous; only correlated seat claims wait for the server.
  const broker = (...args: Parameters<typeof dispatch>) => {
    const value = dispatch(...args); assert.equal(value instanceof Promise, false); return value as RoomPluginResponse;
  };
  return { broker, dispatch, lease, effects, abort, binding, setTime(value: number) { now = value; }, setCurrent(value: RoomPluginRuntimeBinding | null) { current = value; },
    offline() { available = false; }, expireToken() { tokenDeadline = now; } };
}
test("a reappearing tuple cannot authorize an old instance with a different config", () => {
  const h = fixture(); h.lease.resetSession();
  const changed = { ...h.binding, config: { changed: true } }; h.setCurrent(changed);
  assert.ok(h.lease.accept(h.lease.beginRequest({ token: "native-private-proof", deadlineMs: 900_000 })!,
    { schemaVersion: 1, sdkApiVersion: 1, revision: 2, leaseExpiresAtMs: 1, bindings: [changed] }));
  assert.equal(h.broker(request(), h.abort.signal).ok, false); assert.deepEqual(h.effects, []);
});
test("an expired action cannot commit under a freshly renewed binding lease", () => {
  const h = fixture(); assert.equal(h.broker(request(), h.abort.signal, () => false).ok, false);
  assert.deepEqual(h.effects, []);
});

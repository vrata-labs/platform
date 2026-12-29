import test from "node:test";
import assert from "node:assert/strict";
import { ROOM_PLUGIN_LIMITS, selectRoomPluginV2Capabilities, type RoomPluginResponse } from "@vrata/room-plugin-sdk";
import { validateSandboxRequest, type UiRequest } from "./ui-protocol.js";
import { createRoomPluginBroker, type RoomPluginSeatingPort } from "./broker.js";
import { RoomPluginBindingLease } from "./lease.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, localOfferings, type RoomPluginRuntimeBinding } from "./runtime-dto.js";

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

test("scene renewal ignores JSON order but rejects reassignment within a generation", () => {
  const { enabled, contentUrl, ...identity } = makeBinding();
  const lease = new RoomPluginBindingLease(() => 0);
  const pick = { logicalName: "choose", hostResource: "node:part", capability: "input.scene", access: "read", protocolVersion: 1 };
  const show = { ...pick, logicalName: "show", capability: "view.scene", access: "write", property: "visibility" };
  const renew = (resources: unknown[]) => {
    const snapshot = parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 2, sdkApiVersion: 2, revision: 1,
      leaseExpiresAtMs: 5001, bindings: [{ ...identity, available: enabled, schemaVersion: 2, approvedCapabilities: [],
        contentUrl: `${contentUrl}?schemaVersion=2&bindingId=${identity.bindingId}&generation=1`,
        clientSha256: "a".repeat(64), clientPartSha256: "b".repeat(64),
        scene: { manifestSha256: "c".repeat(64), assetSha256: "d".repeat(64), resources } }] }), "room");
    return lease.accept(lease.beginRequest({ token: "test", deadlineMs: 10000 })!, { ...snapshot, serverTimeUpperMs: 1 });
  };
  assert.ok(renew([pick, show]));
  assert.ok(renew([Object.fromEntries(Object.entries(show).reverse()), pick]));
  assert.equal(renew([pick, { ...show, hostResource: "node:other" }]), false);
});

test("v2 validates the whole panel before rendering, checks named grants and bounds updates per instance", () => {
  const binding: RoomPluginRuntimeBinding = { ...makeBinding(), approvedCapabilities: [],
    client: { clientSha256: "a".repeat(64), clientPartSha256: "b".repeat(64), ui: ["view.ui", "input.ui"] } };
  const selection = selectRoomPluginV2Capabilities([
    { name: "tools", capability: "view.ui", version: 1, access: "write", required: true },
    { name: "edit", capability: "input.ui", version: 1, access: "read", required: true }
  ], localOfferings(binding));
  let now = 100.1, renders = 0;
  const lease = new RoomPluginBindingLease(() => now), proof = () => ({ token: "test", deadlineMs: 10000 });
  assert.ok(lease.accept(lease.beginRequest(proof())!, { schemaVersion: 2, sdkApiVersion: 2, revision: 1,
    serverTimeUpperMs: 1, leaseExpiresAtMs: 5001, bindings: [binding] }));
  const broker = createRoomPluginBroker({ binding, currentBinding: () => binding, available: () => true, lease, proof,
    clock: () => now, status: assert.fail, ui: { selection, view: { activate() {}, setButtonsPaused() {},
      series: assert.fail, publicSource: assert.fail, set() { renders++; }, focus: assert.fail } } });
  const signal = new AbortController().signal;
  const item = { kind: "number", name: "speed", input: "edit", label: "Speed", min: 0, max: 10, value: 5 } as const;
  const set = (panel = "tools", input = "edit"): UiRequest => ({ sdkApiVersion: 2, requestId: "1", operation: "ui.set",
    payload: { panel, controls: [{ ...item, input }] } });
  for (const controls of [[item, item], [{ ...item, value: "5" }], [{ ...item, value: 11 }], [{ ...item, max: Infinity }],
    [{ ...item, html: "<b>" }], [{ kind: "select", name: "mode", input: "edit", label: "Mode", options: ["a"], value: "b" }]]) {
    assert.throws(() => validateSandboxRequest({ ...set(), payload: { panel: "tools", controls } }));
  }
  for (const invalid of [set("other"), set("tools", "other"), { sdkApiVersion: 2, requestId: "2", operation: "ui.focus",
    payload: { panel: "tools", name: "speed", token: "old" } } as const]) {
    assert.deepEqual(broker(invalid, signal), { sdkApiVersion: 1, requestId: invalid.requestId, ok: false, error: "capability-denied" });
  }
  assert.equal(renders, 0);
  now = 1100.1;
  for (let i = 0; i < ROOM_PLUGIN_LIMITS.requestsPerSecond; i++) broker(set(), signal);
  assert.deepEqual(broker(set(), signal), { sdkApiVersion: 1, requestId: "1", ok: false, error: "quota-exceeded" });
  now = 5100.1;
  assert.deepEqual(broker(set(), signal), { sdkApiVersion: 1, requestId: "1", ok: false, error: "lease-expired" });
  assert.equal(renders, ROOM_PLUGIN_LIMITS.requestsPerSecond);
});

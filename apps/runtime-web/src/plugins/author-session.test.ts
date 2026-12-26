import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { RoomPluginManifest } from "@vrata/room-plugin-sdk";
import { RoomPluginAuthorError, type RoomPluginAuthorLibrary, type RoomPluginAuthorPackage } from "./author-http.js";
import { RoomPluginAuthorSession, type RoomPluginAuthorContext, type RoomPluginAuthorState } from "./author-session.js";

const manifest: RoomPluginManifest = { schemaVersion: 1, sdkApiVersion: 1, id: "external.session", version: "1.0.0", displayName: "Session",
  requestedCapabilities: ["status.set"], configSchema: {}, entrySha256: "e".repeat(64) };
const value: RoomPluginAuthorPackage = { packageId: "00000000-0000-4000-8000-000000000001", pluginId: manifest.id, version: "1.0.0",
  artifactSha256: "a".repeat(64), byteLength: 1, manifest, state: "ready", uploadSettled: true };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function harness() {
  const context: RoomPluginAuthorContext = { eligible: true, online: true };
  const calls: string[] = [], states: RoomPluginAuthorState[] = [];
  let library: RoomPluginAuthorLibrary = { revision: 1, packages: [value], bindings: [] };
  let pendingLibrary: ReturnType<typeof deferred<RoomPluginAuthorLibrary>> | null = null;
  let pendingWrite: ReturnType<typeof deferred<number>> | null = null;
  let libraryError: Error | null = null, changed = 0, now = 0;
  const http = {
    async library() { calls.push("library"); if (libraryError) throw libraryError; return pendingLibrary ? pendingLibrary.promise : library; },
    async upload() { calls.push("upload"); if (pendingWrite) await pendingWrite.promise; },
    async bind(pluginId: string, revision: number) { calls.push(`bind:${pluginId}:${revision}`); return pendingWrite ? pendingWrite.promise : revision + 1; },
    async unbind() { calls.push("unbind"); return 0; },
    async remove() { calls.push("remove"); }
  };
  const session = new RoomPluginAuthorSession({ http: http as never, context: () => context, clock: () => now,
    render: state => states.push(state), changed: () => { changed++; } });
  return { session, context, calls, states, get changed() { return changed; }, advance(ms: number) { now += ms; },
    set library(next: RoomPluginAuthorLibrary) { library = next; },
    holdLibrary() { pendingLibrary = deferred(); return pendingLibrary; }, releaseLibrary() { pendingLibrary = null; },
    holdWrite() { pendingWrite = deferred(); return pendingWrite; }, failLibrary(error: Error | null) { libraryError = error; } };
}
const enable = { type: "enable" as const, pluginId: value.pluginId, packageId: value.packageId, approved: ["status.set" as const], config: {} };

test("room support recovers at the same revision without queuing a read per hint", async () => {
  const h = harness();
  const local = { roles: ["host"], targets: [], scene: null, policyFingerprint: "a".repeat(64) };
  const room: RoomPluginAuthorPackage = { ...value, manifest: { schemaVersion: 2, sdkApiVersion: 2,
    id: value.pluginId, version: value.version, displayName: "Room", configSchema: {},
    clientSha256: "b".repeat(64), roomSha256: "c".repeat(64) } };
  const library = { revision: 1, packages: [room], bindings: [], local };
  h.library = library;
  h.session.sync(); await delay(0);
  for (const [index, hint] of [1, 1, 2].entries()) {
    const failed = h.holdLibrary();
    h.advance(index === 0 ? 5000 : 3800);
    h.session.observeRevision(1);
    assert.equal(h.calls.length, index + 2);
    h.advance(1000); h.session.observeRevision(hint);
    h.advance(200); failed.reject(new Error("unavailable"));
    await delay(0);
    assert.equal(h.calls.length, index + 2, "a hint during a failed retry must respect the retry interval");
  }
  h.advance(3799); h.session.observeRevision(1);
  assert.equal(h.calls.length, 4);
  const read = h.holdLibrary();
  h.advance(1);
  for (let i = 0; i < 120; i++) h.session.observeRevision(1);
  const roomPolicyFingerprint = "d".repeat(64);
  read.resolve({ ...library, local: { ...local, roomPolicyFingerprint } });
  await delay(0);
  assert.equal(h.session.state().library?.local?.roomPolicyFingerprint, roomPolicyFingerprint);
  h.advance(10000); h.session.observeRevision(1);
  assert.equal(h.calls.length, 5);
});

test("offline freezes writes; returning online re-reads before any new write", async () => {
  const h = harness(); h.session.sync(); await delay(1);
  h.context.online = false; h.session.sync();
  assert.equal(h.session.state().frozen, true); assert.match(h.session.state().message!.text, /^Offline:/);
  await h.session.apply(enable); await h.session.upload(new Uint8Array([1])); assert.deepEqual(h.calls, ["library"]);
  h.context.online = true; h.session.sync(); await delay(1);
  assert.deepEqual(h.calls, ["library", "library"]); assert.equal(h.session.state().frozen, false); assert.equal(h.session.state().message, null);
});

test("reconnect rechecks consent even if a failed offline write replaced the offline message", async () => {
  const h = harness(); h.session.sync(); await delay(1);
  const write = h.holdWrite(), pending = h.session.apply(enable);
  h.context.online = false; h.session.sync();
  write.reject(new Error("offline")); await pending;
  const read = h.holdLibrary();
  h.context.online = true; h.session.sync();
  assert.deepEqual(h.calls, ["library", "bind:external.session:1", "library"]);
  assert.equal(h.session.state().frozen, true);
  read.resolve({ revision: 1, packages: [value], bindings: [] });
  await delay(1);
  assert.equal(h.session.state().frozen, false);
});

test("a delayed revision hint cannot erase a write conflict before the mandatory refresh", async () => {
  const h = harness(); h.session.sync(); await delay(0);
  const stale = h.holdLibrary();
  h.session.observeRevision(2);
  const write = h.holdWrite(), pending = h.session.apply(enable);
  write.reject(new RoomPluginAuthorError("conflict"));
  await pending;
  const current = h.holdLibrary();
  stale.resolve({ revision: 2, packages: [], bindings: [] });
  await delay(0);
  assert.deepEqual(h.calls, ["library", "library", "bind:external.session:1", "library"]);
  assert.equal(h.session.state().library?.revision, 1);
  assert.equal(h.session.state().frozen, true);
  current.resolve({ revision: 2, packages: [value], bindings: [] });
  await delay(0);
  assert.equal(h.session.state().library?.revision, 2);
  assert.equal(h.session.state().frozen, false);
  assert.match(h.session.state().message!.text, /changed meanwhile/);
});

test("consent remains frozen until a library read started after the write returns", async () => {
  const h = harness(); h.session.sync(); await delay(1);
  const stale = h.holdLibrary();
  h.session.refresh();
  await h.session.apply(enable);
  assert.equal(h.session.state().frozen, true);
  const current = h.holdLibrary();
  stale.resolve({ revision: 1, packages: [value], bindings: [] });
  await delay(1);
  assert.equal(h.session.state().frozen, true);
  await h.session.apply(enable);
  assert.equal(h.changed, 1);
  current.resolve({ revision: 2, packages: [value], bindings: [] });
  await delay(1);
  assert.equal(h.session.state().frozen, false);
  assert.equal(h.session.state().library?.revision, 2);
});

test("stale library reads never overwrite a newer read and hiding discards a late write result", async () => {
  const h = harness(); const slow = h.holdLibrary(); h.session.sync(); await delay(1);
  h.releaseLibrary(); h.library = { revision: 9, packages: [value], bindings: [] };
  h.session.observeRevision(9); await delay(1);
  assert.equal(h.calls.length, 1, "a read in flight coalesces the hint");
  slow.resolve({ revision: 8, packages: [], bindings: [] }); await delay(5);
  assert.equal(h.session.state().library?.revision, 9, "the queued newer read wins");
  const write = h.holdWrite(); const pending = h.session.apply(enable); await delay(1);
  h.context.eligible = false; h.session.sync(); write.resolve(10); await pending;
  assert.equal(h.session.state().phase, "hidden"); assert.equal(h.session.state().library, null); assert.equal(h.changed, 0);
});

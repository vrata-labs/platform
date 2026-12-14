import test from "node:test";
import assert from "node:assert/strict";

import type { Storage } from "./storage.js";
import type { XrTelemetryRecord } from "./xr-telemetry-buffer.js";
import {
  createXrTelemetryService, type XrTelemetryScheduler
} from "./xr-telemetry-service.js";

type Commit = (record: XrTelemetryRecord, persist: boolean) => Promise<void>;
interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void }

function record(overrides: Partial<XrTelemetryRecord> = {}): XrTelemetryRecord {
  return {
    roomId: "payload-room", participantId: "payload-participant",
    updatedAt: "2026-09-01T00:00:00.000Z", currentSeatId: null, ...overrides
  };
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function flush(): Promise<void> { return new Promise((resolve) => setImmediate(resolve)); }

function service(scheduler?: XrTelemetryScheduler) {
  const storage: Pick<Storage, "addXrTelemetry" | "getXrTelemetry"> = {
    async addXrTelemetry() { throw new Error("fenced telemetry must not use global storage"); },
    async getXrTelemetry() { return []; }
  };
  return createXrTelemetryService(Promise.resolve(storage), scheduler);
}

function gate() {
  const calls: Array<{ record: XrTelemetryRecord; persist: boolean; done: Deferred<void> }> = [];
  const commit: Commit = (committed, persist) => {
    const done = deferred<void>();
    calls.push({ record: committed, persist, done });
    return done.promise;
  };
  async function drain() {
    await flush();
    for (let index = 0; index < calls.length; index += 1) { calls[index].done.resolve(); await flush(); }
  }
  return { calls, commit, drain };
}

test("admitted payloads and callback-mutated commit records cannot change the live map", async () => {
  const telemetry = service();
  const fence = gate();
  const blocker = telemetry.upsertXrTelemetryWithFence("room", "p", record({ kind: "seat" }), fence.commit);
  const original = () => record({ kind: "input", updatedAt: "2026-09-02T00:00:00.000Z", xrRawInputs: [{ index: 0, axes: [1] }] });
  const payload = original();
  const queued = telemetry.upsertXrTelemetryWithFence("room", "p", payload, async (committed, persist) => {
    assert.equal(persist, true);
    assert.deepEqual(committed, { ...original(), roomId: "room", participantId: "p" });
    committed.xrRawInputs![0].axes![0] = 99;
    committed.kind = "mutated";
  });
  payload.xrRawInputs![0].axes![0] = 2;
  payload.kind = "changed";
  await fence.drain();
  await Promise.all([blocker, queued]);
  payload.xrRawInputs![0].axes![0] = 3;
  const [latest] = await telemetry.listXrTelemetry("room");
  const newest = latest.history[latest.history.length - 1];
  assert.deepEqual([latest.roomId, latest.kind, latest.xrRawInputs![0].axes![0]], ["room", "input", 1]);
  assert.deepEqual([newest.kind, newest.xrRawInputs![0].axes![0]], ["input", 1]);
});

test("a rejected commit or a queued expired proof releases its room turn and service slot", async () => {
  const telemetry = service(); const fence = gate(); const clock = { now: 0 };
  class GuardExpired extends Error {}
  const guarded: Commit = async (committed, persist) => {
    if (clock.now >= 50) throw new GuardExpired();
    await fence.commit(committed, persist);
  };
  const upsert = (roomId: string, participantId: string, kind: string, commit: Commit = fence.commit) =>
    telemetry.upsertXrTelemetryWithFence(roomId, participantId, record({ kind }), commit);
  const failing = upsert("r1", "a", "fail"), other = upsert("r2", "a", "other");
  const expired = upsert("r1", "b", "expired", guarded), waiting = upsert("r3", "a", "waiting");
  const denied = assert.rejects(expired, GuardExpired);
  await flush(); assert.deepEqual(fence.calls.map(call => call.record.kind), ["fail", "other"]);
  clock.now = 100;
  const failure = new Error("fence denied"); fence.calls[0].done.reject(failure);
  await assert.rejects(failing, value => value === failure); await flush();
  assert.deepEqual(fence.calls.map(call => call.record.kind), ["fail", "other", "waiting"]);
  fence.calls[1].done.resolve(); await other; await denied;
  assert.equal(fence.calls.length, 3); assert.deepEqual(await telemetry.listXrTelemetry("r1"), []);
  const after = upsert("r1", "a", "after"); await flush();
  assert.deepEqual(fence.calls.map(call => call.record.kind), ["fail", "other", "waiting", "after"]);
  await fence.drain(); await Promise.all([waiting, after]);
  assert.deepEqual((await telemetry.listXrTelemetry("r1")).map(entry => [entry.participantId, entry.kind]), [["a", "after"]]);
});

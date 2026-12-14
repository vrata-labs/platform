import test from "node:test";
import assert from "node:assert/strict";

import type { Storage, XrTelemetryEventRecord } from "./storage.js";
import type { XrTelemetryRecord } from "./xr-telemetry-buffer.js";
import { createXrTelemetryService } from "./xr-telemetry-service.js";

type TelemetryStorage = Pick<Storage, "addXrTelemetry" | "getXrTelemetry">;

function record(overrides: Partial<XrTelemetryRecord> = {}): XrTelemetryRecord {
  return {
    roomId: "payload-room", participantId: "payload-participant",
    updatedAt: "2026-09-01T00:00:00.000Z", currentSeatId: null, ...overrides
  };
}

function fixture(entries: XrTelemetryEventRecord[] = []) {
  const reads: string[] = [];
  const writes: Array<{ roomId: string; participantId: string; payload: Record<string, unknown> }> = [];
  const storage: TelemetryStorage = {
    async addXrTelemetry(roomId, participantId, payload) { writes.push({ roomId, participantId, payload }); },
    async getXrTelemetry(roomId) { reads.push(roomId); return entries; }
  };
  return { storage, reads, writes, ...createXrTelemetryService(Promise.resolve(storage)) };
}

test("live state is isolated between rooms and between service instances", async () => {
  const backing = fixture();
  const first = createXrTelemetryService(Promise.resolve(backing.storage));
  const second = createXrTelemetryService(Promise.resolve(backing.storage));
  await first.upsertXrTelemetry("room-a", "p", record());
  await first.upsertXrTelemetry("room-b", "other", record());
  assert.deepEqual((await first.listXrTelemetry("room-a")).map((entry) => entry.participantId), ["p"]);
  assert.deepEqual((await first.listXrTelemetry("room-b")).map((entry) => entry.participantId), ["other"]);
  assert.deepEqual(await second.listXrTelemetry("room-a"), []);
});

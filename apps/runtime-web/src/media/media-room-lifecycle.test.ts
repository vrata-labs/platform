import assert from "node:assert/strict";
import test from "node:test";
import type { MediaObjectInstance } from "@vrata/shared-types";

import { createDeferredMediaStopQueue, planMediaRoomIdleAction } from "./media-room-lifecycle.js";

test("consumer removal preserves joined audio, passive ownership, and a replacement consumer", () => {
  const remainingOwners = [
    { audioSessionJoined: true, hasPhysicalConsumer: false, passiveMediaRequired: false },
    { audioSessionJoined: false, hasPhysicalConsumer: false, passiveMediaRequired: true },
    { audioSessionJoined: false, hasPhysicalConsumer: true, passiveMediaRequired: false }
  ];
  for (const remaining of remainingOwners) {
    assert.equal(planMediaRoomIdleAction({ roomIsCurrent: true, ...remaining }), "keep-room");
  }
});

function stopQueueFixture() {
  const state = { session: "admission" as string | null, connection: "socket-1", connected: true, authority: true, revisionSupported: true };
  const active: MediaObjectInstance = { objectId: "share-1", surfaceId: "surface-1", ownerParticipantId: "self",
    type: "screen-share", status: "active", roomId: "room", revision: 1, state: {}, createdAtMs: 0, updatedAtMs: 0 };
  const timers: (() => void)[] = [], sent: [string, string, number | undefined][] = [];
  const hooks = { activeObject: () => active as MediaObjectInstance | null, send: async (): Promise<"done" | "retry"> => "done" };
  const queue = createDeferredMediaStopQueue({
    session: () => state.session, connection: () => state.connection, connected: () => state.connected, participantId: () => "self",
    activeObject: surfaceId => { assert.equal(surfaceId, "surface-1"); return hooks.activeObject(); },
    hasStopAuthority: () => state.authority, revisionSupported: () => state.revisionSupported,
    send: (object, surface, revision) => { sent.push([object, surface, revision]); return hooks.send(); },
    scheduleRetry: callback => { timers.push(callback); }
  });
  queue.enqueue(active.objectId, active.surfaceId);
  return { state, active, timers, sent, hooks, queue };
}

test("deferred media stop waits for room-state reconnect and deduplicates concurrent flushes", async () => {
  const f = stopQueueFixture();
  let releaseSend!: () => void;
  const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
  f.hooks.send = async () => { await sendGate; return "done"; };
  f.state.connected = false;
  await f.queue.flush();
  assert.equal(f.queue.size(), 1);
  f.state.connected = true;
  f.state.revisionSupported = false;
  const first = f.queue.flush(), concurrent = f.queue.flush();
  releaseSend();
  await Promise.all([first, concurrent]);
  assert.deepEqual(f.sent, [["share-1", "surface-1", undefined]]);
  assert.equal(f.queue.size(), 0);
});

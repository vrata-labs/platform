import test from "node:test";
import assert from "node:assert/strict";

import {
  connectRoomState} from "./room-state-client.js";

test("identity close is delivered before reconnect handling without exposing arbitrary server text", t => {
  let close!: (event: { code: number; reason: string }) => void;
  class FakeSocket {
    addEventListener(type: string, listener: typeof close) { if (type === "close") close = listener; }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const events: string[] = [];
  connectRoomState("ws://room.test", "room", "self", {
    onRoomState() {}, onError() {}, onIdentityRequired: reason => events.push(reason), onClose: () => events.push("close")
  });
  close({ code: 4406, reason: "identity_upgrade_required" });
  assert.deepEqual(events, ["identity_upgrade_required", "close"]);
  events.length = 0;
  close({ code: 4409, reason: "sensitive arbitrary reason" });
  assert.deepEqual(events, ["close"]);
});

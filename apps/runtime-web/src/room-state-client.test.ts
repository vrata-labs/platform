import test from "node:test";
import assert from "node:assert/strict";

import {
  connectRoomState} from "./room-state-client.js";

test("shared: room socket demultiplexes plugin replies and stops delivery on abort or close", t => {
  const sent: string[] = [];
  class Socket extends EventTarget {
    OPEN = 1; readyState = 1;
    send(data: string) { sent.push(data); }
    close() { this.readyState = 3; }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const client = connectRoomState("ws://room.test", "room", "self", { onRoomState() { assert.fail(); }, onError() { assert.fail(); } });
  const abort = new AbortController();
  const seen: unknown[] = [];
  client.plugins!.listen(frame => seen.push(frame.status), abort.signal);
  assert.ok(client.plugins!.send({ kind: "hello" }));
  assert.deepEqual(JSON.parse(sent[0]), { type: "room_plugin", version: 1, kind: "hello" });
  const reply = () => client.socket.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ type: "room_plugin", version: 1, status: "ready" })
  }));
  reply();
  abort.abort();
  reply();
  client.close();
  assert.equal(client.plugins!.send({ kind: "hello" }), false);
  assert.deepEqual(seen, ["ready"]);
});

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

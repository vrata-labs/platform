import test from "node:test";
import assert from "node:assert/strict";

import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import { AnimationClip, Group, VectorKeyframeTrack } from "three";
import { PluginSceneAdapter } from "./plugins/scene-adapter.js";
import { connectRoomState } from "./room-state-client.js";

test("room clock rejects stale probes and browser stalls, recovers from timeout and resyncs on drift and reconnect", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let mono = 700;
  const period = ROOM_PLUGIN_LIMITS.bindingLeaseMs;
  const tick = (ms: number) => { mono += ms; t.mock.timers.tick(ms); };
  t.mock.method(performance, "now", () => mono);
  const wall = t.mock.method(Date, "now", () => 99_000_000);
  class Socket extends EventTarget {
    OPEN = 1; readyState = 1;
    count = 0;
    send(data: string) { assert.deepEqual(JSON.parse(data), { type: "room_clock", probeId: ++this.count }); }
    close() { this.readyState = 3; }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const join = () => {
    const client = connectRoomState("ws://room.test", "room", "self", {
      onRoomState() {}, onError(error) { throw error; }
    });
    client.socket.dispatchEvent(new Event("open"));
    const socket = client.socket as unknown as Socket;
    const clock = client.clock!;
    assert.equal(socket.count, 0);
    const release = clock.acquire();
    assert.equal(socket.count, 1);
    const reply = (data: object) => socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
    const sync = (offset: number, stall = 0) => {
      for (const extra of [stall, 0, 0]) {
        const receivedAtMs = mono + offset + 20;
        tick(140 + extra); // 20 each way, 100 in the server queue
        reply({ type: "room_clock", probeId: socket.count, receivedAtMs, serverTimeMs: receivedAtMs + 100 });
      }
      assert.equal(clock.now(), mono + offset);
    };
    return { client, socket, reply, sync, clock, release };
  };
  const first = join();
  first.reply({ type: "room_clock", probeId: 1, receivedAtMs: 100, serverTimeMs: 99 });
  assert.equal(first.socket.count, 2);
  tick(period / 5);
  first.reply({ type: "room_clock", probeId: 2, receivedAtMs: 100, serverTimeMs: 100 });
  assert.equal(first.socket.count, 3);
  assert.equal(first.clock.now(), undefined);
  first.sync(10_000, 400);
  wall.mock.mockImplementation(() => 1);
  tick(period / 5);
  assert.equal(first.clock.now(), mono + 10_000);
  first.reply({ type: "room_state", room: { roomId: "room", participants: [] }, serverTimeMs: mono + 10_500 });
  assert.equal(first.socket.count, 6);
  first.sync(10_500);
  const releaseOther = first.clock.acquire();
  first.release();
  tick(period);
  // The return path becomes 80 ms longer than the outbound path.
  for (let i = 0; i < 3; i++) {
    const receivedAtMs = mono + 10_500 + 10;
    tick(99);
    const before = first.clock.now()!;
    tick(1);
    first.reply({ type: "room_clock", probeId: first.socket.count, receivedAtMs, serverTimeMs: receivedAtMs });
    assert.ok(first.clock.now()! >= before);
  }
  tick(50);
  assert.equal(first.clock.now(), mono + 10_460);
  releaseOther();
  tick(period);
  assert.equal(first.socket.count, 11);
  assert.equal(first.clock.now(), undefined);
  first.clock.acquire();
  first.sync(1000); // A new playback must not inherit the previous time floor.
  first.client.close();
  const second = join();
  const node = new Group();
  node.name = "Part";
  const pin = { manifestSha256: "a".repeat(64), assetSha256: "b".repeat(64) };
  const adapter = new PluginSceneAdapter(node, [{ id: "part", node: node.name, clip: "move", actions: [],
    properties: { clip: "s" } }], [new AnimationClip("move", 1, [
    new VectorKeyframeTrack("Part.position", [0, 1], [0, 0, 0, 1, 0, 0])
  ])], pin);
  let discarded = 0;
  const owner = adapter.bind({ ...pin, resources: [{ logicalName: "move", capability: "view.scene", access: "write",
    hostResource: "node:part", property: "clip", protocolVersion: 1 }] }, new AbortController().signal,
    () => true, assert.fail, () => discarded++);
  owner.activate();
  const pause = { name: "move", property: "clip", value: { anchorServerTimeMs: 0, positionMs: 500, speed: 0 } } as const;
  assert.equal(owner.set(pause), true);
  const drawn = owner.whenDrawn();
  adapter.draw(second.clock);
  for (let i = 0; i < 5; i++) tick(period / 5);
  assert.equal(second.clock.now(), null);
  assert.equal(second.socket.count, 5);
  tick(period / 5);
  assert.equal(second.clock.now(), undefined);
  second.sync(40_000);
  // No animation frame between failure and recovery.
  adapter.draw(second.clock);
  assert.equal(await drawn, false);
  assert.equal(discarded, 1);
  assert.equal(node.position.x, 0);
  assert.equal(owner.set(pause), true);
  adapter.draw(second.clock);
  assert.equal(owner.whenDrawn(), true);
  assert.equal(node.position.x, 0.5);
  adapter.dispose();
  tick(period);
  second.sync(40_000, 400);
  second.client.close();
  tick(period);
  assert.equal(second.socket.count, 11);

  for (const expiry of ["delayed timer", "late reply", "shortened timeout"]) {
    const { client, clock, socket, reply, sync } = join();
    let failures = 0;
    clock.acquire(() => failures++);
    const sample = (offset: number) => {
      const time = mono + offset - 20;
      reply({ type: "room_clock", probeId: socket.count, receivedAtMs: time, serverTimeMs: time });
    };
    for (let i = 0; i < 2; i++) {
      tick(40);
      sample(10_000);
    }
    tick(period / 2);
    assert.equal(socket.count, 4);
    if (expiry === "delayed timer") {
      tick(period / 2);
      assert.equal(socket.count, 4);
    } else {
      tick(period / 2 - 100); // Only 20 ms remain for the last probe.
      assert.equal(socket.count, 5);
      if (expiry === "late reply") {
        mono += 40; // The socket callback runs before the overdue timer.
        sample(9500);
      } else {
        tick(20);
      }
    }
    assert.equal(failures, 1, expiry);
    assert.equal(clock.now(), null);
    tick(period / 5);
    sync(9500);
    tick(period); // Periodic resync, with a previous estimate still available.
    mono += period;
    assert.equal(clock.now(), null);
    assert.equal(failures, 2);
    client.close();
  }
});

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

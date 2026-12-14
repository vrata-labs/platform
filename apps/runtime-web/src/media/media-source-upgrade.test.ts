import assert from "node:assert/strict";
import test from "node:test";
import { createMediaSourceUpgrade } from "./media-source-upgrade.js";
import { createMediaActionBarrier } from "./media-action-barrier.js";

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
function fixture(initialShare = false) {
  type Room = { id: number; share: boolean };
  let current: Room | null = { id: 1, share: initialShare }, id = 1, active = true, joined = true, muted = false;
  const events: string[] = [];
  const gates = { prepare: async () => {}, connect: async () => {}, retire: async () => {}, dispose: async () => {}, restore: async () => {} };
  const controller = createMediaSourceUpgrade<Room, boolean>({
    current: () => current,
    ensureBase: async () => { events.push("base"); assert.ok(current); return current; },
    connected: room => room === current,
    permitsShare: room => room.share,
    assertActive: () => { if (!active) throw new Error("blocked"); },
    prepare: async share => { events.push(`prepare:${share}`); await gates.prepare(); return share; },
    create: () => ({ id: ++id, share: false }),
    retire: async room => { events.push(`retire:${room.id}`); current = null; await gates.retire(); events.push("retired"); },
    connect: async (room, share): Promise<void> => {
      assert.equal(controller.ownsRoom(room), true);
      events.push(`connect:${room.id}:${share}`); await gates.connect(); room.share = share;
    },
    install: room => { events.push(`install:${room.id}`); current = room; },
    dispose: async (room): Promise<void> => {
      events.push(`dispose:${room.id}`);
      if (current === room) current = null;
      assert.equal(controller.ownsRoom(room), false);
      await gates.dispose();
    },
    restoreMicrophone: async () => { events.push(`mic:${joined}:${muted}`); await gates.restore(); },
    transition: value => { events.push(`transition:${value}`); },
    recoveryFailed: () => { events.push("recovery-failed"); joined = false; },
    invalidatedError: () => new Error("invalidated")
  });
  return { controller, events, gates, current: () => current,
    block: () => { active = false; controller.invalidate(); }, mute: () => { muted = true; }, leave: () => { joined = false; } };
}

test("a downgrade requires a fresh token despite restored permissions until fresh authorization succeeds", async () => {
  const f = fixture(true), original = f.current()!;
  assert.equal(f.controller.noteShareDowngrade({ id: 0, share: false }, true), false);
  assert.equal(f.controller.noteShareDowngrade(original, false), false);
  assert.equal(await f.controller.ensure(true), original);

  original.share = false;
  assert.equal(f.controller.noteShareDowngrade(original, true), true);
  original.share = true; // LiveKit reconnected with restored permissions on the same Room.
  f.gates.prepare = async () => { throw new Error("denied"); };
  await assert.rejects(f.controller.ensure(true), /denied/);
  assert.equal(f.current(), original);
  assert.equal(await f.controller.ensure(), original);
  assert.ok(!f.events.includes("retire:1"));

  f.gates.prepare = async () => {};
  const authorized = await f.controller.ensure(true);
  assert.notEqual(authorized, original);
  assert.equal(await f.controller.ensure(true), authorized);
  assert.equal(f.events.filter(event => event === "prepare:true").length, 2);
  assert.ok(f.events.includes("mic:true:false"));
});

test("a new downgrade during microphone restore keeps the microphone room and still requires a fresh token", async () => {
  const f = fixture(), restoring = deferred(), restored = deferred();
  f.gates.restore = async () => { restoring.resolve(); await restored.promise; };
  const share = f.controller.ensure(true);
  await restoring.promise;
  const lowered = f.current()!;
  lowered.share = false;
  assert.equal(f.controller.noteShareDowngrade(lowered, true), true);
  lowered.share = true;
  restored.resolve();
  await assert.rejects(share, /screen_share_source_not_granted/);
  assert.equal(await f.controller.ensure(), lowered);
  assert.ok(!f.events.includes("dispose:2"));
  assert.notEqual(await f.controller.ensure(true), lowered);
  assert.equal(f.events.filter(event => event === "prepare:true").length, 2);
});

test("source upgrade cannot retire a room while its admitted microphone action is still publishing", async () => {
  const barrier = createMediaActionBarrier(), gate = deferred(), reached = deferred();
  let current: number | null = 1, microphone = false;
  const events: string[] = [];
  const audio = barrier.run(async () => { await gate.promise; microphone = true; events.push("mic-published"); });
  const controller = createMediaSourceUpgrade<number, boolean>({
    current: () => current, ensureBase: async () => 1, connected: room => current === room, permitsShare: room => room === 2, assertActive: () => {},
    prepare: async () => true, create: () => 2,
    retire: async () => { reached.resolve(); await barrier.settled(); current = null; events.push("retired"); },
    connect: async () => { events.push("connected"); }, install: room => { current = room; },
    dispose: async () => {}, restoreMicrophone: async () => { assert.equal(microphone, true); events.push("mic-restored"); },
    transition: () => {}, recoveryFailed: () => {}, invalidatedError: () => new Error("invalidated")
  });
  const upgraded = controller.ensure(true); await reached.promise;
  assert.equal(current, 1); assert.deepEqual(events, []);
  gate.resolve(); await audio; assert.equal(await upgraded, 2);
  assert.deepEqual(events, ["mic-published", "retired", "connected", "mic-restored"]);
});

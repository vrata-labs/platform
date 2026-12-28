import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { EventEmitter } from "node:events";
import { checkCoverage, required } from "./check-plugin-coverage.mjs";
import { checkCadence, checkLateEntry, installCommandObserver, installOrdinaryObserver, installSubscriptionObserver,
  queueMetrics, recoverSlowMark, sampleCounts, startObservation, waitForRevision } from "../tests/e2e/plugin-profile-samples.mjs";

test("slow viewer needs its own recovered mark even when the shared snapshot arrives", async () => {
  const subscription = { type: "room_plugin", version: 1, bindingId: "boat", generation: 2,
    channel: "voyage", kind: "subscribe", requestId: "stream" };
  const initial = { epoch: 3, revision: 0, payload: { marks: 0 } };
  const snapshot = { epoch: 3, revision: 1, payload: { marks: 1 } };
  const personal = { kind: "commandOutcome", status: "accepted", commandId: "first", name: "mark", epoch: 3, revision: 1 };
  for (const change of [null, { personal: undefined }, { personal: { ...personal, commandId: "other" } },
    { personal: { ...personal, revision: 2 } }, { snapshot: { ...snapshot, payload: { marks: 2 } } }]) {
    const socket = new EventEmitter();
    const samples = [[1000, 1, 900, 1024]];
    const sent = [];
    socket.send = data => {
      const { kind, input, requestId, commandId } = JSON.parse(data);
      sent.push(kind);
      const reply = body => socket.emit("message", Buffer.from(JSON.stringify({ ...subscription, requestId, ...body })));
      if (kind === "key") return reply({ status: "issued", epoch: 3, commandId: "first" });
      if (kind === "command") {
        assert.equal(input.commandId, "first");
        assert.equal(input.payload, 900);
        samples.push([1150, 4, 1050, 1024]);
        reply({ requestId: "stream", status: "snapshot", snapshot });
        return reply({ status: "unknown" });
      }
      assert.equal(commandId, "first");
      reply({ status: "accepted", personal, snapshot, ...change });
    };
    const recovery = recoverSlowMark(socket, subscription, initial, samples);
    if (change) await assert.rejects(recovery, /profile_slow_outcome/);
    else assert.ok(await recovery >= 0);
    assert.deepEqual(sent, ["key", "command", "outcome"]);
    assert.equal(socket.listenerCount("message"), 0);
  }
});

test("post-entry observation keeps the runtime hook and ages a stalled shaft across a speed change", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1700 });
  const member = new EventTarget();
  const shaft = { rotation: { z: 700 * 2 * Math.PI / 60_000 } };
  const scene = { getObjectByName: name => name === "Shaft" && shaft };
  const stats = { socket: member, scene, frames: [], closed: false,
    anchors: [{ anchorServerTimeMs: 1000, positionMs: 0, speed: 1 }] };
  let renders = 0;
  scene.onBeforeRender = function () { assert.equal(this, scene); renders++; };
  stats.socket = Object.assign(new EventTarget(), { readyState: 1, OPEN: 1 });
  startObservation("anchor", stats);
  member.dispatchEvent(new Event("close"));
  assert.equal(stats.closed, false);
  scene.onBeforeRender();
  t.mock.timers.tick(300);
  stats.anchors.push({ anchorServerTimeMs: 2000, positionMs: 1000, speed: 2 });
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(50);
    scene.onBeforeRender();
  }
  const [now, shown] = stats.frames.at(-1);
  assert.equal(now - shown, 550);
  for (const [position, expected] of [[800, 1800], [1400, 2200]]) {
    shaft.rotation.z = position * 2 * Math.PI / 60_000;
    scene.onBeforeRender();
    assert.equal(Math.round(stats.frames.at(-1)[1]), expected);
  }
  assert.equal(renders, 8);
  stats.socket.dispatchEvent(new Event("close"));
  assert.equal(stats.closed, true);
});

test("a throttled WebSocket batch can deliver the final revision after the sampling deadline", async () => {
  const { limitProfileWrites } = await import("../apps/room-state/dist/plugins/messages.js");
  const { Sender } = createRequire(new URL("../apps/room-state/package.json", import.meta.url))("ws");
  const target = {};
  installSubscriptionObserver(target);
  const observer = target.subscriptionProfile;
  const reply = { type: "room_plugin", requestId: "active", status: "snapshot", snapshot: { revision: 70 } };
  observer.subscribe(reply);
  observer.receive(reply);
  const stream = new Writable({
    writev(chunks, done) {
      assert.equal(chunks.length, 2);
      observer.receive(JSON.parse(chunks[1].chunk.toString()));
      done();
    }
  });
  limitProfileWrites(stream, 8192);
  const sender = new Sender(stream);
  sender.send(JSON.stringify({ ...reply, snapshot: { revision: 71 } }).padEnd(1024),
    { binary: false, fin: true, mask: false }, assert.ifError);
  assert.equal(observer.revision, 70);
  await waitForRevision(observer, 71, () => !stream.destroyed);
  assert.equal(observer.revision, 71);
  await waitForRevision(observer, 71, () => true, observer.receivedAt);
  await assert.rejects(waitForRevision(observer, 71, () => true, observer.receivedAt - 1), /incomplete/);
  await assert.rejects(waitForRevision(observer, 72, () => true, 0), /incomplete/);
  await assert.rejects(waitForRevision(observer, 71, () => false), /connection_lost/);
  observer.receive({ ...reply, status: "revoked" });
  await assert.rejects(waitForRevision(observer, 71, () => true), /connection_lost/);
  stream.destroy();
});

test("requested activation requires a public write floor before either bootstrap or ordinary acceptance", () => {
  const workflow = readFileSync(new URL("../.github/workflows/staging-deploy.yml", import.meta.url), "utf8");
  const gate = workflow.split("id: gate")[1].split("- name: Publish accepted release")[0];
  assert.match(gate, /STAGING_ACTIVATE_ROOM_PLUGINS_V2: .*inputs.activate_room_plugins_v2/);
  const check = gate.match(/if \[ "\$STAGING_ACTIVATE_ROOM_PLUGINS_V2" = true \]; then[\s\S]*?\n +fi/)[0];
  assert.ok(gate.indexOf(check) < gate.indexOf('if [ "$BOOTSTRAP" != true ]'));
  for (const bootstrap of ["true", "false"]) {
    for (const floor of [1, 2, undefined]) {
      const result = spawnSync("bash", ["-ec", `curl() { cat; }\n${check}`], {
        env: { PATH: process.env.PATH, BOOTSTRAP: bootstrap, STAGING_ACTIVATE_ROOM_PLUGINS_V2: "true" },
        input: JSON.stringify({ features: { roomPluginSchemaVersion: floor, identityProtocolVersion: 2 } })
      });
      assert.equal(result.status, floor === 2 ? 0 : 1);
    }
  }
});

test("unsubscribe with a fresh request id ends only the matching subscription, even after the last snapshot", () => {
  for (const event of ["send", "reply"]) {
    const target = {};
    installSubscriptionObserver(target);
    const observer = target.subscriptionProfile;
    const scope = { type: "room_plugin", bindingId: "a", generation: 1, channel: "machine" };
    observer.subscribe({ ...scope, requestId: "start" });
    observer.receive({ ...scope, requestId: "start", status: "snapshot", snapshot: { revision: 70 } });
    const cancel = change => {
      const frame = { ...scope, requestId: "stop", ...change };
      if (event === "send") observer.unsubscribe({ ...frame, kind: "unsubscribe" });
      else observer.receive({ ...frame, status: "unsubscribed" });
    };
    for (const change of [{ bindingId: "b" }, { generation: 2 }, { channel: "other" }]) cancel(change);
    assert.equal(observer.lost, false);
    cancel({});
    assert.equal(observer.lost, true);
  }
});

test("subscription loss after the final revision survives retries and unrelated replies", () => {
  for (const status of ["failed", "denied", "revoked"]) {
    const target = {};
    installSubscriptionObserver(target);
    const observer = target.subscriptionProfile;
    const snapshot = { type: "room_plugin", requestId: "active", status: "snapshot", snapshot: { revision: 71 } };
    observer.subscribe(snapshot);
    observer.receive({ ...snapshot, requestId: "other" });
    assert.equal(observer.revision, -1);
    observer.receive(snapshot);
    observer.receive({ ...snapshot, requestId: "other", status });
    assert.equal(observer.revision, 71);
    assert.equal(observer.lost, false);
    observer.receive({ ...snapshot, status });
    observer.subscribe(snapshot);
    observer.receive(snapshot);
    assert.equal(observer.lost, true);
  }
});

test("profile requires queue measurements from the leader and all four viewers", () => {
  const queues = Array.from({ length: 5 }, (_, i) => ({ maxBytes: 100 + i, replacements: i, writes: 10 }));
  assert.deepEqual(queueMetrics(queues, true), { maxBytes: 104, replacements: 10 });
  assert.throws(() => queueMetrics(queues.slice(1), true), /missing_queue/);
  assert.throws(() => queueMetrics(queues.with(4, { writes: 1 }), false), /missing_queue/);
  assert.throws(() => queueMetrics(queues.fill(queues[0]), true), /missing_replacements/);
});

test("late entry requires a room snapshot within 15 seconds even without a plugin", () => {
  for (const at of [30_000, 45_000]) checkLateEntry(at, 30_000);
  for (const at of [undefined, 0, 29_999, 45_001, 63_000]) {
    assert.throws(() => checkLateEntry(at, 30_000), /late_entry/);
  }
});

test("ordinary replies must arrive within their own window even if the closing timer runs late", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  for (const duration of [10_000, 60_000]) {
    for (const offset of [-1, 0, 20]) {
      const target = {};
      installOrdinaryObserver(target);
      const observer = target.ordinaryProfile;
      const start = Date.now(), end = start + duration;
      for (let at = start; at < end; at += 500) {
        const state = { participantId: "leader", avatarId: "profile", muted: false, updatedAt: new Date(at).toISOString() };
        observer.pending.set(state.updatedAt, { ...state, sent: performance.now() });
        t.mock.timers.tick(at + 500 === end ? 500 + offset : 500);
        observer.receive({ type: "avatar_reliable_state", reliableState: state });
      }
      assert.equal(observer.ordinary.length, duration / 500);
      assert.equal(observer.complete(start, end), offset < 0);
    }
  }
});

test("profile includes key latency, records the actual command send and pairs each reply once", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const target = {};
  installCommandObserver(target, Date);
  const p = target.commandProfile;
  const scope = { type: "room_plugin", bindingId: "binding", generation: 1, channel: "machine" };
  p.send({ ...scope, requestId: "key", kind: "key" });
  t.mock.timers.tick(1000);
  p.receive({ ...scope, requestId: "key", status: "issued", commandId: "a", epoch: 1 });
  p.send({ ...scope, requestId: "action", kind: "command",
    input: { commandId: "a", epoch: 1, expectedRevision: 4, name: "mode" } });
  assert.throws(() => checkCadence(p.pluginSent, 1000, 2000, 1000), /outside_slot/);
  t.mock.timers.tick(50);
  const reply = { ...scope, requestId: "action", status: "accepted", snapshot: { epoch: 1, revision: 5 },
    personal: { kind: "commandOutcome", name: "mode", commandId: "a", status: "accepted", epoch: 1, revision: 5 } };
  p.receive(reply);
  assert.ok(p.complete());
  assert.deepEqual(p.commands, [1050]);
  p.receive(reply);
  assert.equal(p.complete(), false);
  assert.deepEqual(p.commands, [1050]);
  // A slow key must not hide an immediate command response.
  installCommandObserver(target, Date);
  const fast = target.commandProfile;
  fast.send({ ...scope, requestId: "key", kind: "key" });
  t.mock.timers.tick(1000);
  fast.receive({ ...scope, requestId: "key", status: "issued", commandId: "a", epoch: 1 });
  fast.send({ ...scope, requestId: "action", kind: "command",
    input: { commandId: "a", epoch: 1, expectedRevision: 4, name: "mode" } });
  t.mock.timers.tick(49);
  fast.receive(reply);
  assert.equal(fast.complete(), false);
});

test("profile refuses unrelated keys, requests, outcomes and revisions", () => {
  const scope = { type: "room_plugin", bindingId: "binding", generation: 1, channel: "machine" };
  const personal = { kind: "commandOutcome", name: "mode", commandId: "a", status: "accepted", epoch: 1, revision: 5 };
  for (const change of [{ requestId: "other" }, { generation: 2 }, { personal: { ...personal, commandId: "b" } },
    { personal: { ...personal, epoch: 2 } }, { snapshot: { epoch: 1, revision: 6 } }]) {
    const target = {};
    installCommandObserver(target);
    const p = target.commandProfile;
    p.send({ ...scope, requestId: "key", kind: "key" });
    p.receive({ ...scope, requestId: "key", status: "issued", commandId: "a", epoch: 1 });
    p.send({ ...scope, requestId: "action", kind: "command", input: { ...personal, expectedRevision: 4 } });
    p.receive({ ...scope, requestId: "action", status: "accepted", snapshot: { epoch: 1, revision: 5 }, personal, ...change });
    assert.equal(p.complete(), false);
    assert.deepEqual(p.commands, []);
  }
});

test("each warmup and measured slot requires one send before its right edge", () => {
  for (const interval of [500, 1000]) {
    const times = Array.from({ length: 70000 / interval }, (_, i) => i * interval);
    checkCadence(times, 0, 70000, interval);
    for (const i of [0, 10000 / interval, times.length - 1]) {
      assert.throws(() => checkCadence(times.with(i, times[i] + interval), 0, 70000, interval), /outside_slot/);
      assert.throws(() => checkCadence(times.toSpliced(i, 1), 0, 70000, interval), /outside_slot/);
    }
  }
});

test("profile counts only one echo of the same participant, timestamp and mute state", () => {
  const target = {};
  installOrdinaryObserver(target);
  const { pending, ordinary, receive } = target.ordinaryProfile;
  installCommandObserver(target);
  const state = { participantId: "leader", avatarId: "profile", updatedAt: new Date().toISOString(), muted: false };
  pending.set(state.updatedAt, { ...state, sent: performance.now() });
  const echo = { type: "avatar_reliable_state", reliableState: state };
  const background = { ...echo, reliableState: { ...state, avatarId: "ordinary" } };
  target.commandProfile.send(echo);
  target.commandProfile.send(background);
  assert.equal(target.commandProfile.ordinarySent.length, 1);
  receive(background);
  receive({ ...echo, type: "room_state" });
  for (const change of [{ participantId: "viewer" }, { muted: true }, { muted: undefined }, { updatedAt: "older" }]) {
    receive({ ...echo, reliableState: { ...state, ...change } });
  }
  assert.equal(ordinary.length, 0);
  assert.ok(pending.has(state.updatedAt));
  receive(echo);
  receive(echo);
  assert.equal(pending.size, 0);
  assert.equal(ordinary.length, 1);
  assert.ok(ordinary[0] >= 0);
});

test("profile counts both edges, delayed warmup, duplicate, late admission and delivery deadline", () => {
  const origin = 1000, start = 11000, end = 71000;
  const samples = [[11010, 199, 10950, 1024], [11100, 201, 11050, 1024],
    [11110, 201, 11050, 1024], [41200, 803, 41150, 1024], [end, 1399, 70950, 1024]];
  assert.deepEqual(sampleCounts(samples, origin, start, end), { samples: 2, gaps: 1198 });
  assert.deepEqual(sampleCounts(samples, origin, 41001, end), { samples: 1, gaps: 598 });
  assert.deepEqual(sampleCounts(samples.slice(0, 1), origin, start, end), { samples: 0, gaps: 1200 });
});

test("profile requires the WebSocket byte budget and the source clock", () => {
  for (const bytes of [512, 1023, 1025]) {
    assert.throws(() => sampleCounts([[1100, 1, 1050, bytes]], 1000, 1050, 1200), /measurement_size/);
  }
  assert.throws(() => sampleCounts([[1100, 1, 1051, 1024]], 1000, 1050, 1200), /source_cadence/);
  assert.throws(() => sampleCounts([], 0, 1050, 1200), /missing_source_clock/);
});

function fixture() {
  const specs = Object.entries(required).flatMap(([file, tags]) => tags.map(id => ({
    file, id, tags: [id], ok: true, tests: [{ expectedStatus: "passed", status: "expected",
      results: [{ status: "passed", retry: 0 }] }]
  })));
  const report = { errors: [], stats: { unexpected: 0, flaky: 0, duration: 100 }, suites: [{ specs: [], suites: [{ specs }] }] };
  return { specs, report };
}

test("require every plugin scenario exactly once, including the owner switch", () => {
  const { specs, report } = fixture();
  assert.equal(checkCoverage(report), 10);
  const index = specs.findIndex(spec => spec.id === "plugin-owner-switch");
  const [removed] = specs.splice(index, 1);
  assert.throws(() => checkCoverage(report), /missing_plugin_scenarios: plugin-owner-switch/);
  specs.push(removed, removed);
  assert.throws(() => checkCoverage(report), /duplicate/);
});

test("a CI shard requires its own IDs, and a list-only report cannot pass", () => {
  const { specs, report } = fixture();
  const chess = "plugin-apps-chess.spec.ts";
  report.suites[0].suites[0].specs = specs.filter(spec => spec.file === chess);
  assert.equal(checkCoverage(report, [chess]), 2);
  assert.throws(() => checkCoverage(report), /missing_plugin_scenarios/);
  report.stats.duration = 0;
  assert.throws(() => checkCoverage(report, [chess]), /report_failed/);
});

test("skips, expected failures, failed attempts and empty results are not passes", () => {
  const { specs, report } = fixture();
  const attempt = specs[0].tests[0];
  for (const status of ["skipped", "failed", "timedOut", "interrupted"]) {
    attempt.results[0].status = status;
    assert.throws(() => checkCoverage(report), /not_passed/);
  }
  attempt.results.push({ status: "passed", retry: 1 });
  assert.throws(() => checkCoverage(report), /not_passed/);
  attempt.results = [];
  assert.throws(() => checkCoverage(report), /not_passed/);
  attempt.expectedStatus = "failed";
  attempt.results = [{ status: "failed", retry: 0 }];
  assert.throws(() => checkCoverage(report), /not_passed/);
});

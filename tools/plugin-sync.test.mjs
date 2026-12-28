import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MotionPlayback, motionProfile } from "../apps/runtime-web/dist/plugins/motion-playback.js";
import { resolvePlaybackSeconds } from "../apps/runtime-web/dist/media/video-playback-clock.js";
import { pluginQueueObservers } from "../apps/room-state/dist/plugins/messages.js";

process.env.VRATA_DISABLE_AUTOSTART = "1";
const { startRoomStateService } = await import("../apps/room-state/dist/index.js");
const room = createRequire(new URL("../apps/room-state/package.json", import.meta.url));
const { WebSocket } = room("ws");
const { getRoomPermissions } = room("@vrata/shared-types");
const { ROOM_PLUGIN_LIMITS: limits } = room("@vrata/room-plugin-sdk");
const { Vector3, Quaternion } = createRequire(new URL("../apps/runtime-web/package.json", import.meta.url))("three");
const profile = { version: 7, network: "loopback WS + HTTP", action: "avatar_reliable_state", warmupMs: 10000, durationMs: 60000,
  viewers: ["first", "second", "late", "slow"], ordinaryHz: 2, pluginHz: 1,
  lateMs: 30000, slowBytesPerSecond: 8192, intervalMs: 50, sampleBytes: 1024, ownerMs: 50 };
const { intervalMs, slowBytesPerSecond, ownerMs } = profile;
const now = () => performance.now();
const number = { type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const roles = ["host", "member"];
const base = { sdkApiVersion: 2, schemaVersion: 1, channel: "pose" };

function installation(stream) {
  const capabilities = [
    { name: "read", capability: "shared.snapshot.read", required: true, version: 1, access: "read" },
    { name: "send", capability: "shared.command.send", required: true, version: 1, access: "write" }
  ];
  if (stream) capabilities.push({ name: "pose", capability: "motion.stream.read", required: true, version: 1, access: "read" });
  return { bindingId: randomUUID(), packageId: randomUUID(), generation: 1, config: {},
    artifactSha256: "a".repeat(64), descriptorSha256: "b".repeat(64),
    channels: [{ name: "pose", readers: roles, commands: [{ name: "advance", roles }] }],
    externalCommandEnabled: true,
    manifest: { schemaVersion: 2, sdkApiVersion: 2, id: "profile", version: "1.0.0", displayName: "Profile",
      configSchema: {}, clientSha256: "0".repeat(64), capabilities,
      channels: [{ name: "pose", stateVersion: 1,
        owner: "external", connection: "model", protocolVersion: 2,
        commands: [{ name: "advance", schemaVersion: 1, payloadSchema: number, outcomeSchema: number }],
        publicSnapshot: { schemaVersion: 1, schema: number } }] } };
}

function pose(ms) {
  const x = ms / 1000;
  return { position: [x, 0, 0], orientation: [0, Math.sin(x / 2), 0, Math.cos(x / 2)] };
}

// The source advances independently of GETs. A delayed poll misses ticks, never slows the clock.
function motion(referenceTimeMs, seq) {
  return { seriesId: "line", intervalMs, referenceTimeMs, seqBoundary: 0,
    measurement: { sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: "pose",
      schemaVersion: 1, seriesId: "line", seq, sampleTimeMs: referenceTimeMs + seq * intervalMs,
      payload: pose(seq * intervalMs) } };
}

function quantiles(samples) {
  assert.ok(samples.length && samples.every(Number.isFinite), "missing timing samples");
  const sorted = samples.toSorted((a, b) => a - b);
  const at = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { n: samples.length, p95: at(.95), p99: at(.99) };
}

function sampleCounts(samples, origin, start, end) {
  // Source ticks in [start, end), even if delivery stopped before the last tick.
  const first = Math.ceil((start - origin) / intervalMs);
  const limit = Math.ceil((end - origin) / intervalMs);
  let received = 0;
  for (const seq of samples) if (seq >= first && seq < limit) received++;
  return { received, gaps: limit - first - received };
}

function owner(stream) {
  const origin = Date.now() - intervalMs;
  let snapshot = { ...base, kind: "snapshot", direction: "host->client", epoch: 1, revision: 0, payload: origin };
  let last;
  return {
    origin, writes: 0, loseReply: false,
    async respond({ readExternal, recoverExternal, writeExternal }) {
      if (readExternal) {
        const seq = Math.floor((Date.now() - origin) / intervalMs);
        const cut = { snapshot, motion: stream ? motion(origin, seq) : undefined };
        await delay(ownerMs);
        return cut;
      }
      if (recoverExternal) {
        await delay(ownerMs);
        return { result: { snapshot, connection: randomUUID(), pending: [],
          ...(recoverExternal.commandId && last?.command.commandId === recoverExternal.commandId ? last : {}) } };
      }
      if (!writeExternal) return {};
      await delay(ownerMs);
      this.writes++;
      const { command, keyExpiresAtMs } = writeExternal;
      const revision = snapshot.revision + 1;
      assert.equal(command.expectedRevision, snapshot.revision);
      snapshot = { ...snapshot, revision, payload: Date.now() };
      const personal = { ...snapshot, kind: "commandOutcome", name: command.name, commandId: command.commandId, status: "accepted" };
      last = { command, keyExpiresAtMs, result: { status: "accepted", snapshot, personal } };
      return this.loseReply ? {} : { result: last.result };
    }
  };
}

// Delay the underlying stream, including write completion. Pausing only the reader
// on loopback would hide the backlog in OS buffers and never exercise coalescing.
function throttle(stream) {
  for (const method of ["_write", "_writev"]) {
    const write = stream[method];
    stream[method] = function (data, ...args) {
      const bytes = method === "_write" ? data.length : data.reduce((n, item) => n + item.chunk.length, 0);
      setTimeout(() => write.call(this, data, ...args), Math.ceil(bytes * 1000 / slowBytesPerSecond));
    };
  }
}

async function setup(t, mode, onSocket) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, t.signal]);
  const sleep = ms => delay(ms, undefined, { signal });
  async function until(target) {
    signal.throwIfAborted();
    while (now() < target) await sleep(target - now());
  }
  async function together(tasks) {
    try {
      await Promise.all(tasks);
      signal.throwIfAborted();
    } catch (error) {
      controller.abort(error);
      await Promise.allSettled(tasks);
      throw signal.reason;
    }
  }
  const external = mode === "external";
  const binding = installation(external);
  const bindings = mode === "plain" ? [] : [binding];
  const model = owner(external);
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + 180;
  const stats = { end: 0, authorization: [], grants: [], ownerCalls: [], writes: [], maxDepth: 0, maxBytes: 0, replacements: 0, unknown: 0 };
  const api = createServer((req, res) => {
    respond(req, res).catch(error => {
      controller.abort(error);
      res.destroy();
    });
  });
  async function respond(req, res) {
    const json = body => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    let data = "";
    for await (const chunk of req) data += chunk;
    if (req.url === "/api/internal/document-surface-guard") return json({ generation: "1", status: "marked" });
    const { participantId, pluginRequest: request } = JSON.parse(data);
    const identity = { roomId: "profile", tenantId: "tenant", roomInstance: "a".repeat(32), sessionId: `s-${participantId}` };
    if (!request) {
      const role = participantId === "leader" ? "host" : "member";
      return json({ ...identity, participantId, identityId: `i-${participantId}`, authEpoch: 1, authorityRevision: 1,
        displayName: participantId, role, permissions: getRoomPermissions(role), expiresAtSeconds });
    }
    if (request.authorize) {
      const extra = await model.respond(request);
      return json({ allowed: true, leaseExpiresAtMs: request.authorize.leaseExpiresAtMs, ...extra });
    }
    const issuedAtMs = Date.now();
    json({ ...identity, handler: request.handler, revision: 1, installedBindingIds: bindings.map(b => b.bindingId),
      bindings, issuedAtMs, leaseExpiresAtMs: issuedAtMs + limits.bindingLeaseMs });
  }
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const saved = { API_INTERNAL_URL: process.env.API_INTERNAL_URL, VRATA_INTERNAL_SERVICE_TOKEN: process.env.VRATA_INTERNAL_SERVICE_TOKEN };
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.VRATA_INTERNAL_SERVICE_TOKEN = "profile-fixture";
  // Keep timings only: mock call histories retain every frame and HTTP response.
  const originalFetch = globalThis.fetch;
  const stringify = JSON.stringify;
  const send = WebSocket.prototype.send;
  t.after(() => {
    globalThis.fetch = originalFetch;
    JSON.stringify = stringify;
    WebSocket.prototype.send = send;
  });
  globalThis.fetch = async (url, options) => {
    const start = now();
    const response = await originalFetch(url, options);
    const body = JSON.parse(options.body);
    if (body.sessionToken && !body.pluginRequest) stats.authorization.push(now() - start);
    const request = body.pluginRequest;
    if (request?.authorize) {
      const callsOwner = request.readExternal || request.writeExternal || request.recoverExternal;
      (callsOwner ? stats.ownerCalls : stats.grants).push(now() - start);
    }
    return response;
  };
  // Pad at serialization so admission, waiting, and writes all use the same byte count.
  // JSON whitespace keeps the closed pose schema intact.
  if (external) JSON.stringify = (frame, ...args) => {
    const data = stringify(frame, ...args);
    if (frame?.type !== "room_plugin" || frame.status !== "measurement") return data;
    return data + " ".repeat(profile.sampleBytes - Buffer.byteLength(data));
  };
  const outstanding = new WeakMap();
  function track(socket) {
    const state = { writes: 0, bytes: 0, waiting: 0, waitingBytes: 0 };
    outstanding.set(socket, state);
    pluginQueueObservers.set(socket, (depth, bytes, replaced) => {
      state.waiting = depth;
      state.waitingBytes = bytes;
      stats.replacements += Number(replaced);
      record(socket, state);
    });
    onSocket?.(socket, state);
    return state;
  }
  function record(socket, state) {
    stats.maxDepth = Math.max(stats.maxDepth, state.writes + state.waiting);
    // bufferedAmount overlaps unfinished writes and can include WS framing.
    stats.maxBytes = Math.max(stats.maxBytes, Math.max(state.bytes, socket.bufferedAmount) + state.waitingBytes);
  }
  WebSocket.prototype.send = function (data, options, callback) {
    if (!this._isServer) return send.call(this, data, options, callback);
    const start = now();
    const state = outstanding.get(this) ?? track(this);
    const size = Buffer.byteLength(data);
    state.writes++;
    state.bytes += size;
    const done = typeof options === "function" ? options : callback;
    send.call(this, data, typeof options === "function" ? undefined : options, error => {
      stats.writes.push(now() - start);
      state.writes--;
      state.bytes -= size;
      done?.(error);
    });
    record(this, state);
  };
  const server = startRoomStateService(0, { readIdentityPolicy: async () => ({ minimumProtocolVersion: 2, roomRequiresV2: true }) });
  const sockets = [];
  t.after(async () => {
    controller.abort();
    for (const socket of sockets) socket.terminate();
    server.closeAllConnections();
    api.closeAllConnections();
    await Promise.all([server, api].map(service => new Promise(resolve => service.close(resolve))));
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await once(server, "listening");
  async function connect(id) {
    signal.throwIfAborted();
    if (id === "slow") server.once("upgrade", (_, stream) => throttle(stream));
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}?roomId=profile&participantId=${id}&accessToken=rs2.fixture`);
    // Terminating a late join during the handshake also emits an error.
    socket.on("error", error => controller.abort(error));
    const unexpectedClose = () => controller.abort(Error(`${mode} ${id} socket closed`));
    socket.once("close", unexpectedClose);
    sockets.push(socket);
    const pending = new Map();
    const playback = new MotionPlayback("pose", 1);
    const position = new Vector3(), rotation = new Quaternion();
    const viewer = { socket, ages: [], samples: new Set(), playback, position, rotation,
      ordinarySent: [], pluginSent: [] };
    let serial = 0;
    async function wait(key, data) {
      signal.throwIfAborted();
      const { promise, resolve, reject } = Promise.withResolvers();
      const abort = () => reject(signal.reason);
      const timer = setTimeout(() => reject(Error(`${mode} ${id} acknowledgement timeout`)), 4000);
      signal.addEventListener("abort", abort, { once: true });
      pending.set(key, resolve);
      try {
        if (data) {
          const text = JSON.stringify(data);
          if (data.type === profile.action) viewer.ordinarySent.push(now());
          if (data.kind === "command") viewer.pluginSent.push(now());
          socket.send(text);
        }
        return await promise;
      } finally {
        clearTimeout(timer);
        pending.delete(key);
        signal.removeEventListener("abort", abort);
      }
    }
    function publish(snapshot) {
      if (viewer.snapshot) {
        assert.equal(snapshot.epoch, viewer.snapshot.epoch);
        if (snapshot.revision <= viewer.snapshot.revision) return;
      }
      viewer.snapshot = snapshot;
    }
    socket.on("message", data => {
      if (signal.aborted) return;
      try {
        receive(data);
      } catch (error) {
        controller.abort(error);
      }
    });
    function receive(data) {
      const frame = JSON.parse(String(data));
      if (frame.status === "unknown") stats.unknown++;
      if (frame.type === "room_plugin" && frame.requestId === viewer.subscriptionId) {
        if (frame.status === "snapshot") {
          publish(frame.snapshot);
          viewer.joinedAt ??= now();
        } else if (frame.status === "measurement" || frame.status === "motion_snapshot") {
          if (frame.status === "motion_snapshot") viewer.referenceTimeMs = frame.referenceTimeMs;
          playback.receive(frame, viewer.snapshot);
          if (frame.measurement) {
            assert.equal(data.length, profile.sampleBytes);
            if (now() < stats.end) viewer.samples.add(frame.measurement.seq);
          }
        } else if (viewer.snapshot) {
          throw Error(`${mode} ${id} subscription ended: ${frame.status}`);
        }
      }
      pending.get(frame.requestId ?? frame.reliableState?.updatedAt ?? frame.type)?.(frame);
    }
    await wait("room_state");
    const request = (kind, fields) => {
      const requestId = String(++serial);
      if (kind === "subscribe") viewer.subscriptionId = requestId;
      return wait(requestId, { type: "room_plugin", version: 1, bindingId: binding.bindingId, generation: 1,
        channel: "pose", kind, requestId, ...fields });
    };
    if (bindings.length) {
      for (let i = 0; i < 50; i++) {
        const reply = await request("subscribe");
        if (reply.status === "unavailable") { await sleep(20); continue; }
        assert.equal(reply.status, "snapshot");
        break;
      }
      assert.ok(viewer.snapshot, "missing snapshot");
    }
    return Object.assign(viewer, { request,
      async disconnectForRecovery() {
        assert.equal(socket.readyState, WebSocket.OPEN);
        socket.off("close", unexpectedClose);
        socket.close();
        await once(socket, "close");
      },
      async toggleMute(i) {
        const updatedAt = new Date().toISOString();
        const muted = i % 2 === 0;
        const result = await wait(updatedAt, { type: "avatar_reliable_state", reliableState: {
          participantId: id, avatarId: "profile", recipeVersion: 1, inputMode: "desktop",
          muted, seated: false, audioActive: false, updatedAt
        } });
        assert.equal(result.reliableState.participantId, id);
        assert.equal(result.reliableState.muted, muted);
      },
      async advance() {
        const { epoch, revision } = viewer.snapshot;
        const issued = await request("key");
        assert.equal(issued.status, "issued");
        assert.equal(issued.epoch, epoch);
        const { commandId } = issued;
        const result = await request("command", { input: { ...base, kind: "command", direction: "host->room",
          commandId, epoch, expectedRevision: revision, name: "advance", payload: 1 } });
        if (result.status === "accepted") {
          assert.ok(result.personal.commandId === commandId);
          assert.equal(result.personal.epoch, epoch);
          assert.equal(result.personal.revision, revision + 1);
          assert.equal(result.snapshot.revision, result.personal.revision);
          publish(result.snapshot);
        }
        return { commandId, result };
      }
    });
  }
  return { connect, model, stats, until, together };
}

test("room traffic shares the socket backlog with writing and waiting measurements", { timeout: 5000 }, async t => {
  let serverSocket, pending;
  const { connect, stats } = await setup(t, "external", (socket, state) => {
    serverSocket = socket;
    pending = state;
  });
  await connect("slow");
  const observe = pluginQueueObservers.get(serverSocket);
  const peak = await new Promise(resolve => {
    pluginQueueObservers.set(serverSocket, (depth, bytes, replaced) => {
      observe(depth, bytes, replaced);
      if (depth !== 1 || pending.writes !== 1 || pending.bytes !== profile.sampleBytes) return;
      pluginQueueObservers.set(serverSocket, observe);
      stats.maxDepth = stats.maxBytes = 0;
      serverSocket.send(JSON.stringify({ type: "room_state", room: { participants: [] } }));
      resolve({ depth: stats.maxDepth, bytes: stats.maxBytes, expected: serverSocket.bufferedAmount + profile.sampleBytes });
    });
  });
  assert.equal(peak.depth, 3);
  assert.equal(peak.bytes, peak.expected);
});

test("lost external reply: reconnect and reconcile without a second write", async t => {
  const { connect, model, stats } = await setup(t, "external");
  model.loseReply = true;
  const slow = await connect("slow");
  const { commandId, result } = await slow.advance();
  assert.equal(result.status, "unknown");
  const start = now();
  await slow.disconnectForRecovery();
  const resumed = await connect("slow");
  const answer = await resumed.request("outcome", { commandId });
  assert.equal(answer.status, "accepted");
  assert.ok(answer.personal.commandId === commandId && answer.personal.revision === 1);
  assert.equal(model.writes, 1);
  assert.equal(stats.unknown, 1);
  t.diagnostic(JSON.stringify({ unknown: stats.unknown, recoveryMs: now() - start }));
});

test("linear motion agrees within 1 cm and 1 degree at shared playback times", () => {
  const playback = new MotionPlayback("pose", 1);
  const position = new Vector3(), rotation = new Quaternion();
  const control = { epoch: 1, revision: 1 };
  playback.receive({ ...control, ...motion(0, 1), status: "motion_snapshot" }, control);
  for (let i = 1; i <= 20; i++) {
    playback.receive({ ...control, ...motion(0, i), status: "measurement" }, control);
    if (i === 1) continue;
    const time = i * intervalMs - 25;
    const expected = pose(time);
    assert.ok(playback.draw(time + motionProfile.delayMs, position, rotation));
    assert.ok(position.distanceTo(new Vector3(...expected.position)) <= .01);
    assert.ok(rotation.angleTo(new Quaternion(...expected.orientation)) <= Math.PI / 180);
  }
});

function checkCadence(times, start, hz) {
  const period = 1000 / hz;
  const warmup = profile.warmupMs / period;
  assert.equal(times.length, warmup + profile.durationMs / period);
  for (const [index, sent] of times.entries()) {
    const slot = index - warmup;
    assert.ok(sent >= start + slot * period && sent < start + (slot + 1) * period,
      `${hz} Hz: send at ${sent - start} ms outside slot ${slot}`);
  }
}

test("delayed acknowledgements or key issuance cannot shift sends into another slot", () => {
  for (const hz of [profile.ordinaryHz, profile.pluginHz]) {
    const start = profile.warmupMs;
    const period = 1000 / hz;
    const times = Array.from({ length: (start + profile.durationMs) / period }, (_, i) => i * period);
    checkCadence(times, start, hz);
    times[times.length - 1] = start + profile.durationMs + 200;
    assert.throws(() => checkCadence(times, start, hz), /outside slot/);
    times[times.length - 1] -= 200 + period;
    times[times.length - 2] += period;
    assert.throws(() => checkCadence(times, start, hz), /outside slot/);
  }
});

test("early command failure drains the delayed join and pending socket request", { timeout: 5000 }, async t => {
  const { connect, until, together } = await setup(t, "external");
  const leader = await connect("leader");
  const finished = [];
  const join = until(now() + profile.lateMs).then(() => connect("late")).catch(() => finished.push("join"));
  const request = leader.request("key").catch(() => finished.push("request"));
  const failure = Error("denied");
  await assert.rejects(together([join, request, Promise.reject(failure)]), error => error === failure);
  assert.deepEqual(finished.sort(), ["join", "request"]);
});

test("owner errors reach the profile through the pending command", { timeout: 5000 }, async t => {
  const { connect, model, together } = await setup(t, "anchor");
  const leader = await connect("leader");
  const respond = model.respond.bind(model);
  const failure = Error("owner failure");
  model.respond = request => {
    if (request.writeExternal) throw failure;
    return respond(request);
  };
  await assert.rejects(together([leader.advance()]), error => error === failure);
});

test("accepted advances the leader before subscription delivery; late snapshots cannot rewind it", async t => {
  let server;
  const { connect } = await setup(t, "anchor", socket => { server = socket; });
  const leader = await connect("leader");
  const initial = leader.snapshot;
  const send = server.send.bind(server);
  server.send = (data, ...args) => {
    if (JSON.parse(data).status !== "snapshot") return send(data, ...args);
    args.at(-1)?.();
  };
  assert.equal((await leader.advance()).result.status, "accepted");
  assert.equal(leader.snapshot.revision, 1);
  send(JSON.stringify({ type: "room_plugin", requestId: leader.subscriptionId, status: "snapshot", snapshot: initial }));
  await leader.toggleMute(0);
  assert.equal((await leader.advance()).result.personal.revision, 2);
});

for (const status of ["failed", "denied", "revoked"]) {
  test(`subscription ${status} after the final acknowledgement stops measurement`, { timeout: 5000 }, async t => {
    let server;
    const { connect, together, until } = await setup(t, "external", socket => { server = socket; });
    const leader = await connect("leader");
    const viewer = await connect("first");
    assert.equal((await leader.advance()).result.status, "accepted");
    while (viewer.snapshot.revision < 1) await once(viewer.socket, "message", { signal: t.signal });
    assert.equal(viewer.snapshot.revision, 1);
    server.send(JSON.stringify({ type: "room_plugin", requestId: viewer.subscriptionId, status }));
    await assert.rejects(together([until(now() + 1000)]), new RegExp(`subscription ended: ${status}`));
    assert.equal(viewer.socket.readyState, WebSocket.OPEN);
  });
}

test("leader disconnect after the last acknowledgement stops measurement", async t => {
  const { connect, together, until } = await setup(t, "plain");
  const leader = await connect("leader");
  await leader.toggleMute(0);
  leader.socket.close();
  await assert.rejects(together([until(now() + 500)]), /leader socket closed/);
});

test("source window excludes warmup and counts missing initial and trailing samples", () => {
  const samples = new Set([0, 2, 4, 1201]);
  const end = intervalMs + profile.durationMs;
  assert.deepEqual(sampleCounts(samples, 0, intervalMs, end), { received: 2, gaps: 1198 });
  assert.deepEqual(sampleCounts(samples, 0, 2 * intervalMs + 1, end), { received: 1, gaps: 1197 });
});

async function run(t, mode) {
  const { connect, stats, model, until, together } = await setup(t, mode);
  const leader = await connect("leader");
  const [first, second, late, throttled] = profile.viewers;
  const viewers = [await connect(first), await connect(second)];
  const slow = await connect(throttled);
  const ordinary = [], commands = [];
  const start = now() + profile.warmupMs;
  const end = start + profile.durationMs;
  const clockOffset = Date.now() - now();
  stats.end = end;
  const external = mode === "external";
  async function actions() {
    const period = 1000 / profile.ordinaryHz;
    for (let i = -profile.warmupMs / period; i < profile.durationMs / period; i++) {
      await until(start + i * period);
      const sent = now();
      await leader.toggleMute(i);
      if (i >= 0) ordinary.push(now() - sent);
    }
  }
  async function plugin() {
    const period = 1000 / profile.pluginHz;
    for (let i = -profile.warmupMs / period; i < profile.durationMs / period; i++) {
      await until(start + i * period);
      const sent = now();
      const { result } = await leader.advance();
      assert.equal(result.status, "accepted");
      assert.equal(result.personal.revision, i + profile.warmupMs / period + 1);
      if (i >= 0) commands.push(now() - sent);
    }
  }
  async function lateJoin() {
    await until(start + profile.lateMs);
    viewers.push(await connect(late));
  }
  async function draw() {
    await until(start);
    stats.authorization.length = stats.grants.length = stats.ownerCalls.length = stats.writes.length = 0;
    stats.maxDepth = stats.maxBytes = stats.replacements = 0;
    for (let tick = 0; tick < profile.durationMs / intervalMs; tick++) {
      await until(start + tick * intervalMs);
      const target = start + tick * intervalMs;
      const lag = now() - target;
      const missed = lag >= intervalMs;
      const time = Date.now() - (missed ? Math.round(lag) : 0);
      for (const viewer of viewers) {
        assert.equal(viewer.socket.readyState, WebSocket.OPEN);
        if (mode === "plain" || viewer.joinedAt > target) continue;
        // A delayed event loop cannot retroactively draw a newly arrived sample.
        if (missed) {
          viewer.ages.push(time - (viewer.shownAt ?? model.origin));
          continue;
        }
        if (external) {
          viewer.playback.draw(time, viewer.position, viewer.rotation);
          const shown = viewer.playback.displayed;
          // Until playback starts the node holds the initial pose at the series origin.
          viewer.shownAt = shown?.timeMs ?? viewer.referenceTimeMs ?? model.origin;
        } else if (mode === "anchor") {
          // One timestamp drives the entire linear segment between commands.
          const anchorServerTimeMs = viewer.snapshot.payload;
          const phase = resolvePlaybackSeconds({ anchorServerTimeMs, positionMs: 0, speed: 1 }, 2000, time);
          viewer.position.fromArray(pose(phase * 1000).position);
          viewer.shownAt = anchorServerTimeMs + Math.round(viewer.position.x * 1000);
        }
        viewer.ages.push(time - viewer.shownAt);
      }
    }
    await until(start + profile.durationMs);
  }
  await together([actions(), lateJoin(), draw(), mode !== "plain" && plugin()]);
  checkCadence(leader.ordinarySent, start, profile.ordinaryHz);
  if (mode !== "plain") checkCadence(leader.pluginSent, start, profile.pluginHz);
  assert.equal(viewers.length, 3);
  for (const participant of [leader, ...viewers, slow]) assert.equal(participant.socket.readyState, WebSocket.OPEN);
  assert.equal(ordinary.length, 120);
  assert.equal(commands.length, mode === "plain" ? 0 : 60);
  assert.equal(stats.unknown, 0);
  assert.ok(stats.maxDepth <= limits.requestQueueSize && stats.maxBytes <= limits.messageBytes * limits.requestQueueSize);
  if (mode !== "plain") {
    const revisions = (profile.warmupMs + profile.durationMs) * profile.pluginHz / 1000;
    for (const viewer of [...viewers, slow]) assert.equal(viewer.snapshot.revision, revisions);
  }
  const counts = [...viewers, slow].map(viewer => external
    ? sampleCounts(viewer.samples, model.origin, clockOffset + Math.max(start, viewer.joinedAt), clockOffset + end)
    : { received: 0, gaps: 0 });
  if (external) {
    assert.ok(stats.replacements > 0 && counts.at(-1).gaps > 0);
    assert.ok(counts.every(c => c.received > 0));
    for (const viewer of viewers) assert.ok(viewer.playback.displayed);
  }
  const result = { mode, ordinaryMs: quantiles(ordinary), pluginMs: commands.length ? quantiles(commands) : null,
    identityMs: quantiles(stats.authorization), pluginGrantMs: mode === "plain" ? null : quantiles(stats.grants),
    ownerRequestMs: mode === "plain" ? null : quantiles(stats.ownerCalls),
    socketWriteMs: quantiles(stats.writes),
    maxDepth: stats.maxDepth, maxBytes: stats.maxBytes, replacements: stats.replacements, unknown: stats.unknown,
    gaps: counts.map(c => c.gaps), received: counts.map(c => c.received),
    ageMs: mode === "plain" ? [] : viewers.map(v => quantiles(v.ages)) };
  t.diagnostic(JSON.stringify(result));
  for (const [i, age] of result.ageMs.entries()) {
    const firstTick = Math.max(0, Math.ceil((viewers[i].joinedAt - start) / intervalMs));
    assert.equal(age.n, profile.durationMs / intervalMs - firstTick);
    if (i === 2) assert.ok(age.n >= 590, "late viewer missed the join window");
    assert.ok(age.p99 <= 500, "displayed data too old");
  }
  return result.ordinaryMs.p95;
}

test("shared socket synchronization profile", { timeout: 250000 }, async t => {
  t.diagnostic(JSON.stringify(profile));
  let baseline;
  for (const mode of ["plain", "anchor", "external"]) {
    await t.test(mode, async sub => {
      const p95 = await run(sub, mode);
      if (mode === "plain") baseline = p95;
      else assert.ok(p95 - baseline <= 50, "room command p95 regression");
    });
  }
});

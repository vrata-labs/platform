import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import test, { type TestContext } from "node:test";
import { canonicalPluginDescriptor, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, type RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { getRoomPermissions } from "@vrata/shared-types";
import { createDocumentSurfaceGuard, SurfaceHandlerReplaced } from "../document-surface-guard.js";
import { latestVerifiedRoomSession, type VerifiedRoomSessionV2 } from "../identity-v2-session.js";
import { createConfigurationReader, type PluginAction, type ServerBinding } from "./configuration.js";
import { createRoomBindings, type ActiveBinding, type Member } from "./room-bindings.js";
import { createPluginMessages, motionFrameMinBytes, observeProfileQueue, pluginQueueObservers, profileWriteRate, sendRoomFrame } from "./messages.js";
import { applyAvatarReliableState, applyParticipantUpdate, connectParticipant, createRoomStateServer, relayAvatarPoseFrame, startRoomStateService } from "../index.js";

const session: VerifiedRoomSessionV2 = {
  roomId: "room", tenantId: "tenant", roomInstance: "a".repeat(32), participantId: "member", identityId: "id",
  sessionId: "session", authEpoch: 1, authorityRevision: 1, expiresAtSeconds: Math.floor(Date.now() / 1000) + 600,
  displayName: "Member", role: "member", permissions: getRoomPermissions("member")
};
const source = `
  export function init() {
    return {status:"accepted", state:{count:0, hidden:"private-state"}, publicView:0};
  }
  export function decide(state, command, context) {
    if (command.payload === 2 && state.lastActor !== context.actor) return {status:"rejected", reason:"actor_changed"};
    state.lastActor = context.actor;
    if (command.payload === 99) while (true) {}
    if (command.payload === 0) return {status:"rejected", reason:"illegal", response:77};
    state.count += command.payload;
    return {status:"accepted", state, publicView:state.count, response:88};
  }`;
const roomSha256 = createHash("sha256").update(source).digest("hex");
const number = { type: "number", minimum: 0, maximum: 100 } as const;
const counter: RoomPluginV2Manifest = {
  schemaVersion: 2, sdkApiVersion: 2, id: "counter", version: "1.0.0", displayName: "Counter",
  configSchema: { speed: { ...number, required: false } }, clientSha256: "0".repeat(64), roomSha256,
  channels: [{ owner: "room", name: "count", stateVersion: 1,
    commands: ["add", "reset"].map(name => ({ name, schemaVersion: 1, payloadSchema: number, outcomeSchema: number })),
    publicSnapshot: { schemaVersion: 1, schema: number } }]
};
const binding: ServerBinding = { bindingId: randomUUID(), packageId: randomUUID(), generation: 2, config: {},
  channels: [{ name: "count", readers: ["member", "host"], commands: [
    { name: "add", roles: ["member", "host"] }, { name: "reset", roles: ["host", "owner", "administrator"] }
  ] }],
  manifest: counter, roomSha256, descriptorSha256: "b".repeat(64), artifactSha256: "c".repeat(64) };

function fixture(t: TestContext, automatic = false) {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  t.mock.timers.enable({ apis: automatic ? ["setTimeout", "setInterval"] : ["setTimeout"] });
  const advance = (ms: number) => { time += ms; t.mock.timers.tick(ms); };
  const starts: ActiveBinding[] = [];
  const api = { revision: 3, bindings: [binding], source, unavailable: false, replaced: false, corrupt: false,
    recover: async (_id?: string, _participant?: string): Promise<object> => ({}),
    hidden: [] as string[],
    authorize: async (_body: { sessionToken: string; participantId: string; pluginRequest: {
      sessionId: string; readExternal?: true; writeExternal?: { command: ReturnType<typeof add>; expiresAtMs: number };
      authorize: { action: PluginAction; generation: number; revision: number; identityId: string; authorityRevision: number; leaseExpiresAtMs: number }
    } }, _signal: AbortSignal): Promise<Response | void> => {},
    activations: 0, snapshots: 0, modules: 0, issuedAt: () => Date.now(), lease: (_sessionId: string) => 4000,
    waitSnapshot: async (_sessionId: string, _signal: AbortSignal): Promise<Response | void> => {},
    wait: async (_id: string, _signal: AbortSignal): Promise<Response | void> => {} };
  const baseUrl = "http://localhost";
  const request: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.action === "observe") return Response.json({ generation: "6" });
    if (body.action === "activate") {
      api.activations++;
      return Response.json({ generation: "7" });
    }
    if (api.replaced) return Response.json({ error: "surface_handler_replaced" }, { status: 409 });
    if (api.unavailable) throw new Error("offline");
    const { sessionId, roomInstance, handler, module, authorize } = body.pluginRequest;
    if (authorize) {
      if (body.pluginRequest.recoverExternal) {
        assert.equal(authorize.action.kind, "outcome");
        const result = await api.recover(body.pluginRequest.recoverExternal.commandId, body.participantId);
        if (result instanceof Response) return result;
        return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, result });
      }
      const refusal = await api.authorize(body, init!.signal!);
      return refusal ?? Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs });
    }
    if (module) {
      api.modules++;
      const refusal = await api.wait(module.bindingId, init!.signal!);
      if (refusal) return refusal;
      return new Response(api.corrupt ? "bad" : api.source, {
        headers: { "x-room-sha256": createHash("sha256").update(api.source).digest("hex") }
      });
    }
    api.snapshots++;
    const revision = api.revision;
    const refusal = await api.waitSnapshot(sessionId, init!.signal!);
    if (refusal) return refusal;
    const issuedAtMs = api.issuedAt();
    return Response.json({ sessionId, roomInstance, handler, roomId: body.roomId, tenantId: session.tenantId,
      installedBindingIds: [...api.hidden, ...api.bindings.map(b => b.bindingId)],
      revision, bindings: api.bindings, issuedAtMs, leaseExpiresAtMs: issuedAtMs + api.lease(sessionId) });
  };
  const guard = createDocumentSurfaceGuard({ baseUrl, fetch: request, token: "test", onReplaced: () => rooms.dispose() });
  const read = createConfigurationReader({ baseUrl, internalToken: "test", guard, fetch: request });
  const rooms = createRoomBindings(read, instance => starts.push(instance));
  t.after(() => { rooms.dispose(); guard.dispose(); });
  return { api, guard, rooms, starts, advance, delayTimers: (ms: number) => { time += ms; } };
}

test("a short renewal uses another session before the next room poll", async t => {
  const { api, rooms, starts, advance } = fixture(t, true);
  const sessions: string[] = [];
  api.lease = id => {
    sessions.push(id);
    return id === "other" ? 500 : 4000;
  };
  const first = rooms.join(session, "first")!;
  rooms.join({ ...session, sessionId: "other" }, "second");
  await first.refresh();
  for (let i = 0; i < 7; i++) {
    advance(1000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(sessions.includes("other"));
  assert.ok(starts[0].current());
  assert.equal(api.modules, 1);
});

test("a longer session joining before renewAt keeps a short grant alive without restarting", async t => {
  const { api, rooms, starts, advance } = fixture(t, true);
  api.lease = () => ROOM_PLUGIN_LIMITS.bindingLeaseMs;
  const first = rooms.join(session, "first")!;
  await first.refresh();
  api.lease = id => id === session.sessionId ? 500 : 4000;
  for (let i = 0; i < 3; i++) {
    advance(1000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(api.snapshots, 2);
  advance(50);
  const second = rooms.join({ ...session, sessionId: "other", expiresAtSeconds: session.expiresAtSeconds + 60 }, "second")!;
  await second.refresh();
  advance(50);
  first.close();
  advance(400);
  assert.ok(starts[0].current());
  advance(500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.snapshots, 3);
  assert.equal(api.modules, 1);
  assert.equal(starts.length, 1);
});

test("a join during renewal takes over immediately when the renewing socket leaves", async t => {
  const { api, rooms, starts, advance } = fixture(t, true);
  api.lease = id => id === session.sessionId ? 2800 : 4000;
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const requests: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  api.waitSnapshot = async (id, signal) => {
    requests.push(id);
    if (id === session.sessionId) {
      await held;
      signal.throwIfAborted();
    }
  };
  advance(2000);
  await new Promise(resolve => setImmediate(resolve));
  advance(50);
  const second = rooms.join({ ...session, sessionId: "other" }, "second")!;
  await second.refresh();
  assert.deepEqual(requests, [session.sessionId]);
  advance(50);
  first.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [session.sessionId, "other"]);
  release();
  await new Promise(resolve => setImmediate(resolve));
  advance(900);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(starts[0].current());
  assert.equal(starts.length, 1);
  assert.equal(api.modules, 1);
});

test("renewal skips closing sockets in the same poll before their close events", async t => {
  const { api, rooms, starts, advance } = fixture(t, true);
  api.lease = id => id === session.sessionId ? 2800 : 4000;
  let open = true;
  const first = rooms.join(session, "first", () => open)!;
  await first.refresh();
  advance(100);
  await rooms.join({ ...session, sessionId: "other" }, "second")!.refresh();
  const requests: string[] = [];
  api.waitSnapshot = async id => { requests.push(id); };
  advance(900); // Run the first poll at 1000 ms, before renewal is due.
  advance(990);
  open = false;
  advance(10);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ["other"]);
  advance(10);
  first.close();
  advance(990);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(starts[0].current());
  assert.equal(starts.length, 1);
  assert.equal(api.modules, 1);
});

for (const lease of [4000, 2800])
test(`a closing requester hands off a stalled renewal before close and expiry (${lease} ms)`, async t => {
  const { api, rooms, starts, advance } = fixture(t, true);
  api.lease = id => id === session.sessionId ? lease : 4000;
  let open = true;
  await rooms.join(session, "first", () => open)!.refresh();
  await rooms.join({ ...session, sessionId: "other" }, "second")!.refresh();
  const requests: string[] = [];
  let pending!: AbortSignal;
  api.waitSnapshot = async (id, signal) => {
    requests.push(id);
    if (id === session.sessionId) {
      pending = signal;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    }
  };
  advance(2000);
  await new Promise(resolve => setImmediate(resolve));
  advance(100);
  open = false;
  advance((lease - 2000) / 2 - 100);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(pending.aborted);
  assert.deepEqual(requests, [session.sessionId, "other"]);
  advance((lease - 2000) / 2 + 100);
  assert.ok(starts[0].current());
  assert.equal(starts.length, 1);
  assert.equal(api.modules, 1);
});

test("a join before the last close event needs a fresh grant but retains state", async t => {
  const { api, rooms, starts } = fixture(t);
  let open = true;
  const first = rooms.join(session, "first", () => open)!;
  await first.refresh();
  const saved = await advanceCounter(starts[0], first.member);
  open = false;
  const next = rooms.join(session, "next")!;
  assert.equal(starts[0].current(), false);
  assert.ok(starts[0].signal.aborted);
  await next.refresh();
  first.close();
  assert.equal(api.snapshots, 2);
  assert.ok(starts[1].current());
  const restored = await starts[1].openQueue().read(next.member, "count");
  assert.equal(restored.status, "snapshot");
  assert.deepEqual(restored.snapshot, saved.snapshot);
});

test("a closing socket cannot replace the current room with a late snapshot", async t => {
  const { api, rooms, starts } = fixture(t);
  await rooms.join(session, "first")!.refresh();
  let open = true;
  api.waitSnapshot = async () => { open = false; };
  await rooms.join({ ...session, roomInstance: "d".repeat(32) }, "second", () => open)!.refresh();
  assert.equal(api.snapshots, 2);
  assert.equal(api.modules, 1);
  assert.ok(starts[0].current());
});

test("a late module cannot start while the last socket is closing", async t => {
  const { api, rooms, starts } = fixture(t);
  let open = true;
  api.bindings.push({ ...binding, bindingId: randomUUID(), generation: 3 });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  api.wait = async id => { if (id !== binding.bindingId) await held; };
  const member = rooms.join(session, "first", () => open)!;
  const pending = member.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(starts[0].current());
  open = false;
  assert.equal(starts[0].current(), false);
  release();
  await pending;
  assert.equal(api.modules, 2);
  assert.deepEqual(starts.map(instance => instance.binding.bindingId), [binding.bindingId]);
  assert.ok(starts[0].signal.aborted);
  member.close();
});

for (const [status, reason] of [[403, "room_paused"], [423, "room_paused"], [410, "access_expired"]] as const)
test(`room denial (${status}) immediately stops active and loading bindings on renewal`, async t => {
  const { api, rooms, starts, advance } = fixture(t);
  api.bindings.push({ ...binding, bindingId: randomUUID(), generation: 3 });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let download!: AbortSignal;
  api.wait = async (id, signal) => {
    if (id === binding.bindingId) return;
    download = signal;
    await held;
  };
  const member = rooms.join(session, "first")!;
  const loading = member.refresh();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(starts[0].current());
    advance(2000);
    api.waitSnapshot = async () => status === 403
      ? Response.json({ error: "room_access_denied", reason }, { status })
      : new Response(new ReadableStream(), { status });
    const renewal = member.refresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(starts[0].signal.aborted);
    assert.ok(download.aborted);
    await renewal;
  } finally {
    release();
    await loading;
  }
  assert.equal(starts.length, 1);
});

test("room denial during module delivery invalidates an outstanding snapshot", async t => {
  const { api, rooms, starts, advance } = fixture(t);
  const member = rooms.join(session, "first")!;
  await member.refresh();
  api.bindings.push({ ...binding, bindingId: randomUUID(), generation: ++api.revision });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let renewal!: Promise<void>;
  let request!: AbortSignal;
  api.wait = async () => {
    api.waitSnapshot = async (_, signal) => { request = signal; await held; };
    advance(2000);
    renewal = member.refresh();
    await new Promise(resolve => setImmediate(resolve));
    return Response.json({ error: "room_access_denied", reason: "room_closed" }, { status: 403 });
  };
  advance(2000);
  await member.refresh();
  release();
  await renewal;
  assert.ok(request.aborted);
  assert.ok(starts[0].signal.aborted);
  assert.equal(api.modules, 2);
});

test("a denied renewal hands off once before the rejected socket closes", async t => {
  const { api, rooms, starts, advance } = fixture(t, true);
  api.lease = id => id === session.sessionId ? 2800 : 4000;
  const first = rooms.join(session, "first")!;
  await first.refresh();
  advance(100);
  await rooms.join({ ...session, sessionId: "other" }, "second")!.refresh();
  const requests: string[] = [];
  api.waitSnapshot = async id => {
    requests.push(id);
    if (id === session.sessionId) return new Response(null, { status: 401 });
  };
  advance(1900);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [session.sessionId, "other"]);
  advance(100);
  first.close();
  advance(900);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(starts[0].current());
  assert.equal(starts.length, 1);
  assert.equal(api.modules, 1);
  rooms.join({ ...session, sessionId: "third" }, "third");
  api.waitSnapshot = async id => {
    requests.push(id);
    return new Response(null, { status: 401 });
  };
  advance(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.slice(2), ["other", "third"]);
  advance(2000);
  assert.ok(starts[0].signal.aborted);
});

test("a late download checks the shorter room deadline even when the expiry timer is delayed", async t => {
  const { api, rooms, starts, advance, delayTimers } = fixture(t);
  const member = rooms.join(session, "first")!;
  api.wait = async () => {
    advance(2100);
    api.lease = () => 500;
    await member.refresh();
    delayTimers(500);
  };
  await member.refresh();
  assert.equal(api.snapshots, 2);
  assert.equal(api.modules, 1);
  assert.equal(starts.length, 0);
});

test("skewed API timestamps cannot extend offline operation past the SDK limit", async t => {
  const { api, rooms, starts, advance } = fixture(t);
  api.lease = () => 30_000;
  const member = rooms.join(session, "first")!;
  await member.refresh();
  assert.ok(starts[0].current());
  api.unavailable = true;
  advance(ROOM_PLUGIN_LIMITS.bindingLeaseMs - 1);
  await member.refresh();
  assert.ok(starts[0].current());
  advance(1);
  assert.ok(starts[0].signal.aborted);
});

test("room plugins keep renewing while the document queue blocks socket polling", { timeout: 5000 }, async t => {
  const { api, guard, rooms, starts, advance } = fixture(t, true);
  const member = rooms.join(session, "first")!;
  const tick = async () => {
    advance(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
  await member.refresh(); // Initial admission, before the document queue stalls.
  assert.equal(starts.length, 1);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const mutation = guard.mutate(session.roomId, () => undefined, room => room, () => {
    entered();
    return held;
  });
  try {
    await blocked;
    for (let i = 0; i < 9; i++) await tick();
    assert.ok(api.snapshots >= 5);
    assert.equal(api.modules, 1);
    assert.ok(starts[0].current());
    member.close();
    const count = api.snapshots;
    await tick();
    assert.equal(api.snapshots, count);
    assert.ok(starts[0].signal.aborted);
  } finally {
    release();
    await mutation;
  }
});

test("room plugins share registration and one live binding across concurrent joins and reconnect", { timeout: 5000 }, async t => {
  const { api, guard, rooms, starts, advance } = fixture(t);
  const first = rooms.join(session, "first")!;
  const second = rooms.join({ ...session, sessionId: "other" }, "second")!;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const mutation = guard.mutate(session.roomId, () => undefined, room => room, () => held);
  try {
    await Promise.all([guard.warmUp(), first.refresh(), second.refresh()]);
    assert.equal(starts.length, 1, "plugin load does not wait for the document queue");
  } finally {
    release();
    await mutation;
  }
  assert.equal(api.activations, 1);
  assert.equal(api.snapshots, 1);
  assert.equal(api.modules, 1);
  assert.equal(starts[0].binding.generation, 2);
  assert.equal((await guard.registration())?.generation, "7");
  const saved = await advanceCounter(starts[0], first.member);
  first.close();
  advance(2200);
  api.revision++;
  await second.refresh();
  advance(2000);
  assert.ok(starts[0].current());
  assert.equal(api.modules, 1);
  second.close();
  assert.ok(starts[0].signal.aborted);
  const reconnect = rooms.join(session, "again")!;
  await reconnect.refresh();
  const restored = await starts[1].openQueue().read(reconnect.member, "count");
  assert.equal(restored.status, "snapshot");
  assert.deepEqual(restored.snapshot, saved.snapshot);
  advance(2200);
  api.replaced = true;
  await reconnect.refresh();
  assert.ok(starts[1].signal.aborted);
  await assert.rejects(guard.registration(), SurfaceHandlerReplaced);
  assert.equal(rooms.join(session, "again"), undefined);
});

test("room plugins renew independently of a slow module and cancel its download on removal", { timeout: 5000 }, async t => {
  const { api, rooms, starts, advance } = fixture(t);
  const other = { ...binding, bindingId: randomUUID(), packageId: randomUUID(), generation: 3 };
  api.bindings.push(other);
  const member = rooms.join(session, "first")!;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let download!: AbortSignal;
  api.wait = async (id, signal) => {
    if (id !== binding.bindingId) return;
    download = signal;
    await held;
  };
  const pending = member.refresh();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(starts[0]?.binding.bindingId, other.bindingId);
    advance(2100);
    await member.refresh();
    assert.equal(api.modules, 2);
    advance(2100);
    assert.ok(starts[0].current());
    api.revision++;
    api.bindings = [other];
    await member.refresh();
    assert.ok(download.aborted);
  } finally {
    release();
    await pending;
  }
  assert.equal(starts.length, 1);
});

test("room plugins reject stale configuration, disable immediately and stop at expiry while API is offline", async t => {
  const { api, rooms, starts, advance } = fixture(t);
  const member = rooms.join(session, "first")!;
  await member.refresh();
  advance(2100);
  api.bindings = [];
  api.revision = 2;
  await member.refresh();
  assert.ok(starts[0].current());
  advance(1000);
  api.revision = 4;
  await member.refresh();
  assert.ok(starts[0].signal.aborted);
  advance(2100);
  const revoked = binding;
  api.bindings = [revoked];
  api.revision = 5;
  await member.refresh();
  assert.equal(api.modules, 1, "an omitted generation cannot return even at a newer library revision");
  api.bindings = [{ ...binding, bindingId: randomUUID(), generation: 6 }];
  api.revision = 6;
  advance(2100);
  await member.refresh();
  assert.ok(starts[1].current());
  api.bindings = [revoked, { ...binding, bindingId: randomUUID(), generation: 7 }];
  api.revision = 7;
  advance(2100);
  await member.refresh();
  assert.ok(starts[1].signal.aborted);
  assert.equal(starts[2].binding.generation, 7);
  api.unavailable = true;
  advance(2100);
  await member.refresh();
  advance(1900);
  assert.ok(starts[2].signal.aborted);
  assert.equal(starts[2].current(), false);
  await member.refresh();
  assert.equal(starts.length, 3);
});

test("room plugins discard late modules and old state after recreation under the same name", async t => {
  const { api, rooms, starts, advance } = fixture(t);
  const original = rooms.join(session, "first")!;
  await original.refresh();
  const saved = await advanceCounter(starts[0], original.member);
  const recreated = { ...session, roomInstance: "d".repeat(32) };
  assert.throws(() => latestVerifiedRoomSession(session, recreated));
  const next = rooms.join(recreated, "second")!;
  api.revision = 2;
  api.corrupt = true;
  await next.refresh();
  assert.ok(starts[0].signal.aborted);
  assert.equal(starts.length, 1);
  api.corrupt = false;
  advance(2200);
  await next.refresh();
  const fresh = await starts[1].openQueue().read(next.member, "count");
  assert.equal(fresh.status, "snapshot");
  assert.equal(fresh.snapshot.payload, 0);
  assert.notEqual(fresh.snapshot.epoch, saved.snapshot.epoch);
  assert.equal(starts[1].scope.roomInstance, recreated.roomInstance);
  const delayed = rooms.join(session, "late")!;
  api.unavailable = true;
  await delayed.refresh();
  delayed.close();
  api.unavailable = false;
  assert.ok(starts[1].current(), "delayed old socket cannot evict the current room");
  api.bindings = [{ ...binding, generation: 3 }];
  api.revision = 3;
  advance(2200);
  api.wait = async () => { advance(4001); };
  await next.refresh();
  assert.ok(starts[1].signal.aborted);
  assert.equal(starts.length, 2);
  await original.refresh();
  assert.equal(api.modules, 4);
});

type Queue = ReturnType<ActiveBinding["openQueue"]>;
function key(queue: Queue, member: Member) {
  const issued = queue.issueKey(member, "count");
  assert.equal(issued.status, "issued");
  return issued;
}

const add = (epoch: number, expectedRevision = 0, payload = 1, commandId: string = randomUUID()) => ({
  sdkApiVersion: 2, kind: "command", direction: "host->room", channel: "count", name: "add",
  schemaVersion: 1, commandId, epoch, expectedRevision, payload
} as const);

interface WireFrame {
  type: string;
  requestId?: string;
  bindingId?: string;
  status?: string;
  commandId?: string;
  epoch?: number;
  snapshot?: { epoch: number; revision: number; payload: number };
  personal?: { payload: number };
  room?: { participants: { participantId: string; seq: number }[] };
}

async function wire(t: TestContext, profileRate = 0) {
  const assignment = { roomAdministratorRevision: 1, roomAdministratorAssignmentId: randomUUID() };
  let admitAdmin!: () => void;
  const admission = new Promise<void>(resolve => { admitAdmin = resolve; });
  const second = { ...binding, bindingId: randomUUID(), generation: 3 };
  const bindings = [binding, second];
  const checks = { denied: "", hold: "", release: undefined as (() => void) | undefined, verified: 0 };
  const api = createServer((request, response) => {
    // Keep Undici's idle HTTP timers out of the following tests with mocked clocks.
    response.setHeader("Connection", "close");
    if (request.url === "/api/internal/document-surface-guard") return void response.writeHead(404).end();
    let data = "";
    request.on("data", chunk => { data += chunk; });
    request.on("end", () => {
      const { roomId, participantId, pluginRequest } = JSON.parse(data);
      const roomInstance = roomId === "room" ? session.roomInstance : "b".repeat(32);
      const json = (body: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      const sessionId = `session-${participantId}`;
      if (!pluginRequest) {
        checks.verified++;
        if (participantId === "assigned") return void admission.then(() =>
          json({ ...session, sessionId, participantId, identityId: `identity-${participantId}`, ...assignment }));
        return json({ ...session, roomId, roomInstance, sessionId, participantId, identityId: `identity-${participantId}` });
      }
      if (pluginRequest.module) return response.writeHead(200, { "x-room-sha256": binding.roomSha256 }).end(source);
      const grant = pluginRequest.authorize;
      if (grant) {
        const answer = () => json({ allowed: participantId !== checks.denied, leaseExpiresAtMs: grant.leaseExpiresAtMs });
        if (grant.bindingId === binding.bindingId && grant.action.kind === checks.hold) {
          checks.hold = "";
          checks.release = answer;
          return;
        }
        return answer();
      }
      const issuedAtMs = Date.now();
      json({ tenantId: session.tenantId, roomId, roomInstance, sessionId,
        handler: pluginRequest.handler, revision: 3, installedBindingIds: bindings.map(b => b.bindingId),
        bindings, issuedAtMs, leaseExpiresAtMs: issuedAtMs + ROOM_PLUGIN_LIMITS.bindingLeaseMs });
    });
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const env = { API_INTERNAL_URL: process.env.API_INTERNAL_URL, VRATA_INTERNAL_SERVICE_TOKEN: process.env.VRATA_INTERNAL_SERVICE_TOKEN,
    ROOM_PLUGIN_PROFILE_BYTES_PER_SECOND: process.env.ROOM_PLUGIN_PROFILE_BYTES_PER_SECOND };
  process.env.ROOM_PLUGIN_PROFILE_BYTES_PER_SECOND = String(profileRate);
  process.env.API_INTERNAL_URL = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  process.env.VRATA_INTERNAL_SERVICE_TOKEN = "wire-fixture";
  const server = startRoomStateService(0, { readIdentityPolicy: async () => ({ minimumProtocolVersion: 2, roomRequiresV2: true }) });
  const sockets: WebSocket[] = [];
  t.after(async () => {
    await Promise.all(sockets.map(async socket => {
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = once(socket, "close");
      socket.terminate();
      await closed;
    }));
    await new Promise<void>(resolve => server.close(() => resolve()));
    const closed = once(api, "close");
    api.close();
    api.closeAllConnections();
    await closed;
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  await once(server, "listening");
  const wait = async (condition: () => boolean) => {
    for (let i = 0; i < 300; i++) {
      if (condition()) return;
      await delay(10);
    }
    assert.fail("plugin socket timeout");
  };
  const connect = async (participantId: string, roomId = "room", slow = false) => {
    let transport!: Duplex;
    server.once("upgrade", (_, socket) => { transport = socket; });
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}?roomId=${roomId}&participantId=${participantId}`;
    const socket = new WebSocket(`${url}&accessToken=rs2.fixture`, { headers: slow ? { "x-vrata-slow-viewer": "1" } : {} });
    sockets.push(socket);
    const frames: WireFrame[] = [];
    socket.on("message", data => frames.push(JSON.parse(String(data))));
    await once(socket, "open");
    let next = 0;
    const send = (kind: string, target = binding, extra: object = {}) => {
      const requestId = String(++next);
      socket.send(JSON.stringify({ type: "room_plugin", version: 1, requestId, kind,
        bindingId: target.bindingId, generation: target.generation, channel: "count", ...extra }));
      return requestId;
    };
    const receive = async (id: string, index = 0) => {
      const match = () => frames.filter(f => f.type === "room_plugin" && f.requestId === id)[index];
      await wait(() => !!match());
      return match();
    };
    if (participantId === "assigned") {
      const hello = send("hello");
      const early = send("subscribe");
      await wait(() => checks.verified > 0);
      admitAdmin();
      assert.equal((await receive(hello)).status, "ready");
      assert.equal((await receive(early)).status, "denied");
    }
    await wait(() => frames.some(frame => frame.type === "room_state"));
    const subscribe = async (target = binding) => {
      for (let i = 0; i < 50; i++) {
        const frame = await receive(send("subscribe", target));
        if (frame.status === "unavailable") { await delay(10); continue; }
        assert.equal(frame.status, "snapshot");
        return frame;
      }
      assert.fail("binding unavailable");
    };
    const command = async (target: ServerBinding, revision: number) => {
      const issued = await receive(send("key", target));
      assert.equal(issued.status, "issued");
      assert.ok(!("until" in issued));
      assert.ok(issued.commandId && issued.epoch !== undefined);
      const input = add(issued.epoch, revision, 1, issued.commandId);
      return { input, result: receive(send("command", target, { input })) };
    };
    return { socket, transport, frames, send, receive, subscribe, command };
  };
  return { connect, checks, second, wait };
}

test("profile limits single and batched TCP writes through completion only for the selected viewer", async t => {
  assert.equal(profileWriteRate(), 0);
  assert.throws(() => profileWriteRate("-1"));
  const { connect, wait } = await wire(t, 8192);
  const fast = await connect("fast");
  const slow = await connect("slow", "room", true);
  assert.ok(slow.frames.some(f => f.type === "profile_write_rate"));
  assert.ok(!fast.frames.some(f => f.type === "profile_write_rate"));
  // Two real text frames of 2048 bytes each, the second split across corked writes.
  const frame = Buffer.concat([Buffer.from([0x81, 126, 7, 252]), Buffer.from('{"type":"probe"}'.padEnd(2044))]);
  const start = performance.now();
  const finished: number[] = [];
  const record = () => { finished.push(performance.now() - start); };
  slow.transport.write(frame, record);
  slow.transport.cork();
  slow.transport.write(frame.subarray(0, 4));
  slow.transport.write(frame.subarray(4), record);
  slow.transport.uncork();
  fast.transport.write(frame);
  const count = (viewer: typeof slow) => viewer.frames.filter(f => f.type === "probe").length;
  await wait(() => count(fast) === 1);
  assert.equal(count(slow), 0);
  assert.deepEqual(finished, []);
  await wait(() => count(slow) === 2 && finished.length === 2);
  assert.ok(finished[0] >= 250 && finished[1] >= 500);
  slow.socket.send(JSON.stringify({ type: "profile_queue" }));
  await wait(() => slow.frames.some(f => f.type === "profile_queue"));
});

test("70 seconds at 8 KiB/s: presence and pose bursts cannot displace reliable responses", t => {
  const member = fixture(t).rooms.join(session, "first")!;
  const room = createRoomStateServer();
  const writes: Array<{ remaining: number; finish(): void }> = [];
  let replies = 0, reliable = 0, moving = false, revision = 0, echoes = 0;
  const transport = {
    OPEN: WebSocket.OPEN, readyState: WebSocket.OPEN, bufferedAmount: 0,
    terminate() { assert.fail("profile queue overflow"); },
    send(data: string, done: () => void) {
      const size = Buffer.byteLength(data) + 4;
      this.bufferedAmount += size;
      writes.push({ remaining: size, finish() {
        const frame = JSON.parse(data);
        if (frame.status === "ready") replies++;
        if (frame.status === "snapshot") revision = frame.snapshot.revision;
        if (frame.reliableState?.avatarId === "profile") reliable++;
        done();
      } });
    }
  };
  const socket = transport as unknown as WebSocket;
  const metrics = observeProfileQueue(socket);
  const dispatch = createPluginMessages(socket);
  const actors = [randomUUID(), randomUUID(), randomUUID()];
  const peer = (id: string) => ({ OPEN: WebSocket.OPEN, readyState: WebSocket.OPEN, bufferedAmount: 1,
    send(data: string) {
      if (JSON.parse(data).reliableState?.participantId === id) echoes++;
    } }) as unknown as WebSocket;
  for (const id of actors) connectParticipant(room, "room", id, peer(id));
  connectParticipant(room, "room", "slow", socket);
  const hand = { x: 0, y: 1, z: 2, gesture: 0 };
  function transmit(budget: number) {
    while (writes.length && budget > 0) {
      const bytes = Math.min(writes[0].remaining, budget);
      transport.bufferedAmount -= bytes;
      budget -= bytes;
      writes[0].remaining -= bytes;
      if (!writes[0].remaining) writes.shift()!.finish();
    }
  }
  for (let tick = 0; tick < 2800; tick++) {
    if (tick === 1600) {
      const late = randomUUID();
      actors.push(late);
      connectParticipant(room, "room", late, peer(late));
    }
    const state = { avatarId: "desktop-standard", recipeVersion: 1, inputMode: "desktop",
      seated: false, muted: true, audioActive: false, updatedAt: new Date(tick * 25).toISOString() };
    for (const participantId of actors) {
      if (tick % 5 === 0) {
        const transform = { x: 0, y: 0, z: 4, yaw: 0 };
        applyParticipantUpdate(room, "room", { participantId, seq: tick + 1, clientTimeMs: tick * 25,
          displayName: "Observer", mode: "desktop", rootTransform: transform, bodyTransform: { ...transform, y: .92 },
          headTransform: { ...transform, y: 1.6, pitch: 0 }, audioJoined: false, muted: true, speaking: false,
          activeMedia: { audio: false, screenShare: false }, updatedAt: state.updatedAt });
        applyAvatarReliableState(room, "room", participantId, { ...state, participantId });
      }
      if (tick % 2 === 0) relayAvatarPoseFrame(room, "room", participantId, { seq: tick, sentAtMs: tick * 25, flags: 0,
        root: { ...hand, yaw: 0, vx: 0, vz: 0 }, head: hand, leftHand: hand, rightHand: hand,
        locomotion: { mode: 0, speed: 0, angularVelocity: 0 } });
    }
    if (!moving && tick % 2 === 0) {
      moving = true;
      sendRoomFrame(socket, '{"status":"measurement"}'.padEnd(1024), () => { moving = false; });
    }
    if (tick % 20 === 0) {
      applyAvatarReliableState(room, "room", actors[0], { ...state, participantId: actors[0], avatarId: "profile", muted: tick % 40 === 0 });
    }
    if (tick % 40 === 2) {
      sendRoomFrame(socket, JSON.stringify({ type: "room_plugin", status: "snapshot",
        snapshot: { epoch: 1, revision: Math.floor(tick / 40) + 1 } }).padEnd(512));
      const frame = { version: 1, kind: "hello", requestId: String(tick) };
      dispatch(frame, JSON.stringify(frame), member);
    }
    transmit(8192 / 40);
  }
  assert.equal(echoes, (70 * 3 + 30) * 8 + 140);
  assert.equal(revision, 70);
  assert.equal(replies, 70);
  // The final ordinary echo has only half a second before the measurement ends.
  transmit(8192);
  assert.equal(reliable, 140);
  t.diagnostic(JSON.stringify(metrics()));
  assert.ok(metrics().maxBytes < ROOM_PLUGIN_LIMITS.messageBytes * ROOM_PLUGIN_LIMITS.requestQueueSize);
});

test("a viewer cannot activate the profile on a default server", async t => {
  const viewer = await (await wire(t)).connect("slow", "room", true);
  assert.ok(!viewer.frames.some(f => f.type === "profile_write_rate"));
});

test("plugin sockets: reject malformed bytes and JSON without logging the body", async t => {
  const { connect } = await wire(t);
  const writer = await connect("writer");
  await writer.subscribe();
  const { epoch, commandId } = await writer.receive(writer.send("key"));
  assert.ok(epoch !== undefined && commandId);
  const data = Buffer.from(JSON.stringify({ type: "room_plugin", version: 1, kind: "command", requestId: "bad",
    bindingId: binding.bindingId, generation: binding.generation, channel: "count",
    input: add(epoch, 0, 1, commandId), note: "marker" }));
  data[data.indexOf("marker")] = 0xff;
  const logs: string[] = [];
  const stringify = JSON.stringify;
  t.mock.method(JSON, "stringify", function(value: { service?: string }) {
    const text = Reflect.apply(stringify, JSON, arguments);
    if (value?.service === "room-state") logs.push(text);
    return text;
  });
  writer.socket.send(data);
  writer.socket.send('{"type":"room_plugin","input":{"payload":PRIVATE_MARKER}}');
  assert.equal((await writer.subscribe()).snapshot?.revision, 0);
  assert.equal((await writer.receive(writer.send("outcome", binding, { commandId }))).status, "unknown");
  assert.doesNotMatch(logs.join(""), /PRIVATE_MARKER/);
  assert.equal(logs.filter(line => line.includes("invalid_socket_json")).length, 2);
});

test("plugin sockets: validate every envelope before version selection and subscription changes", async t => {
  const { connect } = await wire(t);
  const writer = await connect("writer");
  const initial = await writer.subscribe();
  const move = await writer.command(binding, 0);
  assert.equal((await move.result).status, "accepted");
  for (const kind of ["hello", "subscribe", "unsubscribe", "key", "command", "outcome"]) {
    const frame = JSON.stringify({ type: "room_plugin", version: 1, kind, requestId: kind,
      bindingId: binding.bindingId, generation: binding.generation, channel: "count",
      commandId: move.input.commandId, input: move.input });
    writer.socket.send(`{"\\u0076ersion":999,${frame.slice(1)}`);
    assert.equal((await writer.receive(kind)).status, "invalid");
  }
  const extra = { note: " ".repeat(2 * ROOM_PLUGIN_LIMITS.messageBytes) };
  assert.equal((await writer.receive(writer.send("subscribe", binding, extra))).status, "invalid");
  assert.equal((await (await writer.command(binding, 1)).result).status, "accepted");
  assert.equal((await writer.receive(initial.requestId!, 2)).snapshot?.revision, 2);
});

test("plugin sockets: validate original command bytes before binding a key or advancing revision", async t => {
  const { connect } = await wire(t);
  const writer = await connect("writer");
  await writer.subscribe();
  const { epoch, commandId } = await writer.receive(writer.send("key"));
  assert.ok(epoch !== undefined && commandId);
  const input = JSON.stringify(add(epoch, 0, 1, commandId));
  const padding = " ".repeat(ROOM_PLUGIN_LIMITS.messageBytes - Buffer.byteLength(input));
  const sendRaw = (requestId: string, command: string) => {
    const header = JSON.stringify({ type: "room_plugin", version: 1, kind: "command", requestId,
      bindingId: binding.bindingId, generation: binding.generation, channel: "count" });
    writer.socket.send(`${header.slice(0, -1)},"\\u0069nput" : ${command},"note":"} \\"input\\" {"}`);
    return writer.receive(requestId);
  };
  const duplicate = await sendRaw("duplicate", input.replace('"payload":', '"payload":0,"payload":'));
  const oversized = await sendRaw("oversized", `{ ${padding}${input.slice(1)}`);
  assert.deepEqual([duplicate.status, oversized.status], ["invalid", "invalid"]);
  assert.equal((await writer.subscribe()).snapshot?.revision, 0);
  assert.equal((await writer.receive(writer.send("outcome", binding, { commandId }))).status, "unknown");
  assert.equal((await sendRaw("boundary", `{${padding}${input.slice(1)}`)).snapshot?.revision, 1);
});

test("plugin sockets: early administrator hello and cancelled reads behind a blocked subscriber", async t => {
  const { connect, checks, wait } = await wire(t);
  const admin = await connect("assigned");
  await admin.subscribe();
  const other = await connect("other");
  const reader = await connect("reader");
  checks.hold = "subscribe";
  const held = admin.send("subscribe");
  await wait(() => !!checks.release);
  for (let i = 1; i < ROOM_PLUGIN_LIMITS.requestQueueSize; i++) other.send("subscribe");
  assert.equal((await other.receive(other.send("unsubscribe"))).status, "unsubscribed");
  const next = reader.send("subscribe");
  assert.equal((await reader.receive(reader.send("hello"))).status, "ready");
  checks.release!();
  assert.equal((await admin.receive(held)).status, "snapshot");
  assert.equal((await reader.receive(next)).status, "snapshot");
  assert.ok(!other.frames.some(frame => frame.status === "snapshot"));
});

test("plugin sockets: join during commit, independent presence and binding, private recovery, revocation", { timeout: 20000 }, async t => {
  const { connect, checks, second, wait } = await wire(t);
  const a = await connect("writer");
  const b = await connect("reader");
  const before = checks.verified;
  assert.equal((await a.receive(a.send("hello", binding, { version: 999 }))).status, "unsupported");
  assert.equal((await a.receive(a.send("hello"))).status, "ready");
  assert.ok(checks.verified >= before + 2);
  assert.equal((await a.receive(a.send("subscribe", binding, { generation: 1 }))).status, "unavailable");
  const initial = await a.subscribe();
  assert.equal(initial.snapshot?.revision, 0);
  const other = await a.subscribe(second);
  checks.hold = "command";
  const move = await a.command(binding, 0);
  await wait(() => !!checks.release);
  const join = b.send("subscribe");
  // This ack fences the preceding subscribe through the ordered socket bridge.
  assert.equal((await b.receive(b.send("hello"))).status, "ready");
  a.socket.send(JSON.stringify({ type: "participant_update", participant: { seq: 42 } }));
  await wait(() => b.frames.some(f => f.room?.participants.some(p => p.participantId === "writer" && p.seq === 42)));
  assert.equal((await (await a.command(second, 0)).result).status, "accepted");
  assert.equal((await a.receive(other.requestId!, 1)).snapshot?.revision, 1);
  assert.ok(!b.frames.some(f => f.type === "room_plugin" && f.bindingId));
  checks.release!();
  const accepted = await move.result;
  assert.ok(!("until" in accepted));
  assert.equal(accepted.personal?.payload, 88);
  const joined = await b.receive(join);
  assert.deepEqual(joined.snapshot, accepted.snapshot);
  assert.equal(joined.snapshot?.revision, 1);
  assert.equal(joined.snapshot?.epoch, initial.snapshot?.epoch);
  assert.equal((await a.receive(initial.requestId!, 1)).snapshot?.revision, 1);
  const commandId = move.input.commandId;
  assert.equal((await b.receive(b.send("outcome", binding, { commandId }))).status, "invalid");
  assert.equal((await a.receive(a.send("command", binding, { input: move.input }))).status, "accepted");
  // A replaced subscribe must release its queue slot even if the API never answers.
  checks.release = undefined;
  checks.hold = "subscribe";
  const replaced = b.send("subscribe");
  await wait(() => !!checks.release);
  const again = await b.subscribe();
  assert.ok(!b.frames.some(f => f.requestId === replaced));
  assert.deepEqual(again.snapshot, joined.snapshot);
  assert.equal((await (await a.command(binding, 1)).result).status, "accepted");
  assert.equal((await b.receive(again.requestId!, 1)).snapshot?.revision, 2);
  assert.equal(b.frames.filter(f => f.requestId === join).length, 1);
  checks.denied = "reader";
  assert.equal((await (await a.command(binding, 2)).result).status, "accepted");
  assert.equal((await b.receive(again.requestId!, 2)).status, "revoked");
  assert.ok(!b.frames.some(f => f.personal || f.snapshot && f.snapshot.revision > 2));
  assert.ok(!JSON.stringify(b.frames).includes("private-state"));
  assert.ok(!b.frames.some(f => f.room && JSON.stringify(f.room).includes(binding.bindingId)));
  const closed = once(a.socket, "close");
  a.socket.close();
  await closed;
  const resumed = await connect("writer");
  assert.equal((await resumed.subscribe()).snapshot?.revision, 3);
  assert.equal((await resumed.receive(resumed.send("outcome", binding, { commandId }))).personal?.payload, 88);
});

test("plugin sockets: saturated writer still gets room acknowledgements and cannot reach a neighboring room", { timeout: 15000 }, async t => {
  const { connect, checks, wait } = await wire(t);
  const writer = await connect("writer");
  const neighbor = await connect("writer", "neighbor");
  const initial = await writer.subscribe();
  const other = await neighbor.subscribe();
  assert.notEqual(initial.snapshot!.epoch, other.snapshot!.epoch);
  const keys = await Promise.all(Array.from({ length: ROOM_PLUGIN_LIMITS.requestQueueSize + 2 },
    () => writer.receive(writer.send("key"))));
  const submit = (key: WireFrame, payload = 1) => {
    assert.equal(key.status, "issued");
    return writer.receive(writer.send("command", binding, { input: add(key.epoch!, 0, payload, key.commandId!) }));
  };
  // The infinite guest loop must time out without changing the position.
  assert.equal((await submit(keys.shift()!, 99)).status, "failed");
  checks.hold = "command";
  const firstKey = keys.shift()!;
  const first = submit(firstKey);
  await wait(() => !!checks.release);
  const rest = keys.map(key => submit(key));
  assert.equal((await rest.pop()!).status, "busy");
  writer.socket.send(JSON.stringify({ type: "participant_update", participant: { seq: 73 } }));
  await wait(() => writer.frames.some(f => f.room?.participants.some(p => p.seq === 73)));
  assert.equal((await neighbor.receive(neighbor.send("outcome", binding, { commandId: keys[0].commandId }))).status, "invalid");
  assert.equal((await (await neighbor.command(binding, 0)).result).status, "accepted");
  checks.release!();
  assert.equal((await first).status, "accepted");
  assert.ok((await Promise.all(rest)).every(reply => reply.status === "conflict"));
  const outcome = { commandId: firstKey.commandId };
  assert.equal((await writer.receive(writer.send("outcome", binding, outcome))).status, "accepted");
  assert.equal((await neighbor.receive(neighbor.send("outcome", binding, outcome))).status, "invalid");
  assert.equal((await neighbor.receive(other.requestId!, 1)).snapshot?.epoch, other.snapshot!.epoch);
  assert.ok(!neighbor.frames.some(f => f.snapshot?.epoch === initial.snapshot!.epoch || f.room?.participants.some(p => p.seq === 73)));
  assert.ok(!writer.frames.some(f => f.snapshot?.epoch === other.snapshot!.epoch));
});

test("plugin sockets: bound unfinished writes on a stalled subscriber and keep the other connection live", { timeout: 15000 }, async t => {
  const { connect } = await wire(t);
  const slow = await connect("slow");
  const fast = await connect("fast");
  await slow.subscribe();
  const first = await fast.subscribe();
  // Hold real server writes below ws, including their completion callbacks.
  slow.transport.cork();
  const closed = once(slow.socket, "close");
  for (let i = 0; i < ROOM_PLUGIN_LIMITS.requestQueueSize; i++) slow.send("hello");
  assert.equal((await (await fast.command(binding, 0)).result).status, "accepted");
  await closed;
  assert.equal((await fast.receive(first.requestId!, 1)).snapshot?.revision, 1);
  assert.equal((await fast.subscribe()).snapshot?.revision, 1);
  const id = fast.send("unsubscribe");
  assert.equal((await fast.receive(id)).status, "unsubscribed");
  assert.equal((await (await fast.command(binding, 1)).result).status, "accepted");
  assert.equal((await fast.subscribe()).snapshot?.revision, 2);
  assert.equal(fast.frames.filter(f => f.status === "snapshot").length, 4);
});

function send(queue: Queue, member: Member, epoch: number, revision = 0, payload = 1) {
  return queue.command(member, add(epoch, revision, payload, key(queue, member).commandId));
}

async function advanceCounter(binding: ActiveBinding, member: Member) {
  const queue = binding.openQueue();
  const initial = await queue.read(member, "count");
  assert.equal(initial.status, "snapshot");
  const changed = await send(queue, member, initial.snapshot.epoch, 0, 4);
  assert.equal(changed.status, "accepted");
  assert.equal(changed.snapshot.payload, 4);
  return { status: "snapshot", snapshot: changed.snapshot };
}

async function running(t: TestContext) {
  const f = fixture(t);
  const first = f.rooms.join(session, "first")!;
  await first.refresh();
  const queue = f.starts[0].openQueue();
  const initial = await queue.read(first.member, "count");
  assert.equal(initial.status, "snapshot");
  return { ...f, first, member: first.member, queue, epoch: initial.snapshot.epoch };
}

function recordingSocket(onFrame: (frame: WireFrame) => void) {
  return {
    readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN, bufferedAmount: 0,
    send(data: string, done: () => void) { onFrame(JSON.parse(data)); done(); }
  } as unknown as WebSocket;
}

function externalBinding(original: ServerBinding): ServerBinding {
  const { roomSha256: _hash, ...base } = original;
  const { roomSha256: _module, ...manifest } = base.manifest;
  return { ...base, channels: base.channels.map(c => ({ ...c, commands: [] })),
    manifest: { ...manifest, capabilities: manifest.capabilities?.filter(c =>
      c.capability !== "shared.command.send" && c.capability !== "room.execute"), channels: manifest.channels!.map(c => ({
      ...c, owner: "external", connection: "model", protocolVersion: 2
    })) } };
}

function externalWriter(t: TestContext) {
  const f = fixture(t);
  const writer = externalBinding(binding);
  f.api.bindings = [{ ...writer, externalCommandEnabled: true, channels: binding.channels, manifest: { ...writer.manifest, capabilities: [
    { name: "read", capability: "shared.snapshot.read", required: true, version: 1, access: "read" },
    { name: "send", capability: "shared.command.send", required: true, version: 1, access: "write" }
  ] } }];
  const snapshot = { sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "count",
    schemaVersion: 1, epoch: 5, revision: 0, payload: 0 };
  f.api.recover = async () => ({ snapshot, pending: [], connection: randomUUID() });
  return { ...f, snapshot };
}

test("external motion: synchronous rewinds cannot starve another channel on the same socket", async t => {
  const { api, rooms, advance } = fixture(t);
  const base = externalBinding(binding);
  const names = ["count", "other"];
  api.bindings = [{ ...base, channels: names.map(name => ({ ...base.channels[0], name })),
    manifest: { ...base.manifest, channels: names.map(name => ({ ...base.manifest.channels![0], name })),
      capabilities: [{ name: "read", capability: "shared.snapshot.read", required: true, version: 1, access: "read" },
        ...names.map(name => ({ name, capability: "motion.stream.read", required: true, version: 1, access: "read" as const }))] } }];
  const actor = rooms.join(session, "viewer")!;
  await actor.refresh();
  const origin = Date.now() - 1000;
  let tick = 1;
  api.authorize = async ({ pluginRequest: { authorize, readExternal } }) => {
    if (!readExternal) return;
    const channel = authorize.action.channel;
    const rewind = channel === "count";
    const seriesId = rewind ? `run${tick}` : "steady";
    return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs,
      snapshot: { sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel, schemaVersion: 1,
        epoch: 1, revision: 0, payload: 0 },
      motion: { seriesId, referenceTimeMs: rewind ? origin + tick * 50 : origin, seqBoundary: 0, intervalMs: 50,
        measurement: { sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: channel, schemaVersion: 1,
          seriesId, seq: rewind ? 1 : tick, sampleTimeMs: origin + tick * 50 + 1,
          payload: { position: [1, 2, 3], orientation: [0, 0, 0, 1] } } } });
  };
  const frames: string[] = [];
  let release: (() => void) | undefined;
  const dispatch = createPluginMessages({ readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN, bufferedAmount: 0,
    send(data: string, done: () => void) {
      const { status, seriesId, measurement } = JSON.parse(data);
      if (status === "motion_snapshot") {
        frames.push(seriesId);
        assert.equal(release, undefined);
        release = done;
      } else {
        if (measurement) frames.push(`${measurement.seriesId}:${measurement.seq}`);
        done();
      }
    } } as unknown as WebSocket);
  for (const channel of names) {
    const request = { version: 1, kind: "subscribe", bindingId: binding.bindingId, generation: binding.generation,
      channel, requestId: channel };
    dispatch(request, JSON.stringify(request), actor);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frames, ["run1", "run1:1"]);
  const finish = () => {
    const done = release;
    release = undefined;
    assert.ok(done);
    done();
  };
  for (tick = 2; tick <= 4; tick++) {
    advance(50);
    await new Promise(resolve => setImmediate(resolve));
    finish();
  }
  assert.deepEqual(frames, ["run1", "run1:1", "steady", "steady:2", "steady:3", "run3", "run3:1",
    "steady:4", "run4", "run4:1"]);
  finish();
});

test("external motion shares a cut, coalesces only unsent samples and fences rewind, overflow and disconnect", async t => {
  const { api, snapshot, rooms, advance, starts } = externalWriter(t);
  const [writer] = api.bindings;
  api.bindings = [{ ...writer, manifest: { ...writer.manifest, capabilities: [...writer.manifest.capabilities!,
    { name: "count", capability: "motion.stream.read", required: true, version: 1, access: "read" }] } }];
  const first = rooms.join(session, "first")!;
  const second = rooms.join({ ...session, sessionId: "second" }, "second")!;
  await first.refresh();
  const origin = Date.now() - 1500;
  const intervalMs = 50;
  const fields = { version: 1, bindingId: binding.bindingId, generation: binding.generation, channel: "count", requestId: "1" };
  let reads = 0;
  let offline = false;
  const frame = (seriesId: string, referenceTimeMs: number, seq: number) => ({
    seriesId, referenceTimeMs, seqBoundary: 0, intervalMs,
    measurement: { sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: "count", schemaVersion: 1,
      seriesId, seq, sampleTimeMs: referenceTimeMs + seq, payload: { position: [1, 2, 3], orientation: [0, 0, 0, 1] } }
  });
  type Frame = ReturnType<typeof frame>;
  let motion: Omit<Frame, "measurement"> & { measurement?: Frame["measurement"] } = frame("a", origin, 1);
  let holdGrant: Promise<void> | undefined;
  let holdDecision: Promise<void> | undefined;
  api.authorize = async ({ pluginRequest: { authorize, readExternal, writeExternal } }) => {
    if (writeExternal) {
      const status = holdGrant || holdDecision ? "accepted" : "rejected";
      if (status === "accepted") snapshot.revision++;
      await holdDecision;
      const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: writeExternal.command.commandId,
        status, payload: 77 };
      return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs,
        result: { status, personal, snapshot } });
    }
    if (!readExternal) {
      if (authorize.action.kind === "subscribe") await holdGrant;
      return;
    }
    if (offline) throw Error();
    reads++;
    return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot, motion });
  };
  const tick = async (next: typeof motion) => {
    motion = next;
    advance(intervalMs);
    await new Promise(resolve => setImmediate(resolve));
  };
  assert.equal(motionFrameMinBytes(), 0);
  for (const invalid of ["-1", "1.5", "NaN", "999999"]) assert.throws(() => motionFrameMinBytes(invalid));
  function viewer(actor: typeof first, slow: boolean) {
    const sizes: number[] = [];
    const frames: (WireFrame & { seriesId?: string; measurement?: Frame["measurement"] })[] = [];
    const held: (() => void)[] = [];
    const socket = { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN, bufferedAmount: 0, holdAll: false, terminated: false,
      terminate() { this.terminated = true; },
      send(data: string, done: () => void) {
        const body = JSON.parse(data);
        if (body.measurement) sizes.push(Buffer.byteLength(data));
        frames.push(body);
        if (socket.holdAll || (slow && body.measurement)) held.push(done);
        else done();
      } };
    const dispatch = createPluginMessages(socket as unknown as WebSocket, slow ? motionFrameMinBytes("1024") : 0);
    const send = (kind: string, input?: ReturnType<typeof add>) => {
      const request = { ...fields, kind, input };
      dispatch(request, JSON.stringify(request), actor);
    };
    send("subscribe");
    return { frames, sizes, send, socket, release: () => held.shift()!(), drain() { while (held.length) held.shift()!(); },
      samples: () => frames.flatMap(f => f.measurement ? [`${f.measurement.seriesId}${f.measurement.seq}`] : []) };
  }
  const slow = viewer(first, true);
  const fast = viewer(second, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(slow.frames.map(f => f.status), ["snapshot", "motion_snapshot", "measurement"]);
  assert.deepEqual(slow.sizes, [1024]);
  assert.equal(fast.sizes[0], Buffer.byteLength(JSON.stringify(fast.frames.at(-1))));
  assert.ok(fast.sizes[0] < 1024);
  assert.equal(reads, 1);
  await tick(frame("a", origin, 2));
  await tick(frame("a", origin, 3));
  await tick(frame("a", origin, 2));
  await tick(frame("a", origin, 3));
  assert.deepEqual(fast.samples(), ["a1", "a2", "a3"]);
  assert.deepEqual(slow.samples(), ["a1"]);
  slow.release();
  assert.deepEqual(slow.samples(), ["a1", "a3"]);
  await tick(frame("a", origin, 4));
  await tick(frame("b", origin + 500, 1));
  slow.release();
  assert.deepEqual(slow.samples(), ["a1", "a3", "b1"]);
  assert.deepEqual(slow.frames.filter(f => f.seriesId).map(f => f.seriesId), ["a", "b"]);
  slow.socket.bufferedAmount = (ROOM_PLUGIN_LIMITS.requestQueueSize - 1) * ROOM_PLUGIN_LIMITS.messageBytes;
  await tick(frame("b", origin + 500, 2));
  slow.release();
  slow.send("key");
  assert.equal(slow.frames.at(-1)?.status, "issued");
  slow.send("command", add(snapshot.epoch, snapshot.revision, 0, slow.frames.at(-1)!.commandId!));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slow.frames.at(-1)?.status, "rejected");
  assert.equal(slow.frames.at(-1)?.personal?.payload, 77);
  slow.socket.bufferedAmount = 0;
  await tick(frame("b", origin + 500, 3));
  assert.deepEqual(slow.frames.slice(-2).map(f => f.status), ["motion_snapshot", "measurement"]);
  assert.deepEqual(slow.samples(), ["a1", "a3", "b1", "b3"]);
  assert.deepEqual(fast.frames.filter(f => f.snapshot).map(f => f.snapshot!.revision), [0]);
  assert.equal(reads, 9);
  await tick(frame("b", origin + 500, 4));
  slow.send("unsubscribe");
  slow.release();
  assert.equal(slow.frames.at(-1)?.status, "unsubscribed");
  offline = true;
  await tick(frame("b", origin + 500, 5));
  assert.equal(fast.frames.at(-1)?.status, "failed");
  offline = false;
  fast.send("subscribe");
  await tick(frame("a", origin, 99));
  assert.equal(fast.frames.at(-1)?.status, "failed");
  fast.send("subscribe");
  await tick(frame("b", origin + 500, 6));
  assert.deepEqual(fast.frames.slice(-3).map(f => f.status), ["snapshot", "motion_snapshot", "measurement"]);
  assert.equal(fast.samples().at(-1), "b6");
  slow.send("subscribe");
  await new Promise(resolve => setImmediate(resolve));
  await tick(frame("b", origin + 500, 5));
  assert.equal(slow.frames.at(-1)?.status, "motion_snapshot");
  await tick(frame("b", origin + 500, 6));
  assert.equal(slow.samples().at(-1), "b6");
  slow.release();
  await tick(frame("b", origin + 500, 6));
  for (const viewer of [slow, fast]) assert.equal(viewer.samples().filter(id => id === "b6").length, 1);
  await tick(frame("b", origin + 500, 10));
  await tick(frame("b", origin + 500, 11));
  await tick(frame("b", origin + 500, 9));
  slow.release();
  assert.equal(slow.samples().at(-1), "b10");
  await tick(frame("b", origin + 500, 11));
  await tick(frame("b", origin + 500, 12));
  // The new GET invalidates the queued sample even before this reader's grant returns.
  let resume!: () => void;
  holdGrant = new Promise(resolve => { resume = resolve; });
  await tick({ ...motion, measurement: undefined });
  slow.release();
  assert.equal(slow.samples().at(-1), "b11");
  resume();
  await new Promise(resolve => setImmediate(resolve));

  // Only the first reader sees C before a concurrent POST advances control.
  holdGrant = new Promise(resolve => { resume = resolve; });
  await tick(frame("c", origin + 700, 1));
  assert.equal(fast.samples().at(-1), "c1");
  assert.equal((await send(starts[0].openQueue(), second.member, snapshot.epoch)).status, "accepted");
  resume();
  holdGrant = undefined;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slow.frames.at(-1)?.snapshot?.revision, 1);
  assert.equal(slow.samples().at(-1), "b11");
  await t.test("GET after an accepted command continues motion at the same control revision", async () => {
    const before = fast.frames.length;
    await tick(frame("c", origin + 700, 2));
    await tick(frame("c", origin + 700, 3));
    assert.equal(snapshot.revision, 1);
    assert.deepEqual(fast.samples().slice(-2), ["c2", "c3"]);
    assert.ok(fast.frames.slice(before).every(f => f.status === "measurement" || f.snapshot?.revision === 1));
  });
  await tick(frame("b", origin + 900, 1));
  for (const viewer of [slow, fast]) assert.equal(viewer.frames.at(-1)?.status, "failed");
  fast.send("subscribe");
  const invalid = frame("c", origin + 700, 2);
  invalid.measurement.payload.orientation[3] = 2;
  await tick(invalid);
  assert.equal(fast.frames.at(-1)?.status, "failed");
  for (const sampleTimeMs of [Date.now() + 10000, Date.now() - ROOM_PLUGIN_LIMITS.bindingLeaseMs]) {
    const badTime = frame("d", sampleTimeMs - 1, 1);
    const before = fast.frames.length;
    snapshot.epoch++;
    fast.send("subscribe");
    await tick(badTime);
    assert.deepEqual(fast.frames.slice(before).map(f => f.status), ["failed"]);
  }

  const queue = starts[0].openQueue();
  await t.test("a retired epoch cannot replace control or motion after resubscription", async () => {
    const initial = snapshot.epoch;
    fast.send("subscribe");
    await tick(frame("old", origin, 2));
    await tick(frame("new", origin + 100, 1));
    assert.deepEqual(fast.samples().slice(-2), ["old2", "new1"]);
    snapshot.epoch++;
    fast.send("subscribe");
    await tick(frame("reset", origin, 1));
    assert.equal(fast.samples().at(-1), "reset1");
    snapshot.epoch = initial;
    const before = fast.frames.length;
    fast.send("subscribe");
    await tick(frame("old", origin, 1));
    snapshot.epoch++;
    assert.deepEqual(fast.frames.slice(before).map(f => f.status), ["failed"]);
    assert.equal(queue.currentEpoch("count"), snapshot.epoch);
  });
  await t.test("a blocked socket keeps control and personal replies across repeated rewinds", async () => {
    snapshot.epoch++;
    fast.send("subscribe");
    await tick(frame("reset", origin, 2));
    fast.send("key");
    const commandId = fast.frames.at(-1)!.commandId!;
    const before = fast.frames.length;
    fast.socket.holdAll = true;
    const count = ROOM_PLUGIN_LIMITS.requestQueueSize;
    let replacements = 0;
    pluginQueueObservers.set(fast.socket as unknown as WebSocket, (_, __, replaced) => {
      if (replaced) replacements++;
    });
    for (let i = 1; i <= count; i++) await tick(frame(`run${i}`, origin + i * 5, 1));
    await tick(motion);
    // The first sample is writing, the second is waiting. Repeating the last cut changes nothing.
    assert.equal(replacements, count - 2);
    holdDecision = new Promise(resolve => { resume = resolve; });
    fast.send("command", add(snapshot.epoch, snapshot.revision, 0, commandId));
    await new Promise(resolve => setImmediate(resolve));
    await tick(motion);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fast.socket.terminated, false);
    assert.deepEqual(fast.frames.slice(before).map(f => f.status), ["motion_snapshot", "measurement", "snapshot", "accepted"]);
    assert.equal(fast.frames.at(-1)?.personal?.payload, 77);
    assert.equal(fast.frames.at(-2)?.snapshot?.revision, snapshot.revision);
    fast.socket.holdAll = false;
    fast.drain();
    await tick(motion);
    assert.deepEqual(fast.frames.slice(-2).map(f => f.status), ["motion_snapshot", "measurement"]);
    assert.equal(fast.frames.at(-1)?.measurement?.seriesId, `run${count}`);
  });
  await t.test("an expired repeat preserves control and the subscription for the next sample", async t => {
    const now = Date.now();
    let clock = now;
    t.mock.method(Date, "now", () => clock);
    snapshot.epoch++;
    fast.send("subscribe");
    const start = now - ROOM_PLUGIN_LIMITS.bindingLeaseMs;
    await tick(frame("paused", start, 1));
    assert.equal(fast.samples().at(-1), "paused1");
    const before = fast.frames.length;
    clock++;
    snapshot.revision++;
    await tick(frame("paused", start, 1));
    assert.deepEqual(fast.frames.slice(before).map(f => f.status), ["snapshot"]);
    assert.equal(fast.frames.at(-1)?.snapshot?.revision, snapshot.revision);
    await tick(frame("paused", start, 2));
    assert.deepEqual(fast.samples().slice(-2), ["paused1", "paused2"]);
  });
});

for (const active of [true, false]) test(`external command fallback requires SDK selection (active=${active})`, async t => {
  const { api, rooms, starts } = externalWriter(t);
  const [writer] = api.bindings;
  api.bindings = [{ ...writer, externalCommandEnabled: active ? true : undefined,
    manifest: { ...writer.manifest, capabilities: [writer.manifest.capabilities![0],
      { name: "send", capability: "future.send", required: false, version: 1, access: "write",
        fallback: { mode: "standard", capability: "shared.command.send", capabilityVersion: 1 } }] } }];
  await rooms.join(session, "first")!.refresh();
  assert.equal(starts.length, Number(active));
});

for (const [status, deliveryUnknown] of [[403, false], [410, false], [423, false], [403, true]] as const)
test(`external room denial ${status} ${deliveryUnknown ? "after" : "before"} POST stops access and fences only possible delivery`, async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (!writeExternal) return;
    if (++writes === 1) return Response.json({ error: "room_access_denied", ...(deliveryUnknown ? { deliveryUnknown } : {}) }, { status });
    return Response.json({ error: "plugin_action_denied" }, { status: 403 });
  };
  for (const index of [0, 1]) {
    const client = rooms.join({ ...session, sessionId: `session-${index}` }, "first")!;
    await client.refresh();
    const queue = starts[index].openQueue();
    assert.equal((await queue.read(client.member, "count")).status, "snapshot");
    const result = await send(queue, client.member, 5, 0);
    assert.equal(result.status, index && deliveryUnknown ? "busy" : "denied");
    assert.equal(starts[index].current(), index === 1);
    client.close();
  }
  assert.equal(writes, deliveryUnknown ? 1 : 2);
});

test("external delivery: only confirmed pre-send refusals release the binding", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const refusals = [
    [403, "forbidden"], [400, "invalid_plugin_request"], [400, "invalid_identity_session_request"],
    [409, "identity_required"], [503, "plugin_configuration_unavailable"]
  ] as const;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (!writeExternal) return;
    const refusal = refusals[writes++];
    if (!refusal) return Response.json({ error: "plugin_configuration_unavailable" }, { status: 503 });
    const [status, error] = refusal;
    return Response.json({ error, ...(status === 503 ? { deliveryUnknown: false } : {}) }, { status });
  };
  assert.equal((await queue.read(client.member, "count")).status, "snapshot");
  for (const status of [...refusals.map(() => "denied"), "unknown", "busy"]) {
    assert.equal((await send(queue, client.member, 5)).status, status);
  }
  assert.equal(writes, refusals.length + 1);
});

for (const status of ["accepted", "rejected", "lost"])
test(`external POST across an epoch reset: ${status}`, async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (!writeExternal) return;
    if (++writes > 1) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    const old = { ...snapshot, revision: Number(status === "accepted") };
    const personal = { ...old, kind: "commandOutcome", name: "add", commandId: writeExternal.command.commandId, status };
    await held;
    if (status === "lost") throw Error("offline");
    return Response.json({ ...grant, result: { status, personal, snapshot: old } });
  };
  assert.equal((await queue.read(client.member, "count")).status, "snapshot");
  const pending = send(queue, client.member, 5);
  await delay(0);
  assert.equal(writes, 1);
  snapshot.epoch++;
  snapshot.revision = Number(status === "accepted");
  assert.equal((await queue.read(client.member, "count")).status, "snapshot");
  release();
  assert.deepEqual(await pending, { status: "denied" });
  assert.equal(key(queue, client.member).epoch, snapshot.epoch);
  assert.equal((await send(queue, client.member, snapshot.epoch, snapshot.revision)).status, status === "lost" ? "busy" : "denied");
  assert.equal(writes, status === "lost" ? 1 : 2);
});

test("joined external retry retains the first refusal while a later POST is pending", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const { member, refresh } = rooms.join(session, "first")!;
  await refresh();
  const queue = starts[0].openQueue();
  let releaseRead!: () => void, releaseWrite!: () => void;
  const read = new Promise<void>(resolve => { releaseRead = resolve; });
  const write = new Promise<void>(resolve => { releaseWrite = resolve; });
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (authorize.action.kind === "outcome") await read;
    if (!writeExternal) return;
    if (++writes === 2) await write;
    return Response.json({ error: "plugin_action_denied" }, { status: 403 });
  };
  assert.equal((await queue.read(member, "count")).status, "snapshot");
  const command = add(5, 0, 1, key(queue, member).commandId);
  const initial = queue.command(member, command);
  const joined = queue.command(member, command);
  assert.equal((await initial).status, "denied");
  const later = queue.command(member, command);
  await delay(0);
  assert.equal(writes, 2);
  releaseRead();
  assert.deepEqual(await joined, { status: "denied" });
  releaseWrite();
  assert.deepEqual(await later, { status: "denied" });
});

test("shared external GET uses the latest snapshot after the second reader's grant", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const first = rooms.join(session, "first")!;
  const second = rooms.join(session, "second")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  api.authorize = async ({ sessionToken, pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) {
      reads++;
      return Response.json({ ...grant, snapshot });
    }
    if (sessionToken === "second") await held;
    if (!writeExternal) return;
    snapshot.revision++;
    const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: writeExternal.command.commandId, status: "accepted" };
    return Response.json({ ...grant, result: { status: "accepted", personal, snapshot } });
  };
  const initial = queue.read(first.member, "count");
  const delayed = queue.read(second.member, "count");
  assert.equal((await initial).status, "snapshot");
  assert.equal((await send(queue, first.member, 5)).status, "accepted");
  release();
  const result = await delayed;
  assert.equal(result.status, "snapshot");
  assert.deepEqual(result.snapshot, snapshot);
  assert.equal(reads, 1);
});

for (const renewal of ["granted", "offline", "edited", "expired"])
test(`external accepted response survives configuration renewal without resend: outcome grant ${renewal}`, async t => {
  const { api, rooms, starts, snapshot, advance } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const writes: number[] = [], outcomes: number[] = [];
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (authorize.action.kind === "outcome") {
      outcomes.push(authorize.revision);
      if (outcomes.length === 1 && renewal === "offline") throw Error("offline");
      if (outcomes.length === 1 && renewal === "edited") {
        advance(2100);
        api.revision++;
        api.hidden.push(randomUUID());
        await client.refresh();
      }
    }
    if (!writeExternal) return;
    writes.push(authorize.revision);
    snapshot.revision++;
    const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: writeExternal.command.commandId, status: "accepted" };
    const response = Response.json({ ...grant, result: { status: "accepted", personal, snapshot } });
    if (writes.length === 1) {
      if (renewal === "expired") {
        const parse = response.json.bind(response);
        response.json = async () => {
          const value = await parse();
          advance(1900); // Exactly 4000 ms: the original lease ends during parsing.
          return value;
        };
      } else {
        api.revision++;
        api.hidden.push(randomUUID());
      }
      await client.refresh();
    }
    return response;
  };
  assert.equal((await queue.read(client.member, "count")).status, "snapshot");
  advance(2100);
  const command = add(5, 0, 1, key(queue, client.member).commandId);
  const pending = queue.command(client.member, command);
  const joined = queue.command(client.member, command);
  const initial = await pending;
  assert.equal((await joined).status, "accepted");
  const renewedRevision = renewal === "expired" ? 3 : 4;
  assert.deepEqual(outcomes, [renewedRevision, api.revision]);
  if (renewal === "granted" || renewal === "expired") {
    assert.equal(initial.status, "accepted");
    assert.equal((await queue.outcome(client.member, "count", command.commandId)).status, "accepted");
  } else {
    assert.deepEqual(initial, { status: "denied" });
    const saved = await queue.outcome(client.member, "count", command.commandId);
    assert.equal(saved.status, "accepted");
    assert.equal(saved.personal.commandId, command.commandId);
    assert.deepEqual(outcomes, [4, api.revision, api.revision]);
  }
  assert.equal((await send(queue, client.member, 5, 1)).status, "accepted");
  assert.deepEqual(writes, [3, renewal === "edited" ? 5 : renewedRevision]);
});

test("external unknown blocks room commands on the same binding but preserves reads and known outcomes", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const writer = api.bindings[0];
  api.bindings = [{ ...binding, channels: [...writer.channels, { ...binding.channels[0], name: "local" }],
    manifest: { ...counter, channels: [...writer.manifest.channels!, { ...counter.channels![0], name: "local" }] } }];
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (writeExternal) return Response.json({ ...grant, result: { status: "unknown" } });
  };
  const local = (revision: number) => {
    const ticket = queue.issueKey(client.member, "local");
    assert.equal(ticket.status, "issued");
    return { ...add(ticket.epoch, revision, 1, ticket.commandId), channel: "local" };
  };
  assert.equal((await queue.read(client.member, "local")).status, "snapshot");
  const prior = local(0);
  assert.equal((await queue.command(client.member, prior)).status, "accepted");
  assert.equal((await queue.read(client.member, "count")).status, "snapshot");
  assert.equal((await send(queue, client.member, 5)).status, "unknown");
  assert.equal((await queue.command(client.member, local(1))).status, "busy");
  assert.equal((await queue.command(client.member, prior)).status, "accepted");
  const current = await queue.read(client.member, "local");
  assert.equal(current.status, "snapshot");
  assert.equal(current.snapshot.revision, 1);
});

test("external rejection must preserve the snapshot at the expected revision", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (!writeExternal) return;
    const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: writeExternal.command.commandId, status: "rejected" };
    return Response.json({ ...grant, result: { status: "rejected", personal, snapshot: { ...snapshot, payload: writes++ } } });
  };
  assert.equal((await queue.read(client.member, "count")).status, "snapshot");
  for (const status of ["rejected", "unknown", "busy"]) {
    assert.equal((await send(queue, client.member, 5, 0)).status, status);
  }
  assert.equal(writes, 2);
});

test("external retry on a live socket cannot infer refusal from the sender disconnecting during POST", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const first = rooms.join(session, "first")!;
  const second = rooms.join(session, "second")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) {
      writes++;
      first.close();
    }
  };
  assert.equal((await queue.read(first.member, "count")).status, "snapshot");
  const command = add(5, 0, 4, key(queue, first.member).commandId);
  const initial = queue.command(first.member, command);
  const retry = queue.command(second.member, command);
  assert.equal((await initial).status, "denied");
  assert.equal((await retry).status, "unknown");
  assert.equal((await send(queue, second.member, 5, 0)).status, "busy");
  assert.equal(writes, 1);
});

test("external conflict cannot roll back the revision already observed before dispatch", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  snapshot.revision = 2;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (writeExternal) {
      writes++;
      return Response.json({ ...grant, result: { status: "conflict", snapshot: { ...snapshot, revision: 1 } } });
    }
  };
  assert.equal((await queue.read(first.member, "count")).status, "snapshot");
  assert.equal((await send(queue, first.member, 5, 0)).status, "unknown");
  assert.equal((await send(queue, first.member, 5, 2)).status, "busy");
  assert.equal(writes, 1);
});

test("external commands: queued revocation, key binding, definitive refusal and unresolved delivery across reconnect", async t => {
  const { api, rooms, starts, advance, snapshot } = externalWriter(t);
  const first = rooms.join(session, "first")!;
  const other = rooms.join({ ...session, identityId: "bob", sessionId: "second", participantId: "B" }, "other")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  const { member } = first;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let releaseRead!: () => void;
  const pendingRead = new Promise<void>(resolve => { releaseRead = resolve; });
  let reads = 0;
  const writes: string[] = [];
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) {
      const response = Response.json({ ...grant, snapshot });
      if (++reads === 2) await pendingRead;
      return response;
    }
    if (!writeExternal) return;
    const { command, expiresAtMs } = writeExternal;
    assert.ok(expiresAtMs <= grant.leaseExpiresAtMs);
    writes.push(command.commandId);
    if (writes.length === 2) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    if (writes.length === 3) throw Error("lost API reply");
    await waiting;
    snapshot.revision++;
    snapshot.payload += command.payload;
    const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
    return Response.json({ ...grant, result: { status: "accepted", personal, snapshot } });
  };
  assert.equal((await queue.read(member, "count")).status, "snapshot");
  const overlapping = queue.read(member, "count");
  const viewer = rooms.join({ ...session, sessionId: "viewer", participantId: "C" }, "viewer")!;
  const shown: number[] = [];
  queue.external("count")!.listen(viewer.member, undefined, result => {
    if (result.status === "snapshot") shown.push(result.snapshot.revision);
  });
  await delay(0);
  assert.equal(reads, 2);
  const command = add(5, 0, 4, key(queue, member).commandId);
  const initial = queue.command(member, command);
  const retry = queue.command(member, command);
  const queued = send(queue, other.member, 5, 0);
  assert.equal((await send(queue, member, 5, 1)).status, "invalid");
  await delay(0);
  assert.deepEqual(writes, [command.commandId]);
  other.close();
  release();
  const result = await initial;
  assert.equal(result.status, "accepted");
  assert.deepEqual(await retry, result);
  assert.equal((await queued).status, "denied");
  releaseRead();
  await delay(0);
  assert.deepEqual(shown, [1]);
  viewer.close();
  advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  const observed = await overlapping;
  assert.equal(observed.status, "snapshot");
  assert.equal(observed.snapshot.revision, 1);
  assert.equal((await queue.command(member, { ...command, expectedRevision: 1 })).status, "invalid");
  assert.equal((await queue.command(member, command)).status, "accepted");
  assert.equal((await send(queue, member, 5, 1)).status, "denied");
  const lost = add(5, 1, 2, key(queue, member).commandId);
  const uncertain = queue.command(member, lost);
  const dependent = send(queue, member, 5, 1);
  assert.equal((await uncertain).status, "unknown");
  assert.equal((await dependent).status, "busy");
  first.close();
  const next = rooms.join({ ...session, sessionId: "next" }, "next")!;
  await next.refresh();
  const resumed = starts[1].openQueue();
  assert.equal((await resumed.read(next.member, "count")).status, "snapshot");
  assert.equal((await resumed.command(next.member, lost)).status, "unknown");
  assert.equal((await send(resumed, next.member, 5, 1)).status, "busy");
  assert.equal(writes.length, 3);
});

for (const pause of ["before reconciliation", "before send"]) {
  test(`external recovery after restart: GET changes epoch ${pause}`, async t => {
    const { api, rooms, starts, snapshot } = externalWriter(t);
    const client = rooms.join(session, "first")!;
    await client.refresh();
    const queue = starts[0].openQueue();
    const command = add(5);
    snapshot.revision = snapshot.payload = 1;
    const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
    api.recover = async () => ({ snapshot, command, connection: randomUUID(), pending: [],
      keyExpiresAtMs: api.issuedAt() + 1000, result: { status: "accepted", snapshot, personal } });
    api.authorize = async ({ pluginRequest: { authorize, readExternal } }) => {
      if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs,
        snapshot: { ...snapshot, epoch: 6, revision: 0, payload: 0 } });
    };
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    const owner = queue.external("count")!;
    if (pause === "before reconciliation") {
      const recover = owner.recover.bind(owner);
      t.mock.method(owner, "recover", async (...args: Parameters<typeof recover>) => {
        const cut = await recover(...args);
        await held;
        return cut;
      });
    }
    let queuedStatus: string | undefined;
    const outcome = queue.outcome;
    t.mock.method(queue, "outcome", async (...args: Parameters<typeof outcome>) => {
      const result = await outcome(...args);
      queuedStatus = result.status;
      if (pause === "before send") await held;
      return result;
    });
    const frames: WireFrame[] = [];
    const dispatch = createPluginMessages(recordingSocket(frame => frames.push(frame)));
    const lookup = { version: 1, bindingId: binding.bindingId, generation: 2, channel: "count",
      kind: "outcome", commandId: command.commandId, requestId: "lookup" };
    dispatch(lookup, JSON.stringify(lookup), client);
    await delay(0);
    assert.equal(key(queue, client.member).epoch, 5);
    const read = { ...lookup, kind: "read", requestId: "read" };
    dispatch(read, JSON.stringify(read), client);
    await delay(0);
    assert.equal(frames[0]?.snapshot?.epoch, 6);
    resume();
    await delay(0);
    assert.equal(queuedStatus, pause === "before send" ? "accepted" : "denied");
    assert.equal(frames[1]?.status, "denied");
    assert.equal(frames[1].personal, undefined);
    assert.equal((await queue.outcome(client.member, "count", command.commandId)).status, "denied");
  });
}

test("external recovery bounds fallback grants across participants on a saturated binding", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const limit = ROOM_PLUGIN_LIMITS.requestQueueSize;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, readExternal, writeExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) { writes++; throw Error("lost reply"); }
  };
  await queue.read(client.member, "count");
  const command = add(5, 0, 1, key(queue, client.member).commandId);
  assert.equal((await queue.command(client.member, command)).status, "unknown");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let checks = 0;
  api.authorize = async () => { checks++; await held; };
  const lookup = (member: Member) => queue.outcome(member, "count", randomUUID());
  const full = Array.from({ length: limit }, () => lookup(client.member));
  const readers = Array.from({ length: 3 * limit }, (_, i) => {
    const id = `reader-${i}`;
    return rooms.join({ ...session, identityId: id, participantId: id, sessionId: id }, id)!.member;
  });
  const burst = readers.map(lookup);
  const retry = queue.command(client.member, command);
  await delay(0);
  release();
  const replies = await Promise.all(burst);
  assert.equal(checks, limit);
  assert.deepEqual(await retry, { status: "denied" });
  assert.ok(replies.slice(0, limit).every(r => r.status === "unknown"));
  for (const result of replies.slice(limit)) assert.deepEqual(result, { status: "busy" });
  assert.ok((await Promise.all(full)).every(r => r.status === "unknown"));
  const next = Array.from({ length: limit }, () => lookup(client.member));
  assert.equal((await lookup(readers.at(-1)!)).status, "unknown");
  assert.equal(checks, limit + 1);
  await Promise.all(next);
  assert.equal((await queue.command(client.member, command)).status, "unknown");
  assert.equal(writes, 1);
});

test("external retry keeps the original key through failed, saturated and timed out recovery", async t => {
  const { api, rooms, starts, snapshot, advance } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  let writes = 0;
  let revoked = false;
  const denied = () => Response.json({ error: "plugin_action_denied" }, { status: 403 });
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) {
      writes++;
      throw Error("lost reply");
    }
    if (revoked) return denied();
  };
  await queue.read(member, "count");
  const command = add(5, 0, 1, key(queue, member).commandId);
  const retry = () => queue.command(member, command);
  assert.equal((await retry()).status, "unknown");
  api.recover = async () => { throw Error("offline"); };
  assert.equal((await retry()).status, "unknown");
  assert.equal((await queue.outcome(member, "count", command.commandId)).status, "unknown");
  assert.equal((await send(queue, member, 5)).status, "busy");
  const full = Array.from({ length: ROOM_PLUGIN_LIMITS.requestQueueSize }, () => send(queue, member, 5));
  assert.equal((await retry()).status, "unknown");
  assert.ok((await Promise.all(full)).every(r => r.status === "busy"));
  revoked = true;
  assert.deepEqual(await retry(), { status: "denied" });
  revoked = false;
  api.recover = async () => denied();
  assert.deepEqual(await retry(), { status: "denied" });
  api.recover = async () => new Promise(() => {});
  const joined = Array.from({ length: ROOM_PLUGIN_LIMITS.requestQueueSize + 2 }, retry);
  await delay(0);
  advance(2100);
  await client.refresh();
  advance(1900);
  assert.ok((await Promise.all(joined)).every(r => r.status === "unknown"));
  snapshot.revision = snapshot.payload = 1;
  const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
  api.recover = async id => ({ snapshot, pending: [], connection: randomUUID(),
    ...(id === command.commandId ? { command, result: { status: "accepted", snapshot, personal } } : {}) });
  assert.equal((await retry()).status, "accepted");
  assert.equal((await queue.outcome(member, "count", command.commandId)).status, "accepted");
  assert.equal(writes, 1);
});

const disputedRevisions = ["after restart", "after restart without pending", "after restart with pending", "after restart with concurrent GET",
  "after a lost POST", "across another GET", "across an undecided recovery"];
for (const scenario of disputedRevisions) test(`external recovery retains a disputed GET revision ${scenario}`, async t => {
  const restart = scenario.startsWith("after restart");
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) {
      writes++;
      throw Error("offline");
    }
  };
  await queue.read(member, "count");
  const command = add(5, 0, 1, restart ? randomUUID() : key(queue, member).commandId);
  if (!restart) assert.equal((await queue.command(member, command)).status, "unknown");
  snapshot.revision = snapshot.payload = 1;
  assert.equal((await queue.read(member, "count")).status, "snapshot");
  const decision = { ...snapshot, payload: 42 };
  const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
  const queries: (string | undefined)[] = [];
  let receiptOnly = false;
  const firstCut = restart && scenario !== "after restart";
  let undecided = firstCut || scenario === "across an undecided recovery";
  const queryCount = undecided ? 3 : 2;
  api.recover = async id => {
    queries.push(id);
    if (firstCut && undecided) {
      snapshot.revision = snapshot.payload = 2;
      if (scenario === "after restart with concurrent GET") {
        assert.equal((await queue.read(member, "count")).status, "snapshot");
      }
      return { snapshot, connection: randomUUID(), pending: scenario === "after restart without pending" ? [] : [command.commandId] };
    }
    const cut = { snapshot: { ...snapshot, revision: Math.max(2, snapshot.revision), payload: 2 },
      connection: randomUUID(), pending: [] };
    if (id !== command.commandId || undecided) return cut;
    if (receiptOnly) return { ...cut, settled: { commandId: id,
      digest: createHash("sha256").update(canonicalPluginDescriptor(command)).digest("hex") } };
    return { ...cut, command, keyExpiresAtMs: api.issuedAt() + 1000, result: { status: "accepted", snapshot: decision, personal } };
  };
  if (scenario === "across another GET") {
    snapshot.revision = snapshot.payload = 2;
    const next = await queue.read(member, "count");
    assert.ok(next.status === "snapshot" && next.snapshot.revision === 2);
  }
  if (undecided) {
    assert.equal((await queue.outcome(member, "count", command.commandId)).status, "unknown");
    undecided = false;
  }
  assert.equal((await queue.outcome(member, "count", command.commandId)).status, "unknown");
  snapshot.revision = snapshot.payload = 2;
  const read = await queue.read(member, "count");
  assert.ok(read.status === "snapshot" && read.snapshot.revision === 2);
  assert.equal((await send(queue, member, 5, 2)).status, "busy");
  assert.deepEqual(queries, Array(queryCount).fill(command.commandId));
  receiptOnly = true;
  assert.equal((await send(queue, member, 5, 2)).status, "busy");
  assert.equal(writes, restart ? 0 : 1);
  receiptOnly = false;
  if (scenario === "across another GET") {
    // A long wait must neither evict revision 1 nor permanently block its confirmation.
    for (let i = 0; i < ROOM_PLUGIN_V2_LIMITS.arrayItems; i++) {
      snapshot.revision++;
      assert.equal((await queue.read(member, "count")).status, "snapshot");
    }
    assert.equal((await queue.outcome(member, "count", command.commandId)).status, "unknown");
  }
  decision.payload = 1;
  assert.equal((await queue.outcome(member, "count", command.commandId)).status, "accepted");
  await send(queue, member, 5, snapshot.revision);
  assert.equal(writes, restart ? 1 : 2);
});

test("external recovery retains both the API dispute and independent pending keys after restart", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  const command = add(5, 0, 1, randomUUID());
  const { commandId } = command;
  const other = randomUUID();
  const digest = createHash("sha256").update(canonicalPluginDescriptor(command)).digest("hex");
  snapshot.revision = snapshot.payload = 1;
  const snapshotDigest = createHash("sha256").update(canonicalPluginDescriptor(snapshot)).digest("hex");
  let posts = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) { posts++; throw Error("offline"); }
  };
  await queue.read(member, "count");
  api.recover = async () => Response.json({ allowed: false, pending: [other],
    disputed: { commandId, epoch: 5, revision: 1, digest, snapshotDigest } });
  assert.equal((await queue.outcome(member, "count", commandId)).status, "unknown");
  const cut = { snapshot, connection: randomUUID(), pending: [] };
  api.recover = async () => cut;
  assert.equal((await send(queue, member, 5, 1)).status, "busy");
  api.recover = async () => ({ ...cut, settled: { commandId, digest } });
  assert.equal((await send(queue, member, 5, 1)).status, "busy");
  assert.equal(posts, 0);
  api.recover = async () => ({ ...cut, command, keyExpiresAtMs: api.issuedAt() + 1000,
    result: { status: "conflict", snapshot } });
  assert.equal((await queue.outcome(member, "count", commandId)).status, "conflict");
  let queried: string | undefined;
  api.recover = async id => { queried = id; return cut; };
  assert.equal((await send(queue, member, 5, 1)).status, "busy");
  assert.equal(queried, other);
  assert.equal(posts, 0);
  api.recover = async () => ({ ...cut, settled: { commandId: other, digest } });
  await send(queue, member, 5, 1);
  assert.equal(posts, 1);
});

test("external recovery checks the current GET after history fills with and without a dispute", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  const second = rooms.join({ ...session, identityId: "other", participantId: "other", sessionId: "second" }, "other")!;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) {
      writes++;
      throw Error("offline");
    }
  };
  await queue.read(first.member, "count");
  let command = add(5, 0, 1, key(queue, first.member).commandId);
  assert.equal((await queue.command(first.member, command)).status, "unknown");
  for (let i = 0; i <= ROOM_PLUGIN_V2_LIMITS.arrayItems; i++) {
    snapshot.revision++;
    assert.equal((await queue.read(first.member, "count")).status, "snapshot");
  }
  const cut = { snapshot, connection: randomUUID(), pending: [] };
  const result = { status: "conflict", snapshot: { ...snapshot } };
  api.recover = async () => ({ ...cut, command, result });
  // The preceding revision fell outside the retained history.
  result.snapshot.revision--;
  assert.equal((await queue.outcome(first.member, "count", command.commandId)).status, "unknown");
  result.snapshot.revision++;
  assert.equal((await queue.outcome(first.member, "count", command.commandId)).status, "conflict");

  command = add(5, snapshot.revision, 1, key(queue, first.member).commandId);
  assert.equal((await queue.command(first.member, command)).status, "unknown");
  assert.equal(writes, 2);
  snapshot.revision++;
  assert.equal((await queue.read(first.member, "count")).status, "snapshot");
  result.snapshot = { ...snapshot, payload: 42 };
  assert.equal((await queue.outcome(first.member, "count", command.commandId)).status, "unknown");
  api.recover = async () => ({ ...cut, settled: { commandId: command.commandId,
    digest: createHash("sha256").update(canonicalPluginDescriptor(command)).digest("hex") } });
  assert.equal((await send(queue, second.member, 5, snapshot.revision)).status, "busy");
  assert.equal(writes, 2);
  snapshot.revision++;
  assert.equal((await queue.read(first.member, "count")).status, "snapshot");
  api.recover = async () => ({ ...cut, command, result });
  assert.equal((await queue.outcome(first.member, "count", command.commandId)).status, "unknown");
  result.snapshot = { ...snapshot };
  assert.equal((await queue.outcome(first.member, "count", command.commandId)).status, "conflict");
  await send(queue, second.member, 5, snapshot.revision);
  assert.equal(writes, 3);
});

for (const cause of ["epoch", "expiry", "concurrent GET", "library edit", "API revision change", "lease expiry"]) test(`external recovery retains pending keys across ${cause} and rejects malformed lists atomically`, async t => {
  const { api, rooms, starts, snapshot, advance, delayTimers } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) writes++;
  };
  await queue.read(member, "count");
  const pending = randomUUID();
  const connection = randomUUID();
  api.recover = async () => ({ snapshot: { ...snapshot, epoch: 6 }, connection, pending: [randomUUID(), "bad-id"] });
  assert.equal((await send(queue, member, 5)).status, "busy");
  assert.equal(key(queue, member).epoch, 5);
  const staleGrant = cause === "library edit" || cause === "lease expiry" || cause === "API revision change";
  const epoch = cause === "expiry" || staleGrant ? 5 : 6;
  const issued = key(queue, member);
  advance(cause === "lease expiry" ? 2100 : issued.validForMs / 2);
  if (!staleGrant) await client.refresh();
  api.recover = async () => {
    if (cause === "API revision change") return Response.json({ allowed: false, pending: [pending] });
    if (cause === "expiry") advance(issued.validForMs / 2);
    if (staleGrant) {
      if (cause === "library edit") api.revision++;
      await client.refresh();
      if (cause === "lease expiry") delayTimers(1900);
    }
    const previous = { ...snapshot };
    if (cause === "concurrent GET") {
      snapshot.epoch = epoch;
      await queue.read(member, "count");
    } else previous.epoch = staleGrant ? 6 : epoch;
    return { snapshot: previous, connection, pending: [pending] };
  };
  assert.equal((await queue.command(member, add(5, 0, 1, issued.commandId))).status, staleGrant ? "busy" : "denied");
  assert.equal(key(queue, member).epoch, epoch);
  let queried: string | undefined;
  api.recover = async id => {
    queried = id;
    return { snapshot: { ...snapshot, epoch }, connection, pending: [] };
  };
  assert.equal((await send(queue, member, epoch)).status, "busy");
  assert.equal(queried, pending);
  assert.equal(writes, 0);
});

test("external recovery checks a late POST decision after a newer GET", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  const decision = { ...snapshot, revision: 1, payload: 1 };
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (writeExternal) {
      writes++;
      snapshot.revision = snapshot.payload = 2;
      await queue.read(member, "count");
      return Response.json({ ...grant, result: { status: "conflict", snapshot: decision } });
    }
  };
  await queue.read(member, "count");
  assert.equal((await send(queue, member, 5)).status, "conflict");
  const command = add(5);
  const personal = { ...decision, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
  const recovered = { ...decision, payload: 42 };
  api.recover = async () => ({ snapshot, command, connection: randomUUID(), pending: [], keyExpiresAtMs: api.issuedAt() + 1000,
    result: { status: "accepted", snapshot: recovered, personal } });
  assert.equal((await queue.outcome(member, "count", command.commandId)).status, "unknown");
  assert.equal((await send(queue, member, 5, 2)).status, "busy");
  assert.equal(writes, 1);
  recovered.payload = 1;
  assert.equal((await queue.outcome(member, "count", command.commandId)).status, "accepted");
});

for (const scenario of ["stale at dispatch", "receipt after restart", "different keys"]) {
  test(`external recovery checks historical decisions: ${scenario}`, async t => {
    const { api, rooms, starts, snapshot } = externalWriter(t);
    const client = rooms.join(session, "first")!;
    await client.refresh();
    const queue = starts[0].openQueue();
    const { member } = client;
    snapshot.revision = snapshot.payload = 2;
    let writes = 0;
    api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
      if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
      if (writeExternal) {
        writes++;
        if (writes === 1) throw Error("offline");
        return Response.json({ error: "plugin_action_denied" }, { status: 403 });
      }
    };
    await queue.read(member, "count");
    const local = scenario === "stale at dispatch";
    const command = add(5, 0, 1, local ? key(queue, member).commandId : randomUUID());
    const lookup = (id = command.commandId) => queue.outcome(member, "count", id);
    const cut = { snapshot, connection: randomUUID(), pending: [], keyExpiresAtMs: api.issuedAt() + 1000 };
    const decision = { ...snapshot, revision: 1, payload: 1 };
    const personal = { ...decision, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
    const accepted = { ...cut, command, result: { status: "accepted", snapshot: decision, personal } };
    if (scenario === "different keys") {
      api.recover = async () => accepted;
      assert.equal((await lookup()).status, "accepted");
      const other = add(5);
      api.recover = async () => ({ ...cut, command: other, result: { status: "conflict", snapshot: { ...decision, payload: 42 } } });
      assert.equal((await lookup(other.commandId)).status, "unknown");
      assert.equal((await send(queue, member, 5, 2)).status, "busy");
      assert.equal(writes, 0);
      api.recover = async () => ({ ...cut, command: other, result: { status: "conflict", snapshot: decision } });
      assert.equal((await lookup(other.commandId)).status, "conflict");
      return;
    }
    if (local) assert.equal((await queue.command(member, command)).status, "unknown");
    const second = rooms.join({ ...session, identityId: "other", participantId: "other", sessionId: "second" }, "other")!;
    api.recover = async () => ({ ...cut, settled: { commandId: command.commandId,
      digest: createHash("sha256").update(canonicalPluginDescriptor(command)).digest("hex") } });
    const receipt = api.recover;
    if (local) assert.equal((await send(queue, second.member, 5, 2)).status, "denied");
    else assert.equal((await queue.outcome(second.member, "count", command.commandId)).status, "unknown");
    api.recover = async () => local ? accepted : { ...accepted, command: { ...command, payload: 2 } };
    assert.equal((await lookup()).status, "unknown");
    const previousWrites = writes;
    api.recover = async (id, participant) => {
      if (!id) return cut;
      assert.equal(id, command.commandId);
      return receipt(id, participant);
    };
    assert.equal((await send(queue, second.member, 5, 2)).status, "busy");
    assert.equal(writes, previousWrites);
    api.recover = async () => local ? { ...cut, command, result: { status: "conflict", snapshot } } : accepted;
    assert.equal((await lookup()).status, local ? "conflict" : "accepted");
  });
}

test("external recovery keeps the entire pending list and fences overflow across cuts", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) {
      writes++;
      return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    }
  };
  await queue.read(member, "count");
  const ids = Array.from({ length: 51 }, () => randomUUID());
  let pending = ids;
  const confirmed = new Set<string>(ids.slice(0, -1));
  api.recover = async id => ({ snapshot, connection: randomUUID(), pending,
    ...(id && confirmed.has(id) ? { settled: { commandId: id, digest: "a".repeat(64) } } : {}) });
  assert.equal((await send(queue, member, 5)).status, "busy");
  pending = [];
  for (const id of confirmed) await queue.outcome(member, "count", id);
  assert.equal((await send(queue, member, 5)).status, "busy");
  assert.equal(writes, 0);
  confirmed.add(ids.at(-1)!);
  assert.equal((await send(queue, member, 5)).status, "denied");
  assert.equal(writes, 1);
  const previous = randomUUID();
  pending = [previous];
  await queue.outcome(member, "count", randomUUID());
  pending = Array.from({ length: ROOM_PLUGIN_V2_LIMITS.arrayItems }, () => randomUUID());
  await queue.outcome(member, "count", randomUUID());
  pending = [];
  confirmed.add(previous);
  await queue.outcome(member, "count", previous);
  assert.equal((await send(queue, member, 5)).status, "busy");
  assert.equal(writes, 1);
});

for (const status of ["rejected", "accepted"]) test(`queued retry uses the recovered ${status} decision`, async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  let writes = 0;
  let grants = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal && ++writes === 1) throw Error("offline");
    if (writeExternal) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    if (authorize.action.kind === "outcome") grants++;
  };
  await queue.read(member, "count");
  const command = add(5, 0, 1, key(queue, member).commandId);
  assert.equal((await queue.command(member, command)).status, "unknown");
  const before = grants;
  let queries = 0;
  snapshot.revision = snapshot.payload = Number(status === "accepted");
  const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId, status, payload: 1 };
  api.recover = async () => {
    const cut = { snapshot, connection: randomUUID(), pending: [] };
    if (++queries === 1) return { ...cut, command, result: { status, snapshot, personal } };
    if (status === "rejected") return cut;
    return { ...cut, command: { ...command, payload: 2 }, result: { status, snapshot, personal: { ...personal, payload: 42 } } };
  };
  const next = send(queue, member, 5);
  const retry = queue.command(member, command);
  assert.equal((await next).status, "denied");
  const result = await retry;
  assert.equal(result.status, status);
  assert.ok("personal" in result && result.personal.payload === 1);
  assert.equal(queries, 1);
  assert.equal(grants, before + 1);
});

test("external recovery after memory loss gates control and returns only the sender's decision", async t => {
  const { api, rooms, starts, snapshot, advance } = externalWriter(t);
  // The manifest fits 128 KiB, but combining unrelated commands would exceed the 64 KiB message contract.
  const [writer] = api.bindings;
  const [channel] = writer.manifest.channels!;
  const values = Array.from({ length: 32 }, (_, i) => `${i}${"a".repeat(240)}`);
  const extra = Array.from({ length: 9 }, (_, i) => ({ name: `op${i}`, schemaVersion: 1,
    payloadSchema: { type: "enum" as const, values } }));
  api.bindings = [{ ...writer, manifest: { ...writer.manifest,
    channels: [{ ...channel, commands: [...channel.commands, ...extra] }] } }];
  const origin = Date.now();
  api.issuedAt = () => origin;
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const command = add(5);
  const connection = randomUUID();
  const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId,
    status: "accepted", revision: 1, payload: 1 };
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal) {
      writes++;
      return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    }
  };
  await queue.read(client.member, "count");
  api.recover = async () => { throw Error("offline"); };
  assert.equal((await queue.outcome(client.member, "count", command.commandId)).status, "unknown");
  api.recover = async () => ({ snapshot, connection }); // No complete list.
  assert.equal((await send(queue, client.member, 5)).status, "busy");
  api.recover = async () => ({ snapshot, connection, pending: [command.commandId] });
  assert.equal((await queue.outcome(client.member, "count", command.commandId)).status, "unknown");
  api.recover = async () => ({ snapshot, connection, pending: [] });
  assert.equal((await send(queue, client.member, 5)).status, "busy");
  assert.equal(writes, 0);
  snapshot.revision = snapshot.payload = 1;
  const expires = api.issuedAt() + 1000;
  api.recover = async (id, participant) => ({ snapshot, connection, pending: [], keyExpiresAtMs: expires,
    ...(id === command.commandId && participant === session.participantId
      ? { command, result: { status: "accepted", personal, snapshot } } : {}) });
  const other = rooms.join({ ...session, identityId: "other", participantId: "other", sessionId: "second" }, "other")!;
  assert.equal((await queue.outcome(other.member, "count", command.commandId)).status, "unknown");
  const recover = api.recover;
  let queries = 0;
  api.recover = async (...args) => {
    if (++queries > 1) throw Error("offline");
    return recover(...args);
  };
  const lookup = () => queue.outcome(client.member, "count", command.commandId);
  const [known, joined] = await Promise.all([lookup(), lookup()]);
  assert.equal(known.status, "accepted");
  assert.ok(known.until <= 1000);
  assert.deepEqual(known.personal, personal);
  assert.deepEqual(joined, known);
  assert.deepEqual(await lookup(), known);
  assert.equal(queries, 1);
  assert.equal((await queue.outcome(other.member, "count", command.commandId)).status, "invalid");
  assert.equal((await queue.command(client.member, command)).status, "invalid");
  assert.equal((await send(queue, client.member, 5, 1)).status, "denied");
  assert.equal(writes, 1);
  api.authorize = async () => Response.json({ error: "plugin_action_denied" }, { status: 403 });
  assert.equal((await lookup()).status, "denied");
  advance(1000);
  assert.equal((await lookup()).status, "invalid");
});

test("external outcomes expire at issuance deadline even after ticket cleanup; internal settlement still proceeds", async t => {
  const { api, rooms, starts, snapshot, advance } = externalWriter(t);
  const origin = Date.now();
  api.issuedAt = () => origin + performance.now();
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal && ++writes === 1) throw Error("lost reply");
    if (writeExternal) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
  };
  await queue.read(member, "count");
  const issued = key(queue, member);
  const command = add(5, 0, 1, issued.commandId);
  assert.equal((await queue.command(member, command)).status, "unknown");
  snapshot.revision = snapshot.payload = 1;
  const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
  api.recover = async () => ({ snapshot, connection: randomUUID(), pending: [], command,
    keyExpiresAtMs: origin + issued.validForMs, result: { status: "accepted", snapshot, personal } });
  for (let i = 0; i < 4; i++) {
    advance(issued.validForMs / 2);
    await client.refresh();
    if (i === 1) {
      assert.deepEqual(await queue.outcome(member, "count", command.commandId), { status: "invalid" });
      assert.equal((await send(queue, member, 5)).status, "denied");
      assert.equal(writes, 2);
    }
  }
  assert.deepEqual(await queue.outcome(member, "count", command.commandId), { status: "invalid" });
});

test("a retired command only releases the next epoch with a matching digest", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const client = rooms.join(session, "first")!;
  await client.refresh();
  const queue = starts[0].openQueue();
  const { member } = client;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot });
    if (writeExternal && ++writes === 1) throw Error("offline");
    if (writeExternal) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
  };
  await queue.read(member, "count");
  const command = add(5, 0, 1, key(queue, member).commandId);
  assert.equal((await queue.command(member, command)).status, "unknown");
  snapshot.epoch = 6;
  await queue.read(member, "count");
  const digest = (payload: number) => createHash("sha256").update(canonicalPluginDescriptor({ ...command, payload })).digest("hex");
  const retired = { commandId: command.commandId, digest: digest(9) };
  api.recover = async () => ({ snapshot, connection: randomUUID(), pending: [], retired });
  assert.equal((await send(queue, member, 6)).status, "busy");
  assert.equal(writes, 1);
  retired.digest = digest(1);
  assert.equal((await send(queue, member, 6)).status, "denied");
  assert.equal(writes, 2);
});

for (const mismatch of ["snapshot", "command", "both"])
test(`another writer may settle a departed sender's key only with a matching receipt: ${mismatch}`, async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  const second = rooms.join({ ...session, identityId: "other", participantId: "other", sessionId: "second" }, "other")!;
  let writes = 0;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (writeExternal && ++writes === 1) throw Error("offline");
    if (writeExternal) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
  };
  await queue.read(first.member, "count");
  const command = add(5, 0, 1, key(queue, first.member).commandId);
  assert.equal((await queue.command(first.member, command)).status, "unknown");
  snapshot.revision = snapshot.payload = 1;
  assert.equal((await queue.read(first.member, "count")).status, "snapshot");
  const decision = { ...snapshot };
  first.close();
  const receipt = { commandId: command.commandId, digest: "0".repeat(64) };
  snapshot.revision = snapshot.payload = 2;
  api.recover = async () => ({ snapshot, connection: randomUUID(), pending: [], settled: receipt });
  assert.equal((await send(queue, second.member, 5)).status, "busy");
  assert.equal(writes, 1);
  receipt.digest = createHash("sha256").update(canonicalPluginDescriptor(command)).digest("hex");
  assert.equal((await send(queue, second.member, 5)).status, "denied");
  assert.equal(writes, 2);
  const returned = rooms.join({ ...session, sessionId: "again" }, "again")!;
  api.recover = async () => ({ snapshot, connection: randomUUID(), pending: [] });
  assert.equal((await queue.command(returned.member, command)).status, "unknown");
  const personal = { ...decision, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
  if (mismatch !== "command") decision.payload = 42;
  const reported = { ...command, payload: mismatch === "snapshot" ? command.payload : 2 };
  api.recover = async id => ({ snapshot, connection: randomUUID(), pending: [],
    ...(id === command.commandId ? { command: reported, result: { status: "accepted", snapshot: decision, personal } } : {}) });
  assert.equal((await queue.outcome(returned.member, "count", command.commandId)).status, "unknown");
  assert.equal((await send(queue, second.member, 5, 2)).status, "busy");
  const privateDecision = api.recover;
  api.recover = async () => ({ snapshot, connection: randomUUID(), pending: [], settled: receipt });
  assert.equal((await send(queue, second.member, 5, 2)).status, "busy");
  api.recover = privateDecision;
  reported.payload = command.payload;
  decision.payload = 1;
  assert.equal((await queue.outcome(returned.member, "count", command.commandId)).status, "accepted");
  api.recover = async () => { throw Error("offline"); };
  assert.equal((await queue.command(returned.member, command)).status, "accepted");
  assert.equal(writes, 2);
  api.recover = async () => ({ snapshot, connection: randomUUID(), pending: [] });
  assert.equal((await send(queue, second.member, 5, 2)).status, "denied");
  assert.equal(writes, 3);
});

test("late external reply cannot clear the successor's pending write or reach a departed member", async t => {
  const { api, rooms, starts, snapshot } = externalWriter(t);
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  let release!: () => void;
  const delayReply = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  let decision: object | undefined;
  api.authorize = async ({ pluginRequest: { authorize, writeExternal, readExternal } }) => {
    const grant = { allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs };
    if (readExternal) return Response.json({ ...grant, snapshot });
    if (!writeExternal) return;
    if (++writes > 1) throw Error("lost reply");
    const { command } = writeExternal;
    snapshot.revision = snapshot.payload = 1;
    const personal = { ...snapshot, kind: "commandOutcome", name: "add", commandId: command.commandId, status: "accepted" };
    const result = { status: "accepted", snapshot, personal };
    decision = { command, result };
    await delayReply;
    return Response.json({ ...grant, result });
  };
  await queue.read(first.member, "count");
  const command = add(5, 0, 1, key(queue, first.member).commandId);
  const sent = queue.command(first.member, command);
  await delay(0);
  assert.equal(writes, 1);
  first.close();
  const next = rooms.join({ ...session, sessionId: "next" }, "next")!;
  await next.refresh();
  const resumed = starts[1].openQueue();
  await resumed.read(next.member, "count");
  assert.equal((await resumed.outcome(next.member, "count", command.commandId)).status, "unknown");
  assert.equal((await send(resumed, next.member, 5, 1)).status, "busy");
  api.recover = async id => ({ snapshot, connection: randomUUID(), pending: [], ...(id === command.commandId ? decision : {}) });
  assert.equal((await resumed.outcome(next.member, "count", command.commandId)).status, "accepted");
  assert.equal((await resumed.command(next.member, command)).status, "accepted");
  assert.equal((await send(resumed, next.member, 5, 1)).status, "unknown");
  release();
  assert.deepEqual(await sent, { status: "denied" });
  assert.equal((await send(resumed, next.member, 5, 1)).status, "busy");
  assert.equal(writes, 2);
});

test("external channel: one GET per poll, separate grants, no execution, stop on last disconnect", async t => {
  const { api, rooms, starts, advance } = fixture(t);
  api.bindings = [externalBinding(binding)];
  const first = rooms.join(session, "first")!;
  const second = rooms.join({ ...session, sessionId: "other", participantId: "other" }, "other")!;
  await first.refresh();
  assert.equal(api.modules, 0);
  const queue = starts[0].openQueue();
  let reads = 0, epoch = 5, revision = 0, block = false;
  let pending: AbortSignal | undefined;
  const grants: string[] = [];
  api.authorize = async ({ pluginRequest: request }, signal) => {
    assert.equal(request.authorize.action.kind, "subscribe");
    grants.push(request.sessionId);
    if (!request.readExternal) return;
    reads++;
    if (block) {
      pending = signal;
      await once(signal, "abort");
    }
    return Response.json({ allowed: true, leaseExpiresAtMs: request.authorize.leaseExpiresAtMs, snapshot: {
      sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "count", schemaVersion: 1,
      epoch, revision, payload: revision
    } });
  };
  const tick = async () => { advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs); await delay(0); };
  assert.equal((await queue.read(first.member, "count")).status, "snapshot");
  await tick();
  assert.equal(reads, 1);
  assert.equal(queue.issueKey(first.member, "count").status, "denied");
  assert.equal((await queue.command(first.member, add(5))).status, "denied");
  assert.equal((await queue.outcome(first.member, "count", randomUUID())).status, "denied");
  const watch = (client: typeof first) => {
    const frames: WireFrame[] = [];
    const dispatch = createPluginMessages(recordingSocket(frame => frames.push(frame)));
    const payload = { kind: "subscribe", version: 1, bindingId: binding.bindingId, generation: 2, channel: "count", requestId: "1" };
    dispatch(payload, JSON.stringify(payload), client);
    return frames;
  };
  const a = watch(first), b = watch(second);
  await delay(0);
  assert.deepEqual(grants, ["session", "session", "other"]);
  assert.equal(reads, 2);
  assert.deepEqual(a, b);
  assert.equal(a[0].snapshot?.revision, 0);
  await tick();
  assert.equal(a.length, 1);
  revision = 2;
  await tick();
  assert.equal(reads, 4);
  assert.deepEqual(a, b);
  assert.equal(a[1].snapshot?.revision, 2);
  first.close();
  revision++;
  await tick();
  assert.equal(b[2].snapshot?.revision, 3);
  assert.equal(grants.at(-1), "other");
  epoch++;
  revision = 0;
  await tick();
  assert.equal(b[3].status, "revoked");
  await tick();
  assert.equal(reads, 6);
  const renewed = watch(second);
  await delay(0);
  assert.equal(renewed[0].snapshot?.epoch, epoch);
  block = true;
  await tick();
  assert.ok(pending && !pending.aborted);
  second.close();
  assert.ok(pending.aborted);
  await tick();
  assert.equal(reads, 8);
  assert.equal(b.filter(frame => frame.snapshot).length, 3);
});

test("external poll renews a stale library and hands off a revoked session without losing other viewers", async t => {
  const { api, rooms, starts, advance } = fixture(t);
  api.bindings = [externalBinding(binding)];
  const first = rooms.join(session, "first")!;
  const other = rooms.join({ ...session, sessionId: "other", participantId: "other" }, "other")!;
  await first.refresh();
  const channel = starts[0].openQueue().external("count")!;
  let revoked = false, revision = 0;
  const owners: string[] = [];
  api.authorize = async ({ pluginRequest: request }) => {
    if (revoked && request.sessionId === session.sessionId) return new Response(null, { status: 401 });
    if (request.authorize.revision !== api.revision) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    if (!request.readExternal) return;
    owners.push(request.sessionId);
    return Response.json({ allowed: true, leaseExpiresAtMs: request.authorize.leaseExpiresAtMs, snapshot: {
      sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "count", schemaVersion: 1,
      epoch: 1, revision, payload: revision
    } });
  };
  const watch = (member: Member) => {
    const results: (number | string)[] = [];
    channel.listen(member, undefined, result => results.push(result.status === "snapshot" ? result.snapshot.revision : result.status));
    return results;
  };
  const a = watch(first.member), b = watch(other.member);
  await delay(0);
  const tick = async () => { advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs); await delay(0); };
  api.revision++;
  api.hidden.push(randomUUID());
  revision++;
  await tick();
  assert.equal(api.snapshots, 2);
  assert.equal(starts.length, 1);
  assert.deepEqual(a, [0, 1]);
  assert.deepEqual(b, a);
  revoked = true;
  revision++;
  await tick();
  await tick();
  assert.deepEqual(a, [0, 1, "denied"]);
  assert.deepEqual(b, [0, 1, 2]);
  assert.deepEqual(owners, ["session", "session", "other"]);
  api.authorize = async () => new Response(null, { status: 503 });
  await tick();
  assert.deepEqual(b, [0, 1, 2, "failed"]);
});

for (const failure of ["disconnect", "401"]) {
  test(`external subscriber keeps its grant retry after a shared renewal loses its session: ${failure}`, async t => {
    const { api, rooms, starts, advance, delayTimers } = fixture(t);
    api.bindings = [externalBinding(binding)];
    const a = rooms.join(session, "first")!;
    const b = rooms.join({ ...session, sessionId: "B", participantId: "B" }, "second")!;
    const c = rooms.join({ ...session, sessionId: "C", participantId: "C" }, "third")!;
    await a.refresh();
    delayTimers(2000);
    let release!: () => void;
    const stale = new Promise<void>(resolve => { release = resolve; });
    let publish!: () => void;
    const fresh = new Promise<void>(resolve => { publish = resolve; });
    const renewals: string[] = [];
    api.waitSnapshot = async (id, signal) => {
      renewals.push(id);
      if (renewals.length === 1) return stale;
      if (id === "B") {
        if (failure === "disconnect") {
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        }
        return new Response(null, { status: 401 });
      }
      return fresh;
    };
    const renewal = a.refresh();
    await delay(0);
    const grants: number[] = [];
    let revision = 0;
    api.authorize = async ({ pluginRequest: { readExternal, authorize, sessionId } }) => {
      if (readExternal) return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot: {
        sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "count", schemaVersion: 1,
        epoch: 1, revision: ++revision, payload: 0
      } });
      if (sessionId === "C") grants.push(authorize.revision);
      if (authorize.revision !== api.revision) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    };
    const channel = starts[0].openQueue().external("count")!;
    const results: string[] = [];
    channel.listen(a.member, undefined, () => { api.revision = 4; });
    channel.listen(b.member, undefined, () => {});
    channel.listen(c.member, undefined, result => results.push(result.status));
    await delay(0);
    assert.deepEqual(grants, [3]);
    release();
    await renewal;
    await delay(0);
    if (failure === "disconnect") b.close();
    await delay(0);
    assert.deepEqual(results, []);
    assert.deepEqual(renewals, ["session", "B", failure === "disconnect" ? "session" : "C"]);
    publish();
    await delay(0);
    assert.deepEqual(results, ["snapshot"]);
    assert.deepEqual(grants, [3, 4]);
    advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
    await delay(0);
    assert.deepEqual(results, ["snapshot", "snapshot"]);
  });
}

test("external subscription retries after an in-flight renewal returns the old library revision", async t => {
  const { api, rooms, starts, advance, delayTimers } = fixture(t);
  api.bindings = [externalBinding(binding)];
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const revisions: number[] = [];
  api.authorize = async ({ pluginRequest: { authorize } }) => {
    revisions.push(authorize.revision);
    if (authorize.revision !== api.revision) return Response.json({ error: "plugin_action_denied" }, { status: 403 });
    return Response.json({ allowed: true, leaseExpiresAtMs: authorize.leaseExpiresAtMs, snapshot: {
      sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "count", schemaVersion: 1,
      epoch: 1, revision: revisions.length, payload: 0
    } });
  };
  const results: string[] = [];
  starts[0].openQueue().external("count")!.listen(first.member, undefined, result => results.push(result.status));
  await delay(0);
  delayTimers(2000);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  api.waitSnapshot = async () => held;
  const renewal = first.refresh();
  await delay(0);
  assert.equal(api.snapshots, 2);
  api.revision++;
  advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  await delay(0);
  assert.deepEqual(revisions, [3, 3]);
  release();
  await renewal;
  await delay(0);
  assert.deepEqual(results, ["snapshot", "snapshot"]);
  assert.deepEqual(revisions, [3, 3, 4]);
  assert.equal(api.snapshots, 3);
  assert.equal(starts.length, 1);
});

for (const failed of [false, true]) test(`late external subscribers skip an earlier GET (failed=${failed})`, async t => {
  const { api, rooms, starts, advance } = fixture(t);
  api.bindings = [externalBinding(binding)];
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  api.authorize = async ({ pluginRequest: request }) => {
    if (!request.readExternal) return;
    const revision = reads++;
    if (!revision) {
      await held;
      if (failed) return new Response(null, { status: 503 });
    }
    return Response.json({ allowed: true, leaseExpiresAtMs: request.authorize.leaseExpiresAtMs, snapshot: {
      sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "count", schemaVersion: 1,
      epoch: revision + 1, revision: 0, payload: revision
    } });
  };
  const read = () => queue.read(first.member, "count").then(result =>
    result.status === "snapshot" ? result.snapshot.epoch : result.status);
  const initial = read();
  await delay(0);
  assert.equal(reads, 1);
  const late = [read(), read()];
  const seen: (number | string)[] = [];
  queue.external("count")!.listen(first.member, undefined, result =>
    seen.push(result.status === "snapshot" ? result.snapshot.epoch : result.status));
  advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  assert.equal(reads, 1);
  release();
  assert.equal(await initial, failed ? "failed" : 1);
  await delay(0);
  assert.deepEqual(seen, []);
  advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  assert.deepEqual(await Promise.all(late), [2, 2]);
  await delay(0);
  assert.deepEqual(seen, [2]);
  assert.equal(reads, 2);
});

test("external snapshots match the Task 27 chess view and reject invalid or regressing versions", async t => {
  const { api, rooms, starts } = fixture(t);
  const example = new URL("../../../../packages/room-plugin-sdk/examples/chess/", import.meta.url);
  api.source = await readFile(new URL("room.js", example), "utf8");
  const hash = createHash("sha256").update(api.source).digest("hex");
  const manifest = { ...JSON.parse(await readFile(new URL("manifest.json", example), "utf8")),
    clientSha256: counter.clientSha256, roomSha256: hash };
  const chess = { ...binding, roomSha256: hash, manifest, channels: [{ name: "board", readers: ["member"], commands: [] }] };
  const external = externalBinding({ ...chess, bindingId: randomUUID(), packageId: randomUUID() });
  api.bindings = [chess, external];
  const first = rooms.join(session, "first")!;
  await first.refresh();
  assert.equal(api.modules, 1);
  const local = await starts.find(s => s.binding.bindingId === chess.bindingId)!.openQueue().read(first.member, "board");
  assert.equal(local.status, "snapshot");
  const queue = first.resolve(external.bindingId, external.generation)!.openQueue();
  const original = { sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "board",
    epoch: 7, revision: 1, schemaVersion: 1, payload: "1. f3 e5 · White to move" };
  let snapshot = original;
  api.authorize = async ({ pluginRequest: request }) => Response.json({
    allowed: true, leaseExpiresAtMs: request.authorize.leaseExpiresAtMs, snapshot
  });
  const result = await queue.read(first.member, "board");
  assert.equal(result.status, "snapshot");
  assert.deepEqual(result.snapshot, { ...local.snapshot, epoch: 7, revision: 1 });
  first.close();
  const next = rooms.join(session, "reconnected")!;
  await next.refresh();
  const resumed = next.resolve(external.bindingId, external.generation)!.openQueue();
  assert.notEqual(resumed, queue);
  const read = () => resumed.read(next.member, "board");
  for (const change of [{ revision: 0 }, { payload: "different" }, { schemaVersion: 2 }, { channel: "other" }]) {
    snapshot = { ...original, ...change };
    assert.equal((await read()).status, "failed");
  }
  snapshot = original;
  assert.equal((await read()).status, "snapshot");
  snapshot = { ...original, epoch: 8, revision: 0 };
  assert.equal((await read()).status, "snapshot");
});

for (const expiry of ["binding", "key"]) {
  test(`plugin sockets: expire the ${expiry} while encoding issued`, async t => {
    const { first, api, delayTimers } = await running(t);
    const fields = { version: 1, bindingId: binding.bindingId, generation: binding.generation, channel: "count", requestId: "1" };
    const active = first.resolve(binding.bindingId, binding.generation);
    assert.ok(active);
    // Isolate the ticket deadline from the shorter configuration lease.
    if (expiry === "key") t.mock.method(first, "resolve", () => active);
    const stringify = JSON.stringify;
    t.mock.method(JSON, "stringify", function(value: WireFrame) {
      const data = Reflect.apply(stringify, JSON, arguments);
      if (value?.status === "issued") {
        delayTimers(expiry === "key" ? ROOM_PLUGIN_LIMITS.bindingLeaseMs : api.lease(session.sessionId));
      }
      return data;
    });
    const frames: WireFrame[] = [];
    const payload = { ...fields, kind: "key" };
    createPluginMessages(recordingSocket(frame => frames.push(frame)))(payload, JSON.stringify(payload), first);
    assert.deepEqual(frames, [{ type: "room_plugin", ...fields, status: "denied" }]);
  });
}

const expiryCases = ["accepted", "rejected", "conflict", "outcome", "retry"]
  .flatMap(scenario => ["read grant", "key"].map(expiry => ({ scenario, expiry })));
for (const { scenario, expiry } of expiryCases) {
  const recovery = scenario === "outcome" || scenario === "retry";
  test(`plugin sockets: expire the ${scenario} ${expiry} during encoding despite renewal`, async t => {
    const { first, queue, member, epoch, api, delayTimers } = await running(t);
    const { commandId, validForMs } = key(queue, member);
    const input = add(epoch, scenario === "conflict" ? 1 : 0, scenario === "rejected" ? 0 : 1, commandId);
    if (recovery) {
      assert.equal((await queue.command(member, input)).status, "accepted");
    }
    const deadline = expiry === "key" ? validForMs : api.lease(session.sessionId);
    if (expiry === "key") {
      delayTimers(validForMs / 2);
      await first.refresh();
    } else {
      api.authorize = async () => { await first.refresh(); };
    }
    delayTimers(deadline - performance.now() - 1);
    const stringify = JSON.stringify;
    t.mock.method(JSON, "stringify", function(value: WireFrame) {
      const data = Reflect.apply(stringify, JSON, arguments);
      if (value?.type === "room_plugin" && value.requestId === "1" && (value.personal || value.snapshot)) {
        delayTimers(1);
      }
      return data;
    });
    const fields = { version: 1, bindingId: binding.bindingId, generation: binding.generation, channel: "count" };
    const request = scenario === "outcome" ? { kind: "outcome", commandId } : { kind: "command", input };
    const frame = await new Promise<WireFrame>(resolve => {
      const payload = { ...fields, requestId: "1", ...request };
      createPluginMessages(recordingSocket(resolve))(payload, JSON.stringify(payload), first);
    });
    assert.equal(performance.now(), deadline);
    assert.ok(first.resolve(binding.bindingId, binding.generation));
    assert.deepEqual(frame, { type: "room_plugin", ...fields, requestId: "1", status: "denied" });
    const recovered = await queue.outcome(member, "count", commandId);
    assert.equal(recovered.status, expiry === "key" ? "invalid" : recovery ? "accepted" : scenario);
  });
}

for (const phase of ["initial", "refresh"]) {
  test(`plugin sockets: expire the grant while copying the ${phase} snapshot`, async t => {
    const { first, queue, member, epoch, delayTimers } = await running(t);
    const frames: WireFrame[] = [];
    const socket = recordingSocket(frame => frames.push(frame));
    const clone = structuredClone;
    t.mock.method(globalThis, "structuredClone", (value: { status?: string; kind?: string }) => {
      const copy = clone(value);
      if ((phase === "initial" ? value.status : value.kind) === "snapshot") delayTimers(4000);
      return copy;
    });
    const payload = { version: 1, kind: "subscribe", requestId: "1",
      bindingId: binding.bindingId, generation: binding.generation, channel: "count" };
    createPluginMessages(socket)(payload, JSON.stringify(payload), first);
    await new Promise(resolve => setImmediate(resolve));
    if (phase === "refresh") {
      assert.equal(frames[0]?.status, "snapshot");
      assert.equal((await send(queue, member, epoch)).status, "accepted");
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(first.resolve(binding.bindingId, binding.generation), undefined);
    assert.deepEqual(frames.map(frame => frame.status), phase === "initial" ? ["revoked"] : ["snapshot", "revoked"]);
  });
}

test("a joined retry receives an independent result even when the first caller mutates its reply", async t => {
  const { queue, member, epoch, api, rooms } = await running(t);
  const reader = rooms.join(session, "reader")!.member;
  const command = add(epoch, 0, 1, key(queue, member).commandId);
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  api.authorize = async body => {
    if (body.sessionToken === "reader") {
      entered();
      await held;
    }
  };
  const initial = queue.command(member, command);
  const joined = queue.command(reader, command);
  const accepted = await initial;
  assert.equal(accepted.status, "accepted");
  await blocked;
  const expected = structuredClone(accepted);
  Object.assign(accepted.personal, { payload: 0 });
  Object.assign(accepted.snapshot, { revision: 42 });
  release();
  assert.deepEqual(await joined, expected);
  assert.deepEqual(await queue.outcome(member, "count", command.commandId), expected);
});

test("concurrent retries share one decision; recovery checks the reconnecting sender and current read grant", async t => {
  const { queue, first, member, epoch, api, rooms, starts } = await running(t);
  const { commandId } = key(queue, member);
  const command = add(epoch, 0, 4, commandId);
  assert.equal((await queue.outcome(member, "count", commandId)).status, "unknown");
  const other = rooms.join({ ...session, identityId: "bob", sessionId: "second", participantId: "B" }, "other")!;
  assert.deepEqual(await queue.command(other.member, command), { status: "invalid" });
  const actions: string[] = [];
  api.authorize = async body => { actions.push(body.pluginRequest.authorize.action.kind); };
  const initial = queue.command(member, command);
  const { payload, ...rest } = command;
  const joined = queue.command(member, { payload, ...rest });
  const lookup = queue.outcome(member, "count", commandId);
  assert.deepEqual(await queue.command(member, { ...command, payload: 5 }), { status: "invalid" });
  const accepted = await initial;
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(await joined, accepted);
  assert.deepEqual(await lookup, accepted);
  assert.deepEqual(actions, ["outcome", "command", "outcome", "outcome"]);
  assert.deepEqual(await queue.command(member, { ...command, expectedRevision: 1 }), { status: "invalid" });
  assert.deepEqual(await queue.outcome(other.member, "count", commandId), { status: "invalid" });
  other.close();
  first.close();
  const reconnect = rooms.join({ ...session, sessionId: "reconnected" }, "fresh")!;
  await reconnect.refresh();
  const resumed = starts[1].openQueue();
  const sender = reconnect.member;
  assert.equal((await send(resumed, sender, epoch, 1)).status, "accepted");
  const recovered = await resumed.outcome(sender, "count", commandId);
  assert.deepEqual(recovered, accepted);
  Object.assign(recovered.personal, { payload: 0 });
  assert.deepEqual(await resumed.command(sender, command), accepted);
  const latest = await resumed.read(sender, "count");
  assert.equal(latest.status, "snapshot");
  assert.equal(latest.snapshot.payload, 5);
  const proofs: string[] = [];
  api.authorize = async body => {
    proofs.push(`${body.pluginRequest.sessionId}:${body.pluginRequest.authorize.action.kind}`);
    return Response.json({}, { status: 403 });
  };
  assert.deepEqual(await resumed.command(sender, command), { status: "denied" });
  assert.deepEqual(await resumed.outcome(sender, "count", commandId), { status: "denied" });
  assert.deepEqual(proofs, ["reconnected:outcome", "reconnected:outcome"]);
});

for (const status of ["denied", "failed"] as const) {
  test(`only joined commands inherit a ${status} attempt; outcome stays unknown`, async t => {
    const { queue, member, epoch, api, rooms, first } = await running(t);
    const reader = rooms.join(session, "reader")!.member;
    const { commandId } = key(queue, member);
    const command = add(epoch, 0, status === "failed" ? 99 : 1, commandId);
    api.authorize = async body => {
      if (body.pluginRequest.authorize.action.kind === "command") first.close();
    };
    const attempt = queue.command(member, command);
    const joined = queue.command(reader, command);
    const lookup = queue.outcome(reader, "count", commandId);
    assert.deepEqual(await attempt, { status });
    assert.deepEqual(await joined, { status });
    assert.equal((await lookup).status, "unknown");
    assert.equal((await queue.outcome(reader, "count", commandId)).status, "unknown");
  });
}

test("a joined retry keeps the first denial when a third socket succeeds during read authorization", async t => {
  const { queue, member, epoch, api, rooms, first } = await running(t);
  const reader = rooms.join(session, "reader")!.member;
  const retry = rooms.join(session, "retry")!.member;
  const command = add(epoch, 0, 1, key(queue, member).commandId);
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  api.authorize = async body => {
    if (body.sessionToken === member.token && body.pluginRequest.authorize.action.kind === "command") first.close();
    if (body.sessionToken === "reader") {
      entered();
      await held;
    }
  };
  const initial = queue.command(member, command);
  const joined = queue.command(reader, command);
  assert.deepEqual(await initial, { status: "denied" });
  await blocked;
  const accepted = await queue.command(retry, command);
  release();
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(await joined, { status: "denied" });
  assert.deepEqual(await queue.outcome(reader, "count", command.commandId), accepted);
});

test("busy binds the key to the original command without consuming its retry", async t => {
  const { queue, member, epoch } = await running(t);
  const command = add(epoch, 0, 1, key(queue, member).commandId);
  const reads = Array.from({ length: ROOM_PLUGIN_LIMITS.requestQueueSize }, () => queue.read(member, "count"));
  assert.deepEqual(await queue.command(member, command), { status: "busy" });
  await Promise.all(reads);
  assert.deepEqual(await queue.command(member, { ...command, payload: 4 }), { status: "invalid" });
  assert.equal((await queue.command(member, command)).status, "accepted");
});

test("outcome lookup sees a command committed while its read grant was pending", async t => {
  const { queue, member, epoch, api, rooms } = await running(t);
  const { commandId } = key(queue, member);
  const reader = rooms.join(session, "reader")!.member;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  api.authorize = async body => {
    if (body.sessionToken === "reader") await held;
  };
  const lookup = queue.outcome(reader, "count", commandId);
  const accepted = await queue.command(member, add(epoch, 0, 1, commandId));
  release();
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(await lookup, accepted);
});

test("rejection and future revision conflict remain final even after the position advances", async t => {
  const { queue, member, epoch } = await running(t);
  const illegal = add(epoch, 0, 0, key(queue, member).commandId);
  const future = add(epoch, 1, 1, key(queue, member).commandId);
  const rejected = await queue.command(member, illegal);
  const conflict = await queue.command(member, future);
  assert.equal(rejected.status, "rejected");
  assert.equal(conflict.status, "conflict");
  assert.equal((await send(queue, member, epoch)).status, "accepted");
  assert.deepEqual(await queue.command(member, illegal), rejected);
  assert.deepEqual(await queue.command(member, future), conflict);
  assert.deepEqual(await queue.outcome(member, "count", future.commandId), conflict);
});

test("full key storage preserves live outcomes and rejects expired keys before and after cleanup", async t => {
  const { queue, member, epoch, first, advance } = await running(t);
  const { commandId, validForMs } = key(queue, member);
  const original = add(epoch, 0, 1, commandId);
  const accepted = await queue.command(member, original);
  assert.equal(accepted.status, "accepted");
  const unused = add(epoch, 1, 1, key(queue, member).commandId);
  const capacity = Math.max(ROOM_PLUGIN_LIMITS.requestQueueSize,
    Math.ceil(ROOM_PLUGIN_LIMITS.requestsPerSecond * validForMs / 1000));
  for (let i = 2; i < capacity; i++) key(queue, member);
  assert.deepEqual(queue.issueKey(member, "count"), { status: "busy" });
  advance(validForMs / 2);
  await first.refresh();
  advance(validForMs / 2 - 1);
  const replay = await queue.command(member, original);
  assert.equal(replay.status, "accepted");
  assert.ok(replay.until > accepted.until);
  assert.deepEqual(replay, { ...accepted, until: replay.until });
  advance(1);
  assert.deepEqual(await queue.outcome(member, "count", commandId), { status: "invalid" });
  assert.deepEqual(await queue.command(member, unused), { status: "invalid" });
  assert.equal((await send(queue, member, epoch, 1)).status, "accepted");
  assert.deepEqual(await queue.command(member, original), { status: "invalid" });
  assert.deepEqual(await queue.command(member, unused), { status: "invalid" });
});

test("expiry during final authorization prevents commit and late delivery", async t => {
  const { queue, member, epoch, first, advance, api, delayTimers, rooms } = await running(t);
  const { commandId, validForMs } = key(queue, member);
  const prior = key(queue, member);
  assert.equal((await queue.command(member, add(epoch, 0, 0, prior.commandId))).status, "rejected");
  advance(validForMs / 2);
  await first.refresh();
  advance(validForMs / 2 - 1);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  api.authorize = async body => {
    if (body.pluginRequest.authorize.action.kind === "command") delayTimers(1);
    if (body.sessionToken === "reader") await held;
  };
  const reader = rooms.join(session, "reader")!.member;
  const delayed = queue.outcome(reader, "count", prior.commandId);
  assert.deepEqual(await queue.command(member, add(epoch, 0, 1, commandId)), { status: "denied" });
  release();
  assert.deepEqual(await delayed, { status: "denied" });
  const latest = await queue.read(member, "count");
  assert.equal(latest.status, "snapshot");
  assert.equal(latest.snapshot.revision, 0);
});

test("one binding commits revision 18 once and separates the sender's outcome from the current view", async t => {
  const { queue, starts, rooms, member, epoch, api } = await running(t);
  for (let revision = 0; revision < 17; revision++) {
    assert.equal((await send(queue, member, epoch, revision)).status, "accepted");
  }
  const other = rooms.join({ ...session, identityId: "bob", sessionId: "second", participantId: "B" }, "second-token")!;
  const actions: PluginAction[] = [];
  api.authorize = async body => {
    const { authorize, sessionId } = body.pluginRequest;
    actions.push(authorize.action);
    if (authorize.action.kind === "subscribe") return;
    assert.deepEqual([sessionId, body.participantId, body.sessionToken, authorize.identityId,
      authorize.generation, authorize.revision], ["second", "B", "second-token", "bob", 2, 3]);
  };
  const rejected = await send(queue, other.member, epoch, 17, 0);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.personal.reason, "illegal");
  assert.equal(rejected.personal.payload, 77);
  assert.equal(rejected.personal.revision, 17);
  actions.length = 0;
  const [success, conflict] = await Promise.all([
    send(queue, other.member, epoch, 17), send(starts[0].openQueue(), member, epoch, 17)
  ]);
  assert.equal(success.status, "accepted");
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(actions, [{ kind: "outcome", channel: "count", senderIdentityId: "bob" },
    { kind: "command", channel: "count", operation: "add" }, { kind: "subscribe", channel: "count" }]);
  assert.equal(success.personal.payload, 88);
  assert.deepEqual(success.snapshot, { sdkApiVersion: 2, kind: "snapshot", direction: "host->client",
    channel: "count", schemaVersion: 1, epoch, revision: 18, payload: 18 });
  assert.deepEqual(conflict, { status: "conflict", snapshot: success.snapshot, until: success.until });
  assert.doesNotMatch(JSON.stringify([success, conflict, rejected]), /private-state|"state"/);
  api.authorize = async () => Response.json({}, { status: 403 });
  assert.deepEqual(await send(queue, member, epoch, 17), { status: "denied" });
});

test("a read-only binding denies even a hanging command before guest execution and authorization", async t => {
  const { api, rooms, starts } = fixture(t);
  api.bindings = [{ ...binding, channels: [{ ...binding.channels[0], commands: [] }] }];
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  const initial = await queue.read(first.member, "count");
  assert.equal(initial.status, "snapshot");
  let requests = 0;
  api.authorize = async () => { requests++; };
  assert.deepEqual(await queue.command(first.member, add(initial.snapshot.epoch, 0, 99)), { status: "denied" });
  assert.equal(requests, 0);
});

test("a verified role change cancels queued commands and allows new actions on the same socket", async t => {
  const { queue, api, first, member, epoch, advance } = await running(t);
  const revisions: number[] = [];
  let entered!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  api.authorize = async body => {
    const { action, authorityRevision } = body.pluginRequest.authorize;
    revisions.push(authorityRevision);
    if (action.kind === "command" && authorityRevision === 1) {
      entered();
      await new Promise(() => {});
    }
  };
  const reset = { ...add(epoch), name: "reset", commandId: key(queue, member).commandId };
  assert.deepEqual(await queue.command(member, { ...reset, payload: 99 }), { status: "denied" });
  assert.deepEqual(revisions, []);
  const pending = [send(queue, member, epoch), send(queue, member, epoch)];
  await blocked;
  const original = member.authority;
  first.updateSession({ ...session });
  assert.ok(!original.aborted);
  first.updateSession({ ...session, role: "host", permissions: getRoomPermissions("host"), authorityRevision: 2 });
  assert.ok(original.aborted);
  assert.deepEqual(await Promise.all(pending), [{ status: "denied" }, { status: "denied" }]);
  advance(2100);
  await first.refresh();
  first.updateSession(session); // A late verification must not restore the former role.
  const view = await queue.read(member, "count");
  assert.equal(view.status, "snapshot");
  assert.equal(view.snapshot.revision, 0);
  assert.equal((await queue.command(member, reset)).status, "accepted");
  assert.deepEqual(revisions, [1, 1, 2, 2, 2]);
});

test("a second socket revokes a delayed read and queued command across the participant's sessions", async t => {
  const { queue, api, first, member, epoch, rooms } = await running(t);
  const host = { ...session, role: "host" as const, permissions: getRoomPermissions("host"), authorityRevision: 2 };
  first.updateSession(host);
  const second = rooms.join(host, "second")!;
  const other = rooms.join({ ...host, sessionId: "other", expiresAtSeconds: host.expiresAtSeconds + 10 }, "third")!;
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const proofs: unknown[] = [];
  api.authorize = async ({ sessionToken, pluginRequest }) => {
    proofs.push([sessionToken, pluginRequest.sessionId, pluginRequest.authorize.authorityRevision]);
    entered();
    await delayed;
  };
  const reset = { ...add(epoch), name: "reset", commandId: key(queue, member).commandId };
  const pending = [queue.read(member, "count"), queue.command(member, reset), queue.command(other.member, reset)];
  await blocked;
  second.updateSession({ ...session, authorityRevision: 3 });
  release();
  assert.deepEqual(await Promise.all(pending), pending.map(() => ({ status: "denied" })));
  second.close();
  first.updateSession(host);
  assert.equal((await queue.command(member, reset)).status, "denied");
  assert.equal(other.member.session.expiresAtSeconds, host.expiresAtSeconds + 10);
  for (const sender of [member, other.member]) {
    const view = await queue.read(sender, "count");
    assert.equal(view.status, "snapshot");
    assert.equal(view.snapshot.revision, 0);
  }
  assert.deepEqual(proofs, [["first", "session", 2], ["first", "session", 3], ["third", "other", 3]]);
});

test("admission observes assignment revocation independently of role and never renews an old login", async t => {
  const { queue, rooms, member, epoch } = await running(t);
  const assigned = { ...session, roomAdministratorRevision: 1, roomAdministratorAssignmentId: randomUUID() };
  const proof = { ...assigned, sessionId: "admin", roomAdministratorAdmission: true as const };
  const admin = rooms.join(proof, "admin")!;
  const reset = { ...add(epoch), name: "reset" };
  const grant = member.authority;
  rooms.observe({ ...session, roomAdministratorRevision: 2 });
  assert.ok(grant.aborted);
  assert.equal((await queue.read(admin.member, "count")).status, "denied");
  admin.updateSession(proof);
  assert.equal((await queue.command(member, reset)).status, "denied");
  const fresh = rooms.join({ ...session, sessionId: "fresh", authEpoch: 2 }, "fresh")!;
  assert.equal((await queue.read(member, "count")).status, "denied");
  assert.equal((await queue.read(fresh.member, "count")).status, "snapshot");
});

test("local filter, guest failure, revocation and expired final grant leave the original position intact", async t => {
  const { queue, api, member, epoch, rooms, delayTimers, starts } = await running(t);
  const foreign = rooms.join({ ...session, roomId: "other" }, "other")!;
  assert.equal((await queue.command(foreign.member, add(epoch))).status, "denied");
  foreign.close();
  assert.equal((await queue.command(member, add(epoch))).status, "invalid");
  const valid = add(epoch, 0, 1, key(queue, member).commandId);
  assert.equal((await queue.command(member, { ...valid, epoch: undefined })).status, "invalid");
  assert.equal((await queue.command(member, { ...valid, name: "unknown" })).status, "invalid");
  assert.equal((await queue.command(member, { ...valid, payload: 101 })).status, "invalid");
  assert.equal((await send(queue, member, epoch, 0, 99)).status, "failed");
  api.authorize = async body => {
    if (body.pluginRequest.authorize.action.kind === "outcome") return Response.json({}, { status: 403 });
  };
  assert.deepEqual(await send(queue, member, epoch), { status: "denied" });
  let revoked = false;
  api.authorize = async body => {
    if (revoked && body.pluginRequest.authorize.action.kind === "command") return Response.json({}, { status: 403 });
  };
  const pending = send(queue, member, epoch);
  await new Promise(resolve => setImmediate(resolve));
  revoked = true;
  assert.deepEqual(await pending, { status: "denied" });
  api.authorize = async body => {
    if (body.pluginRequest.authorize.action.kind === "command") delayTimers(4000);
  };
  assert.deepEqual(await send(queue, member, epoch), { status: "denied" });
  api.authorize = async () => {};
  const reconnect = rooms.join(session, "fresh")!;
  await reconnect.refresh();
  assert.equal((await queue.command(member, add(epoch))).status, "denied");
  const accepted = await send(starts[1].openQueue(), reconnect.member, epoch);
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.snapshot.payload, 1);
});

test("authorization uses the API clock and bounds the grant by the sender's shorter session", async t => {
  const { api, rooms, starts, delayTimers } = fixture(t);
  const now = Math.floor(Date.now() / 1000);
  const issued = now - 10;
  api.issuedAt = () => issued * 1000;
  const first = rooms.join(session, "first")!;
  await first.refresh();
  const queue = starts[0].openQueue();
  const initial = await queue.read(first.member, "count");
  assert.equal(initial.status, "snapshot");
  const ahead = rooms.join({ ...session, sessionId: "ahead", expiresAtSeconds: issued + 5 }, "ahead")!;
  const clock = t.mock.method(Date, "now", () => issued * 1000 + 4500);
  const actions: string[] = [];
  api.authorize = async body => {
    actions.push(body.pluginRequest.authorize.action.kind);
    if (actions.length === 2) {
      delayTimers(600);
      clock.mock.mockImplementation(() => issued * 1000 + 5100);
    }
  };
  const result = await send(queue, ahead.member, initial.snapshot.epoch);
  assert.deepEqual(actions, ["outcome", "command"]);
  assert.equal(result.status, "accepted");
  clock.mock.restore();
  ahead.close();
  first.close();

  api.issuedAt = () => (now + 10) * 1000;
  const next = rooms.join(session, "next")!;
  await next.refresh();
  const sender = rooms.join({ ...session, sessionId: "short", expiresAtSeconds: now + 11 }, "short")!;
  api.authorize = async () => { delayTimers(1000); };
  const resumed = starts[1].openQueue();
  const shortCommand = add(initial.snapshot.epoch, 1, 1, key(resumed, sender.member).commandId);
  assert.equal((await resumed.read(sender.member, "count")).status, "denied");
  assert.deepEqual(resumed.issueKey(sender.member, "count"), { status: "denied" });
  assert.equal((await resumed.command(sender.member, shortCommand)).status, "denied");
  assert.equal((await resumed.read(next.member, "count")).status, "snapshot");
});

test("a looping guest cannot grow the queue or consume the next command", async t => {
  const { queue, member, epoch } = await running(t);
  const loop = send(queue, member, epoch, 0, 99);
  const queued = Array.from({ length: ROOM_PLUGIN_LIMITS.requestQueueSize - 1 }, () => send(queue, member, epoch));
  const overflow = Array.from({ length: 3 }, () => send(queue, member, epoch));
  assert.ok((await Promise.all(overflow)).every(result => result.status === "busy"));
  assert.equal((await loop).status, "failed");
  const [next, ...rest] = await Promise.all(queued);
  assert.equal(next.status, "accepted");
  assert.equal(next.snapshot.revision, 1);
  assert.ok(rest.every(result => result.status === "conflict"));
});

test("a full queue and a hung grant do not block another room; timeout cancels without a write", async t => {
  const { queue, member, starts, rooms, api, epoch, advance, first } = await running(t);
  const neighbor = rooms.join({ ...session, roomId: "neighbor", roomInstance: "b".repeat(32) }, "neighbor")!;
  await neighbor.refresh();
  const otherQueue = starts[1].openQueue();
  let entered!: (signal: AbortSignal) => void;
  const blocked = new Promise<AbortSignal>(resolve => { entered = resolve; });
  api.authorize = async (body, signal) => {
    if (body.pluginRequest.authorize.action.kind === "command") {
      entered(signal);
      await new Promise(() => {});
    }
  };
  const work = Array.from({ length: ROOM_PLUGIN_LIMITS.requestQueueSize }, () => send(queue, member, epoch));
  const signal = await blocked;
  assert.equal((await send(queue, member, epoch)).status, "busy");
  assert.equal((await otherQueue.read(neighbor.member, "count")).status, "snapshot");
  advance(4001);
  assert.ok(signal.aborted);
  assert.ok((await Promise.all(work)).every(r => r.status === "denied"));
  await first.refresh();
  const resumed = await starts.at(-1)!.openQueue().read(member, "count");
  assert.equal(resumed.status, "snapshot");
  assert.equal(resumed.snapshot.revision, 0);
  assert.equal(resumed.snapshot.epoch, epoch);
});

test("returning after a gap in server ownership requires reset; a new binding starts independently", async t => {
  const { queue, member, starts, api, epoch, advance, first } = await running(t);
  const original = add(epoch, 0, 1, key(queue, member).commandId);
  assert.equal((await queue.command(member, original)).status, "accepted");
  api.bindings = [];
  api.hidden = [binding.bindingId];
  api.revision++;
  advance(2100);
  await first.refresh();
  assert.ok(starts[0].signal.aborted);
  api.hidden = [];
  api.bindings = [{ ...binding, generation: ++api.revision }, { ...binding, bindingId: randomUUID(), generation: ++api.revision }];
  advance(2100);
  await first.refresh();
  const returned = starts.find(s => s.binding.generation === 5)!;
  const fresh = starts.find(s => s.binding.generation === 6)!;
  const change = { fromGeneration: 2, toGeneration: 5, decision: "transfer" } as const;
  assert.throws(() => returned.openQueue(), /confirmation/);
  assert.throws(() => returned.openQueue(change), /missing_state/);
  assert.throws(() => fresh.openQueue({ ...change, toGeneration: 6 }), /missing_state/);
  assert.equal((await fresh.openQueue().read(member, "count")).status, "snapshot");
  const reset = returned.openQueue({ ...change, decision: "reset" });
  const view = await reset.read(member, "count");
  assert.equal(view.status, "snapshot");
  assert.notEqual(view.snapshot.epoch, epoch);
  assert.equal(view.snapshot.revision, 0);
  assert.equal((await reset.command(member, original)).status, "invalid");
  assert.equal((await reset.outcome(member, "count", original.commandId)).status, "invalid");

  // Delete one hidden and one visible binding. Reuse IDs in the double to detect retained reset markers.
  api.hidden = [binding.bindingId];
  api.bindings = [fresh.binding];
  api.revision++;
  advance(2100);
  await first.refresh();
  api.hidden = [];
  api.bindings = [];
  api.revision++;
  advance(2100);
  await first.refresh();
  api.bindings = [binding, fresh.binding].map(b => ({ ...b, generation: ++api.revision }));
  advance(2100);
  await first.refresh();
  assert.equal(starts.length, 5);
  for (const active of starts.slice(-2)) assert.doesNotThrow(() => active.openQueue());
});

test("disable and re-enable between polls cannot restore the position after the last socket leaves", async t => {
  const { queue, member, starts, api, epoch, first, rooms } = await running(t);
  assert.equal((await send(queue, member, epoch)).status, "accepted");
  first.close();
  api.bindings = [];
  api.revision++;
  api.bindings = [{ ...binding, generation: ++api.revision }];
  const next = rooms.join(session, "next")!;
  await next.refresh();
  const change = { fromGeneration: binding.generation, toGeneration: api.revision, decision: "transfer" } as const;
  assert.throws(() => starts[1].openQueue(), /confirmation/);
  assert.throws(() => starts[1].openQueue(change), /missing_state/);
  const reset = starts[1].openQueue({ ...change, decision: "reset" });
  const view = await reset.read(next.member, "count");
  assert.equal(view.status, "snapshot");
  assert.notEqual(view.snapshot.epoch, epoch);
  assert.equal(view.snapshot.revision, 0);
  assert.equal(view.snapshot.payload, 0);
});

const channel = counter.channels![0];
const incompatiblePackages: Record<string, RoomPluginV2Manifest> = {
  application: { ...counter, id: "another" },
  owner: { ...counter, channels: [{ ...channel, owner: "external", connection: "remote" }, { ...channel, name: "local" }] },
  state: { ...counter, channels: [{ ...channel, stateVersion: 2 }] },
  snapshot: { ...counter, channels: [{ ...channel, publicSnapshot: { ...channel.publicSnapshot, schemaVersion: 2 } }] }
};
for (const [kind, manifest] of Object.entries(incompatiblePackages)) {
  test(`equal module bytes cannot hide a change of ${kind} in the active package`, async t => {
    const { member, starts, api, epoch, first, advance } = await running(t);
    api.bindings = [{ ...binding, packageId: randomUUID(), artifactSha256: "d".repeat(64), generation: ++api.revision, manifest }];
    advance(2100);
    await first.refresh();
    const change = { fromGeneration: binding.generation, toGeneration: api.revision, decision: "transfer" } as const;
    assert.throws(() => starts[1].openQueue(change), /incompatible_channel/);
    if (kind === "snapshot") {
      const reset = starts[1].openQueue({ ...change, decision: "reset" });
      const view = await reset.read(member, "count");
      assert.equal(view.status, "snapshot");
      assert.equal(view.snapshot.schemaVersion, 2);
      assert.notEqual(view.snapshot.epoch, epoch);
    } else {
      api.bindings = [{ ...binding, generation: ++api.revision }];
      advance(2100);
      await first.refresh();
      assert.throws(() => starts[2].openQueue({ ...change, toGeneration: api.revision }), /missing_state/);
    }
  });
}

test("upgrade, rollback and config change fence pending work and require a compatible transfer or reset", async t => {
  const { queue, member, starts, api, epoch, advance, first } = await running(t);
  const original = add(epoch, 0, 1, key(queue, member).commandId);
  assert.equal((await queue.command(member, original)).status, "accepted");
  let entered!: () => void, resume!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { resume = resolve; });
  api.authorize = async body => {
    if (body.pluginRequest.authorize.action.kind === "command") {
      entered();
      await held;
    }
  };
  const pending = [send(queue, member, epoch, 1), send(queue, member, epoch, 1)];
  await blocked;
  async function replace(next: typeof binding) {
    api.bindings = [{ ...next, generation: ++api.revision }];
    advance(2100);
    await first.refresh();
    return starts.at(-1)!;
  }
  api.source = source + "\n// next";
  const next = { ...counter, version: "2.0.0", roomSha256: createHash("sha256").update(api.source).digest("hex") };
  const upgraded = await replace({ ...binding, packageId: randomUUID(), manifest: next, roomSha256: next.roomSha256 });
  resume();
  assert.ok((await Promise.all(pending)).every(r => r.status === "denied"));
  assert.throws(() => upgraded.openQueue(), /confirmation/);
  const transfer = { fromGeneration: 2, toGeneration: 4, decision: "transfer" } as const;
  const updated = upgraded.openQueue(transfer);
  assert.equal((await updated.command(member, original)).status, "invalid");
  assert.equal((await send(updated, member, epoch, 1, 2)).status, "accepted");
  api.source = source;
  const rollback = await replace(binding);
  assert.throws(() => rollback.openQueue(transfer), /confirmation/);
  const restored = rollback.openQueue({ fromGeneration: 4, toGeneration: 5, decision: "transfer" });
  const view = await restored.read(member, "count");
  assert.equal(view.status, "snapshot");
  assert.equal(view.snapshot.payload, 3);
  assert.equal(view.snapshot.epoch, epoch);
  assert.equal((await send(restored, member, epoch, 2, 2)).status, "accepted");
  const reconfigured = await replace({ ...binding, config: { speed: 2 } });
  assert.throws(() => reconfigured.openQueue(), /confirmation/);
  const reset = reconfigured.openQueue({ fromGeneration: 5, toGeneration: 6, decision: "reset" });
  const stale = await reset.read(member, "count");
  assert.equal(stale.status, "snapshot");
  assert.notEqual(stale.snapshot.epoch, epoch);
  assert.equal(stale.snapshot.revision, 0);
  assert.equal((await send(reset, member, epoch)).status, "invalid");
  assert.equal((await restored.command(member, add(epoch, 2))).status, "denied");
});

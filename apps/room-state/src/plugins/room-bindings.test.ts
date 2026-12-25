import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ROOM_PLUGIN_LIMITS, type RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { getRoomPermissions } from "@vrata/shared-types";
import { createDocumentSurfaceGuard, SurfaceHandlerReplaced } from "../document-surface-guard.js";
import { latestVerifiedRoomSession, type VerifiedRoomSessionV2 } from "../identity-v2-session.js";
import { createConfigurationReader, type PluginAction, type ServerBinding } from "./configuration.js";
import { createRoomBindings, type ActiveBinding, type Member } from "./room-bindings.js";

const session: VerifiedRoomSessionV2 = {
  roomId: "room", tenantId: "tenant", roomInstance: "a".repeat(32), participantId: "member", identityId: "id",
  sessionId: "session", authEpoch: 1, authorityRevision: 1, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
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
    hidden: [] as string[],
    authorize: async (_body: { sessionToken: string; participantId: string; pluginRequest: {
      sessionId: string; authorize: { action: PluginAction; generation: number; revision: number; identityId: string; authorityRevision: number }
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
    const refusal = await api.waitSnapshot(sessionId, init!.signal!);
    if (refusal) return refusal;
    const issuedAtMs = api.issuedAt();
    return Response.json({ sessionId, roomInstance, handler, roomId: body.roomId, tenantId: session.tenantId,
      installedBindingIds: [...api.hidden, ...api.bindings.map(b => b.bindingId)],
      revision: api.revision, bindings: api.bindings, issuedAtMs, leaseExpiresAtMs: issuedAtMs + api.lease(sessionId) });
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
  assert.deepEqual(await starts[1].openQueue().read(next.member, "count"), saved);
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
  assert.deepEqual(await starts[1].openQueue().read(reconnect.member, "count"), saved);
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
  assert.deepEqual(await queue.outcome(member, "count", commandId), { status: "unknown" });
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
    assert.deepEqual(await lookup, { status: "unknown" });
    assert.deepEqual(await queue.outcome(reader, "count", commandId), { status: "unknown" });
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
  assert.deepEqual(await queue.command(member, original), accepted);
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
  assert.deepEqual(conflict, { status: "conflict", snapshot: success.snapshot });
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

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import { getRoomPermissions } from "@vrata/shared-types";
import { createDocumentSurfaceGuard, SurfaceHandlerReplaced } from "../document-surface-guard.js";
import { latestVerifiedRoomSession, type VerifiedRoomSessionV2 } from "../identity-v2-session.js";
import { createConfigurationReader } from "./configuration.js";
import { createRoomBindings, type ActiveBinding } from "./room-bindings.js";

const session: VerifiedRoomSessionV2 = {
  roomId: "room", tenantId: "tenant", roomInstance: "a".repeat(32), participantId: "member", identityId: "id",
  sessionId: "session", authEpoch: 1, authorityRevision: 1, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
  displayName: "Member", role: "member", permissions: getRoomPermissions("member")
};
const source = "export function decide() {}";
const roomSha256 = createHash("sha256").update(source).digest("hex");
const binding = { bindingId: randomUUID(), packageId: randomUUID(), generation: 2, config: {},
  roomSha256, descriptorSha256: "b".repeat(64), artifactSha256: "c".repeat(64) };

function fixture(t: TestContext, automatic = false) {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  t.mock.timers.enable({ apis: automatic ? ["setTimeout", "setInterval"] : ["setTimeout"] });
  const advance = (ms: number) => { time += ms; t.mock.timers.tick(ms); };
  const starts: ActiveBinding[] = [];
  const api = { revision: 3, bindings: [binding], unavailable: false, replaced: false, corrupt: false,
    activations: 0, snapshots: 0, modules: 0, lease: (_sessionId: string) => 4000,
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
    const { sessionId, roomInstance, handler, module } = body.pluginRequest;
    if (module) {
      api.modules++;
      const refusal = await api.wait(module.bindingId, init!.signal!);
      if (refusal) return refusal;
      return new Response(api.corrupt ? "bad" : source, { headers: { "x-room-sha256": roomSha256 } });
    }
    api.snapshots++;
    const refusal = await api.waitSnapshot(sessionId, init!.signal!);
    if (refusal) return refusal;
    const issuedAtMs = Date.now();
    return Response.json({ sessionId, roomInstance, handler, roomId: body.roomId, tenantId: session.tenantId,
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
  starts[0].state.set("turn", 4);
  open = false;
  const next = rooms.join(session, "next")!;
  assert.equal(starts[0].current(), false);
  assert.ok(starts[0].signal.aborted);
  await next.refresh();
  first.close();
  assert.equal(api.snapshots, 2);
  assert.ok(starts[1].current());
  assert.equal(starts[1].state.get("turn"), 4);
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
  starts[0].state.set("turn", 4);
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
  assert.equal(starts[1].state.get("turn"), 4);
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
  starts[0].state.set("turn", 1);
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
  assert.equal(starts[1].state.size, 0);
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

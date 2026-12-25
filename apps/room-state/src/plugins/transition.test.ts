import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { Worker } from "node:worker_threads";
import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, validateRoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { runTransition, type TransitionHost } from "./transition.js";

const number = { type: "number", minimum: 0, maximum: 100 } as const;
function host(source: string): TransitionHost {
  const roomSha256 = createHash("sha256").update(source).digest("hex");
  return {
    tenantId: "tenant", roomInstance: "instance", module: Buffer.from(source),
    binding: { bindingId: "binding", generation: 1, config: {}, roomSha256 },
    manifest: {
      schemaVersion: 2, sdkApiVersion: 2, id: "counter", version: "1.0.0", displayName: "Counter",
      configSchema: {}, clientSha256: "0".repeat(64), roomSha256,
      channels: [{
        owner: "room", name: "counter", stateVersion: 1,
        commands: [{ name: "add", schemaVersion: 1, payloadSchema: number, outcomeSchema: number }],
        publicSnapshot: { schemaVersion: 1, schema: number }
      }]
    }
  };
}
const init = { kind: "init", channel: "counter", participantId: "alice", hostTimeMs: 42 } as const;
const decide = {
  ...init, kind: "decide", state: { count: 5 },
  command: {
    sdkApiVersion: 2, kind: "command", direction: "host->room", channel: "counter", name: "add",
    schemaVersion: 1, commandId: "a", expectedRevision: 0, payload: 3
  }
} as const;

test("fresh room modules see only host time, binding-local alias and explicit state", async () => {
  const plugin = host(`
    let runs = 0;
    export function init(context) {
      for (const name of ["Date", "performance", "process", "require", "Buffer", "fetch", "WebSocket",
        "setTimeout", "crypto", "Atomics", "SharedArrayBuffer", "WebAssembly", "console"]) {
        if (name in globalThis) throw name;
      }
      if ("random" in Math || ++runs !== 1) throw null;
      return { status: "accepted", state: context, publicView: context.hostTimeMs };
    }
    export function decide(state, command, context) {
      if (++runs !== 1) throw null;
      state.count += command.payload;
      return { status: "accepted", state: context.actor, publicView: state.count, response: context.hostTimeMs };
    }`);
  const first = await runTransition(plugin, init);
  assert.equal(first.status, "accepted");
  const actor = (first.state as { actor: string }).actor;
  assert.match(actor, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(JSON.stringify(first.state)), { actor, hostTimeMs: 42, config: {}, channel: "counter" });
  assert.equal(first.publicView, 42);
  assert.deepEqual(await runTransition(plugin, init), first);
  const result = await runTransition(plugin, decide);
  assert.equal(result.status, "accepted");
  assert.equal(result.state, actor);
  assert.equal(result.publicView, 8);
  assert.equal(result.response, 42);
  assert.deepEqual(await runTransition(plugin, decide), result);
  assert.equal(decide.state.count, 5);
  for (const changed of [{ generation: 2 }, { bindingId: "other" }]) {
    const other = await runTransition({ ...plugin, binding: { ...plugin.binding, ...changed } }, decide);
    assert.equal(other.status, "accepted");
    assert.notEqual(other.state, actor);
  }
  assert.notDeepEqual(await runTransition(plugin, { ...decide, participantId: "bob" }), result);
});

test("transition validates module, channel, command, state, public view and private response", async () => {
  const plugin = host(`export function decide() { return {status:"rejected",reason:"illegal"} }`);
  assert.equal((await runTransition(plugin, decide)).status, "rejected");
  await assert.rejects(runTransition({ ...plugin, module: Buffer.from("other") }, decide));
  await assert.rejects(runTransition(plugin, { ...decide, channel: "other" }));
  await assert.rejects(runTransition(plugin, { ...decide, state: NaN }));
  await assert.rejects(runTransition(plugin, { ...decide, hostTimeMs: -1 }));
  await assert.rejects(runTransition(plugin, { ...decide, command: { ...decide.command, payload: 101 } }));
  await assert.rejects(runTransition(plugin, { ...decide, command: { ...decide.command, direction: "client->host" } }));
  for (const fields of [
    'status:"rejected",reason:"illegal",state:2', 'status:"accepted",state:null,publicView:101',
    'status:"accepted",state:1,publicView:2,response:"bad"', 'status:"accepted",state:NaN,publicView:1',
    `status:"accepted",state:"x".repeat(${ROOM_PLUGIN_LIMITS.messageBytes}),publicView:1`,
    'status:"accepted",get state(){return 1},publicView:1', 'status:"accepted",publicView:1'
  ]) {
    await assert.rejects(runTransition(host(`export function decide(){return {${fields}}}`), decide));
  }
});

for (const count of [ROOM_PLUGIN_V2_LIMITS.messageDefinitions, 24]) {
  test(`init and decide accept a channel with ${count} commands within manifest limits`, async () => {
    const plugin = host(`
      export function init(){return {status:"accepted",state:[],publicView:1}}
      export function decide(state){return {status:"accepted",state,publicView:2,response:3}}`);
    const channel = plugin.manifest.channels![0]!;
    const add = channel.commands[0]!;
    const payloadSchema = count === 24
      ? { type: "enum" as const, values: Array.from({ length: 16 }, (_, i) => `${i}${"x".repeat(190)}`) }
      : number;
    const commands = Array.from({ length: count - 1 }, (_, i) => ({ ...add, name: `other${i}`, payloadSchema }));
    plugin.manifest = validateRoomPluginV2Manifest({
      ...plugin.manifest, channels: [{ ...channel, commands: [...commands, add] }]
    });
    if (count === 24) assert.ok(Buffer.byteLength(JSON.stringify(commands)) > ROOM_PLUGIN_V2_LIMITS.dataSchemaBytes * 4);
    const first = await runTransition(plugin, init);
    assert.equal(first.status, "accepted");
    const next = await runTransition(plugin, { ...decide, state: first.state });
    assert.equal(next.status, "accepted");
    assert.equal(next.response, 3);
  });
}

test("init rejects array subclasses before serialization loses their prototype", async () => {
  const plugin = host(`
    class Moves extends Array { last(){return this.at(-1)} }
    export function init(){return {status:"accepted",state:new Moves(),publicView:1}}`);
  await assert.rejects(runTransition(plugin, init), /^Error: guest_failure$/);
});

test("accepted proposals must fit both versioned messages sent to clients", async () => {
  const schema = { type: "string", minBytes: 0, maxBytes: 4096 } as const;
  for (const fields of ['publicView:"\\u0001".repeat(2715)', 'publicView:"",response:"\\u0001".repeat(2700)']) {
    // Each control character takes six JSON bytes. The proposal alone fits the SDK limit.
    const plugin = host(`export function decide(){
      return {status:"accepted",state:null,${fields}}
    }`);
    const channel = plugin.manifest.channels![0]!;
    plugin.manifest = { ...plugin.manifest, channels: [{
      ...channel, publicSnapshot: { schemaVersion: 1, schema },
      commands: [{ ...channel.commands[0]!, outcomeSchema: schema }]
    }] };
    await assert.rejects(runTransition(plugin, decide), { code: "message_too_large" });
  }
});

test("stuck WASM is interrupted and transitions can be cancelled", async () => {
  const stuck = host("export function decide(){while(true){}}");
  await assert.rejects(runTransition(stuck, decide), /execution_timeout/);
  const stop = new AbortController();
  const cancelled = runTransition(stuck, decide, stop.signal);
  stop.abort();
  await assert.rejects(cancelled, /transition_aborted/);
});

test("a neighbor finishes before the parent terminates an unresponsive worker", async t => {
  let exited = false;
  let stopping = false;
  let dispatch!: () => void;
  const blocked = new Promise<void>(resolve => { dispatch = resolve; });
  process.once("worker", (worker: Worker) => {
    // Drop delivery after real WASM startup. No guest code or interrupt can reply.
    t.mock.method(worker, "postMessage", dispatch);
    const terminate = worker.terminate.bind(worker);
    t.mock.method(worker, "terminate", () => {
      stopping = true;
      return terminate();
    });
    worker.once("exit", () => { exited = true; });
  });
  const plugin = host("export function init(){return {status:'accepted',state:null,publicView:1}}");
  const timeout = assert.rejects(runTransition(plugin, init), /worker_timeout/);
  await Promise.race([blocked, timeout]);
  const neighbor = await runTransition(plugin, init);
  assert.equal(neighbor.status, "accepted");
  assert.equal(stopping, false);
  assert.equal(exited, false);
  await timeout;
  assert.equal(exited, true);
});

test("guest exception and stack exhaustion fail without exporting guest errors", async () => {
  for (const body of ['throw new Error("private")', "return init()"]) {
    await assert.rejects(runTransition(host(`export function init(){${body}}`), init), /^Error: guest_failure$/);
  }
});

test("guest heap limit applies even when the result is small", async () => {
  const allocate = (size: number) => runTransition(host(`export function init(){
    const text = "x".repeat(${size});
    return {status:"accepted",state:text.length,publicView:1}
  }`), init);
  const size = ROOM_PLUGIN_LIMITS.messageBytes + 1;
  const control = await allocate(size);
  assert.equal(control.status, "accepted");
  assert.equal(control.state, size);
  await assert.rejects(allocate(ROOM_PLUGIN_LIMITS.vmHeapBytes + 1), /^Error: guest_failure$/);
});

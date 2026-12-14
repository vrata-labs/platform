import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { TestQuickJSWASMModule } from "quickjs-emscripten-core";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import type { RoomPluginResponse } from "@vrata/room-plugin-sdk";
import { createPluginQuickJS } from "./quickjs-module.js";
import { PluginVm, type VmTurn } from "./vm.js";
import { PluginKernelClient, type KernelWorker } from "./kernel-client.js";
import type { KernelCommand, KernelReply } from "./kernel-protocol.js";
import { RoomPluginController } from "./controller.js";
import { RoomPluginSeatAdapter, type RoomPluginSeatWorld } from "./seat-adapter.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, type RoomPluginRuntimeSnapshot } from "./runtime-dto.js";
import { SANDBOX_LIMITS, SandboxError } from "./limits.js";

let module: TestQuickJSWASMModule, wasm: WebAssembly.Module, source: string;
before(async () => {
  wasm = await WebAssembly.compile(Uint8Array.from(await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")))));
  module = new TestQuickJSWASMModule(await createPluginQuickJS(wasm));
  source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/auto-seat/entry.bundle.mjs", import.meta.url), "utf8");
});
const capabilities = ["status.set", "seating.claimSelfOnEntry", "seating.cancelPendingOwnClaim"] as const;
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
async function until(check: () => boolean) {
  for (let i = 0; i < 1000; i++) { if (check()) return; await delay(1); }
  assert.fail("causal_condition_not_reached");
}

/** Only the worker boundary is controlled. Controller, broker, adapter, facade queue
 * and scaffold VM are real. Consumption is recorded at vm.event, NOT at event()
 * dispatch or lifecycle promise completion. This is not a browser elapsed proof
 * or a replacement for the trusted kernel's independent watchdog tests. */
function harness(t: TestContext, entry = source) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0, alias = 0;
  const artifact = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: "external.causal-seat", version: "1.0.0",
    displayName: "Causal seat", requestedCapabilities: [...capabilities], configSchema: {} }, entry);
  const snapshot = (revision = 1, enabled = true) => parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 1, sdkApiVersion: 1,
    revision, leaseExpiresAtMs: 1, bindings: enabled ? [{ bindingId: "11111111-1111-4111-8111-111111111111",
      packageId: "22222222-2222-4222-8222-222222222222", pluginId: artifact.artifact.manifest.id, version: "1.0.0",
      artifactSha256: artifact.artifactSha256, generation: revision, bindingRevision: revision, enabled: true,
      approvedCapabilities: [...capabilities], config: {}, contentUrl: roomPluginContentPath("room", "22222222-2222-4222-8222-222222222222") }] : [] }), "room");
  let current = snapshot(), pendingRead: Promise<RoomPluginRuntimeSnapshot> | undefined;
  const world: RoomPluginSeatWorld = { ready: true, correlation: true, online: true, xr: false, selfId: "self",
    seats: [{ id: "seat-a", yaw: 0 }], occupancy: {}, currentSeatId: null, pendingSeatId: null };
  const claims: Array<{ at: number; id: string }> = [], cancels: Array<{ at: number; claim: string }> = [];
  const retirements: number[] = [], consumed: Array<{ type: string; at: number }> = [], responses: RoomPluginResponse[] = [];
  let worldFault = false;
  const adapter = new RoomPluginSeatAdapter({ world: () => { if (worldFault) { worldFault = false; throw new Error("seat_world_fault"); } return world; }, optedOut: () => false, clock: () => now, random: () => `alias-${++alias}`,
    claim(seat, id) { world.pendingSeatId = seat; claims.push({ at: now, id }); },
    cancel(_release, claim) { cancels.push({ at: now, claim }); world.pendingSeatId = null; return true; } });
  const workers: ControlledWorker[] = [];
  class ControlledWorker implements KernelWorker {
    onmessage: KernelWorker["onmessage"] = null; onerror: KernelWorker["onerror"] = null; onmessageerror: KernelWorker["onmessageerror"] = null;
    queue: KernelCommand[] = []; vm = new PluginVm(module, { approvedCapabilities: capabilities, clock: () => now });
    actionId = 0; batchId = 0;
    postMessage(command: KernelCommand) { this.queue.push(command); }
    terminate() { this.vm.close(); }
    reply(data: KernelReply) { this.onmessage?.({ data } as MessageEvent<KernelReply>); }
    async consume() {
      const command = this.queue.shift(); assert.ok(command, "a real queued command must exist");
      if (command.type === "terminate") { this.vm.close(); this.reply({ version: 1, type: "closed" }); return; }
      if (command.type === "prepare") {
        this.vm.prepare(); this.reply({ version: 1, type: "prepared", id: command.id, wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes,
          startupTiming: { moduleAgeMs: 0, prepareMs: 0 } });
      } else {
        let turn: VmTurn;
        try {
          if (command.type === "respond") { responses.push(...JSON.parse(command.responsesJson)); turn = this.vm.respond(command.responsesJson); }
          else {
            this.actionId = command.id; this.batchId = 0;
            if (command.type === "init") turn = this.vm.init(command.source, command.config);
            else if (command.type === "dispose") turn = this.vm.dispose();
            else { consumed.push({ type: command.event.type, at: now }); turn = this.vm.event(JSON.stringify(command.event)); }
          }
        } catch (error) {
          if (!(error instanceof SandboxError)) throw error;
          this.reply({ version: 1, type: "failed", id: this.actionId, channel: "sandbox", failure: error.code }); await flush(); return;
        }
        if (turn.lifecycle === "pending") this.reply({ version: 1, type: "requests", actionId: this.actionId, batchId: ++this.batchId,
          requestsJson: JSON.stringify(turn.requests) });
        else this.reply({ version: 1, type: "result", id: this.actionId, result: { ...turn, lifecycle: "fulfilled",
          maxTurnExecutionMs: turn.executionMs, turnCount: 1, requestCount: turn.requests.length } });
      }
      await flush();
    }
    async drain() { for (let i = 0; this.queue.length; i++) { assert.ok(i < 32); await this.consume(); } }
  }
  const clients: PluginKernelClient[] = [];
  let hostCalls = 0, hostGate: Promise<void> | undefined;
  const controller = new RoomPluginController({ apiBaseUrl: "https://app.invalid", roomId: "room", clock: () => now,
    context: () => ({ active: true, ready: true, online: true, visible: true, connection: "connected" }),
    proof: () => ({ token: "unit-only", deadlineMs: 900_000 }), render() {},
    http: { snapshot: async () => pendingRead ?? current, content: async () => artifact.bytes },
    seating: { ready: () => world.ready, supported: () => true, activate: () => adapter.activate(),
      snapshot: (owner, seating) => adapter.snapshot(owner, seating),
      port: owner => ({ claim: seat => adapter.claim(seat, owner), cancel: () => adapter.cancelOwn(owner) }),
      retire(owner) { retirements.push(now); adapter.retire(owner); } },
    async start(code, config, approved, dispatch) {
      hostCalls++; await hostGate;
      const worker = new ControlledWorker(); workers.push(worker);
      const client = new PluginKernelClient(worker, approved, undefined, { dispatch, clock: () => now }); clients.push(client);
      const boot = client.init(wasm, code, config); await worker.drain(); await boot; return client;
    } });
  t.after(async () => { controller.stop(); adapter.stop(); for (const worker of workers) { worker.vm.close(); } await flush(); module.assertNoMemoryAllocated(); });
  return { controller, adapter, world, claims, cancels, consumed, retirements, responses, workers, clients, snapshot,
    beginDiscovery() { controller.start(2); },
    async start() { adapter.observe(); controller.start(2); await until(() => controller.diagnostics().running === 1); },
    async advance(ms: number) { now += ms; t.mock.timers.tick(ms); await flush(); },
    async config(revision: number, enabled: boolean) { current = snapshot(revision, enabled); controller.kick(); await flush(); },
    hostCalls: () => hostCalls,
    failNextWorldRead() { worldFault = true; },
    holdHost() { hostGate = new Promise(resolve => { this.releaseHost = () => { hostGate = undefined; resolve(); }; }); },
    releaseHost: () => {},
    holdRead() { pendingRead = new Promise(resolve => { this.releaseRead = snapshot => { pendingRead = undefined; resolve(snapshot); }; }); },
    releaseRead: (_snapshot: RoomPluginRuntimeSnapshot) => {}
  };
}

test("lease expiry during an actual pending scaffold claim retires before its native answer, unlike claim timeout", async t => {
  const h = harness(t); await h.start();
  await h.workers[0].consume(); // room.connection completed, room.ready is queued
  h.holdRead(); await h.advance(4000); await h.workers[0].drain();
  assert.equal(h.claims[0].at, 4000); assert.equal(h.clients[0].busy, true);
  await h.advance(1000);
  const [row] = h.controller.diagnostics().retirements;
  assert.equal(row.reason, "lease-expired"); assert.equal(row.atMs, 5000); assert.equal(row.busy, true);
  assert.equal(row.leaseValid, false); assert.equal(row.remainingLeaseMs, 0); assert.equal(row.fetchPending, true);
  assert.deepEqual(h.adapter.diagnostics().settlements, [{ atMs: 5000, reason: "retired" }]);
  assert.equal(h.cancels.length, 1); assert.equal(h.cancels[0].at - h.claims[0].at, 1000);
  h.adapter.settleClaim({ seatId: "seat-a", accepted: true, commandId: h.claims[0].id });
  assert.equal(h.adapter.diagnostics().grant, "closed", "a late ACK cannot reopen the expired arrival window");
  h.releaseRead(h.snapshot()); await flush(); await until(() => h.controller.diagnostics().running === 1);
  assert.deepEqual(h.controller.diagnostics().retirements[0], row, "fresh authority cannot erase the producer fact");
});

test("a real guest denied in the lease gap gets a clean new start instead of a sticky failure", async t => {
  const h = harness(t, 'export function init(context) { return context.sdk.status.set("ready"); }');
  h.adapter.observe(); h.holdHost(); h.beginDiscovery(); await until(() => h.hostCalls() === 1);
  h.holdRead(); await h.advance(4000); await h.advance(1000);
  h.releaseHost(); await until(() => h.controller.diagnostics().retirements.length === 1);
  assert.ok(h.responses.some(response => !response.ok && response.error === "lease-expired"));
  const [fact] = h.controller.diagnostics().retirements;
  assert.equal(fact.reason, "lease-expired"); assert.equal(fact.failure, "guest_exception");
  assert.equal(h.controller.diagnostics().failed, 0); assert.equal(h.controller.diagnostics().lastInstanceFailure, null);
  h.releaseRead(h.snapshot()); await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.hostCalls(), 2); assert.ok(h.responses.some(response => response.ok));
});

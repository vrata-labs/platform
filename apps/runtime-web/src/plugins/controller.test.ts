import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import type { RoomPluginEvent, RoomPluginRequest } from "@vrata/room-plugin-sdk";
import { RoomPluginController, type RoomPluginCoreContext, type RoomPluginInstance, type RoomPluginSeatingHost } from "./controller.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, type RoomPluginRuntimeSnapshot } from "./runtime-dto.js";
import type { RoomPluginStatusRow } from "./status-view.js";
import { RoomPluginHttpError } from "./http.js";
import { RoomPluginSeatAdapter, type RoomPluginSeatWorld } from "./seat-adapter.js";

const artifact = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: "external.greeting", version: "1.0.0", displayName: "<b>owned label</b>",
  requestedCapabilities: ["status.set"], configSchema: { greeting: { type: "string", required: true, minLength: 1, maxLength: 64 } } },
  "export function init(c) { return c.sdk.status.set(c.config.greeting); }");
const bindingId = "11111111-1111-4111-8111-111111111111", packageId = "22222222-2222-4222-8222-222222222222";
function snapshot(revision = 1, greeting: unknown = "first", enabled = true) {
  return parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 1, sdkApiVersion: 1, revision, leaseExpiresAtMs: 1, bindings: enabled ? [{
    bindingId, packageId, pluginId: artifact.artifact.manifest.id, version: "1.0.0", artifactSha256: artifact.artifactSha256,
    enabled: true, generation: revision, bindingRevision: revision, approvedCapabilities: ["status.set"], config: { greeting }, contentUrl: roomPluginContentPath("room", packageId)
  }] : [] }), "room");
}
class Instance implements RoomPluginInstance {
  state = "ready"; busy = false; terminated = 0; disposed = 0; events: RoomPluginEvent[] = [];
  async event(event: RoomPluginEvent) { this.events.push(event); }
  async dispose() { this.disposed++; this.state = "disposed"; }
  terminate() { this.terminated++; this.state = "failed"; }
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) { if (Date.now() >= deadline) assert.fail("controller_condition_not_reached"); await delay(1); }
}
function harness(seating?: RoomPluginSeatingHost) {
  let now = 0, id = 0, current = snapshot(0, "", false), content = artifact.bytes, startsError: Error | null = null;
  const context: RoomPluginCoreContext = { active: true, ready: true, online: true, visible: true, connection: "connected" };
  const timers = new Map<number, { at: number; callback(): void }>();
  const counters = { snapshots: 0, contents: 0, starts: 0 };
  const instances: Instance[] = [], dispatches: Array<(request: RoomPluginRequest, signal: AbortSignal) => unknown> = [];
  const signals: AbortSignal[] = [];
  const renderings: RoomPluginStatusRow[][] = [];
  let pendingSnapshot: (() => Promise<RoomPluginRuntimeSnapshot>) | null = null;
  let pendingContent: (() => Promise<Uint8Array>) | null = null;
  let pendingStart: (() => Promise<Instance>) | null = null;
  const controller = new RoomPluginController({ apiBaseUrl: "https://app.invalid", roomId: "room", context: () => context, seating,
    proof: () => ({ token: "native-private-token", deadlineMs: 900_000 }), clock: () => now,
    timers: { schedule(callback, ms) { const handle = ++id; timers.set(handle, { at: now + ms, callback }); return handle; }, cancel(handle) { timers.delete(handle as number); } },
    http: { async snapshot() { counters.snapshots++; return pendingSnapshot ? pendingSnapshot() : current; },
      async content(_binding, _proof, signal) { counters.contents++; signals.push(signal); return pendingContent ? pendingContent() : content; } },
    async start(source, config, _caps, dispatch, signal) {
      counters.starts++; dispatches.push(dispatch); signals.push(signal);
      assert.equal(source, artifact.artifact.entry); assert.equal(signal.aborted, false);
      if (startsError) throw startsError;
      if (pendingStart) return pendingStart();
      assert.equal((dispatch({ sdkApiVersion: 1, requestId: "1", operation: "status.set", payload: { text: String(config.greeting) } }, new AbortController().signal) as { ok: boolean }).ok, true);
      const instance = new Instance(); instances.push(instance); return instance;
    },
    render(rows) { renderings.push(rows.map(row => ({ ...row }))); }
  });
  return { controller, counters, context, instances, dispatches, signals, renderings,
    config(value: RoomPluginRuntimeSnapshot) { current = value; }, bytes(value: Uint8Array) { content = value; }, failStart(error: Error) { startsError = error; },
    snapshotTask(value: (() => Promise<RoomPluginRuntimeSnapshot>) | null) { pendingSnapshot = value; },
    contentTask(value: (() => Promise<Uint8Array>) | null) { pendingContent = value; },
    startTask(value: (() => Promise<Instance>) | null) { pendingStart = value; },
    async advance(target: number) {
      for (;;) {
        const next = [...timers].filter(([, task]) => task.at <= target).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].callback(); await delay(1);
      }
      now = target; await delay(1);
    }
  };
}

/** A renewal that starts late is in flight when the old deadline passes: the refresh at
 * base+2000 is lost without touching the lease and the one at base+4000 stays pending. */
async function expireWhileRenewing(h: ReturnType<typeof harness>, base = 0) {
  h.snapshotTask(async () => { throw new RoomPluginHttpError("unavailable"); });
  await h.advance(base + 2000);
  let answer!: (value: RoomPluginRuntimeSnapshot) => void, refuse!: (error: Error) => void;
  h.snapshotTask(() => new Promise((resolve, reject) => { answer = resolve; refuse = reject; }));
  await h.advance(base + 5000);
  assert.equal(h.controller.diagnostics().fetchPending, true, "the renewal is in flight at the expiry");
  assert.equal(h.controller.diagnostics().remainingLeaseMs, 0);
  h.snapshotTask(null);
  return { answer: (value: RoomPluginRuntimeSnapshot) => answer(value), refuse: (error: Error) => refuse(error) };
}
function holdPreparation(h: ReturnType<typeof harness>, phase: "content" | "VM") {
  const finish: Array<(instance: Instance) => void> = [];
  if (phase === "content") h.contentTask(() => new Promise(resolve => { finish.push(() => resolve(artifact.bytes)); }));
  else h.startTask(() => new Promise(resolve => { finish.push(resolve); }));
  return finish;
}

test("a broker request between expiry and renewal is denied and commits nothing while the VM start is pending", async t => {
  const h = harness(); t.after(() => h.controller.stop()); h.config(snapshot());
  const finish = holdPreparation(h, "VM");
  h.controller.start(2); await until(() => h.counters.starts === 1 && !h.controller.diagnostics().fetchPending);
  const request = (text: string) => h.dispatches[0]({ sdkApiVersion: 1, requestId: text, operation: "status.set", payload: { text } }, new AbortController().signal) as { ok: boolean; error?: string };
  const renewal = await expireWhileRenewing(h);
  assert.deepEqual(request("gap"), { sdkApiVersion: 1, requestId: "gap", ok: false, error: "lease-expired" });
  assert.equal(h.renderings.flat().some(row => row.text === "gap"), false);
  renewal.answer(snapshot()); await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(request("fresh").ok, true, "the same preparation works again only under the accepted renewal");
  finish[0](new Instance()); await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.renderings.at(-1)![0].text, "fresh");
});

test("expiry during an in-flight renewal still cancels the preparation's pending claim; a late ACK uses nothing", async t => {
  const { entrySha256: _computed, ...manifest } = artifact.artifact.manifest;
  const seatArtifact = createRoomPluginArtifact({ ...manifest, id: "external.seat", requestedCapabilities: ["status.set", "seating.claimSelfOnEntry"] }, artifact.artifact.entry);
  const world: RoomPluginSeatWorld = { ready: true, correlation: true, online: true, xr: false, selfId: "self", seats: [{ id: "seat-a", yaw: 0 }], occupancy: {}, currentSeatId: null, pendingSeatId: null };
  const cancels: string[] = [], claims: string[] = [];
  const adapter = new RoomPluginSeatAdapter({ world: () => world, optedOut: () => false, clock: () => 0, random: () => "alias",
    claim(seat, id) { world.pendingSeatId = seat; claims.push(id); },
    cancel(_release, claim) { cancels.push(claim); world.pendingSeatId = null; return true; } });
  const h = harness({ supported: () => true, ready: () => world.ready, activate: () => adapter.activate(),
    snapshot: (owner, seating) => adapter.snapshot(owner, seating),
    port: owner => ({ claim: seat => adapter.claim(seat, owner), cancel: () => adapter.cancelOwn(owner) }),
    retire: owner => adapter.retire(owner) });
  t.after(() => { h.controller.stop(); adapter.stop(); });
  h.bytes(seatArtifact.bytes);
  const seatSnapshot = () => parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 1, sdkApiVersion: 1, revision: 1, leaseExpiresAtMs: 1, bindings: [{
    bindingId, packageId, pluginId: "external.seat", version: "1.0.0", artifactSha256: seatArtifact.artifactSha256, enabled: true,
    generation: 1, bindingRevision: 1, approvedCapabilities: ["status.set", "seating.claimSelfOnEntry"], config: { greeting: "x" },
    contentUrl: roomPluginContentPath("room", packageId) }] }), "room");
  h.config(seatSnapshot());
  const finish = holdPreparation(h, "VM");
  adapter.observe(); adapter.activate();
  h.controller.start(2); await until(() => h.counters.starts === 1 && !h.controller.diagnostics().fetchPending);
  const claim = h.dispatches[0]({ sdkApiVersion: 1, requestId: "claim", operation: "seating.claimSelfOnEntry", payload: { seatId: "seat-a" } }, new AbortController().signal) as Promise<{ ok: boolean; result?: string }>;
  assert.equal(adapter.diagnostics().inFlight, true);
  const renewal = await expireWhileRenewing(h);
  assert.deepEqual(adapter.diagnostics().settlements.map(row => row.reason), ["retired"]);
  assert.deepEqual(cancels, claims); assert.equal((await claim).result, "cancelled");
  adapter.settleClaim({ seatId: "seat-a", accepted: true, commandId: claims[0] });
  assert.equal(adapter.diagnostics().grant, "open", "a late ACK cannot use the arrival grant");
  renewal.answer(seatSnapshot()); await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.signals[0].aborted, false, "only the claim is cancelled; preparation continues under fresh authority");
  finish[0](new Instance()); await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 1);
});

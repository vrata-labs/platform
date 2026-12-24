import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { setTimeout as delay } from "node:timers/promises";
import { createRoomPluginArtifact, createRoomPluginV2Artifact, extractRoomPluginV2ClientArtifact } from "@vrata/room-plugin-sdk/artifact";
import { canonicalPluginDescriptor, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, type RoomPluginEvent } from "@vrata/room-plugin-sdk";
import { createHash } from "node:crypto";
import type { SandboxRequest, UiAction } from "./ui-protocol.js";
import { RoomPluginBindingLease } from "./lease.js";
import type { createRoomPluginBroker } from "./broker.js";
import { RoomPluginController, type RoomPluginCoreContext, type RoomPluginInstance, type RoomPluginSeatingHost } from "./controller.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, roomPluginClientPath, type RoomPluginRuntimeSnapshot } from "./runtime-dto.js";
import type { RoomPluginStatusRow } from "./status-view.js";
import { createRoomPluginHttp, RoomPluginHttpError } from "./http.js";
import { SANDBOX_LIMITS, SandboxError } from "./limits.js";
import { PluginKernelClient, type KernelWorker } from "./kernel-client.js";
import type { KernelReply } from "./kernel-protocol.js";
import { Group } from "three";
import { PluginSceneAdapter } from "./scene-adapter.js";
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
  canDeliver?: () => boolean;
  async event(event: RoomPluginEvent | UiAction, canDeliver?: () => boolean) {
    if (event.type === "ui.action") this.canDeliver = canDeliver;
    else this.events.push(event);
  }
  async dispose() { this.disposed++; this.state = "disposed"; }
  terminate() { this.terminated++; this.state = "failed"; }
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) { if (Date.now() >= deadline) assert.fail("controller_condition_not_reached"); await delay(1); }
}
function harness(seating?: RoomPluginSeatingHost, clock?: () => number, scene?: PluginSceneAdapter) {
  let now = 0, id = 0, current = snapshot(0, "", false), content = artifact.bytes, startsError: Error | null = null;
  const context: RoomPluginCoreContext = { active: true, ready: true, online: true, visible: true, connection: "connected" };
  const timers = new Map<number, { at: number; callback(): void }>();
  const counters = { snapshots: 0, contents: 0, starts: 0 };
  const instances: Instance[] = [], dispatches: Array<ReturnType<typeof createRoomPluginBroker>> = [];
  const signals: AbortSignal[] = [];
  const identityReasons: string[] = [];
  const proof = { token: "native-private-token", deadlineMs: 900_000 };
  const renderings: RoomPluginStatusRow[][] = [];
  let pendingSnapshot: ReturnType<typeof createRoomPluginHttp>["snapshot"] | null = null;
  let pendingContent: (() => Promise<Uint8Array>) | null = null;
  let pendingStart: (() => Promise<Instance>) | null = null;
  let sendUi!: (event: UiAction) => Promise<boolean>;
  let consent!: (enabled: boolean) => void;
  const charts: number[][] = [], sources: string[] = [];
  const controller = new RoomPluginController({ apiBaseUrl: "https://app.invalid", roomId: "room", context: () => context, seating,
    scene: () => scene,
    createUi: (_title, _signal, send) => {
      sendUi = send;
      return { activate() {}, set() {}, focus: () => false,
        series(_name, points) { charts.push(points); },
        publicSource(_name, url) { sources.push(url); return { onConsent(change) { consent = change; }, update() {} }; } };
    },
    proof: () => ({ ...proof }), identityRequired: reason => identityReasons.push(reason), clock: clock ?? (() => now),
    timers: { schedule(callback, ms) { const handle = ++id; timers.set(handle, { at: now + ms, callback }); return handle; }, cancel(handle) { timers.delete(handle as number); } },
    http: { async snapshot(...args) { counters.snapshots++; return { serverTimeUpperMs: Date.now(), ...await (pendingSnapshot ? pendingSnapshot(...args) : current) }; },
      async content(_binding, _proof, signal) { counters.contents++; signals.push(signal); return pendingContent ? pendingContent() : content; } },
    async start(source, config, _caps, dispatch, signal, version, startDeadline) {
      counters.starts++; dispatches.push(dispatch); signals.push(signal);
      assert.equal(signal.aborted, false);
      if (version === 2) {
        assert.ok((startDeadline?.() ?? 0) > now); assert.deepEqual(_caps, []);
        assert.equal(source, `export function init() {} // ${config.greeting}`);
      } else assert.equal(source, artifact.artifact.entry);
      if (startsError) throw startsError;
      if (pendingStart) return pendingStart();
      assert.equal((dispatch({ sdkApiVersion: 1, requestId: "1", operation: "status.set", payload: { text: String(config.greeting) } }, new AbortController().signal) as { ok: boolean }).ok, version === 1);
      const instance = new Instance(); instances.push(instance); return instance;
    },
    render(rows) { renderings.push(rows.map(row => ({ ...row }))); }
  });
  return { controller, counters, context, instances, dispatches, signals, renderings, identityReasons, proof, charts, sources,
    consent: (enabled: boolean) => consent(enabled),
    action: () => sendUi({ sdkApiVersion: 2, type: "ui.action", name: "go", panel: "tools", input: "edit", value: null, token: "1" }),
    config(value: RoomPluginRuntimeSnapshot) { current = value; }, bytes(value: Uint8Array) { content = value; }, failStart(error: Error) { startsError = error; },
    snapshotTask(value: typeof pendingSnapshot) { pendingSnapshot = value; },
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

function clientFixture(revision = 1, clientId = bindingId, pluginId = "external.client", panel: boolean | "interactive" = false) {
  const greeting = `v${revision}`, id = revision === 1 ? packageId : "33333333-3333-4333-8333-333333333333";
  const built = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: pluginId, version: `${revision}.0.0`,
    displayName: "Local", configSchema: artifact.artifact.manifest.configSchema,
    ...(panel ? { capabilities: [{ name: "tools", capability: "view.ui", version: 1, access: "write" as const, required: true },
      ...(panel === "interactive" ? [{ name: "edit", capability: "input.ui", version: 1, access: "read" as const, required: true }] : [])] } : {})
  }, `export function init() {} // ${greeting}`);
  const client = extractRoomPluginV2ClientArtifact(built);
  const binding = { schemaVersion: 2, bindingId: clientId, packageId: id, pluginId: built.artifact.manifest.id, version: built.artifact.manifest.version,
    generation: revision, bindingRevision: revision, artifactSha256: built.artifactSha256, available: true, config: { greeting },
    approvedCapabilities: [], clientSha256: client.clientSha256, clientPartSha256: client.clientPartSha256,
    ...(panel ? { ui: panel === "interactive" ? ["view.ui", "input.ui"] : ["view.ui"] } : {}),
    contentUrl: roomPluginClientPath("room", id, clientId, revision) };
  const snapshot = parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 2, sdkApiVersion: 2, revision,
    leaseExpiresAtMs: Date.now() + 60_000, bindings: [binding] }), "room");
  return { snapshot, bytes: client.bytes };
}

async function publicHarness() {
  const h = harness();
  const built = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "external.client", version: "1.0.0",
    displayName: "Local", configSchema: artifact.artifact.manifest.configSchema, capabilities: [
      { name: "prices", capability: "data.public.read", version: 1, access: "read", required: true },
      { name: "chart", capability: "view.series", version: 1, access: "write", required: true }
    ] }, "export function init() {} // v1");
  const client = extractRoomPluginV2ClientArtifact(built);
  const target = { url: "https://market.example.org/prices", periodMs: 1000, maxBytes: 512, catalogId: "market",
    protocolVersion: 1, schema: { type: "boolean" } };
  const input = { ...target, logicalName: "prices",
    targetFingerprint: createHash("sha256").update(canonicalPluginDescriptor(target)).digest("hex") };
  const { snapshot } = clientFixture();
  const { client: _client, enabled: _enabled, ...identity } = snapshot.bindings[0];
  const grant = (url: string) => parseRoomPluginRuntimeSnapshot(JSON.stringify({ ...snapshot, bindings: [{
    ...identity, available: true, schemaVersion: 2, artifactSha256: built.artifactSha256, ui: ["view.series"],
    clientSha256: client.clientSha256, clientPartSha256: client.clientPartSha256, publicInputs: [{ ...input, url }]
  }] }), "room");
  assert.throws(() => grant(target.url + "?symbol=B"));
  h.config(grant(target.url)); h.bytes(client.bytes);
  h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  assert.deepEqual(h.sources, [target.url]);
  const draw = (points: number[], name = "chart") => h.dispatches[0]({ sdkApiVersion: 2, operation: "series.set",
    requestId: "1", payload: { name, points } }, new AbortController().signal);
  return { ...h, draw, grant, target };
}

for (const reason of ["withdrawal", "read failure"]) test(`${reason} during token rotation retires the chart before renewal can reuse it`, async t => {
  const h = await publicHarness();
  t.after(() => h.controller.stop());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  h.consent(true);
  h.draw([10, 11]);
  h.proof.token = "renewed";
  if (reason === "withdrawal") h.consent(false);
  else t.mock.timers.tick(0); // the scheduled read loses admission before it starts
  await Promise.resolve();
  t.mock.timers.reset();
  await h.advance(2100);
  await until(() => h.controller.diagnostics().running === 1);
  assert.ok(h.signals[0].aborted);
  assert.equal(h.instances[0].terminated, 1);
  assert.equal(h.instances.length, 2);
  h.draw([3]);
  assert.deepEqual(h.charts, [[10, 11]]);
});

for (const rotation of ["none", "before clear", "after clear"]) test(`queued read failure and replacement snapshot, rotation: ${rotation}`, async t => {
  const h = await publicHarness();
  t.after(() => h.controller.stop());
  const wasmMemoryBytes = SANDBOX_LIMITS.wasmInitialMemoryBytes;
  const reply = (data: KernelReply) => worker.onmessage!({ data } as MessageEvent<KernelReply>);
  const success = (id: number) => reply({ version: 1, type: "result", id, result: {
    requests: [], executionMs: 1, jobs: 0, wasmMemoryBytes, lifecycle: "fulfilled", maxTurnExecutionMs: 1, turnCount: 1, requestCount: 0
  } });
  let acknowledge!: () => void;
  const worker: KernelWorker = {
    onmessage: null, onerror: null, onmessageerror: null, terminate() {},
    postMessage(command) {
      if (command.type === "prepare") reply({ version: 1, type: "prepared", id: command.id, wasmMemoryBytes,
        startupTiming: { moduleAgeMs: 0, prepareMs: 1 } });
      if (command.type === "init") {
        const port = command.startPort!;
        port.onmessage = () => { port.close(); success(command.id); };
        port.postMessage("start");
      }
      if (command.type === "event") {
        if (command.event.type === "data.public") h.draw(command.event.stale ? [] : [23]);
        acknowledge = () => success(command.id);
      }
    }
  };
  const kernel = new PluginKernelClient(worker, []);
  await kernel.init(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)), "source", {}, 2,
    () => performance.now() + 5000, false, { pick: true, write: false, publicNames: ["prices"] });
  const events = t.mock.method(h.instances[0], "event", kernel.event.bind(kernel));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  t.mock.method(performance, "now", Date.now);
  const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Worker", original);
    else Reflect.deleteProperty(globalThis, "Worker");
  });
  let stale = true;
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: class {
    onmessage!: (message: { data: unknown }) => void;
    terminate() {}
    postMessage(message: unknown) {
      if (!message) return;
      this.onmessage({ data: { started: true } });
      this.onmessage({ data: { stale, value: stale ? null : true } });
    }
  } });
  // Hold a prior operation unless the clear itself should reach the worker.
  const prior = rotation === "after clear" ? undefined :
    kernel.event({ sdkApiVersion: 2, type: "scene.pick", input: "prior" }, () => true);
  h.draw([10]);
  h.consent(true);
  t.mock.timers.tick(0);
  stale = false;
  t.mock.timers.tick(h.target.periodMs);
  assert.equal(events.mock.callCount(), 2);
  assert.deepEqual(h.charts, prior ? [[10]] : [[10], []]);
  if (rotation !== "none") {
    h.proof.token = "renewed";
    await h.advance(2100);
    assert.ok(h.counters.snapshots >= 2 && h.controller.diagnostics().remainingLeaseMs > 0);
  }
  acknowledge();
  await prior;
  if (rotation === "none") acknowledge();
  await delay(1);
  assert.equal(kernel.busy, false);
  assert.equal(h.signals[0].aborted, rotation === "before clear");
  assert.equal(h.instances[0].terminated, Number(rotation === "before clear"));
  assert.deepEqual(h.charts, rotation === "none" ? [[10], [23]] : prior ? [[10]] : [[10], []]);
  if (rotation === "after clear") {
    await h.advance(4200);
    assert.equal(h.instances.length, 1);
    t.mock.timers.tick(h.target.periodMs);
    acknowledge();
    await delay(1);
    assert.deepEqual(h.charts, [[10], [], [23]]);
  }
});

test("public grant binds the consent URL and limits series output to the named chart and active launch", async t => {
  const h = await publicHarness();
  t.after(() => h.controller.stop());
  const { draw, grant, target } = h;
  assert.throws(() => draw(Array(ROOM_PLUGIN_V2_LIMITS.arrayItems + 1).fill(1)));
  assert.throws(() => draw([Infinity]));
  draw([10], "other"); draw([1, 2]);
  h.config(grant(target.url + "/other"));
  await h.advance(2100);
  draw([3]);
  assert.deepEqual(h.charts, [[1, 2]]);
  assert.ok(h.signals[0].aborted);
});

function sceneHarness() {
  const pin = { manifestSha256: "c".repeat(64), assetSha256: "d".repeat(64) };
  const part = new Group();
  part.name = "Part";
  const scene = new PluginSceneAdapter(new Group().add(part), [{ id: "part", node: "Part", actions: [],
    properties: { visibility: "boolean" } }], [], pin);
  let now = 0;
  const h = harness(undefined, () => now, scene);
  const built = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "external.client", version: "1.0.0",
    displayName: "Local", configSchema: artifact.artifact.manifest.configSchema,
    capabilities: [{ name: "show", capability: "view.scene", version: 1, access: "write", required: true }]
  }, "export function init() {} // v1");
  const client = extractRoomPluginV2ClientArtifact(built);
  const { snapshot } = clientFixture();
  h.config({ ...snapshot, bindings: [{ ...snapshot.bindings[0], artifactSha256: built.artifactSha256,
    client: { clientSha256: client.clientSha256, clientPartSha256: client.clientPartSha256,
      scene: { ...pin, resources: [{ logicalName: "show", capability: "view.scene", protocolVersion: 1,
        access: "write", hostResource: "node:part", property: "visibility" }] } } }] });
  h.bytes(client.bytes);
  const set = (value: boolean) => h.dispatches[0]({ sdkApiVersion: 2, operation: "scene.set", requestId: "1",
    payload: { name: "show", property: "visibility", value } }, new AbortController().signal);
  return { h, scene, part, set, expire() { now = ROOM_PLUGIN_LIMITS.bindingLeaseMs; } };
}

test("token renewal between draws discards only the pending scene update", async t => {
  const { h, scene, part, set } = sceneHarness();
  t.after(() => h.controller.stop());
  h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  set(false);
  scene.draw();
  assert.equal(part.visible, false);
  assert.deepEqual(set(true), { sdkApiVersion: 1, requestId: "1", ok: true, result: null });
  h.proof.token = "renewed";
  await h.advance(2100);
  assert.equal(h.counters.starts, 1);
  scene.draw();
  assert.equal(part.visible, false);
  set(true);
  scene.draw();
  assert.equal(part.visible, true);
});

test("scene expiry at the adapter during init allows a fresh launch", async t => {
  const { h, set, expire } = sceneHarness();
  t.after(() => h.controller.stop());
  let reply: unknown;
  h.startTask(async () => {
    h.startTask(null);
    const check = RoomPluginBindingLease.prototype.isCurrent;
    let checks = 0;
    const hook = t.mock.method(RoomPluginBindingLease.prototype, "isCurrent", function (this: RoomPluginBindingLease, ...args: Parameters<typeof check>) {
      const valid = check.call(this, ...args);
      if (++checks === 2) expire();
      return valid;
    });
    reply = set(false);
    hook.mock.restore();
    throw new SandboxError("capability_denied");
  });
  h.controller.start(2);
  await until(() => reply !== undefined);
  assert.deepEqual(reply, { sdkApiVersion: 1, requestId: "1", ok: false, error: "lease-expired" });
  assert.equal(h.renderings.at(-1)?.[0].state, "suspended");
  await h.advance(2100);
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 2);
});

test("queued UI input retains the original token and lease deadline", async t => {
  let now = 0;
  const h = harness(undefined, () => now); t.after(() => h.controller.stop());
  const client = clientFixture(1, bindingId, "external.panel", "interactive");
  h.config(client.snapshot); h.bytes(client.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  assert.ok(await h.action());
  const original = h.instances[0].canDeliver!;
  assert.ok(original());
  h.proof.token = "renewed";
  assert.equal(original(), false);
  now = 2100;
  await h.advance(now);
  assert.equal(original(), false);
  assert.ok(await h.action());
  const renewed = h.instances[0].canDeliver!;
  assert.ok(renewed());
  now += ROOM_PLUGIN_LIMITS.bindingLeaseMs;
  assert.equal(renewed(), false);
});

test("UI resumes under a rotated token only after renewal and rejects a control without input permission", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const client = clientFixture(1, bindingId, "external.panel", true);
  h.config(client.snapshot); h.bytes(client.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  const set = (interactive = false, index = 0) => (h.dispatches[index]({ sdkApiVersion: 2, operation: "ui.set", requestId: "1",
    payload: { panel: "tools", controls: interactive ? [{ kind: "button", name: "go", label: "Go", input: "edit" }] : [] }
  }, new AbortController().signal) as { ok: boolean }).ok;
  assert.ok(set()); assert.equal(set(true), false);
  h.proof.token = "renewed";
  assert.equal(set(), false);
  await h.advance(2100);
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(set(), false); assert.ok(set(false, 1));
  h.controller.stop();
  assert.equal(set(false, 1), false);
});

for (const phase of ["init", "action"]) test(`UI admission lost during ${phase} allows a fresh launch without replay`, async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const client = clientFixture(1, bindingId, "external.panel", "interactive");
  h.config(client.snapshot); h.bytes(client.bytes);
  const interrupted = async (): Promise<never> => {
    h.proof.token = "rotated";
    h.dispatches[0]({ sdkApiVersion: 2, operation: "ui.set", requestId: "1",
      payload: { panel: "tools", controls: [] } }, new AbortController().signal);
    throw new SandboxError("guest_exception");
  };
  if (phase === "init") h.startTask(interrupted);
  h.controller.start(2);
  if (phase === "action") {
    await until(() => h.controller.diagnostics().running === 1);
    h.instances[0].event = interrupted;
    assert.equal(await h.action(), false);
  }
  await until(() => h.signals[0]?.aborted);
  assert.equal(h.controller.diagnostics().failed, 0);
  assert.equal(h.renderings.at(-1)?.[0].state, "suspended");
  h.startTask(null);
  await h.advance(2100);
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 2);
  assert.equal(h.instances.at(-1)?.canDeliver, undefined);
  assert.ok(await h.action());
});

for (const operation of ["ui.set", "ui.focus"] as const) test(`${operation} resumes after expiry at input authorization`, async t => {
  let now = 0;
  const h = harness(undefined, () => now); t.after(() => h.controller.stop());
  const client = clientFixture(1, bindingId, "external.panel", "interactive");
  h.config(client.snapshot); h.bytes(client.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  const authorize = RoomPluginBindingLease.prototype.authorize;
  t.mock.method(RoomPluginBindingLease.prototype, "authorize", function (this: RoomPluginBindingLease, ...args: Parameters<typeof authorize>) {
    if (args[1] === "input.ui") now = ROOM_PLUGIN_LIMITS.bindingLeaseMs;
    return authorize.call(this, ...args);
  });
  const request: SandboxRequest = operation === "ui.set"
    ? { sdkApiVersion: 2, operation, requestId: "1", payload: { panel: "tools", controls: [
      { kind: "button", name: "go", label: "Go", input: "edit" }] } }
    : { sdkApiVersion: 2, operation, requestId: "1", payload: { panel: "tools", name: "go", token: "1" } };
  assert.deepEqual(h.dispatches[0](request, new AbortController().signal, undefined, "1"),
    { sdkApiVersion: 1, requestId: "1", ok: false, error: "lease-expired" });
  assert.equal(h.renderings.at(-1)?.[0].state, "suspended");
  await h.advance(2100);
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 2);
  assert.ok(await h.action());
});

test("role socket replacement cancels the previous download even without an onClose callback", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture();
  let release!: () => void;
  h.contentTask(() => new Promise(resolve => { release = () => resolve(first.bytes); }));
  h.config(first.snapshot); h.controller.start(2);
  await until(() => h.counters.contents === 1);
  h.snapshotTask(() => new Promise(() => {}));
  const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
  const replace = main.match(/^function replaceRoomStateSocket\([\s\S]*?^}/m)![0];
  const runtime = {
    roomStateClient: { close() {} }, roomStateConnected: true, sessionControlBlocked: false, runtimeSessionGate: {},
    debugState: { roomStateUrl: "local" }, roomStateRenewal: { clear() {} }, resetCommandPresence() {},
    mediaSurfaceCommands: { rejectAll() {} }, roomPluginRuntime: h.controller,
    connectRoomStateWithRetry() { h.context.connection = "connected"; h.controller.connectionChanged(); }
  };
  Object.defineProperty(runtime, "roomStateConnected", { set(value) { h.context.connection = value ? "connected" : "reconnecting"; } });
  runInNewContext(ts.transpile(`${replace}\nreplaceRoomStateSocket(roomStateClient);`), runtime);
  release(); await delay(1);
  assert.ok(h.signals[0].aborted);
  assert.equal(h.counters.starts, 0);
  assert.ok(h.controller.diagnostics().fetchPending);
});

test("renewal crossing expiry at acceptance replaces a running v2 instance despite delayed timers", async t => {
  let now = 0;
  const h = harness(undefined, () => now < 4999 ? now : Math.min(now++, 5000)); t.after(() => h.controller.stop());
  const first = clientFixture();
  h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.instances.length === 1);
  now = 4000;
  h.snapshotTask(async () => { now = 4999; return first.snapshot; });
  h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.instances[0].terminated, 1);
  await until(() => h.instances.length === 2);
});

test("v2 expiry after acceptance but before timer installation stops the running client immediately", async t => {
  let now = 0;
  const h = harness(undefined, () => now < 4998 ? now : Math.min(now++, 5000)); t.after(() => h.controller.stop());
  const first = clientFixture();
  h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  // Both requests start at zero. The epoch check sees 4998, acceptance 4999 and scheduling 5000.
  h.snapshotTask(async () => { now = 4998; return first.snapshot; });
  h.controller.kick(); await delay(0);
  assert.equal(h.controller.diagnostics().fetchPending, false);
  assert.equal(h.controller.diagnostics().remainingLeaseMs, 0);
  assert.equal(h.controller.diagnostics().running, 0);
  assert.equal(h.instances[0].terminated, 1);
});

test("legacy projections preserve the v2 start budget while hiding a newer generation", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture(), second = clientFixture(2);
  h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  for (let attempt = 2; attempt <= 4; attempt++) {
    h.config(snapshot(1, "", false)); h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
    assert.equal(h.controller.diagnostics().running, 0);
    h.config(first.snapshot); h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
    if (attempt <= 3) await until(() => h.controller.diagnostics().running === 1);
  }
  assert.equal(h.counters.contents, 3);
  h.config(snapshot(2, "", false)); h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
  h.config(second.snapshot); h.bytes(second.bytes); h.controller.kick();
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 4);
});

test("v2 expiry cancels content even during renewal; a reconnect needs a new grant and ignores late VM completion", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture(); h.bytes(first.bytes);
  h.config({ ...first.snapshot, leaseExpiresAtMs: Date.now() - 1 });
  h.controller.start(2); await until(() => h.controller.diagnostics().state === "suspended");
  assert.equal(h.counters.contents, 0);
  h.config(first.snapshot);
  let release!: () => void;
  h.contentTask(() => new Promise(resolve => { release = () => resolve(first.bytes); }));
  h.controller.kick(); await until(() => h.counters.contents === 1);
  const renewal = await expireWhileRenewing(h);
  assert.ok(h.signals[0].aborted); release(); await delay(1); assert.equal(h.counters.starts, 0);
  h.contentTask(null);
  const finish = holdPreparation(h, "VM");
  renewal.answer(first.snapshot); await until(() => finish.length === 1);
  h.context.connection = "reconnecting"; h.controller.connectionChanged();
  assert.ok(h.signals.at(-1)?.aborted);
  const late = new Instance(); finish[0](late); await until(() => late.terminated === 1);
  assert.equal(h.controller.diagnostics().running, 0);
  h.startTask(null); h.context.connection = "connected"; h.controller.connectionChanged();
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.contents, 3); assert.equal(h.instances[0].events.length, 1);
  h.context.connection = "disconnected"; h.controller.connectionChanged();
  assert.equal(h.instances[0].terminated, 1);
  h.context.connection = "connected"; h.controller.connectionChanged();
  await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.counters.contents, 3, "the start budget still applies");
  assert.equal(h.controller.diagnostics().failed, 0);
  h.context.visible = false; h.controller.availabilityChanged();
  await h.advance(610_000);
  h.context.visible = true; h.controller.availabilityChanged();
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.contents, 4);
});

test("a missing, closed or paused room cancels a download without v1 retry; only a fresh snapshot can restart it", async t => {
  for (const [status, reason] of [[404, "room_not_found"], [410, "room_closed"], [423, "room_paused"]] as const) {
    const h = harness(); t.after(() => h.controller.stop());
    const first = clientFixture();
    const calls: string[] = [];
    const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId: "room",
      fetch: async url => {
        calls.push(new URL(String(url)).search);
        if (calls.length > 1) return new Response(null, { status: 503 });
        return Response.json(status === 404 ? { error: reason } : { error: "room_access_denied", reason }, { status });
      } });
    let release!: () => void;
    h.contentTask(() => new Promise(resolve => { release = () => resolve(first.bytes); }));
    h.config(first.snapshot); h.controller.start(2); await until(() => h.signals.length === 1);
    h.snapshotTask(() => http.snapshot(h.proof, new AbortController().signal));
    h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
    assert.deepEqual(calls, ["?schemaVersion=2&publicInputs=1"]);
    assert.ok(h.signals[0].aborted); assert.equal(h.controller.diagnostics().remainingLeaseMs, 0);
    release(); await delay(1); assert.equal(h.counters.starts, 0);
    h.snapshotTask(null); h.contentTask(null); h.bytes(first.bytes);
    h.controller.kick(); await until(() => h.controller.diagnostics().running === 1);
  }
});

test("a missing v2 route preserves a slow v1 download and a busy v1 instance across renewals", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const finish = holdPreparation(h, "content");
  h.snapshotTask(createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId: "room",
    fetch: async url => new URL(String(url)).search
      ? Response.json({ error: "not_found" }, { status: 404 }) : Response.json(snapshot()) }).snapshot);
  h.controller.start(2); await until(() => finish.length === 1);
  await h.advance(2500);
  assert.equal(h.counters.snapshots, 2);
  assert.equal(h.signals[0].aborted, false);
  finish[0](new Instance()); await until(() => h.controller.diagnostics().running === 1);
  h.instances[0].busy = true;
  await h.advance(6000);
  assert.equal(h.instances[0].terminated, 0);
  assert.deepEqual(h.controller.diagnostics().retirements, []);
  assert.equal(h.controller.diagnostics().running, 1);
  assert.deepEqual(h.counters, { snapshots: 4, contents: 1, starts: 1 });
});

test("snapshot 404 headers cancel v2 before the body confirms whether v1 is available", async t => {
  for (const error of ["not_found", "room_not_found"]) {
    const h = harness(); t.after(() => h.controller.stop());
    const first = clientFixture(), calls: string[] = [];
    let release!: () => void, finish!: () => void;
    h.contentTask(() => new Promise(resolve => { release = () => resolve(first.bytes); }));
    h.config(first.snapshot); h.controller.start(2); await until(() => h.signals.length === 1);
    h.snapshotTask(createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId: "room",
      fetch: async url => {
        calls.push(new URL(String(url)).search);
        if (calls.length > 1) return Response.json({ schemaVersion: 1, sdkApiVersion: 1, revision: 2, leaseExpiresAtMs: 1, bindings: [] });
        return new Response(new ReadableStream({ start(stream) {
          finish = () => { stream.enqueue(new TextEncoder().encode(JSON.stringify({ error }))); stream.close(); };
        } }), { status: 404 });
      } }).snapshot);
    h.controller.kick(); await delay(1);
    release(); await delay(1);
    assert.ok(h.signals[0].aborted); assert.equal(h.counters.starts, 0);
    assert.equal(h.controller.diagnostics().remainingLeaseMs, 0);
    assert.deepEqual(calls, ["?schemaVersion=2&publicInputs=1"]);
    finish(); await until(() => !h.controller.diagnostics().fetchPending);
    assert.deepEqual(calls, error === "not_found" ? ["?schemaVersion=2&publicInputs=1", ""] : ["?schemaVersion=2&publicInputs=1"]);
    assert.equal(h.controller.diagnostics().revision, error === "not_found" ? 2 : 1);
  }
});

test("snapshot denial headers revoke a concurrent download; only the same session and token get the reason", async t => {
  for (const [status, change] of [[401, "none"], [426, "token"], [426, "hidden"], [426, "socket"],
    [401, "restart"], [409, "socket"], [403, "room"], [409, "binding"]] as const) {
    const h = harness(); t.after(() => h.controller.stop());
    const first = clientFixture();
    let release!: () => void, finish!: () => void;
    const reason = status === 426 ? "identity_upgrade_required" : "identity_recovery_required";
    const body = change === "room" ? { error: "room_access_denied" } : change === "binding" ? { error: "plugin_binding_changed" }
      : { error: "identity_required", reason };
    const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId: "room",
      fetch: async () => new Response(new ReadableStream({ start(stream) {
        finish = () => {
          stream.enqueue(new TextEncoder().encode(JSON.stringify(body)));
          stream.close();
        };
      } }), { status }) });
    h.contentTask(() => new Promise(resolve => { release = () => resolve(first.bytes); }));
    h.config(first.snapshot); h.controller.start(2); await until(() => h.signals.length === 1);
    h.snapshotTask(() => http.snapshot(h.proof, new AbortController().signal));
    h.controller.kick(); await delay(1);
    release(); await delay(1);
    assert.ok(h.signals[0].aborted); assert.equal(h.counters.starts, 0);
    assert.equal(h.controller.diagnostics().remainingLeaseMs, 0);
    h.controller.kick(); assert.equal(h.counters.snapshots, 2);
    h.snapshotTask(null); h.contentTask(null); h.bytes(first.bytes);
    if (change === "token") h.proof.token = "replacement";
    if (change === "hidden") { h.context.visible = false; h.controller.availabilityChanged(); }
    if (change === "socket") { h.context.connection = "reconnecting"; h.controller.connectionChanged(); }
    if (change === "restart") { h.context.visible = false; h.controller.start(2); }
    finish(); await delay(1);
    assert.deepEqual(h.identityReasons, ["none", "hidden", "socket"].includes(change) ? [reason] : []);
    if (change === "room" || change === "binding") {
      h.controller.kick(); await until(() => h.controller.diagnostics().running === 1);
    }
  }
});

test("a snapshot denial with a stalled body cannot become a transient refresh failure", async t => {
  await Promise.all([403, 404, 409].map(async status => {
    const h = harness(); t.after(() => h.controller.stop());
    const first = clientFixture();
    h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
    await until(() => h.instances.length === 1);
    let timedOut = false, calls = 0;
    const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId: "room",
      fetch: async (_, init) => new Response(new ReadableStream({ start(stream) {
        calls++;
        init!.signal!.addEventListener("abort", () => { timedOut = true; stream.error(new Error("timeout")); });
      } }), { status }) });
    h.snapshotTask(http.snapshot);
    h.controller.kick(); await delay(1);
    assert.equal(h.instances[0].terminated, 1);
    await until(() => timedOut);
    assert.equal(calls, 1);
    assert.equal(h.instances[0].terminated, 1);
    assert.equal(h.controller.diagnostics().remainingLeaseMs, 0);
    h.snapshotTask(null); h.controller.kick();
    if (status === 404) await until(() => h.instances.length === 2);
    else assert.equal(h.counters.snapshots, 2);
  }));
});

test("expired start confirmation permits retry only on a fresh snapshot within the same start budget", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture();
  h.config(first.snapshot); h.bytes(first.bytes);
  h.startTask(async () => { throw new SandboxError("lease_expired"); });
  h.controller.start(2); await until(() => h.counters.starts === 1);
  h.startTask(null); await delay(1); assert.equal(h.counters.starts, 1);
  h.controller.kick(); await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 2); assert.equal(h.counters.contents, 2);
});

test("content denial cancels neighbouring v2 and pending renewal only for room or current identity failures", async t => {
  for (const mode of ["denied", "changed", "old-token", "room_not_found", "plugin_package_not_found", "unknown", 404, 403, 409]) {
    const h = harness(); t.after(() => h.controller.stop());
    const first = clientFixture(), second = clientFixture(2, "44444444-4444-4444-8444-444444444444", "external.other");
    const both = { ...second.snapshot, bindings: [...first.snapshot.bindings, ...second.snapshot.bindings] };
    const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId: "room",
      fetch: async () => {
        if (typeof mode === "number") return new Response(new ReadableStream(), { status: mode });
        if (mode === "room_not_found" || mode === "plugin_package_not_found" || mode === "unknown")
          return Response.json({ error: mode }, { status: 404 });
        return Response.json(mode === "changed" ? { error: "plugin_binding_changed" }
          : { error: "identity_required", reason: "identity_recovery_required" }, { status: 409 });
      } });
    let deny!: () => void, release!: () => void, renew!: () => void;
    h.contentTask(() => new Promise(resolve => {
      if (h.counters.contents === 1) deny = () => resolve(http.content(first.snapshot.bindings[0], h.proof, h.signals[0]));
      else release = () => resolve(second.bytes);
    }));
    h.config(both); h.controller.start(2); await until(() => h.counters.contents === 2);
    if (mode === "old-token") h.proof.token = "replacement";
    h.snapshotTask(() => new Promise(resolve => { renew = () => resolve(both); }));
    h.controller.kick();
    if (typeof mode === "number") {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      deny(); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(h.signals[0].aborted, false);
      t.mock.timers.tick(ROOM_PLUGIN_LIMITS.bindingLeaseMs);
      t.mock.timers.reset();
    } else deny();
    await until(() => h.signals[0].aborted);
    const revoked = mode === "denied" || mode === "room_not_found" || mode === "unknown" || typeof mode === "number";
    assert.equal(h.signals[1].aborted, revoked);
    if (revoked) assert.equal(h.controller.diagnostics().fetchPending, false);
    assert.deepEqual(h.identityReasons, mode === "denied" ? ["identity_recovery_required"] : []);
    renew(); release(); await until(() => !h.controller.diagnostics().fetchPending);
    if (revoked) {
      if (mode === "denied" || mode === 403 || mode === 409) h.controller.kick();
      await delay(1);
      assert.equal(h.controller.diagnostics().remainingLeaseMs, 0);
      assert.equal(h.counters.starts, 0); assert.equal(h.counters.snapshots, 2);
    } else if (mode !== "old-token") await until(() => h.controller.diagnostics().running === 1);
    else assert.ok(h.controller.diagnostics().remainingLeaseMs > 0);
  }
});

test("a 503 during package lookup lets the same v2 generation restart after lease expiry", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture();
  h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  h.snapshotTask(createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId: "room",
    fetch: async () => Response.json({ error: "plugin_package_not_ready" }, { status: 503 }) }).snapshot);
  await h.advance(ROOM_PLUGIN_LIMITS.bindingLeaseMs + 1);
  assert.ok(h.counters.snapshots > 1);
  assert.equal(h.controller.diagnostics().running, 0);
  h.snapshotTask(null); h.controller.kick();
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 2);
});

test("v2 withdrawal survives retries and reconnects until a newer generation is granted", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture(), next = clientFixture(3);
  h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  h.snapshotTask(async () => { throw new RoomPluginHttpError("unavailable"); });
  h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.controller.diagnostics().running, 1);
  h.snapshotTask(null);
  const { bindingId, packageId, pluginId, version, generation, bindingRevision, artifactSha256 } = first.snapshot.bindings[0];
  const withdrawn = parseRoomPluginRuntimeSnapshot(JSON.stringify({ ...first.snapshot, revision: 2, bindings: [
    { schemaVersion: 2, available: false, bindingId, packageId, pluginId, version, generation, bindingRevision, artifactSha256 }
  ] }), "room");
  h.config(withdrawn); h.controller.kick(); await until(() => h.instances[0].disposed === 1);
  h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
  h.context.visible = false; h.controller.availabilityChanged();
  h.config({ ...first.snapshot, revision: 2 });
  h.context.visible = true; h.controller.availabilityChanged();
  await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.counters.contents, 1);
  assert.equal(h.controller.diagnostics().running, 0);
  h.config(next.snapshot); h.bytes(next.bytes); h.controller.kick();
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 2);
});

test("replaying a withdrawn v2 generation preserves the neighbouring v1 instance and its permit", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture();
  h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  const legacyPackage = "44444444-4444-4444-8444-444444444444";
  const legacy = { ...snapshot(2).bindings[0], schemaVersion: 1, bindingId: "33333333-3333-4333-8333-333333333333",
    packageId: legacyPackage, contentUrl: roomPluginContentPath("room", legacyPackage) };
  const { pluginId, version, generation, bindingRevision, artifactSha256 } = first.snapshot.bindings[0];
  h.config(parseRoomPluginRuntimeSnapshot(JSON.stringify({ ...first.snapshot, revision: 2, bindings: [legacy,
    { schemaVersion: 2, available: false, bindingId, packageId, pluginId, version, generation, bindingRevision, artifactSha256 }
  ] }), "room"));
  h.bytes(artifact.bytes); h.controller.kick(); await until(() => h.instances.length === 2);
  h.config({ ...first.snapshot, revision: 2, bindings: [legacy, first.snapshot.bindings[0]] });
  h.controller.kick(); await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.controller.diagnostics().running, 1);
  assert.equal(h.controller.diagnostics().instances, 1);
  assert.equal(h.counters.contents, 2);
  const result = await h.dispatches[1]({ sdkApiVersion: 1, requestId: "live", operation: "status.set",
    payload: { text: "live" } }, new AbortController().signal);
  assert.equal((result as { ok: boolean }).ok, true);
});

test("v2 cannot replace a binding at an already observed library revision", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture(), second = clientFixture(2);
  h.config({ ...first.snapshot, revision: 2 }); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  h.config(second.snapshot); h.bytes(second.bytes); h.controller.kick();
  await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.controller.diagnostics().lastFailure, "invalid-runtime-config");
  assert.equal(h.counters.contents, 1);
  assert.equal(h.instances[0].disposed, 1);
});

test("v2 package replacement retires the previous lifecycle and rejects substituted bytes", async t => {
  const h = harness(); t.after(() => h.controller.stop());
  const first = clientFixture(), second = clientFixture(2);
  h.config(first.snapshot); h.bytes(first.bytes); h.controller.start(2);
  await until(() => h.controller.diagnostics().running === 1);
  h.config(second.snapshot); h.controller.kick();
  await until(() => h.controller.diagnostics().failed === 1);
  assert.equal(h.controller.diagnostics().lastFailure, "integrity-failed");
  assert.equal(h.instances[0].disposed, 1); assert.equal(h.counters.starts, 1);
  const next = clientFixture(3);
  h.bytes(next.bytes); h.config(next.snapshot); h.controller.kick();
  await until(() => h.controller.diagnostics().running === 1);
  assert.equal(h.counters.starts, 2);
  h.config({ ...next.snapshot, bindings: [{ ...next.snapshot.bindings[0], client: first.snapshot.bindings[0].client }] });
  h.controller.kick(); await until(() => h.controller.diagnostics().state === "failed");
  assert.equal(h.instances[1].disposed, 1);
});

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

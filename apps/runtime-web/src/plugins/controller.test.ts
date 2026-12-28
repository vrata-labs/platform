import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { setTimeout as delay } from "node:timers/promises";
import { createRoomPluginArtifact, createRoomPluginV2Artifact, extractRoomPluginV2ClientArtifact } from "@vrata/room-plugin-sdk/artifact";
import { canonicalPluginDescriptor, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, type RoomPluginDataSchema, type RoomPluginEvent } from "@vrata/room-plugin-sdk";
import { createHash } from "node:crypto";
import type { LocalAccess, SandboxEvent, SandboxRequest, SharedEvent, UiAction } from "./ui-protocol.js";
import type { PluginSocket } from "../room-state-client.js";
import { RoomPluginBindingLease } from "./lease.js";
import type { createRoomPluginBroker } from "./broker.js";
import { RoomPluginController, type RoomPluginCoreContext, type RoomPluginInstance, type RoomPluginSeatingHost } from "./controller.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, roomPluginClientPath, type RoomPluginRuntimeSnapshot } from "./runtime-dto.js";
import type { RoomPluginStatusRow } from "./status-view.js";
import { createRoomPluginHttp, RoomPluginHttpError } from "./http.js";
import { SANDBOX_LIMITS, SandboxError } from "./limits.js";
import { PluginKernelClient, type KernelWorker } from "./kernel-client.js";
import type { KernelReply, SnapshotWindow } from "./kernel-protocol.js";
import { AnimationClip, BoxGeometry, Group, Mesh, Ray, Vector3, VectorKeyframeTrack } from "three";
import { PluginSceneAdapter } from "./scene-adapter.js";
import { motionProfile } from "./motion-playback.js";
import { roomPluginStatusText } from "./status-view.js";
import { allowsLocalEvent, validateSandboxEvent } from "./ui-protocol.js";
import { createPluginUiView } from "./ui-view.js";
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
  shared: SharedEvent[] = [];
  deliveredResets?: number;
  async event(event: RoomPluginEvent | UiAction | SharedEvent, canDeliver?: () => boolean) {
    if (event.type === "ui.action") this.canDeliver = canDeliver;
    else if (event.type === "shared.snapshot" || event.type === "shared.outcome" || event.type === "shared.conflict") {
      assert.ok(canDeliver?.());
      this.shared.push(event);
      if (event.type === "shared.snapshot" && !event.reset) return { deliveredSnapshots: 1 };
    }
    else this.events.push(event);
    if (this.deliveredResets) return { deliveredResets: this.deliveredResets };
  }
  async dispose() { this.disposed++; this.state = "disposed"; }
  terminate() { this.terminated++; this.state = "failed"; }
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) { if (Date.now() >= deadline) assert.fail("controller_condition_not_reached"); await delay(1); }
}
function harness(seating?: RoomPluginSeatingHost, clock?: () => number, scene?: PluginSceneAdapter, pluginSocket?: () => PluginSocket) {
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
  let uiRoot: HTMLElement | undefined;
  let beginEdit: (() => () => boolean) | undefined;
  let consent!: (enabled: boolean) => void;
  const charts: number[][] = [], sources: string[] = [];
  const controller = new RoomPluginController({ apiBaseUrl: "https://app.invalid", roomId: "room", context: () => context, seating,
    scene: () => scene, pluginSocket,
    createUi: (_title, _signal, send) => {
      sendUi = send;
      if (uiRoot) return createPluginUiView(uiRoot, _title, _signal, send);
      return { activate(capture) { beginEdit = capture; }, set() {}, setButtonsPaused() {}, focus: () => false,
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
    mount(root: HTMLElement) { uiRoot = root; },
    beginEdit: () => beginEdit!(),
    action: (name = "go") => sendUi({ sdkApiVersion: 2, type: "ui.action", name, panel: "tools", input: "edit", value: null, token: "1" }),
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

const pricesTarget = { url: "https://market.example.org/prices", periodMs: 1000, maxBytes: 512, catalogId: "market",
  protocolVersion: 1, schema: { type: "boolean" } };
const pricesInput = { ...pricesTarget, logicalName: "prices",
  targetFingerprint: createHash("sha256").update(canonicalPluginDescriptor(pricesTarget)).digest("hex") };

function sharedHarness(scene?: PluginSceneAdapter, withPrices = false, property = "visibility", payloadSchema?: RoomPluginDataSchema) {
  const moving = property === "pose";
  const number = { type: "number", minimum: 0, maximum: 64 } as const;
  const built = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "external.board", version: "1.0.0",
    displayName: "Board", configSchema: artifact.artifact.manifest.configSchema, capabilities: [
      { name: "tools", capability: "view.ui", required: true, version: 1, access: "write" },
      { name: "edit", capability: "input.ui", required: true, version: 1, access: "read" },
      { name: "read", capability: "shared.snapshot.read", required: true, version: 1, access: "read" },
      { name: "write", capability: "shared.command.send", required: true, version: 1, access: "write" },
      moving ? { name: "board", capability: "motion.stream.read", required: true, version: 1, access: "read" }
        : { name: "execute", capability: "room.execute", required: true, version: 1, access: "write" },
      ...(moving ? [
        { name: "score", capability: "motion.stream.read", required: true, version: 1, access: "read" },
        { name: "marker", capability: "motion.bind", required: true, version: 1, access: "write" }
      ] as const : []),
      ...(withPrices ? [{ name: "prices", capability: "data.public.read", version: 1, access: "read", required: true } as const] : []),
      ...(scene ? [
        { name: "show", capability: moving ? "motion.bind" : "view.scene", version: 1, access: "write", required: true },
        { name: "choose", capability: "input.scene", version: 1, access: "read", required: true }
      ] as const : [])
    ], channels: ["board", "score"].map(name => ({ name, ...(moving ? { owner: "external" as const, connection: "source" }
      : { owner: "room" as const }), stateVersion: 1, publicSnapshot: { schemaVersion: 1, schema: number },
      commands: [{ name: "move", schemaVersion: 1, payloadSchema: payloadSchema ?? number, outcomeSchema: number }] }))
  }, "export function init() {} // board", moving ? undefined : "export function decide() {}");
  const client = extractRoomPluginV2ClientArtifact(built);
  const binding = { schemaVersion: 2, bindingId, packageId, pluginId: built.artifact.manifest.id, version: "1.0.0",
    generation: 1, bindingRevision: 1, artifactSha256: built.artifactSha256, available: true, config: { greeting: "board" },
    approvedCapabilities: [], clientSha256: client.clientSha256, clientPartSha256: client.clientPartSha256,
    ...(withPrices ? { publicInputs: [pricesInput] } : {}),
    ...(scene ? { scene: { ...scenePin, resources: [{ logicalName: "choose", capability: "input.scene", protocolVersion: 1,
      access: "read", hostResource: "node:part" }, { logicalName: "show", capability: moving ? "motion.bind" : "view.scene", protocolVersion: 1,
      access: "write", hostResource: "node:part", property }, ...(moving ? [{ logicalName: "marker", capability: "motion.bind",
        protocolVersion: 1, access: "write", hostResource: "node:marker", property }] : [])] } } : {}),
    ui: ["view.ui", "input.ui"], shared: [{ name: "board", commands: ["move"] }], contentUrl: roomPluginClientPath("room", packageId, bindingId, 1) };
  const frames: Array<Record<string, unknown>> = [];
  const listeners = new Set<(frame: Record<string, unknown>) => void>();
  const socket: PluginSocket = {
    send(frame) { frames.push({ ...frame }); return true; },
    listen(fn, signal) { listeners.add(fn); signal.addEventListener("abort", () => listeners.delete(fn)); }
  };
  let currentSocket = socket;
  const h = harness(undefined, undefined, scene, () => currentSocket);
  const permissions = (commands: string[], names = ["board"], target?: string) => parseRoomPluginRuntimeSnapshot(JSON.stringify({ schemaVersion: 2, sdkApiVersion: 2, revision: 1,
    leaseExpiresAtMs: Date.now() + 60_000, bindings: [{ ...binding, shared: names.map(name => ({
      name, commands, ...(moving ? { motion: target ?? (name === "board" ? "show" : "marker") } : {})
    })) }] }), "room");
  const config = permissions(["move"]);
  h.config(config);
  h.bytes(client.bytes);
  function reply(index: number, status: string, extra = {}) {
    for (const fn of listeners) fn({ ...frames[index], version: 1, status, ...(status === "issued" ? { validForMs: 5000 } : {}), ...extra });
  }
  async function connect() {
    const index = frames.length;
    h.context.connection = "connected";
    if (index) h.controller.connectionChanged(); else h.controller.start(2);
    await until(() => frames[index]?.kind === "hello");
    reply(index, "ready");
    await until(() => frames[index + 1]?.kind === "subscribe");
    return index + 1;
  }
  const move = (revision: number, epoch = 5, remainingMs?: number, value: number | string[] = 42) => h.dispatches.at(-1)!({ sdkApiVersion: 2, operation: "shared.send",
    requestId: "1", payload: { name: "move", channel: "board", value, version: { epoch, revision } } },
    new AbortController().signal, undefined, undefined, remainingMs);
  return { ...h, frames, listeners, reply, connect, move, permissions, restore: () => h.config(config),
    revise() { h.config({ ...config, revision: config.revision + 1 }); },
    replaceSocket(next = { ...socket }) { currentSocket = next; }, socket };
}
const board = (revision: number, epoch = 5) => ({ snapshot: { sdkApiVersion: 2, kind: "snapshot", channel: "board",
  direction: "host->client", schemaVersion: 1, epoch, revision, payload: 12 } });

async function motionHarness(withScore = false) {
  const node = new Group();
  node.name = "Part";
  node.add(new Mesh(new BoxGeometry()));
  const marker = new Group();
  marker.name = "Marker";
  const scene = new PluginSceneAdapter(new Group().add(node, marker), [
    { id: "part", node: node.name, actions: ["pick"], properties: { pose: "m+quaternion" } },
    { id: "marker", node: marker.name, actions: [], properties: { pose: "m+quaternion" } }
  ], [], scenePin);
  const h = sharedHarness(scene, false, "pose");
  if (withScore) h.config(h.permissions([], ["board", "score"]));
  const sub = await h.connect();
  h.reply(sub, "snapshot", board(1));
  if (withScore) h.reply(sub + 1, "snapshot", { snapshot: { ...board(1).snapshot, channel: "score" } });
  await delay(0);
  let time = 0, clocks = 0;
  const clock = { now: () => time, acquire() { clocks++; return () => { clocks--; }; } };
  const draw = (target: number) => { time = target + motionProfile.delayMs; scene.draw(clock); };
  const stream = (index: number) => ({
    cut: (seriesId: string, referenceTimeMs: number, seqBoundary = 0) =>
      h.reply(index, "motion_snapshot", { epoch: 5, revision: 1, seriesId, referenceTimeMs, seqBoundary }),
    sample: (seriesId: string, seq: number, sampleTimeMs: number, x: number, orientation = [0, 0, 0, 1]) =>
      h.reply(index, "measurement", { epoch: 5, measurement: { sdkApiVersion: 2, kind: "measurement", direction: "host->client",
        name: h.frames[index].channel, schemaVersion: 1, seriesId, seq, sampleTimeMs, payload: { position: [x, 0, 0], orientation } } })
  });
  const status = () => roomPluginStatusText(h.renderings.at(-1)![0]) ?? "";
  return { ...h, node, marker, scene, draw, stream, ...stream(sub), sub, clocks: () => clocks, status };
}

test("motion: a partial renewal cannot redirect a channel or reuse a hidden channel's node", async t => {
  for (const full of [true, false]) {
    const h = await motionHarness(full); t.after(() => h.controller.stop());
    h.config(full ? h.permissions([], ["board"], "marker") : h.permissions([], ["score"], "show"));
    h.controller.kick();
    await until(() => !h.controller.diagnostics().fetchPending);
    assert.equal(h.controller.diagnostics().lastFailure, "invalid-runtime-config");
    assert.equal(h.instances[0].disposed, 1);
    assert.equal(h.counters.contents, 1);
  }
});

test("motion: token renewal discards buffered and in-flight samples with or without an intervening draw", async t => {
  for (const intervening of [false, true]) {
    const h = await motionHarness(); t.after(() => h.controller.stop());
    h.cut("run", 1000);
    h.sample("run", 1, 1000, 1);
    h.sample("run", 2, 1100, 7);
    h.draw(1000);
    assert.equal(h.node.position.x, 1);
    h.proof.token += "-renewed";
    if (intervening) h.draw(1050);
    h.controller.kick();
    await until(() => h.frames.at(-1)?.kind === "hello");
    const next = h.frames.length;
    h.reply(next - 1, "ready");
    await until(() => h.frames[next]?.kind === "subscribe");
    h.reply(next, "snapshot", board(1));
    await delay(0);
    h.sample("run", 3, 1200, 9);
    h.draw(1100);
    assert.equal(h.node.position.x, 0);
    h.draw(1200);
    assert.equal(h.node.position.x, 0);
    h.stream(next).cut("fresh", 1300);
    h.stream(next).sample("fresh", 1, 1300, 4);
    h.draw(1300);
    assert.equal(h.node.position.x, 4);
  }
});

test("motion: each stopped channel shows its own age until it resumes", async t => {
  const h = await motionHarness(true); t.after(() => h.controller.stop());
  const score = h.stream(h.sub + 1);
  h.cut("run", 1000);
  h.sample("run", 1, 1000, 1);
  h.draw(1000);
  score.cut("other", 1500);
  score.sample("other", 1, 1500, 2);
  h.draw(1500);
  assert.match(h.status(), /board: движение остановлено\. Возраст данных: 0\.6 с/);
  assert.doesNotMatch(h.status(), /score:/);
  h.draw(2000);
  assert.match(h.status(), /board: движение остановлено\. Возраст данных: 1\.1 с/);
  assert.match(h.status(), /score: движение остановлено\. Возраст данных: 0\.6 с/);
  h.sample("run", 2, 2050, 3);
  h.draw(2050);
  assert.doesNotMatch(h.status(), /board:/);
  assert.match(h.status(), /score:/);
});

test("motion: revoking one stream keeps the other usable and restoring access requires fresh samples", async t => {
  const h = await motionHarness(true); t.after(() => h.controller.stop());
  async function renew(names: string[]) {
    const start = h.frames.length;
    h.config(h.permissions([], names));
    h.controller.kick();
    await until(() => h.frames.length > start && h.frames.at(-1)?.kind === "hello");
    const first = h.frames.length;
    h.reply(first - 1, "ready");
    await until(() => h.frames.length >= first + names.length);
    assert.deepEqual(h.frames.slice(first).map(frame => frame.channel), names);
    for (const [i, channel] of names.entries()) {
      h.reply(first + i, "snapshot", { snapshot: { ...board(1).snapshot, channel } });
    }
    await delay(0);
    return names.map((_, i) => h.stream(first + i));
  }
  const score = h.stream(h.sub + 1);
  score.cut("run", 1000);
  score.sample("run", 1, 1000, 9);
  h.draw(1000);
  assert.equal(h.marker.position.x, 9);
  const [remaining] = await renew(["board"]);
  score.sample("run", 2, 1100, 12);
  remaining.cut("run", 1100);
  remaining.sample("run", 1, 1100, 3);
  h.draw(1100);
  assert.equal(h.marker.position.x, 0);
  assert.equal(h.node.position.x, 3);
  assert.ok(await h.action());
  const [, restored] = await renew(["board", "score"]);
  h.draw(1200);
  assert.equal(h.marker.position.x, 0);
  restored.cut("new", 1300);
  restored.sample("new", 1, 1300, 6);
  h.draw(1300);
  assert.equal(h.marker.position.x, 6);
});

test("motion: dropped sequence, fractional room time and action refer to the displayed pose without VM turns", async t => {
  const h = await motionHarness(); t.after(() => h.controller.stop());
  const calls = t.mock.method(h.instances[0], "event");
  h.cut("run", 1000, 4);
  h.sample("run", 4, 1000, 99);
  h.sample("run", 5, 1000, 1);
  h.sample("run", 7, 1100, 5, [0, 1, 0, 0]);
  h.sample("run", 6, 1120, 99);
  h.draw(999);
  assert.equal(h.node.position.x, 0);
  for (let i = 0; i <= 105; i++) h.draw(1000 + i / 2);
  assert.equal(h.clocks(), 1);
  assert.ok(Math.abs(h.node.position.x - 3.1) < 1e-10);
  assert.ok(Math.abs(h.node.quaternion.y - Math.sin(Math.PI * 0.525 / 2)) < 1e-10);
  assert.equal(calls.mock.callCount(), 0);
  h.sample("run", 8, 1150, 6);
  assert.ok(await h.action());
  const hit = h.scene.pick(new Ray(new Vector3(3.1, 0, 2), new Vector3(0, 0, -1)), 4);
  assert.ok(hit);
  hit.actions[0]();
  assert.equal(calls.mock.callCount(), 2);
  for (const call of calls.mock.calls) {
    const event = validateSandboxEvent(call.arguments[0]);
    assert.ok(event.type === "ui.action" || event.type === "scene.pick");
    assert.deepEqual(event.motion?.map(ref => ({ ...ref })), [
      { channel: "board", epoch: 5, seriesId: "run", seq: 5, nextSeq: 7, timeMs: 1052.5 }
    ]);
    assert.ok(allowsLocalEvent(event, true, { pick: true, write: false, shared: h.permissions([]).bindings[0].client!.shared }));
    assert.equal(allowsLocalEvent(event, true, { pick: true, write: false }), false);
  }
  assert.equal(h.instances[0].shared.length, 1);
});

test("motion: clock jumps freeze with age, rewind clears the series and revocation restores the node", async t => {
  const h = await motionHarness(); t.after(() => h.controller.stop());
  h.cut("first", 1000);
  h.sample("first", 1, 1000, 2);
  h.sample("first", 2, 1100, 4);
  h.draw(1050);
  h.draw(1000);
  assert.equal(h.node.position.x, 3);
  h.draw(3000);
  assert.equal(h.node.position.x, 3);
  assert.match(h.status(), /Возраст данных: 2 с/);
  h.sample("first", 3, 1200, 9);
  h.draw(3100);
  assert.equal(h.node.position.x, 3);
  assert.match(h.status(), /Возраст данных: 2\.1 с/);
  h.sample("first", 4, 3150, 6);
  h.draw(3125);
  assert.equal(h.node.position.x, 3);
  h.draw(3150);
  assert.equal(h.node.position.x, 6);
  assert.equal(h.status(), "");
  const calls = t.mock.method(h.instances[0], "event");
  h.cut("second", 3200);
  assert.ok(await h.action());
  const event = validateSandboxEvent(calls.mock.calls[0].arguments[0]);
  assert.ok(event.type === "ui.action");
  assert.equal(event.motion?.[0].seriesId, "first");
  assert.equal(event.motion?.[0].seq, 4);
  h.sample("first", 5, 3250, 99);
  h.draw(3175);
  assert.equal(h.node.position.x, 0);
  assert.equal(h.status(), "");
  h.sample("second", 1, 3200, 7);
  h.draw(3200);
  assert.equal(h.node.position.x, 7);
  h.reply(h.sub, "revoked");
  assert.equal(h.node.position.x, 0);
  assert.equal(h.clocks(), 0);
  h.sample("second", 2, 3300, 8);
  h.draw(3300);
  assert.equal(h.node.position.x, 0);
});

test("motion: continuous 2 ms samples with 10 ms delivery retain the delayed playback window", async t => {
  const h = await motionHarness(); t.after(() => h.controller.stop());
  h.cut("run", 1000);
  let shown = 0;
  for (let i = 0; i <= 1000; i++) {
    const time = 1000 + i * 2;
    h.sample("run", i + 1, time, time);
    const target = time + 10 - motionProfile.delayMs;
    h.draw(target);
    if (target >= 1000) {
      assert.equal(h.node.position.x, target);
      shown++;
    }
  }
  assert.ok(shown > 0);
});

test("motion: a late sample cannot move a displayed pose even when the frame at the stale threshold is skipped", async t => {
  const threshold = 1000 + motionProfile.staleMs;
  for (const drawAtThreshold of [true, false]) {
    const h = await motionHarness(); t.after(() => h.controller.stop());
    h.cut("run", 1000);
    h.sample("run", 1, 1000, 1);
    h.draw(1000);
    assert.equal(h.node.position.x, 1);
    if (drawAtThreshold) h.draw(threshold - motionProfile.delayMs);
    h.sample("run", 2, 1001, 9);
    h.draw(threshold + 15 - motionProfile.delayMs);
    assert.equal(h.node.position.x, 1);
    assert.match(h.status(), /Возраст данных: 0\.5 с/);
  }
});

test("motion: interpolation keeps the pose matrix finite at the Float32 limit", async t => {
  const h = await motionHarness(); t.after(() => h.controller.stop());
  const start = 1798433100000;
  const x = 3.4028235677973362e38;
  h.cut("run", start);
  h.sample("run", 1, start, x);
  h.sample("run", 2, start + 50, x);
  h.draw(start + 0.6);
  h.node.updateMatrix();
  assert.ok(new Float32Array(h.node.matrix.elements).every(Number.isFinite));
  assert.equal(h.node.position.x, x);
});

test("motion: coordinates overflowing Float32 terminate the subscription before drawing", async t => {
  for (const x of [1e39, Number.MAX_VALUE]) {
    const h = await motionHarness(); t.after(() => h.controller.stop());
    h.cut("run", 1000);
    h.sample("run", 1, 1000, x);
    assert.equal(h.frames.at(-1)?.kind, "unsubscribe");
    h.draw(1000);
    assert.equal(h.node.position.x, 0);
  }
});

test("motion: a stale first sample cannot start playback with or without a frame at the stale threshold", async t => {
  const threshold = 1000 + motionProfile.staleMs;
  for (const drawAtThreshold of [true, false]) {
    const h = await motionHarness(); t.after(() => h.controller.stop());
    h.cut("run", 1000);
    if (drawAtThreshold) h.draw(threshold - motionProfile.delayMs);
    h.sample("run", 1, 1001, 9);
    h.draw(threshold + 15 - motionProfile.delayMs);
    assert.equal(h.node.position.x, 0);
    assert.match(h.status(), /Возраст данных: 0\.5 с/);
    h.sample("run", 2, threshold + 20, 7);
    h.draw(threshold + 20);
    assert.equal(h.node.position.x, 7);
    assert.equal(h.status(), "");
  }
});

test("motion: a cut without measurements shows age from the boundary until playback starts", async t => {
  const h = await motionHarness(); t.after(() => h.controller.stop());
  h.cut("first", 1000);
  h.sample("first", 1, 1000, 5);
  h.draw(1000);
  h.cut("second", 1600);
  h.draw(1600 + motionProfile.staleMs - motionProfile.delayMs - 1);
  assert.equal(h.node.position.x, 0);
  assert.equal(h.status(), "");
  h.draw(6000 - motionProfile.delayMs);
  assert.match(h.status(), /Возраст данных: 4\.4 с/);
  h.sample("second", 1, 1700, 12);
  h.draw(6100 - motionProfile.delayMs);
  assert.equal(h.node.position.x, 0);
  assert.match(h.status(), /Возраст данных: 4\.5 с/);
  h.sample("second", 2, 6100, 7);
  h.draw(6100);
  assert.equal(h.node.position.x, 7);
  assert.equal(h.status(), "");
});

test("motion: bounded backlog, stale boundaries and invalid orientation cannot replace an authorised pose", async t => {
  const h = await motionHarness(); t.after(() => h.controller.stop());
  h.cut("run", 1000);
  for (let seq = 1; seq <= motionProfile.capacity + 1; seq++) h.sample("run", seq, 1000 + seq, seq);
  h.draw(1001.5);
  assert.equal(h.node.position.x, 1.5);
  h.draw(1002);
  assert.equal(h.node.position.x, 2);
  h.cut("old", 1001);
  h.sample("old", 99, 1100, 99);
  h.draw(1000 + motionProfile.capacity + 1);
  assert.equal(h.node.position.x, motionProfile.capacity + 1);
  h.sample("run", motionProfile.capacity + 2, 1200, 99, [0, 0, 0, 0]);
  assert.equal(h.frames.at(-1)?.kind, "unsubscribe");
  assert.equal(h.node.position.x, 0);
});

test("shared: a starting room can finish loading without spending another client start", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  const index = await h.connect();
  h.reply(index, "unavailable");
  h.reply(index, "snapshot", board(18));
  await h.advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  assert.equal(h.frames[index + 1].kind, "subscribe");
  h.reply(index + 1, "snapshot", board(0, 6));
  await delay(1);
  assert.equal(h.counters.starts, 1);
  assert.deepEqual(h.instances[0].shared.map(e => e.version), [{ epoch: 6, revision: 0 }]);
  h.reply(index + 1, "unavailable");
  await h.advance(ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
  assert.equal(h.frames.at(-1)?.kind, "unsubscribe");
});

test("shared: a numeric edit keeps its initial revision through redraw and further typing", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(17));
  await delay(0);
  const handlers = new Map<string, (event: object) => Promise<void>>();
  const field = { value: "", get valueAsNumber() { return Number(this.value); }, isConnected: true,
    getClientRects: () => [1], addEventListener: handlers.set.bind(handlers) };
  const element = { append() {}, insertBefore() {}, contains: () => true, children: { item: () => null } };
  const root = { ...element, ownerDocument: { activeElement: null, createElement: (tag: string) => tag === "input" ? field : element } };
  const sent: unknown[] = [];
  const view = createPluginUiView(root as unknown as HTMLElement, "Board", new AbortController().signal,
    async action => { sent.push(action.value); return true; });
  view.activate(h.beginEdit);
  const draw = (value: number) => view.set("tools", [{ name: "count", label: "Count", kind: "number", input: "edit", min: 0, max: 64, value }]);
  const change = () => handlers.get("change")!({ isTrusted: true, target: field });
  draw(10);
  field.value = "1"; await handlers.get("input")!({});
  h.reply(1, "snapshot", board(18)); await delay(0);
  draw(30);
  field.value = "11"; await handlers.get("input")!({});
  await change();
  assert.equal(field.value, "30");
  assert.deepEqual(sent, []);
  const conflict = h.instances[0].shared.at(-1);
  assert.ok(conflict?.type === "shared.conflict" && conflict.version.revision === 17);
  field.value = "31"; await handlers.get("input")!({}); await change();
  assert.deepEqual(sent, [31]);
});

test("shared: scene changes fence input until draw and a discarded frame requires resubscription", async t => {
  const { scene, part } = partScene();
  part.add(new Mesh(new BoxGeometry()));
  const pick = () => scene.pick(new Ray(new Vector3(0, 0, 2), new Vector3(0, 0, -1)), 4);
  const h = sharedHarness(scene); t.after(() => h.controller.stop());
  const sub = await h.connect();
  const update = async (subscription: number, revision: number) => {
    h.reply(subscription, "snapshot", board(revision));
    const result = await h.dispatches.at(-1)!({ sdkApiVersion: 2, operation: "scene.set", requestId: "1",
      payload: { name: "show", property: "visibility", value: revision === 17 } }, new AbortController().signal);
    assert.ok(result.ok);
    await delay(0);
  };
  await update(sub, 17);
  scene.draw(); await delay(0);
  assert.ok(pick());
  assert.ok(await h.action());
  await update(sub, 18);
  assert.ok(part.visible);
  assert.equal(await h.action(), false);
  const conflict = h.instances[0].shared.at(-1);
  assert.ok(conflict?.type === "shared.conflict" && conflict.version.revision === 17);
  h.proof.token = "renewed";
  h.controller.kick();
  await until(() => h.frames.at(-1)?.kind === "hello");
  assert.equal(h.instances[0].terminated, 1);
  h.reply(h.frames.length - 1, "ready");
  await until(() => h.frames.at(-1)?.kind === "subscribe");
  assert.equal(await h.action(), false);
  await update(h.frames.length - 1, 18);
  assert.equal(await h.action(), false);
  scene.draw(); await delay(0);
  assert.equal(part.visible, false);
  assert.ok(await h.action());
  h.proof.token = "rotated-again";
  scene.draw();
  assert.ok(part.visible);
  h.controller.kick();
  await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(pick(), undefined);
  assert.equal(await h.action(), false);
  const edit = h.beginEdit();
  scene.draw();
  assert.equal(part.visible, false);
  assert.equal(edit(), false);
  assert.ok(await h.action());
  assert.equal(h.instances.length, 2);
});

function clipHarness(payloadSchema?: RoomPluginDataSchema) {
  const part = new Group();
  part.name = "Part";
  const clip = new AnimationClip("move", -1, [new VectorKeyframeTrack("Part.position", [0], [1, 0, 0])]);
  const scene = new PluginSceneAdapter(part, [{ id: "part", node: part.name, actions: ["pick"],
    properties: { clip: "s" }, clip: clip.name }], [clip], scenePin);
  return sharedHarness(scene, false, "clip", payloadSchema);
}

test("shared: a clip command must fit with the room UUID before admission", async t => {
  const h = clipHarness({ type: "array", minItems: 4, maxItems: 4, items: { type: "string", minBytes: 0, maxBytes: 4096 } });
  t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  const value = Array(4).fill("a".repeat(4048));
  const result = await h.move(1, 5, undefined, value);
  assert.ok(!result.ok && result.error === "cancelled");
  assert.deepEqual(h.frames.map(frame => frame.kind), ["hello", "subscribe"]);
  value[0] = "";
  assert.ok((await h.move(1, 5, undefined, value)).ok);
  h.reply(2, "issued", { epoch: 5, commandId: crypto.randomUUID() });
  await delay(0);
  assert.equal(h.frames[3].kind, "command");
  assert.equal(h.instances[0].terminated, 0);
});

for (const clips of [false, true])
test(`shared: invalid payload is cancelled before requesting a key (clips=${clips})`, async t => {
  const h = clips ? clipHarness() : sharedHarness();
  t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  const invalid = h.move(1, 5, undefined, 65);
  assert.deepEqual(h.frames.map(frame => frame.kind), ["hello", "subscribe"]);
  const result = await invalid;
  assert.ok(!result.ok && result.error === "cancelled");
  assert.ok(await h.action());
  const valid = h.move(1, 5, undefined, 64);
  assert.equal(h.frames[2].kind, "key");
  h.reply(2, "issued", { epoch: 5, commandId: "move" });
  assert.ok((await valid).ok);
  await delay(0);
  assert.equal(h.frames[3].kind, "command");
  assert.equal(h.instances[0].terminated, 0);
});

test("shared: the first clip window includes the connection panel update", async t => {
  const h = clipHarness(); t.after(() => h.controller.stop());
  const instance = new Instance();
  h.startTask(async () => instance);
  let connect!: () => void;
  const connected = new Promise<void>(resolve => { connect = resolve; });
  const keeps: number[] = [];
  const original = instance.event.bind(instance);
  t.mock.method(instance, "event", async (event: RoomPluginEvent | SharedEvent, valid?: () => boolean, window?: SnapshotWindow) => {
    if (event.type === "room.connection") {
      await connected;
      const reply = await h.dispatches[0]({ sdkApiVersion: 2, operation: "ui.set", requestId: "1",
        payload: { panel: "tools", controls: [] } }, new AbortController().signal);
      assert.ok(reply.ok);
    }
    if (window) keeps.push(window.keep);
    return original(event, valid);
  });
  const sub = await h.connect();
  h.reply(sub, "snapshot", board(1));
  assert.deepEqual(keeps, []);
  connect();
  await delay(0);
  assert.deepEqual(keeps, [1]);
  assert.ok(await h.action());
});

test("shared: a clip command awaiting its key blocks duplicates and loses authority on token rotation", async t => {
  const h = clipHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  assert.ok((await h.move(1)).ok);
  assert.ok((await h.move(1)).ok);
  assert.deepEqual(h.frames.map(frame => frame.kind), ["hello", "subscribe", "key"]);
  h.proof.token = "renewed";
  h.reply(2, "issued", { epoch: 5, commandId: "obsolete" });
  await delay(0);
  assert.equal(h.instances[0].terminated, 1);
  assert.deepEqual(h.frames.map(frame => frame.kind), ["hello", "subscribe", "key", "unsubscribe"]);
});

test("shared: token rotation during input resubscribes a queued clip and restores input", async t => {
  const h = clipHarness(); t.after(() => h.controller.stop());
  const sub = await h.connect();
  h.reply(sub, "snapshot", board(1));
  await delay(0);
  const action = h.action();
  h.reply(sub, "snapshot", board(2));
  h.proof.token = "renewed";
  await action;
  assert.equal(h.frames.at(-1)?.kind, "unsubscribe");
  h.controller.kick();
  await until(() => h.frames.at(-1)?.kind === "hello");
  h.reply(h.frames.length - 1, "ready");
  await until(() => h.frames.at(-1)?.kind === "subscribe");
  for (const revision of [2, 3, 4, 5]) {
    h.reply(h.frames.length - 1, "snapshot", board(revision));
    await delay(0);
    assert.equal(h.instances[1].shared.at(-1)?.version.revision, revision);
    assert.ok(await h.action());
  }
});

function mountButton(h: ReturnType<typeof sharedHarness>) {
  const handlers = new Map<string, (event: object) => Promise<void>>();
  const button = { style: {}, disabled: false, isConnected: true, getClientRects: () => [1],
    addEventListener: handlers.set.bind(handlers),
    setAttribute(name: string, value: string) { if (name === "aria-disabled") this.disabled = value === "true"; },
    removeAttribute(name: string) { if (name === "aria-disabled") this.disabled = false; } };
  const node = { append() {}, remove() {}, insertBefore() {}, contains: () => true, children: { item: () => null } };
  h.mount({ ...node, ownerDocument: { activeElement: null, createElement: (tag: string) => tag === "button" ? button : node } } as unknown as HTMLElement);
  return { button, click: () => handlers.get("click")!({ isTrusted: true, target: button }),
    mounted: () => handlers.has("click") };
}

test("shared: Pause reports a conflict while the accepted Run awaits its first scene frame", async t => {
  const { scene, part } = partScene();
  const h = sharedHarness(scene); t.after(() => h.controller.stop());
  const pause = mountButton(h);
  const sub = await h.connect();
  h.reply(sub, "snapshot", board(1));
  await delay(0);
  const instance = h.instances[0];
  const actions: string[] = [];
  const original = instance.event.bind(instance);
  t.mock.method(instance, "event", async (event: UiAction | SharedEvent, valid?: () => boolean) => {
    if (event.type === "ui.action") {
      actions.push(event.name);
      await h.move(event.name === "run" ? 1 : 2);
    }
    if (event.type === "shared.snapshot") {
      const panel = await h.dispatches[0]({ sdkApiVersion: 2, operation: "ui.set", requestId: "3",
        payload: { panel: "tools", controls: [{ kind: "button", name: "pause", label: "Pause", input: "edit" }] } },
        new AbortController().signal);
      assert.ok(panel.ok);
      const result = await h.dispatches[0]({ sdkApiVersion: 2, operation: "scene.set", requestId: "2",
        payload: { name: "show", property: "visibility", value: false } }, new AbortController().signal);
      assert.ok(result.ok);
    }
    return original(event, valid);
  });
  const run = h.action("run");
  h.reply(2, "issued", { epoch: 5, commandId: "run" });
  assert.ok(await run);
  h.reply(3, "accepted", { ...board(2), personal: { sdkApiVersion: 2, kind: "commandOutcome", channel: "board",
    name: "move", direction: "host->client", schemaVersion: 1, epoch: 5, revision: 2,
    commandId: "run", status: "accepted", payload: 16 } });
  await delay(0);
  assert.ok(part.visible);
  assert.equal(pause.button.disabled, true);
  for (let i = 0; i <= SANDBOX_LIMITS.requestQueueSize; i++) await pause.click();
  assert.equal(instance.shared.filter(event => event.type === "shared.conflict").length, 1);
  assert.equal(instance.shared.at(-1)?.type, "shared.conflict");
  scene.draw(); await delay(0);
  assert.equal(pause.button.disabled, false);
  assert.equal(part.visible, false);
  assert.deepEqual(actions, ["run"]);
  assert.deepEqual(h.frames.map(f => f.kind), ["hello", "subscribe", "key", "command"]);
});

test("shared: a panel without a scene blocks clicks and edits during a late snapshot replay", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  const sub = await h.connect();
  const conflicts: number[] = [];
  let visible = 17;
  const clicks: number[] = [];
  t.mock.method(h.instances[0], "event", async (event: SandboxEvent) => {
    if (event.type === "shared.snapshot" && event.version.revision === 17) return { deliveredSnapshots: 1 };
    if (event.type === "shared.conflict") conflicts.push(event.version.revision);
    if (event.type !== "ui.action") return;
    clicks.push(visible);
    await delay(0);
    visible = 18;
    return { deliveredSnapshots: 1 };
  });
  h.reply(sub, "snapshot", board(17)); await delay(0);
  h.reply(sub, "snapshot", board(18)); await delay(0);
  const beforeReplay = h.beginEdit();
  const replay = h.action();
  const premature = h.move(18);
  assert.equal(h.frames.length, sub + 1);
  assert.ok((await premature).ok);
  const edit = h.beginEdit();
  assert.equal(await h.action(), false);
  assert.ok(await replay);
  assert.equal(edit(), false);
  assert.equal(beforeReplay(), false);
  assert.deepEqual(conflicts, [17]);
  await delay(0);
  assert.ok(h.beginEdit()());
  assert.ok(await h.action());
  assert.deepEqual(clicks, [17, 18]);
});

test("shared: a failed late replay cannot authorize a command until the snapshot is shown", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(17));
  await delay(0);
  h.context.connection = "reconnecting"; h.controller.connectionChanged();
  const sub = await h.connect();
  h.reply(sub, "snapshot", board(0, 7));
  await delay(0);
  const instance = h.instances.at(-1)!;
  const first = instance.shared[0];
  assert.ok(first.type === "shared.snapshot" && first.reset);
  // The guest kept the version but caught a draw exception: neither receipt arrived.
  assert.ok(await h.action());
  const attempt = h.move(0, 7);
  assert.equal(h.frames.length, sub + 1);
  assert.ok((await attempt).ok);
  const outcome = instance.shared.at(-1);
  assert.ok(outcome?.type === "shared.outcome" && outcome.status === "conflict");
  assert.equal(outcome.version.epoch, first.version.epoch);
  assert.equal(outcome.version.revision, first.version.revision);
  t.mock.method(instance, "event", async () => ({ deliveredSnapshots: 1, deliveredResets: 1 }));
  assert.ok(await h.action());
  const retry = h.move(0, 7);
  assert.equal(h.frames[sub + 1].kind, "key");
  h.reply(sub + 1, "issued", { epoch: 7, commandId: "shown" });
  assert.ok((await retry).ok);
  assert.equal(h.frames[sub + 2].kind, "command");
});

test("shared: a late snapshot replay fences picks and edits through the next scene draw", async t => {
  for (const reset of [false, true]) {
    const { scene, part } = partScene();
    part.add(new Mesh(new BoxGeometry()));
    const h = sharedHarness(scene); t.after(() => h.controller.stop());
    const sub = await h.connect();
    h.reply(sub, "snapshot", board(17)); await delay(0);
    if (reset) {
      h.context.connection = "reconnecting"; h.controller.connectionChanged();
      h.reply(await h.connect(), "snapshot", board(0, 7));
    } else h.reply(sub, "snapshot", board(18));
    await delay(0);
    const instance = h.instances.at(-1)!;
    const seen: string[] = [];
    t.mock.method(instance, "event", async (event: SandboxEvent) => {
      seen.push(event.type);
      if (event.type !== "ui.action" || !part.visible) return;
      // The late onSnapshot callback submits its scene write after the gesture.
      await delay(0);
      const reply = await h.dispatches.at(-1)!({ sdkApiVersion: 2, operation: "scene.set", requestId: "1",
        payload: { name: "show", property: "visibility", value: false } }, new AbortController().signal);
      assert.ok(reply.ok);
      return reset ? { deliveredResets: 1 } : undefined;
    });
    const pick = () => scene.pick(new Ray(new Vector3(0, 0, 2), new Vector3(0, 0, -1)), 4);
    const target = pick();
    assert.ok(target?.actions.length);
    const replay = h.action();
    target.actions.forEach(confirm => confirm());
    await delay(0);
    assert.ok(part.visible);
    pick()?.actions.forEach(confirm => confirm());
    const edit = h.beginEdit();
    assert.deepEqual(seen, ["ui.action"]);
    assert.equal(await h.action(), false);
    scene.draw();
    assert.ok(await replay);
    assert.equal(part.visible, false);
    assert.equal(edit(), false);
    assert.equal(pick(), undefined);
    assert.ok(await h.action());
  }
});

test("shared: refused subscription stops startup before public consent is mounted", async t => {
  const h = sharedHarness(undefined, true);
  t.after(() => h.controller.stop());
  const send = h.socket.send;
  h.socket.send = frame => send(frame) && !("kind" in frame && frame.kind === "subscribe");
  await h.connect();
  assert.equal(h.instances[0].terminated, 1);
  assert.equal(h.listeners.size, 0);
  assert.deepEqual(h.sources, []);
});

test("shared: removing a channel renews just the affected grant", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.config(h.permissions(["move"], ["board", "score"]));
  await h.connect();
  assert.deepEqual(h.frames.slice(1).map(frame => frame.channel), ["board", "score"]);
  h.restore(); h.controller.kick();
  await until(() => !h.controller.diagnostics().fetchPending);
  assert.equal(h.instances[0].terminated, 1);
  assert.deepEqual(h.frames.filter(frame => frame.kind === "unsubscribe").map(frame => frame.channel), ["board", "score"]);
  await until(() => h.frames.at(-1)?.kind === "hello");
  h.reply(h.frames.length - 1, "ready");
  await until(() => h.frames.at(-1)?.kind === "subscribe");
  assert.equal(h.frames.at(-1)?.channel, "board");
  h.reply(h.frames.length - 1, "snapshot", board(2)); await delay(0);
  assert.ok(await h.action());
});

test("shared: an input during a delayed Worker draw conflicts at the displayed revision", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  const sub = await h.connect();
  const seen: SandboxEvent[] = [];
  const { kernel, acknowledge } = await delayedKernel({ pick: false, write: false, shared: h.permissions(["move"]).bindings[0].client!.shared },
    event => seen.push(event), true);
  t.after(() => kernel.terminate());
  t.mock.method(h.instances[0], "event", kernel.event.bind(kernel));
  h.reply(sub, "snapshot", board(17));
  acknowledge(); await delay(0);
  h.reply(sub, "snapshot", board(18));
  const action = h.action();
  acknowledge(); await delay(0);
  const conflict = seen.at(-1);
  assert.ok(conflict?.type === "shared.conflict");
  assert.equal(conflict.channel, "board");
  assert.deepEqual({ ...conflict.version }, { epoch: 5, revision: 17 });
  assert.equal(await action, false);
  assert.equal(h.frames.length, 2);
  acknowledge(); await delay(0);
  const fresh = h.action();
  assert.equal(seen.at(-1)?.type, "ui.action");
  acknowledge(); assert.ok(await fresh);
});

test("shared: changing commands revokes old permits and restarts the same binding as a reader, then writer", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  const writer = h.permissions(["move"]), reader = h.permissions([]);
  const lease = new RoomPluginBindingLease(() => 0);
  const accept = (snapshot: RoomPluginRuntimeSnapshot) =>
    assert.ok(lease.accept(lease.beginRequest(h.proof)!, { ...snapshot, serverTimeUpperMs: Date.now() }));
  accept(writer);
  const permit = lease.authorize(writer.bindings[0], "shared.command.send")!;
  assert.ok(lease.isCurrent(permit));
  accept(reader);
  assert.equal(lease.authorize(writer.bindings[0], "shared.command.send"), null);
  accept(writer);
  assert.equal(lease.isCurrent(permit), false);
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  for (const [index, grant] of [reader, writer].entries()) {
    h.config(grant);
    const start = h.frames.length;
    h.controller.kick();
    await until(() => !h.controller.diagnostics().fetchPending);
    assert.equal(h.instances[index].terminated, 1);
    assert.equal(h.frames[start].kind, "unsubscribe");
    await until(() => h.frames[start + 1]?.kind === "hello");
    h.reply(start + 1, "ready");
    await until(() => h.frames[start + 2]?.kind === "subscribe");
    h.reply(start + 2, "snapshot", board(2));
    await delay(0);
    assert.equal(h.instances[index + 1].shared[0].version.revision, 2);
    if (!index) assert.equal((await h.move(2)).ok, false);
  }
  const move = h.move(2);
  assert.equal(h.frames.at(-1)?.kind, "key");
  h.reply(h.frames.length - 1, "busy");
  assert.ok((await move).ok);
});

for (const status of ["failed", "busy"]) test(`shared: original ${status} releases the key before guest delivery`, async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(0));
  await delay(0);
  const sent = h.move(0);
  h.reply(2, "issued", { epoch: 5, commandId: "attempt" });
  assert.ok((await sent).ok);
  await h.advance(2500);
  h.reply(4, "failed"); // A failed lookup says nothing about the attempt.
  await h.advance(2750);
  assert.equal(h.frames[5].commandId, "attempt");
  h.reply(3, status);
  assert.ok(h.instances[0].shared.some(e => e.type === "shared.outcome" && e.status === status));
  if (status === "failed") {
    const next = h.move(0);
    assert.equal(h.frames[6].kind, "key");
    h.reply(6, "busy");
    assert.ok((await next).ok);
  }
  h.context.connection = "reconnecting"; h.controller.connectionChanged();
  h.replaceSocket();
  const sub = await h.connect();
  h.reply(sub, "snapshot", board(0));
  await delay(0);
  assert.equal(h.frames.length, sub + 1);
  const retry = h.move(0);
  assert.equal(h.frames.at(-1)?.kind, "key");
  h.reply(sub + 1, "issued", { epoch: 5, commandId: "next" });
  assert.ok((await retry).ok);
  assert.equal(h.frames.at(-1)?.kind, "command");
});

test("shared: full revisions may skip, selection keeps its version across updates and key issuance", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  const sub = await h.connect();
  assert.equal((await h.move(0)).ok, false);
  h.reply(sub, "snapshot", board(1));
  await delay(0);
  h.reply(sub, "snapshot", board(4));
  await delay(0);
  h.reply(sub, "snapshot", board(3));
  h.reply(sub, "snapshot", board(9, 4));
  const events = h.instances[0].shared;
  assert.deepEqual(events.map(event => event.version.revision), [1, 4]);
  await h.move(1);
  assert.equal(events.at(-1)?.type, "shared.outcome");
  assert.equal((events.at(-1) as { status: string }).status, "conflict");
  assert.equal(h.frames.length, 2);
  const sent = h.move(4);
  assert.equal(h.frames[2].kind, "key");
  h.reply(sub, "snapshot", board(5));
  h.reply(2, "issued", { epoch: 5, commandId: "first" });
  assert.ok((await sent).ok);
  assert.equal((h.frames[3].input as { expectedRevision: number }).expectedRevision, 4);
  h.reply(3, "conflict", board(6));
  await delay(0);
  assert.ok(events.some(e => e.type === "shared.snapshot" && e.version.revision === 6));
  assert.ok(events.some(e => e.type === "shared.outcome" && e.status === "conflict" && e.version.revision === 4));
  h.reply(sub, "revoked");
  assert.equal(h.listeners.size, 0);
  assert.equal(h.frames.at(-1)?.kind, "unsubscribe");
  assert.equal(h.instances[0].terminated, 1);
});

test("shared: reconnect reconciles only the original key, fences late replies and marks a reset", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  const sub = await h.connect();
  h.reply(sub, "snapshot", board(1));
  await delay(0);
  const sent = h.move(1);
  h.reply(2, "issued", { epoch: 5, commandId: "original" });
  assert.ok((await sent).ok);
  const accepted = { ...board(2), personal: { sdkApiVersion: 2, kind: "commandOutcome", channel: "board",
    name: "move", direction: "host->client", schemaVersion: 1, epoch: 5, revision: 2,
    commandId: "original", status: "accepted", payload: 16 } };
  h.context.connection = "reconnecting"; h.controller.connectionChanged();
  assert.equal(h.listeners.size, 0);
  assert.equal((await h.move(1)).ok, false);
  const next = await h.connect();
  h.reply(3, "accepted", accepted);
  assert.equal((await h.move(2)).ok, false);
  assert.equal(h.instances[1].shared.length, 0);
  h.reply(next, "snapshot", board(4));
  await delay(0);
  assert.equal(h.frames[next + 1].kind, "outcome");
  assert.equal(h.frames[next + 1].commandId, "original");
  await h.move(4);
  assert.equal(h.frames.filter(f => f.kind === "key").length, 1);
  h.reply(next + 1, "accepted", accepted);
  h.reply(next + 1, "accepted", accepted);
  await delay(0);
  const events = h.instances[1].shared;
  assert.deepEqual(events.filter(e => e.type === "shared.snapshot").map(e => e.version.revision), [4]);
  assert.equal(events.filter(e => e.type === "shared.outcome" && e.status === "accepted" && e.value === 16).length, 1);
  const another = h.move(4);
  h.reply(next + 2, "issued", { epoch: 5, commandId: "second" });
  assert.ok((await another).ok);
  h.context.connection = "reconnecting"; h.controller.connectionChanged();
  const reset = await h.connect();
  h.reply(reset, "snapshot", board(0, 3));
  await delay(0);
  const first = h.instances[2].shared[0];
  assert.ok(first.type === "shared.snapshot" && first.reset);
  await h.move(0, 5);
  assert.equal(h.frames.length, reset + 1);
  h.controller.stop();
  assert.equal(h.listeners.size, 0);
});

test("shared: reconnect repeats a reset only until a callback has consumed it", async t => {
  for (const delivered of [false, true]) {
    const h = sharedHarness(); t.after(() => h.controller.stop());
    h.reply(await h.connect(), "snapshot", board(4, 6));
    await delay(0);
    h.context.connection = "reconnecting"; h.controller.connectionChanged();
    h.reply(await h.connect(), "snapshot", board(0, 7));
    await delay(0);
    if (delivered) {
      h.instances.at(-1)!.deliveredResets = 1;
      assert.ok(await h.action());
    }
    h.context.connection = "reconnecting"; h.controller.connectionChanged();
    h.reply(await h.connect(), "snapshot", board(1, 7));
    await delay(0);
    const current = h.instances.at(-1)!.shared[0];
    assert.ok(current.type === "shared.snapshot" && current.reset === !delivered);
  }
});

test("shared: a legacy list hides the client without forgetting an outstanding command", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  const sent = h.move(1);
  h.reply(2, "issued", { epoch: 5, commandId: "hidden" });
  assert.ok((await sent).ok);
  h.config(snapshot(1, "", false));
  h.controller.kick();
  await until(() => !h.listeners.size);
  h.restore();
  const index = h.frames.length;
  h.controller.kick();
  await until(() => h.frames[index]?.kind === "hello");
  h.reply(index, "ready");
  await until(() => h.frames[index + 1]?.kind === "subscribe");
  h.reply(index + 1, "snapshot", board(2));
  await delay(0);
  assert.equal(h.frames.at(-1)?.kind, "outcome");
  assert.equal(h.frames.at(-1)?.commandId, "hidden");
});

test("shared: a delayed command reply settles a concurrent lookup exactly once", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(0));
  await delay(0);
  const sent = h.move(0);
  h.reply(2, "issued", { epoch: 5, commandId: "slow", validForMs: 1000 });
  assert.ok((await sent).ok);
  await h.advance(500);
  assert.equal(h.frames[4].kind, "outcome");
  const result = { personal: { sdkApiVersion: 2, kind: "commandOutcome", channel: "board",
    name: "move", direction: "host->client", schemaVersion: 1, epoch: 5, revision: 0,
    commandId: "slow", status: "rejected", reason: "illegal" } };
  h.reply(3, "rejected", result);
  assert.ok(h.instances[0].shared.some(e => e.type === "shared.outcome" && e.reason === "illegal"));
  h.reply(4, "rejected", result);
  await h.advance(1100);
  assert.equal(h.instances[0].shared.filter(e => e.type === "shared.outcome").length, 1);
  assert.equal(h.listeners.size, 1);
});

test("shared: unknown command keeps its key through a failed lookup until confirmation", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  const { button, mounted, click } = mountButton(h);
  h.reply(await h.connect(), "snapshot", board(0));
  await delay(0);
  const sent = h.move(0);
  h.reply(2, "issued", { epoch: 5, commandId: "pending" });
  assert.ok((await sent).ok);
  h.reply(3, "unknown");
  await h.advance(250);
  h.reply(4, "failed");
  await h.move(0);
  await h.advance(500);
  assert.deepEqual(h.frames.slice(4).map(f => [f.kind, f.commandId]), [["outcome", "pending"], ["outcome", "pending"]]);
  // The Worker restores the button via ui.set before acknowledging shared.outcome.
  const original = h.instances[0].event.bind(h.instances[0]);
  let acknowledge!: () => void;
  const pending = new Promise<void>(resolve => { acknowledge = resolve; });
  h.instances[0].event = async (event, valid) => {
    if (event.type === "shared.outcome" && event.status === "accepted") {
      const reply = await h.dispatches[0]({ sdkApiVersion: 2, operation: "ui.set", requestId: "2",
        payload: { panel: "tools", controls: [{ kind: "button", name: "go", label: "Go", input: "edit" }] } },
        new AbortController().signal);
      assert.ok(reply.ok);
      await pending;
    }
    if (event.type === "ui.action") assert.ok((await h.move(1)).ok);
    return original(event, valid);
  };
  h.reply(5, "accepted", { ...board(1), personal: { sdkApiVersion: 2, kind: "commandOutcome", channel: "board",
    name: "move", direction: "host->client", schemaVersion: 1, epoch: 5, revision: 1,
    commandId: "pending", status: "accepted", payload: 16 } });
  await until(mounted);
  assert.equal(button.disabled, true);
  acknowledge();
  await delay(0);
  assert.equal(button.disabled, false);
  assert.equal(h.instances[0].shared.filter(e => e.type === "shared.outcome" && e.status === "accepted").length, 1);
  assert.equal(h.frames.filter(f => f.kind === "command").length, 1);
  const next = click();
  assert.equal(h.frames[6].kind, "key");
  h.reply(6, "busy");
  await next;
  assert.equal(h.instances[0].state, "ready");
});

test("shared: a lost answer on an open socket is checked before expiry without repeating the command", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(0));
  await delay(0);
  const sent = h.move(0);
  h.reply(2, "issued", { epoch: 5, commandId: "lost", validForMs: 1000 });
  assert.ok((await sent).ok);
  await h.advance(500);
  assert.equal(h.frames[4].kind, "outcome");
  h.reply(4, "busy");
  await h.advance(750);
  assert.equal(h.frames[5].commandId, "lost");
  h.reply(5, "unknown");
  await h.move(0);
  assert.equal(h.frames.length, 6);
  assert.ok(!h.instances[0].shared.some(e => e.type === "shared.outcome" && e.status === "unknown"));
  await h.advance(1000);
  assert.ok(h.instances[0].shared.some(e => e.type === "shared.outcome" && e.status === "unknown"));
  h.controller.stop();
  await h.advance(10_000);
  assert.equal(h.frames.length, 7);
});

test("shared: a refused command send leaves no outcome to reconcile on the next socket", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.replaceSocket({ ...h.socket, send: frame => !("kind" in frame && frame.kind === "command") && h.socket.send(frame) });
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  const sent = h.move(1);
  h.reply(2, "issued", { epoch: 5, commandId: "unsent" });
  assert.equal((await sent).ok, false);
  assert.equal(h.listeners.size, 0);
  h.replaceSocket();
  h.reply(await h.connect(), "snapshot", board(2));
  await h.advance(2600);
  assert.ok(!h.frames.some(frame => frame.kind === "outcome"));
  const retry = h.move(2);
  assert.equal(h.frames.at(-1)?.kind, "key");
  h.reply(h.frames.length - 1, "issued", { epoch: 5, commandId: "new" });
  assert.ok((await retry).ok);
  assert.equal(h.frames.at(-1)?.kind, "command");
});

for (const change of ["token", "revision"]) test(`shared: renewing ${change} during key issuance retires the guest before denial`, async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  const sent = h.move(1);
  assert.equal(h.frames[2].kind, "key");
  if (change === "token") h.proof.token = "renewed";
  else h.revise();
  h.controller.kick();
  await until(() => h.counters.snapshots === 2 && !h.controller.diagnostics().fetchPending);
  h.reply(2, "issued", { epoch: 5, commandId: "obsolete" });
  assert.equal((await sent).ok, false);
  assert.equal(h.instances[0].terminated, 1);
  assert.equal(h.listeners.size, 0);
  const hello = h.frames.length;
  h.controller.kick();
  await until(() => h.frames[hello]?.kind === "hello");
  h.reply(hello, "ready");
  await until(() => h.frames[hello + 1]?.kind === "subscribe");
  h.reply(hello + 1, "snapshot", board(2));
  await delay(0);
  assert.ok(!h.frames.some(frame => frame.kind === "command" || frame.kind === "outcome"));
  const retry = h.move(2);
  assert.equal(h.frames.at(-1)?.kind, "key");
  h.reply(h.frames.length - 1, "issued", { epoch: 5, commandId: "fresh" });
  assert.ok((await retry).ok);
  assert.equal(h.frames.at(-1)?.kind, "command");
});

test("shared: a lost key suspends before the remaining handler budget runs out", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  const sent = h.move(1, 5, ROOM_PLUGIN_LIMITS.workerResponseDeadlineMs + 100);
  await h.advance(99);
  assert.equal(h.listeners.size, 1);
  await h.advance(100);
  assert.equal(h.listeners.size, 0);
  assert.equal((await sent).ok, false);
  h.replaceSocket();
  h.reply(await h.connect(), "snapshot", board(2));
  h.reply(2, "issued", { epoch: 5, commandId: "late" });
  await delay(0);
  assert.equal(h.instances.length, 2);
  assert.ok(!h.frames.some(frame => frame.kind === "command" || frame.kind === "outcome"));
});

for (const failure of ["denied", "timeout"]) test(`shared: hello ${failure} allows renewed admission and reconciliation`, async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.reply(await h.connect(), "snapshot", board(1));
  await delay(0);
  const sent = h.move(1);
  h.reply(2, "issued", { epoch: 5, commandId: "original", validForMs: 20000 });
  assert.ok((await sent).ok);
  h.context.connection = "reconnecting"; h.controller.connectionChanged();
  h.replaceSocket();
  const hello = h.frames.length;
  h.context.connection = "connected"; h.controller.connectionChanged();
  await until(() => h.frames[hello]?.kind === "hello");
  if (failure === "denied") h.reply(hello, failure);
  else await h.advance(ROOM_PLUGIN_LIMITS.bindingLeaseMs);
  await until(() => !h.listeners.size);
  assert.equal(h.instances.length, 1);
  assert.notEqual(h.controller.diagnostics().lastInstanceFailure, "unsupported-version");
  h.replaceSocket();
  h.reply(await h.connect(), "snapshot", board(2));
  await delay(0);
  assert.equal(h.instances.length, 2);
  assert.equal(h.frames.at(-1)?.kind, "outcome");
  assert.equal(h.frames.at(-1)?.commandId, "original");
});

test("shared: old room-state protocol refuses startup before any guest executes", async t => {
  const h = sharedHarness(); t.after(() => h.controller.stop());
  h.controller.start(2);
  await until(() => h.frames.length === 1);
  h.reply(0, "unsupported");
  assert.equal(h.instances.length, 0);
  assert.equal(h.controller.diagnostics().lastInstanceFailure, "unsupported-version");
  assert.equal(h.listeners.size, 0);
});

async function publicHarness() {
  const h = harness();
  const built = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "external.client", version: "1.0.0",
    displayName: "Local", configSchema: artifact.artifact.manifest.configSchema, capabilities: [
      { name: "prices", capability: "data.public.read", version: 1, access: "read", required: true },
      { name: "chart", capability: "view.series", version: 1, access: "write", required: true }
    ] }, "export function init() {} // v1");
  const client = extractRoomPluginV2ClientArtifact(built);
  const target = pricesTarget;
  const { snapshot } = clientFixture();
  const { client: _client, enabled: _enabled, ...identity } = snapshot.bindings[0];
  const grant = (url: string) => parseRoomPluginRuntimeSnapshot(JSON.stringify({ ...snapshot, bindings: [{
    ...identity, available: true, schemaVersion: 2, artifactSha256: built.artifactSha256, ui: ["view.series"],
    clientSha256: client.clientSha256, clientPartSha256: client.clientPartSha256, publicInputs: [{ ...pricesInput, url }]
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

async function delayedKernel(access: LocalAccess, receive: (event: SandboxEvent) => void, ui = false) {
  const wasmMemoryBytes = SANDBOX_LIMITS.wasmInitialMemoryBytes;
  const reply = (data: KernelReply) => worker.onmessage!({ data } as MessageEvent<KernelReply>);
  const success = (id: number, drawn = false) => reply({ version: 1, type: "result", id, result: {
    ...(drawn ? { deliveredSnapshots: 1 } : {}),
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
        receive(command.event);
        acknowledge = () => success(command.id, command.event.type === "shared.snapshot");
      }
    }
  };
  const kernel = new PluginKernelClient(worker, []);
  await kernel.init(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)), "source", {}, 2,
    () => performance.now() + 5000, ui, access);
  return { kernel, acknowledge: () => acknowledge() };
}

for (const rotation of ["none", "before clear", "after clear"]) test(`queued read failure and replacement snapshot, rotation: ${rotation}`, async t => {
  const h = await publicHarness();
  t.after(() => h.controller.stop());
  const { kernel, acknowledge } = await delayedKernel({ pick: true, write: false, publicNames: ["prices"] }, event => {
    if (event.type === "data.public") h.draw(event.stale ? [] : [23]);
  });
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

const scenePin = { manifestSha256: "c".repeat(64), assetSha256: "d".repeat(64) };
function partScene() {
  const part = new Group();
  part.name = "Part";
  const scene = new PluginSceneAdapter(new Group().add(part), [{ id: "part", node: "Part", actions: ["pick"],
    properties: { visibility: "boolean" } }], [], scenePin);
  return { scene, part };
}
function sceneHarness() {
  const { scene, part } = partScene();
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
      scene: { ...scenePin, resources: [{ logicalName: "show", capability: "view.scene", protocolVersion: 1,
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

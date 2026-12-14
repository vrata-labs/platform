import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createMediaLifecycleDiagnostics } from "./media-lifecycle-diagnostics.js";

// Execute the actual composition-root callsites with inert SDK/render dependencies.
// The regular tsc + runtime test path builds and discovers these tests.
const source = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true);
function declaration(name: string): string {
  const node = ast.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name
    || ts.isVariableStatement(statement) && statement.declarationList.declarations.some(item => ts.isIdentifier(item.name) && item.name.text === name));
  assert.ok(node, `missing runtime integration ${name}`);
  return node.getText(ast);
}
function load<T>(name: string, context: Record<string, unknown>, also: string[] = []): T {
  const text = [...also, name].map(declaration).join("\n") + `\nglobalThis.result = ${name};`;
  runInNewContext(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
  return context.result as T;
}
function deferred() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type Room = { connect(...args: unknown[]): Promise<void>; disconnect(): Promise<void> };
type Connection = { create(): Room; connect(room: Room, plan?: unknown): Promise<void>; cleanupFailed(room: Room): Promise<void> };
function fixture(upgrade = false) {
  let now = 10;
  const mediaLifecycle = createMediaLifecycleDiagnostics(true, () => now);
  const connect = deferred(), devices = deferred(), calls: string[] = [];
  const context: Record<string, any> = {
    mediaLifecycle, livekitRoom: null, mediaRoomReady: false, mediaDiagnosticsTransports: [], meetingTools: null,
    Room: class { connect() { calls.push("connect"); return connect.promise; } async disconnect() { calls.push("disconnect"); } },
    faultConfig: {}, roomStateAccessToken: "private-token", shareMockEnabled: false,
    sessionControlBlocked: false, spaceLeaving: false, roomPageSuspended: false,
    debugState: { access: {}, media: {} }, runtimeSessionGate: { assertActive() {} },
    planBaseMedia: async () => ({ livekitUrl: "private-url", token: "private-token" }),
    planVoiceSession() { throw new Error("unused planning callback"); },
    createCoalescedConnection: (options: unknown) => options, createMediaSourceUpgrade: (options: unknown) => options,
    setupAudio() { calls.push("setup"); }, setupMediaTransportDiagnostics() {},
    applyPreferredAudioDevices() { calls.push("devices"); return devices.promise; },
    createUnavailableWebRtcDiagnostics: () => ({}), clearMediaRoomReference() {},
    createFaultError: (_name: string, reason: string) => new Error(reason),
    permitsScreenShare() {}, ensureBaseMediaRoom() {}, roomPermitsScreenShare() {}, installMediaRoom() {},
    ConnectionState: { Connected: "connected", Disconnected: "disconnected" },
    mediaSourceUpgrade: { ownsRoom: (room: Room) => room === context.livekitRoom },
    disconnectMediaRoom() {},
    syncRemoteBrowserLiveKitTracks() { calls.push("browser-reconcile"); },
    syncScreenShareLiveKitTracks() { calls.push("screen-reconcile"); },
    reconcileRemoteAudioTracksWithPresence() { calls.push("audio-reconcile"); },
    refreshWebRtcDiagnostics: async () => {}, startShareButton: {}, canUseScreenShareControl: () => false
  };
  context.cleanupFailedBaseMediaRoom = load("cleanupFailedBaseMediaRoom", context);
  const options = load<Connection>(upgrade ? "mediaSourceUpgrade" : "mediaRoomConnection", context);
  return { context, options, connect, devices, calls, mediaLifecycle, time: (value: number) => { now = value; } };
}

test("actual reentrant install keeps the newest execution summary when the older reconciliation finishes late", () => {
  const f = fixture(), room = f.options.create();
  const install = load<(room: Room) => void>("installMediaRoom", f.context);
  const error = new Error("nested original error");
  let nested = false, insideNested = false;
  f.context.syncRemoteBrowserLiveKitTracks = () => {
    if (!nested) {
      nested = true; insideNested = true; f.time(20);
      assert.throws(() => install(room), actual => actual === error);
      insideNested = false; f.time(30);
    }
  };
  f.context.syncScreenShareLiveKitTracks = () => { if (insideNested) throw error; };
  install(room);
  const snapshot = f.mediaLifecycle.snapshot()!;
  assert.deepEqual(snapshot.generations[0]!.stages.reconcile,
    { execution: 2, status: "failed", startedAtMs: 20, completedAtMs: 20 });
  assert.deepEqual(snapshot.events.filter(event => event.stage === "reconcile").map(event => [event.execution, event.outcome, event.atMs]),
    [[1, "pending", 10], [2, "pending", 20], [2, "failed", 20], [1, "succeeded", 30]]);
});

test("actual attachment branches never repeat attach; a thrown SDK error is preserved", () => {
  for (const remoteBrowser of [false, true]) {
    const f = fixture(), room = f.options.create(); f.context.livekitRoom = room; f.mediaLifecycle.installed(room);
    let attachments = 0;
    const element = {}, error = new Error("private attach error");
    const track = { attach() { attachments++; return element; } };
    const object = { objectId: "secret-object", surfaceId: "secret-surface", state: {} };
    const options = { ...object, remote: true, mediaTrackSid: "secret-track" };
    const entries = new Map();
    Object.assign(f.context, { mediaSurfaceViews: new Map([[object.surfaceId, {}]]), roomMediaObjects: { surfaces: { [object.surfaceId]: {} } },
      screenShareRuntimeByObjectId: entries, remoteBrowserVideoByObjectId: entries,
      moveScreenShareEntryToSurface() {}, moveRemoteBrowserVideoEntryToSurface() {},
      getPublicationTrackSid: () => "secret-track", prepareHiddenVideoElement() {}, document: { body: { appendChild() {} } },
      startHiddenVideoPlayback() {}, createScreenShareVideoTexture() {}, createRemoteBrowserVideoTexture() {}, applySurfaceTexture() {},
      registerScreenShareEntry(entry: unknown) { entries.set(object.objectId, entry); }, remoteScreenShareTrackCount: () => entries.size,
      reconcileMediaRoomIdleDisconnect() {}, startRemoteBrowserExternalVideoFrameDiagnostics() {}, currentRemoteBrowserObject() {},
      createRemoteBrowserExternalVideoDebugSnapshot: () => ({}) });
    f.context.debugState.screenShare = {}; f.context.debugState.remoteBrowser = {};
    const attach = load<(...args: any[]) => void>(remoteBrowser ? "attachRemoteBrowserVideoTrack" : "attachVideoTrack", f.context);
    const args = remoteBrowser ? [track, object, {}] : [track, options];
    attach(...args); attach(...args);
    assert.equal(attachments, 1);
    assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "reused");
    entries.clear(); track.attach = () => { attachments++; throw error; };
    assert.throws(() => attach(...args), actual => actual === error);
    assert.equal(attachments, 2);
    assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "threw");
    f.context.mediaSurfaceViews.clear(); attach(...args);
    assert.equal(attachments, 2);
    assert.equal(f.mediaLifecycle.snapshot()!.events.at(-1)!.reason, "missing-surface");
    assert.doesNotMatch(JSON.stringify(f.mediaLifecycle.snapshot()), /secret-|private attach error/);
  }
});

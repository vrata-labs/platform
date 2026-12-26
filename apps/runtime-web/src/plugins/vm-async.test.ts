import test, { before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TestQuickJSWASMModule } from "quickjs-emscripten-core";
import { createPluginQuickJS } from "./quickjs-module.js";
import { PluginVm, type VmTurn } from "./vm.js";

let module: TestQuickJSWASMModule;
before(async () => {
  const bytes = await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")));
  module = new TestQuickJSWASMModule(await createPluginQuickJS(await WebAssembly.compile(Uint8Array.from(bytes))));
});
const answer = (id: string, error?: string) => JSON.stringify([{ sdkApiVersion: 1, requestId: id,
  ...(error ? { ok: false, error } : { ok: true, result: null }) }]);
function statusText(turn: VmTurn): string {
  const request = turn.requests[0]; assert.ok(request?.operation === "status.set"); return request.payload.text;
}

test("chess: rapid illegal moves leave room for both positions and a subsequent command", async () => {
  const source = await readFile(new URL("../../../../packages/room-plugin-sdk/examples/chess/client.js", import.meta.url), "utf8");
  let now = 0;
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => now });
  const frame = { channel: "board", version: { epoch: 5, revision: 0 } };
  const emit = (event: object) => {
    const turn = vm.event(JSON.stringify({ sdkApiVersion: 2, ...event }));
    if (!turn.requests.length) { assert.equal(turn.lifecycle, "fulfilled"); return; }
    assert.equal(turn.requests.length, 1);
    const request = turn.requests[0];
    assert.equal(vm.respond(answer(request.requestId)).lifecycle, "fulfilled");
    return request.operation;
  };
  const click = (name: string) => emit({ type: "ui.action", panel: "boardView", name, input: "moves", token: "1", value: null });
  const snapshot = (revision: number) => emit({ ...frame, type: "shared.snapshot", reset: false,
    version: { epoch: 5, revision }, view: `Position ${revision}` });
  try {
    vm.init(source, {}, 2, performance.timeOrigin + 5000, true, { pick: false, write: false, shared: [{ name: "board", commands: ["move"] }] });
    assert.equal(snapshot(0), "ui.set");
    let sent = 0;
    for (let i = 0; i < 5; i++) {
      now = 50 + 170 * i;
      if (!click("g2g5")) continue;
      sent++;
      now += 100;
      assert.equal(emit({ ...frame, type: "shared.outcome", name: "move", status: "rejected", reason: "illegal", value: null }), "ui.set");
    }
    assert.ok(sent > 0 && sent < 5);
    assert.equal(snapshot(1), "ui.set");
    now = 1100;
    assert.equal(click("d8h4"), "shared.send");
    assert.equal(snapshot(2), "ui.set");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: a read-only guest keeps the board handler after a denied subscription and a failed replay", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let shown;
      export function init({sdk}) {
        if ("send" in sdk.shared) throw Error();
        sdk.shared.onSnapshot("board", snapshot => { shown = snapshot.version.revision; });
        let denied;
        try { sdk.shared.onSnapshot("score", () => {}); }
        catch (error) { denied = error; }
        if (denied !== "capability-denied") throw Error();
      }
      export function onEvent(event, {sdk}) {
        if (event.type !== "shared.conflict" || event.version.revision !== shown) throw Error();
        if (shown === 17) {
          try { sdk.shared.onSnapshot("board", () => { throw "retry"; }); }
          catch (error) { if (error === "retry") return; }
          throw Error();
        }
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: false, write: false, shared: [{ name: "board", commands: [] }] });
    const frame = { sdkApiVersion: 2, channel: "board", version: { epoch: 5, revision: 17 } };
    vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: false, view: 12 }));
    const failedReplay = vm.event(JSON.stringify({ ...frame, type: "shared.conflict" }));
    assert.equal(failedReplay.lifecycle, "fulfilled");
    assert.equal(failedReplay.deliveredSnapshots, undefined);
    const next = { ...frame, version: { epoch: 5, revision: 18 } };
    vm.event(JSON.stringify({ ...next, type: "shared.snapshot", reset: false, view: 13 }));
    assert.equal(vm.event(JSON.stringify({ ...next, type: "shared.conflict" })).lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: late subscriptions replay the latest version and consume a reset once", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let draws = 0;
      export function onEvent(event, {sdk}) {
        if (!draws) {
          try { sdk.shared.onSnapshot("board", () => { throw "retry"; }); }
          catch (error) { if (error !== "retry") throw error; }
        }
        function draw(frame) {
          if (frame.view.n !== 1 || frame.version.revision !== 1 || frame.reset !== (draws === 0)) throw Error();
          frame.view.n = -1;
          draws++;
          if (draws < 3) sdk.shared.onSnapshot("board", draw);
        }
        const off = sdk.shared.onSnapshot("board", draw);
        off();
        if (draws !== event.version.revision + 3) throw Error();
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: false, write: false, shared: [{ name: "board", commands: [] }] });
    const frame = { sdkApiVersion: 2, channel: "board" };
    const draw = (revision: number, reset: boolean) => vm.event(JSON.stringify({ ...frame, type: "shared.snapshot",
      version: { epoch: 7, revision }, reset, view: { n: revision } }));
    const listen = (revision: number) => vm.event(JSON.stringify({ ...frame, type: "shared.conflict", version: { epoch: 7, revision } }));
    assert.equal(draw(0, true).deliveredResets, undefined);
    draw(1, false);
    assert.equal(listen(0).deliveredResets, 1);
    assert.equal(listen(1).deliveredResets, undefined);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: a nested registration of the same callback survives a failed replay and an older unsubscribe", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let draws = 0;
      export function onEvent(event, {sdk}) {
        function draw(frame) {
          if (++draws === 1) {
            sdk.shared.onSnapshot("board", draw);
            throw "retry";
          }
          if (frame.reset !== (draws === 3)) throw Error();
          if (draws === 3) {
            const off = sdk.shared.onSnapshot("board", draw);
            sdk.shared.onSnapshot("board", draw);
            off();
          }
        }
        try { sdk.shared.onSnapshot("board", draw); }
        catch (error) { if (error !== "retry") throw error; }
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: false, write: false, shared: [{ name: "board", commands: [] }] });
    const frame = { sdkApiVersion: 2, channel: "board", version: { epoch: 7, revision: 0 } };
    vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: true, view: 1 }));
    assert.equal(vm.event(JSON.stringify({ ...frame, type: "shared.conflict" })).deliveredResets, undefined);
    assert.equal(vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: false, view: 2,
      version: { epoch: 7, revision: 1 } })).deliveredResets, 1);
    assert.equal(vm.event(JSON.stringify({ ...frame, type: "shared.snapshot", reset: false, view: 3,
      version: { epoch: 7, revision: 2 } })).deliveredSnapshots, 1);
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("shared: QuickJS keeps the selected snapshot version and releases the drawing callback", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let selected, unsubscribe, draws = 0;
      export function init({sdk}) {
        unsubscribe = sdk.shared.onSnapshot("board", snapshot => {
          if (!Object.isFrozen(snapshot.version)) throw Error();
          if (++draws === 1) selected = snapshot.version;
          if (draws === 2) unsubscribe();
        });
      }
      export async function onEvent(event, {sdk}) {
        if (event.type === "scene.pick") {
          if (draws !== 2) throw Error();
          let refused = false;
          try { await sdk.shared.send("board", "move", 42, {...selected}); }
          catch { refused = true; }
          if (!refused) throw Error();
          let denied;
          try { await sdk.shared.send("board", "reset", 0, selected); }
          catch (error) { denied = error; }
          if (denied !== "capability-denied") throw Error();
          await sdk.shared.send("board", "move", 42, selected);
        }
      }`, {}, 2, performance.timeOrigin + 1000, false, { pick: true, write: false, shared: [{ name: "board", commands: ["move"] }] });
    for (const revision of [2, 3, 4]) vm.event(JSON.stringify({ sdkApiVersion: 2, type: "shared.snapshot", channel: "board",
      version: { epoch: 5, revision }, reset: false, view: 12 }));
    const turn = vm.event(JSON.stringify({ sdkApiVersion: 2, type: "scene.pick", input: "tile" }));
    assert.equal(turn.requests.length, 1);
    const request = turn.requests[0];
    assert.ok(request.operation === "shared.send");
    assert.equal(request.payload.name, "move");
    assert.equal(request.payload.version.revision, 2);
    assert.equal(request.payload.version.epoch, 5);
    assert.equal(vm.respond(answer(request.requestId)).lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("real async init waits for broker acknowledgement and resumes a separately bounded turn", () => {
  const vm = new PluginVm(module, { approvedCapabilities: ["status.set"], clock: () => 0 });
  try {
    const first = vm.init("export async function init(c) { await c.sdk.status.set('first'); await c.sdk.status.set('second'); }");
    assert.equal(first.lifecycle, "pending"); assert.equal(statusText(first), "first");
    const second = vm.respond(answer(first.requests[0].requestId));
    assert.equal(second.lifecycle, "pending"); assert.equal(statusText(second), "second");
    assert.notEqual(second.requests[0].requestId, first.requests[0].requestId);
    const complete = vm.respond(answer(second.requests[0].requestId));
    assert.equal(complete.lifecycle, "fulfilled"); assert.deepEqual(complete.requests, []);
    assert.equal(vm.dispose().lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

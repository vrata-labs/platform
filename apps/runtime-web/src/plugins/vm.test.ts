import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { TestQuickJSWASMModule } from "quickjs-emscripten-core";
import { createPluginQuickJS } from "./quickjs-module.js";
import { StatusAcknowledgingPluginVm as PluginVm } from "./vm-test-helper.js";
import { PROBE_FIXTURES } from "./probe-fixtures.js";

let module: TestQuickJSWASMModule;
let compiledWasm: WebAssembly.Module;
const approvedCapabilities = ["status.set"] as const;
before(async () => {
  const binary = await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")));
  compiledWasm = await WebAssembly.compile(Uint8Array.from(binary));
  module = new TestQuickJSWASMModule(await createPluginQuickJS(compiledWasm));
});
const ready = JSON.stringify({ sdkApiVersion: 1, type: "room.ready", snapshot: { ownParticipantAlias: "own-alias", arrivalAllowed: false, seats: [] } });

test("QuickJS refuses a v2 module before top-level evaluation when delivery outlives the grant", () => {
  for (const deadline of [undefined, NaN, Infinity, performance.timeOrigin + 5000, performance.timeOrigin + 5001]) {
    const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 5001 });
    try { assert.throws(() => vm.init("throw 1;", {}, 2, deadline), { code: "lease_expired" }); }
    finally { vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("QuickJS stops v2 at the grant boundary after evaluation and during init", () => {
  for (const stage of ["evaluation", "init"]) {
    let now = 0;
    const context = module.newContext();
    const evaluate = context.evalCode.bind(context);
    const call = context.callFunction.bind(context);
    let invoked = false;
    context.evalCode = (...args) => {
      const result = evaluate(...args);
      if (args[1] === "room-plugin.mjs" && stage === "evaluation") now = 5;
      return result;
    };
    context.callFunction = (fn, self, ...args) => {
      const handles = Array.isArray(args[0]) ? args[0] : args.flat().filter(value => value !== undefined);
      const result = call(fn, self, handles);
      if (handles.length === 2 && context.getString(handles[0]) === "init") { invoked = true; now = 5; }
      return result;
    };
    const vm = new PluginVm({ newContext: () => context, getWasmMemory: () => module.getWasmMemory() },
      { approvedCapabilities: [], clock: () => now });
    try {
      assert.throws(() => vm.init("export function init() {}", {}, 2, performance.timeOrigin + 5), { code: "lease_expired" });
      assert.equal(invoked, stage === "init");
    } finally { vm.close(); module.assertNoMemoryAllocated(); }
  }
});

test("v2 lifecycle receives only local configuration and connection, without v1 operations", () => {
  const vm = new PluginVm(module, { approvedCapabilities: [], clock: () => 0 });
  try {
    vm.init(`
      let step = 0;
      export function init(c) {
        if (c.sdkApiVersion !== 2 || c.config.local !== true || Object.keys(c.sdk).length || !Object.isFrozen(c.sdk)) throw 1;
        step++;
      }
      export function onEvent(e, c) {
        if (step !== 1 || e.sdkApiVersion !== 2 || e.state !== "connected" || c.sdk.seating) throw 2;
        step++;
      }
      export function dispose() { if (step !== 2) throw 3; }
    `, { local: true }, 2, performance.timeOrigin + 5000);
    vm.event(JSON.stringify({ sdkApiVersion: 1, type: "room.connection", state: "connected" }));
    assert.equal(vm.dispose().lifecycle, "fulfilled");
  } finally { vm.close(); module.assertNoMemoryAllocated(); }
});

test("two independent VM instances and ambient globals do not share authority", () => {
  const companion = new PluginVm(module, { approvedCapabilities, clock: () => 0 });
  const hostile = new PluginVm(module, { approvedCapabilities, clock: () => 0 });
  try {
    companion.init(PROBE_FIXTURES.healthy);
    assert.deepEqual({ ...hostile.init(PROBE_FIXTURES.globals).requests[0]?.payload }, { text: "VM globals and network unavailable" });
    hostile.close();
    assert.deepEqual({ ...companion.event(ready).requests[0]?.payload }, { text: "Welcome" });
  } finally { companion.close(); hostile.close(); module.assertNoMemoryAllocated(); }
});

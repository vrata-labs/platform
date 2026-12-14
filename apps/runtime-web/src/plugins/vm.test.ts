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

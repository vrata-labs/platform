import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { TestQuickJSWASMModule } from "quickjs-emscripten-core";
import { createPluginQuickJS } from "./quickjs-module.js";
import { StatusAcknowledgingPluginVm as PluginVm } from "./vm-test-helper.js";

let compiled: WebAssembly.Module;
before(async () => {
  compiled = await WebAssembly.compile(Uint8Array.from(await readFile(new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm")))));
});

test("trusted prepare status approval never transfers to a guest with empty approvals", async () => {
  const module = new TestQuickJSWASMModule(await createPluginQuickJS(compiled));
  PluginVm.warmup(module); module.assertNoMemoryAllocated();
  const guest = new PluginVm(module, { approvedCapabilities: [] });
  try {
    const turn = guest.init(`export async function init(context) {
      try { await context.sdk.status.set("MUST NOT COMMIT"); throw new Error("approval leaked"); }
      catch (error) { if (error !== "capability-denied") throw error; }
    }`);
    assert.deepEqual(turn.requests, []);
    guest.dispose();
  } finally { guest.close(); module.assertNoMemoryAllocated(); }
});

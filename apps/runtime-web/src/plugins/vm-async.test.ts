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

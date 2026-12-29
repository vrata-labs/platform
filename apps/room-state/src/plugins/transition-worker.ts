import { parentPort } from "node:worker_threads";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ROOM_PLUGIN_LIMITS as limits } from "@vrata/room-plugin-sdk";
import { DefaultIntrinsics, newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

const lock = JSON.parse(await readFile(new URL("../../../../infra/docker/plugin-runtime.lock.json", import.meta.url), "utf8"));
async function verifiedInput(specifier: string, digest: string) {
  const data = await readFile(new URL(import.meta.resolve(specifier)));
  if (createHash("sha256").update(data).digest("hex") !== digest) throw new Error("plugin_runtime_input_digest_mismatch");
  return data;
}

const [bytes] = await Promise.all([
  verifiedInput("@jitl/quickjs-wasmfile-release-sync/wasm", lock.server.wasm),
  verifiedInput("@jitl/quickjs-wasmfile-release-sync/emscripten-module", lock.server.loader),
  verifiedInput("@jitl/quickjs-wasmfile-release-sync/ffi", lock.inputs.ffi)
]);
const { QuickJSFFI } = await import("@jitl/quickjs-wasmfile-release-sync/ffi");
const { default: moduleLoader } = await import("@jitl/quickjs-wasmfile-release-sync/emscripten-module");

// Each worker owns a single WASM instance. The pinned release needs 16 MiB at startup.
const memory = new WebAssembly.Memory({ initial: 256, maximum: limits.wasmMaxMemoryBytes / 65536 });
const module = await newQuickJSWASMModuleFromVariant(newVariant({
  type: "sync" as const, importFFI: async () => QuickJSFFI, importModuleLoader: async () => moduleLoader
}, { wasmMemory: memory, wasmBinary: Uint8Array.from(bytes).buffer }));
if (module.getWasmMemory() !== memory) throw new Error("invalid_wasm_memory");
const options = { intrinsics: { ...DefaultIntrinsics, Date: false, Proxy: false } };
const vm = module.newContext(options);
vm.runtime.setMemoryLimit(limits.vmHeapBytes);
vm.runtime.setMaxStackSize(limits.vmStackBytes);

// Capture primitives before evaluating the module. Never invoke toJSON, getters or
// guest error formatters. JSON.stringify alone silently changes NaN and missing fields.
const bootstrapSource = `(() => {
  "use strict";
  delete Math.random;
  for (const key of ["Date", "performance", "Atomics", "SharedArrayBuffer", "WeakRef", "FinalizationRegistry"])
    delete globalThis[key];
  const { getPrototypeOf, getOwnPropertyDescriptor, hasOwn, prototype } = Object;
  const { parse, stringify } = JSON;
  const { isArray, prototype: arrayPrototype } = Array;
  const { ownKeys } = Reflect;
  const { isFinite } = Number;
  let text = "";
  function encode(value, depth) {
    if (depth > ${limits.dataDepth} || text.length > ${limits.messageBytes}) throw null;
    if (value === null || typeof value === "string" || typeof value === "boolean" || isFinite(value)) {
      text += stringify(value);
      return;
    }
    if (typeof value !== "object") throw null;
    const array = isArray(value);
    const proto = getPrototypeOf(value);
    if (array ? proto !== arrayPrototype : proto !== prototype && proto !== null) throw null;
    const keys = ownKeys(value);
    const count = array ? value.length : keys.length;
    if (array && keys.length !== count + 1) throw null;
    text += array ? "[" : "{";
    for (let i = 0; i < count; i++) {
      const key = keys[i];
      if (typeof key !== "string" || (array && key !== "" + i)) throw null;
      const field = getOwnPropertyDescriptor(value, key);
      if (!field.enumerable || !hasOwn(field, "value")) throw null;
      if (i) text += ",";
      if (!array) text += stringify(key) + ":";
      encode(field.value, depth + 1);
    }
    text += array ? "]" : "}";
  }
  return (exports, input) => {
    const { kind, state, command, context } = parse(input);
    const result = kind === "init" ? exports.init(context) : exports.decide(state, command, context);
    encode(result, 0);
    if (text.length > ${limits.messageBytes}) throw null;
    return text;
  };
})()`;

function prepare() {
  const bootstrap = vm.evalCode(bootstrapSource, "transition.js", { type: "global" });
  if (bootstrap.error) throw new Error("bootstrap_failed");
  return bootstrap.value;
}

function run(source: string, input: string) {
  const evaluated = vm.evalCode(source, "room.mjs", { type: "module" });
  if (evaluated.error) return null;
  const namespace = vm.getPromiseState(evaluated.value);
  if (namespace.type !== "fulfilled" || vm.runtime.hasPendingJob()) return null;
  const output = vm.callFunction(invoke, vm.undefined, namespace.value, vm.newString(input));
  if (output.error || vm.runtime.hasPendingJob() || vm.typeof(output.value) !== "string") return null;
  return vm.getString(output.value);
}

// The parent terminates this entire isolate on every outcome, including a stalled WASM call.
const port = parentPort!;
const invoke = prepare();
port.once("message", ({ source, input }) => {
  // Charge guest execution separately from thread scheduling and message delivery.
  const deadline = performance.now() + limits.handlerBudgetMs;
  vm.runtime.setInterruptHandler(() => performance.now() >= deadline);
  let value = null;
  try { value = run(source, input); }
  catch { /* Do not transfer exception details across the boundary. */ }
  port.postMessage(performance.now() >= deadline ? { timeout: true } : value);
});
port.postMessage("ready");

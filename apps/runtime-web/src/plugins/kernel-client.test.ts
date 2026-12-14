import test from "node:test";
import assert from "node:assert/strict";
import { PluginKernelClient, type KernelWorker } from "./kernel-client.js";
import type { KernelCommand, KernelReply } from "./kernel-protocol.js";
import { SANDBOX_LIMITS } from "./limits.js";

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const stats = () => ({ requests: [], executionMs: 1, jobs: 0, wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes,
  lifecycle: "fulfilled" as const, maxTurnExecutionMs: 1, turnCount: 1, requestCount: 0 });
class WorkerDouble implements KernelWorker {
  onmessage: KernelWorker["onmessage"] = null; onerror: KernelWorker["onerror"] = null; onmessageerror: KernelWorker["onmessageerror"] = null;
  commands: KernelCommand[] = []; terminated = 0;
  postMessage(command: KernelCommand) { this.commands.push(command); }
  terminate() { this.terminated++; }
  reply(message: KernelReply) { this.onmessage?.({ data: message } as MessageEvent<KernelReply>); }
  id() { const command = this.commands.at(-1)!; assert.ok("id" in command); return command.id; }
  prepared() { this.reply({ version: 1, type: "prepared", id: this.id(), wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes,
    startupTiming: { moduleAgeMs: 2, prepareMs: 3 } }); }
  success() { this.reply({ version: 1, type: "result", id: this.id(), result: stats() }); }
  close() { this.reply({ version: 1, type: "closed" }); }
  requests(id: number, requestId = "1") { this.reply({ version: 1, type: "requests", actionId: id, batchId: 1,
    requestsJson: JSON.stringify([{ sdkApiVersion: 1, requestId, operation: "status.set", payload: { text: "literal" } }]) }); }
}

test("broker failure aborts other native batch work and no token/binding metadata crosses the channel", async () => {
  const worker = new WorkerDouble(); let signal!: AbortSignal;
  const client = new PluginKernelClient(worker, ["status.set"], undefined, { dispatch: (request, cancellation) => {
    if (request.requestId === "1") { signal = cancellation; return new Promise(() => {}); }
    throw new Error("private-native-token-and-error");
  } });
  const boot = client.init(module, "source"); const failed = assert.rejects(boot, { code: "host_error" });
  worker.prepared(); await flush(); const id = worker.id();
  worker.reply({ version: 1, type: "requests", actionId: id, batchId: 1, requestsJson: JSON.stringify([1, 2].map(value => ({
    sdkApiVersion: 1, requestId: String(value), operation: "status.set", payload: { text: "plain" }
  }))) });
  await failed; assert.equal(signal.aborted, true);
  const bytes = JSON.stringify(worker.commands); assert.equal(bytes.includes("private-native-token"), false); assert.equal(bytes.includes("bindingId"), false);
  worker.close();
});

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

// Run in the disposable container's writable layer, with the same ESM resolution as the Worker.
const probe = `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { runTransition } from "./transition.js";

const module = Buffer.from(\`
  export function decide(state, command) {
    const next = state + command.payload;
    return { status: "accepted", state: next, publicView: next };
  }
\`);
const roomSha256 = createHash("sha256").update(module).digest("hex");
const number = { type: "number", minimum: 0, maximum: 100 };
const host = {
  tenantId: "test", roomInstance: "room", module,
  binding: { bindingId: "binding", generation: 1, config: {}, roomSha256 },
  manifest: {
    schemaVersion: 2, sdkApiVersion: 2, id: "counter", version: "1.0.0", displayName: "Counter",
    configSchema: {}, clientSha256: "0".repeat(64), roomSha256,
    channels: [{
      owner: "room", name: "counter", stateVersion: 1,
      commands: [{ name: "add", schemaVersion: 1, payloadSchema: number, outcomeSchema: number }],
      publicSnapshot: { schemaVersion: 1, schema: number }
    }]
  }
};
const request = {
  kind: "decide", state: 5, participantId: "alice", channel: "counter", hostTimeMs: 42,
  command: {
    sdkApiVersion: 2, kind: "command", direction: "host->room", channel: "counter", name: "add",
    schemaVersion: 1, commandId: "a", expectedRevision: 0, payload: 3
  }
};
assert.deepEqual({ ...await runTransition(host, request) }, { status: "accepted", state: 8, publicView: 8 });
console.log("room-state: isolated transition accepted");

// A custom section changes the digest without breaking compilation or guest semantics.
const path = new URL(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"));
const changed = Buffer.concat([await readFile(path), Buffer.from([0, 2, 1, 120])]);
assert.ok(WebAssembly.validate(changed));
await writeFile(path, changed);
let failure;
process.once("worker", worker => worker.once("error", error => { failure = error.message; }));
await assert.rejects(runTransition(host, request), { message: "worker_error" });
assert.equal(failure, "plugin_runtime_input_digest_mismatch");
console.log("room-state: modified WASM rejected");
`;

const name = `vrata-plugin-check-${randomUUID()}`;
const image = `vrata-room-state:${name}`;
let active;
function recordSignal(signal) {
  process.exitCode ??= signal === "SIGINT" ? 130 : 143;
}
function interrupt(signal) {
  recordSignal(signal);
  const child = active;
  if (!child) return;
  child.kill(signal);
  // docker run can proxy the signal to the container and keep waiting.
  // Leave time for cleanup within the runner's one-second grace period.
  setTimeout(() => child.kill("SIGKILL"), 150).unref();
}
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);

async function docker(args, input) {
  const child = spawn("docker", args, {
    cwd: new URL("../", import.meta.url), stdio: ["pipe", "inherit", "inherit"]
  });
  active = child;
  let inputError;
  child.stdin.on("error", error => { inputError = error; });
  child.stdin.end(input);
  try {
    const [code, signal] = await once(child, "close");
    // A group signal can reach Docker before Node runs its own handler.
    if (signal === "SIGTERM" || signal === "SIGINT") recordSignal(signal);
    if (process.exitCode) return;
    if (code !== 0) throw new Error(`docker ${args[0]} failed: ${signal ?? code}`);
    if (inputError) throw inputError;
  } finally {
    active = undefined;
  }
}

try {
  await docker(["build", "-f", "apps/room-state/Dockerfile", "-t", image, "."]);
  if (!process.exitCode) await docker(["run", "--rm", "--name", name, "--network=none", "--no-healthcheck", "-i",
    "-w", "/app/apps/room-state/dist/plugins", image, "node", "--input-type=module", "-"], probe);
} finally {
  // The runner may kill this entire group while docker rm is still in progress.
  const script = fileURLToPath(new URL("./cleanup-plugin-image.mjs", import.meta.url));
  const cleanup = spawn(process.execPath, [script, name], { detached: true, stdio: ["ignore", "ignore", "inherit"] });
  const [code, signal] = await once(cleanup, "close");
  if (code !== 0) throw new Error(`plugin image cleanup failed: ${signal ?? code}`);
}

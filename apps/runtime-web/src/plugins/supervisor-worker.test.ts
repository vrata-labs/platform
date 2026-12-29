import test from "node:test";
import assert from "node:assert/strict";
import type { KernelCommand, KernelReply } from "./kernel-protocol.js";
import type { WorkerCommand, WorkerReply } from "./protocol.js";
import { SANDBOX_LIMITS } from "./limits.js";

const wasm = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
let fixtureSequence = 0;
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const turn = (pending = false) => JSON.stringify({ requests: pending ? [{ sdkApiVersion: 1, requestId: "1", operation: "status.set", payload: { text: "owned" } }] : [],
  executionMs: 1, jobs: 0, wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes, lifecycle: pending ? "pending" : "fulfilled" });

async function fixture(mode: "dispose-request" | "pending-init" | "no-hello") {
  const scope = globalThis as unknown as { onmessage?: (event: MessageEvent<KernelCommand>) => void; postMessage?: (reply: KernelReply) => void; close?: () => void; Worker?: unknown };
  const previous = new Map(["onmessage", "postMessage", "close", "Worker"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const guests: GuestDouble[] = [], replies: Array<{ reply: KernelReply; guestStopped: boolean }> = [];
  let closes = 0;
  class GuestDouble {
    events: number[] = [];
    holdPanel = false;
    onmessage: ((event: MessageEvent<WorkerReply>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null; onmessageerror = null; terminated = 0;
    constructor() { guests.push(this); if (mode !== "no-hello") queueMicrotask(() => this.reply({ version: 1, type: "hello", moduleAgeMs: 1 })); }
    reply(reply: WorkerReply) { this.onmessage?.({ data: reply } as MessageEvent<WorkerReply>); }
    postMessage(command: WorkerCommand) {
      if (command.type === "event") {
        this.events.push(command.id);
        if (this.holdPanel) {
          if (this.events.length === 1) this.reply({ version: 1, type: "result", id: command.id, ok: true,
            turnJson: JSON.stringify({ ...JSON.parse(turn(true)), requests: [{ sdkApiVersion: 2, requestId: "1",
              operation: "ui.set", payload: { panel: "panel", controls: [{ kind: "text", name: "speed", label: "Fast" }] } }] }) });
          return;
        }
      }
      queueMicrotask(() => {
        if (command.type === "init" && command.sdkApiVersion === 2) this.reply({ version: 1, type: "start-confirmed", id: command.id });
        if (command.type === "prepare") this.reply({ version: 1, type: "prepared", id: command.id, wasmMemoryBytes: SANDBOX_LIMITS.wasmInitialMemoryBytes, prepareMs: 2 });
        else this.reply({ version: 1, type: "result", id: command.id, ok: true,
          turnJson: turn(command.type === "init" && mode === "pending-init" || command.type === "dispose" && mode === "dispose-request") });
      });
    }
    terminate() { this.terminated++; }
  }
  scope.Worker = GuestDouble;
  scope.postMessage = reply => replies.push({ reply, guestStopped: Boolean(guests[0]?.terminated) });
  scope.close = () => { closes++; };
  try { await import(`./supervisor-worker.js?owned-test=${mode}-${++fixtureSequence}`); }
  catch (error) { restore(); throw error; }
  function restore() {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  }
  return { guests, replies, closes: () => closes, restore,
    send(command: KernelCommand) { scope.onmessage!({ data: command } as MessageEvent<KernelCommand>); } };
}

test("guest boot failure closes the owned child before its ACK and ignores a late host response", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture("no-hello");
  try {
    f.send({ version: 1, type: "prepare", id: 1, wasm, approvedCapabilities: [] }); await flush();
    t.mock.timers.tick(SANDBOX_LIMITS.workerModuleLoadDeadlineMs); await flush();
    const failure = f.replies.find(row => row.reply.type === "failed")!.reply;
    assert.ok(failure.type === "failed" && failure.channel === "sandbox"); assert.equal(failure.failure, "worker_boot_timeout");
    assert.equal(f.replies.at(-1)?.guestStopped, true); assert.equal(f.closes(), 1);
    const count = f.replies.length;
    f.send({ version: 1, type: "respond", actionId: 1, batchId: 1, responsesJson: "[]" }); await flush(); assert.equal(f.replies.length, count);
  } finally { f.send({ version: 1, type: "terminate" }); await flush(); f.restore(); }
});

test("an idle guest error is reported unsolicited and closes only the owned kernel", async () => {
  const f = await fixture("dispose-request");
  try {
    f.send({ version: 1, type: "prepare", id: 1, wasm, approvedCapabilities: [] }); await flush();
    f.send({ version: 1, type: "init", sdkApiVersion: 1, id: 2, source: "owned-source", config: {} }); await flush();
    f.guests[0].onerror!({ preventDefault() {} } as ErrorEvent); await flush();
    const failure = f.replies.find(row => row.reply.type === "failed")!.reply;
    assert.ok(failure.type === "failed" && failure.channel === "sandbox"); assert.equal(failure.id, null); assert.equal(failure.failure, "worker_error");
    assert.equal(f.replies.at(-1)?.reply.type, "closed"); assert.equal(f.closes(), 1); assert.ok(f.guests[0].terminated);
  } finally { f.send({ version: 1, type: "terminate" }); await flush(); f.restore(); }
});

test("the kernel waits for the remaining snapshot budget before entering the guest", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const f = await fixture("dispose-request");
  try {
    f.send({ version: 1, type: "prepare", id: 1, wasm, approvedCapabilities: [] }); await flush();
    f.send({ version: 1, type: "init", sdkApiVersion: 2, id: 2, source: "owned-source", config: {},
      startDeadlineMs: performance.timeOrigin + now + 5000,
      scene: { pick: false, write: true, shared: [{ name: "drive", commands: [] }] } });
    await flush();
    f.send({ version: 1, type: "event", id: 3,
      window: { notBeforeMs: performance.timeOrigin + now + SANDBOX_LIMITS.workerResponseDeadlineMs / 2 + 20, keep: 0, panelReplay: true },
      event: { sdkApiVersion: 2, type: "shared.snapshot", channel: "drive", version: { epoch: 1, revision: 1 },
        view: {}, reset: false } });
    await flush();
    // Transport can finish before the replay. The guest still receives
    // one event at a time and the replay result must precede its successor.
    f.send({ version: 1, type: "event", id: 4, window: { notBeforeMs: performance.timeOrigin + now, keep: 0 },
      event: { sdkApiVersion: 2, type: "shared.snapshot", channel: "drive", version: { epoch: 1, revision: 2 },
        view: {}, reset: false } });
    now += 19;
    t.mock.timers.tick(20); await flush();
    assert.deepEqual(f.replies.map(row => row.reply.type), ["prepared", "result"]);
    now++;
    t.mock.timers.tick(1); await flush();
    assert.deepEqual(f.replies.map(({ reply }) => reply.type === "result" ? reply.id : reply.type), ["prepared", 2, 3, 4]);
  } finally { f.send({ version: 1, type: "terminate" }); await flush(); f.restore(); }
});

test("the inner Worker receives a snapshot while the replay still awaits ui.set", async () => {
  const f = await fixture("dispose-request");
  try {
    f.send({ version: 1, type: "prepare", id: 1, wasm, approvedCapabilities: [] }); await flush();
    f.send({ version: 1, type: "init", sdkApiVersion: 2, id: 2, source: "owned-source", config: {}, ui: true,
      startDeadlineMs: performance.timeOrigin + performance.now() + 5000,
      scene: { pick: false, write: true, shared: [{ name: "drive", commands: [] }] } });
    await flush();
    const guest = f.guests[0];
    guest.holdPanel = true;
    const send = (id: number) => f.send({ version: 1, type: "event", id,
      window: { notBeforeMs: performance.timeOrigin, keep: 0, panelReplay: id === 3 },
      event: { sdkApiVersion: 2, type: "shared.snapshot", channel: "drive", version: { epoch: 1, revision: id },
        view: {}, reset: false } });
    send(3); await flush();
    const batch = f.replies.at(-1)!.reply;
    assert.ok(batch.type === "requests");
    send(4); await flush();
    assert.equal(guest.events.length, 2);
    assert.equal(f.replies.at(-1)!.reply, batch);
    f.send({ version: 1, type: "respond", actionId: batch.actionId, batchId: batch.batchId,
      responsesJson: JSON.stringify([{ sdkApiVersion: 1, requestId: "1", ok: true, result: null }]) });
    await flush();
    guest.reply({ version: 1, type: "result", id: guest.events[1], ok: true, turnJson: turn() });
    await flush();
    assert.equal(guest.events.length, 2);
    assert.deepEqual(f.replies.map(({ reply }) => reply.type === "result" ? reply.id : reply.type), ["prepared", 2, "requests", 3, 4]);
  } finally { f.send({ version: 1, type: "terminate" }); await flush(); f.restore(); }
});

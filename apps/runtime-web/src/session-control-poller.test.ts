import assert from "node:assert/strict";
import test from "node:test";
import { createSessionControlPoller } from "./session-control-poller.js";

const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };
function clock() {
  let now = 0, id = 0;
  const callbacks = new Map<number, { at: number; run: () => void }>();
  return {
    timers: {
      schedule(run: () => void, delayMs: number) { const handle = ++id; callbacks.set(handle, { at: now + delayMs, run }); return handle; },
      cancel(handle: unknown) { callbacks.delete(handle as number); }
    },
    size: () => callbacks.size,
    advance(ms: number) {
      now += ms;
      for (const [key, value] of [...callbacks]) if (value.at <= now) { callbacks.delete(key); value.run(); }
    }
  };
}

test("failed reads schedule bounded recovery and stop cancels retry", async () => {
  const time = clock(); let calls = 0;
  const poller = createSessionControlPoller({ timers: time.timers, intervalMs: 1000, refresh: async () => { calls += 1; throw new Error("fixture_read_failed"); } });
  poller.start(); time.advance(1000); await flush(); assert.equal(calls, 1); assert.equal(time.size(), 1);
  time.advance(1000); await flush(); assert.equal(calls, 2);
  poller.stop(); assert.equal(time.size(), 0);
});

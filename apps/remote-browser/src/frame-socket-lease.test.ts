import assert from "node:assert/strict";
import test from "node:test";
import { attachFrameTokenLease } from "./frame-socket-lease.js";

test("an open frame socket closes at token expiry and cannot process subsequent messages", () => {
  let at = 9_000;
  let timer!: () => void;
  let closeHandler!: () => void;
  let cancelled = false;
  const closes: Array<{ code: number; reason: string }> = [];
  const lease = attachFrameTokenLease({ expiresAtSeconds: 10,
    now: () => at, close: (code, reason) => { closes.push({ code, reason }); },
    onClose: callback => { closeHandler = callback; },
    schedule: (callback, delayMs) => { assert.equal(delayMs, 1000); timer = callback; return () => { cancelled = true; }; }
  });
  assert.equal(lease.closeIfExpired(), false);
  at = 10_000;
  timer();
  assert.deepEqual(closes, [{ code: 1008, reason: "frame_token_expired" }]);
  assert.equal(lease.closeIfExpired(), true);
  assert.equal(closes.length, 1);
  closeHandler();
  assert.equal(cancelled, true);
});

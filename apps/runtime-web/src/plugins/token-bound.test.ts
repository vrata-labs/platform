import test from "node:test";
import assert from "node:assert/strict";
import { roomPluginTokenDeadline, RoomPluginTokenBound } from "./token-bound.js";

test("invalid TTLs and native clock inputs do not manufacture plugin authority", () => {
  for (const ttl of [0, -1, NaN, Infinity, -Infinity, 1.5, "900", 86_401, Number.MAX_SAFE_INTEGER, undefined]) {
    assert.equal(roomPluginTokenDeadline(0, ttl), null);
  }
  for (const start of [-1, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.equal(roomPluginTokenDeadline(start, 900), null);
  }
  const proof = new RoomPluginTokenBound(() => 0); proof.admit(proof.begin(), "short", 1); assert.equal(proof.capture(), null);
});
test("only single-use same-clock tickets can establish token bounds and older admits never overwrite newer proofs", () => {
  let now = 0; const proof = new RoomPluginTokenBound(() => now);
  const old = proof.begin()!; now = 100; const newer = proof.begin()!;
  assert.equal(proof.admit({ ...newer, startedAtMs: Date.now() }, "forged", 900), false);
  assert.ok(proof.admit(newer, "newer-proof", 900));
  assert.equal(proof.admit(old, "older-proof", 900), false);
  assert.equal(proof.capture()?.token, "newer-proof");
  assert.equal(proof.admit(newer, "replayed", 900), false);
  const pending = proof.begin(); proof.clear(); assert.equal(proof.admit(pending, "after-block", 900), false);
});

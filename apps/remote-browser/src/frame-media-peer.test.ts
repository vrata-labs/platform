import assert from "node:assert/strict";
import test from "node:test";
import { createFrameMediaPeerBinding } from "./frame-media-peer.js";

function fakePeers() {
  const closed: string[] = [];
  let issued = 0;
  const binding = createFrameMediaPeerBinding<string>({
    closePeer: (frame, nonce) => { closed.push(`${frame}/${nonce}`); },
    createNonce: () => `nonce-${++issued}`
  });
  return { binding, closed };
}

test("a newer offer closes the older pending peer, whose late completion cannot install or close the newer nonce", () => {
  const { binding, closed } = fakePeers();
  const older = binding.begin()!;
  assert.equal(older.attach("frame-a"), true);
  const newer = binding.begin()!;
  assert.deepEqual(closed, ["frame-a/nonce-1"]);
  assert.equal(older.attach("frame-b"), false);
  assert.equal(newer.attach("frame-a"), true);
  assert.equal(older.complete("frame-a"), false);
  older.discard("frame-a");
  assert.deepEqual(closed, ["frame-a/nonce-1"]);
  assert.equal(newer.complete("frame-a"), true);
  assert.deepEqual(closed, ["frame-a/nonce-1"]);
  binding.release();
  assert.deepEqual(closed, ["frame-a/nonce-1", "frame-a/nonce-2"]);
});

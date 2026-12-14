import assert from "node:assert/strict";
import test from "node:test";
import { createUserMediaIdentity, userMediaCodec, verifyUserMediaIdentity } from "./media-identity.js";

test("codec 3 separates every authorization epoch of the same participant and never aliases codec 2", async () => {
  const room = "v3:namespace:incarnation:room";
  const legacy = await createUserMediaIdentity(room, { participantId: "same", scope: "ms" });
  const first = await createUserMediaIdentity(room, { participantId: "same", scope: "ms", epoch: 1 });
  const recovered = await createUserMediaIdentity(room, { participantId: "same", scope: "ms", epoch: 2 });
  assert.match(legacy.identity, /^vmi2\.ms\./);
  assert.match(first.identity, /^vmi3\.ms\.[a-f0-9]{64}$/);
  assert.equal(new Set([legacy.identity, first.identity, recovered.identity]).size, 3);
  assert.equal(first.attributes.vrataMediaBinding, '{"v":3,"participantId":"same","scope":"ms","epoch":1}');
  assert.deepEqual(await verifyUserMediaIdentity(room, first.identity, first.attributes), { participantId: "same", scope: "ms", epoch: 1 });
  assert.deepEqual(await verifyUserMediaIdentity(room, recovered.identity, recovered.attributes), { participantId: "same", scope: "ms", epoch: 2 });
  assert.equal(await verifyUserMediaIdentity("v3:namespace:other:room", first.identity, first.attributes), null);
  // An epoch cannot be moved onto another address, nor dropped to reuse the codec-2 address.
  assert.equal(await verifyUserMediaIdentity(room, first.identity, recovered.attributes), null);
  assert.equal(await verifyUserMediaIdentity(room, recovered.identity, first.attributes), null);
  assert.equal(await verifyUserMediaIdentity(room, legacy.identity, first.attributes), null);
  assert.equal(await verifyUserMediaIdentity(room, first.identity, legacy.attributes), null);
  assert.equal(userMediaCodec({}), 2); assert.equal(userMediaCodec({ epoch: 7 }), 3);
});

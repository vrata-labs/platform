import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createRoomSessionV2Codec } from "./room-session-v2.js";

const secret = "room-session-v2-test-secret-at-least-32-bytes";
const proof = { tenantId: "tenant", roomId: "room", identityId: randomUUID(), participantId: randomUUID(), authEpoch: 1 };
const nowSeconds = 1_700_000_000;

test("v2 credentials reject cross-room, cross-tenant, expiration, future and tampering", () => {
  const codec = createRoomSessionV2Codec(secret);
  const token = codec.sign(proof, { nowSeconds, lifetimeSeconds: 10 });
  assert.equal(codec.verify(token, { ...proof, roomId: "other" }, nowSeconds), null);
  assert.equal(codec.verify(token, { ...proof, tenantId: "other" }, nowSeconds), null);
  assert.equal(codec.verify(token, proof, nowSeconds + 10), null);
  assert.equal(codec.verify(token, proof, nowSeconds - 31), null);
  assert.equal(codec.verify(`${token}extra`, proof, nowSeconds), null);
  assert.equal(createRoomSessionV2Codec("different-room-session-root-secret-32-bytes").verify(token, proof, nowSeconds), null);
  const [prefix, encoded, signature] = token.split(".");
  const untrusted = JSON.parse(Buffer.from(encoded!, "base64url").toString()) as Record<string, unknown>;
  untrusted.role = "host";
  assert.equal(codec.verify(`${prefix}.${Buffer.from(JSON.stringify(untrusted)).toString("base64url")}.${signature}`, proof, nowSeconds), null);
  assert.throws(() => codec.sign(proof, { nowSeconds, lifetimeSeconds: 86_401 }), /invalid_room_session_v2/);
  assert.throws(() => createRoomSessionV2Codec("short"), /identity_secret_too_short/);
});

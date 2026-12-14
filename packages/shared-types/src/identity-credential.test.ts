import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createRoomIdentityCodec } from "./identity-credential.js";
import { signRoomSessionToken, verifyRoomSessionToken } from "./session-token.js";

const secret = "test-only-identity-root-secret-32-bytes-minimum";
const scope = { tenantId: "tenant", roomId: "room" };
const proof = { ...scope, identityId: randomUUID(), participantId: "server-id", authEpoch: 1 };
const nowSeconds = 1_800_000_000;

test("legacy privileged tokens and v2 credentials cannot be substituted for each other", () => {
  const legacy = signRoomSessionToken({ ...scope, participantId: "legacy-host", displayName: "Host", role: "host", roleSource: "trusted",
    permissions: [], sessionId: "old-session", jti: randomUUID(), iat: nowSeconds, exp: nowSeconds + 900 }, secret);
  const codec = createRoomIdentityCodec(secret);
  assert.equal(codec.verify(legacy, scope, nowSeconds), null);
  assert.equal(verifyRoomSessionToken(codec.sign(proof, { nowSeconds }), secret, { nowSeconds }).ok, false);
  const [, body] = codec.sign(proof, { nowSeconds }).split(".");
  const signedWithRawRoot = `ri2.${body}.${createHmac("sha256", secret).update(`ri2.${body}`).digest("base64url")}`;
  assert.equal(codec.verify(signedWithRawRoot, scope, nowSeconds), null);
});

test("recovery secrets use a different key domain and cannot cross room or token type", () => {
  const codec = createRoomIdentityCodec(secret);
  const recovery = codec.createRecovery(scope);
  assert.deepEqual(codec.parseRecovery(recovery.credential, scope), { recoveryId: recovery.recoveryId, secretHash: recovery.secretHash });
  assert.notEqual(codec.parseRecovery(recovery.credential, { ...scope, roomId: "other" })?.secretHash, recovery.secretHash);
  assert.notEqual(recovery.secretHash, createHmac("sha256", secret).update(recovery.credential).digest("hex"));
  assert.equal(codec.parseRecovery(codec.sign(proof), scope), null);
  assert.equal(codec.verify(recovery.credential, scope), null);
  assert.equal(codec.parseRecovery(recovery.credential + "=", scope), null);
});

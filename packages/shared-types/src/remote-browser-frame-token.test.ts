import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
import test from "node:test";

import {
  decodeRemoteBrowserFrameToken,
  encodeRemoteBrowserFrameToken,
  type RemoteBrowserFrameTokenPayload
} from "./remote-browser-frame-token.js";

const secret = "test-only-frame-token-secret";
const nowSeconds = 1_800_000_000;

function scoped(objectId: string, instanceSuffix = "generation-1", roomId = "room-1"): RemoteBrowserFrameTokenPayload {
  const sessionId = `remote-browser:${objectId}`;
  return { v: 2, roomId, objectId, executorSessionId: sessionId, executorInstanceId: `${sessionId}:instance:${instanceSuffix}`,
    frameStreamId: `${sessionId}:frames`, exp: nowSeconds + 300 };
}
const payload = scoped("browser-1");

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
// Test-local v2 signer: a valid domain-separated MAC over arbitrary bodies, so validation runs past the signature.
const signV2Body = (body: string, key = secret) => `${body}.${createHmac("sha256", key).update(`vrata.frame.v2\n${body}`).digest("base64url")}`;
const signV2Claims = (claims: unknown, key = secret) => signV2Body(b64(JSON.stringify(claims)), key);
// Flips a padding bit of the final character: same decoded bytes, non-canonical text.

function accepts(token: unknown, options: { nowSeconds?: number } = { nowSeconds }): boolean {
  return decodeRemoteBrowserFrameToken(token as string, secret, options) !== null;
}

// Private, pure copy of the pre-v2 algorithm (apps/remote-browser/src/frame-token.ts at 2cf40b6) with an
// explicit clock. Deliberately not imported, so edits to the released baseline cannot weaken these checks.
interface LegacyFrameTokenPayload { roomId: string; objectId: string; executorSessionId: string; frameStreamId: string; exp: number }
const legacySign = (body: string, key: string) => createHmac("sha256", key).update(body).digest("base64url");
function legacyEncode(claims: LegacyFrameTokenPayload, key: string): string {
  const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `${body}.${legacySign(body, key)}`;
}
function legacyDecode(token: string, key: string, now: number): LegacyFrameTokenPayload | null {
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = Buffer.from(legacySign(body, key));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<LegacyFrameTokenPayload>;
    if (typeof claims.roomId !== "string" || typeof claims.objectId !== "string" || typeof claims.executorSessionId !== "string"
      || typeof claims.frameStreamId !== "string" || typeof claims.exp !== "number" || claims.exp < now) return null;
    return claims as LegacyFrameTokenPayload;
  } catch {
    return null;
  }
}

test("domain-separated MAC keeps legacy and v2 frame tokens from cross-decoding", () => {
  const legacyPayload = { roomId: payload.roomId, objectId: payload.objectId, executorSessionId: payload.executorSessionId,
    frameStreamId: payload.frameStreamId, exp: payload.exp };
  const legacyToken = legacyEncode(legacyPayload, secret);
  assert.deepEqual(legacyDecode(legacyToken, secret, nowSeconds), legacyPayload);
  assert.equal(accepts(legacyToken), false);

  const v2Token = encodeRemoteBrowserFrameToken(payload, secret);
  const [v2Body, v2Signature] = v2Token.split(".");
  assert.equal(legacyDecode(v2Token, secret, nowSeconds), null);
  assert.equal(v2Signature === legacySign(v2Body, secret), false);
  // Only the domain prefix protects the old reader: the same body under the legacy MAC would pass it.
  assert.equal(legacyDecode(`${v2Body}.${legacySign(v2Body, secret)}`, secret, nowSeconds) !== null, true);
  assert.equal(accepts(`${v2Body}.${legacySign(v2Body, secret)}`), false);

  // Legacy claims fail even under a valid v2 MAC: version and instance are absent.
  assert.equal(accepts(signV2Claims(legacyPayload)), false);
  assert.equal(accepts(signV2Claims({ ...legacyPayload, v: 2 })), false);
  assert.equal(accepts(signV2Claims({ ...legacyPayload, executorInstanceId: payload.executorInstanceId })), false);
});

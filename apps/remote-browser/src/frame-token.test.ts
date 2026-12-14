import assert from "node:assert/strict";
import test from "node:test";

import {
  admitRemoteBrowserFrameSocket,
  encodeRemoteBrowserFrameToken,
  type RemoteBrowserFrameSessionView,
  type RemoteBrowserFrameTokenPayload
} from "./frame-token.js";

const secret = "test-only-frame-token-secret";
const nowSeconds = 1_800_000_000;
const nowMs = nowSeconds * 1000 + 250;
const sessionId = "remote-browser:object-1";
const claims: RemoteBrowserFrameTokenPayload = { v: 2, roomId: "room-1", objectId: "object-1", executorSessionId: sessionId,
  executorInstanceId: `${sessionId}:instance:generation-1`, frameStreamId: `${sessionId}:frames`, exp: nowSeconds + 300 };
const session: RemoteBrowserFrameSessionView = { sessionId, executorInstanceId: claims.executorInstanceId, frameStreamId: claims.frameStreamId,
  roomId: claims.roomId, objectId: claims.objectId, expiresAtMs: nowMs + 900_000 };
const token = (overrides: Partial<RemoteBrowserFrameTokenPayload> = {}) => encodeRemoteBrowserFrameToken({ ...claims, ...overrides }, secret);

function admit(value: string | null, current: RemoteBrowserFrameSessionView = session, at = nowMs) {
  return admitRemoteBrowserFrameSocket({ token: value, secret, nowMs: at, findSession: () => current });
}

test("upgrade admission rejects an executor past its deadline even before session GC runs", () => {
  assert.equal(admit(token(), { ...session, expiresAtMs: nowMs }), null);
  assert.equal(admit(token(), { ...session, expiresAtMs: nowMs - 1 }), null);
  // Inside the executor's final second the floored lease is already over: fail closed.
  assert.equal(admit(token(), { ...session, expiresAtMs: nowSeconds * 1000 + 999 }), null);
});

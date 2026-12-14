import test from "node:test";
import assert from "node:assert/strict";

import { fetchMediaToken, transferRoomOwner } from "./index.js";

test("media request intent explicitly scopes microphone and screen share while preserving the session proof", async () => {
  const previous = globalThis.fetch; const sent: unknown[] = [];
  globalThis.fetch = async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer original-proof");
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ token: "media", expiresInSeconds: 7, livekitUrl: "ws://media.example.test" });
  };
  try {
    await fetchMediaToken("https://example.test", "room", "participant", "original-proof");
    await fetchMediaToken("https://example.test", "room", "participant", "original-proof", { canPublishAudio: true, canPublishVideo: true });
    assert.deepEqual(sent, [
      { roomId: "room", participantId: "participant", canPublishAudio: true, canPublishVideo: false },
      { roomId: "room", participantId: "participant", canPublishAudio: true, canPublishVideo: true }
    ]);
  } finally { globalThis.fetch = previous; }
});

test("ownership handoff sends the admitted session and exact authority revision", async () => {
  const previous = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(String(url), "https://example.test/api/rooms/personal-room/owner/transfer");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer room-session");
    assert.deepEqual(JSON.parse(String(init?.body)), { participantId: "recipient", expectedRevision: 7 });
    return Response.json({ revision: 8, ownerParticipantId: "recipient", state: {} });
  };
  try {
    const result = await transferRoomOwner("https://example.test", "personal-room", "room-session", "recipient", 7);
    assert.equal(result.revision, 8);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = previous; }
});

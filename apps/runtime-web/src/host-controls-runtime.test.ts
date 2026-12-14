import assert from "node:assert/strict";
import test from "node:test";
import { createHostControlsHarness, makeHostParticipant } from "./testing/host-controls-harness.js";

test("presence uses realtime for commands and names, then a confirmed fallback if realtime is unavailable", async (t) => {
  const h = createHostControlsHarness(t);
  const fallback = [makeHostParticipant("c", "Charlie"), makeHostParticipant("b", "Old name")];
  const realtime = [makeHostParticipant("b", "Bob"), { ...makeHostParticipant("a", "Alice"), role: "member" as const }];
  h.realtime(realtime); h.fallback(fallback);
  await h.respond({ state: {} });
  assert.equal(h.runtime.participantLabel("b"), "Bob");
  assert.ok(h.runtime.participantCommands("a").includes("remove-participant"));
  assert.ok(h.runtime.participantCommands("c").includes("remove-participant"));
  const oldFallback = h.runtime.beginFallbackPresence();
  h.realtime([realtime[1]!]);
  oldFallback(fallback);
  assert.deepEqual(h.runtime.participantCommands("b"), []);
  h.fallback(fallback);
  assert.ok(h.runtime.participantCommands("b").includes("remove-participant"), "a later HTTP read allows a new confirmation");
  assert.deepEqual(fallback.map((item) => item.participantId), ["c", "b"]);
  assert.deepEqual(realtime.map((item) => item.participantId), ["b", "a"]);
});

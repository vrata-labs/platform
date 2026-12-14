import test from "node:test";
import assert from "node:assert/strict";
import { createSessionAwareFetch, createSessionUpgradeGate, SessionUpgradeError } from "./session-upgrade.js";
import { createSessionUpgradeStorage } from "./session-upgrade-drafts.js";

test("REST denial shuts down synchronously and late successes or subsequent requests cannot restore a session", async () => {
  const gate = createSessionUpgradeGate();
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  let requests = 0;
  let stopped = false;
  gate.install(() => { stopped = true; });
  const request = createSessionAwareFetch(gate, async input => {
    requests++;
    return String(input).endsWith("/late") ? pending : Response.json({ error: "identity_required", reason: "identity_upgrade_required" }, { status: 426 });
  });
  const old = request("https://room.test/late");
  await assert.rejects(request("https://room.test/denial"), SessionUpgradeError);
  assert.equal(stopped, true);
  release(Response.json({ token: "obsolete-test-session" }));
  await assert.rejects(old, SessionUpgradeError);
  await assert.rejects(request("https://room.test/write", { method: "POST" }), SessionUpgradeError);
  assert.equal(requests, 2);
});

test("room-scoped tab drafts and reload marker preserve identity, preferences and other room data", () => {
  const values = new Map([
    ["vrata.participantId", "tab-id"], ["noah.participantId", "legacy-id"], ["vrata.personalOwnerId", "owner-id"],
    ["vrata.displayName", "Name"], ["vrata.audio.joinMuted", "true"],
    ["vrata.session-upgrade.room-a.drafts", JSON.stringify([{ scope: "private", content: "unowned" }])]
  ]);
  const original = [...values];
  const storage = { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const first = createSessionUpgradeStorage(() => storage, "room-a", "build-1");
  const otherRoom = createSessionUpgradeStorage(() => storage, "room-b", "build-1");
  assert.deepEqual(first.readDrafts("author"), []);
  assert.equal(first.saveDraft("author", { scope: "shared", content: "<h1>unsaved text</h1>" }), true);
  assert.equal(first.saveDraft("author", { scope: "private", content: "" }), true);
  assert.deepEqual(otherRoom.readDrafts("author"), []);
  assert.deepEqual(first.readDrafts("another-author"), []);
  first.recordReload();
  assert.equal(first.alreadyReloaded(), true);
  assert.equal(otherRoom.alreadyReloaded(), false);
  const newBuild = createSessionUpgradeStorage(() => storage, "room-a", "build-2");
  assert.equal(newBuild.alreadyReloaded(), false);
  assert.equal(newBuild.readDrafts("author").length, 2);
  first.discardDraft("author", { scope: "shared", content: "an older version" });
  assert.equal(first.readDrafts("author").length, 2);
  for (const draft of first.readDrafts("author")) first.discardDraft("author", draft);
  for (const [key, value] of original) assert.equal(values.get(key), value);
});

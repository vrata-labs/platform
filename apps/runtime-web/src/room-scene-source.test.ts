import assert from "node:assert/strict";
import test from "node:test";
import { roomSceneBusyDelayMs, roomSceneSource } from "./room-scene-source.js";

const manifest = "https://app.example/api/rooms/r/scene-files/" + "a".repeat(64) + "/scene.json";

test("busy delay grows to five seconds with bounded jitter", () => {
  assert.equal(roomSceneBusyDelayMs(0, () => 0.5), 1000);
  assert.equal(roomSceneBusyDelayMs(2, () => 0), 2250);
  assert.equal(roomSceneBusyDelayMs(11, () => 1), 6250);
  const total = Array.from({ length: 12 }, (_, retry) => roomSceneBusyDelayMs(retry, () => 0.5)).reduce((a, b) => a + b);
  assert.ok(total >= 45_000 && total <= 75_000, `busy retries should cover about a minute, got ${total}`);
});

test("a burst of joins keeps retrying a busy API before failing the scene", async t => {
  const statuses: number[] = [];
  let busy = 6;
  t.mock.method(globalThis, "fetch", async () => {
    const response = busy-- > 0 ? new Response(null, { status: 503, headers: { "retry-after": "1" } }) : new Response("{}");
    statuses.push(response.status);
    return response;
  });
  const response = await roomSceneSource(manifest, () => "rs2.token", () => 0)("scene.glb");
  assert.equal(response.status, 200);
  assert.deepEqual(statuses, [503, 503, 503, 503, 503, 503, 200]);
});

test("busy retries are bounded and other 503 responses are returned at once", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(null, { status: 503, headers: { "retry-after": "1" } });
  });
  assert.equal((await roomSceneSource(manifest, () => "rs2.token", () => 0)("scene.glb")).status, 503);
  assert.equal(calls, 13);
  calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return new Response(null, { status: 503 });
  });
  assert.equal((await roomSceneSource(manifest, () => "rs2.token", () => 0)("scene.glb")).status, 503);
  assert.equal(calls, 1);
});

test("aborting stops waiting for a busy API", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503, headers: { "retry-after": "1" } }));
  const controller = new AbortController();
  const pending = roomSceneSource(manifest, () => "rs2.token", () => 60_000)("scene.glb", controller.signal);
  setTimeout(() => controller.abort(new Error("left_room")), 10);
  await assert.rejects(pending, /left_room/);
});

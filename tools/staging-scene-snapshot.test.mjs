import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSceneSnapshot, restoreSceneSnapshot } from "./staging-scene-snapshot.mjs";

const workflow = await readFile(new URL("../.github/workflows/staging-deploy.yml", import.meta.url), "utf8");
const A = "a".repeat(40);
const roomIds = ["hall", "blue"];
const oldUrls = [`https://assets.example/${A}/scene.json`, "https://assets.example/custom/scene.json?signature=private"];

async function fixture(t, values = oldUrls) {
  const dir = await mkdtemp(join(tmpdir(), "vrata-scene-snapshot-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = new Map(roomIds.map((id, i) => [id, values[i]]));
  const events = [];
  const behavior = {};
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method ?? "GET";
    const id = decodeURIComponent(parsed.pathname.split("/").at(-1));
    events.push({ method, path: parsed.pathname, headers: options.headers });
    if (parsed.pathname.startsWith("/api/rooms/")) {
      if (method === "PATCH") {
        if (behavior.patchFailure === id) return new Response("", { status: 503 });
        const value = JSON.parse(options.body).sceneBundleUrl;
        if (behavior.ignorePatch !== id) state.set(id, value);
        behavior.afterPatch?.(id, state);
        return Response.json({ roomId: id, sceneBundleUrl: value });
      }
      if (behavior.readFailure === id) return new Response("", { status: 503 });
      if (behavior.payload) return Response.json(behavior.payload(id));
      return Response.json({ roomId: id, sceneBundleUrl: state.get(id) });
    }
    assert.equal(options.headers?.["x-vrata-admin-token"], undefined, "never send the API token to assets");
    if (behavior.assetFailure) return new Response("", { status: 404 });
    if (parsed.pathname.endsWith("scene.json")) return Response.json({ glbPath: "scene.glb" });
    return new Response(null, { status: 200 });
  };
  const input = {
    baseUrl: "https://api.example/", reportPath: join(dir, "snapshot.json"),
    adminToken: "test-token", rooms: roomIds.map((roomId) => ({ roomId })),
    fetchImpl, preflightAttempts: 1, preflightDelayMs: 0
  };
  return { dir, input, state, events, behavior };
}

function step(name) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.notEqual(start, -1, `missing workflow step: ${name}`);
  const end = workflow.indexOf("\n      - name:", start + 1);
  return workflow.slice(start, end < 0 ? undefined : end);
}

function condition(name, { rollout = "success", gate = "success", rollback = "", failed = false, cancelled = false } = {}) {
  const expression = step(name).match(/        if: \$\{\{ (.+) \}\}/)?.[1];
  assert.ok(expression, `explicit status condition missing: ${name}`);
  // The tested expression uses only boolean status checks and string equality.
  return Function("steps", "failure", "cancelled", `return (${expression});`)(
    { rollout: { outcome: rollout }, gate: { outcome: gate }, rollback: { outcome: rollback } },
    () => failed, () => cancelled
  );
}

test("inaccessible restored assets fail verification without leaking signed URLs", async (t) => {
  const f = await fixture(t);
  await captureSceneSnapshot(f.input);
  f.behavior.assetFailure = true;
  await assert.rejects(restoreSceneSnapshot(f.input), (error) => {
    assert.match(error.message, /restore_failed:verify:hall,verify:blue/);
    assert.doesNotMatch(error.message, /signature|private|test-token/);
    return true;
  });
});

test("rollback runs after failed rollout, gate or post-rollout step but not before rollout or on cancellation", () => {
  for (const input of [
    { rollout: "failure", gate: "skipped" },
    { rollout: "success", gate: "failure" },
    { rollout: "success", gate: "skipped", failed: true },
    { rollout: "success", gate: "success", failed: true }
  ]) assert.equal(condition("Roll back failed deploy", input), true);
  for (const input of [{}, { rollout: "skipped", failed: true }, { rollout: "", failed: true }, { rollout: "failure", cancelled: true }]) {
    assert.equal(condition("Roll back failed deploy", input), false);
  }
  for (const rollback of ["success", "failure"]) assert.equal(condition("Fail after rollback", { rollback }), true);
  assert.equal(condition("Fail after rollback", { rollback: "skipped" }), false);
});

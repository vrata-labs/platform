import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { required } from "./check-plugin-coverage.mjs";
import { assignShards, DEFAULT_SECONDS, listSpecs, readWeights } from "./e2e-shard.mjs";

const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const total = Number(workflow.match(/shard: \[([\d, ]+)\]/)[1].split(",").length);

test("every local e2e spec runs in exactly one CI shard", () => {
  const specs = listSpecs();
  assert(specs.includes("tests/e2e/runtime.spec.ts") && specs.includes("tests/e2e/m0.5/reliable-room-scenario.spec.ts"));
  assert(specs.includes("tests/e2e/room-plugin-auto-seat.spec.ts"), "the auto-seat race scenario must reach CI");
  const shards = assignShards(specs, readWeights(), total);
  const assigned = shards.flatMap(shard => shard.specs).sort();
  for (const file of Object.keys(required)) assert(assigned.includes(`tests/e2e/${file}`), file);
  assert.deepEqual(assigned, specs);
  assert.equal(new Set(assigned).size, assigned.length);
  assert(shards.every(shard => shard.specs.length > 0));
  // Deterministic: the same input gives the same split on every runner.
  assert.deepEqual(assignShards(specs, readWeights(), total), shards);
});

test("shards stay balanced and new specs still run", () => {
  const weights = readWeights();
  const shards = assignShards(listSpecs(), weights, total);
  const seconds = shards.map(shard => shard.seconds);
  const heaviest = Math.max(...Object.values(weights));
  assert(Math.max(...seconds) - Math.min(...seconds) <= heaviest, JSON.stringify(seconds));
  const withNew = assignShards([...listSpecs(), "tests/e2e/brand-new.spec.ts"], weights, total);
  assert.equal(withNew.filter(shard => shard.specs.includes("tests/e2e/brand-new.spec.ts")).length, 1);
  assert.equal(DEFAULT_SECONDS > 0, true);
  for (const spec of Object.keys(weights)) assert(listSpecs().includes(spec), `stale weight for ${spec}`);
});

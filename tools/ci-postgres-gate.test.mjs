import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

function workflowJob(source, name) {
  const body = source.split(`\n  ${name}:\n`)[1];
  assert.notEqual(body, undefined, `missing CI job ${name}`);
  // This controlled workflow uses two-space job headers; IDs may contain digits.
  return body.split(/\n  [A-Za-z_][A-Za-z0-9_-]*:\n/)[0];
}

function assertPostgresJob(source, name) {
  const job = workflowJob(source, name);
  assert.match(job, /services:\n\s+postgres:\n\s+image: postgres:16/);
  assert.match(job, /--health-cmd "pg_isready -U postgres -d vrata_test"/);
  assert.match(job, /node-version: 22/);
  assert.match(job, /VRATA_TEST_POSTGRES_URL: postgres:\/\/postgres:postgres@127\.0\.0\.1:5432\/vrata_test/);
  assert.match(job, name === "core" ? /run: pnpm test\n/ : /pnpm test:e2e/);
}

test("core and every browser shard require healthy PostgreSQL 16 and Node 22", () => {
  for (const name of ["core", "e2e"]) assertPostgresJob(workflow, name);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const bootstrap = fileURLToPath(new URL("../infra/docker/minio-bootstrap.sh", import.meta.url));

function run(t, password, failure = false) {
  const dir = mkdtempSync(join(tmpdir(), "vrata-bootstrap-argv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "argv.jsonl");
  // The pinned mc accepts -- at alias-set scope, before positional arguments. Assert exact argv, not shell text.
  writeFileSync(join(dir, "mc"), `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.ARGV_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "alias") {
  const expected = ["alias", "set", "--", "vrata", "http://minio:9000", process.env.MINIO_ROOT_USER, process.env.MINIO_ROOT_PASSWORD];
  if (JSON.stringify(args) !== JSON.stringify(expected)) {
    console.error("alias positional argument contract violated");
    process.exit(9);
  }
  if (process.env.FAIL_ALIAS === "true") {
    console.error("Unable to initialize new alias: synthetic connection refused");
    process.exit(1);
  }
} else if (JSON.stringify(args) === JSON.stringify(["anonymous", "get-json", "vrata/private-plugins"])) {
  console.log("{}");
}
`, { mode: 0o700 });
  const result = spawnSync("sh", [bootstrap], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ARGV_LOG: log,
      MINIO_ENDPOINT: "http://minio:9000", MINIO_ROOT_USER: "-synthetic-access-key", MINIO_ROOT_PASSWORD: password,
      MINIO_BUCKET: "public-assets", ROOM_PLUGIN_BUCKET: "private-plugins", MINIO_SCENE_PREFIX: "",
      STORAGE_BOOTSTRAP_ATTEMPTS: "2", STORAGE_BOOTSTRAP_DELAY: "0", FAIL_ALIAS: String(failure) },
    encoding: "utf8", timeout: 5000
  });
  return { result, calls: readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

test("alias failures retain diagnostics, retry budget and fail closed before bucket changes", t => {
  const password = "-synthetic-secret-must-not-be-logged";
  const { result, calls } = run(t, password, true);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Unable to initialize new alias: synthetic connection refused\n".repeat(2));
  assert.ok(!result.stderr.includes(password));
  assert.equal(calls.length, 2);
  assert.ok(calls.every(args => args[0] === "alias"));
});

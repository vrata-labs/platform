import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const helper = new URL("./staging-minio-rollout.py", import.meta.url).pathname;
const sha = "a".repeat(40);
const minio = "minio/minio:RELEASE.2025-02-28T09-55-16Z";
const mc = "minio/mc:RELEASE.2025-03-12T17-29-24Z";
const legacy = `services:\n  minio:\n    image: ${minio}\n    volumes: [minio-data:/data]\n  minio-bootstrap:\n    image: ${mc}\n  api:\n    image: \${API_IMAGE_REPO}:\${IMAGE_TAG}\n`;

function fixture(t, content = legacy, exitCode = 0) {
  const dir = mkdtempSync(join(tmpdir(), "vrata-minio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const compose = join(dir, "compose.staging.yml");
  const script = join(dir, "rollout-staging-images.sh");
  writeFileSync(compose, content);
  chmodSync(compose, 0o640);
  writeFileSync(script, `#!/bin/bash\nset -eu\ncd -- "$(dirname "$0")"\ncp compose.staging.yml observed.yml\nprintf '%s' "$1" > observed-sha\nexit ${exitCode}\n`);
  return { dir, compose, script, content };
}

function run(f, args = [f.script, sha]) {
  return spawnSync("python3", [helper, ...args], { encoding: "utf8", timeout: 5000 });
}

test("invalid image SHAs are rejected before any mutation or rollout", (t) => {
  for (const input of ["", "main", "b5b2331", "a".repeat(39), "A".repeat(40), `${sha};echo unsafe`]) {
    const f = fixture(t);
    assert.notEqual(run(f, [f.script, input]).status, 0);
    assert.equal(readFileSync(f.compose, "utf8"), legacy);
    assert.equal(existsSync(join(f.dir, "observed.yml")), false);
  }
});

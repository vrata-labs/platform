import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SOURCE_SHA = "0123456789abcdef0123456789abcdef01234567";
const testFile = fileURLToPath(import.meta.url);
const repositoryRoot = resolve(dirname(testFile), "..");
const toolPath = join(repositoryRoot, "tools/public-demo-local-env.mjs");

test("CLI rejects dirty and mismatched source checkouts without writing secrets", () => {
  const directory = mkdtempSync(join(tmpdir(), "vrata-demo-local-checkout-"));
  const outputPath = join(directory, "demo.env");
  try {
    writeFileSync(join(directory, ".gitignore"), "demo.env\n", "utf8");
    writeFileSync(join(directory, "README.md"), "fixture\n", "utf8");
    for (const args of [
      ["init", "--quiet"],
      ["add", "."],
      ["-c", "user.name=VRATA Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"]
    ]) {
      const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    }
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: directory, encoding: "utf8" }).stdout.trim();
    const mismatch = spawnSync(process.execPath, [toolPath, "--output", outputPath, "--source-sha", SOURCE_SHA], { cwd: directory, encoding: "utf8" });
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /public_demo_local_source_sha_mismatch/);

    writeFileSync(join(directory, "README.md"), "dirty\n", "utf8");
    const dirty = spawnSync(process.execPath, [toolPath, "--output", outputPath, "--source-sha", head], { cwd: directory, encoding: "utf8" });
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /public_demo_local_checkout_dirty/);
    assert.equal(readFileSync(join(directory, "README.md"), "utf8"), "dirty\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

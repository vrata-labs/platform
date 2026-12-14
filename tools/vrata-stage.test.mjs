import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("on-demand stand leases, creation and removal keep their safety rules", () => {
  const output = execFileSync("python3", ["-B", fileURLToPath(new URL("./vrata_stage_test.py", import.meta.url))], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(output, "");
});

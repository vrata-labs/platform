import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("bootstrap requests plugin activation only when both main and the target SHA support it", t => {
  const dir = mkdtempSync(join(tmpdir(), "vrata-hook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hook = fileURLToPath(new URL("../infra/staging/on-demand-hook.sh", import.meta.url));
  const sha = "a".repeat(40);
  const workflow = readFileSync(new URL("../.github/workflows/staging-deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /inputs\.activate_room_plugins_v2/);
  assert.match(workflow, /ACTIVATE_IDENTITY: .*inputs\.activate_identity_v2/);
  assert.match(workflow, /"\$ACTIVATE_IDENTITY" = true \]; then\s+PLUGIN_ARG="\$PLUGIN_ARG --activate-identity-v2"/);
  assert.match(workflow, /activate-room-plugins-v2 --root .*--run-id .*--run-attempt .*BOOTSTRAP_ARG/);
  const dispatch = join(dir, "dispatch.py");
  const tool = fileURLToPath(new URL("./vrata-stage.py", import.meta.url));
  writeFileSync(dispatch, `import sys,json,runpy
if __name__ == "__main__":
    print(json.dumps(sys.argv[1:]))
else:
    GitHub = lambda: runpy.run_path(${JSON.stringify(tool)})["GitHub"](sleep=lambda _:None)
`);
  writeFileSync(join(dir, "gh"), `#!/bin/bash
echo "$4" >> lookups
if [[ ! -e retried ]]; then
  touch retried
  echo 'HTTP 503: Service Unavailable' >&2
  exit 1
fi
case "$4" in
  *ref=main) cat main ;;
  *ref=${sha}) cat target ;;
  *) exit 2 ;;
esac`, { mode: 0o700 });
  const deploy = () => execFileSync("bash", [hook, "deploy"], {
    cwd: dir, encoding: "utf8", env: { PATH: dir + ":" + process.env.PATH, STAGE_DEPLOY_SHA: sha,
      STAGE_REPO: "example/platform", VRATA_STAGE_BIN: dispatch }
  }).trim().split("\n").map(line => JSON.parse(line));
  for (const main of [true, false]) for (const target of [true, false]) {
    writeFileSync(join(dir, "main"), main ? workflow : "name: old");
    writeFileSync(join(dir, "target"), target ? workflow : "name: old");
    const [stage, catalog] = deploy();
    assert.equal(stage.some(arg => arg.startsWith("activate_room_plugins_v2=")), main && target);
    if (main && target) assert.ok(stage.includes("activate_room_plugins_v2=true"));
    assert.ok(stage.includes("bootstrap=true") && stage.includes(`deploy_sha=${sha}`));
    assert.ok(catalog.includes(`expected_image_sha=${sha}`));
  }
  const refs = readFileSync(join(dir, "lookups"), "utf8").trim().split("\n").map(line => line.split("?ref=")[1]);
  assert.deepEqual(refs, ["main", "main", sha, "main", sha, "main", "main"]);
});

test("on-demand stand leases, creation and removal keep their safety rules", () => {
  const output = execFileSync("python3", ["-B", fileURLToPath(new URL("./vrata_stage_test.py", import.meta.url))], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(output, "");
});

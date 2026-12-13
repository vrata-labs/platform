import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildLocalEnv, parseArgs } from "./pull-staging-e2e-env.mjs";
import { stagingApiExecArgs } from "./staging-ssh.mjs";

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);

test("explicit SSH target gets public URLs from that host instead of an old IP", () => {
  const args = parseArgs(["--ssh", "deploy@198.51.100.20"]);
  const remote = new Map([["CONTROL_PLANE_ADMIN_TOKEN", "test-admin"], ["VRATA_APP_DOMAIN", "198.51.100.20.sslip.io"],
    ["VRATA_STATE_DOMAIN", "state.198.51.100.20.sslip.io"], ["STAGING_APP_DIR", "/opt/vrata"], ["STAGING_ACCOUNT_ADMIN_EXPECTED_SHA", sha]]);
  const values = buildLocalEnv(remote, { ...args, baseUrl: null });
  assert.equal(values.get("BASE_URL"), "https://198.51.100.20.sslip.io");
  assert.equal(values.get("STAGING_ASSET_BASE_URL"), "https://state.198.51.100.20.sslip.io");
  assert.equal(values.get("STAGING_SCENE_BUNDLE_VERSION"), sha);
  assert.equal(values.get("STAGING_ACCOUNT_ADMIN_EXPECTED_SHA"), sha);
  assert.equal(buildLocalEnv(remote, { ...args, baseUrl: "https://explicit.example.test" }).get("BASE_URL"), "https://explicit.example.test");
  assert.throws(() => buildLocalEnv(new Map([["CONTROL_PLANE_ADMIN_TOKEN", "test-admin"]]), { baseUrl: null }), /URL is required/);
});

test("manual e2e reuses the lease config and verified API SHA; mismatches do not replace the env file", async t => {
  const dir = await mkdtemp(join(tmpdir(), "staging-pull-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "host's checkout");
  const dockerDir = join(root, "infra", "docker");
  const stateDir = `${root}-stage-state`;
  const helpers = join(stateDir, "bootstrap-tools");
  const config = join(dir, "platform.ssh_config");
  const envFile = join(dir, ".env.staging.local");
  await Promise.all([mkdir(dockerDir, { recursive: true }), mkdir(helpers, { recursive: true })]);
  const secret = "fixture-admin";
  await writeFile(join(dockerDir, ".env.staging"), [
    `CONTROL_PLANE_ADMIN_TOKEN=${secret}`, "VRATA_APP_DOMAIN=stage.example.test",
    "API_IMAGE_REPO=test/api", "ROOM_STATE_IMAGE_REPO=test/room-state", "REMOTE_BROWSER_IMAGE_REPO=test/remote-browser"
  ].join("\n"));
  await writeFile(join(dockerDir, ".staging-successful-image-tag"), sha);
  await writeFile(join(stateDir, ".state.lock"), "");
  const assetSha = "c".repeat(40);
  const foundations = ["postgres", "minio", "minio-bootstrap", "livekit", "caddy"];
  await writeFile(join(stateDir, "accepted-release.json"), JSON.stringify({
    schemaVersion: 1, imageSha: sha, assetSha, snapshotId: `${sha}-${assetSha}`, runId: "1", runAttempt: 1,
    foundationDigests: Object.fromEntries(foundations.map(name => [name, `test/${name}@sha256:${"d".repeat(64)}`]))
  }));
  for (const helper of ["staging-accepted-release.py", "staging-remote-release.py", "staging-template-catalog.py",
    "staging-minio-rollout.py", "staging_gate_proof.py", "staging_scene_files.py"]) {
    await copyFile(fileURLToPath(new URL(helper, import.meta.url)), join(helpers, helper));
  }
  await writeFile(config, "# opaque pinned SSH config", { mode: 0o600 });
  const fake = (name, body) => writeFile(join(dir, name), body, { mode: 0o700 });
  await fake("ssh", `#!/bin/bash
set -eu
[[ "$1" == -F && "$2" == "$FIXTURE_CONFIG" && -r "$2" ]]
shift 2
while [[ "$1" == -o ]]; do shift 2; done
[[ "$1" == -- && "$2" == stage && $# == 3 ]]
[[ "\${FIXTURE_SSH_REFUSED:-0}" == 0 ]] || { echo fixture-admin >&2; exit 255; }
exec /bin/bash -c "$3"
`);
  await fake("sudo", '#!/bin/bash\n[[ "$1" == -n ]] || exit 1\nshift\nexec "$@"\n');
  await fake("docker", `#!/bin/bash
set -eu
last="\${!#}"
if [[ "$1" == inspect ]]; then
  printf 'test/%s:%s\\n' "$last" "$FIXTURE_RUNNING_SHA"
  exit
fi
[[ "$1" == compose && "$2" == --env-file && "$3" == "$FIXTURE_ROOT/infra/docker/.env.staging" ]]
[[ "$4" == -f && "$5" == "$FIXTURE_ROOT/infra/docker/compose.staging.yml" ]]
shift 5
if [[ "$1" == ps && "$2" == -q ]]; then printf '%s\\n' "$last"; exit; fi
[[ "$1 $2 $3 $4 $5" == "exec -T -w /app api" ]]
shift 5
exec "$@"
`);
  const server = createServer((_request, response) => response.end('{"items":[]}'));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = {
    PATH: `${dir}${delimiter}${process.env.PATH}`, HOME: dir, VRATA_STAGE_STATE_DIR: dir,
    FIXTURE_CONFIG: config, FIXTURE_ROOT: root, FIXTURE_RUNNING_SHA: sha
  };
  const cli = name => fileURLToPath(new URL(name, import.meta.url));
  const pull = (overrides = {}, appDir = root) => spawnSync(process.execPath, [
    cli("./pull-staging-e2e-env.mjs"), "--app-dir", appDir, "--base-url", url
  ], { env: { ...env, ...overrides }, cwd: dir, encoding: "utf8", timeout: 10_000 });
  const result = pull();
  assert.equal(result.status, 0, result.stderr);
  const saved = await readFile(envFile, "utf8");
  assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  assert(!result.stdout.includes(secret));
  await fake("pnpm", '#!/bin/bash\nexec node "$(dirname "$0")/playwright-fixture.mjs" "$@"\n');
  await writeFile(join(dir, "playwright-fixture.mjs"), `import { spawnSync } from "node:child_process";
import { stagingApiExecArgs } from ${JSON.stringify(new URL("./staging-ssh.mjs", import.meta.url).href)};
const script = 'const match = process.argv[1] === process.env.FIXTURE_RUNNING_SHA; console.log("fixture-sha-match=" + match); process.exit(match ? 0 : 7)';
const args = stagingApiExecArgs(process.env, ["node", "-e", script, "--", process.env.STAGING_ACCOUNT_ADMIN_EXPECTED_SHA]);
if (JSON.stringify(args).includes(process.env.STAGING_ADMIN_TOKEN)) process.exit(8);
const result = spawnSync("ssh", args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`);
  const run = async (overrides = {}, expected = 0) => {
    const child = spawn(process.execPath, [cli("./run-staging-e2e.mjs")], {
      env: { ...env, ...overrides }, cwd: dir, stdio: "pipe", timeout: 10_000
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { output += String(data); });
    const [code] = await once(child, "close");
    assert(!output.includes(secret));
    assert.match(output, new RegExp(`fixture-sha-match=${expected === 0}`));
    assert.equal(code, expected, output);
  };
  await run();
  await run({ FIXTURE_RUNNING_SHA: otherSha }, 7);

  for (const [failure, message] of [
    [pull({ FIXTURE_RUNNING_SHA: otherSha }), /accepted staging release/],
    [pull({ FIXTURE_SSH_REFUSED: "1" }), /Could not read staging env over SSH/],
    [pull({}, join(dir, "absent")), /Could not locate the staging environment/],
    [pull({ STAGING_SSH_CONFIG: join(dir, "missing") }), /configuration is missing/]
  ]) {
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, message);
    assert(!`${failure.stdout}${failure.stderr}`.includes(secret));
    assert.equal(await readFile(envFile, "utf8"), saved);
  }
});

test("staging CI can still execute in its configured host and app directory without a lease config", () => {
  const args = stagingApiExecArgs({ STAGING_SSH_USER: "runner", STAGING_SSH_HOST: "staging.example.test", STAGING_APP_DIR: "/opt/platform" },
    ["node", "fixture", sha]);
  assert(!args.includes("-F"));
  assert.equal(args.at(-2), "runner@staging.example.test");
  assert.match(args.at(-1), /'\/opt\/platform\/infra\/docker\/compose.staging.yml'/);
  assert(args.at(-1).endsWith(`'${sha}'`));
  assert.throws(() => stagingApiExecArgs({}, []), /Missing staging SSH configuration/);
});

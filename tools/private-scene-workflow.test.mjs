import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const workflow = await readFile(join(root, ".github/workflows/staging-deploy.yml"), "utf8");
const catalog = JSON.parse(await readFile(join(root, "infra/docker/staging-scene-catalog.json"), "utf8"));

function step(name) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.notEqual(start, -1, `missing workflow step ${name}`);
  const end = workflow.indexOf("\n      - ", start + 1);
  return workflow.slice(start, end < 0 ? undefined : end);
}

function script(name) {
  const lines = step(name).split("\n");
  const index = lines.findIndex(line => line.startsWith("        run: "));
  assert.notEqual(index, -1);
  if (lines[index] !== "        run: |") return lines[index].slice(13);
  return lines.slice(index + 1).map(line => line.slice(10)).join("\n");
}

// The real host protocol, with only external Docker/database boundaries replaced.
// Git is the platform fixture repository; no Git scene checkout exists at rollout.
const hostFixture = `
import importlib.util,json,os,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location("remote",sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class FixtureCatalog(m.ReleaseCatalog):
    def run(self,args,optional=False):
        if args[0]=="git":
            return super().run(args,optional)
        running=self.host.state.directory/"running-image"
        if args==self.compose+["config","--format","json"]:
            return json.dumps({"volumes":{"postgres-data":{"name":"fixture-data"}},"services":{
                "api":{"environment":{"POSTGRES_URL":"postgres://fixture@postgres/fixture"}},
                "postgres":{"environment":{"POSTGRES_USER":"fixture","POSTGRES_DB":"fixture"}}}})
        if args==["docker","volume","ls","--format","{{.Name}}"]:
            return "fixture-data"
        if args in (self.compose+["ps","-a","-q","postgres"], self.compose+["ps","-q","postgres"]):
            return "postgres"
        if args==self.compose+["ps","-q","api"]:
            return "api"
        if args==["docker","inspect","--format","{{.Config.Image}}","api"]:
            return "registry.invalid/api:"+running.read_text()
        if args[:3]==["docker","exec","api"] and args[3:5]==["test","-f"]:
            return ""
        if args[:2]==["docker","exec"] and args[-2:]==["apps/api/dist/template-catalog-cli.js","status"]:
            return json.dumps({"imageSha":running.read_text(),"state":"wave2"})
        if args[:-1]==["docker","pull"]:
            return ""
        if args[:-1]==["docker","image","inspect","--format","{{json .Config.Labels}}"]:
            formats="1" if args[-1]==os.environ.get("FIXTURE_V1_IMAGE") else "1,2"
            return json.dumps({"io.vrata.room-plugin-formats":formats})
        if args[:len(self.compose)+3]==self.compose+["exec","-T","postgres"]:
            sql=args[-1]
            if sql.startswith("select json_build_object('relations'"):
                return json.dumps({"relations":2 if running.exists() else 0,
                                   "templates":running.exists(),"rooms":running.exists()})
            if sql.startswith("select json_build_object('state'"):
                return json.dumps({"state":"wave2","referenceRoomCount":0})
            if sql==m.ROOM_PLUGIN_READER_SQL:
                return "2"
            if sql==m.catalog.CATALOG_STATE_SQL:
                return "wave2"
            if sql in (m.catalog.ROOM_RECORD_SCHEMA_SQL,"select to_regclass('rooms') is not null",
                       "select to_regclass('room_identity_protocol_policy') is not null"):
                return "t"
            if sql.startswith("select minimum_protocol "):
                return "1"
            if sql in (m.catalog.OWNERLESS_REFERENCE_PERSONAL_SQL,"select to_regclass('room_identity_authority_v2') is not null") or sql.startswith("select exists(select 1 from pg_attribute "):
                return "f"
        raise AssertionError("unexpected fixture command: "+args[0])
m.ReleaseCatalog=FixtureCatalog
class FixtureHost(m.ReleaseHost):
    def raw_rollout(self,image):
        assert self.catalog.checked_images[image]=={service:"registry.invalid/"+service+":"+image for service in ("api","room-state")}
        (self.state.directory/"running-image").write_text(image)
    def running_images(self,image):
        assert (self.state.directory/"running-image").read_text()==image
    def foundation_digests(self):
        return {n:"registry.invalid/"+n+"@sha256:"+"d"*64 for n in m.accepted.FOUNDATIONS}
m.ReleaseHost=FixtureHost
sys.argv=sys.argv[1:]
m.run_cli()
`;

const sshFixture = `#!/usr/bin/env python3
import json,os,shlex,subprocess,sys
from pathlib import Path
assert not any(os.environ.get(k) for k in ("AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN"))
command=sys.argv[-1]
with open(os.environ["SSH_EVENTS"],"a") as log:log.write(json.dumps({"command":command})+"\\n")
if "docker login" in command:
    sys.stdin.read()
    sys.exit(0)
parts=shlex.split(command)
protocol=next((i for i,p in enumerate(parts) if p.endswith("/staging-remote-release.py")),None)
if protocol is not None:
    result=subprocess.run([sys.executable,"-B",os.environ["FIXTURE_HOST"],*parts[protocol:]])
else:
    result=subprocess.run(["bash","-e","-o","pipefail","-c",command.replace("sudo ","")])
sys.exit(result.returncode)
`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "private-scene-workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AWS_")));
  const git = async (cwd, ...args) => (await exec("git", ["-C", cwd, ...args], { env })).stdout.trim();
  const commit = async (cwd, message) => {
    await git(cwd, "add", ".");
    await git(cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const source = join(dir, "scene-source");
  await mkdir(source);
  await git(source, "init", "-q");
  const assets = join(source, "assets");
  for (const { sceneId } of catalog.rooms) {
    const scene = join(assets, "scenes", sceneId);
    await mkdir(scene, { recursive: true });
    await writeFile(join(scene, "scene.json"), JSON.stringify({ sceneId, glbPath: "scene.glb" }));
    await writeFile(join(scene, "scene.glb"), `A fixture ${sceneId}`);
  }
  await writeFile(join(assets, "manifest.json"), JSON.stringify({
    schemaVersion: 1, scenesRoot: "scenes", scenes: catalog.rooms.map(({ sceneId }) => ({ sceneId, sceneDir: sceneId }))
  }));
  const packageRelease = async (name) => {
    const assetSha = await commit(source, name);
    const output = join(dir, name);
    await exec("python3", ["-B", join(root, "tools/private-scene-release.py"), "pack", "--source", source,
      "--asset-sha", assetSha, "--output", output], { env });
    const descriptor = JSON.parse(await readFile(join(output, "release.json"), "utf8"));
    const { createHash } = await import("node:crypto");
    const bytes = await readFile(join(output, "release.json"));
    const lock = { schemaVersion: 1, assetSha,
      descriptor: { key: `private-scenes/releases/${assetSha}/release.json`, bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex") },
      archive: descriptor.archive, inventory: descriptor.inventory };
    for (const [key, file] of [[lock.descriptor.key, "release.json"], [lock.archive.key, "bundle.tar.gz"]]) {
      const target = join(dir, "s3/objects", key);
      await mkdir(join(target, ".."), { recursive: true });
      await copyFile(join(output, file), target);
    }
    return lock;
  };
  const assetA = await packageRelease("package-a");
  await writeFile(join(assets, "scenes", catalog.rooms[0].sceneId, "scene.glb"), "B candidate bytes");
  const assetB = await packageRelease("package-b");
  await rm(source, { recursive: true }); // Neither .git nor a scene source remains.

  const bin = join(dir, "bin");
  await mkdir(bin);
  await exec("python3", ["-B", "-c", `
import importlib.util,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location("fixtures",sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
Path(sys.argv[2]).write_text(m.FAKE_AWS)
Path(sys.argv[2]).chmod(0o700)
`, join(root, "tools/private-scene-release.test.py"), join(bin, "aws")], { env });
  await writeFile(join(bin, "ssh"), sshFixture, { mode: 0o700 });
  await writeFile(join(bin, "docker"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  await writeFile(join(dir, "host-fixture.py"), hostFixture);

  const origin = join(dir, "platform-origin");
  await mkdir(join(origin, "infra/docker"), { recursive: true });
  await git(origin, "init", "-q");
  await writeFile(join(origin, "infra/docker/compose.staging.yml"), "# VRATA_STAGING_SCENE_ROOT\nservices: {}\n");
  await writeFile(join(origin, "infra/docker/staging-scene-catalog.json"), JSON.stringify(catalog));
  await writeFile(join(origin, "infra/docker/template-rollout.json"), JSON.stringify({
    schemaVersion: 1, templateSchema: 2, referenceTemplateVersions: ["1.0.0", "2.0.0"], roomPagesPolicy: 1
  }));
  await writeFile(join(origin, ".gitignore"), "infra/docker/.env.staging\n");
  await mkdir(join(origin, "tools"));
  await copyFile(join(root, "tools/patch-staging-scene-bundles.mjs"), join(origin, "tools/patch-staging-scene-bundles.mjs"));
  const old = await commit(origin, "old target without release helper or lock");
  const lockPath = join(origin, "infra/docker/private-scene-release.lock.json");
  await writeFile(lockPath, JSON.stringify(assetA));
  const a = await commit(origin, "candidate A");
  await writeFile(lockPath, JSON.stringify(assetB));
  // A target's helper must not replace the protocol retained from the workflow.
  await writeFile(join(origin, "tools/private-scene-release.py"), "raise AssertionError('wrong protocol')\n");
  const b = await commit(origin, "candidate B");
  const runner = join(dir, "runner");
  const host = join(dir, "host");
  for (const destination of [runner, host]) await exec("git", ["clone", "-q", origin, destination], { env });
  const stateDir = `${host}-stage-state`;
  await writeFile(join(host, "infra/docker/.env.staging"), [
    "LIVEKIT_NODE_IP=203.0.113.10", "VRATA_STAGING_PUBLIC_IP=203.0.113.10",
    "API_IMAGE_REPO=registry.invalid/api", "ROOM_STATE_IMAGE_REPO=registry.invalid/room-state", ""
  ].join("\n"));
  const accepted = (...args) => exec("python3", ["-B", join(root, "tools/staging-accepted-release.py"),
    ...args, "--root", host], { env });
  await accepted("designate", "--public-ip", "203.0.113.10");

  const rooms = new Map();
  const httpEvents = [];
  let baseUrl;
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, baseUrl).pathname;
    httpEvents.push(`${request.method}:${path}`);
    response.setHeader("content-type", "application/json");
    const send = (value, status = 200) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    if (path.startsWith("/api/rooms/")) {
      if (request.headers["x-vrata-admin-token"] !== "fixture-admin") return send({}, 403);
      const id = path.split("/").at(-1);
      if (request.method === "PATCH") {
        let body = "";
        for await (const chunk of request) body += chunk;
        rooms.set(id, JSON.parse(body).sceneBundleUrl);
      }
      return send({ roomId: id, sceneBundleUrl: rooms.get(id) });
    }
    if (path.endsWith("scene.json")) return send({ glbPath: "scene.glb" });
    return send({ ok: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  for (const { roomId, sceneId } of catalog.rooms) rooms.set(roomId, `${baseUrl}/assets/scenes/${sceneId}/${a}/scene.json`);
  Object.assign(env, {
    PATH: `${bin}:${env.PATH}`, RUNNER_TEMP: dir, GITHUB_ENV: join(dir, "github-env"),
    GITHUB_OUTPUT: join(dir, "github-output"), GITHUB_SHA: "e".repeat(40), GITHUB_RUN_ID: "101", GITHUB_RUN_ATTEMPT: "1",
    STAGING_APP_DIR: host, STAGING_SSH_HOST: "fixture", STAGING_SSH_USER: "fixture",
    BASE_URL: baseUrl, STAGING_ADMIN_TOKEN: "fixture-admin", STAGING_ASSET_BASE_URL: baseUrl,
    YCR_USERNAME: "fixture", YCR_PASSWORD: "fixture-password", BOOTSTRAP: "true",
    FIXTURE_HOST: join(dir, "host-fixture.py"), SSH_EVENTS: join(dir, "ssh-events.jsonl"),
    VRATA_SCENES_S3_ENDPOINT: "https://s3.example.invalid", VRATA_SCENES_S3_REGION: "region-1",
    VRATA_SCENES_S3_BUCKET: "private-bucket", FAKE_S3: join(dir, "s3"),
    BOUND_ASSET_SHA: "", FORCE_FAIL: "false", STAGING_SCENE_BUNDLE_PATCH_REPORT: join(dir, "patch.json")
  });
  const run = async (name, { cwd = runner, reader = false } = {}) => {
    const result = await exec("bash", ["-e", "-o", "pipefail", "-c", script(name)
      .replaceAll("${{ steps.previous.outputs.previous_sha }}", env.PREVIOUS_SHA ?? "")],
    { cwd, env: reader ? { ...env, AWS_ACCESS_KEY_ID: "fixture-reader", AWS_SECRET_ACCESS_KEY: "fixture-secret" } : env, timeout: 20000 });
    try {
      for (const line of (await readFile(env.GITHUB_ENV, "utf8")).trim().split("\n")) {
        const index = line.indexOf("=");
        if (index > 0) env[line.slice(0, index)] = line.slice(index + 1);
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    return result;
  };
  await run("Prepare scene rollback helper", { cwd: root });
  // A designated host has these helpers already, independently of candidate checkout.
  await exec("cp", ["-a", join(dir, "vrata-scene-rollback"), join(stateDir, "bootstrap-tools")], { env });
  const select = async (image, runId) => {
    env.SHA = image; env.GITHUB_RUN_ID = runId; env.STAGING_SCENE_BUNDLE_VERSION = image;
    await writeFile(env.GITHUB_OUTPUT, "");
    await run("Prepare host protocol and read accepted state");
    const output = Object.fromEntries((await readFile(env.GITHUB_OUTPUT, "utf8")).trim().split("\n").map(line => line.split("=")));
    env.BOUND_ASSET_SHA = output.asset_sha ?? ""; env.PREVIOUS_SHA = output.previous_sha ?? "";
    await run("Sync workspace to deploy SHA");
  };
  const fetch = () => run("Fetch pinned private scene release", { reader: true });
  const readState = async () => ({
    accepted: await readFile(join(stateDir, "accepted-release.json"), "utf8"),
    active: await readlink(join(stateDir, "active")),
    running: await readFile(join(stateDir, "running-image"), "utf8"),
    urls: [...rooms.entries()]
  });
  const bootstrap = async () => {
    await select(a, "101"); await fetch(); await run("Upload candidate source without replacing accepted files");
    await run("Roll out staging images"); await run("Verification gate");
    await run("Publish accepted release and finalize catalog");
    env.BOOTSTRAP = "false";
    assert.equal((await readFile(join(host, "infra/docker/.template-wave2-rollback-sha"), "utf8")).trim(), a);
  };
  return { dir, runner, host, stateDir, env, a, b, old, assetA, assetB, run, select, fetch, bootstrap, readState,
    rooms, httpEvents, accepted, git };
}

test("S3 refusal or absent historical descriptor fails before upload/rollout without newer-lock fallback", async t => {
  const f = await fixture(t);
  await f.bootstrap();
  const before = await f.readState();
  await rm(join(f.dir, "private-scene-source"), { recursive: true });
  await f.select(f.b, "201");
  f.env.FAKE_MODE = "denied";
  const eventsBefore = await readFile(f.env.SSH_EVENTS, "utf8");
  await assert.rejects(f.fetch(), error => {
    assert.doesNotMatch(error.stderr, /fixture-secret|fixture-reader/);
    return error.code === 1;
  });
  assert.equal(await readFile(f.env.SSH_EVENTS, "utf8"), eventsBefore, "no SSH/source upload after failed fetch");
  await assert.rejects(stat(join(f.dir, "private-scene-source")), { code: "ENOENT" });
  assert.deepEqual(await f.readState(), before);

  delete f.env.FAKE_MODE;
  await f.accepted("bind-assets", "--image-sha", f.b, "--asset-sha", "f".repeat(40));
  await f.select(f.b, "202"); // B has a valid, available new lock, but a historical binding wins.
  await assert.rejects(f.fetch(), { code: 1 });
  const events = (await readFile(join(f.dir, "s3/events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(events.at(-1).key, `private-scenes/releases/${"f".repeat(40)}/release.json`);
  assert(!events.some(event => event.key === f.assetB.archive.key));
  assert.deepEqual(await f.readState(), before);
});

test("incompatible candidate reader leaves the accepted S3 snapshot and checkout untouched", async t => {
  const f = await fixture(t);
  await f.bootstrap();
  const before = await f.readState();
  await rm(join(f.dir, "private-scene-source"), { recursive: true });
  await f.select(f.b, "301");
  await f.fetch();
  await f.run("Upload candidate source without replacing accepted files");
  f.env.FIXTURE_V1_IMAGE = `registry.invalid/room-state:${f.b}`;
  await assert.rejects(f.run("Roll out staging images"), error => {
    assert.match(error.stderr, /staging_room_plugin_incompatible:room-state/);
    return error.code === 1;
  });
  assert.equal(await f.git(f.host, "rev-parse", "HEAD"), f.a);
  await assert.rejects(stat(join(f.stateDir, "attempts/301-1/previous.json")), { code: "ENOENT" });
  assert.deepEqual(await f.readState(), before);
});

test("actual S3 source/SSH/host snapshot pipeline restores A bytes and URLs after B fails its gate", async t => {
  const f = await fixture(t);
  await f.bootstrap();
  const before = await f.readState();
  await rm(join(f.dir, "private-scene-source"), { recursive: true });
  await f.select(f.b, "401");
  await f.fetch();
  assert.equal(f.env.ASSET_SHA, f.assetB.assetSha);
  await f.run("Upload candidate source without replacing accepted files");
  await f.run("Capture pre-rollout scene URLs");
  const pointers = await readFile(join(f.dir, "vrata-scene-bundle-snapshot.json"), "utf8");
  assert.equal(await readFile(join(f.stateDir, "attempts/401-1/scene-urls.json"), "utf8"), pointers);
  await f.run("Roll out staging images");
  await f.run("Patch canonical staging scene bundles");
  const glb = join(f.stateDir, "active/public/assets/scenes", catalog.rooms[0].sceneId, "scene.glb");
  assert.equal(await readFile(glb, "utf8"), "B candidate bytes");
  const candidate = await f.readState();
  assert.equal(candidate.accepted, before.accepted);
  assert.equal(candidate.running, f.b);
  assert.notDeepEqual(candidate.urls, before.urls);
  f.env.FORCE_FAIL = "true";
  await assert.rejects(f.run("Verification gate"), { code: 1 });
  await f.run("Roll back failed deploy");
  assert.deepEqual(await f.readState(), before);
  assert.match(await readFile(glb, "utf8"), /^A fixture/);
  const binding = JSON.parse((await f.accepted("asset-binding", "--image-sha", f.b)).stdout);
  assert.equal(binding.binding.assetSha, f.assetB.assetSha, "failed gate must retain candidate binding");
  await assert.rejects(f.run("Fail after rollback"), { code: 1 });
  assert(f.httpEvents.filter(event => event.startsWith("PATCH:")).length >= 4);
});

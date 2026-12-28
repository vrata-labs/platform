import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const publicRoot = fileURLToPath(new URL("../apps/runtime-web/public/", import.meta.url));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const archiveName = version => `vrata-room-plugin-sdk-${version}.tgz`;
const pinned = {
  "0.1.0": "c301002fb1fdbd3eb1c4aad396adef4e0160d450051f1a3ee5e9ae84b66a7896",
  "0.2.0": "22789546969b069aa48b690558609c85ddd17107ed7f25c0359452c466995d89",
  "0.3.0": "98c93868d4efd7089a1700d6337633770da9901905707204b3f677ddd85c8f9f"
};

async function readReleases() {
  const manifest = JSON.parse(await readFile(join(publicRoot, "assets/plugin-sdk/releases.json"), "utf8"));
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(Array.isArray(manifest.releases) && manifest.releases.length > 0);
  const sdk = JSON.parse(await readFile(new URL("../packages/room-plugin-sdk/package.json", import.meta.url), "utf8"));
  assert.equal(manifest.current, sdk.version);
  const versions = new Map();
  for (const release of manifest.releases) {
    assert.equal(release.package, "@vrata/room-plugin-sdk");
    assert.match(release.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
    assert.match(release.sha256, /^[a-f0-9]{64}$/);
    assert.equal(release.url, `/assets/plugin-sdk/${release.version}/${release.sha256}/${archiveName(release.version)}`);
    assert.ok(!versions.has(release.version), "duplicate SDK version");
    versions.set(release.version, release.sha256);
  }
  for (const [version, digest] of Object.entries(pinned)) assert.equal(versions.get(version), digest);
  assert.ok(versions.has(manifest.current));
  return manifest;
}

async function archiveText(archive, member) {
  const { stdout } = await run("tar", ["-xOf", archive, member], { encoding: "utf8", timeout: 10_000 });
  return stdout;
}

test("published SDK releases pin real archive bytes, CLI, public declarations and standalone example dependencies", async t => {
  const { current, releases } = await readReleases();
  for (const release of releases) {
    const archive = join(publicRoot, release.url.slice(1));
    const bytes = await readFile(archive);
    assert.ok(bytes.length > 0 && bytes.length <= 1024 * 1024, "SDK download must be nonempty and at most 1 MiB");
    assert.equal(sha256(bytes), release.sha256, "published archive does not match its immutable digest");

    const published = JSON.parse(await archiveText(archive, "package/package.json"));
    const { stdout } = await run("tar", ["-tzf", archive], { encoding: "utf8", timeout: 10_000 });
    const files = new Set(stdout.trim().split("\n"));
    assert.equal(published.name, release.package);
    assert.equal(published.version, release.version);
    assert.equal(published.type, "module");
    assert.equal(published.types, "./dist/index.d.ts");
    assert.deepEqual(published.exports, {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js", require: "./dist/commonjs/index.js", default: "./dist/index.js" },
      "./artifact": { types: "./dist/artifact.d.ts", import: "./dist/artifact.js", require: "./dist/commonjs/artifact.js", default: "./dist/artifact.js" },
      "./package.json": "./package.json"
    });
    for (const entry of Object.values(published.exports)) {
      for (const target of typeof entry === "string" ? [entry] : Object.values(entry)) {
        assert.ok(files.has(`package/${target.slice(2)}`), `archive is missing public export ${target}`);
      }
    }
    assert.deepEqual(published.bin, { "vrata-room-plugin": "dist/cli.js" });
    assert.deepEqual(JSON.parse(await archiveText(archive, "package/dist/commonjs/package.json")), { type: "commonjs" });
    assert.ok(files.has("package/dist/cli.js"));
    assert.ok((await archiveText(archive, "package/dist/cli.js")).startsWith("#!/usr/bin/env node\n"));
    assert.deepEqual(published.dependencies, { acorn: "8.18.0", esbuild: "0.25.12" });
    for (const example of ["welcome-status", "auto-seat"]) {
      const examplePackage = JSON.parse(await archiveText(archive, `package/examples/${example}/package.json`));
      assert.deepEqual(examplePackage.dependencies, { "@vrata/room-plugin-sdk": `file:./${archiveName(release.version)}` });
      assert.ok(files.has(`package/examples/${example}/build.mjs`));
    }
    if (release.version !== current) continue;
    const root = await mkdtemp(join(tmpdir(), "vrata-sdk-release-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await run("tar", ["-xzf", archive, "-C", root, "package/examples"]);
    for (const name of ["welcome-status", "auto-seat", "local-trainer", "public-chart", "chess", "machine", "vodohod"]) {
      await t.test(`${name}: standalone CLI, ESM and CommonJS`, async () => {
        const cwd = join(root, "package/examples", name);
        const file = archiveName(current);
        const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
        assert.deepEqual(pkg.dependencies, { [release.package]: `file:./${file}` });
        await copyFile(archive, join(cwd, file));
        const options = { cwd, timeout: 120_000, env: {
          HOME: root, TMPDIR: root, PATH: process.env.PATH, npm_config_ignore_scripts: "true"
        } };
        await run("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline"], options);
        const lock = JSON.parse(await readFile(join(cwd, "package-lock.json"), "utf8"));
        assert.equal(lock.packages[`node_modules/${release.package}`].resolved, `file:${file}`);
        assert.ok(Object.values(lock.packages).every(row => !row.link));
        const artifact = `${name === "public-chart" ? "chart" : name === "local-trainer" ? "trainer" : name}.vrata-plugin.json`;
        // Some v1 examples ship their output. Require a fresh build with this SDK.
        await rm(join(cwd, artifact), { force: true });
        await run("npm", ["run", "build"], options);
        const cli = join(cwd, "node_modules/.bin/vrata-room-plugin");
        const result = JSON.parse((await run(cli, ["validate", artifact], options)).stdout);
        assert.equal(result.ok, true);
        assert.equal(result.artifactSha256, sha256(await readFile(join(cwd, artifact))));
        await run(process.execPath, ["--input-type=module", "-e", `
          import { createRequire } from "node:module";
          import { readFileSync } from "node:fs";
          import assert from "node:assert/strict";
          import * as sdk from "@vrata/room-plugin-sdk";
          import * as tools from "@vrata/room-plugin-sdk/artifact";
          const require = createRequire(import.meta.url);
          const bytes = readFileSync(process.argv[1]);
          for (const [api, validator] of [[sdk, tools], [require("@vrata/room-plugin-sdk"), require("@vrata/room-plugin-sdk/artifact")]]) {
            const v1 = process.argv[3] === "v1";
            const parse = v1 ? api.parseRoomPluginArtifactEnvelope : api.parseRoomPluginV2ArtifactEnvelope;
            const validate = v1 ? validator.validateRoomPluginArtifact : validator.validateRoomPluginV2Artifact;
            const parsed = parse(bytes);
            const checked = validate(bytes, process.argv[2]);
            assert.deepEqual(checked.artifact, parsed.artifact);
          }
        `, artifact, result.artifactSha256, ["welcome-status", "auto-seat"].includes(name) ? "v1" : "v2"], options);
      });
    }
  }
});

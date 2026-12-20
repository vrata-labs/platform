import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { ROOM_PLUGIN_READER_SQL, ROOM_RECORD_SCHEMA_SQL, OWNERLESS_REFERENCE_PERSONAL_SQL } from "./identity-rollback-guard.mjs";

import {
  createBackupManifest,
  createTempBackupDir,
  main} from "./backup-restore.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const pgMount = { Type: "volume", Source: "physical-data", Target: "/var/lib/postgresql/data" };
const pgBind = `${pgMount.Source}:${pgMount.Target}`;

function rollbackFixture(t, { overrideTag, stateTag, apiFormats = "1,2", stateFormats = "1,2", external = false, legacy = false, reader = "2",
  tag = legacy ? "previous" : "a".repeat(40),
  database = "db", volume = "physical-data", candidateVolume = volume, actualFloor, multiple = false, nested = false,
  specs = [pgMount], binds = null } = {}) {
  const root = createTempBackupDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const envFile = join(root, "current.env");
  const backup = join(root, "saved");
  const files = [join(root, "base.yml"), join(root, "override.yml")];
  const original = "IMAGE_TAG=current\nVRATA_APP_BASE_URL=http://fixture.invalid\n";
  writeFileSync(envFile, original);
  const calls = [];
  const id = "b".repeat(64);
  const directory = pgMount.Target;
  function scalar(sql) {
    if (sql === ROOM_PLUGIN_READER_SQL) return reader;
    if (sql === ROOM_RECORD_SCHEMA_SQL) return "true";
    if (sql === OWNERLESS_REFERENCE_PERSONAL_SQL) return "false";
    if (sql.startsWith("select minimum_protocol")) return "1";
    if (sql.startsWith("select exists(select 1 from pg_attribute")) return "false";
    if (sql.startsWith("select to_regclass(")) return String(!legacy && !sql.includes("room_identity_authority_v2"));
    throw new Error("unexpected_sql");
  }
  const operations = {
    docker(args, env) {
      assert.equal(readFileSync(envFile, "utf8"), original);
      if (args[0] === "pull") {
        calls.push(args);
        return "";
      }
      if (args[0] === "image") {
        assert.equal(args[3], "{{json .Config.Labels}}");
        calls.push(["inspect", args[4]]);
        return JSON.stringify({ "io.vrata.room-plugin-formats": args[4].includes("/state:") ? stateFormats : apiFormats });
      }
      if (args[0] === "container") {
        assert.deepEqual(args.slice(1), ["inspect", "--format",
          '[{{json .Mounts}},{{json (index .HostConfig "Mounts")}},{{json (index .HostConfig "Binds")}}]', id]);
        const mounts = [{ Type: "volume", Name: "physical-data", Destination: directory, RW: true }];
        if (nested) mounts.push({ Type: "bind", Destination: `${directory}/base` });
        return JSON.stringify([mounts, specs, binds]);
      }
      if (args[0] === "exec") {
        assert.equal(args[1], id);
        assert.match(args[4], /test "\$POSTGRES_DB" = "\$2"/);
        if (args.at(-3) !== "db") throw new Error("stale_container");
        assert.deepEqual(args.slice(-4, -1), ["user", "db", directory]);
        const sql = args.at(-1).match(/^select json_build_array\(current_database\(\), current_user, current_setting\('data_directory'\), \((.*)\)::text\)$/s)[1];
        const identity = sql === ROOM_PLUGIN_READER_SQL && actualFloor ? actualFloor : ["db", "user", directory];
        return JSON.stringify([...identity, scalar(sql)]);
      }
      assert.deepEqual(args.slice(3, 7), ["-f", files[0], "-f", files[1]]);
      if (args[7] === "ps") {
        assert.equal(args[2], envFile);
        assert.deepEqual(args.slice(8), ["--status", "running", "--no-trunc", "-q", "postgres"]);
        return multiple ? `${id}\n${"c".repeat(64)}` : id;
      }
      assert.equal(args[7], "config");
      const effective = env?.IMAGE_TAG ?? overrideTag ?? readFileSync(args[2], "utf8").match(/^IMAGE_TAG=(.*)$/m)[1];
      if (args.includes("--environment")) return `IMAGE_TAG=${effective}\n`;
      return JSON.stringify({ name: "fixture", volumes: { data: { name: args[2] === envFile ? volume : candidateVolume } }, services: {
        api: { image: `custom/api:${effective}`, environment: {
          POSTGRES_URL: external && args[2] === envFile ? "postgres://user@other/db" : `postgres://user@postgres/${database}`
        } },
        "room-state": { image: `custom/state:${stateTag ?? effective}`, pull_policy: "always" },
        "remote-browser": { image: `custom/browser:${effective}` },
        postgres: { image: "postgres:16", environment: { POSTGRES_USER: "user", POSTGRES_DB: database },
          volumes: [{ type: "volume", source: "data", target: directory }] },
        proxy: { image: "proxy:1", pull_policy: "always" },
        worker: { image: `custom/api:${effective}` }
      } });
    },
    runCompose(compose, args) {
      assert.deepEqual(compose.composeFiles, files);
      assert.equal(readFileSync(compose.envFile, "utf8"), original.replace("current", tag));
      if (args[0] === "up") assert.equal(compose.envFile, envFile);
      calls.push(args);
    },
    smoke() { calls.push(["smoke"]); }
  };
  return {
    calls, tag,
    run: () => main(["rollback", "--confirm-rollback", "--previous-image-tag", tag, "--env-file", envFile,
      "--rollback-env-dir", backup, ...files.flatMap(file => ["--compose-file", file])], operations),
    unchanged() {
      assert.equal(readFileSync(envFile, "utf8"), original);
      assert.equal(existsSync(backup), false);
      assert.ok(calls.every(([command]) => ["pull", "inspect"].includes(command)));
    }
  };
}

test("rollback rejects effective overrides and incompatible readers before saving or changing env", async t => {
  for (const [options, error] of [
    [{ tag: "0.1.0", reader: "1", apiFormats: "2" }, /room_plugin_rollback_incompatible:api/],
    [{ tag: "0.1.0", reader: "1", stateFormats: "2" }, /room_plugin_rollback_incompatible:room-state/],
    [{ tag: "latest", reader: "1" }, /invalid_image_tag/],
    [{ tag: "0.1.0", reader: "2" }, /identity_rollback_requires_immutable_sha/],
    [{ external: true }, /requires_matching_bundled_database/],
    [{ overrideTag: "current" }, /image_tag_mismatch/],
    [{ stateTag: "other" }, /image_tag_mismatch/],
    [{ stateFormats: "1" }, /room_plugin_rollback_incompatible:room-state/]
  ]) {
    const fixture = rollbackFixture(t, options);
    await assert.rejects(fixture.run(), error);
    fixture.unchanged();
  }
});

test("rollback binds the floor to the running database and physical volume before changing env", async t => {
  for (const options of [
    { database: "renamed" }, { volume: "other" }, { candidateVolume: "other" }, { volume: null },
    { multiple: true }, { nested: true },
    { actualFloor: ["other", "user", "/var/lib/postgresql/data"] },
    { actualFloor: ["db", "other", "/var/lib/postgresql/data"] },
    { actualFloor: ["db", "user", "/other"] }
  ]) {
    const fixture = rollbackFixture(t, options);
    await assert.rejects(fixture.run(), { message: "identity_rollout_requires_matching_bundled_database" });
    fixture.unchanged();
    assert.deepEqual(fixture.calls, []);
  }
});

test("rollback rejects a subpath or ambiguous HostConfig even with identical effective mounts", async t => {
  for (const options of [
    { specs: [{ ...pgMount, VolumeOptions: { Subpath: "other-cluster" } }] },
    { specs: [{ ...pgMount, VolumeOptions: { Subpath: null } }] },
    { specs: [{ ...pgMount, Source: "other" }] },
    { specs: null },
    { specs: [pgMount, pgMount] },
    { binds: [`${pgBind}:rw`] },
    { specs: null, binds: [`other:${pgMount.Target}:rw`] },
    { specs: [], binds: [pgBind, pgBind] },
    { specs: [], binds: [`${pgBind}:unknown`] }
  ]) {
    const fixture = rollbackFixture(t, options);
    await assert.rejects(fixture.run(), { message: "identity_rollout_requires_matching_bundled_database" });
    fixture.unchanged();
    assert.deepEqual(fixture.calls, []);
  }
});

test("rollback checks merged images once and starts the whole stack without pulling them again", async t => {
  for (const options of [
    {}, { reader: "1", stateFormats: "1" }, { legacy: true },
    { tag: "0.1.0", reader: "1", apiFormats: "1", stateFormats: "1" },
    { specs: [{ ...pgMount, VolumeOptions: { Subpath: "" } }], binds: ["/opt/init:/docker-entrypoint-initdb.d:ro"] },
    { specs: null, binds: [`${pgBind}:rw`] },
    { specs: [], binds: [pgBind] }
  ]) {
    const { run, calls, tag } = rollbackFixture(t, options);
    await run();
    assert.deepEqual(calls, [
      ["pull", `custom/api:${tag}`], ["pull", `custom/state:${tag}`],
      ...(options.legacy ? [] : [["inspect", `custom/api:${tag}`], ["inspect", `custom/state:${tag}`]]),
      ["pull", `custom/browser:${tag}`], ["pull", "--policy", "missing", "postgres"], ["pull", "proxy"],
      ["up", "-d", "--no-build", "--pull", "never"], ["smoke"]
    ]);
  }
});

const pluginBytes = Buffer.from('{"manifest":{"id":"fixture"},"source":"export default {}"}\n');
const pluginKey = `room-plugins/74656e616e74/726f6f6d/00000000-0000-4000-8000-000000000001/${hash(pluginBytes)}.vrata-plugin.json`;
const publicKey = "scenes/demo/scene.json";
const restorePrefix = "SET LOCAL client_encoding TO 'UTF8';\nSET LOCAL standard_conforming_strings TO on;\n";

function pluginDump(storage, rows = [{ state: "ready" }]) {
  const columns = ["storage_key", "state", "byte_length", "artifact_sha256", "backend_fingerprint"];
  const fingerprint = storage && hash(JSON.stringify(["s3-v1", storage.MINIO_ENDPOINT, storage.SCENE_BUNDLE_S3_REGION, storage.ROOM_PLUGIN_BUCKET]));
  return `COPY public.room_plugin_packages (${columns.join(", ")}) FROM stdin;\n` + rows.map(row =>
    [row.key ?? pluginKey, row.state, pluginBytes.length, hash(pluginBytes), row.fingerprint ?? fingerprint ?? "\\N"].join("\t") + "\n").join("") + "\\.\n";
}

function writeBucketExport(root, objects, policy = {}) {
  mkdirSync(join(root, "objects"), { recursive: true });
  const inventory = [];
  for (const [key, bytes] of objects) {
    const file = join(root, "objects", key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    inventory.push({ status: "success", type: "file", key, size: bytes.length });
  }
  writeFileSync(join(root, "objects.jsonl"), inventory.map(entry => JSON.stringify(entry)).join("\n"));
  writeFileSync(join(root, "bucket-policy.json"), JSON.stringify(policy));
}

function fakeDeployment(t, { privateConfigured = true, rows, provider = "minio-default", profile = "selfhost" } = {}) {
  const root = createTempBackupDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const api = { MINIO_BUCKET: "public-scenes", MINIO_ENDPOINT: "http://minio:9000/", SCENE_BUNDLE_S3_REGION: "us-east-1",
    MINIO_ROOT_USER: "fixture-user", MINIO_ROOT_PASSWORD: "fixture-password", SCENE_BUNDLE_PROVIDER: provider,
    POSTGRES_URL: "postgresql://fixture-owner:fixture-password@postgres:5432/fixture",
    ...(privateConfigured ? { ROOM_PLUGIN_BUCKET: "private-plugins" } : {}) };
  const config = { services: { api: { environment: api }, "minio-bootstrap": { environment: { ...api } },
    postgres: { environment: { POSTGRES_USER: "fixture-owner", POSTGRES_DB: "fixture" } } } };
  const envFile = join(root, ".env.fixture");
  const composeFile = join(root, `compose.${profile}.yml`);
  // Deliberately no ROOM_PLUGIN_BUCKET in the env file: Compose's effective API config is authoritative.
  writeFileSync(envFile, "IMAGE_TAG=fixture\nVRATA_APP_BASE_URL=http://fixture.invalid\n");
  writeFileSync(composeFile, "services: {}\n");
  const backupDir = join(root, "backup");
  const calls = [];
  const publicObjects = new Map([[publicKey, Buffer.from('{"scene":"public"}\n')]]);
  const privateObjects = new Map(privateConfigured ? [[pluginKey, pluginBytes]] : []);
  const fixture = { root, backupDir, api, config, calls, publicObjects, privateObjects, privatePolicy: {}, restoredSql: null,
    targetCatalog: [], targetPluginEmpty: true, schemaQueries: ["CREATE TABLE public.room_plugin_state (marker integer);"],
    dump: pluginDump(privateConfigured ? api : null, rows ?? (privateConfigured ? [{ state: "ready" }] : [])) };
  const mounts = args => args.flatMap((arg, index) => arg === "-v" ? [args[index + 1]] : []);
  const mountRoot = (args, target) => mounts(args).find(value => value.endsWith(`:${target}`) || value.endsWith(`:${target}:ro`))?.split(":")[0];
  fixture.operations = {
    captureCompose(_compose, args) {
      if (args[0] === "config") { assert.deepEqual(args, ["config", "--format", "json"]); return JSON.stringify(config); }
      if (args[0] === "exec" && args[2] === "api") {
        assert.ok(args.at(-1).includes('import("./apps/api/dist/plugins/postgres-schema.js")'));
        return JSON.stringify(fixture.schemaQueries);
      }
      assert.equal(args[2], "postgres");
      if (args.at(-1).includes("from pg_class")) return JSON.stringify(fixture.targetCatalog);
      assert.ok(args.at(-1).startsWith("select not (exists(select 1 from public.room_plugin_bindings)"));
      const empty = fixture.targetPluginEmpty;
      fixture.afterReadOnlyPreflight?.();
      return empty ? "t\n" : "f\n";
    },
    runCompose(_compose, args, io = {}) {
      calls.push(args);
      if (args[0] === "images") { writeFileSync(io.stdoutFile, "fixture-images\n"); return; }
      if (args[0] === "exec" && args.includes("apps/api/dist/document-storage-move.js")) {
        assert.deepEqual(args, ["exec", "-T", "-w", "/app", "api", "node", "apps/api/dist/document-storage-move.js", "--restore"]);
        for (const [key, bytes] of [...publicObjects].filter(([key]) => key.startsWith("documents/"))) {
          privateObjects.set(key, bytes); publicObjects.delete(key);
        }
        return;
      }
      if (args[0] === "exec") {
        if (io.stdoutFile) writeFileSync(io.stdoutFile, fixture.dump);
        else {
          assert.ok(args.at(-1).includes("psql -X --single-transaction -v ON_ERROR_STOP=1"));
          const sql = readFileSync(io.stdinFile, "utf8");
          if (fixture.targetCatalog.some(row => row.name === "room_plugin_packages")) {
            const lockIndex = sql.indexOf("LOCK TABLE public.room_plugin_bindings");
            const doIndex = sql.indexOf("DO $vrata_restore$ BEGIN IF NOT");
            const recheckIndex = sql.indexOf("RAISE EXCEPTION 'legacy_restore_requires_empty_plugin_tables'");
            const dropIndex = sql.indexOf("DROP TABLE public.room_plugin_bindings;");
            assert.ok(lockIndex >= 0 && doIndex > lockIndex && recheckIndex > doIndex && dropIndex > recheckIndex,
              "actual empty-table DO recheck must execute after lock and before DROP");
            if (!fixture.targetPluginEmpty) throw new Error("legacy_restore_requires_empty_plugin_tables");
          }
          if (fixture.sqlFailure) throw new Error("injected_sql_failure");
          fixture.restoredSql = sql;
        }
        return;
      }
      assert.equal(args[0], "run");
      const script = args.at(-1);
      const isPrivate = script.includes("$ROOM_PLUGIN_BUCKET");
      const objects = isPrivate ? privateObjects : publicObjects;
      const root = mountRoot(args, "/backup");
      if (!script.includes("--remove")) {
        writeBucketExport(root, objects, isPrivate ? fixture.privatePolicy : { Statement: [{ Effect: "Allow", Principal: "*" }] });
        fixture.exportMutation?.(root, isPrivate);
        return;
      }
      if (isPrivate) {
        const noneIndex = script.indexOf("mc anonymous set none");
        const mirrorIndex = script.indexOf("mc mirror");
        assert.ok(noneIndex >= 0 && mirrorIndex > noneIndex, "private policy none must execute before loading private bytes");
        const verifyIndex = script.indexOf(`[ "$(mc anonymous get-json "vrata/$ROOM_PLUGIN_BUCKET")" = '{}' ]`);
        assert.ok(verifyIndex > noneIndex && mirrorIndex > verifyIndex, "private policy must be verified absent before loading private bytes");
        assert.equal(script.includes("anonymous set download"), false);
        assert.equal(script.includes("$MINIO_BUCKET"), false);
        if (noneIndex >= 0) fixture.privatePolicy = fixture.restorePolicy ?? {};
      } else {
        assert.ok(script.includes("anonymous set download"));
        assert.equal(script.includes("$ROOM_PLUGIN_BUCKET"), false);
      }
      objects.clear();
      const inventory = readFileSync(join(root, "objects.jsonl"), "utf8").split("\n").filter(Boolean).map(JSON.parse);
      for (const entry of inventory) objects.set(entry.key, readFileSync(join(root, "objects", entry.key)));
      const verifyRoot = mountRoot(args, "/verify");
      if (verifyRoot) {
        fixture.restoreMutation?.(objects);
        writeBucketExport(verifyRoot, objects, fixture.privatePolicy);
      }
    },
    async smoke(options) { fixture.smokeRan = true; fixture.smokeOptions = options; return { ok: true }; }
  };
  fixture.backup = () => main(["backup", "--env-file", envFile, "--compose-file", composeFile, "--backup-dir", backupDir], fixture.operations);
  fixture.restore = () => main(["restore", "--env-file", envFile, "--compose-file", composeFile, "--backup-dir", backupDir, "--confirm-restore"], fixture.operations);
  fixture.manifest = () => JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
  fixture.tamperedArchive = async dump => {
    fixture.dump = "CREATE TABLE public.rooms (room_id text);\n";
    await fixture.backup();
    fixture.dump = dump;
    writeFileSync(join(backupDir, "postgres.sql"), dump);
    const previous = fixture.manifest();
    writeFileSync(join(backupDir, "manifest.json"), JSON.stringify(await createBackupManifest({ backupDir, source: previous.source, smoke: previous.smoke })), { mode: 0o600 });
    calls.length = 0;
  };
  return fixture;
}

test("compose backup and restore preserve private plugin namespace, checksums, SQL references and public policy", async t => {
  for (const profile of ["selfhost", "production"]) {
    await t.test(profile, async t => {
      const fixture = fakeDeployment(t, { profile });
      await fixture.backup();
      const manifest = fixture.manifest();
      assert.equal(manifest.schemaVersion, 2);
      assert.equal(manifest.source.profile, profile);
      assert.equal(manifest.roomPlugins.bucket, "private-plugins");
      assert.equal(manifest.roomPlugins.publicBucket, "public-scenes");
      assert.equal(manifest.roomPlugins.metadataCount, 1);
      assert.equal(manifest.roomPlugins.anonymousPolicy, "none");
      assert.equal(manifest.artifacts.filter(artifact => artifact.kind.startsWith("room-plugin-")).length, 3);
      assert.equal(manifest.artifacts.find(artifact => artifact.kind === "room-plugin-object").sha256, hash(pluginBytes));
      assert.ok(!JSON.stringify(manifest).includes(fixture.api.MINIO_ROOT_PASSWORD));
      assert.ok(!JSON.stringify(fixture.calls).includes(fixture.api.MINIO_ROOT_PASSWORD));
      assert.ok(!JSON.stringify(manifest).includes(fixture.api.MINIO_ROOT_USER));
      fixture.privateObjects.clear(); fixture.publicObjects.clear(); fixture.privatePolicy = { Statement: [{ Effect: "Allow", Principal: "*" }] };
      fixture.privateObjects.set("stale-object", Buffer.from("stale"));
      await fixture.restore();
      assert.deepEqual(fixture.privateObjects, new Map([[pluginKey, pluginBytes]]));
      assert.deepEqual(fixture.privatePolicy, {});
      assert.equal(fixture.publicObjects.has(publicKey), true);
      assert.equal(fixture.restoredSql, `${restorePrefix}${fixture.dump}\n`);
      assert.equal(fixture.smokeRan, true);
    });
  }
});

test("private room documents are backed up with the private bucket; restored public documents are moved again", async t => {
  const fixture = fakeDeployment(t, { profile: "selfhost" });
  const privateDocument = "documents/demo-tenant/room/0d6c/agenda.pdf", legacyDocument = "documents/demo-tenant/room/7a1e/notes.pdf";
  fixture.privateObjects.set(privateDocument, Buffer.from("private document"));
  await fixture.backup();
  const artifact = fixture.manifest().artifacts.find(entry => entry.path === `room-plugins/objects/${privateDocument}`);
  assert.equal(artifact?.kind, "room-plugin-object");
  assert.equal(artifact.sha256, hash(Buffer.from("private document")));
  await fixture.restore();
  assert.equal(fixture.calls.some(args => args.includes("apps/api/dist/document-storage-move.js")), false, "nothing to move");
  assert.deepEqual(fixture.privateObjects.get(privateDocument), Buffer.from("private document"));

  // A backup from an earlier release: the document object sits in the public bucket.
  fixture.publicObjects.set(legacyDocument, Buffer.from("legacy document"));
  rmSync(fixture.backupDir, { recursive: true, force: true });
  await fixture.backup();
  fixture.calls.length = 0;
  await fixture.restore();
  const move = fixture.calls.findIndex(args => args.includes("apps/api/dist/document-storage-move.js"));
  const publicMirror = fixture.calls.findIndex(args => args[0] === "run" && args.at(-1).includes("anonymous set download"));
  assert.ok(publicMirror >= 0 && move > publicMirror, "the move runs after the public objects are restored");
  assert.equal(fixture.publicObjects.has(legacyDocument), false);
  assert.deepEqual(fixture.privateObjects.get(legacyDocument), Buffer.from("legacy document"));
});

const realFixtureFile = process.env.VRATA_TEST_BACKUP_FIXTURE_JSON;
test("real fixture backup/restore preserves plugin metadata and bytes, anonymous 403 and public scene 200", {
  skip: !realFixtureFile, timeout: 120_000
}, async () => {
  // Explicitly provisioned disposable fixture only. Never discover or provision a live deployment.
  let fixture;
  try { fixture = JSON.parse(readFileSync(realFixtureFile, "utf8")); }
  catch { throw new Error("real_fixture_invalid_json"); }
  const root = resolve(fixture.fixtureRoot);
  assert.ok(fixture.fixtureOnly === true && root.startsWith(`/tmp/opencode${sep}`), "requires an explicitly disposable fixture root");
  for (const side of [fixture.source, fixture.target]) {
    assert.ok([side.envFile, side.composeFile].every(path => resolve(path).startsWith(`${root}${sep}`)), "fixture files must stay under fixtureRoot");
    let config;
    try {
      config = JSON.parse(execFileSync("docker", ["compose", "--env-file", side.envFile, "-f", side.composeFile, "config", "--format", "json"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    } catch { throw new Error("real_fixture_compose_config_failed"); }
    assert.ok(config.name.startsWith("vrata-backup-fixture-"), "fixture Compose project needs an isolated name");
    assert.ok(Object.values(config.volumes ?? {}).every(volume => !volume.external && volume.name.startsWith("vrata-backup-fixture-")), "no shared/external fixture volumes");
    assert.ok(Object.values(config.services).every(service => (service.volumes ?? []).every(volume =>
      volume.type !== "bind" || resolve(volume.source).startsWith(`${root}${sep}`))), "bind mounts must stay under fixtureRoot");
    assert.equal(config.services.api.environment.MINIO_ENDPOINT, "http://minio:9000", "fixture storage must be internal to its Compose network");
    assert.equal(config.services["minio-bootstrap"].environment.MINIO_ENDPOINT ?? "http://minio:9000", "http://minio:9000");
  }
  for (const url of [fixture.privateAnonymousUrl, fixture.privateSignedReadUrl, fixture.publicSceneUrl, fixture.target.smokeBaseUrl]) {
    let hostname;
    try { hostname = new URL(url).hostname; } catch { throw new Error("real_fixture_invalid_url"); }
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(hostname), "real fixture URLs must be loopback only");
  }
  const fixtureFetch = async url => {
    try { return await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) }); }
    catch { throw new Error("real_fixture_read_failed"); }
  };
  const backupDir = join(root, `backup-${Date.now()}`);
  try {
    await main(["backup", "--env-file", fixture.source.envFile, "--compose-file", fixture.source.composeFile, "--backup-dir", backupDir]);
    const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
    assert.equal(manifest.schemaVersion, 2);
    assert.ok(manifest.roomPlugins.metadataCount > 0);
    assert.ok(manifest.artifacts.some(artifact => artifact.kind === "room-plugin-object" && artifact.sha256 === fixture.privateSha256));
    await main(["restore", "--env-file", fixture.target.envFile, "--compose-file", fixture.target.composeFile, "--backup-dir", backupDir,
      "--smoke-base-url", fixture.target.smokeBaseUrl, "--confirm-restore"]);
    const anonymous = await fixtureFetch(fixture.privateAnonymousUrl);
    assert.equal(anonymous.status, 403); await anonymous.body?.cancel();
    const signed = await fixtureFetch(fixture.privateSignedReadUrl);
    assert.equal(signed.status, 200);
    assert.ok(hash(Buffer.from(await signed.arrayBuffer())) === fixture.privateSha256, "restored signed private bytes must match");
    const publicScene = await fixtureFetch(fixture.publicSceneUrl);
    assert.equal(publicScene.status, 200);
    assert.ok(hash(Buffer.from(await publicScene.arrayBuffer())) === fixture.publicSceneSha256, "restored public scene bytes must match");
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { assertIdentityRollbackTarget, OWNERLESS_REFERENCE_PERSONAL_SQL, ROOM_RECORD_SCHEMA_SQL, ROOM_PLUGIN_READER_SQL } from "./identity-rollback-guard.mjs";

const imageTag = "a".repeat(40);
const options = { envFile: "test.env", composeFile: "compose.test.yml", imageTag };
function host({ floor = "2", bound = "f", policyExists = "t", authorityExists = "t", roomsExists = "t", schema = "t", ownerless = "f", apiLabel = "1", stateLabel = "1", readerLabel = "2",
  apiCodec = "2", browserCodec = "2", mediaCodec = "2", screenReconciler = "2", browser = true, browserTag = imageTag, malformed = false, database = "postgres://vrata:test-only@postgres:5432/vrata",
  pluginReader = "1", apiFormats, stateFormats, packages = policyExists, candidateTag = imageTag,
  codecColumn = "f", policyCodec = "2", codecBoundary = "", rotationColumn = "f", rotated = "f", rotationLabel = "" } = {}) {
  const mutations = [], inspections = [];
  return { mutations, inspections, run(args, env) {
    const query = args.at(-1);
    if (query === "select to_regclass('room_plugin_packages') is not null") return packages;
    if (query === ROOM_PLUGIN_READER_SQL) {
      if (pluginReader === null) throw new Error("identity_rollout_probe_failed");
      return pluginReader;
    }
    if (query === "select to_regclass('room_identity_protocol_policy') is not null") return policyExists;
    if (query === "select to_regclass('room_identity_authority_v2') is not null") return authorityExists;
    if (query === "select minimum_protocol from room_identity_protocol_policy where singleton=true") return floor;
    if (query === "select exists(select 1 from room_identity_authority_v2)") return bound;
    if (query.startsWith("select exists(select 1 from pg_attribute where attrelid=to_regclass('room_identity_protocol_policy') and attname='media_codec'")) return codecColumn;
    if (query === "select media_codec from room_identity_protocol_policy where singleton=true") return policyCodec;
    if (query.startsWith("select exists(select 1 from pg_attribute where attrelid=to_regclass('room_identity_protocol_policy') and attname='rotated_media_namespace'")) return rotationColumn;
    if (query === "select rotated_media_namespace is not null from room_identity_protocol_policy where singleton=true") return rotated;
    if (query === "select to_regclass('rooms') is not null") return roomsExists;
    if (query === ROOM_RECORD_SCHEMA_SQL) return schema;
    if (query === OWNERLESS_REFERENCE_PERSONAL_SQL) {
      if (ownerless === null) throw new Error("identity_rollout_probe_failed");
      return ownerless;
    }
    if (args.includes("--format") && args.includes("json")) {
      if (env) assert.equal(env.IMAGE_TAG, candidateTag, "candidate rendering uses an environment override, not an env-file write");
      return malformed ? "secret-containing-malformed-model" : JSON.stringify({ services: {
        api: { image: `registry/api:${env?.IMAGE_TAG ?? imageTag}`, environment: { POSTGRES_URL: database } },
        "room-state": { image: `registry/room-state:${env?.IMAGE_TAG ?? imageTag}` },
        ...(browser ? { "remote-browser": { image: `registry/remote-browser:${browserTag}` } } : {}),
        postgres: { environment: { POSTGRES_USER: "vrata", POSTGRES_DB: "vrata" } }
      } });
    }
    if (args[0] === "pull") { mutations.push([...args]); return ""; }
    if (args[0] === "image" && args[1] === "inspect") {
      inspections.push([args[3], query]);
      if (args[3] === "{{json .Config.Labels}}") return JSON.stringify({
        "io.vrata.room-plugin-formats": query.includes("/api:") ? apiFormats : stateFormats
      });
      if (args[3].includes("io.vrata.media-identity-codec")) return mediaCodec;
      if (args[3].includes("io.vrata.media-screen-reconciler")) return screenReconciler;
      if (args[3].includes("io.vrata.media-codec-boundary")) return codecBoundary;
      if (args[3].includes("io.vrata.media-namespace-rotation")) return rotationLabel;
      if (args[3].includes("io.vrata.frame-token-codec")) return query.includes("/remote-browser:") ? browserCodec : query.includes("/api:") ? apiCodec : "";
      if (args[3].includes("io.vrata.room-record-reader")) return query.includes("/api:") ? readerLabel : "";
      return query.includes("room-state:") ? stateLabel : apiLabel;
    }
    throw new Error("unexpected_command");
  } };
}

test("v1 SemVer still checks both readers and never crosses a SHA boundary", () => {
  const v1 = { floor: "1", pluginReader: "1", candidateTag: "0.1.0" };
  const target = { ...options, imageTag: v1.candidateTag };
  const compatible = host(v1);
  assertIdentityRollbackTarget(target, compatible.run);
  assert.deepEqual(compatible.inspections.map(([, image]) => image), ["registry/api:0.1.0", "registry/room-state:0.1.0"]);
  for (const change of [{ floor: "2" }, { bound: "t" }, { ownerless: "t" }, { pluginReader: "2" }]) {
    const adapter = host({ ...v1, ...change });
    assert.throws(() => assertIdentityRollbackTarget(target, adapter.run), /identity_rollback_requires_immutable_sha/);
    assert.deepEqual(adapter.mutations, []);
  }
  for (const tag of ["staging", "0.1", "0.01.0", "0.1.0-rc.01", "0.1.0-rc..1"]) {
    assert.throws(() => assertIdentityRollbackTarget({ ...options, imageTag: tag }, host(v1).run),
      /identity_rollback_requires_immutable_sha/);
  }
});

test("plugin floor is independent of identity and requires both readers even without bindings", () => {
  assertIdentityRollbackTarget(options, host({ floor: "1" }).run);
  const pair = { apiFormats: "1,2", stateFormats: "1,2", pluginReader: "2" };
  assertIdentityRollbackTarget(options, host(pair).run);
  for (const formats of [undefined, "1", "2", "1,2,3", "", null]) {
    assert.throws(() => assertIdentityRollbackTarget(options, host({ ...pair, apiFormats: formats }).run),
      /room_plugin_rollback_incompatible:api/);
    assert.throws(() => assertIdentityRollbackTarget(options, host({ ...pair, floor: "1", stateFormats: formats }).run),
      /room_plugin_rollback_incompatible:room-state/);
  }
  for (const pluginReader of ["", "3", "1\n2", null]) {
    const adapter = host({ ...pair, pluginReader });
    assert.throws(() => assertIdentityRollbackTarget(options, adapter.run), /invalid_format|probe_failed/);
    assert.deepEqual(adapter.mutations, []);
  }
  assert.throws(() => assertIdentityRollbackTarget(options, host({ packages: "f" }).run), /invalid_schema/);
});

test("activation preflight requires both compatible SHA pairs even before the first v2 row", () => {
  const activationRollbackSha = "b".repeat(40);
  const target = { ...options, activationRollbackSha };
  const checked = [];
  let badImage;
  const run = (args, env) => {
    if (args[3] === "{{json .Config.Labels}}") {
      checked.push(args.at(-1));
      return JSON.stringify({ "io.vrata.room-plugin-formats": args.at(-1) === badImage ? "1" : "1,2" });
    }
    return host({ candidateTag: env?.IMAGE_TAG, browserTag: env?.IMAGE_TAG }).run(args, env);
  };
  assertIdentityRollbackTarget(target, run);
  const expected = [activationRollbackSha, imageTag].flatMap(tag => ["api", "room-state"].map(name => `registry/${name}:${tag}`));
  assert.deepEqual(checked, expected);
  for (badImage of expected) assert.throws(() => assertIdentityRollbackTarget(target, run), /room_plugin_rollback_incompatible/);
  assert.throws(() => assertIdentityRollbackTarget(target, host({ floor: "1" }).run), /activation_requires_identity_v2/);
  assert.throws(() => assertIdentityRollbackTarget({ ...target, activationRollbackSha: "" }, run), /requires_rollback_sha/);
});

test("floor-two rollback cannot silently remove terminal user-media eviction", () => {
  for (const screenReconciler of ["", "<no value>", "0", "1", "3", "02", "2.0", "true"]) {
    assert.throws(() => assertIdentityRollbackTarget(options, host({ screenReconciler }).run), /media_rollback_requires_screen_reconciler2:api/);
    assertIdentityRollbackTarget(options, host({ floor: "1", bound: "t", screenReconciler }).run);
  }
});

test("identity boundary and reader failures keep priority over the frame-token gate", () => {
  for (const [config, code] of [
    [{ apiLabel: "", apiCodec: "1", browserCodec: "" }, "identity_rollback_below_boundary_forbidden:api"],
    [{ stateLabel: "<no value>", apiCodec: "1", browserTag: "latest" }, "identity_rollback_below_boundary_forbidden:room-state"],
    [{ readerLabel: "1", apiCodec: "1", browserCodec: "1" }, "room_record_rollback_requires_reader2:api"],
    [{ floor: "1", bound: "t", ownerless: "t", readerLabel: "", apiCodec: "" }, "room_record_rollback_requires_reader2:api"]
  ]) {
    const adapter = host(config);
    assert.throws(() => assertIdentityRollbackTarget(options, adapter.run), error => error.message === code);
    assert(adapter.inspections.every(([format]) => !format.includes("frame-token-codec")));
    assert(!adapter.mutations.some(([, image]) => image.includes("/remote-browser:")));
  }
});

import { execFileSync } from "node:child_process";
import { posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

function docker(args, env = process.env) {
  try {
    return execFileSync("docker", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 600_000, maxBuffer: 20 * 1024 * 1024 }).trim();
  } catch { throw new Error("identity_rollout_probe_failed"); }
}

// Match the reader's bound version and reference markers. Probes return scalar booleans only.
export const ROOM_RECORD_SCHEMA_SQL = "select count(*) = 9 from pg_attribute where not attisdropped and attnum > 0 and ("
  + "(attrelid = to_regclass('rooms') and attname in ('template_id', 'template_version', 'room_type', 'owner_participant_id'))"
  + " or (attrelid = to_regclass('templates') and attname in ('template_id', 'current_version'))"
  + " or (attrelid = to_regclass('template_versions') and (attname in ('template_id', 'version') or (attname = 'snapshot' and atttypid = 'jsonb'::regtype))))";
export const OWNERLESS_REFERENCE_PERSONAL_SQL = "select exists(select 1 from rooms r"
  + " left join templates t on t.template_id = r.template_id"
  + " left join template_versions tv on tv.template_id = r.template_id and tv.version = coalesce(r.template_version, t.current_version)"
  + " cross join lateral (select case when jsonb_typeof(tv.snapshot) = 'string' then (tv.snapshot #>> '{}')::jsonb else tv.snapshot end as snapshot) s"
  + " where r.room_type = 'personal' and r.owner_participant_id is null"
  + " and (s.snapshot is null or jsonb_typeof(s.snapshot) <> 'object' or s.snapshot ?| array['defaults', 'scene', 'assetLock']))";

// One snapshot, including unbound packages and tombstones. Only an absent
// policy column means legacy v1; nulls and unknown formats dominate the max.
export const ROOM_PLUGIN_READER_SQL = `select greatest(
  case
    when not (to_jsonb(p) ? 'room_plugin_schema_version') then 1
    when to_jsonb(p)->'room_plugin_schema_version' = '1'::jsonb then 1
    when to_jsonb(p)->'room_plugin_schema_version' = '2'::jsonb and minimum_protocol >= 2 then 2
    else 3 end,
  (select max(case manifest->'schemaVersion'
    when '1'::jsonb then 1 when '2'::jsonb then 2 else 3 end)
   from room_plugin_packages)
) as required_reader from room_identity_protocol_policy p where singleton=true`;

function checkPluginReader(run, image, service, required) {
  const raw = run(["image", "inspect", "--format", "{{json .Config.Labels}}", image]);
  let labels;
  try { labels = JSON.parse(raw); } catch { throw new Error("room_plugin_rollout_invalid_labels"); }
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) throw new Error("room_plugin_rollout_invalid_labels");
  const key = "io.vrata.room-plugin-formats";
  const formats = Object.hasOwn(labels, key) ? labels[key] : "1";
  if (formats !== "1,2" && !(formats === "1" && required === "1")) {
    throw new Error(`room_plugin_rollback_incompatible:${service}`);
  }
}

const databaseMismatch = "identity_rollout_requires_matching_bundled_database";

function dataVolume(model) {
  const service = model.services?.postgres;
  // Default PGDATA of the bundled postgres:16 image; an explicit override
  // must also agree with the running server and its mount.
  const directory = service?.environment?.PGDATA ?? "/var/lib/postgresql/data";
  if (typeof directory !== "string" || !directory.startsWith("/") || !Array.isArray(service?.volumes)) {
    throw new Error(databaseMismatch);
  }
  if (service.volumes.some(m => typeof m?.target !== "string")) throw new Error(databaseMismatch);
  const mounts = service.volumes.filter(({ target }) =>
    target === directory || target.startsWith(`${directory}/`) || directory.startsWith(`${target}/`));
  const mount = mounts[0];
  if (mounts.length !== 1 || mount.type !== "volume" || mount.target !== directory ||
      !mount.source || mount.volume?.subpath || mount.read_only) throw new Error(databaseMismatch);
  const name = model.volumes?.[mount.source]?.name;
  if (typeof name !== "string" || !name.trim()) throw new Error(databaseMismatch);
  return { name, directory };
}

function checkRunningVolume(run, id, { name, directory }) {
  // The effective mount does not distinguish clusters in different subpaths.
  // Docker may omit HostConfig.Mounts when Compose uses only Binds.
  const format = '[{{json .Mounts}},{{json (index .HostConfig "Mounts")}},{{json (index .HostConfig "Binds")}}]';
  let inspection;
  try { inspection = JSON.parse(run(["container", "inspect", "--format", format, id])); }
  catch { throw new Error(databaseMismatch); }
  if (!Array.isArray(inspection) || inspection.length !== 3) throw new Error(databaseMismatch);
  const [mounts, specs, binds] = inspection;
  if (!Array.isArray(mounts) || !Array.isArray(specs ?? []) || !Array.isArray(binds ?? [])) {
    throw new Error(databaseMismatch);
  }
  function overlaps(target) {
    if (typeof target !== "string" || !target.startsWith("/")) throw new Error(databaseMismatch);
    const path = posix.resolve(target);
    return path === "/" || path === directory || path.startsWith(`${directory}/`) || directory.startsWith(`${path}/`);
  }
  const data = mounts.filter(m => overlaps(m?.Destination));
  if (data.length !== 1 || data[0].Destination !== directory ||
      data[0].Type !== "volume" || data[0].Name !== name || data[0].RW !== true) throw new Error(databaseMismatch);

  const declarations = (specs ?? []).filter(m => overlaps(m?.Target));
  for (const bind of binds ?? []) {
    if (typeof bind !== "string") throw new Error(databaseMismatch);
    const parts = bind.split(":");
    const [source, target, mode] = parts;
    if (parts.length > 3 || !source) throw new Error(databaseMismatch);
    if (!overlaps(target)) continue;
    if (mode !== undefined && !mode.split(",").every(option => ["rw", "nocopy", "z", "Z"].includes(option))) {
      throw new Error(databaseMismatch);
    }
    declarations.push({ Type: "volume", Source: source, Target: target });
  }
  const [mount] = declarations;
  if (declarations.length !== 1 || mount.Type !== "volume" || mount.Source !== name ||
      mount.Target !== directory || mount.ReadOnly) throw new Error(databaseMismatch);
  const options = mount.VolumeOptions;
  if (options != null && (typeof options !== "object" || Array.isArray(options) ||
      (Object.hasOwn(options, "Subpath") && options.Subpath !== ""))) throw new Error(databaseMismatch);
}

function rollbackDatabase(run, compose, current) {
  const volume = dataVolume(current);
  const { POSTGRES_USER: role, POSTGRES_DB: database } = current.services.postgres.environment;
  const containerId = () => run([...compose, "ps", "--status", "running", "--no-trunc", "-q", "postgres"]).trim();
  const id = containerId();
  // psql accepts connection strings as -d; only a literal database name is valid here.
  if (!/^[a-f0-9]{64}$/.test(id) || !role || !database || database.includes("=") ||
      /^postgres(ql)?:\/\//i.test(database)) throw new Error(databaseMismatch);
  checkRunningVolume(run, id, volume);

  // Pin exec to the inspected container. Check the connection in the same
  // statement as each scalar, including the legacy table-existence probes.
  function sql(text) {
    const query = `select json_build_array(current_database(), current_user, current_setting('data_directory'), (${text})::text)`;
    let row;
    try {
      row = JSON.parse(run(["exec", id, "sh", "-ec",
        'test "$POSTGRES_USER" = "$1" && test "$POSTGRES_DB" = "$2" && test "$PGDATA" = "$3" || exit 1; ' +
        'unset PGOPTIONS PGSERVICE PGSERVICEFILE PGHOSTADDR; ' +
        'exec psql -XAt -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -U "$1" -d "$2" -c "$4"',
        "sh", role, database, volume.directory, query]));
    } catch { throw new Error(databaseMismatch); }
    if (!Array.isArray(row) || row.length !== 4 || row[0] !== database || row[1] !== role ||
        row[2] !== volume.directory || typeof row[3] !== "string") throw new Error(databaseMismatch);
    // PostgreSQL casts booleans to "true"/"false", unlike psql's scalar output.
    return row[3] === "true" ? "t" : row[3] === "false" ? "f" : row[3];
  }
  return { sql, matches: model => isDeepStrictEqual(dataVolume(model), volume) && containerId() === id };
}

/** Runs before a production/self-host rollback edits its env file or services. */
function isSemVerImageTag(tag) {
  // Docker tags cannot contain SemVer build metadata (+).
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9.-]+))?$/.exec(tag);
  if (!match) return false;
  return !match[4] || match[4].split(".").every(id => id !== "" && !/^0\d+$/.test(id));
}

export function assertIdentityRollbackTarget(options, run = docker) {
  const { activationRollbackSha } = options;
  if (activationRollbackSha !== undefined) {
    if (options.candidateEnvFile || !/^[a-f0-9]{40}$/.test(activationRollbackSha)) {
      throw new Error("room_plugin_activation_requires_rollback_sha");
    }
    checkTarget({ ...options, imageTag: activationRollbackSha }, run, true);
  }
  return checkTarget(options, run, activationRollbackSha !== undefined);
}

function checkTarget({ envFile, composeFile, composeFiles = [composeFile], imageTag, candidateEnvFile }, run, activating) {
  if (typeof imageTag !== "string" || imageTag === "latest" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(imageTag)) throw new Error("invalid_image_tag");
  const command = file => ["compose", "--env-file", file, ...composeFiles.flatMap(path => ["-f", path])];
  const compose = command(envFile);
  let current;
  try { current = JSON.parse(run([...compose, "config", "--format", "json"])); }
  catch { throw new Error("identity_rollout_invalid_compose_model"); }
  const api = current.services?.api?.environment ?? {}, postgres = current.services?.postgres?.environment ?? {};
  let matches = false;
  try {
    const url = new URL(api.POSTGRES_URL);
    matches = ["postgres:", "postgresql:"].includes(url.protocol) && url.hostname === "postgres" && (!url.port || url.port === "5432")
      && !url.search && !api.PGOPTIONS && decodeURIComponent(url.username) === postgres.POSTGRES_USER
      && decodeURIComponent(url.pathname.slice(1)) === postgres.POSTGRES_DB
      && !["PGHOST", "PGHOSTADDR", "PGPORT", "PGOPTIONS", "PGSERVICE", "PGSERVICEFILE"].some(key => postgres[key]);
  } catch { /* Credentials and arbitrary URL values must not reach the error. */ }
  if (!matches) throw new Error("identity_rollout_requires_matching_bundled_database");
  const live = candidateEnvFile ? rollbackDatabase(run, compose, current) : undefined;
  const sql = live?.sql ?? (text => run([...compose, "exec", "-T", "postgres", "sh", "-c",
    'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh", text]));
  const exists = (table, code = "identity_rollout_invalid_policy") => {
    const result = sql(`select to_regclass('${table}') is not null`);
    if (result !== "t" && result !== "f") throw new Error(code);
    return result === "t";
  };
  let minimum = 1, bound = false, mediaCodec = 2, namespaceRotated = false;
  const policy = exists("room_identity_protocol_policy");
  if (policy) {
    const value = sql("select minimum_protocol from room_identity_protocol_policy where singleton=true");
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("identity_rollout_invalid_policy");
    minimum = Number(value);
    // A database before the media lineage migration has the implicit codec 2.
    const column = sql("select exists(select 1 from pg_attribute where attrelid=to_regclass('room_identity_protocol_policy') and attname='media_codec' and not attisdropped)");
    if (column !== "t" && column !== "f") throw new Error("media_rollout_invalid_codec_boundary");
    if (column === "t") {
      const codec = sql("select media_codec from room_identity_protocol_policy where singleton=true");
      if (codec !== "2" && codec !== "3") throw new Error("media_rollout_invalid_codec_boundary");
      mediaCodec = Number(codec);
    }
    // A database before the rotation migration was never rotated.
    const rotation = sql("select exists(select 1 from pg_attribute where attrelid=to_regclass('room_identity_protocol_policy') and attname='rotated_media_namespace' and not attisdropped)");
    if (rotation !== "t" && rotation !== "f") throw new Error("media_rollout_invalid_namespace_rotation");
    if (rotation === "t") {
      const rotated = sql("select rotated_media_namespace is not null from room_identity_protocol_policy where singleton=true");
      if (rotated !== "t" && rotated !== "f") throw new Error("media_rollout_invalid_namespace_rotation");
      namespaceRotated = rotated === "t";
    }
  }
  const authority = exists("room_identity_authority_v2");
  if (authority) {
    const value = sql("select exists(select 1 from room_identity_authority_v2)");
    if (value !== "t" && value !== "f") throw new Error("identity_rollout_invalid_policy");
    bound = value === "t";
  }
  let ownerless = false;
  if (exists("rooms", "room_record_rollout_invalid_reference_state")) {
    if (sql(ROOM_RECORD_SCHEMA_SQL) !== "t") throw new Error("room_record_rollout_invalid_reference_state");
    const value = sql(OWNERLESS_REFERENCE_PERSONAL_SQL);
    if (value !== "t" && value !== "f") throw new Error("room_record_rollout_invalid_reference_state");
    ownerless = value === "t";
  } else if (policy || authority) throw new Error("room_record_rollout_invalid_reference_state");
  const boundary = minimum >= 2 || bound;
  // At floor two the running API may create ownerless records after this probe.
  const reader = minimum >= 2 || ownerless;
  const packages = exists("room_plugin_packages", "room_plugin_rollout_invalid_schema");
  if (packages !== policy) throw new Error("room_plugin_rollout_invalid_schema");
  const pluginReader = packages ? sql(ROOM_PLUGIN_READER_SQL) : undefined;
  if (packages && pluginReader !== "1" && pluginReader !== "2") throw new Error("room_plugin_rollout_invalid_format");
  if (activating && (!packages || minimum !== 2)) throw new Error("room_plugin_activation_requires_identity_v2");
  if (!boundary && !reader && !packages && !candidateEnvFile) return;
  const requiresSha = boundary || reader || pluginReader === "2";
  if (!/^[a-f0-9]{40}$/.test(imageTag) && (requiresSha || (packages && !isSemVerImageTag(imageTag)))) {
    throw new Error("identity_rollback_requires_immutable_sha");
  }
  // File-based rollback must see the same interpolation as up, including shell
  // overrides. The standalone probe still simulates the requested tag.
  const candidate = command(candidateEnvFile || envFile);
  if (candidateEnvFile) {
    const tags = run([...candidate, "config", "--environment"]).split(/\r?\n/).filter(line => line.startsWith("IMAGE_TAG="));
    if (tags.length !== 1 || tags[0] !== `IMAGE_TAG=${imageTag}`) throw new Error("identity_rollout_image_tag_mismatch");
  }
  let model;
  try { model = JSON.parse(run([...candidate, "config", "--format", "json"], candidateEnvFile ? undefined : { ...process.env, IMAGE_TAG: imageTag })); }
  catch { throw new Error("identity_rollout_invalid_compose_model"); }
  if (candidateEnvFile && (model.name !== current.name
    || model.services?.api?.environment?.POSTGRES_URL !== api.POSTGRES_URL
    || model.services.api.environment.PGOPTIONS
    || !isDeepStrictEqual(model.services.postgres, current.services.postgres)
    || !live.matches(model))) {
    throw new Error("identity_rollout_requires_matching_bundled_database");
  }
  const readers = candidateEnvFile || boundary || packages ? ["api", "room-state"] : ["api"];
  for (const service of readers) {
    const image = model.services?.[service]?.image;
    if (typeof image !== "string" || !image.endsWith(`:${imageTag}`)) throw new Error("identity_rollout_image_tag_mismatch");
  }
  for (const service of readers) {
    const image = model.services[service].image;
    run(["pull", image]);
    if (boundary) {
      const label = run(["image", "inspect", "--format", '{{ index .Config.Labels "io.vrata.identity-protocol-floor-guard" }}', image]);
      if (label !== "1") throw new Error(`identity_rollback_below_boundary_forbidden:${service}`);
    }
    if (service === "api" && reader) {
      const value = run(["image", "inspect", "--format", '{{ index .Config.Labels "io.vrata.room-record-reader" }}', image]);
      if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 2) throw new Error("room_record_rollback_requires_reader2:api");
    }
  }
  if (packages) {
    for (const service of ["api", "room-state"]) checkPluginReader(run, model.services[service].image, service, activating ? "2" : pluginReader);
  }
  // Frame-token v2 follows the identity boundary; checked last so boundary/reader failures keep their codes.
  if (!boundary && !candidateEnvFile) return;
  const frameCodec = (service, image) => {
    const value = run(["image", "inspect", "--format", '{{ index .Config.Labels "io.vrata.frame-token-codec" }}', image]);
    if (value !== "2") throw new Error(`frame_rollback_requires_codec2:${service}`);
  };
  if (boundary) frameCodec("api", model.services.api.image);
  // The API image also contains the paired runtime that resolves scoped media identities.
  if (minimum >= 2) {
    const value = run(["image", "inspect", "--format", '{{ index .Config.Labels "io.vrata.media-identity-codec" }}', model.services.api.image]);
    if (value !== "2") throw new Error("media_rollback_requires_identity_codec2:api");
    const reconciler = run(["image", "inspect", "--format", '{{ index .Config.Labels "io.vrata.media-screen-reconciler" }}', model.services.api.image]);
    if (reconciler !== "2") throw new Error("media_rollback_requires_screen_reconciler2:api");
    // The media codec boundary is never lowered: the target must issue the raised codec and retire older rooms.
    if (mediaCodec > 2) {
      const supported = run(["image", "inspect", "--format", '{{ index .Config.Labels "io.vrata.media-codec-boundary" }}', model.services.api.image]);
      if (!/^[1-9][0-9]*$/.test(supported) || Number(supported) < mediaCodec) throw new Error("media_rollback_below_codec_boundary_forbidden:api");
    }
    // After a rotation an older image would issue grants in the activation namespace and never retire anything.
    if (namespaceRotated) {
      const supported = run(["image", "inspect", "--format", '{{ index .Config.Labels "io.vrata.media-namespace-rotation" }}', model.services.api.image]);
      if (!/^[1-9][0-9]*$/.test(supported)) throw new Error("media_rollback_without_namespace_rotation_forbidden:api");
    }
  }
  // compose.demo-local.yml resets the optional browser; an absent consumer verifies no frame tokens.
  const browser = model.services?.["remote-browser"];
  if (browser == null) return model;
  if (typeof browser.image !== "string" || !browser.image.endsWith(`:${imageTag}`)) throw new Error("frame_rollback_requires_codec2:remote-browser");
  run(["pull", browser.image]);
  if (boundary) frameCodec("remote-browser", browser.image);
  return model;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = {};
    for (let index = 2; index < process.argv.length; index += 2) {
      const key = process.argv[index], value = process.argv[index + 1];
      if (!["--env-file", "--compose-file", "--image-tag", "--activation-rollback-sha"].includes(key) || !value || Object.hasOwn(options, key)) throw new Error("identity_rollout_invalid_arguments");
      options[key] = value;
    }
    if (!options["--env-file"] || !options["--compose-file"] || !options["--image-tag"]) throw new Error("identity_rollout_missing_arguments");
    assertIdentityRollbackTarget({ envFile: options["--env-file"], composeFile: options["--compose-file"], imageTag: options["--image-tag"],
      activationRollbackSha: options["--activation-rollback-sha"] });
    process.stdout.write("identity_rollout_preflight_passed\n");
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}

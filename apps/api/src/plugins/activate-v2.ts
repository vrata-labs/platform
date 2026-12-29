import fs from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import { roomFenceTransaction } from "../identity/fence-transaction.js";
import { identitySessionSecretReady } from "../identity/activate-v2.js";
import { raiseIdentityInTransaction } from "../identity/protocol.js";
import { PostgresStorage } from "../storage.js";
import { assertValidPluginSchemaThreshold } from "./format.js";

type Candidate = { attempt: string; candidate: string };
type Release = Candidate & { rollback: string };

// Only ReleaseHost mounts this file in the one-shot container. A bootstrap
// grant cannot authorize an upgrade, or vice versa.
async function requireGrant(database: string, release: Candidate, rollback: string | null) {
  const sha = /^[a-f0-9]{40}$/;
  if (!database || !/^\d+-[1-9]\d*$/.test(release.attempt) || !sha.test(release.candidate)
      || (rollback !== null && !sha.test(rollback))) throw new Error("room_plugin_activation_release_required");
  const path = "/run/vrata-plugin-activation.json";
  const mounts = await fs.readFile("/proc/self/mountinfo", "utf8");
  if (!mounts.split("\n").some(line => {
    const fields = line.split(" ");
    return fields[4] === path && fields[5].split(",").includes("ro");
  })) throw new Error("room_plugin_activation_release_required");
  const proof = JSON.parse(await fs.readFile(path, "utf8"));
  if (proof.bootstrap !== (rollback === null) || proof.database !== database || proof.attempt !== release.attempt
      || proof.candidate !== release.candidate || proof.rollback !== rollback || proof.formats !== "1,2") {
    throw new Error("room_plugin_activation_release_mismatch");
  }
}

/** Operator only, after validating both the candidate and the rollback readers.
 * Upload admission holds FOR SHARE on this same row until commit. */
export function activateRoomPluginsV2(pool: Pool, dryRun: boolean, expectedDatabase?: string, installation?: string,
  release?: Release) {
  return roomFenceTransaction(pool, {}, async client => {
    if (expectedDatabase !== undefined) {
      const { rows } = await client.query(`select system_identifier::text || ':' || oid::text as identity
        from pg_control_system(), pg_database where datname=current_database()`);
      if (rows[0]?.identity !== expectedDatabase) throw new Error("room_plugin_activation_database_mismatch");
    }
    if (!dryRun && installation === undefined) {
      if (!expectedDatabase || !release?.rollback) throw new Error("room_plugin_activation_release_required");
      await requireGrant(expectedDatabase, release, release.rollback);
    }
    return updateThreshold(client, dryRun, installation === undefined ? undefined : { mode: "verify", installation });
  });
}

async function updateThreshold(client: PoolClient, dryRun: boolean,
  bootstrap?: { mode: "install" | "verify"; installation: string }) {
  const policy = await client.query(`select minimum_protocol, room_plugin_schema_version,
    tableoid::text || ':' || pg_relation_filenode(tableoid)::text as installation
    from room_identity_protocol_policy where singleton=true for update`);
  if (policy.rowCount !== 1 || policy.rows[0].minimum_protocol !== 2) {
    throw new Error("room_plugin_activation_requires_identity_v2");
  }
  if (bootstrap && bootstrap.installation !== policy.rows[0].installation) {
    throw new Error("room_plugin_bootstrap_installation_mismatch");
  }
  const before = assertValidPluginSchemaThreshold(policy.rows[0].room_plugin_schema_version, 2);
  // A bootstrap retry may verify the committed installation, never raise a restored v1 policy.
  if (bootstrap?.mode === "verify" && before !== 2) throw new Error("room_plugin_bootstrap_unconfirmed");
  if (dryRun || before === 2) return { before, after: before, raised: false, dryRun };
  const result = await client.query(`update room_identity_protocol_policy set room_plugin_schema_version=2
    where singleton=true and room_plugin_schema_version=1 returning room_plugin_schema_version`);
  if (result.rowCount !== 1 || result.rows[0].room_plugin_schema_version !== 2) {
    throw new Error("room_plugin_activation_unconfirmed");
  }
  return { before, after: 2, raised: true, dryRun };
}

async function bootstrap(pool: Pool, database: string, release: Candidate) {
  if (!identitySessionSecretReady()) throw new Error("identity_activation_secret_too_short");
  const { stagingTemplateRooms } = await import(new URL("../../../../tools/seed-staging-template-fixtures.mjs", import.meta.url).href);
  const fixtures = await stagingTemplateRooms();
  if (!fixtures.length) throw new Error("staging_fixture_configuration_required");
  const installation = await new PostgresStorage(pool).bootstrapPluginDatabase(database, async (client, created) => {
    await requireGrant(database, release, null);
    await raiseIdentityInTransaction(client, 2);
    const result = await updateThreshold(client, false, { mode: "install", installation: created });
    if (!result.raised) throw new Error("room_plugin_bootstrap_not_new");
  }, fixtures);
  return { installation, after: 2, raised: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...extra] = process.argv.slice(2);
  let pool: Pool | undefined;
  try {
    const database = extra[1];
    const installation = extra[3];
    const validDatabase = extra[0] === "--database" && /^\d+:\d+$/.test(database);
    const validArguments = mode === "--verify-bootstrap"
      ? validDatabase && extra.length === 4 && extra[2] === "--installation" && /^[1-9]\d*:[1-9]\d*$/.test(installation)
      : mode === "--confirm-irreversible" || mode === "--activate-fresh-with-identity-v2"
        ? validDatabase && extra.length === (mode === "--confirm-irreversible" ? 6 : 5) && extra[2] === "--release"
        : (validDatabase && extra.length === 2) || (extra.length === 0 && mode === "--dry-run");
    if (!["--dry-run", "--confirm-irreversible", "--activate-fresh-with-identity-v2", "--verify-bootstrap"].includes(mode)
        || !process.env.POSTGRES_URL || !validArguments) {
      throw new Error("room_plugin_activation_invalid_arguments");
    }
    pool = new Pool({ connectionString: process.env.POSTGRES_URL, max: 1 });
    const result = mode === "--activate-fresh-with-identity-v2"
      ? await bootstrap(pool, database, { attempt: extra[3], candidate: extra[4] })
      : await activateRoomPluginsV2(pool, mode !== "--confirm-irreversible", database,
        mode === "--verify-bootstrap" ? installation : undefined,
        mode === "--confirm-irreversible" ? { attempt: extra[3], candidate: extra[4], rollback: extra[5] } : undefined);
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
  } catch {
    process.stdout.write('{"ok":false,"error":"room_plugin_activation_failed"}\n');
    process.exitCode = 1;
  } finally { await pool?.end(); }
}

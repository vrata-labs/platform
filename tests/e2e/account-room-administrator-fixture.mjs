import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { ACCOUNT_ROOM_ADMINISTRATOR_SCOPES } from "./apps/api/dist/integration-auth.js";
import { createIntegrationRoutes } from "./apps/api/dist/integration-routes.js";
import { PostgresStorage } from "./apps/api/dist/storage.js";
import { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion } from "./apps/api/dist/testing/integration-assertions.js";

// Evaluated from the API container's /app (or the local repository root). It
// exposes only a loopback listener for the real integration route dispatcher.
const [origin, mode, expectedSha] = process.argv.slice(1);
if (mode === "staging") {
  const sha = process.env.VRATA_DEPLOY_SHA;
  assert.ok(/^[a-f0-9]{40}$/.test(sha ?? "") && (!expectedSha || sha === expectedSha), "fixture_api_sha_mismatch");
  assert.ok(process.env.NODE_ENV === "production" && new URL(process.env.RUNTIME_BASE_URL).origin === origin,
    "fixture_runtime_origin_mismatch");
}
assert.ok(process.env.POSTGRES_URL && process.env.STATE_TOKEN_SECRET, "fixture_requires_postgres_and_state_secret");

const { Pool } = createRequire(resolve("apps/api/package.json"))("pg");
// All fixture writes use the same physical session as the liveness lock. Never
// resume on a new session: a concurrent run could already be removing our rows.
const pool = new Pool({
  connectionString: process.env.POSTGRES_URL, connectionTimeoutMillis: 10_000,
  statement_timeout: 15_000, max: 1, idleTimeoutMillis: 0
});
let connected = false;
pool.on("connect", () => {
  if (connected) process.exit(1);
  connected = true;
});
pool.on("error", () => process.exit(1));
const storage = new PostgresStorage(pool);
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulid = () => Array.from({ length: 26 }, () => alphabet[randomInt(alphabet.length)]).join("");
const tenantId = `pt_${ulid()}`;
const subject = `acct_${ulid()}`;
const worker = createIntegrationTestKey(`browser-e2e-${randomUUID()}`);
Object.assign(process.env, {
  RUNTIME_BASE_URL: origin,
  VRATA_PORTAL_MANAGED: "true",
  VRATA_INTEGRATION_KEYS: "",
  VRATA_ROOM_ADMINISTRATOR_SCOPES: "",
  VRATA_ROOM_PAGE_SCOPES: "",
  VRATA_ACCOUNT_ROOM_ADMINISTRATOR_KEYS: integrationKeysEnv([worker], ACCOUNT_ROOM_ADMINISTRATOR_SCOPES)
});
const route = createIntegrationRoutes({
  getRequestId: randomUUID,
  stateSecret: () => process.env.STATE_TOKEN_SECRET,
  logEvent: () => {} // The test reports HTTP status and error codes; credentials stay in memory.
});
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  void (route(request, response, request.method, url, storage) ?? response.writeHead(404).end());
});
const path = "/integration/v1/account-room-administrators";
const assignments = `${path}/assignments`;
const targets = new Map();
const active = new Map();
const send = result => process.stdout.write(`${JSON.stringify(result)}\n`);
const fixtureLock = "hashtextextended('vrata:e2e:account-admin:' || $1, 0)";

async function call(method, path, status, body) {
  const jti = randomUUID().replaceAll("-", "");
  const response = await fetch(new URL(path, `http://127.0.0.1:${server.address().port}`), {
    method, signal: AbortSignal.timeout(10_000), body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${signIntegrationAssertion(worker, { jti, scope: ACCOUNT_ROOM_ADMINISTRATOR_SCOPES })}`,
      "idempotency-key": randomUUID(),
      "content-type": "application/json"
    }
  });
  const result = await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${result.error?.code ?? "unexpected status"}`);
  return result;
}

async function seed() {
  const managed = {
    managedBy: worker.issuer, accessUntil: new Date(Date.now() + 600_000).toISOString(),
    graceSeconds: 0, operationId: randomUUID()
  };
  // Use the ordinary custom publication state with a scene manifest-only fixture.
  // Rendering a private model belongs to the private-custom-room browser suite.
  const version = await storage.registerPrivateSceneVersion({
    tenantId, bundleId: "administrator-browser-fixture", version: "v1", bundleVersionId: randomUUID(),
    archiveSha256: "a".repeat(64), contentHash: `sha256:${"b".repeat(64)}`, sizeBytes: 2,
    files: [{ path: "scene.json", contentType: "application/json", sha256: "c".repeat(64), sizeBytes: 2 }],
    state: "candidate", createdAt: new Date().toISOString(), validation: { issues: [] }
  });
  assert.ok(version);
  const custom = await storage.createManagedRoom({ roomId: randomUUID(), tenantId, name: "Custom administrator fixture" }, {
    ...managed, kind: "custom", customVersion: version, ownerSubject: `acct_${ulid()}`
  });
  assert.equal(await storage.publishPrivateScene(custom.roomId, version.bundleVersionId, null, randomUUID()), true);
  const demo = await storage.createManagedRoom({
    roomId: randomUUID(), tenantId, name: "Demo administrator fixture", visibility: "private", guestAllowed: false
  }, {
    ...managed, kind: "demo-instance", demoPolicyId: "administrator-browser-fixture", maxParticipants: 4, idleTimeoutSeconds: 600,
    features: { voice: true, screenShare: false, documents: false, upload: false, remoteBrowser: false }
  });
  const standalone = await storage.createRoom({
    roomId: `account-admin-e2e-${randomUUID()}`, tenantId, name: "Standalone administrator fixture",
    visibility: "unlisted", guestAllowed: false
  });
  const snapshot = await call("GET", `${path}/targets`, 200);
  for (const [kind, { roomId }] of [["custom", custom], ["demo-instance", demo], ["standalone-standard", standalone]]) {
    const target = snapshot.targets.find(target => target.roomId === roomId);
    assert.deepEqual(target, { roomId, tenantId, kind, externalSlug: kind === "standalone-standard" ? roomId : null, revision: 0 });
    targets.set(kind, target);
  }
}

async function open(kind) {
  const { roomId, revision, externalSlug } = targets.get(kind);
  const target = { roomId, tenantId, kind, subject };
  const { assignment: { assignmentId }, revision: assignedRevision } = await call("POST", assignments, 201, {
    ...target, expectedRevision: revision, ...(externalSlug ? { displayName: "Fixture account" } : {})
  });
  const assignmentPath = `${assignments}/${assignmentId}`;
  active.set(kind, { assignmentPath, target, assignedRevision });
  if (!externalSlug) {
    const denied = await call("GET", `/integration/v1/tenants/${tenantId}/rooms/${roomId}/administrators`, 403);
    assert.equal(denied.error.code, "forbidden_scope");
  }
  const { entryUrl } = await call("POST", `${assignmentPath}/entry`, 201, target);
  return { entryUrl, tenantId, roomId, externalSlug };
}

async function revoke(kind) {
  const { assignmentPath, target, assignedRevision } = active.get(kind);
  const { revision } = await call("POST", `${assignmentPath}/revoke`, 200, { ...target, expectedRevision: assignedRevision });
  assert.equal(revision, assignedRevision + 1);
  active.delete(kind);
  return { revoked: true };
}

async function transaction(run) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await run(db);
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }
}

async function registerFixture() {
  await pool.query(`select pg_advisory_lock(${fixtureLock})`, [tenantId]);
  // Register ownership atomically, before any room can become visible. Plain
  // inserts cannot take ownership of an existing tenant if the ID collides.
  await transaction(async db => {
    const name = "Room administrator browser fixture";
    await db.query("insert into tenants (tenant_id, name) values ($1,$2)", [tenantId, name]);
    await db.query(`insert into integration_tenants (tenant_id, managed_by, display_name, account_admin_fixture_key_id)
      values ($1,$2,$3,$4)`, [tenantId, worker.issuer, name, worker.kid]);
  });
}

async function cleanupFixture(ownedTenantId, ownedKeyId) {
  await transaction(async db => {
    const { rows: [{ locked }] } = await db.query(`select pg_try_advisory_xact_lock(${fixtureLock}) as locked`, [ownedTenantId]);
    if (!locked) return; // A live fixture still holds the session lock.
    const { rows: [fixture] } = await db.query(`select account_admin_fixture_key_id from integration_tenants
      where tenant_id=$1 and account_admin_fixture_key_id=$2 for update`, [ownedTenantId, ownedKeyId]);
    if (!fixture) return; // Already cleaned by another run.

    // Managed rooms have restrictive FKs so they cannot be deleted by the normal API.
    const tenant = [ownedTenantId];
    await db.query("select room_id from rooms where tenant_id=$1 order by room_id for update", tenant);
    await db.query("delete from runtime_diagnostics where room_id in (select room_id from rooms where tenant_id=$1)", tenant);
    await db.query("delete from integration_grant_identities where grant_id in (select grant_id from integration_grants where tenant_id=$1)", tenant);
    await db.query("delete from integration_grants where tenant_id=$1", tenant);
    for (const table of ["integration_room_administrators", "integration_private_room_versions"]) {
      await db.query(`delete from ${table} where room_id in (select room_id from integration_rooms where tenant_id=$1)`, tenant);
    }
    for (const table of ["integration_rooms", "integration_private_versions", "integration_tenants", "rooms", "integration_usage", "tenants"]) {
      await db.query(`delete from ${table} where tenant_id=$1`, tenant);
    }
    // Assertion JTIs use the shared issuer and already have production expiry cleanup.
    await db.query("delete from integration_operations where principal=$1", [`host-operator:${ownedKeyId}`]);
  });
}

const input = createInterface({ input: process.stdin });
let registered = false;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  assert.equal(await storage.identityProtocol.minimum(), 2, "fixture_requires_identity_v2");
  const { rows: fixtures } = await pool.query(`select tenant_id, account_admin_fixture_key_id from integration_tenants
    where account_admin_fixture_key_id is not null`);
  for (const fixture of fixtures) await cleanupFixture(fixture.tenant_id, fixture.account_admin_fixture_key_id);
  await registerFixture();
  registered = true;
  await seed();
  send({ ready: true });
  for await (const line of input) {
    const [action, kind] = line.split(" ");
    assert.ok(targets.has(kind) && (action === "open" || action === "revoke"), "unknown_fixture_command");
    send(await (action === "open" ? open(kind) : revoke(kind)));
  }
} finally {
  input.close();
  server.close();
  try { if (registered) await cleanupFixture(tenantId, worker.kid); } finally { await pool.end(); }
}

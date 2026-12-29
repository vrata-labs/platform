import { ownerConnection, motionReader } from "./external-catalog.test-helper.js";
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalPluginDescriptor, localPluginDescriptor, ROOM_PLUGIN_EXTERNAL_ACCEPT, ROOM_PLUGIN_SHARED_ACCEPT, ROOM_PLUGIN_RUNTIME_CONFIG_BYTES,
  ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, validateRoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { createRoomPluginV2Artifact, roomPluginSha256 } from "@vrata/room-plugin-sdk/artifact";
import { roomSceneManifestPath } from "@vrata/shared-types";
import { resourceGlb } from "@vrata/shared-types/testing/scene-resources";
import { createStoredZip } from "../stored-zip.js";
import { createRoomPluginArtifact, validateRoomPluginV2ClientArtifact } from "@vrata/room-plugin-sdk/artifact";
import { clientModuleReader, createRoomPluginAccess, roomModuleReader } from "./access.js";
import { bindingDescriptorSha256 } from "./access-policy.js";
import { PluginHandlerReplaced } from "./access-contracts.js";
import { IdentityStorageError } from "../identity/contracts.js";
import { RoomFenceUnavailable } from "../identity/fence-transaction.js";
import type { RoomPluginBindingDescriptorV2 } from "./contracts.js";
import { releasePackagePart } from "./package-http-service.js";
import { createMemoryRoomPlugins } from "./memory.js";
import { fixturePolicy, seedMixedLibraryFixture } from "./rw-storage-fixture.test-helper.js";
import { RoomPluginAccessError } from "./access-contracts.js";
import { httpTestBearer, pluginHttpFixture, pluginHttpRequest, pluginHttpResponse } from "./http-test-helper.js";
import { handleRoomPluginHttp } from "./http.js";
import { parsePublicInputs } from "./public-inputs.js";
import { loadPluginScene, resolveLocalPlugin } from "./local-binding.js";
import { serveStatic } from "../http-responses.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import tls from "node:tls";
import dns from "node:dns/promises";
import { externalDescriptor, readExternal } from "./external-reader.js";
import { validatePersistedRoomPluginBinding, validateRoomPluginBindingDescriptor } from "./format.js";
import { parseServerConnections, serverConnections } from "./server-connections.js";
import { releaseServerPlugins } from "./server-http.js";
import type { VerifiedRoomRequestV2 } from "../identity/http-authority.js";

const base = "https://example.test/api/rooms/room/plugins/";
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
function bindingInput(f: ReturnType<typeof pluginHttpFixture>, expectedRevision = 0) {
  return { expectedRevision, packageId: f.value.packageId, version: "1.0.0", artifactSha256: f.value.artifactSha256,
    enabled: true, config: { label: "hello" }, approvedCapabilities: ["status.set"] };
}
async function call(f: ReturnType<typeof pluginHttpFixture>, method: string, path: string,
  body?: Uint8Array, headers?: Record<string, string>) {
  const request = pluginHttpRequest(method, headers, body), result = pluginHttpResponse();
  const handled = await handleRoomPluginHttp(request, result.response, new URL(base + path), f.deps);
  return { ...result, request, handled };
}

test("mutations never release metadata or ACK to a former Host after the final author release denies", async () => {
  const f = pluginHttpFixture(), put = f.author.putBinding;
  f.author.putBinding = async (...args) => { const result = await put(...args); f.setDenial(new RoomPluginAccessError("plugin_author_forbidden")); return result; };
  const result = await call(f, "PUT", "bindings/fixture", encode(bindingInput(f)));
  assert.equal(result.captured.statusCode, 403); assert.deepEqual(result.json(), { error: "plugin_author_forbidden" });
  assert.equal(result.captured.sends, 1); assert.doesNotMatch(result.captured.bytes.toString(), /revision|bindings|packages|manifest/);
});

for (const threshold of [1, 2] as const) {
  test(`W negotiates uploads and protects hidden packages and bindings at threshold ${threshold}`, async () => {
    const f = pluginHttpFixture();
    const scope = { tenantId: "tenant", roomId: "room" };
    const adapter = createMemoryRoomPlugins(() => scope, {
      minimum: () => 2, pluginSchemaVersion: () => threshold, check: () => undefined, now: Date.now
    });
    const fixture = await seedMixedLibraryFixture(adapter.repository, scope);
    const original = await adapter.storage.readBindings(scope);
    Object.defineProperty(f.deps.storage, "roomPluginAccess", { value: adapter.access });
    const legacy = fixture.byKey.legacyWelcome.record;
    const chess = fixture.byKey.v2RoomChess;
    for (const { record, artifact } of fixture.packages) f.objects.set(record.storageKey, artifact.bytes);
    const library = (await call(f, "GET", "packages")).json();
    assert.deepEqual(Object.keys(library).sort(), ["bindings", "packages", "revision"]);
    assert.equal(library.revision, fixture.revision);
    assert.deepEqual(library.packages.map((pkg: { packageId: string }) => pkg.packageId).sort(),
      [legacy.packageId, fixture.byKey.legacyNullBackend.record.packageId].sort());
    assert.equal(library.bindings.length, 1);
    assert.equal(library.bindings[0].packageId, legacy.packageId);
    assert.ok(!("descriptor" in library.bindings[0]));
    assert.deepEqual((await call(f, "GET", "packages?schemaVersion=1")).json(), library);
    const runtime = (await call(f, "GET", "runtime")).json();
    assert.equal(runtime.schemaVersion, 1);
    assert.equal(runtime.revision, fixture.revision);
    assert.equal(runtime.bindings.length, 1);
    assert.equal(runtime.bindings[0].contentUrl, `/api/rooms/room/plugins/packages/${legacy.packageId}/content`);
    const mixed = (await call(f, "GET", "packages?schemaVersion=2", undefined,
      { authorization: httpTestBearer, accept: ROOM_PLUGIN_EXTERNAL_ACCEPT })).json();
    const previous = (await call(f, "GET", "packages?schemaVersion=2", undefined,
      { authorization: httpTestBearer, accept: ROOM_PLUGIN_SHARED_ACCEPT })).json();
    assert.deepEqual(previous.bindings, mixed.bindings.filter((b: { descriptor?: { owner: string } }) =>
      b.descriptor?.owner !== "external"));
    assert.equal(mixed.schemaVersion, 2);
    assert.equal(mixed.revision, fixture.revision);
    assert.equal(mixed.packages.length, fixture.packages.filter(p => p.record.state !== "deleted").length);
    assert.equal(mixed.bindings.length, fixture.bindings.length);
    assert.doesNotMatch(JSON.stringify(mixed), /storageKey|backendFingerprint|VRATA_ROOM_ONLY_MARKER|chess-client|export function/);
    const snapshot = (await call(f, "GET", "runtime?schemaVersion=2")).json();
    assert.equal(snapshot.schemaVersion, 2);
    assert.equal(snapshot.revision, fixture.revision);
    assert.equal(snapshot.bindings.length, 2);
    const hidden = snapshot.bindings.find((b: { schemaVersion: number }) => b.schemaVersion === 2);
    assert.equal(hidden.packageId, chess.record.packageId);
    assert.equal(hidden.available, false);
    assert.doesNotMatch(JSON.stringify(hidden), /contentUrl|config|descriptor|policyFingerprint/);
    for (const path of ["runtime?schemaVersion=3", "packages?schemaVersion=2&schemaVersion=1",
      "runtime?schemaVersion=2&room=other", `packages/${chess.record.packageId}/content?schemaVersion=2`]) {
      assert.equal((await call(f, "GET", path)).captured.statusCode, 400);
    }
    const path = `packages/${chess.record.packageId}/content`;
    const denied = await call(f, "GET", path);
    assert.equal(denied.captured.statusCode, 403);
    assert.deepEqual(denied.json(), { error: "plugin_content_not_bound" });
    noSource(denied.captured);
    const page = pluginHttpResponse();
    await handleRoomPluginHttp(pluginHttpRequest("GET"), page.response,
      new URL(`/api/v1/rooms/room/admin/plugins/${path}`, base), f.deps);
    assert.equal(page.captured.statusCode, 404);
    noSource(page.captured);
    assert.equal((await call(f, "POST", "packages", chess.artifact.bytes)).captured.statusCode, 400);
    assert.equal((await call(f, "POST", "packages?schemaVersion=2", f.bytes)).captured.statusCode, 400);
    for (const { record } of fixture.packages.filter(p => p.record.manifest.schemaVersion === 2)) {
      assert.equal((await call(f, "DELETE", `packages/${record.packageId}`)).captured.statusCode, 404);
    }
    assert.ok(!f.calls.includes("config"));
    for (const { record } of fixture.packages) {
      const retry = await call(f, "DELETE", `packages/${record.packageId}?schemaVersion=2`);
      if (record.manifest.schemaVersion === 2 && record.state === "ready" && threshold === 2) {
        assert.equal(retry.captured.statusCode, 409);
        assert.equal(retry.json().error, "plugin_package_bound");
      } else if (record.state !== "cleanup-pending") assert.equal(retry.captured.statusCode, 404);
      else assert.equal(retry.captured.statusCode, threshold === 2 ? 200 : 409);
      assert.equal(f.objects.has(record.storageKey), !(threshold === 2 && record.state === "cleanup-pending"));
    }
    const upload = await call(f, "POST", "packages?schemaVersion=2", chess.artifact.bytes);
    assert.equal(upload.captured.statusCode, threshold === 2 ? 201 : 409);
    if (threshold === 2) assert.equal(upload.json().package.packageId, chess.record.packageId);
    else assert.equal(upload.json().error, "plugin_invalid_transition");
    noSource(upload.captured);
    assert.ok(!f.calls.includes("put"));
    const content = await call(f, "GET", `packages/${legacy.packageId}/content`);
    assert.equal(content.captured.statusCode, 200);
    assert.deepEqual(content.captured.bytes, Buffer.from(fixture.byKey.legacyWelcome.artifact.bytes));
    assert.equal(content.captured.headers["x-artifact-sha256"], legacy.artifactSha256);
    assert.equal(content.captured.headers.etag, `"${legacy.artifactSha256}"`);
    await assert.rejects(adapter.storage.publishPackage(scope, fixture.byKey.v2ReservedSettled.record.packageId),
      /plugin_invalid_transition/);
    const updated = await call(f, "PUT", `bindings/${legacy.pluginId}`, encode({ expectedRevision: library.revision,
      packageId: legacy.packageId, version: legacy.version, artifactSha256: legacy.artifactSha256,
      enabled: false, approvedCapabilities: [], config: { greeting: "Updated" } }));
    assert.equal(updated.json().revision, library.revision + 1);
    const removed = await call(f, "DELETE", `bindings/${legacy.pluginId}`, encode({ expectedRevision: library.revision + 1 }));
    const expectedRevision = removed.json().revision;
    assert.equal(expectedRevision, library.revision + 2);
    assert.equal((await call(f, "DELETE", `packages/${legacy.packageId}`)).captured.statusCode, 200);
    assert.ok(!f.objects.has(legacy.storageKey));
    const pluginId = chess.record.pluginId;
    const replacement = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: pluginId, version: "9.0.0",
      displayName: "Legacy", requestedCapabilities: [], configSchema: {} }, "export function init() {}");
    const uploaded = (await call(f, "POST", "packages", replacement.bytes)).json().package;
    assert.equal(uploaded.artifactSha256, replacement.artifactSha256);
    const body = { expectedRevision, packageId: uploaded.packageId, version: uploaded.version,
      artifactSha256: uploaded.artifactSha256, enabled: false, config: {}, approvedCapabilities: [] };
    assert.equal((await call(f, "PUT", `bindings/${pluginId}`, encode(body))).captured.statusCode, 400);
    assert.equal((await call(f, "DELETE", `bindings/${pluginId}`, encode({ expectedRevision }))).captured.statusCode, 400);
    assert.equal((await call(f, "DELETE", `packages/${uploaded.packageId}`)).captured.statusCode, 200);
    assert.deepEqual(f.objects.get(chess.record.storageKey), chess.artifact.bytes);
    const remaining = await adapter.storage.readBindings(scope);
    assert.equal(remaining.revision, expectedRevision);
    assert.deepEqual(remaining.bindings, original.bindings.filter(b => b.descriptor));
    assert.deepEqual((await call(f, "GET", "runtime")).json().bindings, []);
  });
}

function noSource(response: ReturnType<typeof pluginHttpResponse>["captured"]) {
  assert.equal(response.sends, 1);
  for (const header of ["content-disposition", "x-artifact-sha256", "etag", "x-client-sha256", "x-room-sha256"]) {
    assert.equal(response.headers[header], undefined);
  }
  assert.doesNotMatch(JSON.stringify(response.headers) + response.bytes.toString(),
    /VRATA_ROOM_ONLY_MARKER|chess-client|export function|storageKey|backendFingerprint|private-object/);
}

async function contentFixture() {
  const f = pluginHttpFixture();
  const scope = { tenantId: "tenant", roomId: "room" };
  const identity = { ...scope, identityId: "identity", participantId: "participant", authEpoch: 1 };
  let revoked = false;
  const adapter = createMemoryRoomPlugins(() => scope, {
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => {
      if (revoked) throw new RoomPluginAccessError("plugin_identity_not_active");
      return { identity, role: "member" as const, permissions: [], isOwner: false };
    }
  });
  const fixture = await seedMixedLibraryFixture(adapter.repository, scope);
  Object.defineProperty(f.deps.storage, "roomPluginAccess", { value: adapter.access });
  for (const { record, artifact } of fixture.packages) f.objects.set(record.storageKey, artifact.bytes);
  const legacy = fixture.byKey.legacyWelcome.record;
  const chess = fixture.byKey.v2RoomChess;
  const binding = fixture.bindings.find(item => item.packageId === chess.record.packageId)!;
  const descriptor = binding.descriptor!;
  const policy = () => fixturePolicy(descriptor);
  const actor = { actorType: "room-session" as const, proof: identity, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 };
  const client = clientModuleReader(adapter.repository, policy, binding, actor);
  let active = true;
  const room = roomModuleReader(adapter.repository, policy, binding, target => active
    && target.tenantId === scope.tenantId && target.roomId === scope.roomId
    && target.bindingId === binding.bindingId && target.generation === binding.generation);
  const changeGeneration = (pluginId: string) => adapter.repository.transaction(scope, async tx => {
    const current = (await tx.getBinding(pluginId))!;
    await tx.saveBinding({ ...current, generation: current.generation + 1 });
  });
  return { f, adapter, scope, legacy, chess, binding, policy, actor, client, room, changeGeneration,
    revoke: () => { revoked = true; }, deactivate: () => { active = false; } };
}

test("isolated v2 delivery verifies both modules but releases only the admitted part and its hashes", async () => {
  const { f, chess, client, room, adapter, binding, policy, actor } = await contentFixture();
  const { packageId, artifactSha256, manifest } = chess.record;
  assert.ok(manifest.schemaVersion === 2);
  let releases = 0;
  await releasePackagePart(client, f.deps.getBlobs, packageId, 2, (part, metadata) => {
    assert.deepEqual(metadata, { packageId, artifactSha256 });
    assert.deepEqual(Object.keys(part).sort(), ["bytes", "clientPartSha256", "clientSha256", "sourceArtifactSha256"]);
    assert.equal(part.sourceArtifactSha256, artifactSha256);
    assert.equal(part.clientSha256, manifest.clientSha256);
    const checked = validateRoomPluginV2ClientArtifact(part.bytes, { expectedClientPartSha256: part.clientPartSha256,
      expectedClientSha256: manifest.clientSha256, expectedSourceArtifactSha256: artifactSha256 });
    assert.match(checked.artifact.client, /chess-client/);
    assert.doesNotMatch(Buffer.from(part.bytes).toString(), /VRATA_ROOM_ONLY_MARKER|export function decide/);
    releases++;
  });
  await releasePackagePart(room, f.deps.getBlobs, packageId, 2, part => {
    assert.equal(part.roomSha256, manifest.roomSha256);
    assert.match(Buffer.from(part.bytes).toString(), /VRATA_ROOM_ONLY_MARKER_CHESS/);
    assert.doesNotMatch(Buffer.from(part.bytes).toString(), /chess-client/);
    releases++;
  });
  assert.equal(releases, 2);
  const ticket = await client.prepareBoundContent(packageId);
  const denied = () => assert.fail("unexpected release");
  await assert.rejects(room.releaseBoundContent(ticket, chess.artifact.bytes, denied), /plugin_ticket_invalid/);
  assert.throws(() => clientModuleReader(adapter.repository, policy, { ...binding, roomId: "other" }, actor), /plugin_ticket_invalid/);
  const damaged = Buffer.from(chess.artifact.bytes);
  const marker = damaged.indexOf("VRATA_ROOM_ONLY_MARKER");
  assert.ok(marker >= 0);
  damaged[marker] = 65;
  await assert.rejects(client.releaseBoundContent(ticket, damaged, denied), /room_checksum_mismatch/);
});

test("v2 release rejects stale service ownership, generation and session after private reads", async () => {
  const { f, client, room, chess, changeGeneration, deactivate, revoke } = await contentFixture();
  const { packageId, pluginId, storageKey } = chess.record;
  const denied = () => assert.fail("unexpected release");
  const roomTicket = await room.prepareBoundContent(packageId);
  const clientTicket = await client.prepareBoundContent(packageId);
  const bytes = await f.blobs.read(chess.record, storageKey);
  deactivate();
  await assert.rejects(room.releaseBoundContent(roomTicket, bytes, denied), /plugin_binding_changed/);
  await changeGeneration(pluginId);
  await assert.rejects(client.releaseBoundContent(clientTicket, bytes, denied), /plugin_binding_changed/);
  await assert.rejects(client.prepareBoundContent(packageId), /plugin_content_not_bound/);
  revoke();
  await assert.rejects(client.releaseBoundContent(clientTicket, bytes, denied), /plugin_identity_not_active/);
});

for (const reason of ["revision", "generation", "revocation", "read error"] as const) {
  test(`HTTP content withholds bytes and headers after ${reason} during private read`, async () => {
    const { f, adapter, scope, legacy, changeGeneration, revoke } = await contentFixture();
    const read = f.blobs.read;
    f.blobs.read = async (target, key) => {
      const bytes = await read(target, key);
      if (reason === "read error") throw new Error("private-object VRATA_ROOM_ONLY_MARKER chess-client");
      if (reason === "revocation") revoke();
      if (reason === "generation") await changeGeneration(legacy.pluginId);
      if (reason === "revision") await adapter.repository.transaction(scope, async tx => {
        tx.state.revision++;
        await tx.saveState();
      });
      return bytes;
    };
    const result = await call(f, "GET", `packages/${legacy.packageId}/content`);
    assert.ok(f.calls.includes("read"));
    assert.equal(result.captured.statusCode, reason === "read error" ? 503 : 409);
    assert.deepEqual(result.json(), { error: reason === "read error" ? "plugin_backend_unavailable"
      : reason === "revocation" ? "plugin_identity_not_active" : "plugin_binding_changed" });
    noSource(result.captured);
  });
}

test("HTTP content rejects a session for another room before blob access", async () => {
  const { f, legacy, actor } = await contentFixture();
  f.deps.resolveActor = async () => ({ ...actor, proof: { ...actor.proof, roomId: "other" } });
  const result = await call(f, "GET", `packages/${legacy.packageId}/content`);
  assert.equal(result.captured.statusCode, 401);
  assert.ok(!f.calls.includes("config"));
  noSource(result.captured);
});

const feed = { catalogId: "quotes", url: "https://feed.example.org:8443/prices", schema: { type: "boolean" },
  protocolVersion: 1, periodMs: 5000, maxBytes: 1024 };

test("public catalog validates exact destinations and policies without echoing invalid configuration", () => {
  for (const change of [{ catalogId: "https:invalid" }, { schema: {} }, { periodMs: 0 }, { periodMs: 2 ** 31 },
    { maxBytes: 0 }, { maxBytes: 1e9 }, { protocolVersion: 99 }, { headers: {} },
    ...["http://feed.example.org/", "https://user@feed.example.org/", "https://*.example.org/", "https://127.0.0.1/",
      "https://feed.example.org:0/", `https://${Array(5).fill("a".repeat(60)).join(".")}/`,
      `${feed.url}#x`, `${feed.url}?x=1`, "https://a.example;script-src/"].map(url => ({ url }))]) {
    assert.throws(() => parsePublicInputs(JSON.stringify([{ ...feed, ...change }])), /^Error: Invalid ROOM_PLUGIN_PUBLIC_INPUTS$/);
  }
  assert.throws(() => parsePublicInputs(JSON.stringify([feed, feed])));
  assert.equal(parsePublicInputs("[]").connectSrc, "'none'");
  const fingerprint = (change: object) => parsePublicInputs(JSON.stringify([{ ...feed, ...change }])).targets[0].targetFingerprint;
  for (const change of [{ url: `${feed.url}/new` }, { periodMs: 6000 }, { maxBytes: 512 }, { schema: { type: "null" } }]) {
    assert.notEqual(fingerprint(change), fingerprint({}));
  }
});

function configureFeeds(t: import("node:test").TestContext) {
  const previous = process.env.ROOM_PLUGIN_PUBLIC_INPUTS;
  t.after(() => {
    if (previous === undefined) delete process.env.ROOM_PLUGIN_PUBLIC_INPUTS;
    else process.env.ROOM_PLUGIN_PUBLIC_INPUTS = previous;
  });
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = JSON.stringify([feed, { ...feed, catalogId: "other", url: `${feed.url}/other` }]);
}

test("only the trusted runtime reader receives the catalog origins, without immutable caching", async t => {
  configureFeeds(t);
  const root = await mkdtemp(join(tmpdir(), "plugin-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "assets"));
  async function headers(name: string, trusted = true) {
    const path = join(root, "assets", name);
    await writeFile(path, "");
    const result = pluginHttpResponse();
    assert.ok(await serveStatic(result.response, path, trusted ? root : undefined));
    return result.captured.headers;
  }
  const reader = "room-plugin-public-reader-12345678.js";
  const result = await headers(reader);
  assert.equal(result["cache-control"], "no-store");
  assert.equal(result["content-security-policy"],
    "default-src 'none'; script-src 'none'; connect-src https://feed.example.org:8443; worker-src 'none'; base-uri 'none'");
  assert.equal((await headers(reader, false))["content-security-policy"], undefined);
  assert.equal((await headers("index.html"))["content-security-policy"], undefined);
  for (const kind of ["kernel", "worker"]) {
    assert.match((await headers(`room-plugin-${kind}-12345678.js`))["content-security-policy"], /connect-src 'none'/);
  }
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = "[]";
  assert.match((await headers(reader))["content-security-policy"], /connect-src 'none'/);
});

function configureServer(t: import("node:test").TestContext) {
  const previous = process.env.ROOM_PLUGIN_SERVER_CONNECTIONS;
  t.after(() => {
    if (previous === undefined) delete process.env.ROOM_PLUGIN_SERVER_CONNECTIONS;
    else process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = previous;
  });
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify([{ catalogId: "simulation", protocolVersion: 2,
    url: "https://private.example.org/state", addresses: ["8.8.8.8"], secretRef: "simulation.key", timeoutMs: 2000,
    methods: [{ method: "GET", response: feed.schema }], maxBytes: 512 }]);
}

test("external writes are definitively unsent when protocol or room lookup fails before admission", () => {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { PostgresStorage } from "./storage.js";
    let checks = 0, reads = 0;
    PostgresStorage.prototype.init = async function () {
      this.identityProtocol.minimum = async () => {
        if (++checks === 1) throw Error("offline");
        return 2;
      };
    };
    PostgresStorage.prototype.getRoom = async () => { reads++; throw Error("offline"); };
    const { startApiServer } = await import("./index.js");
    const server = startApiServer(0);
    await once(server, "listening");
    try {
      for (const expectedReads of [0, 1]) {
        const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/internal/identity-session/verify", {
          method: "POST", headers: { "content-type": "application/json", "x-vrata-internal-token": process.env.VRATA_INTERNAL_SERVICE_TOKEN },
          body: JSON.stringify({ roomId: "room", participantId: "actor", sessionToken: "test", pluginRequest: { writeExternal: {} } })
        });
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: "plugin_configuration_unavailable", deliveryUnknown: false });
        assert.equal(reads, expectedReads);
      }
    } finally { server.close(); }
  `], { cwd: new URL("../", import.meta.url), timeout: 10000, stdio: "pipe",
    env: { NODE_ENV: "test", POSTGRES_URL: "postgres://127.0.0.1:1/test", STATE_TOKEN_SECRET: randomBytes(32).toString("hex"),
      VRATA_INTERNAL_SERVICE_TOKEN: randomBytes(32).toString("hex") } });
});

test("a missing motion connection leaves room chess in the server configuration", async () => {
  const f = pluginHttpFixture();
  const room = { tenantId: "tenant", roomId: "room" }, roomInstance = "1".repeat(32);
  const identity = { ...room, identityId: "identity", participantId: "participant", authEpoch: 1 };
  const adapter = createMemoryRoomPlugins(() => room, { roomInstance: () => roomInstance,
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => ({ identity, role: "host", permissions: [], isOwner: false }) });
  const fixture = await seedMixedLibraryFixture(adapter.repository, room);
  const chess = fixture.bindings.find(b => b.packageId === fixture.byKey.v2RoomChess.record.packageId)!;
  const motion = fixture.bindings.find(b => b.packageId === fixture.byKey.v2ExternalSim.record.packageId)!;
  await adapter.repository.transaction(room, tx => tx.saveBinding({ ...motion, enabled: true }));
  // The memory repository has no registered handler; emulate its lease at the transaction boundary.
  const access = createRoomPluginAccess({
    transaction(scope, operation, options) {
      return adapter.repository.transaction(scope, operation, { ...options, access: { ...options?.access, handler: null } });
    }
  }, Date.now, undefined, ({ packageId }) => {
    if (packageId === chess.packageId) return fixturePolicy(chess.descriptor!);
    if (packageId === motion.packageId) return { ...fixturePolicy(motion.descriptor!),
      availableCatalogRefs: [], motionChannels: new Set<string>() };
    return null;
  });
  Object.defineProperty(f.deps.storage, "roomPluginAccess", { value: access });
  const session = { room, roomInstance, identity, sessionId: "s", role: "host", authority: { revision: 1 },
    isOwner: false, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 } as VerifiedRoomRequestV2;
  const result = pluginHttpResponse();
  await releaseServerPlugins(f.deps.storage, session, { roomInstance, sessionId: "s",
    handler: { instanceId: randomUUID(), generation: "7" } }, result.response, f.deps.getBlobs);
  assert.equal(result.captured.statusCode, 200);
  assert.deepEqual(result.json().bindings.map((b: { packageId: string }) => b.packageId), [chess.packageId]);
});

test("external HTTPS owner: explicit access, protected delivery, replay, fencing and recovery", { timeout: 15000 }, async t => {
  configureServer(t);
  const dir = await mkdtemp(join(tmpdir(), "plugin-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=model.example.test", "-addext", "subjectAltName=DNS:model.example.test", "-keyout", "tls.key", "-out", "cert.pem"],
  { cwd: dir, stdio: "ignore" });
  await writeFile(join(dir, "model.key"), randomBytes(24).toString("hex"));
  const child = fork(new URL("./external-owner.test-helper.js", import.meta.url), [], { cwd: dir, env: {} });
  t.after(() => { child.kill(); });
  const [{ port }] = await once(child, "message");
  const change = async (value: object | false | "before" | "after" | "delayed" | "resolve") => {
    child.send(value);
    return (await once(child, "message"))[0].reads;
  };
  const ca = await readFile(join(dir, "cert.pem"));
  const pin = "8.8.8.8";
  t.mock.method(dns, "lookup", async () => [{ address: pin, family: 4 }]);
  const connect = tls.connect;
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) => {
    assert.equal(options.host, pin);
    assert.equal(options.port, port);
    const socket = connect({ ...options, host: "127.0.0.1", ca });
    Object.defineProperty(socket, "remoteAddress", { value: pin });
    return socket;
  });
  const { number, text, schema, properties, cut, recovery, entry: connectionEntry } = ownerConnection(pin, port);
  const settings = JSON.stringify([connectionEntry]);
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = settings;
  // Use only the temporary key directory; retain catalog, pinning and TLS checks.
  const catalog = parseServerConnections(settings, dir);
  let revokeOnResponse = false;
  const f = pluginHttpFixture();
  const room = { tenantId: "tenant", roomId: "room" }, roomInstance = "1".repeat(32);
  const identity = { ...room, identityId: "identity", participantId: "participant", authEpoch: 1 };
  let role: "member" | "host" = "host";
  const adapter = createMemoryRoomPlugins(() => room, { roomInstance: () => roomInstance,
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => ({ identity, role, permissions: [], isOwner: false }) });
  Object.defineProperty(f.deps.storage, "roomPluginAccess", { value: adapter.access });
  Object.assign(f.deps, { roomExecutionGeneration: async () => null });
  const headers = { authorization: httpTestBearer, accept: ROOM_PLUGIN_EXTERNAL_ACCEPT };
  const oldHeaders = { ...headers, accept: ROOM_PLUGIN_SHARED_ACCEPT };
  const pkg = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "external.model", version: "1.0.0",
    displayName: "Model", configSchema: {}, capabilities: [
      { name: "read", capability: "shared.snapshot.read", version: 1, access: "read", required: true }
    ], channels: [{ name: "count", owner: "external", connection: "source", protocolVersion: 2, stateVersion: 3,
      commands: [{ name: "start", schemaVersion: 1, payloadSchema: { type: "null" } }],
      publicSnapshot: { schemaVersion: 1, schema: { type: "number", minimum: 0, maximum: 10 } } }] }, "export function init() {}");
  const uploaded = (await call(f, "POST", "packages?schemaVersion=2", pkg.bytes)).json().package;
  const policy = (await call(f, "GET", "packages?schemaVersion=2", undefined, headers)).json().local;
  const readRoles = ["host"];
  const choice = { assignments: { source: 0 }, readRoles, channels: [{ name: "count", readRoles, operationRoles: { start: [] } }] };
  const descriptor = externalDescriptor(pkg.artifact.manifest, policy, choice);
  const commandManifest = { ...pkg.artifact.manifest, capabilities: [...pkg.artifact.manifest.capabilities!,
    { name: "send", capability: "shared.command.send", version: 1, access: "write" as const, required: true }] };
  const controlChoice = { ...choice, channels: [{ ...choice.channels[0], operationRoles: { start: readRoles } }] };
  const approved = resolveLocalPlugin({ ...uploaded, manifest: commandManifest }, policy, undefined, controlChoice);
  assert.equal(approved.catalogRefs[0].access, "write");
  const checkRecovery = (config: unknown, writable: boolean, label: string) => {
    process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(config);
    assert.equal(serverConnections().targets[0].recovery, writable ? true : undefined, label);
    if (writable) {
      assert.equal(externalDescriptor(commandManifest, policy, controlChoice).catalogRefs[0].access, "write", label);
    } else {
      assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice), label);
      assert.equal(externalDescriptor(pkg.artifact.manifest, policy, choice).catalogRefs[0].access, "read");
    }
  };
  const limited = JSON.parse(settings);
  for (const field of ["attempt", "keyExpiresAtMs"]) {
    const config = JSON.parse(settings);
    const recovery = config[0].methods[1].recovery;
    const section = field === "attempt" ? recovery.request : recovery.response.properties.decision;
    section.required = section.required.filter((name: string) => name !== field);
    delete section.properties[field];
    checkRecovery(config, false, `missing ${field}`);
  }
  limited[0].maxBytes = 512;
  checkRecovery(limited, false, "initial cut and individual POST fit, but the recovered decision does not");
  const budget = JSON.parse(settings);
  const recovered = budget[0].methods[1].recovery.response.properties;
  recovered.pending.maxItems = 51;
  checkRecovery(budget, true, "recovery list may exceed the local ticket window");
  recovered.pending.maxItems = 128;
  checkRecovery(budget, false, "outstanding UUIDs exceed the response budget");
  recovered.pending.maxItems = cut.pending.maxItems;
  const notes = { type: "array", minItems: 0, maxItems: 10, items: text };
  budget[0].methods[1].response.properties.response = notes;
  recovered.decision.properties.result.properties.response = notes;
  checkRecovery(budget, false, "escaped control characters in an optional response exceed the budget");
  budget[0].maxBytes = 8192;
  checkRecovery(budget, true, "larger budget covers the same response");
  for (const [source, field] of [["epoch", "epoch"], ["expectedRevision", "revision"]]) {
    const config = JSON.parse(settings);
    const post = config[0].methods[1];
    const result = post.recovery.response.properties.decision.properties.result;
    // Both result paths agree, but neither can echo the command's counter.
    for (const [minimum, maximum] of [[0, 0], [1, 100]]) {
      post.response.properties[field] = result.properties[field] = { ...number, minimum, maximum };
      if (field === "revision") config[0].methods[0].response.properties.revision = { ...number, minimum, maximum };
      checkRecovery(config, false, `POST ${source} outside both ${field} ranges`);
    }
    post.response.properties[field] = result.properties[field] = { ...number, integer: true };
    checkRecovery(config, true, `SDK ${source} is always an integer`);
  }
  const conflict = JSON.parse(settings);
  const conflictPost = conflict[0].methods[1];
  conflictPost.request.properties.expectedRevision = conflictPost.response.properties.revision = { ...number, maximum: 1 };
  checkRecovery(conflict, false, "conflict must report the current GET revision");
  const disjoint = JSON.parse(settings);
  disjoint[0].methods[0].response.properties.epoch.maximum = 0;
  disjoint[0].methods[1].request.properties.epoch.minimum = 1;
  checkRecovery(disjoint, false, "no command epoch can be read back");
  const reasonConfig = JSON.parse(settings);
  const reasonPost = reasonConfig[0].methods[1];
  const results = [reasonPost.response, reasonPost.recovery.response.properties.decision.properties.result];
  for (const result of results) result.required.push("reason");
  const limit = ROOM_PLUGIN_LIMITS.identifierBytes;
  for (const [reason, compatible] of [
    [number, false], [{ ...text, minBytes: 0, maxBytes: 0 }, false],
    [{ ...text, minBytes: limit + 1, maxBytes: limit + 1 }, false],
    [{ type: "enum", values: [" ", "bad\ncode"] }, false],
    [{ type: "enum", values: ["отказ"] }, true], [{ ...text, minBytes: limit, maxBytes: limit }, true]
  ] as const) {
    for (const result of results) result.properties.reason = reason;
    checkRecovery(reasonConfig, compatible, `SDK reason: ${JSON.stringify(reason)}`);
  }
  for (const [field, value, compatible] of [
    ["extra", text, false], ["visibility", { type: "enum", values: ["personal"] }, false],
    ["seriesId", { type: "enum", values: ["bad name"] }, false], ["seqBoundary", text, false],
    ["visibility", text, true], ["seriesId", { type: "enum", values: ["series"] }, true], ["referenceTimeMs", number, true]
  ] as const) {
    const config = JSON.parse(settings);
    const post = config[0].methods[1];
    const cut = post.recovery.response.properties;
    for (const section of [config[0].methods[0].response, post.response, cut.decision.properties.result, cut.snapshot]) {
      section.properties[field] = value;
      section.required.push(field);
    }
    checkRecovery(config, compatible, `SDK snapshot field: ${field}`);
  }
  for (const [field, value] of [
    ["seriesId", { type: "enum", values: ["series"] }], ["visibility", text],
    ["referenceTimeMs", number], ["seqBoundary", number]
  ] as const) {
    const config = JSON.parse(settings);
    const [get, post] = config[0].methods;
    const cut = post.recovery.response.properties;
    for (const result of [post.response, cut.decision.properties.result]) {
      result.properties[field] = value;
      result.required.push(field);
    }
    cut.snapshot.properties[field] = value;
    checkRecovery(config, false, `rejected cannot add ${field} forbidden by GET`);
    get.response.properties[field] = value;
    checkRecovery(config, false, `rejected cannot require optional GET ${field}`);
    get.response.required.push(field);
    checkRecovery(config, true, `rejected can echo required GET ${field}`);
    if (field === "visibility") continue;
    get.response.properties[field] = cut.snapshot.properties[field] = field === "seriesId"
      ? { type: "enum", values: ["series", "other"] } : { ...number, maximum: number.maximum + 1 };
    checkRecovery(config, false, `rejected must cover all GET values for ${field}`);
  }
  for (const [part, field, replacement] of [
    ["command", "payload", number], ["command", "expectedRevision", { ...number, minimum: 1 }],
    ["snapshot", "payload", { ...number, integer: true }], ["result", "payload", { ...number, maximum: 9 }],
    ["result", "revision", { ...number, maximum: 0 }], ["snapshot", "epoch", text]
  ] as const) {
    const config = JSON.parse(settings);
    const fields = config[0].methods[1].recovery.response.properties;
    const section = part === "snapshot" ? fields.snapshot : fields.decision.properties[part];
    section.properties[field] = replacement;
    checkRecovery(config, false, `${part}.${field}`);
  }
  const nested = JSON.parse(settings);
  const postSchema = nested[0].methods[1];
  const decision = postSchema.recovery.response.properties.decision;
  const list = { type: "array", minItems: 0, maxItems: 3, items: { type: "enum", values: ["x", "ёж"] } };
  postSchema.response.properties.response = { ...schema({ list }), required: [], nullable: true };
  const answer = decision.properties.result.properties.response = {
    ...schema({ list: { ...list, maxItems: 4, items: { ...text, maxBytes: 4 } } }), required: [] as string[], nullable: true
  };
  decision.properties.command.properties.payload = { ...number, nullable: true };
  checkRecovery(nested, true, "wider nested schema and nullable command");
  for (const narrowed of [{ nullable: false }, { required: ["list"] },
    { properties: { list: { ...list, maxItems: 2 } } },
    { properties: { list: { ...list, items: { ...text, maxBytes: 3 } } } }]) {
    decision.properties.result.properties.response = { ...answer, ...narrowed };
    checkRecovery(nested, false, "narrow nested response");
  }
  delete decision.properties.result.properties.response;
  checkRecovery(nested, false, "missing optional response");
  const extra = JSON.parse(settings);
  extra[0].methods[1].recovery.request.required.push("extra");
  extra[0].methods[1].recovery.request.properties.extra = text;
  checkRecovery(extra, false, "unavailable required field");
  const stripped = JSON.parse(settings);
  const recoveredView = stripped[0].methods[1].recovery.response.properties.snapshot;
  recoveredView.properties.stateVersion = number;
  recoveredView.required.push("stateVersion");
  checkRecovery(stripped, false, "snapshot excludes wire versions");
  const constraints = JSON.parse(settings);
  const commandFields = constraints[0].methods[1].recovery.response.properties.decision.properties.command.properties;
  constraints[0].methods[1].request.properties.payload = { ...text, nullable: true };
  commandFields.payload = { ...text, nullable: true, plainText: true };
  checkRecovery(constraints, false, "plain text excludes arbitrary strings");
  commandFields.payload.plainText = false;
  checkRecovery(constraints, true, "compatible nullable strings");
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = settings;
  const withOutcome = structuredClone(commandManifest);
  Object.assign(withOutcome.channels![0].commands[0], { outcomeSchema: number });
  assert.throws(() => externalDescriptor(withOutcome, policy, controlChoice), "missing personal outcome schema");
  const mandatory = JSON.parse(settings);
  const writerSchema = mandatory[0].methods[1];
  for (const result of [writerSchema.response, writerSchema.recovery.response.properties.decision.properties.result]) {
    result.properties.response = number;
    result.required.push("response");
  }
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(mandatory);
  assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice), "SDK forbids a personal payload without a schema");
  assert.equal(externalDescriptor(withOutcome, policy, controlChoice).catalogRefs[0].access, "write");
  for (const part of ["result", "request", "response"]) {
    const config = JSON.parse(settings);
    const recovery = config[0].methods[1].recovery;
    const section = part === "result" ? recovery.response.properties.decision.properties.result : recovery[part];
    const range = section.properties.protocolVersion;
    for (const [minimum, maximum] of [[0, 1], [3, 100], [2, 2]]) {
      Object.assign(range, { minimum, maximum });
      process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(config);
      if (minimum === maximum) {
        assert.equal(externalDescriptor(commandManifest, policy, controlChoice).catalogRefs[0].access, "write");
      } else {
        assert.equal(serverConnections().targets[0].recovery, undefined, `${part}.protocolVersion`);
        assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice));
        assert.equal(externalDescriptor(pkg.artifact.manifest, policy, choice).catalogRefs[0].access, "read");
      }
    }
  }
  for (const [part, field] of [["result", "stateVersion"], ["result", "sdkApiVersion"],
    ["snapshot", "schemaVersion"], ["command", "schemaVersion"], ["command", "name"], ["snapshot", "channel"]]) {
    const config = JSON.parse(settings);
    const properties = config[0].methods[1].recovery.response.properties;
    const section = part === "snapshot" ? properties.snapshot : properties.decision.properties[part];
    section.properties[field] = field === "name" || field === "channel"
      ? { type: "enum", values: ["other"] } : { ...number, minimum: 4 };
    process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(config);
    assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice), `${part}.${field}`);
    assert.equal(externalDescriptor(pkg.artifact.manifest, policy, choice).catalogRefs[0].access, "read");
  }
  for (const [part, field] of [["result", "status"], ["result", "stateVersion"], ["result", "revision"],
    ["command", "expectedRevision"], ["command", "payload"], ["snapshot", "epoch"]]) {
    const config = JSON.parse(settings);
    const properties = config[0].methods[1].recovery.response.properties;
    const section = part === "snapshot" ? properties.snapshot : properties.decision.properties[part];
    section.required = section.required.filter((key: string) => key !== field);
    delete section.properties[field];
    process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(config);
    assert.equal(serverConnections().targets[0].recovery, undefined, `${part}.${field}`);
    assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice));
    assert.equal(externalDescriptor(pkg.artifact.manifest, policy, choice).catalogRefs[0].access, "read");
  }
  const incomplete = JSON.parse(settings);
  const fields = incomplete[0].methods[1].recovery.response.properties;
  delete fields.settled;
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(incomplete);
  assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice));
  assert.equal(externalDescriptor(pkg.artifact.manifest, policy, choice).catalogRefs[0].access, "read");
  fields.settled = recovery.response.properties.settled;
  delete incomplete[0].methods[1].recovery.response.properties.decision;
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(incomplete);
  assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice));
  delete incomplete[0].methods[1].recovery;
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify(incomplete);
  assert.throws(() => externalDescriptor(commandManifest, policy, controlChoice));
  assert.throws(() => externalDescriptor(commandManifest, policy, choice));
  assert.equal(externalDescriptor(pkg.artifact.manifest, policy, choice).catalogRefs[0].access, "read");
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = settings;
  t.mock.method(serverConnections(), "call", async (...args: Parameters<typeof catalog.call>) => {
    const result = await catalog.call(...args);
    if (revokeOnResponse) role = "member";
    return result;
  });
  const descriptorSha256 = roomPluginSha256(Buffer.from(canonicalPluginDescriptor(descriptor)));
  const put = (start: string[]) => call(f, "PUT", "bindings/external.model", encode({ schemaVersion: 2, expectedRevision: 0,
    packageId: uploaded.packageId, version: uploaded.version, artifactSha256: pkg.artifactSha256, config: {},
    approvedCapabilities: [], enabled: true, choice: { ...choice, channels: [{ ...choice.channels[0], operationRoles: { start } }] },
    bindingApproval: { artifactSha256: pkg.artifactSha256, descriptorSha256 } }), headers);
  assert.equal((await put(["host"])).captured.statusCode, 400);
  const { clientSha256: _client, ...writerInput } = commandManifest;
  const writerPackage = createRoomPluginV2Artifact({ ...writerInput, version: "2.0.0" }, "export function init() {}");
  const stored = (await call(f, "POST", "packages?schemaVersion=2", writerPackage.bytes)).json().package;
  const installation = await call(f, "PUT", "bindings/external.model", encode({ schemaVersion: 2, expectedRevision: 0,
    packageId: stored.packageId, version: stored.version, artifactSha256: writerPackage.artifactSha256, config: {},
    approvedCapabilities: [], enabled: true, choice: controlChoice,
    bindingApproval: { artifactSha256: writerPackage.artifactSha256, descriptorSha256: bindingDescriptorSha256(approved) } }), headers);
  assert.equal(installation.captured.statusCode, 400);
  assert.equal(installation.json().error, "plugin_invalid_binding");
  const installed = await put([]);
  assert.equal(installed.captured.statusCode, 200);
  const expectedRevision = installed.json().revision;
  assert.deepEqual((await call(f, "GET", "packages?schemaVersion=2", undefined, oldHeaders)).json().bindings, []);
  assert.equal((await call(f, "PUT", "bindings/external.model", encode({ schemaVersion: 2, expectedRevision,
    packageId: uploaded.packageId, version: uploaded.version, artifactSha256: pkg.artifactSha256, config: {},
    approvedCapabilities: [], enabled: false }), oldHeaders)).json().error, "plugin_invalid_binding");
  assert.equal((await call(f, "DELETE", "bindings/external.model?schemaVersion=2",
    encode({ expectedRevision }), oldHeaders)).json().error, "plugin_invalid_binding");
  const runtimePath = "runtime?schemaVersion=2&publicInputs=1";
  const legacy = (await call(f, "GET", runtimePath, undefined, oldHeaders)).json().bindings[0];
  assert.equal(legacy.available, false);
  assert.equal(legacy.externalReadOnly, undefined);
  const runtime = (await call(f, "GET", runtimePath, undefined, headers)).json();
  // The external catalog stays private even when the shared client is admitted.
  const [entry] = runtime.bindings;
  assert.equal(entry.packageId, uploaded.packageId);
  assert.equal(entry.available, true);
  assert.equal(entry.externalReadOnly, true);
  assert.deepEqual(entry.shared, [{ name: "count", commands: [] }]);
  const content = `packages/${entry.packageId}/content?schemaVersion=2&bindingId=${entry.bindingId}&generation=${entry.generation}`;
  assert.equal((await call(f, "GET", content, undefined, headers)).captured.statusCode, 200);
  assert.doesNotMatch(JSON.stringify(runtime), /model\.example|model\.key|serverTargets|publicInputs/);
  const session = { room, roomInstance, identity, sessionId: "s", role, authority: { revision: 1 },
    isOwner: false, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 } as VerifiedRoomRequestV2;
  const request = async (extra = {}, result = pluginHttpResponse()) => {
    await releaseServerPlugins(f.deps.storage, session, { handler: null, roomInstance, sessionId: "s", ...extra },
      result.response, f.deps.getBlobs);
    return result;
  };
  const config = (await request()).json();
  assert.doesNotMatch(JSON.stringify(config), /model\.example|model\.key|serverTargets|roomSha256/);
  const { bindingId, generation, packageId, artifactSha256 } = config.bindings[0];
  const authorize = { bindingId, generation, packageId, artifactSha256, descriptorSha256, revision: config.revision,
    leaseExpiresAtMs: config.leaseExpiresAtMs, identityId: "identity", authorityRevision: 1,
    roomAdministratorAssignmentId: null, action: { kind: "subscribe", channel: "count" } };
  const read = { authorize, readExternal: true };
  const command = { ...authorize, action: { kind: "command", operation: "start", channel: "count" } };
  assert.equal((await request({ authorize: command })).captured.statusCode, 403);
  assert.equal((await request({ authorize: command, readExternal: true })).captured.statusCode, 400);
  const snapshot = { sdkApiVersion: 2, kind: "snapshot", direction: "host->client", channel: "count",
    schemaVersion: 1, epoch: 8, revision: 0, payload: 3 };
  const state = { ...snapshot, protocolVersion: 2, stateVersion: 3 };
  assert.equal(await change(state), 0);
  for (const revision of [0, 1]) {
    assert.equal(await change({ ...state, revision }), revision);
    const message = once(child, "message");
    const result = await request(read);
    assert.deepEqual((await message)[0].scope, { tenantId: "tenant", roomInstance, bindingId, generation, channel: "count" });
    assert.deepEqual(result.json().snapshot, { ...snapshot, revision });
  }
  for (const invalid of [{ protocolVersion: 3 }, { stateVersion: 4 }, { schemaVersion: 2 }, { payload: 11 }, { payload: "bad" }]) {
    await change({ ...state, ...invalid });
    const message = once(child, "message");
    assert.equal((await request(read)).captured.statusCode, 503);
    await message;
  }
  await change(false);
  for (const cancel of [true, false]) {
    const result = pluginHttpResponse();
    const started = once(child, "message");
    const pending = request(read, result);
    await started;
    const closed = once(child, "message");
    if (cancel) result.response.emit("close");
    assert.equal((await pending).captured.statusCode, 503);
    assert.ok((await closed)[0].closed);
  }
  assert.equal(await change(state), 9);
  revokeOnResponse = true;
  const started = once(child, "message");
  assert.equal((await request(read)).captured.statusCode, 403);
  assert.equal((await started)[0].reads, 10);
  assert.equal((await request(read)).captured.statusCode, 403);
  assert.equal(await change(state), 10);
  const moving = JSON.parse(settings);
  const get = moving[0].methods[0];
  const { vector, sampleSchema, boundarySchema, ...reader } = motionReader(properties);
  Object.assign(get, reader);
  const motionSettings = JSON.stringify(moving);
  const movingCatalog = parseServerConnections(motionSettings, dir);
  for (const [field, value] of Object.entries(boundarySchema.properties)) {
    const config = JSON.parse(motionSettings);
    const post = config[0].methods[1];
    const cut = post.recovery.response.properties;
    const decision = cut.decision.properties.result;
    const denyWrite = (source: string) => assert.equal(parseServerConnections(JSON.stringify(config), dir).targets[0].recovery,
      undefined, `${source} cannot add optional ${field} outside motion`);
    cut.snapshot.properties[field] = value;
    denyWrite("recovery snapshot");
    delete cut.snapshot.properties[field];
    decision.properties[field] = value;
    denyWrite("recovered result");
    // Both replay targets cover POST, but a subsequent GET cannot echo the field.
    cut.snapshot.properties[field] = post.response.properties[field] = value;
    denyWrite("accepted POST");
  }
  const manifestWithMotion = { ...commandManifest, capabilities: [...commandManifest.capabilities!,
    { name: "count", capability: "motion.stream.read", version: 1, access: "read" as const, required: true }] };
  assert.throws(() => externalDescriptor(manifestWithMotion, policy, controlChoice));
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = motionSettings;
  const motionDescriptor = resolveLocalPlugin({ ...uploaded, manifest: manifestWithMotion }, policy, undefined, controlChoice);
  const posePolicy = { ...policy, scene: { version: "v1", contentHash: "a".repeat(64) },
    targets: [{ capability: "motion.bind" as const, hostResource: "node:model", property: "pose" }] };
  const poseChoice = { ...controlChoice, assignments: { hull: 0, source: 1 } };
  const hull = { name: "hull", capability: "motion.bind", resource: "count", access: "write" as const, version: 1, required: true };
  const withHull = { ...manifestWithMotion, capabilities: [...manifestWithMotion.capabilities, hull] };
  assert.equal(externalDescriptor(withHull, posePolicy, poseChoice).resources[0].logicalName, "hull");
  assert.throws(() => externalDescriptor({ ...manifestWithMotion, capabilities: [...manifestWithMotion.capabilities,
    { ...hull, capability: "view.scene", required: false, fallback: { mode: "moving", capability: "motion.bind", capabilityVersion: 1 } }]
  }, posePolicy, poseChoice), { code: "invalid_data" });
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = JSON.stringify([...moving, { ...JSON.parse(settings)[0], catalogId: "still" }]);
  const dualChoice = { ...controlChoice, assignments: { source: 0, other: 1 },
    channels: [...controlChoice.channels, { ...choice.channels[0], name: "still" }] };
  const dual = { ...manifestWithMotion, channels: [...manifestWithMotion.channels!,
    { ...manifestWithMotion.channels![0], name: "still", connection: "other" }] };
  const optional = { name: "still", required: false, access: "read" as const, version: 99 };
  assert.throws(() => externalDescriptor({ ...dual, capabilities: [...dual.capabilities,
    { ...optional, capability: "future.stream", fallback: { mode: "moving", capability: "motion.stream.read", capabilityVersion: 1 } }]
  }, policy, dualChoice));
  for (const { name, manifest, choice } of [
    { name: "still", manifest: dual, choice: dualChoice },
    { name: "optional", manifest: manifestWithMotion, choice: controlChoice }
  ]) for (const version of [1, 99]) {
    const mixed = { ...uploaded, manifest: { ...manifest, capabilities: [...manifest.capabilities,
      { ...optional, name, version, capability: "motion.stream.read", fallback: { mode: "static" } }] } };
    const selected = resolveLocalPlugin(mixed, policy, undefined, choice);
    assert.deepEqual(selected.fallbackModes, ["static"]);
    const saved = validatePersistedRoomPluginBinding({ ...mixed, descriptor: selected, bindingId, generation,
      bindingRevision: generation, enabled: true, approvedCapabilities: [], config: {} }, mixed, "write");
    assert.deepEqual(saved.descriptor?.fallbackModes, version === 1 ? [] : ["static"]);
    const restored = validatePersistedRoomPluginBinding(saved, mixed);
    assert.deepEqual(restored.descriptor, selected);
    assert.throws(() => validateRoomPluginBindingDescriptor({ ...selected, fallbackModes: [] }, mixed.manifest));
  }
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = motionSettings;
  const motionSource = { ref: motionDescriptor.catalogRefs[0], manifest: manifestWithMotion,
    scope: { tenantId: room.tenantId, roomInstance, bindingId, generation, channel: "count" } };
  const roomNow = Date.now();
  const boundaryTime = roomNow - 20;
  const sample = { seriesId: "run", seq: 6, sampleTimeMs: roomNow - 10,
    payload: { position: [100, 50, 25], orientation: [0, 2, 0, 0] } };
  const boundary = { seriesId: "run", referenceTimeMs: boundaryTime, seqBoundary: 5 };
  const readMotion = async (patch?: object) => {
    await change({ ...state, motion: patch ? { ...boundary, sample: { ...sample, ...patch } } : boundary });
    // Drain the owner's GET notification even when parsing the response fails.
    const observed = once(child, "message");
    try { return await readExternal(motionSource, new AbortController().signal, movingCatalog); }
    finally { await observed; }
  };
  assert.deepEqual((await readMotion()).motion, { ...boundary, intervalMs: 50 });
  const apiClock = t.mock.method(Date, "now", () => roomNow - 50);
  const movingFrame = await readMotion({}).finally(() => apiClock.mock.restore());
  assert.deepEqual({ ...movingFrame.snapshot }, snapshot);
  assert.deepEqual(movingFrame.motion, { seriesId: "run", referenceTimeMs: boundaryTime, seqBoundary: 5, intervalMs: 50,
    measurement: { sdkApiVersion: 2, kind: "measurement", direction: "host->client", name: "count", schemaVersion: 1,
      seriesId: "run", seq: 6, sampleTimeMs: sample.sampleTimeMs,
      payload: { position: [1, 0.25, -0.5], orientation: [0, 0, -1, 0] } } });
  const tiny = await readMotion({ payload: { ...sample.payload, orientation: [Number.MIN_VALUE, 0, 0, Number.MIN_VALUE] } });
  assert.ok(tiny.motion && "measurement" in tiny.motion);
  assert.ok(Math.abs(Math.hypot(...tiny.motion.measurement.payload.orientation) - 1) <= Number.EPSILON);
  for (const patch of [{ seq: 5 }, { seq: 6.5 }, { seriesId: "retired" }, { sampleTimeMs: boundaryTime - 1 },
    { sampleTimeMs: Number.MAX_SAFE_INTEGER + 1 }, { payload: { ...sample.payload, orientation: [0, 0, 0, 0] } }]) {
    await assert.rejects(readMotion(patch));
  }
  for (const incompatible of [schema({ onlyText: text }), ...[
    { seriesId: number }, { seq: { ...number, maximum: 0 } }, { sampleTimeMs: text },
    { payload: schema({ position: vector(4), orientation: vector(4) }) },
    { payload: schema({ position: vector(3), orientation: { ...vector(4), items: text } }) }
  ].map(patch => schema({ ...sampleSchema.properties, ...patch }))]) {
    const config = JSON.parse(motionSettings);
    config[0].methods[0].response.properties.motion.properties.sample = incompatible;
    assert.throws(() => parseServerConnections(JSON.stringify(config), dir));
  }
  for (const patch of [{ metresPerUnit: 0 }, { intervalMs: -1 }, { upAxis: "unknown" }]) {
    get.motion = { ...JSON.parse(motionSettings)[0].methods[0].motion, ...patch };
    assert.throws(() => parseServerConnections(JSON.stringify(moving), dir));
  }
  await change(state);
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = "[]";
  assert.deepEqual((await request()).json().bindings, []);

  // Exercise an approved fallback without replacing the read-only installation.
  role = "host";
  revokeOnResponse = false;
  process.env.ROOM_PLUGIN_SERVER_CONNECTIONS = settings;
  const handler = { instanceId: "12345678-1234-1234-1234-123456789abc", generation: "7" };
  const baseDescriptor = descriptor as RoomPluginBindingDescriptorV2;
  const operationRoles = { start: ["host"] } as const;
  const writable: RoomPluginBindingDescriptorV2 = { ...baseDescriptor,
    capabilities: [...baseDescriptor.capabilities, "shared.command.send"],
    fallbackModes: ["standard"],
    catalogRefs: [{ ...baseDescriptor.catalogRefs[0], access: "write" }],
    channels: baseDescriptor.channels.map(c => ({ ...c, permissions: { ...c.permissions, operationRoles } })),
    operationRoles: { count: operationRoles } };
  let refusal: { check: number; error: Error } | undefined;
  let libraryRevision = config.revision;
  let editOnResponse = false;
  const writer = createRoomPluginAccess({
    transaction(scope, operation, options) {
      if (refusal && --refusal.check === 0) throw refusal.error;
      if (options?.access?.handler !== null) assert.deepEqual(options?.access?.handler, handler);
      return adapter.repository.transaction(scope, tx => operation({ ...tx,
        state: { ...tx.state, revision: libraryRevision },
        async listBindings() {
          return (await tx.listBindings()).map(value => ({ ...value, descriptor: writable }));
        },
        async getBinding(id) {
          const value = await tx.getBinding(id);
          return value && { ...value, descriptor: writable };
        },
        async getPackage(id) {
          const value = await tx.getPackage(id);
          return value && { ...value, manifest: { ...pkg.artifact.manifest, capabilities: [
            ...pkg.artifact.manifest.capabilities!, { name: "send", capability: "future.send",
              version: 1, access: "write", required: false,
              fallback: { mode: "standard", capability: "shared.command.send", capabilityVersion: 1 } }
          ] } };
        }
      }), { ...options, access: { ...options?.access, handler: null } });
    }
  }, Date.now, undefined, () => fixturePolicy(writable));
  t.mock.method(adapter.access, "server", writer.server);
  assert.deepEqual((await request()).json().bindings, []);
  const [selected] = (await request({ handler })).json().bindings;
  assert.equal(selected.externalCommandEnabled, true);
  assert.deepEqual(selected.channels[0].commands[0].roles, ["host"]);
  let revokeBeforeSend = false;
  let attempted = 0;
  t.mock.method(serverConnections(), "call", async (...args: Parameters<typeof catalog.call>) => {
    attempted++;
    if (revokeBeforeSend) role = "member";
    const result = await catalog.call(...args);
    if (editOnResponse) libraryRevision++;
    if (revokeOnResponse) role = "member";
    return result;
  });
  const makeCommand = (commandId: string, expectedRevision: number) => ({
    sdkApiVersion: 2, kind: "command", direction: "host->room", channel: "count", name: "start",
    schemaVersion: 1, commandId, epoch: 8, expectedRevision, payload: null
  });
  let attempt = 0;
  const recover = async (commandId?: string) => request({ handler, recoverExternal: { commandId, attempt: ++attempt },
    authorize: { ...authorize, action: { kind: "outcome", senderIdentityId: identity.identityId, channel: "count" },
      revision: libraryRevision, descriptorSha256: bindingDescriptorSha256(writable), leaseExpiresAtMs: Date.now() + 3000 } });
  let connection = (await recover()).json().result.connection;
  attempted = 0;
  const post = async (commandId: string, expectedRevision: number, writer = connection) => {
    const expiresAtMs = Date.now() + 3000;
    return request({ handler, authorize: { ...command, revision: libraryRevision,
      descriptorSha256: bindingDescriptorSha256(writable), leaseExpiresAtMs: expiresAtMs },
      writeExternal: { connection: writer, expiresAtMs, keyExpiresAtMs: expiresAtMs, command: makeCommand(commandId, expectedRevision) } });
  };
  const inspect = async () => {
    child.send("inspect");
    return (await once(child, "message"))[0];
  };
  revokeBeforeSend = true;
  assert.equal((await post("first", 0)).captured.statusCode, 403);
  assert.equal(attempted, 1);
  assert.equal((await inspect()).posts, 0);
  role = "host";
  revokeBeforeSend = false;
  editOnResponse = true;
  const accepted = (await post("first", 0)).json().result;
  editOnResponse = false;
  assert.equal(libraryRevision, config.revision + 1);
  assert.equal((await inspect()).posts, 1);
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(accepted.snapshot, { ...snapshot, revision: 1, payload: 4 });
  assert.deepEqual((await post("first", 0)).json().result, accepted);
  // Load a separate adapter instance while sharing the same HTTPS owner and configuration.
  const replica: typeof import("./external-writer.js") = await import(new URL("./external-writer.js?replica", import.meta.url).href);
  const replay = await replica.writeExternal({ ref: writable.catalogRefs[0], manifest: selected.manifest,
    scope: { tenantId: room.tenantId, roomInstance, bindingId, generation, channel: "count" } },
    makeCommand("first", 0), "start", handler, identity.participantId, Date.now() + 3000,
    new AbortController().signal, async () => true, connection);
  assert.equal(canonicalPluginDescriptor(replay), canonicalPluginDescriptor(accepted));
  assert.equal((await inspect()).posts, 3);
  assert.equal((await post("stale", 0)).json().result.status, "conflict");
  assert.equal((await post("regressed", 2)).json().result.status, "unknown");
  assert.equal((await post("first", 1)).json().result.status, "unknown");
  assert.equal((await inspect()).snapshot.revision, 1);
  assert.equal((await post("lose-reply", 1)).json().result.status, "unknown");
  assert.equal((await inspect()).snapshot.revision, 2);
  revokeOnResponse = true;
  editOnResponse = true;
  const revoked = await post("revoked", 2);
  editOnResponse = false;
  assert.equal(revoked.captured.statusCode, 503);
  assert.equal(revoked.json().result, undefined);
  assert.equal((await inspect()).snapshot.revision, 3);
  role = "host";
  revokeOnResponse = false;
  const rejected = (await post("reject", 3)).json().result;
  assert.equal(rejected.status, "rejected");
  assert.deepEqual(rejected.snapshot, { ...snapshot, revision: 3, payload: 6 });
  const original = connection;
  const interrupted = "12345678-1234-1234-1234-123456789abc";
  await change("before");
  assert.equal((await post(interrupted, 3)).json().result.status, "unknown");
  editOnResponse = true;
  const stale = await recover();
  editOnResponse = false;
  assert.equal(stale.captured.statusCode, 200);
  assert.deepEqual(stale.json(), { allowed: false, pending: [interrupted] });
  const stopped = (await recover(interrupted)).json().result;
  assert.deepEqual(stopped.pending, [interrupted]);
  assert.equal(stopped.result, undefined);
  assert.equal(stopped.snapshot.revision, 3);
  await change("delayed");
  await change("resolve");
  const settled = (await recover(interrupted)).json().result;
  assert.equal(settled.result.status, "rejected");
  assert.deepEqual(settled.pending, []);
  connection = settled.connection;
  assert.equal((await post("obsolete", 3, original)).json().result.status, "unknown");
  assert.equal((await inspect()).snapshot.revision, 3);
  const applied = "12345678-1234-1234-1234-123456789abd";
  await change("after");
  assert.equal((await post(applied, 3)).json().result.status, "unknown");
  const restarted = await replica.recoverExternal({ ref: writable.catalogRefs[0], manifest: selected.manifest,
    scope: { tenantId: room.tenantId, roomInstance, bindingId, generation, channel: "count" } },
    handler, identity.participantId, Date.now() + 3000, new AbortController().signal, async () => true, ++attempt, applied);
  assert.ok("result" in restarted && restarted.result.status === "accepted");
  assert.equal(restarted.snapshot.revision, 4);
  connection = restarted.connection;
  assert.equal((await post(applied, 3)).json().result.status, "accepted");
  assert.equal((await inspect()).snapshot.revision, 4);
  const other = await replica.recoverExternal({ ref: writable.catalogRefs[0], manifest: selected.manifest,
    scope: { tenantId: room.tenantId, roomInstance, bindingId, generation, channel: "count" } },
    handler, "other", Date.now() + 3000, new AbortController().signal, async () => true, ++attempt, applied);
  assert.ok("settled" in other && other.settled.commandId === applied);
  assert.ok(!("result" in other) && !("command" in other));
  const target = { ref: writable.catalogRefs[0], manifest: selected.manifest,
    scope: { tenantId: room.tenantId, roomInstance, bindingId, generation, channel: "count" } };
  const separate = { ...target, scope: { ...target.scope, roomInstance: randomUUID() } };
  const signal = new AbortController().signal;
  const readOwner = async (source: typeof target) => (await Promise.all([readExternal(source, signal), once(child, "message")]))[0].snapshot;
  assert.deepEqual({ ...await readOwner(separate) }, snapshot);
  const resumeSeparate = (sequence: number) => replica.recoverExternal(separate, handler, identity.participantId,
    Date.now() + 3000, signal, async () => true, sequence, applied);
  const fresh = await resumeSeparate(1);
  assert.ok("connection" in fresh);
  assert.deepEqual({ ...fresh.snapshot }, snapshot);
  assert.ok(!("result" in fresh));
  assert.equal((await replica.writeExternal(separate, makeCommand(applied, 0), "start", handler, identity.participantId,
    Date.now() + 3000, signal, async () => true, fresh.connection)).status, "accepted");
  const resumed = await resumeSeparate(2);
  assert.ok("connection" in resumed);
  assert.deepEqual({ ...resumed.snapshot }, { ...snapshot, revision: 1, payload: 4 });
  assert.deepEqual(await readOwner(target), restarted.snapshot);
  assert.deepEqual((await recover(applied)).json().result.snapshot, { ...restarted.snapshot });
  const raced = randomUUID();
  connection = (await recover()).json().result.connection;
  const outstanding = randomUUID();
  await change("before");
  assert.equal((await post(outstanding, 4)).json().result.status, "unknown");
  await change({ ...state, revision: 4, payload: 1 });
  const disputed = await recover(applied);
  assert.equal(disputed.captured.statusCode, 200);
  assert.deepEqual(disputed.json(), { allowed: false, pending: [outstanding], disputed: {
    commandId: applied, epoch: state.epoch, digest: roomPluginSha256(Buffer.from(canonicalPluginDescriptor(makeCommand(applied, 3)))),
    revision: 4, snapshotDigest: roomPluginSha256(Buffer.from(canonicalPluginDescriptor({ ...restarted.snapshot, payload: 1 })))
  } });
  await change({ ...state, revision: 4, payload: 7 });
  await change("resolve");
  connection = (await recover(applied)).json().result.connection;
  await change({ ...state, epoch: 9 });
  assert.equal((await post(raced, 4)).json().result.status, "unknown");
  assert.equal((await post(applied, 3)).json().result.status, "unknown");
  const refused = (await recover(raced)).json().result;
  assert.deepEqual(refused.retired, { commandId: raced,
    digest: roomPluginSha256(Buffer.from(canonicalPluginDescriptor(makeCommand(raced, 4)))) });
  assert.equal(refused.snapshot.revision, 0);
  assert.equal((await replica.writeExternal(target, { ...makeCommand(randomUUID(), 0), epoch: 9 }, "start",
    handler, identity.participantId, Date.now() + 3000, signal, async () => true, refused.connection)).status, "accepted");
  await change({ ...state, revision: 4, payload: 7 });
  assert.equal((await recover(applied)).json().result.result.status, "accepted");
  for (const completion of ["delayed", "resolve"] as const) {
    connection = (await recover()).json().result.connection;
    const id = randomUUID();
    await change("before");
    assert.equal((await post(id, 4)).json().result.status, "unknown");
    const reset = { ...state, epoch: state.epoch + 1, revision: completion === "delayed" ? 4 : 0 };
    await change(reset);
    await change(completion);
    assert.deepEqual((await inspect()).snapshot, reset);
    const cut = (await recover(id)).json().result;
    assert.deepEqual(cut.pending, []);
    assert.equal(cut.result, undefined);
    assert.deepEqual(cut.retired, { commandId: id,
      digest: roomPluginSha256(Buffer.from(canonicalPluginDescriptor(makeCommand(id, 4)))) });
    await change({ ...state, revision: 4, payload: 7 });
  }
  await change({ ...state, epoch: state.epoch + 1 });
  const retired = (await recover(applied)).json().result;
  assert.deepEqual(retired.retired, { commandId: applied,
    digest: roomPluginSha256(Buffer.from(canonicalPluginDescriptor(makeCommand(applied, 3)))) });
  assert.equal(retired.result, undefined);
  await change({ ...state, revision: 4, payload: 7 });
  revokeOnResponse = true;
  const hidden = await recover(applied);
  assert.equal(hidden.captured.statusCode, 403);
  assert.equal(hidden.json().result, undefined);
  revokeOnResponse = false;
  role = "host";
  connection = (await recover()).json().result.connection;
  const baseline = await inspect();
  for (const check of [1, 2, 3]) {
    refusal = { check, error: new RoomFenceUnavailable(new Error("offline")) };
    const response = await post("offline", baseline.snapshot.revision);
    assert.equal(response.captured.statusCode, 503);
    assert.deepEqual(response.json(), check === 3 ? { error: "plugin_outcome_unavailable" }
      : { error: "plugin_configuration_unavailable", deliveryUnknown: false });
    assert.equal((await inspect()).posts, baseline.posts + Number(check === 3));
  }
  const refusals = [
    [new PluginHandlerReplaced(), "surface_handler_replaced", 409],
    [new IdentityStorageError("room_blocked"), "room_access_denied", 403]
  ] as const;
  for (const [error, code, status] of refusals) {
    const before = await inspect();
    for (const check of [2, 3]) {
      refusal = { check, error };
      const response = await post(code, before.snapshot.revision);
      assert.equal(response.captured.statusCode, status);
      assert.deepEqual(response.json(), { error: code, ...(check === 3 ? { deliveryUnknown: true } : {}) });
      assert.equal((await inspect()).posts, before.posts + Number(check === 3));
    }
  }
  for (const [error, code, status] of refusals) {
    for (const check of [1, 2, 3]) {
      refusal = { check, error };
      const response = await recover();
      assert.equal(response.captured.statusCode, status);
      assert.deepEqual(response.json(), { error: code });
    }
  }
  const rotate = (registration: typeof handler) => replica.recoverExternal(target, registration,
    identity.participantId, Date.now() + 3000, new AbortController().signal, async () => true, ++attempt);
  attempt = 0;
  const successor = await rotate({ ...handler, generation: "8" });
  assert.ok("connection" in successor);
  await assert.rejects(rotate(handler));
  const revision = successor.snapshot.revision;
  assert.equal((await post("late", revision)).json().result.status, "unknown");
  assert.equal((await inspect()).snapshot.revision, revision);
  const malformed = t.mock.method(serverConnections(), "call", async (...args: Parameters<typeof catalog.call>) => ({
    ...await catalog.call(...args) as object, pending: [randomUUID(), "bad-id"]
  }));
  await assert.rejects(rotate({ ...handler, generation: "8" }));
  malformed.mock.restore();

  for (const [readMax, resultMax] of [[number.maximum, number.maximum], [number.maximum - 1, number.maximum],
    [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1]]) {
    const config = JSON.parse(settings);
    const [get, post] = config[0].methods;
    get.response.properties.epoch.maximum = state.epoch;
    get.response.properties.revision.maximum = readMax;
    post.request.properties.expectedRevision.maximum = post.response.properties.revision.maximum = resultMax;
    const fields = post.recovery.response.properties;
    for (const section of [get.response, post.response, fields.snapshot, fields.decision.properties.result]) {
      section.properties.seriesId = { type: "enum", values: ["series"] };
      section.required.push("seriesId");
    }
    fields.snapshot.properties.revision.maximum = resultMax;
    fields.decision.properties.command.properties.expectedRevision.maximum = resultMax;
    fields.decision.properties.result.properties.revision.maximum = resultMax;
    checkRecovery(config, true, "a finite revision range still allows earlier commands");
    const local = parseServerConnections(JSON.stringify(config), dir);
    t.mock.method(serverConnections(), "call", local.call);
    const ref = externalDescriptor(commandManifest, policy, controlChoice).catalogRefs[0];
    const manifest = structuredClone(selected.manifest);
    const commands = manifest.channels[0].commands;
    const values = Array.from({ length: 32 }, (_, i) => `${i}${"a".repeat(240)}`);
    for (let i = 1; i < ROOM_PLUGIN_V2_LIMITS.messageDefinitions; i++) commands.push({ ...commands[0], name: `op${i}`,
      ...(i <= 9 ? { payloadSchema: { type: "enum", values } } : {}) });
    validateRoomPluginV2Manifest(manifest);
    const boundary = { ...target, ref, manifest };
    const registration = { ...handler, generation: "8" };
    const signal = new AbortController().signal;
    const resume = (id?: string, sequence = ++attempt) => replica.recoverExternal(boundary, registration, identity.participantId,
      Date.now() + 3000, signal, async () => true, sequence, id);
    const send = (id: string, expected: number, connection: string) => replica.writeExternal(boundary,
      makeCommand(id, expected), "start", registration, identity.participantId, Date.now() + 3000, signal, async () => true, connection);
    const limit = Math.min(readMax, Number.MAX_SAFE_INTEGER);
    await change({ ...state, seriesId: "series", revision: limit - 2 });
    const delayedAttempt = ++attempt;
    const start = await resume();
    assert.ok("connection" in start);
    await assert.rejects(resume(undefined, delayedAttempt));
    const rejectedId = randomUUID();
    await change("before");
    assert.equal((await send(rejectedId, limit - 2, start.connection)).status, "unknown");
    await change("resolve");
    assert.equal((await send(rejectedId, limit - 2, start.connection)).status, "rejected");
    await change("delayed");
    assert.equal((await inspect()).snapshot.revision, limit - 2);
    const refusal = await resume(rejectedId);
    assert.ok("result" in refusal && refusal.result.status === "rejected");
    assert.ok(Number.isSafeInteger(refusal.keyExpiresAtMs));
    assert.deepEqual(refusal.result.snapshot, start.snapshot);
    assert.equal(refusal.snapshot.seriesId, "series");
    const initialPosts = (await inspect()).posts;
    const unreadable = { ...makeCommand(randomUUID(), limit - 2), epoch: state.epoch + 1 };
    assert.equal((await replica.writeExternal(boundary, unreadable, "start", registration, identity.participantId,
      Date.now() + 3000, signal, async () => true, refusal.connection)).status, "denied");
    assert.equal((await inspect()).posts, initialPosts);
    assert.equal((await send(randomUUID(), limit - 2, refusal.connection)).status, "accepted");
    const last = randomUUID();
    await change("after");
    assert.equal((await send(last, limit - 1, refusal.connection)).status, "unknown");
    const restored = await resume(last);
    assert.ok("result" in restored && restored.result.status === "accepted");
    assert.equal(restored.snapshot.revision, limit);
    const [current] = await Promise.all([readExternal(boundary, signal), once(child, "message")]);
    assert.equal(current.snapshot.revision, limit);
    const before = await inspect();
    assert.equal((await send(randomUUID(), limit, restored.connection)).status, "denied");
    assert.equal((await inspect()).posts, before.posts);
    const repeated = await resume(last);
    assert.ok("connection" in repeated);
    assert.equal(repeated.snapshot.revision, limit);
    post.request.properties.expectedRevision.minimum = limit;
    checkRecovery(config, false, "no readable successor for any allowed command");
  }
});

test("only the admitted host receives its assigned input; catalog changes revoke content and require new approval", async t => {
  configureFeeds(t);
  configureServer(t);
  const f = pluginHttpFixture();
  let role: "host" | "member" = "host";
  const adapter = createMemoryRoomPlugins(() => ({ tenantId: "tenant", roomId: "room" }), {
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => ({ identity: { tenantId: "tenant", roomId: "room", identityId: "identity", participantId: "participant", authEpoch: 1 },
      role, permissions: [], isOwner: false })
  });
  Object.defineProperty(f.deps.storage, "roomPluginAccess", { value: adapter.access });
  const pkg = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "local.feed", version: "1.0.0",
    displayName: "Local", configSchema: {}, capabilities: [
      { name: "prices", capability: "data.public.read", version: 1, access: "read", required: true },
      { name: "chart", capability: "view.series", version: 1, access: "write", required: true }
    ] }, "export function init() {}");
  const uploaded = (await call(f, "POST", "packages?schemaVersion=2", pkg.bytes)).json().package;
  const library = async () => (await call(f, "GET", "packages?schemaVersion=2")).json();
  const { local } = await library();
  assert.deepEqual(local.serverTargets, [{ catalogId: "simulation", protocolVersion: 2, methods: ["GET"],
    targetFingerprint: local.serverTargets[0].targetFingerprint }]);
  assert.doesNotMatch(JSON.stringify(await library()), /private\.example|simulation\.key|8\.8\.8\.8/);
  const choice = { readRoles: ["host"], assignments: { prices: 0 } };
  const approval = (policy: typeof local) => ({ artifactSha256: pkg.artifactSha256,
    descriptorSha256: roomPluginSha256(Buffer.from(canonicalPluginDescriptor(localPluginDescriptor(pkg.artifact.manifest, policy, choice)))) });
  const body = { schemaVersion: 2, expectedRevision: 0, packageId: uploaded.packageId, version: uploaded.version,
    artifactSha256: pkg.artifactSha256, config: {}, approvedCapabilities: [], enabled: true, choice, bindingApproval: approval(local) };
  const put = async (change: object) => (await call(f, "PUT", "bindings/local.feed", encode({ ...body, ...change }))).captured.statusCode;
  assert.equal(await put({ choice: { ...choice, assignments: { prices: 2 } } }), 400);
  assert.equal(await put({ choice: { ...choice, assignments: { prices: 1 } } }), 403);
  assert.equal(await put({ choice: { ...choice, url: feed.url } }), 400);
  assert.equal(await put({}), 200);
  assert.doesNotMatch(JSON.stringify(await library()), /feed\.example/);
  const path = "runtime?schemaVersion=2&publicInputs=1";
  const grant = async () => (await call(f, "GET", path)).json().bindings[0];
  assert.equal((await call(f, "GET", `${path}&periodMs=1`)).captured.statusCode, 400);
  assert.equal((await call(f, "GET", "runtime?schemaVersion=2")).json().bindings[0].available, false);
  const current = await grant();
  assert.doesNotMatch(JSON.stringify((await call(f, "GET", path)).json()), /private\.example|simulation|8\.8\.8\.8|serverTargets/);
  assert.deepEqual(current.ui, ["view.series"]);
  assert.deepEqual(current.publicInputs, [{ ...feed, logicalName: "prices", targetFingerprint: local.publicTargets[0].targetFingerprint }]);
  const content = current.contentUrl.split("/plugins/")[1];
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = JSON.stringify(JSON.parse(process.env.ROOM_PLUGIN_PUBLIC_INPUTS!).reverse());
  assert.deepEqual((await grant()).publicInputs, current.publicInputs);
  const moduleResponse = (await call(f, "GET", content)).captured;
  assert.equal(moduleResponse.statusCode, 200);
  assert.ok(moduleResponse.bytes.length);
  assert.doesNotMatch(moduleResponse.bytes.toString(), /feed\.example/);
  role = "member";
  const denied = await grant();
  assert.equal(denied.available, false);
  assert.equal(denied.publicInputs, undefined);
  assert.equal((await call(f, "GET", content)).captured.statusCode, 403);
  role = "host";
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = "[]";
  assert.equal((await grant()).available, false);
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = JSON.stringify([{ ...feed, url: `${feed.url}/new` }]);
  assert.equal((await grant()).available, false);
  assert.equal((await call(f, "GET", content)).captured.statusCode, 403);
  assert.equal(await put({ expectedRevision: 1 }), 403);
  assert.equal(await put({ expectedRevision: 1, bindingApproval: approval((await library()).local) }), 200);
  assert.equal((await grant()).publicInputs[0].url, `${feed.url}/new`);
  assert.equal((await call(f, "GET", content)).captured.statusCode, 403);
});

for (const scenario of ["changed", "removed", "removed near legacy v2 limit", "removed before external install"]) test(`mixed runtime: public input ${scenario} and restored`, async t => {
  const removed = scenario !== "changed", legacyOverflow = scenario === "removed near legacy v2 limit";
  const external = scenario === "removed before external install";
  if (external) configureServer(t);
  configureFeeds(t);
  const largeFeed = { ...feed, url: `${feed.url}/${"a".repeat(legacyOverflow ? 64300 : external ? 64000 : 61000)}` };
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = JSON.stringify([largeFeed]);
  const f = pluginHttpFixture();
  const adapter = createMemoryRoomPlugins(() => ({ tenantId: "tenant", roomId: "room" }), {
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => ({ identity: { tenantId: "tenant", roomId: "room", identityId: "identity", participantId: "participant", authEpoch: 1 },
      role: "host", permissions: [], isOwner: false })
  });
  Object.defineProperty(f.deps.storage, "roomPluginAccess", { value: adapter.access });
  Object.assign(f.deps, { roomExecutionGeneration: async () => null });
  const headers = { authorization: httpTestBearer, accept: external ? ROOM_PLUGIN_EXTERNAL_ACCEPT : ROOM_PLUGIN_SHARED_ACCEPT };
  const commands = Array.from({ length: ROOM_PLUGIN_V2_LIMITS.messageDefinitions }, (_, i) => ({
    name: `${"x".repeat(31)}.move${i}`.padEnd(ROOM_PLUGIN_V2_LIMITS.logicalNameBytes, "x"),
    schemaVersion: 1, payloadSchema: { type: "null" as const }
  }));
  const baseManifest = { schemaVersion: 2 as const, sdkApiVersion: 2 as const, version: "1.0.0", displayName: "Large", configSchema: {} };
  const prices = createRoomPluginV2Artifact({ ...baseManifest, id: "local.large", capabilities: [
    { name: "prices", capability: "data.public.read", version: 1, access: "read", required: true }
  ] }, "export function init() {}");
  const game = createRoomPluginV2Artifact({ ...baseManifest, id: "shared.large", capabilities: [
    { name: "read", capability: "shared.snapshot.read", version: 1, access: "read", required: true },
    { name: "write", capability: "shared.command.send", version: 1, access: "write", required: true },
    { name: "run", capability: "room.execute", version: 1, access: "write", required: true }
  ], channels: [{ name: "game", owner: "room", stateVersion: 1, commands,
    publicSnapshot: { schemaVersion: 1, schema: { type: "null" } } }] }, "export function init() {}", "export function init() { return 1 }");
  const policy = (await call(f, "GET", "packages?schemaVersion=2", undefined, headers)).json().local;
  const upload = async (pkg: typeof game, inventory = policy) => {
    const { packageId } = (await call(f, "POST", "packages?schemaVersion=2", pkg.bytes)).json().package;
    const { manifest } = pkg.artifact;
    return (expectedRevision: number, choice: Parameters<typeof localPluginDescriptor>[2]) => {
      const descriptorSha256 = roomPluginSha256(Buffer.from(canonicalPluginDescriptor(localPluginDescriptor(manifest, inventory, choice))));
      return call(f, "PUT", `bindings/${manifest.id}`, encode({ schemaVersion: 2, expectedRevision, packageId,
        version: manifest.version, artifactSha256: pkg.artifactSha256, config: {}, approvedCapabilities: [], enabled: true,
        choice, bindingApproval: { artifactSha256: pkg.artifactSha256, descriptorSha256 } }), headers);
    };
  };
  const installFeed = await upload(prices), installGame = await upload(game);
  const readRoles = ["host", "member"];
  const choice = (count: number) => ({ assignments: {}, readRoles, channels: [{ name: "game", readRoles,
    operationRoles: Object.fromEntries(commands.map(({ name }, i) => [name, i < count ? ["member"] : []])) }] });
  const feedChoice = { readRoles, assignments: { prices: 0 } };
  assert.equal((await installFeed(0, feedChoice)).captured.statusCode, 200);
  const denied = await installGame(1, choice(commands.length));
  assert.equal(denied.captured.statusCode, 409);
  assert.equal(denied.json().error, "plugin_runtime_config_too_large");
  const runtime = (shared = true) => call(f, "GET", "runtime?schemaVersion=2&publicInputs=1", undefined,
    shared ? headers : { authorization: httpTestBearer });
  const before = await runtime(false);
  assert.equal(before.json().bindings[0].available, true);
  assert.ok(before.captured.bytes.length <= ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, String(before.captured.bytes.length));
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = JSON.stringify(removed ? [] : [{ ...largeFeed, periodMs: feed.periodMs + 1 }]);
  assert.equal((await runtime()).json().bindings[0].available, false);
  if (external) {
    // Removing the public target shifts the server assignment to index zero.
    const model = createRoomPluginV2Artifact({ ...baseManifest, id: "external.model", capabilities: [
      { name: "read", capability: "shared.snapshot.read", version: 1, access: "read", required: true }
    ], channels: [{ name: "count", owner: "external", connection: "source", protocolVersion: 2, stateVersion: 1,
      commands: [], publicSnapshot: { schemaVersion: 1, schema: { type: "boolean" } } }] }, "export function init() {}");
    const current = (await call(f, "GET", "packages?schemaVersion=2", undefined, headers)).json().local;
    const installModel = await upload(model, current);
    assert.equal((await installModel(1, { assignments: { source: 0 }, readRoles,
      channels: [{ name: "count", readRoles, operationRoles: {} }] })).captured.statusCode, 200);
    process.env.ROOM_PLUGIN_PUBLIC_INPUTS = JSON.stringify([largeFeed]);
    for (const accept of [undefined, ROOM_PLUGIN_SHARED_ACCEPT, ROOM_PLUGIN_EXTERNAL_ACCEPT]) {
      const response = await call(f, "GET", "runtime?schemaVersion=2&publicInputs=1", undefined,
        { authorization: httpTestBearer, ...(accept ? { accept } : {}) });
      assert.equal(response.captured.statusCode, 200);
      assert.ok(response.captured.bytes.length <= ROOM_PLUGIN_RUNTIME_CONFIG_BYTES);
      const available = Object.fromEntries(response.json().bindings.map((b: { pluginId: string; available: boolean }) =>
        [b.pluginId, b.available]));
      assert.deepEqual(available, { "local.large": accept !== ROOM_PLUGIN_EXTERNAL_ACCEPT,
        "external.model": accept === ROOM_PLUGIN_EXTERNAL_ACCEPT }, accept);
    }
    return;
  }
  assert.equal((await installGame(1, choice(removed ? commands.length : 1))).captured.statusCode, 200);
  const revoked = (await runtime()).json().bindings;
  assert.equal(revoked.find((b: { pluginId: string }) => b.pluginId === "local.large").available, false);
  assert.equal(revoked.find((b: { pluginId: string }) => b.pluginId === "shared.large").available, true);
  process.env.ROOM_PLUGIN_PUBLIC_INPUTS = JSON.stringify([largeFeed]);
  const legacy = await runtime(false);
  assert.equal(legacy.captured.statusCode, 200);
  assert.ok(legacy.captured.bytes.length <= ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, String(legacy.captured.bytes.length));
  const legacyGame = legacy.json().bindings.find((b: { pluginId: string }) => b.pluginId === "shared.large");
  assert.equal(legacyGame.available, false);
  assert.equal(legacy.json().bindings.find((b: { pluginId: string }) => b.pluginId === "local.large").available, !legacyOverflow);
  const expanded = { ...before.json(), bindings: [...before.json().bindings, legacyGame] };
  assert.equal(encode(expanded).length > ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, legacyOverflow);
  const result = await runtime();
  assert.equal(result.json().bindings.length, 2);
  assert.ok(result.captured.bytes.length < ROOM_PLUGIN_RUNTIME_CONFIG_BYTES);
  const player = result.json();
  const grant = player.bindings.find((b: { pluginId: string }) => b.pluginId === "shared.large").shared[0];
  assert.deepEqual(grant.commands, []);
  assert.equal(player.bindings.find((b: { pluginId: string }) => b.pluginId === "local.large").available, !removed);
  if (removed) {
    const retry = await installFeed(2, feedChoice);
    assert.equal(retry.json().error, "plugin_runtime_config_too_large");
    return;
  }
  grant.commands = commands.map(c => c.name);
  assert.ok(encode(player).length > ROOM_PLUGIN_RUNTIME_CONFIG_BYTES);
});

test("room installation rechecks execution support and command consent; a viewer receives only read access", async t => {
  configureServer(t);
  const f = pluginHttpFixture();
  const manifest = { glbPath: "scene.glb", sceneResources: [
    { id: "counter", node: "Counter", actions: ["pick"], properties: { visibility: "boolean" } }
  ] };
  const archive = createStoredZip([{ name: "scene.json", content: JSON.stringify(manifest) },
    { name: "scene.glb", content: resourceGlb([{ name: "Counter" }]) }]);
  const room = { tenantId: "tenant", roomId: "room", templateSnapshot: {}, sceneBundleUrl: roomSceneManifestPath("room", roomPluginSha256(archive)) };
  let roomUnavailable = false;
  Object.defineProperties(f.deps.storage, { getRoom: { value: async () => {
    if (roomUnavailable) throw new Error("temporary scene lookup failure");
    return room;
  } }, readRoomSceneArchive: { value: async () => archive } });
  let role: "host" | "member" = "host";
  const adapter = createMemoryRoomPlugins(() => room, {
    roomInstance: () => "1".repeat(32),
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => ({ identity: { tenantId: "tenant", roomId: "room", identityId: "identity", participantId: "participant", authEpoch: 1 },
      role, permissions: [], isOwner: false })
  });
  Object.defineProperty(f.deps.storage, "roomPluginAccess", { value: adapter.access });
  const pkg = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "shared.counter", version: "1.0.0",
    displayName: "Counter", configSchema: {}, capabilities: [
      { name: "select", capability: "input.scene", version: 1, access: "read", required: true },
      { name: "read", capability: "shared.snapshot.read", version: 1, access: "read", required: true },
      { name: "write", capability: "shared.command.send", version: 1, access: "write", required: true },
      { name: "run", capability: "room.execute", version: 1, access: "write", required: true }
    ], channels: [{ name: "counter", owner: "room", stateVersion: 1,
      commands: [{ name: "increment", schemaVersion: 1, payloadSchema: { type: "null" } }],
      publicSnapshot: { schemaVersion: 1, schema: { type: "number", minimum: 0, maximum: 10 } } }] },
    "export function init() {}", "export function init() { return 1 }");
  const uploaded = (await call(f, "POST", "packages?schemaVersion=2", pkg.bytes)).json().package;
  const headers = { authorization: httpTestBearer, accept: ROOM_PLUGIN_SHARED_ACCEPT };
  const policy = async () => (await call(f, "GET", "packages?schemaVersion=2", undefined, headers)).json().local;
  assert.equal((await policy()).roomPolicyFingerprint, undefined);
  let available = true;
  Object.assign(f.deps, { roomExecutionGeneration: async () => available ? null : undefined });
  const readRoles = ["host", "member"];
  const choice = { assignments: { select: 0 }, readRoles, channels: [{ name: "counter", readRoles, operationRoles: { increment: ["host"] } }] };
  const descriptor = localPluginDescriptor(pkg.artifact.manifest, await policy(), choice);
  const descriptorSha256 = roomPluginSha256(Buffer.from(canonicalPluginDescriptor(descriptor)));
  const put = (changes = {}, requestHeaders: Record<string, string> = headers) => call(f, "PUT", "bindings/shared.counter", encode({ schemaVersion: 2, expectedRevision: 0,
    packageId: uploaded.packageId, version: uploaded.version, artifactSha256: pkg.artifactSha256, config: {},
    approvedCapabilities: [], enabled: true, choice, bindingApproval: { artifactSha256: pkg.artifactSha256, descriptorSha256 }, ...changes }), requestHeaders);
  const oldHeaders = { authorization: httpTestBearer };
  assert.equal((await put({}, oldHeaders)).captured.statusCode, 400);
  available = false;
  assert.equal((await put()).captured.statusCode, 400);
  available = true;
  const realtime = process.env.FEATURE_ROOM_STATE_REALTIME;
  try {
    process.env.FEATURE_ROOM_STATE_REALTIME = "false";
    assert.equal((await policy()).roomPolicyFingerprint, undefined);
    const denied = await put();
    assert.equal(denied.captured.statusCode, 400);
    assert.equal(denied.json().error, "unsupported_capability");
  } finally {
    if (realtime === undefined) delete process.env.FEATURE_ROOM_STATE_REALTIME;
    else process.env.FEATURE_ROOM_STATE_REALTIME = realtime;
  }
  assert.equal((await put({ choice: { ...choice, channels: [{ ...choice.channels[0], operationRoles: { increment: readRoles } }] } })).captured.statusCode, 403);
  const installed = await put();
  assert.equal(installed.captured.statusCode, 200);
  const server = adapter.access.server({ actorType: "room-session", expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
    proof: { tenantId: "tenant", roomId: "room", identityId: "identity", participantId: "participant", authEpoch: 1 } },
    null, await loadPluginScene(f.deps.storage, room.roomId));
  await server.snapshot(snapshot => {
    assert.equal(snapshot.bindings.length, 1);
    assert.doesNotMatch(JSON.stringify(snapshot), /private\.example|simulation|8\.8\.8\.8|serverTargets/);
  });
  assert.equal((await put({ expectedRevision: installed.json().revision })).captured.statusCode, 400);
  // Switching away from a room owner would silently discard the running game.
  const client = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "shared.counter", version: "2.0.0",
    displayName: "Local counter", configSchema: {}, capabilities: [] }, "export function init() {}");
  const next = (await call(f, "POST", "packages?schemaVersion=2", client.bytes)).json();
  const localChoice = { readRoles, assignments: {} };
  const local = localPluginDescriptor(client.artifact.manifest, await policy(), localChoice);
  const replace = (expectedRevision: number) => put({ expectedRevision, packageId: next.package.packageId, version: next.package.version,
    artifactSha256: client.artifactSha256, choice: localChoice, bindingApproval: { artifactSha256: client.artifactSha256,
      descriptorSha256: roomPluginSha256(Buffer.from(canonicalPluginDescriptor(local))) } });
  assert.equal((await replace(installed.json().revision)).captured.statusCode, 400);
  const path = "runtime?schemaVersion=2&publicInputs=1";
  const grants = async () => (await call(f, "GET", path, undefined, headers)).json().bindings
    .find((binding: { packageId: string }) => binding.packageId === uploaded.packageId).shared;
  assert.deepEqual(await grants(), [{ name: "counter", commands: ["increment"] }]);
  role = "member";
  assert.deepEqual(await grants(), [{ name: "counter", commands: [] }]);
  role = "host";
  const v1 = (await call(f, "POST", "packages", f.bytes)).json().package;
  const mixed = await call(f, "PUT", "bindings/fixture", encode({ ...bindingInput(f, installed.json().revision), packageId: v1.packageId }));
  assert.equal(mixed.captured.statusCode, 200);
  roomUnavailable = true;
  assert.equal((await call(f, "GET", path, undefined, headers)).captured.statusCode, 503);
  const oldRuntime = await call(f, "GET", path);
  assert.equal(oldRuntime.captured.statusCode, 200);
  roomUnavailable = false;
  const legacy = oldRuntime.json().bindings;
  assert.equal(legacy.length, 2);
  assert.ok(legacy.some((b: { schemaVersion: number; contentUrl?: string }) => b.schemaVersion === 1 && b.contentUrl));
  const unavailable = legacy.find((b: { schemaVersion: number }) => b.schemaVersion === 2);
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.shared, undefined);
  const oldLibrary = (await call(f, "GET", "packages?schemaVersion=2")).json();
  assert.equal(oldLibrary.local.roomPolicyFingerprint, undefined);
  assert.deepEqual(oldLibrary.bindings.map((b: { pluginId: string }) => b.pluginId), ["fixture"]);
  const disable = { expectedRevision: mixed.json().revision, enabled: false, choice: undefined, bindingApproval: undefined };
  assert.equal((await put(disable, oldHeaders)).json().error, "plugin_invalid_binding");
  assert.deepEqual(await grants(), [{ name: "counter", commands: ["increment"] }]);
  const disabled = await put(disable);
  assert.equal(disabled.captured.statusCode, 200);
  assert.equal((await replace(disabled.json().revision)).captured.statusCode, 400);
  const remove = (requestHeaders: Record<string, string>) => call(f, "DELETE", "bindings/shared.counter?schemaVersion=2",
    encode({ expectedRevision: disabled.json().revision }), requestHeaders);
  assert.equal((await remove(oldHeaders)).json().error, "plugin_invalid_binding");
  const removed = await remove(headers);
  assert.equal(removed.captured.statusCode, 200);
  assert.equal((await replace(removed.json().revision)).captured.statusCode, 200);
});

test("local author consent covers role and checked scene target; runtime rechecks both and the exact generation", async () => {
  const f = pluginHttpFixture();
  const manifest = { glbPath: "scene.glb", sceneResources: [
    { id: "boat", node: "Boat", actions: [], properties: { pose: "m+quaternion" } },
    { id: "part", node: "Handle", actions: ["pick"], properties: { visibility: "boolean" } }
  ] };
  const model = resourceGlb([{ name: "Boat" }, { name: "Handle" }]);
  const archive = createStoredZip([{ name: "scene.json", content: JSON.stringify(manifest) }, { name: "scene.glb", content: model }]);
  const room = { tenantId: "tenant", roomId: "room", templateSnapshot: {}, sceneBundleUrl: roomSceneManifestPath("room", roomPluginSha256(archive)) };
  let role: "host" | "member" = "host";
  let demoteDuringRead = false;
  const adapter = createMemoryRoomPlugins(() => room, { minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => {
      if (demoteDuringRead) {
        demoteDuringRead = false;
        queueMicrotask(() => { role = "member"; });
      }
      return { identity: { tenantId: "tenant", roomId: "room", identityId: "identity", participantId: "participant", authEpoch: 1 },
        role, permissions: [], isOwner: false };
    } });
  let reads = 0;
  const plain = createStoredZip([{ name: "scene.json", content: JSON.stringify({ glbPath: "scene.glb" }) },
    { name: "scene.glb", content: model }]);
  const plainUrl = roomSceneManifestPath("room", roomPluginSha256(plain));
  let roomUnavailable = false;
  Object.defineProperties(f.deps.storage, { roomPluginAccess: { value: adapter.access }, getRoom: { value: async () => {
    if (roomUnavailable) throw new Error("temporary scene lookup failure");
    return room;
  } },
    readRoomSceneArchive: { value: async () => { reads++; return room.sceneBundleUrl === plainUrl ? plain : archive; } } });
  const pkg = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "local.scene", version: "1.0.0",
    displayName: "Local", configSchema: {}, capabilities: [
      { name: "select", capability: "input.scene", version: 1, access: "read", required: true },
      { name: "show", capability: "view.scene", version: 1, access: "write", required: true }
    ] }, "export function init() {}");
  const uploaded = (await call(f, "POST", "packages?schemaVersion=2", pkg.bytes)).json().package;
  const { local } = (await call(f, "GET", "packages?schemaVersion=2")).json();
  const targets = async (accept: string) => (await call(f, "GET", "packages?schemaVersion=2", undefined,
    { authorization: httpTestBearer, accept })).json().local.targets;
  assert.deepEqual(await targets(ROOM_PLUGIN_SHARED_ACCEPT), local.targets);
  assert.deepEqual(local.targets.map((target: { capability: string }) => target.capability), ["view.scene", "input.scene", "view.scene"]);
  assert.deepEqual((await targets(ROOM_PLUGIN_EXTERNAL_ACCEPT)).map((target: { capability: string }) => target.capability),
    ["view.scene", "motion.bind", "input.scene", "view.scene"]);
  const choice = { readRoles: ["host"], assignments: { select: 1, show: 2 } };
  const descriptor = localPluginDescriptor(pkg.artifact.manifest, local, choice);
  const descriptorSha256 = roomPluginSha256(Buffer.from(canonicalPluginDescriptor(descriptor)));
  const body = { schemaVersion: 2, expectedRevision: 0, packageId: uploaded.packageId, version: uploaded.version,
    artifactSha256: pkg.artifactSha256, config: {}, approvedCapabilities: [], enabled: true };
  const approve = { ...body, choice, bindingApproval: { artifactSha256: pkg.artifactSha256, descriptorSha256 } };
  const put = (value: unknown) => call(f, "PUT", "bindings/local.scene", encode(value));
  assert.equal((await put({ ...approve, choice: { ...choice, readRoles: ["member"] } })).captured.statusCode, 403);
  assert.equal((await put({ ...approve, choice: { ...choice, assignments: { select: 0, show: 5 } } })).captured.statusCode, 400);
  const installed = await put(approve);
  assert.equal(installed.captured.statusCode, 200);
  const runtime = async () => (await call(f, "GET", "runtime?schemaVersion=2")).json().bindings[0];
  const read = f.blobs.read;
  f.blobs.read = async () => { throw new Error("temporary package read failure"); };
  const failed = await call(f, "GET", "runtime?schemaVersion=2");
  assert.equal(failed.captured.statusCode, 503);
  assert.deepEqual(failed.json(), { error: "plugin_package_not_ready" });
  f.blobs.read = read;
  const grant = await runtime();
  assert.equal(grant.available, true);
  assert.equal(grant.generation, installed.json().revision);
  assert.equal(grant.scene.assetSha256, roomPluginSha256(model));
  assert.deepEqual(grant.scene.resources, descriptor.resources);
  const path = grant.contentUrl.split("/plugins/")[1];
  roomUnavailable = true;
  assert.equal((await call(f, "GET", "runtime?schemaVersion=2")).captured.statusCode, 503);
  assert.equal((await call(f, "GET", path)).captured.statusCode, 503);
  assert.equal((await call(f, "GET", "runtime")).captured.statusCode, 200);
  roomUnavailable = false;
  assert.deepEqual(await runtime(), grant);
  assert.equal((await call(f, "GET", path)).captured.statusCode, 200);
  assert.equal((await call(f, "GET", path.replace(/generation=\d+$/, "generation=99"))).captured.statusCode, 403);
  demoteDuringRead = true;
  assert.equal((await runtime()).available, false);
  assert.equal((await call(f, "GET", path)).captured.statusCode, 403);
  role = "host";
  room.sceneBundleUrl = plainUrl;
  const previousReads = reads;
  assert.equal((await runtime()).available, false);
  assert.equal((await call(f, "GET", path)).captured.statusCode, 403);
  assert.equal(reads, previousReads + 1);
  room.sceneBundleUrl = "";
  assert.equal((await put({ ...body, expectedRevision: 1, enabled: false })).captured.statusCode, 200);
});

import assert from "node:assert/strict";
import test from "node:test";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import { createMemoryRoomPlugins } from "./memory.js";
import { seedMixedLibraryFixture } from "./rw-storage-fixture.test-helper.js";
import { RoomPluginAccessError } from "./access-contracts.js";
import { pluginHttpFixture, pluginHttpRequest, pluginHttpResponse } from "./http-test-helper.js";
import { handleRoomPluginHttp } from "./http.js";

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
  test(`R negotiates metadata only and protects hidden packages and bindings at threshold ${threshold}`, async () => {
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
    const mixed = (await call(f, "GET", "packages?schemaVersion=2")).json();
    assert.equal(mixed.schemaVersion, 2);
    assert.equal(mixed.revision, fixture.revision);
    assert.equal(mixed.packages.length, fixture.packages.filter(p => p.record.state !== "deleted").length);
    assert.equal(mixed.bindings.length, fixture.bindings.length);
    assert.doesNotMatch(JSON.stringify(mixed), /storageKey|backendFingerprint|VRATA_ROOM_ONLY_MARKER/);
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
    assert.equal((await call(f, "GET", `packages/${chess.record.packageId}/content`)).captured.statusCode, 403);
    assert.equal((await call(f, "POST", "packages", chess.artifact.bytes)).captured.statusCode, 400);
    assert.equal((await call(f, "POST", "packages?schemaVersion=2", chess.artifact.bytes)).captured.statusCode, 400);
    for (const { record } of fixture.packages.filter(p => p.record.manifest.schemaVersion === 2)) {
      assert.equal((await call(f, "DELETE", `packages/${record.packageId}`)).captured.statusCode, 404);
    }
    assert.ok(!f.calls.includes("config"));
    const content = await call(f, "GET", `packages/${legacy.packageId}/content`);
    assert.equal(content.captured.statusCode, 200);
    assert.deepEqual(content.captured.bytes, Buffer.from(fixture.byKey.legacyWelcome.artifact.bytes));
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

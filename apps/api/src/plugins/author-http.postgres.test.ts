import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { AUTHOR_HTTP_CONFIG, AUTHOR_HTTP_SOURCE, assertAuthorHttpDenied, assertAuthorHttpPublicDto,
  authorHttpArtifact, authorHttpBearer, authorHttpBinding, authorHttpPath,
  startAuthorHttpFixture, type AuthorHttpPackage, type AuthorHttpRoom } from "./author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 180_000 };

test("real HTTP plugin authority and immutable publication boundaries on an isolated v2 schema", postgres, async t => {
  const h = await startAuthorHttpFixture(t);
  async function installed() {
    const f = await h.room(); const value = await h.upload(f); assert.equal((await h.bind(f, value)).status, 200);
    return { ...f, value };
  }
  // Authorization and malformed-request tests must not depend on a successful blob upload first.
  // A well-formed local ID/body proves denial precedes package lookup, validation or private IO.
  async function unchanged(f: AuthorHttpRoom, run: () => Promise<void>) {
    const before = await h.snapshot(f.room.roomId); await run(); assert.deepEqual(await h.snapshot(f.room.roomId), before);
  }
  async function content(f: AuthorHttpRoom, value: AuthorHttpPackage, token = f.host.token) {
    return h.request(authorHttpPath(f.room.roomId, `packages/${value.packageId}/content`), "GET", authorHttpBearer(token));
  }
  async function policyFloors() {
    const relation = (await h.pool.query("select to_regclass('public.room_identity_protocol_policy') as policy")).rows[0].policy;
    const shared = relation ? (await h.pool.query("select minimum_protocol from public.room_identity_protocol_policy where singleton=true")).rows[0].minimum_protocol : null;
    return { owned: await h.storage.identityProtocol.minimum(), shared };
  }

  await t.test("Host invite admission installs, lists, binds and returns exact hash-verified bytes to an admitted Member", async () => {
    const f = await installed(); const member = await h.session(f.room.roomId);
    const library = await h.request(authorHttpPath(f.room.roomId, "packages"), "GET", authorHttpBearer(f.host.token));
    assert.equal(library.status, 200);
    const dto = library.json<{ packages: AuthorHttpPackage[]; revision: number; bindings: unknown[] }>();
    assert.equal(dto.revision, 1); assert.equal(dto.packages.length, 1); assert.equal(dto.bindings.length, 1);
    const row = (await h.snapshot(f.room.roomId)).packages[0];
    assertAuthorHttpPublicDto(dto, [h.localRoot, row.storage_key, row.backend_fingerprint, f.host.token, f.host.identityCredential]);
    const runtime = await h.request(authorHttpPath(f.room.roomId, "runtime"), "GET", authorHttpBearer(member.token));
    assert.equal(runtime.status, 200);
    const snapshot = runtime.json<{ revision: number; leaseExpiresAtMs: number; bindings: Array<{ contentUrl: string; config: unknown }> }>();
    assert.equal(snapshot.revision, 1); assert.equal(snapshot.bindings.length, 1);
    assert.equal(snapshot.bindings[0].contentUrl, authorHttpPath(f.room.roomId, `packages/${f.value.packageId}/content`));
    assert.deepEqual(snapshot.bindings[0].config, { label: AUTHOR_HTTP_CONFIG });
    assert.ok(snapshot.leaseExpiresAtMs > Date.now()); assert.ok(snapshot.leaseExpiresAtMs <= Date.now() + 5000);
    assertAuthorHttpPublicDto(snapshot, [h.localRoot, row.storage_key, row.backend_fingerprint, member.token]);
    const bytes = await content(f, f.value, member.token);
    assert.equal(bytes.status, 200); assert.deepEqual(bytes.bytes, Buffer.from(authorHttpArtifact().bytes));
    assert.equal(createHash("sha256").update(bytes.bytes).digest("hex"), f.value.artifactSha256);
    assert.equal(bytes.headers["x-artifact-sha256"], f.value.artifactSha256);
    assert.equal(bytes.headers["content-type"], "application/octet-stream"); assert.equal(bytes.headers["x-content-type-options"], "nosniff");
    assert.equal(bytes.headers["cache-control"], "no-store"); assert.match(bytes.headers["content-security-policy"], /^sandbox;/);
    assert.equal(bytes.headers["content-length"], String(f.value.byteLength));
    assert.equal((await h.upload(f)).packageId, f.value.packageId, "idempotent exact bytes retain their immutable package ID");
    assert.equal((await h.snapshot(f.room.roomId)).packages.length, 1);
  });

  await t.test("CAS serializes competing writes; disabled bindings still prohibit deletion until explicit unbind", async () => {
    const f = await installed();
    const outcomes = await Promise.all([h.bind(f, f.value, 1, { config: { label: "first" } }),
      h.bind(f, f.value, 1, { config: { label: "second" } })]);
    assert.deepEqual(outcomes.map(value => value.status).sort(), [200, 409]);
    assertAuthorHttpDenied(outcomes.find(value => value.status === 409)!, 409, "plugin_revision_conflict");
    assert.equal((await h.bind(f, f.value, 2, { enabled: false })).status, 200);
    const disabledRuntime = await h.request(authorHttpPath(f.room.roomId, "runtime"), "GET", authorHttpBearer(f.host.token));
    assert.equal(disabledRuntime.status, 200); assert.deepEqual(disabledRuntime.json<{ bindings: unknown[] }>().bindings, []);
    await unchanged(f, async () => {
      assertAuthorHttpDenied(await content(f, f.value), 403, "plugin_content_not_bound");
      assertAuthorHttpDenied(await h.request(authorHttpPath(f.room.roomId, `packages/${f.value.packageId}`), "DELETE",
        authorHttpBearer(f.host.token)), 409, "plugin_package_bound");
      assertAuthorHttpDenied(await h.request(authorHttpPath(f.room.roomId, `bindings/${f.value.pluginId}`), "DELETE",
        authorHttpBearer(f.host.token), { expectedRevision: 2 }), 409, "plugin_revision_conflict");
    });
    assert.equal((await h.request(authorHttpPath(f.room.roomId, `bindings/${f.value.pluginId}`), "DELETE",
      authorHttpBearer(f.host.token), { expectedRevision: 3 })).status, 200);
    assert.equal((await h.request(authorHttpPath(f.room.roomId, `packages/${f.value.packageId}`), "DELETE", authorHttpBearer(f.host.token))).status, 200);
    const after = await h.snapshot(f.room.roomId);
    assert.equal(after.packages[0].state, "deleted"); assert.deepEqual(after.bindings, []); assert.equal(Number(after.state[0].revision), 4);
    assert.equal(Object.hasOwn(after.files, after.packages[0].storage_key), false);
  });

  await t.test("cross-room and cross-tenant package IDs never select foreign artifacts; encoded local IDs are rejected", async () => {
    const f = await installed(); const other = await h.room();
    const tenant = `author-http-${randomUUID()}`;
    const created = await h.request("/api/tenants", "POST", h.adminHeaders, { tenantId: tenant, name: "Isolated foreign tenant" }); assert.equal(created.status, 201);
    const foreign = await h.room(tenant); const foreignValue = await h.upload(foreign);
    await unchanged(f, async () => {
      assertAuthorHttpDenied(await h.request(authorHttpPath(other.room.roomId, "runtime"), "GET", authorHttpBearer(f.host.token)), 403, "room_mismatch");
      assertAuthorHttpDenied(await h.request(authorHttpPath(foreign.room.roomId, `packages/${foreignValue.packageId}/content`), "GET",
        authorHttpBearer(f.host.token)), 403, "room_mismatch");
      assertAuthorHttpDenied(await content(f, foreignValue), 403, "plugin_content_not_bound");
      assertAuthorHttpDenied(await h.bind(f, foreignValue, 1), 404, "plugin_package_not_found");
      for (const suffix of ["packages/not-a-uuid/content", "packages/%2e%2e%2fprivate/content", "bindings/a%2fb"]) {
        assertAuthorHttpDenied(await h.request(authorHttpPath(f.room.roomId, suffix), suffix.startsWith("bindings") ? "PUT" : "GET",
          authorHttpBearer(f.host.token), suffix.startsWith("bindings") ? authorHttpBinding(f.value, 1) : undefined), 400, "plugin_invalid_request");
      }
    });
    assert.equal((await content(foreign, foreignValue)).status, 403, "foreign but unbound content is also unavailable to its Host");
  });

  await t.test("API restart after PUT ACK settlement loses producer tickets but HTTP room DELETE still clears metadata and private bytes", async () => {
    const f = await h.room(); const artifact = authorHttpArtifact("producer-gone");
    const floorsBefore = await policyFloors(); const before = await h.snapshot(f.room.roomId);
    const id = await h.arm("upload-settled", f.room.roomId);
    const pending = h.request(authorHttpPath(f.room.roomId, "packages"), "POST", authorHttpBearer(f.host.token), artifact.bytes);
    // The tracked child is deliberately stopped with the HTTP request still open. Discard transport errors, never log them.
    const writerOutcome = pending.then(response => ({ response }), () => ({ response: null }));
    try {
      await h.phase(id, "upload-settled");
      const settled = await h.snapshot(f.room.roomId); assert.equal(settled.packages.length, 1);
      const value = settled.packages[0];
      assert.equal(value.state, "reserved"); assert.equal(value.upload_settled, true);
      assert.equal(value.artifact_sha256, artifact.artifactSha256); assert.equal(settled.files[value.storage_key], artifact.artifactSha256);
      assert.deepEqual(settled.bindings, []); assert.equal(Number(settled.state[0].revision), 0);

      const restarted = await h.restartApi(); assert.notEqual(restarted.currentPid, restarted.previousPid);
      const outcome = await writerOutcome;
      if (outcome.response) assertAuthorHttpDenied(outcome.response, 503, "plugin_operation_pending");
      assert.deepEqual(await h.snapshot(f.room.roomId), settled, "restart must retain the durable ACK and bytes, not revive a publisher");
      // The original RS2 proves that the same room, authority and signing secret survived the restart.
      const library = await h.request(authorHttpPath(f.room.roomId, "packages"), "GET", authorHttpBearer(f.host.token));
      assert.equal(library.status, 200);
      const dto = library.json<{ revision: number; bindings: unknown[]; packages: AuthorHttpPackage[] }>();
      assert.equal(dto.revision, 0); assert.deepEqual(dto.bindings, []); assert.equal(dto.packages.length, 1);
      assert.equal(dto.packages[0].packageId, value.package_id); assert.equal(dto.packages[0].state, "reserved");
      assert.equal(dto.packages[0].uploadSettled, true);
      assertAuthorHttpPublicDto(dto, [h.localRoot, value.storage_key, value.backend_fingerprint, f.host.token, f.host.identityCredential]);
      assertAuthorHttpDenied(await h.request(authorHttpPath(f.room.roomId, `packages/${value.package_id}/content`), "GET",
        authorHttpBearer(f.host.token)), 403, "plugin_content_not_bound");
      assert.deepEqual(await h.snapshot(f.room.roomId), settled);

      const deleted = await h.request(`/api/rooms/${f.room.roomId}`, "DELETE", h.adminHeaders);
      assert.equal(deleted.status, 200); assert.deepEqual(deleted.json(), { ok: true, roomId: f.room.roomId });
      const removed = await h.snapshot(f.room.roomId);
      assert.deepEqual(removed.state, []); assert.deepEqual(removed.packages, []); assert.deepEqual(removed.bindings, []);
      assert.deepEqual(removed.files, before.files);
      assert.deepEqual(removed.io.slice(settled.io.length), ["delete", "temp-delete"]);
      assert.equal(await h.storage.getRoom(f.room.roomId), null);
      assertAuthorHttpDenied(await h.request(authorHttpPath(f.room.roomId, `packages/${value.package_id}/content`), "GET",
        authorHttpBearer(f.host.token)), 409, "identity_required", "identity_recovery_required");
      assert.deepEqual(await h.snapshot(f.room.roomId), removed); assert.deepEqual(await policyFloors(), floorsBefore);
    } finally { await h.resume(); await writerOutcome; }
  });

});

test("page sessions author plugins without becoming runtime credentials", postgres, async t => {
  const h = await startAuthorHttpFixture(t);
  const created = await h.request("/api/personal-room", "POST", {}, { identityProtocolVersion: 2, displayName: "Page plugin owner" });
  assert.equal(created.status, 201);
  const owned = created.json<{ room: AuthorHttpRoom["room"]; identityCredential: string }>();
  const admitted = await h.admit(owned.room.roomId, { identityCredential: owned.identityCredential });
  assert.equal(admitted.status, 200);
  const f = { room: owned.room, host: admitted.json<AuthorHttpRoom["host"]>() };
  const member = await h.session(f.room.roomId);
  const pageBase = `/api/v1/rooms/${encodeURIComponent(f.room.roomId)}`;
  const pluginBase = `${pageBase}/admin/plugins/`;
  const issue = async (identityCredential: string) => {
    const response = await h.request(`${pageBase}/page-session`, "POST", {}, { identityCredential });
    assert.equal(response.status, 201);
    return response.json<{ token: string }>().token;
  };
  const ownerPage = await issue(owned.identityCredential);
  const viewerPage = await issue(member.identityCredential);
  assertAuthorHttpDenied(await h.request(`${pluginBase}packages`, "GET", authorHttpBearer(viewerPage)), 403, "plugin_author_forbidden");
  await h.transition(f, "host/transfer", member);
  const hostOnlyPage = await issue(member.identityCredential);
  assertAuthorHttpDenied(await h.request(`${pluginBase}packages`, "GET", authorHttpBearer(hostOnlyPage)), 403, "plugin_author_forbidden");

  const admin = await h.request(`${pageBase}/admin`, "GET", authorHttpBearer(ownerPage));
  assert.equal(admin.status, 200);
  assert.equal(admin.json<{ capabilities: string[] }>().capabilities.includes("plugins:write"), true);
  const artifact = authorHttpArtifact("page-author", "1.0.0", AUTHOR_HTTP_SOURCE, ["status.set"]);
  const upload = await h.request(`${pluginBase}packages`, "POST", authorHttpBearer(ownerPage), artifact.bytes);
  assert.equal(upload.status, 201);
  const value = upload.json<{ package: AuthorHttpPackage }>().package;
  assert.equal(value.artifactSha256, artifact.artifactSha256);
  assert.equal(createHash("sha256").update(artifact.bytes).digest("hex"), value.artifactSha256);
  const bound = await h.request(`${pluginBase}bindings/${value.pluginId}`, "PUT", authorHttpBearer(ownerPage), authorHttpBinding(value, 0));
  assert.equal(bound.status, 200);
  const library = await h.request(`${pluginBase}packages`, "GET", authorHttpBearer(ownerPage));
  assert.equal(library.status, 200);
  assertAuthorHttpPublicDto(library.json(), [h.localRoot, ownerPage, owned.identityCredential]);
  assert.equal(library.json<{ revision: number }>().revision, 1);

  const runtime = await h.request(authorHttpPath(f.room.roomId, "runtime"), "GET", authorHttpBearer(member.token));
  assert.equal(runtime.status, 200);
  assert.equal(runtime.json<{ bindings: unknown[] }>().bindings.length, 1);
  assert.equal((await h.request(`${pluginBase}runtime`, "GET", authorHttpBearer(ownerPage))).status, 404);
  assert.equal((await h.request(`${pluginBase}packages/${value.packageId}/content`, "GET", authorHttpBearer(ownerPage))).status, 404);
  assertAuthorHttpDenied(await h.request(authorHttpPath(f.room.roomId, "runtime"), "GET", authorHttpBearer(ownerPage)), 401, "identity_required");
  assertAuthorHttpDenied(await h.request(authorHttpPath(f.room.roomId, `packages/${value.packageId}/content`), "GET",
    authorHttpBearer(ownerPage)), 401, "identity_required");
  assertAuthorHttpDenied(await h.request(`${pluginBase}packages`, "GET", h.adminHeaders), 401, "identity_required");

  const nextArtifact = authorHttpArtifact("page-author", "1.0.1", AUTHOR_HTTP_SOURCE, ["status.set", "seating.claimSelfOnEntry"]);
  const nextUpload = await h.request(`${pluginBase}packages`, "POST", authorHttpBearer(ownerPage), nextArtifact.bytes);
  assert.equal(nextUpload.status, 201);
  const next = nextUpload.json<{ package: AuthorHttpPackage }>().package;
  const approval = { approvedCapabilities: ["status.set", "seating.claimSelfOnEntry"] };
  assertAuthorHttpDenied(await h.request(`${pluginBase}bindings/${next.pluginId}`, "PUT", authorHttpBearer(ownerPage),
    authorHttpBinding(next, 1, approval)), 403, "plugin_capability_approval_required");
  assertAuthorHttpDenied(await h.request(`${pluginBase}bindings/${next.pluginId}`, "PUT", authorHttpBearer(ownerPage),
    authorHttpBinding(next, 1, { ...approval, capabilityApproval: { artifactSha256: value.artifactSha256,
      capabilities: approval.approvedCapabilities } })), 403, "plugin_capability_approval_required");
  const upgraded = await h.request(`${pluginBase}bindings/${next.pluginId}`, "PUT", authorHttpBearer(ownerPage),
    authorHttpBinding(next, 1, { ...approval, capabilityApproval: { artifactSha256: next.artifactSha256,
      capabilities: approval.approvedCapabilities } }));
  assert.equal(upgraded.status, 200);
  assert.equal(upgraded.json<{ revision: number }>().revision, 2);
  const unbound = await h.request(`${pluginBase}bindings/${next.pluginId}`, "DELETE", authorHttpBearer(ownerPage), { expectedRevision: 2 });
  assert.equal(unbound.status, 200);
  assert.equal((await h.request(`${pluginBase}packages/${next.packageId}`, "DELETE", authorHttpBearer(ownerPage))).status, 200);

  const beforeRevokedWrite = await h.snapshot(f.room.roomId);
  assert.equal((await h.request(`${pageBase}/page-session`, "DELETE", authorHttpBearer(ownerPage))).status, 204);
  const revokedWrite = await h.request(`${pluginBase}packages`, "POST", authorHttpBearer(ownerPage),
    authorHttpArtifact("page-after-revoke").bytes);
  assert.equal(revokedWrite.status, 401);
  assert.equal(revokedWrite.json<{ error: string }>().error, "identity_required");
  assert.deepEqual(await h.snapshot(f.room.roomId), beforeRevokedWrite);

  const crossOrigin = await h.request(`${pluginBase}packages`, "POST",
    { ...authorHttpBearer(ownerPage), origin: "https://foreign.example.test" }, authorHttpArtifact("page-cross-origin").bytes);
  assertAuthorHttpDenied(crossOrigin, 403, "plugin_request_forbidden");
  assert.deepEqual(await h.snapshot(f.room.roomId), beforeRevokedWrite);
});

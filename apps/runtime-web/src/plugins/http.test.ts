import test from "node:test";
import assert from "node:assert/strict";
import { createRoomPluginHttp, RoomPluginHttpError } from "./http.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, roomPluginClientPath } from "./runtime-dto.js";
import { RoomPluginBindingLease } from "./lease.js";

const roomId = "private/room", packageId = "22222222-2222-4222-8222-222222222222";
const data = { schemaVersion: 1, sdkApiVersion: 1, revision: 1, leaseExpiresAtMs: 1, bindings: [{ bindingId: "11111111-1111-4111-8111-111111111111",
  packageId, pluginId: "external.status", version: "1.0.0", artifactSha256: "a".repeat(64), enabled: true, generation: 1, bindingRevision: 1,
  approvedCapabilities: ["status.set"], config: {}, contentUrl: roomPluginContentPath(roomId, packageId) }] };
const binding = parseRoomPluginRuntimeSnapshot(JSON.stringify(data), roomId).bindings[0];
const proof = { token: "private-native-proof", deadlineMs: 900_000 };

test("v2 uses server Date and monotonic request time independently of browser skew and v1", async t => {
  const server = Date.UTC(2026, 11, 23), date = new Date(server).toUTCString();
  const bindingId = "33333333-3333-4333-8333-333333333333", id = "44444444-4444-4444-8444-444444444444";
  const client = { schemaVersion: 2, available: true, pluginId: "external.local", version: "2.0.0", bindingId, packageId: id,
    artifactSha256: "b".repeat(64), generation: 1, bindingRevision: 1, approvedCapabilities: [], config: {},
    clientSha256: "c".repeat(64), clientPartSha256: "d".repeat(64), contentUrl: roomPluginClientPath(roomId, id, bindingId, 1) };
  let skew = 0;
  t.mock.method(Date, "now", () => server + skew);
  for (skew of [-6000, 6000]) {
    for (const [header, ttl] of [[date, 5000], [date, -1000], [date, 1200], ["invalid", 5000], ["", 5000]] as const) {
      const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId, fetch: async () => Response.json({
        schemaVersion: 2, sdkApiVersion: 2, revision: 1, leaseExpiresAtMs: server + ttl,
        bindings: [{ ...data.bindings[0], schemaVersion: 1 }, client] }, { headers: header ? { date: header } : {} }) });
      let now = 100;
      const lease = new RoomPluginBindingLease(() => now);
      const request = lease.beginRequest(proof)!;
      const mixed = await http.snapshot(proof, new AbortController().signal);
      now += 200;
      assert.ok(lease.accept(request, mixed));
      const permit = lease.permit(mixed.bindings[1]);
      if (header === date && ttl === 5000) {
        assert.equal(permit?.deadlineMs, 4100);
        const legacyPermit = lease.permit(binding)!;
        assert.ok(lease.accept(lease.beginRequest(proof)!, { ...mixed, leaseExpiresAtMs: server + 1200 }));
        now = 500;
        assert.equal(lease.permit(mixed.bindings[1]), null);
        assert.equal(lease.diagnostics().activeBindings, 1);
        assert.ok(lease.accept(lease.beginRequest({ ...proof, deadlineMs: 2000 })!, mixed));
        assert.equal(lease.isCurrent(permit!), false);
        assert.equal(lease.isCurrent(legacyPermit), true);
        assert.equal(lease.permit(mixed.bindings[1])?.deadlineMs, 2000);
        assert.equal(lease.permit(binding)?.deadlineMs, 2000);
        continue;
      } else assert.equal(permit, null);
      assert.equal(lease.permit(binding)?.deadlineMs, 5100);
    }
  }
});

test("runtime requests v2 explicitly, keeps mixed v1, and only retries a missing format", async () => {
  const unavailable = { schemaVersion: 2, available: false, pluginId: "external.local", version: "2.0.0",
    bindingId: "33333333-3333-4333-8333-333333333333", packageId: "44444444-4444-4444-8444-444444444444",
    artifactSha256: "b".repeat(64), generation: 1, bindingRevision: 1 };
  const mixed = { ...data, schemaVersion: 2, sdkApiVersion: 2, bindings: [{ ...data.bindings[0], schemaVersion: 1 }, unavailable] };
  const signal = new AbortController().signal;
  for (const mode of ["mixed", "legacy", "missing-route", "unknown", "future", "extra", "denied"]) {
    const calls: string[] = [];
    const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId, fetch: async url => {
      calls.push(new URL(String(url)).search);
      if (calls.length > 1) return Response.json(data);
      if (mode === "legacy") return Response.json({ error: "plugin_invalid_request" }, { status: 400 });
      if (mode === "missing-route") return Response.json({ error: "not_found" }, { status: 404 });
      if (mode === "denied") return Response.json({ error: "denied" }, { status: 403 });
      if (mode === "future") return Response.json({ ...mixed, schemaVersion: 3, extra: true });
      if (mode === "extra") return Response.json({ ...mixed, extra: true });
      return Response.json(mode === "mixed" ? mixed : { ...mixed, sdkApiVersion: 3 });
    } });
    const result = http.snapshot(proof, signal);
    if (mode === "unknown" || mode === "future") await assert.rejects(result, { code: "unsupported-version" });
    else if (mode === "extra") await assert.rejects(result, { code: "invalid-runtime-config" });
    else if (mode === "denied") await assert.rejects(result, { disposition: "denied" });
    else {
      const snapshot = await result;
      assert.deepEqual(snapshot.bindings, [binding]);
      assert.deepEqual(snapshot.unavailable, mode === "mixed" ? ["external.local"] : undefined);
    }
    assert.deepEqual(calls, mode === "legacy" || mode === "missing-route" ? ["?schemaVersion=2&publicInputs=1", ""] : ["?schemaVersion=2&publicInputs=1"]);
  }
});

test("old API, inactive identity, content rebind and real identity denials stay distinct without body echoes", async () => {
  for (const [status, error, expected] of [[404, "not_found", "unsupported"], [404, "missing", "blocked"], [409, "plugin_identity_not_active", "unsupported"],
    [409, "plugin_binding_changed", "changed"], [401, "identity_session_expired", "denied"]] as const) {
    const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId, fetch: async () => new Response(JSON.stringify({ error }), { status }) });
    const failure = await http.snapshot(proof, new AbortController().signal).catch((cause: unknown) => cause);
    assert.ok(failure instanceof RoomPluginHttpError);
    assert.equal(failure.disposition, status === 404 ? expected : "denied");
    if (status === 409) assert.equal(await failure.denialReason, expected);
  }
  const content = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId, fetch: async () => new Response('{"error":"plugin_content_not_bound"}', { status: 403 }) });
  await assert.rejects(content.content(binding, proof, new AbortController().signal), (cause: unknown) => cause instanceof RoomPluginHttpError && cause.disposition === "changed");
});

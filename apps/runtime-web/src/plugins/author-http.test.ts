import test from "node:test";
import assert from "node:assert/strict";
import { createRoomPluginAuthorHttp, RoomPluginAuthorError } from "./author-http.js";

const manifest = { schemaVersion: 1, sdkApiVersion: 1, id: "external.http", version: "1.0.0", displayName: "HTTP",
  requestedCapabilities: ["status.set"], configSchema: {}, entrySha256: "e".repeat(64) };
const pkg = { packageId: "00000000-0000-4000-8000-000000000001", pluginId: "external.http", version: "1.0.0", artifactSha256: "a".repeat(64),
  byteLength: 5, manifest, state: "ready", uploadSettled: true, createdAt: "2026-10-22T00:00:00.000Z" };

function server(handler: (url: URL, init: RequestInit) => Response) {
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  const fetch = (async (input: string, init: RequestInit) => { const url = new URL(input); requests.push({ url, init }); return handler(url, init); }) as typeof globalThis.fetch;
  return { requests, http: createRoomPluginAuthorHttp({ apiBaseUrl: "https://app.invalid", roomId: "room/1", token: () => "rs2.private", fetch }) };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("writes use the caller's own bearer, exact paths and explicit artifact approval without cookies or redirects", async () => {
  const s = server((url, init) => url.pathname.endsWith("/packages") && init.method === "GET"
    ? json(200, { revision: 1, packages: [pkg], bindings: [] }) : json(init.method === "POST" ? 201 : 200, { ok: true, revision: 2, package: pkg }));
  await s.http.library();
  await s.http.upload(new TextEncoder().encode(JSON.stringify({ manifest })));
  assert.equal(await s.http.bind("external.http", 1, { packageId: pkg.packageId, version: "1.0.0", artifactSha256: pkg.artifactSha256,
    enabled: true, config: { greeting: "hi" }, approvedCapabilities: ["status.set"] }, ["status.set"]), 2);
  assert.equal(await s.http.unbind("external.http", 2), 2);
  await s.http.remove(pkg.packageId);
  assert.deepEqual(s.requests.map(({ url, init }) => `${init.method} ${url.pathname}`), [
    "GET /api/rooms/room%2F1/plugins/packages", "POST /api/rooms/room%2F1/plugins/packages", "PUT /api/rooms/room%2F1/plugins/bindings/external.http",
    "DELETE /api/rooms/room%2F1/plugins/bindings/external.http", `DELETE /api/rooms/room%2F1/plugins/packages/${pkg.packageId}`]);
  for (const { init } of s.requests) {
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer rs2.private");
    assert.equal(init.credentials, "omit"); assert.equal(init.redirect, "error");
  }
  assert.deepEqual(JSON.parse(String(s.requests[2].init.body)), { expectedRevision: 1, packageId: pkg.packageId, version: "1.0.0",
    artifactSha256: pkg.artifactSha256, enabled: true, config: { greeting: "hi" }, approvedCapabilities: ["status.set"],
    capabilityApproval: { artifactSha256: pkg.artifactSha256, capabilities: ["status.set"] } });
  await assert.rejects(s.http.bind("../admin", 1, { packageId: pkg.packageId, version: "1.0.0", artifactSha256: pkg.artifactSha256,
    enabled: false, config: {}, approvedCapabilities: [] }, null), RoomPluginAuthorError);
});

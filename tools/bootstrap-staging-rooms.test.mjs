import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapStagingRooms } from "./bootstrap-staging-rooms.mjs";

const sha = "a".repeat(40);
const catalog = { schemaVersion: 1, tenantId: "demo-tenant", templateId: "meeting-room-basic", templateVersion: "0.1.0",
  rooms: [{ name: "Hall", roomId: "hall-room", sceneId: "sense-hall2-v1", versioned: true }] };

function fixture(options = {}) {
  const rooms = new Map();
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method ?? "GET";
    requests.push({ path, method });
    if (path.includes("/assets/scenes/")) {
      if (options.missingAsset) return new Response("", { status: 404 });
      return path.endsWith("scene.json") ? Response.json({ sceneId: "sense-hall2-v1", glbPath: "scene.glb" }) : new Response("glb");
    }
    assert.equal(init.headers["x-vrata-admin-token"], "test-admin");
    if (path === "/api/control-plane/session") return options.unauthorized ? new Response("", { status: 401 }) : Response.json({ permissions: ["room.create"] });
    if (path === "/api/templates") return Response.json({ items: [{ templateId: catalog.templateId, currentVersion: options.version ?? "0.1.0" }] });
    if (path === "/api/rooms" && method === "POST") {
      const row = JSON.parse(init.body);
      rooms.set(row.roomId, row);
      return options.conflict ? new Response("", { status: 409 }) : Response.json(row, { status: 201 });
    }
    const row = rooms.get(path.split("/").at(-1));
    return row ? Response.json(row) : new Response("", { status: 404 });
  };
  return { rooms, requests, input: { catalog, baseUrl: "https://app.example.test", assetBaseUrl: "https://state.example.test",
    adminToken: "test-admin", version: sha, fetchImpl } };
}

test("a concurrent creator is validated after conflict rather than overwritten", async () => {
  const f = fixture({ conflict: true });
  assert.equal((await bootstrapStagingRooms(f.input)).rooms[0].created, false);
  f.rooms.get("hall-room").tenantId = "another-tenant";
  await assert.rejects(bootstrapStagingRooms(f.input), /identity_mismatch/);
});

test("authorization, unavailable template and missing assets fail before room mutation", async () => {
  for (const [options, error] of [[{ unauthorized: true }, /unauthorized/], [{ version: "2.0.0" }, /template_unavailable/], [{ missingAsset: true }, /preflight_manifest_failed/]]) {
    const f = fixture(options);
    await assert.rejects(bootstrapStagingRooms(f.input), error);
    assert.equal(f.requests.some(row => row.method === "POST"), false);
  }
});

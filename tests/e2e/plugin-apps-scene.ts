import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { expect, test } from "playwright/test";
import { roomSceneManifestPath } from "../../packages/shared-types/src/room-scene-library";
import { ROOM_PLUGIN_EXTERNAL_ACCEPT } from "../../packages/room-plugin-sdk/src/local-binding";
import { createStoredZip } from "../../apps/api/src/stored-zip";
import { bearer, inviteTokenFromLink, pluginPath, privateHttp, sha256 } from "./plugin-author-scenarios";
import { cleanupAll } from "./test-cleanup";
import type { RoomPluginOrigin } from "./room-plugin-fixture";

type FixtureModel = "assembly" | "machine" | "motion";

export async function assemblyArchive(mode: FixtureModel, bearingX = -1.4) {
  const machine = mode === "machine", moving = mode === "motion";
  const { Document, NodeIO } = createRequire(resolve("packages/asset-pipeline/package.json"))("@gltf-transform/core");
  const { TorusGeometry, CylinderGeometry, BoxGeometry } = createRequire(resolve("apps/runtime-web/package.json"))("three");
  const doc = new Document();
  const buffer = doc.createBuffer();
  const jig = doc.createNode("Jig").setTranslation([0, 1.6, 0]);
  doc.createScene().addChild(jig);
  const parts = moving ? [
    { id: "model", node: "Model", x: -1, geometry: new BoxGeometry(1.2, .24, .45), color: [.1, .5, .9, 1] }
  ] : [
    { id: "bearing", node: "Bearing", x: bearingX, geometry: new TorusGeometry(.4, .14, 16, 48), color: [.25, .6, .95, 1] },
    { id: "shaft", node: "Shaft", x: 1.4, geometry: new CylinderGeometry(.25, .25, 1, 32).rotateX(Math.PI / 2), color: [.95, .6, .2, 1] }
  ];
  for (const { node, x, geometry, color } of parts) {
    if (moving) {
      // Narrow the keel and taper the bow so a change of heading is visible.
      const points = geometry.attributes.position;
      for (let i = 0; i < points.count; i++) {
        const keel = points.getY(i) < 0;
        const bow = points.getX(i) > 0;
        points.setZ(i, points.getZ(i) * (keel ? .65 : 1) * (bow ? .15 : 1));
        if (keel && bow) points.setX(i, points.getX(i) - .2);
      }
      geometry.computeVertexNormals();
    }
    const primitive = doc.createPrimitive().setMaterial(doc.createMaterial().setBaseColorFactor(color).setMetallicFactor(0));
    for (const key of ["position", "normal"]) {
      primitive.setAttribute(key.toUpperCase(), doc.createAccessor().setBuffer(buffer).setType("VEC3").setArray(geometry.attributes[key].array));
    }
    primitive.setIndices(doc.createAccessor().setBuffer(buffer).setType("SCALAR").setArray(geometry.index.array));
    const part = doc.createNode(node).setTranslation([x, 0, 0]).setMesh(doc.createMesh().addPrimitive(primitive));
    jig.addChild(part);
    if (!machine) continue;
    // Paint an index stripe so that rotation is visible on the round parts.
    const vertices = geometry.attributes.position;
    const colors = new Float32Array(vertices.count * 3).fill(1);
    for (let i = 0; i < vertices.count; i++) {
      if (vertices.getX(i) > 0 && Math.abs(vertices.getY(i)) < .06) colors.fill(.1, i * 3, i * 3 + 3);
    }
    primitive.setAttribute("COLOR_0", doc.createAccessor().setBuffer(buffer).setType("VEC3").setArray(colors));
    const times = [0, 15, 30, 45, 60];
    const rotations = times.flatMap(t => [0, 0, Math.sin(Math.PI * t / 60), Math.cos(Math.PI * t / 60)]);
    // Binding release restores the GLB pose, including on a fresh VM.
    part.setRotation([rotations[0], rotations[1], rotations[2], rotations[3]]);
    const sampler = doc.createAnimationSampler()
      .setInput(doc.createAccessor().setBuffer(buffer).setType("SCALAR").setArray(new Float32Array(times)))
      .setOutput(doc.createAccessor().setBuffer(buffer).setType("VEC4").setArray(new Float32Array(rotations)));
    doc.createAnimation(`${node}Turn`).addSampler(sampler).addChannel(
      doc.createAnimationChannel().setTargetNode(part).setTargetPath("rotation").setSampler(sampler));
  }
  const manifest = {
    schemaVersion: 1, sceneId: "assembly", label: "Assembly jig", source: "fixture", glbPath: "scene.glb",
    spawnPoints: [{ id: "entry", position: { x: 0, y: 0, z: 4 }, yaw: 0 }],
    sceneResources: parts.map(({ id, node }) => moving ? { id, node, actions: [], properties: { pose: "m+quaternion" } } : machine
      ? { id, node, actions: [], properties: { clip: "s" }, clip: `${node}Turn` }
      : { id, node, actions: ["pick"], properties: { position: "m" } })
  };
  const model = Buffer.from(await new NodeIO().writeBinary(doc));
  const zip = createStoredZip([{ name: "scene.json", content: JSON.stringify(manifest) }, { name: "scene.glb", content: model }]);
  return { zip, model };
}

type Scenario = FixtureModel | "profile-plain" | "profile-anchor" | "profile-external";

// Shared staging scenarios reuse their own disabled Wave 2 fixtures, seeded
// before catalog activation, rather than modifying reference rooms.
export async function prepareAssemblyRoom({ origin, adminToken }: RoomPluginOrigin, scenario: Scenario,
  cleanup: Array<() => Promise<unknown>>) {
  const roomId = `qa-legacy-plugin-${scenario}-${test.info().retry}`;
  const admin = { "x-vrata-admin-token": adminToken };
  const room = `/api/rooms/${roomId}`;
  const existing = await privateHttp(origin, room, "GET", admin);
  expect(existing.status, `Seed ${roomId} before catalog activation`).toBe(200);
  const metadata = existing.json();
  expect(metadata).toMatchObject({ roomId, name: `Legacy QA plugin-${scenario}`, tenantId: "demo-tenant",
    templateId: "meeting-room-basic", templateVersion: "0.1.0", roomType: "standard", status: "disabled" });
  const mode = scenario === "profile-external" ? "motion" :
    scenario === "profile-anchor" || scenario === "profile-plain" ? "machine" : scenario;
  const { zip: archive } = await assemblyArchive(mode);
  if (metadata.currentOwnerParticipantId) {
    expect(metadata.sceneBundleUrl).toBe(roomSceneManifestPath(roomId, sha256(archive)));
  }
  const call = (path: string, method = "GET", body?: unknown) =>
    privateHttp(origin, pluginPath(roomId, method === "PUT" ? path : `${path}?schemaVersion=2`), method,
      { ...admin, accept: ROOM_PLUGIN_EXTERNAL_ACCEPT }, body);
  async function library() {
    const result = await call("packages");
    expect(result.status).toBe(200);
    return result.json<{ revision: number; bindings: { pluginId: string; enabled: boolean; packageId: string;
      version: string; artifactSha256: string; config: unknown }[] }>();
  }
  async function clearPlugins() {
    const { bindings, revision } = await library();
    expect(bindings.length).toBeLessThanOrEqual(1);
    for (const { pluginId, enabled, packageId, version, artifactSha256, config } of bindings) {
      const path = `bindings/${pluginId}`;
      let expectedRevision = revision;
      if (enabled) {
        const disabled = await call(path, "PUT", { expectedRevision, schemaVersion: 2, packageId, version,
          artifactSha256, config, enabled: false, approvedCapabilities: [] });
        expect(disabled.status).toBe(200);
        expectedRevision = disabled.json<{ revision: number }>().revision;
      }
      expect((await call(path, "DELETE", { expectedRevision })).status).toBe(200);
    }
    // Deleting an immutable version prevents reinstall. Retain the inert
    // artifact; the next upload verifies the same version and digest.
    expect((await library()).bindings).toHaveLength(0);
  }
  async function revokeInvites() {
    const response = await privateHttp(origin, `${room}/invites`, "GET", admin);
    expect(response.status).toBe(200);
    for (const item of response.json<{ items: { inviteId: string; revokedAt?: string }[] }>().items) {
      if (!item.revokedAt) expect((await privateHttp(origin, `${room}/invites/${item.inviteId}/revoke`, "POST", admin)).status).toBe(200);
    }
  }
  const name = `${metadata.name} ${randomUUID()}`;
  const claim = await privateHttp(origin, room, "PATCH", admin, {
    name, expectedRoom: { name: metadata.name, status: "disabled" },
    visibility: "private", guestAllowed: true, status: "active", disabledAt: null, disabledBy: null
  });
  expect(claim.status).toBe(200);
  expect(claim.json()).toMatchObject({ name, status: "active" });
  async function assertOwner() {
    const current = await privateHttp(origin, room, "GET", admin);
    expect(current.status).toBe(200);
    expect(current.json()).toMatchObject({ name, status: "active" });
  }
  cleanup.unshift(() => cleanupAll([
    async () => { await assertOwner(); await clearPlugins(); },
    async () => { await assertOwner(); await revokeInvites(); },
    async () => {
      await assertOwner();
      expect((await privateHttp(origin, `${room}/disable`, "POST", admin)).status).toBe(200);
      expect((await privateHttp(origin, room, "PATCH", admin, {
        expectedRoom: { name, status: "disabled" }, name: metadata.name
      })).status).toBe(200);
    }
  ]));
  await clearPlugins();
  if (metadata.currentOwnerParticipantId) return roomId;
  const page = `/api/v1/rooms/${roomId}`;
  const invite = await privateHttp(origin, `${room}/invites`, "POST", admin, { role: "member" });
  expect(invite.status).toBe(201);
  const inviteToken = inviteTokenFromLink(invite.json<{ inviteLink: string }>().inviteLink);
  const joined = await privateHttp(origin, "/api/tokens/state", "POST", {},
    { roomId, identityProtocolVersion: 2, displayName: "Scene owner", inviteToken });
  expect(joined.status).toBe(200);
  const { participantId, identityCredential } = joined.json<{ participantId: string; identityCredential: string }>();
  const assigned = await privateHttp(origin, `${room}/owner/assign-first`, "POST", admin, { participantId, expectedRevision: 0 });
  expect(assigned.status).toBe(201);
  const session = await privateHttp(origin, `${page}/page-session`, "POST", {}, { identityCredential });
  expect(session.status).toBe(201);
  const owner = bearer(session.json<{ token: string }>().token);
  const versions = `${page}/admin/scene-versions`;
  const uploaded = await privateHttp(origin, `${versions}?version=v1`, "POST", { ...owner, "content-type": "application/zip" }, archive);
  expect(uploaded.status).toBe(201);
  const current = await privateHttp(origin, versions, "GET", owner);
  expect(current.status).toBe(200);
  const { binding } = current.json<{ binding: { revision: string; active: unknown } }>();
  const result = await privateHttp(origin, `${page}/admin/scene-binding`, "PATCH", owner, {
    expectedRevision: binding.revision, expectedActive: binding.active, target: { source: "library", archiveSha256: sha256(archive) }
  });
  expect(result.status).toBe(200);
  return roomId;
}

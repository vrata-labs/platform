import { createRequire } from "node:module";
import { resolve } from "node:path";
import { expect } from "playwright/test";
import { createStoredZip } from "../../apps/api/src/stored-zip";
import { bearer, inviteTokenFromLink, privateHttp, sha256 } from "./plugin-author-scenarios";
import type { RoomPluginOrigin } from "./room-plugin-fixture";

// A small GLB test fixture. Both resources share the same local origin at the jig.
async function assemblyArchive(machine: boolean) {
  const { Document, NodeIO } = createRequire(resolve("packages/asset-pipeline/package.json"))("@gltf-transform/core");
  const { TorusGeometry, CylinderGeometry } = createRequire(resolve("apps/runtime-web/package.json"))("three");
  const doc = new Document();
  const buffer = doc.createBuffer();
  const jig = doc.createNode("Jig").setTranslation([0, 1.6, 0]);
  doc.createScene().addChild(jig);
  const parts = [
    { id: "bearing", node: "Bearing", x: -1.4, geometry: new TorusGeometry(.4, .14, 16, 48), color: [.25, .6, .95, 1] },
    { id: "shaft", node: "Shaft", x: 1.4, geometry: new CylinderGeometry(.25, .25, 1, 32).rotateX(Math.PI / 2), color: [.95, .6, .2, 1] }
  ];
  for (const { node, x, geometry, color } of parts) {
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
    sceneResources: parts.map(({ id, node }) => machine
      ? { id, node, actions: [], properties: { clip: "s" }, clip: `${node}Turn` }
      : { id, node, actions: ["pick"], properties: { position: "m" } })
  };
  return createStoredZip([{ name: "scene.json", content: JSON.stringify(manifest) },
    { name: "scene.glb", content: Buffer.from(await new NodeIO().writeBinary(doc)) }]);
}

export async function bindAssemblyScene({ origin, adminToken }: RoomPluginOrigin, roomId: string, mode: "assembly" | "machine" = "assembly") {
  const admin = { "x-vrata-admin-token": adminToken };
  const room = `/api/rooms/${roomId}`;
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
  const archive = await assemblyArchive(mode === "machine");
  const library = `${page}/admin/scene-versions`;
  const uploaded = await privateHttp(origin, `${library}?version=v1`, "POST", { ...owner, "content-type": "application/zip" }, archive);
  expect(uploaded.status).toBe(201);
  const current = await privateHttp(origin, library, "GET", owner);
  expect(current.status).toBe(200);
  const { binding } = current.json<{ binding: { revision: string; active: unknown } }>();
  const result = await privateHttp(origin, `${page}/admin/scene-binding`, "PATCH", owner, {
    expectedRevision: binding.revision, expectedActive: binding.active, target: { source: "library", archiveSha256: sha256(archive) }
  });
  expect(result.status).toBe(200);
}

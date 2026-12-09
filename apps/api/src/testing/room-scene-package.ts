import { createStoredZip } from "../stored-zip.js";

/** A self-contained GLB with one triangle, with optional negative-test input. */
export function roomSceneModel(width = 1, assetUri?: string, meshIndex = 0): Buffer {
  const points = [0, 0, 0, width, 0, 0, 0, 1, 0];
  const binary = Buffer.alloc(points.length * 4);
  points.forEach((value, index) => binary.writeFloatLE(value, index * 4));
  const gltf = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: meshIndex }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: binary.length, uri: assetUri }],
    bufferViews: [{ buffer: 0, byteLength: binary.length, target: 34962 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [width, 1, 0] }]
  });
  const json = Buffer.from(gltf.padEnd(Math.ceil(gltf.length / 4) * 4));
  const header = Buffer.alloc(20);
  header.write("glTF", 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(header.length + json.length + 8 + binary.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.write("JSON", 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binary.length, 0);
  binHeader.write("BIN\0", 4);
  return Buffer.concat([header, json, binHeader, binary]);
}

export function roomScenePackage(label = "Test triangle", assetUri?: string, width = 1, meshIndex = 0): Buffer {
  return createStoredZip([
    { name: "scene.json", content: JSON.stringify({
      schemaVersion: 1, sceneId: "test-triangle", label, source: "fixture", glbPath: "scene.glb",
      spawnPoints: [{ id: "entry", position: { x: 0, y: 1.6, z: 2 } }]
    }) },
    { name: "scene.glb", content: roomSceneModel(width, assetUri, meshIndex) }
  ]);
}

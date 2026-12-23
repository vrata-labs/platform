import assert from "node:assert/strict";
import test from "node:test";
import { checkSceneResources, isSceneResources, parseGlbJson } from "../scene-resources.js";
import { resourceGlb } from "./scene-resources.js";

test("legacy GLB parsing retains NUL padding compatibility", () => {
  const model = resourceGlb([], [], { nulPadding: true });
  assert.deepEqual(parseGlbJson(model, true), parseGlbJson(resourceGlb([])));
});

test("scene resource declarations reject aliases, overlapping writes and undeclared actions", () => {
  const resource = { id: "part", node: "Part", properties: { position: "m" }, actions: ["pick"] };
  assert.ok(isSceneResources([resource]));
  for (const fields of [{ actions: ["move"] }, { actions: ["pick", "pick"] }, { owner: "other" },
    { properties: { pose: "m+quaternion", rotation: "quaternion" } }, { properties: { camera: "m" } },
    { properties: { clip: "s" } }, { properties: {}, actions: [] }]) {
    assert.equal(isSceneResources([{ ...resource, ...fields }]), false);
  }
  assert.equal(isSceneResources([resource, { ...resource, node: "Second" }]), false);
  assert.equal(isSceneResources([resource, { ...resource, id: "second" }]), false);
});

test("scene resources cannot escape the active scene or control a protected subtree or another clip", () => {
  const resource = { id: "part", node: "Part", properties: { clip: "s" }, actions: [], clip: "Slide" };
  const manifest = { glbPath: "scene.glb", sceneResources: [resource] };
  const part = { name: "Part" };
  const clip = { name: "Slide", samplers: [{ input: 0, output: 1 }],
    channels: [{ sampler: 0, target: { node: 0, path: "translation" } }] };
  const model = { asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [part], animations: [clip],
    accessors: [{ type: "SCALAR", componentType: 5126, count: 1, min: [0], max: [0] },
      { type: "VEC3", componentType: 5126, count: 1 }] };
  const reject = (change: object, extra = {}) => assert.throws(() =>
    checkSceneResources({ ...manifest, ...extra }, { ...model, ...change }), /invalid_scene_resources/);
  reject({ scenes: [{ nodes: [] }] });
  reject({ nodes: [{ ...part, translation: [0, Infinity, 0] }] });
  reject({ nodes: [{ ...part, rotation: [NaN, 0, 0, 1] }] });
  reject({ nodes: [part, { name: "P.art" }] });
  reject({ nodes: [part, { camera: 0 }], cameras: [{ name: "Part" }] });
  reject({ nodes: [part, { extensions: { KHR_lights_punctual: { light: 0 } } }],
    extensions: { KHR_lights_punctual: { lights: [{ name: "Part" }] } } });
  reject({ nodes: [{ name: "mesh_0_1" }, { mesh: 0 }], meshes: [{ primitives: [{}, {}] }] },
    { sceneResources: [{ ...resource, node: "mesh_0_1" }] });
  reject({ nodes: [{ ...part, children: [1] }, { camera: 0 }] });
  reject({ nodes: [{ ...part, children: [1] }, { name: "Switch" }] }, { anchors: { floorLinks: [{ node: "Switch" }] } });
  reject({ nodes: [{ ...part, children: [1] }, { name: "S.witch" }] }, { anchors: { floorLinks: [{ node: "Switch" }] } });
  const nested = { nodes: [{ ...part, children: [1] }, { name: "S.witch" }, { name: "Switch" }],
    scenes: [{ nodes: [2, 0] }] };
  for (const extra of [{ anchors: { seatAnchors: [{ id: "Switch_1" }] } },
    { anchors: { floorLinks: [{ node: "Switch_1" }] } }, { mediaSurfaces: [{ surfaceId: "Switch_1" }] },
    { collisionNodes: ["Switch_1"] }, { anchors: { collisionNodes: ["Switch_1"] } }]) reject(nested, extra);
  assert.deepEqual(checkSceneResources({ ...manifest, collisionNodes: ["Switch_2"] }, { ...model, ...nested }), [resource]);
  const sparse = { count: 1, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 1 } };
  const sparseModel = { ...model, buffers: [{ byteLength: 8 }],
    bufferViews: [{ buffer: 0, byteLength: 1 }, { buffer: 0, byteOffset: 4, byteLength: 4 }],
    accessors: [{ ...model.accessors[0], count: 2, max: [1], sparse }, { ...model.accessors[1], count: 2 }] };
  const binary = new DataView(new ArrayBuffer(8));
  binary.setUint8(0, 1);
  binary.setFloat32(4, 1, true);
  assert.deepEqual(checkSceneResources(manifest, sparseModel, binary), [resource]);
  binary.setFloat32(4, 0, true);
  assert.throws(() => checkSceneResources(manifest, sparseModel, binary), /invalid_scene_resources/);
  reject({ nodes: [part, { name: "Switch", children: [0] }, { name: "Switch" }], scenes: [{ nodes: [2, 1] }] },
    { collisionNodes: ["Switch_1"] });
  reject({ ...nested, nodes: [{ ...part, children: [1] }, { mesh: 0 }, { name: "Switch" }, { mesh: 0 }],
    meshes: [{ name: "Switch", primitives: [{}] }] }, { collisionNodes: ["Switch_1_instance_0"] });
  reject({ ...nested, nodes: [{ ...part, children: [1] }, { extensions: { KHR_lights_punctual: { light: 0 } } }, { name: "Switch" }],
    extensions: { KHR_lights_punctual: { lights: [{ name: "Switch" }] } } }, { collisionNodes: ["Switch_1"] });
  reject({ nodes: [{ name: "constructor_NaN" }, { name: "constructor" }] },
    { sceneResources: [{ ...resource, node: "constructor_NaN" }] });
  reject({ nodes: [{ ...part, extras: { owner: "other" } }] });
  reject({}, { collisionNodes: ["Part"] });
  reject({ animations: [] });
  reject({ animations: [clip, clip] });
  reject({ animations: [{ ...clip, name: "animation_1" }, { channels: [] }] },
    { sceneResources: [{ ...resource, clip: "animation_1" }] });
  reject({ nodes: [part, {}], animations: [{ ...clip, channels: [...clip.channels, { sampler: 0, target: { node: 1, path: "scale" } }] }] });
  reject({}, { sceneEffects: [{ id: "loop", kind: "clip-loop", root: "Machine", clips: ["Slide"] }] });
  reject({}, { sceneEffects: [{ id: "loop", kind: "clip-loop", root: "Part", clips: ["Loop"] }] });
});

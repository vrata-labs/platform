import assert from "node:assert/strict";
import test from "node:test";
import { AnimationClip, BoxGeometry, BufferGeometry, DataTexture, Float32BufferAttribute, Group, LineSegments, Mesh, PerspectiveCamera, Points, Ray, Raycaster, VectorKeyframeTrack,
  Scene, SkinnedMesh, Sprite, Vector2, Vector3, type WebGLRenderer } from "three";
import { createRoomMirror } from "../room-mirror.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { resourceGlb, sceneResourceCases } from "@vrata/shared-types/testing/scene-resources";
import { resolveInteractionTargetForRay, resolveRuntimeInteractionRay } from "../interaction/interaction-frame.js";
import { frameXrPoses, type RuntimeFrameContext } from "../input/runtime-frame-context.js";
import { createIdleInputIntents } from "../input/input-intents.js";
import { resolveLocalAvatarHandFrame } from "../avatar/avatar-xr-hands.js";
import { createInteractionTargetPerformer } from "../interaction/interaction-perform.js";
import { createInteractionCommandPlanner } from "../locomotion/interaction-command-planner.js";
import { loadSceneBundle } from "../scene-loader.js";
import { sceneDigest } from "../scene-integrity.js";
import { PluginSceneAdapter } from "./scene-adapter.js";
import { validateSandboxRequest, type ScenePick } from "./ui-protocol.js";

const pin = { manifestSha256: "a".repeat(64), assetSha256: "b".repeat(64) };
const write = { logicalName: "move", capability: "view.scene", access: "write", property: "pose",
  hostResource: "node:part", protocolVersion: 1 } as const;
const read = { logicalName: "choose", capability: "input.scene", access: "read",
  hostResource: "node:part", protocolVersion: 1 } as const;

function fixture() {
  const root = new Group(), part = new Group(), wall = new Mesh(new BoxGeometry());
  part.name = "Part";
  part.add(new Mesh(new BoxGeometry()));
  part.position.z = -4;
  wall.position.z = -2;
  root.add(part, wall);
  root.updateMatrixWorld();
  const adapter = new PluginSceneAdapter(root, [{ id: "part", node: "Part", actions: ["pick"],
    properties: { pose: "m+quaternion", visibility: "boolean" } }], [], pin);
  return { adapter, part, wall };
}

test("scene writers reserve atomically, change only their property at draw and restore on release", () => {
  const { adapter, part, wall } = fixture();
  const abort = new AbortController();
  const bind = (resources: Parameters<typeof adapter.bind>[0]["resources"], assetSha256 = pin.assetSha256) =>
    adapter.bind({ ...pin, assetSha256, resources }, abort.signal, () => true, assert.fail);
  const visibility = { ...write, logicalName: "show", property: "visibility" } as const;
  assert.throws(() => bind([write], "c".repeat(64)));
  assert.throws(() => bind([{ ...write, property: "position" }]));
  const owner = bind([write]);
  assert.throws(() => bind([visibility, write]));
  const other = new AbortController();
  const show = adapter.bind({ ...pin, resources: [visibility] }, other.signal, () => true, assert.fail);
  assert.equal(show.set({ name: "move", property: "visibility", value: false }), false);
  assert.equal(owner.set({ name: "move", property: "visibility", value: false }), false);
  assert.ok(show.set({ name: "show", property: "visibility", value: false }));
  assert.ok(owner.set({ name: "move", property: "pose", value: { position: [1, 2, 3], rotation: [0, 1, 0, 0] } }));
  adapter.draw();
  assert.equal(part.position.z, -4);
  owner.activate(); show.activate(); adapter.draw();
  assert.equal(part.visible, false);
  assert.deepEqual(part.position.toArray(), [1, 2, 3]);
  assert.deepEqual(part.quaternion.toArray(), [0, 1, 0, 0]);
  assert.equal(wall.position.z, -2);
  abort.abort();
  assert.deepEqual(part.position.toArray(), [0, 0, -4]);
  assert.deepEqual(part.quaternion.toArray(), [0, 0, 0, 1]);
  assert.equal(part.visible, false);
  let live = true;
  const replacement = adapter.bind({ ...pin, resources: [write] }, other.signal, () => live, assert.fail);
  replacement.activate();
  assert.ok(replacement.set({ name: "move", property: "pose", value: { position: [1, 2, 3], rotation: [0, 1, 0, 0] } }));
  live = false;
  adapter.draw();
  live = true;
  adapter.draw();
  assert.equal(part.position.z, -4);
  assert.ok(replacement.set({ name: "move", property: "pose", value: { position: [1, 2, 3], rotation: [0, 1, 0, 0] } }));
  adapter.draw();
  assert.ok(replacement.set({ name: "move", property: "pose", value: { position: [4, 5, 6], rotation: [1, 0, 0, 0] } }));
  live = false;
  adapter.draw();
  assert.equal(part.position.z, -4);
  live = true;
  adapter.draw();
  assert.deepEqual(part.position.toArray(), [1, 2, 3]);
  assert.deepEqual(part.quaternion.toArray(), [0, 1, 0, 0]);
  adapter.dispose();
  assert.equal(part.position.z, -4);
  assert.equal(part.visible, true);
  assert.equal(show.set({ name: "show", property: "visibility", value: false }), false);
  for (const value of [[0, 0, 0, 0], [1, 2], [Infinity, 0, 0, 1]]) {
    assert.throws(() => validateSandboxRequest({ sdkApiVersion: 2, requestId: "1", operation: "scene.set",
      payload: { name: "turn", property: "rotation", value } }));
  }
});

test("XR hands, hover and confirmation share one target-ray pose per frame, even on tracking loss", () => {
  const space = {} as XRSpace, referenceSpace = {} as XRReferenceSpace;
  const inputSources = [{ handedness: "right", targetRaySpace: space } as XRInputSource];
  const axes = { moveX: 0, moveY: 0, turnX: 0, turnY: 0 };
  let reads = 0;
  for (const tracked of [true, false]) {
    const frame = { getPose(target: XRSpace) {
      assert.equal(target, space);
      reads++;
      return tracked ? { transform: { position: { x: 1, y: 2, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } } : null;
    } };
    const frameContext: RuntimeFrameContext = { source: "xr", deltaSeconds: 0, nowMs: 1,
      intents: { ...createIdleInputIntents("xr"), aimRay: true, confirmInteraction: true },
      xr: { frame, inputSources, referenceSpace, profile: "test", rawAxes: axes, sanitizedAxes: axes,
        triggerPressed: true, rayVisibleLatched: true } };
    const localAvatarHandFrame = resolveLocalAvatarHandFrame({ presenting: true, inputSources, referenceSpace,
      grips: [], controllers: [], xrFrame: frameXrPoses(frameContext) });
    const input = { frameContext, localAvatarHandFrame, avatarVrMockEnabled: false, xrPresenting: true,
      xrControllerGrips: [], xrControllers: [], playerPosition: new Vector3(), playerYaw: 0, pointerHoveringScene: false,
      pointerNdc: new Vector2(), camera: new PerspectiveCamera(), raycaster: new Raycaster() };
    assert.equal(!!resolveRuntimeInteractionRay(input), tracked);
    assert.equal(!!resolveRuntimeInteractionRay(input), tracked);
    assert.equal(reads, tracked ? 1 : 2);
  }
});

test("only a confirmed, unobstructed hit emits a named pick; no pose or locomotion commands, no stale delivery", () => {
  const { adapter, wall, part } = fixture();
  const events: ScenePick[] = [];
  let canDeliver = () => false, live = true;
  const launch = () => adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => live,
    (event, current) => { events.push(event); canDeliver = current; }).activate();
  launch();
  const input = { ray: new Ray(new Vector3(), new Vector3(0, 0, -1)), seatMarkerHitMeshes: [], seatAnchorMap: new Map(),
    seatAnchors: [], teleportFloorY: -1, raycaster: new Raycaster(), pickScene: (ray: Ray, far: number) => adapter.pick(ray, far) };
  assert.equal(resolveInteractionTargetForRay(input).kind, "none");
  Object.assign(wall.material, { opacity: 0, alphaTest: 0.5 });
  assert.equal(resolveInteractionTargetForRay(input).kind, "scene-pick");
  const material = (part.children[0] as Mesh).material;
  Object.assign(material, { opacity: 0, alphaTest: 0.5 });
  assert.equal(resolveInteractionTargetForRay(input).kind, "none");
  Object.assign(material, { opacity: 0.5 });
  const withKeyboard = (z: number) => resolveInteractionTargetForRay({ ...input, keyboardHit: { point: new Vector3(0, 0, z) } });
  assert.equal(withKeyboard(-3).kind, "none");
  assert.equal(withKeyboard(-3.5).kind, "none");
  assert.equal(withKeyboard(-4).kind, "scene-pick");
  Object.assign(wall.material, { alphaTest: 0 });
  Object.assign(wall.material, { transparent: true, opacity: 0, depthWrite: false });
  const smoke = new Sprite();
  part.parent!.add(smoke);
  for (const visible of [false, true]) {
    smoke.visible = visible;
    assert.equal(resolveInteractionTargetForRay(input).kind, "scene-pick");
  }
  Object.assign(wall.material, { opacity: 0.5 });
  assert.equal(resolveInteractionTargetForRay(input).kind, "none");
  wall.visible = false;
  part.visible = false;
  assert.equal(resolveInteractionTargetForRay(input).kind, "none");
  part.visible = true;
  assert.equal(resolveInteractionTargetForRay({ ...input, maxDistance: 2 }).kind, "none");
  const screen = new Mesh(new BoxGeometry());
  screen.position.z = -2;
  screen.updateMatrixWorld();
  const screens = [{ object: screen }];
  assert.equal(adapter.pick(input.ray, 10, screens), undefined);
  screen.visible = false;
  assert.equal(adapter.pick(input.ray, 10, screens)?.kind, "scene-pick");
  screen.visible = true;
  screen.position.z = -6;
  screen.updateMatrixWorld();
  assert.equal(adapter.pick(input.ray, 10, screens)?.kind, "scene-pick");
  const target = resolveInteractionTargetForRay(input);
  assert.equal(target.kind, "scene-pick");
  assert.equal(events.length, 0);
  const performer = createInteractionTargetPerformer({ planner: createInteractionCommandPlanner(),
    getContext: () => assert.fail("read player state"), executeCommands: () => assert.fail("pose write") });
  live = false;
  performer.performTarget(target);
  assert.equal(events.length, 0);
  const down = new Ray(new Vector3(), new Vector3(0, -0.1, -1).normalize());
  assert.equal(resolveInteractionTargetForRay({ ...input, ray: down }).kind, "floor");
  live = true;
  assert.equal(resolveInteractionTargetForRay({ ...input, ray: down }).kind, "scene-pick");
  assert.deepEqual(performer.performTarget(target), []);
  assert.deepEqual(events, [{ sdkApiVersion: 2, type: "scene.pick", input: "choose" }]);
  assert.ok(canDeliver());
  adapter.dispose();
  assert.equal(canDeliver(), false);
  performer.performTarget(target);
  assert.equal(events.length, 1);
  assert.throws(launch);
});

test("masked obstacles combine interpolated vertex alpha and the texture at the hit UV", () => {
  const { adapter, wall } = fixture();
  adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => true, assert.fail).activate();
  const pick = (x: number) => adapter.pick(new Ray(new Vector3(x, 0, 0), new Vector3(0, 0, -1)), 10);
  const positions = wall.geometry.attributes.position;
  const colors = new Float32BufferAttribute(new Float32Array(positions.count * 4), 4);
  wall.geometry.setAttribute("color", colors);
  Object.assign(wall.material, { vertexColors: true, alphaTest: 0.5 });
  assert.ok(pick(0));
  for (let i = 0; i < positions.count; i++) colors.setW(i, positions.getX(i) + 0.5);
  assert.ok(pick(-0.25));
  assert.equal(pick(0), undefined);
  const map = new DataTexture(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0]), 2, 1);
  Object.assign(wall.material, { map });
  assert.ok(pick(0.25));
  map.offset.x = -0.5;
  assert.equal(pick(0.25), undefined);
  map.offset.x = 0;
  for (const channel of [2, 3]) {
    map.channel = channel;
    const uv = wall.geometry.attributes.uv.clone();
    for (let i = 0; i < positions.count; i++) uv.setX(i, 0.5 - positions.getX(i));
    wall.geometry.setAttribute(`uv${channel}`, uv);
    assert.equal(pick(0.25), undefined);
    for (let i = 0; i < positions.count; i++) colors.setW(i, 1);
    assert.ok(pick(-0.25));
    wall.geometry.deleteAttribute(`uv${channel}`);
  }
});

test("indexed points and segments use the rendered alpha cutoff and UVs before choosing the nearest hit", () => {
  for (const primitive of [new Points(new BufferGeometry()), new LineSegments(new BufferGeometry())]) {
    const { adapter, wall, part } = fixture();
    wall.visible = false;
    part.add(primitive);
    part.children[0].visible = false;
    const line = primitive instanceof LineSegments;
    const geometry = primitive.geometry;
    geometry.setAttribute("position", new Float32BufferAttribute([
      0, 0, 1, 1, 0, 1, line ? -1 : 0, 0, 2, 1, 0, 2
    ], 3));
    geometry.setIndex(line ? [2, 3, 0, 1] : [2, 0]);
    const colors = new Float32BufferAttribute(new Float32Array(16), 4);
    geometry.setAttribute("color", colors);
    Object.assign(primitive.material, { vertexColors: true, alphaTest: 0.5 });
    part.updateMatrixWorld();
    adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => true, assert.fail).activate();
    const pick = () => adapter.pick(new Ray(new Vector3(), new Vector3(0, 0, -1)), 10);
    if (line) {
      // LineBasicMaterial renders both segments even below the configured cutoff.
      assert.equal(pick()?.point.z, -2);
      colors.setW(2, 0.5);
      assert.equal(pick()?.point.z, -2);
      colors.setW(2, 0);
      Object.assign(primitive.material, { transparent: true, depthWrite: false, alphaTest: 0 });
    }
    assert.equal(pick(), undefined);
    colors.setW(0, 1);
    assert.equal(pick()?.point.z, -3);
    const front = line ? 3 : 2;
    if (!line) {
      Object.assign(primitive.material, { opacity: 0.6 });
      colors.setW(front, 5 / 6);
      assert.equal(pick()?.point.z, -2, "Float32 product equals the cutoff");
      colors.setW(front, 5 / 6 - 2 ** -24);
      assert.equal(pick()?.point.z, -3, "previous Float32 vertex alpha falls below the cutoff");
      colors.setW(front, 0);
      Object.assign(primitive.material, { opacity: 1 });
    }
    const reveal = new Float32BufferAttribute(new Float32Array(16), 4).setW(front, 1);
    const hide = new Float32BufferAttribute(new Float32Array(16), 4).setW(front, -1);
    geometry.morphTargetsRelative = true;
    geometry.morphAttributes.position = [reveal, hide].map(() => new Float32BufferAttribute(new Float32Array(12), 3));
    geometry.morphAttributes.color = [reveal, hide];
    primitive.updateMorphTargets();
    primitive.morphTargetInfluences![0] = 1;
    assert.equal(pick()?.point.z, -2);
    primitive.morphTargetInfluences![0] = 0;
    colors.setW(front, 1);
    primitive.morphTargetInfluences![1] = 1;
    assert.equal(pick()?.point.z, -3);
    primitive.morphTargetInfluences![1] = 0;
    assert.equal(pick()?.point.z, -2);
    geometry.setAttribute("uv", new Float32BufferAttribute([0, 0, 0, 0, line ? 0 : 1, 0, 1, 0], 2));
    const map = new DataTexture(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0]), 2, 1);
    Object.assign(primitive.material, { map });
    assert.equal(pick()?.point.z, -3);
    if (!line) for (const channel of [2, 3]) {
      map.channel = channel;
      geometry.setAttribute(`uv${channel}`, new Float32BufferAttribute([1, 0, 0, 0, 0, 0, 0, 0], 2));
      assert.equal(pick()?.point.z, -3);
    }
    Object.assign(primitive.material, { map: null });
    hide.setW(front, -0.5);
    if (!line) {
      colors.setW(front, 0.58);
      primitive.morphTargetInfluences![1] = 0.16;
      assert.equal(pick()?.point.z, -2, "morphed MASK point reaches the Float32 cutoff");
    }
    Object.assign(primitive.material, { transparent: true, depthWrite: false, alphaTest: 0 });
    colors.setW(front, 0.4);
    primitive.morphTargetInfluences![1] = 0.8;
    assert.equal(pick()?.point.z, -3, "morphed BLEND vertex cancels to zero before interpolation");
  }
});

test("pointer depth is clipped by both camera planes without limiting the next XR ray", () => {
  const { adapter, wall } = fixture();
  adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => true, assert.fail).activate();
  wall.position.z = -0.55;
  wall.updateMatrixWorld();
  const camera = new PerspectiveCamera(70, 1, 0.1, 10);
  const ray = new Ray(new Vector3(), new Vector3(0, 0, -1));
  const pointer = () => adapter.pick(ray, 18, [], 0, camera);
  assert.ok(pointer());
  assert.equal(adapter.pick(ray, 18), undefined);
  camera.far = 3;
  assert.equal(pointer(), undefined);
  camera.far = 10;
  wall.position.z = -0.5999;
  wall.updateMatrixWorld();
  ray.direction.set(0.1, 0, -1).normalize();
  assert.ok(pointer());
});

test("only the active reflective side of a room mirror occludes the model", () => {
  const { adapter, wall, part } = fixture();
  wall.visible = false;
  adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => true, assert.fail).activate();
  const scene = new Scene();
  const mirror = createRoomMirror(scene, { position: { x: 0, y: 0, z: -2 }, normal: { x: 0, y: 0, z: 1 }, widthM: 2, heightM: 2 });
  scene.updateMatrixWorld();
  const ray = new Ray(new Vector3(), new Vector3(0, 0, -1));
  const pick = () => adapter.pick(ray, 10, mirror.activeSurface ? [{ object: mirror.activeSurface }] : []);
  assert.ok(pick());
  const renderer = { getRenderTarget: () => null, getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0,
    xr: {}, shadowMap: {}, setRenderTarget() {}, state: { buffers: { depth: { setMask() {} } } },
    autoClear: true, autoClearColor: true, autoClearDepth: true, render() {} } as unknown as WebGLRenderer;
  const camera = new PerspectiveCamera();
  mirror.render(renderer, camera);
  assert.equal(pick(), undefined);
  ray.origin.z = -4;
  ray.direction.z = 1;
  part.position.z = 0;
  part.updateMatrixWorld();
  assert.ok(pick());
  camera.position.z = -4;
  camera.updateMatrixWorld();
  mirror.render(renderer, camera);
  assert.equal(mirror.activeSurface, undefined);
  mirror.dispose();
});

test("thin GLB primitives only intercept rays within a pixel at their depth", async () => {
  const model = resourceGlb([{ name: "Part", mesh: 0 }], [], { meshName: "Line" });
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(model).buffer, "");
  const line = scene.getObjectByName("Part") as Mesh;
  const points = new Points(line.geometry);
  points.name = "Part";
  for (const primitive of [line, points]) {
    const root = new Group().add(primitive);
    root.updateMatrixWorld();
    const adapter = new PluginSceneAdapter(root, [{ id: "part", node: "Part", properties: {}, actions: ["pick"] }], [], pin);
    adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => true, assert.fail).activate();
    const pick = (y: number) => adapter.pick(new Ray(new Vector3(0, y, 4), new Vector3(0, 0, -1)), 18, [], 0.002);
    assert.equal(pick(0.004)?.kind, "scene-pick");
    assert.equal(pick(0.02), undefined);
    assert.equal(pick(0.92), undefined);
    primitive.geometry.morphTargetsRelative = true;
    primitive.geometry.morphAttributes.position = [new Float32BufferAttribute([0, 1, 0, 0, 1, 0], 3)];
    primitive.updateMorphTargets();
    primitive.morphTargetInfluences![0] = 1;
    assert.ok(pick(1));
    assert.equal(pick(0), undefined);
    primitive.morphTargetInfluences![0] = 0;
    root.scale.set(1, 0.01, 1);
    root.updateMatrixWorld();
    assert.equal(pick(0.002)?.kind, "scene-pick");
    assert.equal(pick(0.02), undefined);
  }
});

test("independent picks see the current mesh immediately after draw and revocation", () => {
  const { adapter, wall } = fixture();
  wall.visible = false;
  adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => true, assert.fail).activate();
  const abort = new AbortController();
  const owner = adapter.bind({ ...pin, resources: [write] }, abort.signal, () => true, assert.fail);
  owner.activate();
  const pick = (x: number) => adapter.pick(new Ray(new Vector3(x, 0, 0), new Vector3(0, 0, -1)), 18);
  assert.ok(owner.set({ name: "move", property: "pose", value: { position: [3, 0, -4], rotation: [0, 0, 0, 1] } }));
  adapter.draw();
  assert.equal(pick(3)?.kind, "scene-pick");
  assert.equal(pick(0), undefined);
  abort.abort();
  assert.equal(pick(3), undefined);
  assert.equal(pick(0)?.kind, "scene-pick");
});

test("a skinned triangle follows a managed joint on draw and release", async () => {
  const model = resourceGlb([{ name: "Joint" }, { name: "Part", mesh: 0, skin: 0 }], [], { meshName: "Triangle", joint: 0 });
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(model).buffer, "");
  scene.updateMatrixWorld();
  const mesh = scene.getObjectByName("Part") as SkinnedMesh;
  mesh.computeBoundingBox();
  const adapter = new PluginSceneAdapter(scene, [
    { id: "joint", node: "Joint", properties: { position: "m" }, actions: [] },
    { id: "part", node: "Part", properties: { pose: "m+quaternion" }, actions: ["pick"] }
  ], [], pin);
  assert.throws(() => adapter.bind({ ...pin, resources: [write] }, new AbortController().signal, () => true, assert.fail));
  adapter.bind({ ...pin, resources: [read] }, new AbortController().signal, () => true, assert.fail).activate();
  const abort = new AbortController();
  const owner = adapter.bind({ ...pin, resources: [{ ...write, hostResource: "node:joint", property: "position" }] },
    abort.signal, () => true, assert.fail);
  owner.activate();
  const pick = (x: number) => adapter.pick(new Ray(new Vector3(x + 0.2, 0.2, 4), new Vector3(0, 0, -1)), 18);
  assert.equal(pick(0)?.kind, "scene-pick");
  assert.ok(owner.set({ name: "move", property: "position", value: [3, 0, 0] }));
  adapter.draw();
  assert.equal(pick(0), undefined);
  assert.equal(pick(3)?.kind, "scene-pick");
  abort.abort();
  assert.equal(pick(3), undefined);
  assert.equal(pick(0)?.kind, "scene-pick");
});

test("failed clock and overflowing cubic samples reject the draw and allow a fresh snapshot", async () => {
  const { model, manifest } = sceneResourceCases().find(item => item.name === "cubic rotation")!;
  // Stretch the two keys to nine seconds and give the outgoing tangent a
  // finite component whose Hermite contribution overflows Float32 halfway.
  const glb = Buffer.from(model);
  const bin = 28 + glb.readUInt32LE(12);
  const max = glb.indexOf('"max":[1]');
  assert.ok(max > 0);
  glb.write('"max":[9]', max);
  glb.writeFloatLE(9, bin + 4);
  glb.writeFloatLE(3.3e38, bin + 8 + 2 * 16 + 4);
  const bytes = new TextEncoder().encode(JSON.stringify(manifest)), asset = new Uint8Array(glb);
  const loaded = await loadSceneBundle({ bundleUrl: "https://example.com/scene.json",
    roomFile: async url => new Response(url.endsWith(".glb") ? asset : bytes) });
  const adapter = loaded.pluginScene!, node = loaded.group.getObjectByName("Part")!;
  let discarded = 0;
  const owner = adapter.bind({ manifestSha256: await sceneDigest(bytes.buffer), assetSha256: await sceneDigest(asset.buffer),
    resources: [{ ...write, property: "clip" }] }, new AbortController().signal, () => true, assert.fail, () => discarded++);
  owner.activate();
  const clip = { name: "move", property: "clip" } as const;
  assert.equal(owner.set({ ...clip, value: 4.5 }), false);
  for (const now of [null, 1000]) {
    assert.ok(owner.set({ ...clip, value: { anchorServerTimeMs: 0, positionMs: 4500, speed: 0 } }));
    const drawn = owner.whenDrawn();
    adapter.draw({ now: () => now, acquire: () => assert.fail() });
    assert.equal(await drawn, false);
    assert.equal(owner.whenDrawn(), false);
    assert.deepEqual(node.quaternion.toArray(), [0, 0, 0, 1]);
  }
  assert.equal(discarded, 2);
  assert.ok(owner.set({ ...clip, value: { anchorServerTimeMs: 0, positionMs: 0, speed: 0 } }));
  const next = owner.whenDrawn();
  adapter.draw({ now: () => 1000, acquire: () => assert.fail() });
  assert.equal(await next, true);
  assert.deepEqual(node.quaternion.toArray(), [1, 0, 0, 0]);
  adapter.dispose();
});

test("a single key at zero is a static pose for both local seconds and room anchors", () => {
  const node = new Group();
  node.name = "Part";
  const clip = new AnimationClip("move", -1, [new VectorKeyframeTrack("Part.position", [0], [1, 0, 0])]);
  const adapter = new PluginSceneAdapter(node, [{ id: "part", node: node.name, clip: clip.name, actions: [],
    properties: { clip: "s" } }], [clip], pin);
  for (const value of [0, ...[0, 1, -1].map(speed => ({ anchorServerTimeMs: 100, positionMs: 0, speed }))]) {
    const abort = new AbortController();
    const owner = adapter.bind({ ...pin, resources: [{ ...write, property: "clip" }] },
      abort.signal, () => true, assert.fail, assert.fail);
    owner.activate();
    assert.equal(owner.set({ name: "move", property: "clip", value }), true);
    adapter.draw({ now: () => undefined, acquire: () => assert.fail() });
    assert.equal(owner.whenDrawn(), true);
    assert.equal(node.position.x, 1);
    abort.abort();
    assert.equal(node.position.x, 0);
  }
  adapter.dispose();
});

test("a clip pair requires a common time and two distinct grants before either pending pose changes", () => {
  const root = new Group();
  const resources = ["first", "second"].map(id => {
    const node = new Group();
    node.name = id;
    root.add(node);
    return { id, node: id, clip: id, actions: [], properties: { clip: "s" as const } };
  });
  const adapter = new PluginSceneAdapter(root, resources, resources.map(({ id }) =>
    new AnimationClip(id, 1, [new VectorKeyframeTrack(`${id}.position`, [0, 1], [0, 0, 0, 1, 0, 0])])), pin);
  const owner = adapter.bind({ ...pin, resources: resources.map(({ id }) =>
    ({ ...write, logicalName: id, hostResource: `node:${id}`, property: "clip" as const })) },
    new AbortController().signal, () => true, assert.fail, assert.fail);
  owner.activate();
  const clip = (name: string, positionMs: number, anchorServerTimeMs = 0) =>
    ({ name, property: "clip" as const, value: { positionMs, anchorServerTimeMs, speed: 0 } });
  const validate = (...payload: unknown[]) => validateSandboxRequest({
    sdkApiVersion: 2, requestId: "1", operation: "scene.setClipPair", payload
  });
  const first = clip("first", 500), second = clip("second", 250);
  assert.throws(() => validate(first));
  assert.throws(() => validate(first, second, first));
  assert.throws(() => validate(first, first));
  assert.throws(() => validate(first, clip("second", 250, 1)));
  assert.throws(() => validate(first, { ...second, value: 1 }));
  assert.throws(() => validate(first, clip("second", -1)));
  const pair = validate(first, second);
  assert.ok(pair.operation === "scene.setClipPair");
  assert.equal(owner.set(pair.payload), true);
  assert.equal(owner.set([clip("first", 0), clip("other", 0)]), false);
  adapter.draw({ now: () => 0, acquire: () => () => {} });
  assert.deepEqual(root.children.map(node => node.position.x), [.5, .25]);
  adapter.dispose();
});

test("switching moving clips between bindings keeps the clock running in either draw order", () => {
  const root = new Group();
  const resources = ["first", "second"].map(id => {
    const node = new Group();
    node.name = id;
    root.add(node);
    return { id, node: id, clip: id, actions: [], properties: { clip: "s" as const } };
  });
  const adapter = new PluginSceneAdapter(root, resources, resources.map(({ id }) =>
    new AnimationClip(id, 1, [new VectorKeyframeTrack(`${id}.position`, [0, 1], [0, 0, 0, 1, 0, 0])])), pin);
  const owners = resources.map(({ id }) => {
    const owner = adapter.bind({ ...pin, resources: [{ ...write, hostResource: `node:${id}`, property: "clip" }] },
      new AbortController().signal, () => true, assert.fail, assert.fail);
    owner.activate();
    return owner;
  });
  let time: number | undefined, subscriptions = 0;
  const clock = {
    now: () => time,
    acquire() { subscriptions++; return () => { if (!--subscriptions) time = undefined; }; }
  };
  const play = (index: number, speed: number) => assert.equal(owners[index].set({
    name: "move", property: "clip", value: { anchorServerTimeMs: 0, positionMs: 0, speed }
  }), true);
  play(0, 1);
  adapter.draw(clock);
  time = 250;
  adapter.draw(clock);
  for (const [next, at] of [[1, 250], [0, 500]]) {
    play(1 - next, 0);
    play(next, 1);
    adapter.draw(clock);
    assert.equal(subscriptions, 1);
    assert.equal(time, at);
    time += 250;
    adapter.draw(clock);
    assert.equal(root.children[next].position.x, (at + 250) / 1000);
  }
  adapter.dispose();
  assert.equal(subscriptions, 0);
});

test("checked GLB clip supports local seeks and room anchors across speed changes, pause, recovery and late join", async t => {
  const { model, manifest } = sceneResourceCases().find(item => item.name === "clip")!;
  const bytes = new TextEncoder().encode(JSON.stringify(manifest)), asset = new Uint8Array(model);
  const loaded = await loadSceneBundle({ bundleUrl: "https://example.com/scene.json",
    roomFile: async url => new Response(url.endsWith(".glb") ? asset : bytes) });
  const adapter = loaded.pluginScene!, node = loaded.group.getObjectByName("Part")!;
  let live = true;
  const grant = { manifestSha256: await sceneDigest(bytes.buffer), assetSha256: await sceneDigest(asset.buffer),
    resources: [{ ...write, property: "clip" as const }] };
  const abort = new AbortController();
  const owner = adapter.bind(grant, abort.signal, () => live, assert.fail);
  owner.activate();
  for (const value of [1, 0.25]) {
    assert.ok(owner.set({ name: "move", property: "clip", value }));
    assert.equal(owner.set({ name: "move", property: "clip", value: 2 }), false);
    adapter.draw();
    assert.equal(node.position.x, value);
  }
  const request = (value: unknown) => validateSandboxRequest({ sdkApiVersion: 2, requestId: "1", operation: "scene.set",
    payload: { name: "move", property: "clip", value } });
  const anchor = (anchorServerTimeMs: number, positionMs: number, speed: number) => {
    const value = { anchorServerTimeMs, positionMs, speed };
    request(value);
    return { name: "move", property: "clip" as const, value };
  };
  const initial = anchor(10_000, 0, 1);
  for (const invalid of [{ speed: "1" }, { positionMs: -1 }, { anchorServerTimeMs: 1.5 }, { node: "other" }]) {
    assert.throws(() => request({ ...initial.value, ...invalid }));
  }
  assert.ok(owner.set(initial));
  const drawn = owner.whenDrawn();
  let time: number | null | undefined, subscriptions = 0;
  const clock = {
    now: () => time,
    acquire() { subscriptions++; return () => { subscriptions--; }; }
  };
  adapter.draw(clock);
  assert.equal(subscriptions, 1);
  assert.equal(node.position.x, 0.25);
  const frame = (ms: number, x: number) => {
    time = ms;
    adapter.draw(clock);
    assert.equal(node.position.x, x);
  };
  frame(10_500, 0.5);
  assert.equal(await drawn, true);
  time = null;
  assert.ok(owner.set(anchor(10_500, 250, 0)));
  adapter.draw(clock);
  assert.equal(subscriptions, 1);
  assert.ok(owner.set(anchor(10_500, 500, 0)));
  const paused = owner.whenDrawn();
  adapter.draw(clock);
  frame(10_750, 0.5);
  assert.equal(await paused, true);
  frame(10_875, 0.5);
  assert.equal(subscriptions, 0);
  assert.ok(owner.set(anchor(10_500, 500, 2)));
  frame(10_500, 0.5);
  frame(10_625, 0.75);
  assert.ok(owner.set(anchor(10_625, 750, 0)));
  frame(11_999, 0.75);
  const refresh = t.mock.method(node, "updateMatrixWorld");
  frame(12_000, 0.75);
  assert.equal(refresh.mock.callCount(), 0);
  refresh.mock.restore();
  const resumed = anchor(12_000, 750, 1);
  assert.ok(owner.set(resumed));
  frame(12_250, 0);
  frame(12_500, 0.25);
  live = false;
  frame(12_600, 0);
  live = true;
  frame(14_750, 0.5);
  assert.equal(subscriptions, 1);
  abort.abort();
  assert.equal(subscriptions, 0);
  assert.equal(node.position.x, 0);
  const late = adapter.bind(grant, new AbortController().signal, () => live, assert.fail, assert.fail);
  late.activate();
  assert.ok(late.set(resumed));
  frame(14_750, 0.5);
  frame(42_000, 0.75);
  assert.ok(late.set(anchor(42_000, 750, 0)));
  frame(42_000, 0.75);
  live = false;
  frame(42_000, 0);
  live = true;
  const replay = late.whenDrawn();
  time = null;
  adapter.draw(clock);
  assert.equal(node.position.x, 0.75);
  assert.equal(subscriptions, 0);
  assert.equal(await replay, true);
  const reverse = anchor(42_000, 750, -1);
  assert.ok(late.set(reverse));
  frame(43_000, 0.75);
  for (const [start, from, speed, end] of [[43_000, 0, 1, 1], [44_000, 1, -1, 0]]) {
    const motion = anchor(start, from * 1000, speed);
    const once = { ...motion.value, loop: false };
    request(once);
    assert.ok(late.set({ ...motion, value: once }));
    frame(start, from);
    assert.equal(subscriptions, 1);
    frame(start + 500, 0.5);
    frame(start + 1000, end);
    assert.equal(subscriptions, 0);
    time = null;
    adapter.draw(clock);
    assert.equal(node.position.x, end);
    assert.equal(late.whenDrawn(), true);
  }
  assert.ok(late.set({ ...reverse, value: 0.25 }));
  adapter.draw();
  assert.equal(node.position.x, 0.25);
  adapter.dispose();
  assert.equal(node.position.x, 0);
});

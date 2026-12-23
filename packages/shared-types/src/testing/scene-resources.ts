/** Minimal GLB 2.0 with an optional one-second translation track. */
export function resourceGlb(nodes: { children?: number[]; [key: string]: unknown }[], clips: string[] = [],
  options: { sceneName?: string; sceneExtras?: object; meshName?: string; meshExtras?: object; joint?: number;
    roots?: number[]; secondRoots?: number[]; sampler?: number; input?: number; output?: number; outputView?: object; outputOffset?: number;
    secondBuffer?: boolean; normalizedInput?: boolean; normalizedOutput?: boolean; endTime?: number;
    multiPrimitive?: boolean; nulPadding?: boolean } = {}): Buffer {
  const { sceneName, meshName } = options;
  const skinned = options.joint !== undefined;
  const byteLength = skinned ? 68 : 32;
  const hasBuffer = clips.length > 0 || meshName !== undefined;
  const children = new Set(nodes.flatMap(node => node.children ?? []));
  const json = Buffer.from(JSON.stringify({
    asset: { version: "2.0" }, scene: 0, scenes: [
      { name: sceneName, extras: options.sceneExtras, nodes: options.roots ?? nodes.map((_, i) => i).filter(i => !children.has(i)) },
      ...(options.secondRoots ? [{ nodes: options.secondRoots }] : [])
    ], nodes,
    ...(hasBuffer ? {
      buffers: options.secondBuffer ? [{ byteLength }, { byteLength }] : [{ byteLength }],
      bufferViews: [{ buffer: 0, byteLength: 8 }, { buffer: 0, byteOffset: 8, byteLength: skinned ? 36 : 24, ...options.outputView },
        ...(skinned ? [{ buffer: 0, byteOffset: 44, byteLength: 12 }, { buffer: 0, byteOffset: 56, byteLength: 12 }] : [])],
      accessors: [
        { bufferView: 0, componentType: 5126, normalized: options.normalizedInput, count: 2, type: "SCALAR", min: [0], max: [1] },
        { bufferView: 1, byteOffset: options.outputOffset, componentType: 5126, normalized: options.normalizedOutput, count: skinned ? 3 : 2,
          type: "VEC3", min: [0, 0, 0], max: [1, skinned ? 1 : 0, 0] },
        ...(skinned ? [2, 3].map(bufferView => ({ bufferView, componentType: 5121, count: 3, type: "VEC4", normalized: bufferView === 3 })) : [])
      ],
      skins: skinned ? [{ joints: [options.joint] }] : undefined,
      meshes: meshName === undefined ? undefined : [{ name: meshName, extras: options.meshExtras, primitives: [
        skinned ? { attributes: { POSITION: 1, JOINTS_0: 2, WEIGHTS_0: 3 } } : { mode: 1, attributes: { POSITION: 1 } },
        ...(options.multiPrimitive ? [{ mode: 1, attributes: { POSITION: 1 } }] : [])
      ] }],
    } : {}),
    ...(clips.length ? {
      animations: clips.map(name => ({ name, samplers: [{ input: options.input ?? 0, output: options.output ?? 1 }],
        channels: [{ sampler: options.sampler ?? 0, target: { node: 0, path: "translation" } }] }))
    } : {})
  }));
  const bytes = packGlb(json, hasBuffer ? byteLength : 0, options.nulPadding);
  if (hasBuffer) {
    const start = bytes.length - byteLength;
    bytes.writeFloatLE(options.endTime ?? 1, start + 4);
    bytes.writeFloatLE(1, start + 20);
    if (skinned) {
      bytes.writeFloatLE(1, start + 36);
      for (const offset of [56, 60, 64]) bytes[start + offset] = 255;
    }
  }
  return bytes;
}

function packGlb(json: Buffer, byteLength: number, nulPadding = false) {
  const size = Math.ceil((json.length + Number(nulPadding)) / 4) * 4;
  const hasBuffer = byteLength > 0;
  const bytes = Buffer.alloc(20 + size + (hasBuffer ? 8 + byteLength : 0));
  [0x46546c67, 2, bytes.length, size, 0x4e4f534a].forEach((value, i) => bytes.writeUInt32LE(value, i * 4));
  json.copy(bytes, 20);
  bytes.fill(nulPadding ? 0 : 0x20, 20 + json.length, 20 + size);
  if (hasBuffer) {
    bytes.writeUInt32LE(byteLength, 20 + size);
    bytes.writeUInt32LE(0x004e4942, 24 + size);
  }
  return bytes;
}

function animationGlb(options: { cubic?: boolean; single?: boolean; rotation?: boolean; sparse?: boolean;
  meshopt?: boolean; byteRotation?: number; value?: number; min?: number[]; max?: number[] }) {
  const { cubic, sparse, meshopt, byteRotation } = options;
  const rotation = options.rotation || byteRotation !== undefined;
  const keys = options.single ? 1 : 2;
  const count = keys * (cubic ? 3 : 1);
  const stride = byteRotation !== undefined ? 4 : rotation ? 16 : 12;
  const end = 8 + count * stride;
  const byteLength = end + (meshopt ? 40 : sparse ? 4 + stride : 0);
  const json = Buffer.from(JSON.stringify({
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: "Part" }],
    buffers: [{ byteLength }], extensionsUsed: meshopt ? ["EXT_meshopt_compression"] : undefined,
    bufferViews: [
      { buffer: 0, byteLength: 8, extensions: meshopt ? { EXT_meshopt_compression: {
        buffer: 0, byteOffset: end, byteLength: 37, byteStride: 4, count: 2, mode: "ATTRIBUTES"
      } } : undefined },
      { buffer: 0, byteOffset: 8, byteLength: count * stride },
      ...(sparse ? [{ buffer: 0, byteOffset: end, byteLength: 1 }, { buffer: 0, byteOffset: end + 4, byteLength: stride }] : [])
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: keys, type: "SCALAR", min: options.min ?? [0], max: options.max ?? [keys - 1] },
      { bufferView: 1, ...(byteRotation !== undefined ? { componentType: 5120, normalized: true } : { componentType: 5126 }),
        count, type: rotation ? "VEC4" : "VEC3",
        sparse: sparse ? { count: 1, indices: { bufferView: 2, componentType: 5121 }, values: { bufferView: 3 } } : undefined }
    ],
    animations: [{ name: "Slide", samplers: [{ input: 0, output: 1,
      interpolation: byteRotation !== undefined ? "STEP" : cubic ? "CUBICSPLINE" : "LINEAR" }],
      channels: [{ sampler: 0, target: { node: 0, path: rotation ? "rotation" : "translation" } }] }]
  }));
  const bytes = packGlb(json, byteLength);
  const bin = bytes.subarray(-byteLength);
  bin.writeFloatLE(1, 4);
  if (meshopt) bin[end] = 0xa0; // Meshopt v0 encoding of two zero timestamps.
  const keyOffset = (key: number) => 8 + (cubic ? key * 3 + 1 : key) * stride;
  if (byteRotation !== undefined) {
    bin.writeInt8(byteRotation, keyOffset(0));
    bin.writeInt8(127, keyOffset(1));
    return bytes;
  }
  if (rotation) for (let i = 0; i < keys; i++) bin.writeFloatLE(1, keyOffset(i));
  if (sparse) bin[end] = keys - 1;
  bin.writeFloatLE(options.value ?? 1, sparse ? end + 4 : keyOffset(keys - 1));
  return bytes;
}

export function sceneResourceCases() {
  const base = { schemaVersion: 1, sceneId: "test", label: "Test", source: "fixture", glbPath: "scene.glb",
    spawnPoints: [{ id: "main", position: { x: 0, y: 0, z: 2 }, yaw: 0 }], bounds: { width: 4, height: 3, depth: 4 } };
  const node = { name: "Part" };
  const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1];
  const resource = { id: "part", node: node.name, properties: { pose: "m+quaternion", visibility: "boolean" }, actions: ["pick"] };
  const manifest = { ...base, sceneResources: [resource] };
  const model = resourceGlb([node]);
  const animated = resourceGlb([node], ["Slide"]);
  const stairs = { extras: { name: "Stairs" } };
  const floorManifest = { ...manifest, anchors: {
    floorAreas: [0, 2].map(y => ({ y, minX: -2, maxX: 2, minZ: -2, maxZ: 2 })),
    floorLinks: [{ fromY: 0, node: "Stairs", destination: { x: 0, y: 2, z: 0 } }]
  } };
  const clipManifest = { ...base, sceneResources: [{ ...resource, properties: { clip: "s" }, clip: "Slide" }] };
  const skin = (joint: number) => resourceGlb([{ ...node, children: [1] }, {}, { name: "Stairs", mesh: 0, skin: 0 }, {}],
    [], { meshName: "Steps", joint });
  const duplicate = resourceGlb([node, node]);
  const machine = resourceGlb([{ name: "Machine" }, { name: "Machine" }, { ...node, children: [0] }], ["Loop"]);
  const effect = { ...base, sceneEffects: [{ id: "machine", kind: "clip-loop", root: "Machine_1", clips: ["Loop"] }] };
  return [
    { name: "legacy", manifest: base, model: duplicate, ok: true },
    { name: "renamed effect", manifest: effect, model: machine, ok: true },
    { name: "parent of renamed effect", manifest: { ...effect, sceneResources: [resource] }, model: machine, ok: false },
    { name: "pose and pick", manifest, model, ok: true },
    { name: "animated outside parent", manifest,
      model: resourceGlb([{ name: "Outside", children: [1] }, node], ["Move"], { roots: [1] }), ok: false },
    { name: "second outside parent", manifest,
      model: resourceGlb([{ children: [2] }, { children: [2] }, node], ["Move"], { roots: [1] }), ok: false },
    { name: "animated matrix", manifest: clipManifest, model: resourceGlb([{ ...node, matrix }], ["Slide"]), ok: false },
    { name: "static matrix", manifest, model: resourceGlb([{ ...node, matrix }]), ok: true },
    { name: "invalid ancestor", manifest, model: resourceGlb([{ translation: [1], children: [1] }, { children: [2] }, node]), ok: false },
    { name: "underflow matrix", manifest, model: resourceGlb([{ ...node, matrix: [1e-200, ...matrix.slice(1)] }]), ok: false },
    { name: "FLOAT zero axis", manifest, model: resourceGlb([{ ...node, matrix: [1e-50, ...matrix.slice(1)] }]), ok: false },
    { name: "initial pose", manifest, model: resourceGlb([{ ...node, rotation: [0, 1, 0, 0], translation: [1, 2, 3] }]), ok: true },
    ...[{ rotation: [0, 0, 0, 0] }, { rotation: [0, 0, 0, 1.001] }, { translation: [1, 2] },
      { scale: [1, null, 1] }, { matrix, translation: [1, 2, 3] }, { matrix: [0, ...matrix.slice(1)] },
      { matrix: [1, 1, ...matrix.slice(2)] }, { matrix: [...matrix.slice(0, 15), 0] }].map(transform => ({
      name: `invalid initial transform ${JSON.stringify(transform)}`, manifest, model: resourceGlb([{ ...node, ...transform }]), ok: false
    })),
    { name: "NUL padding", manifest, model: resourceGlb([node], [], { nulPadding: true }), ok: false },
    { name: "floor link instance group", manifest: { ...floorManifest, anchors: { ...floorManifest.anchors,
      floorLinks: [{ ...floorManifest.anchors.floorLinks[0], node: "_instance_0" }] } },
      model: resourceGlb([{ ...node, children: [1] }, { mesh: 0 }, { mesh: 0 }], [], { meshName: "Steps", multiPrimitive: true }), ok: false },
    { name: "shared root", manifest, model: resourceGlb([node], [], { secondRoots: [0] }), ok: false },
    { name: "shared ancestor", manifest, model: resourceGlb([{ children: [1] }, node], [], { secondRoots: [0] }), ok: false },
    { name: "unrelated shared root", manifest, model: resourceGlb([node, {}], [], { secondRoots: [1] }), ok: true },
    { name: "floor link alias", manifest: floorManifest, model: resourceGlb([{ ...node, ...stairs, mesh: 0 }], [], { meshName: "Steps" }), ok: false },
    { name: "floor link parent", manifest: floorManifest, model: resourceGlb([{ ...node, children: [1] }, stairs]), ok: false },
    { name: "floor link child", manifest: floorManifest, model: resourceGlb([{ ...stairs, children: [1] }, node]), ok: false },
    { name: "floor link scene", manifest: floorManifest, model: resourceGlb([{ ...node, mesh: 0 }], [], { meshName: "Steps", sceneName: "Stairs" }), ok: false },
    { name: "floor link bundle root", manifest: { ...floorManifest, anchors: { ...floorManifest.anchors,
      floorLinks: [{ ...floorManifest.anchors.floorLinks[0], node: "scene-bundle:test" }] } },
      model: resourceGlb([{ ...node, mesh: 0 }], [], { meshName: "Steps" }), ok: false },
    { name: "floor link scene alias", manifest: floorManifest, model: resourceGlb([{ ...node, mesh: 0 }], [], { meshName: "Steps", sceneExtras: stairs.extras }), ok: false },
    { name: "floor link joint", manifest: floorManifest, model: skin(0), ok: false },
    { name: "floor link joint ancestor", manifest: floorManifest, model: skin(1), ok: false },
    { name: "unrelated joint", manifest: floorManifest, model: skin(3), ok: true },
    ...[{ collider: true }, { owner: "other" }].map(meshExtras => ({
      name: `mesh ${Object.keys(meshExtras)[0]}`, manifest, model: resourceGlb([{ ...node, mesh: 0 }], [], { meshName: "Steps", meshExtras }), ok: false
    })),
    { name: "clip", manifest: clipManifest, model: animated, ok: true },
    { name: "BYTE minimum", manifest: clipManifest, model: animationGlb({ byteRotation: -128 }), ok: false },
    { name: "BYTE unit", manifest: clipManifest, model: animationGlb({ byteRotation: -127 }), ok: true },
    { name: "cubic rotation", manifest: clipManifest, model: animationGlb({ rotation: true, cubic: true }), ok: true },
    { name: "sparse rotation", manifest: clipManifest, model: animationGlb({ rotation: true, sparse: true }), ok: true },
    ...[{ meshopt: true }, { min: [] }, { max: [2] }, { cubic: true, single: true }, { value: NaN },
      { sparse: true, value: Infinity }, { rotation: true, value: 0 }, { rotation: true, sparse: true, value: 2 }].map(options => ({
      name: `invalid animation ${JSON.stringify(options, (_, v) => typeof v === "number" ? String(v) : v)}`,
      manifest: clipManifest, model: animationGlb(options), ok: false
    })),
    ...[{ sampler: 1 }, { input: 2 }, { output: 2 }, { output: 0 }, { outputView: { byteLength: 12 } },
      { secondBuffer: true, outputView: { buffer: 1 } }, { normalizedInput: true }, { normalizedOutput: true },
      { endTime: 0 }, { endTime: NaN }, { endTime: -1 },
      { outputView: { byteOffset: 12 } }, { outputOffset: 4 }, { outputView: { byteStride: 16 } }].map(options => ({
      name: `invalid clip ${JSON.stringify(options, (_, value) => Number.isNaN(value) ? "NaN" : value)}`, manifest: clipManifest,
      model: resourceGlb([node], ["Slide"], options), ok: false
    })),
    { name: "second clip owns translation", manifest: clipManifest, model: resourceGlb([node], ["Other", "Slide"]), ok: false },
    { name: "scene shadows node", manifest, model: resourceGlb([node], [], { sceneName: "Part" }), ok: false },
    { name: "duplicate generates target name", manifest: { ...base, sceneResources: [{ ...resource, node: "Part_1" }] },
      model: resourceGlb([node, node, { name: "Part_1" }]), ok: false },
    { name: "mesh generates target name", manifest: { ...base, sceneResources: [{ ...resource, node: "Part_1" }] },
      model: resourceGlb([node, { mesh: 0 }, { name: "Part_1" }], [], { meshName: "Part" }), ok: false },
    { name: "shared mesh generates instance name", manifest: { ...base, sceneResources: [{ ...resource, node: "Part_1_instance_0" }] },
      model: resourceGlb([node, { mesh: 0 }, { mesh: 0 }, { name: "Part_1_instance_0" }], [], { meshName: "P.art" }), ok: false },
    { name: "node owns same-named mesh", manifest, model: resourceGlb([{ ...node, mesh: 0 }], [], { meshName: "Part" }), ok: true },
    { name: "track owns translation", manifest, model: animated, ok: false },
    { name: "ambiguous", manifest, model: duplicate, ok: false },
    { name: "missing", manifest, model: resourceGlb([{ name: "Other" }]), ok: false },
    { name: "collider", manifest, model: resourceGlb([{ ...node, extras: { collider: true } }]), ok: false },
    { name: "seat", manifest: { ...manifest, anchors: { seatAnchors: [{ id: "Part", position: { x: 0, y: 0, z: 0 },
      yaw: 0, seatHeight: 0.5 }] } }, model, ok: false },
    { name: "unknown unit", manifest: { ...base, sceneResources: [{ ...resource, properties: { rotation: "deg" } }] }, model, ok: false }
  ];
}

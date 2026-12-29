import { isSceneEffectId, isSceneEffects } from "./scene-effects.js";

/** Legacy assets may stop at the first JSON chunk. Named resources require strict framing. */
function parseGlb(buffer: Uint8Array, validateChunks: boolean, namedResources = false) {
  const data = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buffer.byteLength < 20
    || data.getUint32(0, true) !== 0x46546c67
    || data.getUint32(4, true) !== 2
    || data.getUint32(8, true) !== buffer.byteLength) {
    throw new Error("invalid_glb_header");
  }
  let offset = 12;
  let result: unknown;
  let binary: DataView | undefined;
  while (offset + 8 <= buffer.byteLength) {
    const chunkLength = data.getUint32(offset, true);
    const chunkType = data.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLength;
    if (chunkEnd > buffer.byteLength || (validateChunks && chunkLength % 4 !== 0)) throw new Error("invalid_glb_chunk");
    if (chunkType === 0x4e4f534a) {
      if (validateChunks && offset !== 12) throw new Error("invalid_glb_json_chunk");
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(chunkStart, chunkEnd));
      try {
        result = JSON.parse(namedResources ? text : text.replace(/[\0 ]+$/, ""));
      } catch (error) {
        if (namedResources) invalid();
        throw error;
      }
      if (!validateChunks) return { json: result, binary };
    } else if (chunkType === 0x004e4942) {
      if (binary) throw new Error("invalid_glb_chunk");
      binary = new DataView(buffer.buffer, buffer.byteOffset + chunkStart, chunkLength);
    }
    offset = chunkEnd;
  }
  if (validateChunks && offset !== buffer.byteLength) throw new Error("invalid_glb_chunk");
  if (validateChunks && record(result) && Array.isArray(result.buffers)) {
    const first = result.buffers[0];
    if (record(first) && first.uri === undefined && typeof first.byteLength === "number"
      && first.byteLength > (binary?.byteLength ?? 0)) throw new Error("invalid_glb_chunk");
  }
  if (result !== undefined) return { json: result, binary };
  throw new Error("missing_glb_json_chunk");
}

export function parseGlbJson(buffer: Uint8Array, validateChunks = false): unknown {
  return parseGlb(buffer, validateChunks).json;
}

export function checkSceneGlb(manifest: unknown, buffer: Uint8Array) {
  const { json, binary } = parseGlb(buffer, true, record(manifest) && manifest.sceneResources !== undefined);
  return { json, resources: checkSceneResources(manifest, json, binary) };
}

export function sceneBundleGroupName(sceneId: string) {
  return `scene-bundle:${sceneId}`;
}

/** Local GLB coordinates. Each node has a single public name, even for multiple properties. */
const units = {
  position: "m", rotation: "quaternion", pose: "m+quaternion", visibility: "boolean", clip: "s"
} as const;

export interface SceneResource {
  id: string;
  node: string;
  properties: Partial<typeof units>;
  actions: "pick"[];
  clip?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isSceneResources(value: unknown): value is SceneResource[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>(), nodes = new Set<string>();
  for (const item of value) {
    if (!record(item) || Object.keys(item).some(key => !["id", "node", "properties", "actions", "clip"].includes(key))
      || !isSceneEffectId(item.id) || ids.has(item.id) || !isSceneEffectId(item.node) || nodes.has(item.node)
      || !Array.isArray(item.actions) || item.actions.length > 1 || item.actions.some(action => action !== "pick")
      || !record(item.properties)) return false;
    const props = item.properties;
    if (!Object.keys(props).length && !item.actions.length) return false;
    for (const [key, unit] of Object.entries(props)) {
      if (!Object.hasOwn(units, key) || unit !== units[key as keyof typeof units]) return false;
    }
    if (props.pose && (props.position || props.rotation)) return false;
    if (props.clip ? !isSceneEffectId(item.clip) : Object.hasOwn(item, "clip")) return false;
    ids.add(item.id);
    nodes.add(item.node);
  }
  return true;
}

function invalid(): never { throw new Error("invalid_scene_resources"); }

function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : invalid();
}

function referenced(items: unknown[], index: unknown) {
  if (typeof index !== "number" || !Number.isSafeInteger(index)) invalid();
  const item = items[index];
  if (!record(item)) invalid();
  return item;
}

// GLTFLoader also loads nodes referenced only by animations. Such a node
// can reparent a cached object even when no scene lists it as a root.
function sceneHierarchy(scenes: unknown[], sceneIndex: number, nodes: unknown[]) {
  const parents = new Map<number, number>();
  for (const [index, node] of nodes.entries()) {
    if (!record(node)) invalid();
    for (const child of list(node.children)) {
      if (typeof child !== "number" || !Number.isSafeInteger(child) || !record(nodes[child]) || parents.has(child)) invalid();
      parents.set(child, index);
    }
  }
  const seen = new Set<number>();
  const pending: unknown[] = [];
  for (const [index, scene] of scenes.entries()) {
    if (!record(scene)) invalid();
    for (const root of list(scene.nodes)) {
      if (typeof root !== "number" || parents.has(root)) invalid();
      if (index !== sceneIndex) pending.push(root);
    }
  }
  while (pending.length) {
    const index = pending.pop();
    if (typeof index !== "number") invalid();
    if (seen.has(index)) continue;
    seen.add(index);
    for (const child of list(referenced(nodes, index).children)) pending.push(child);
  }
  return { parents, shared: seen };
}

function byteSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

// gltf-validator uses the same tolerance for node rotations and animation keys.
const quaternionTolerance = 0.00769;

function checkInitialTransform(node: Record<string, unknown>) {
  function vector(value: unknown, length: number): number[] {
    if (!Array.isArray(value) || value.length !== length
      || !value.every(component => Number.isFinite(component) && Number.isFinite(Math.fround(component)))) invalid();
    return value;
  }
  if (node.matrix !== undefined) {
    if (node.translation !== undefined || node.rotation !== undefined || node.scale !== undefined) invalid();
    const m = vector(node.matrix, 16);
    if (m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) invalid();
    // Three.js decomposes the JSON numbers; the glTF basis must also survive FLOAT conversion.
    const floatTolerance = 2 ** -20; // Allow rounding of FLOAT basis components.
    for (const basis of [m, m.map(Math.fround)]) {
      const dot = (i: number, j: number) => basis[i] * basis[j] + basis[i + 1] * basis[j + 1] + basis[i + 2] * basis[j + 2];
      const lengths = [0, 4, 8].map(i => Math.sqrt(dot(i, i)));
      if (lengths.includes(0)) invalid();
      for (const [i, j] of [[0, 4], [0, 8], [4, 8]]) {
        if (Math.abs(dot(i, j)) > floatTolerance * lengths[i / 4] * lengths[j / 4]) invalid();
      }
    }
    return;
  }
  if (node.translation !== undefined) vector(node.translation, 3);
  if (node.scale !== undefined) vector(node.scale, 3);
  if (node.rotation !== undefined) {
    const rotation = vector(node.rotation, 4);
    if (rotation.some(value => Math.abs(value) > 1) || Math.abs(Math.hypot(...rotation) - 1) > quaternionTolerance) invalid();
  }
}

function checkAnimationData(gltf: Record<string, unknown>, binary: DataView | undefined,
  accessor: Record<string, unknown>, count: number, components: number, kind: "time" | "linear" | "cubic") {
  const times = kind === "time";
  if (accessor.componentType === 5126 && accessor.normalized !== undefined && accessor.normalized !== false) invalid();
  const width = accessor.componentType === 5126 ? 4 : accessor.componentType === 5122 || accessor.componentType === 5123 ? 2 : 1;
  function checkRange(source: Record<string, unknown>, entries: number, size: number, alignment: number) {
    const view = referenced(list(gltf.bufferViews), source.bufferView);
    // GLTFLoader decodes this view instead of reading the fallback bytes.
    if (record(view.extensions) && view.extensions.EXT_meshopt_compression !== undefined) invalid();
    const buffer = referenced(list(gltf.buffers), view.buffer);
    // The bundle provides only the GLB BIN chunk. It backs buffers[0] only.
    if (view.buffer !== 0 || buffer.uri !== undefined || !binary || byteSize(buffer.byteLength) > binary.byteLength) invalid();
    const start = byteSize(view.byteOffset === undefined ? 0 : view.byteOffset);
    const length = byteSize(view.byteLength);
    const offset = byteSize(source.byteOffset === undefined ? 0 : source.byteOffset);
    // glTF 2.0 permits byteStride only for vertex attributes. Animation and
    // sparse data must be tightly packed, including the final sample.
    if (view.byteStride !== undefined || start % alignment || offset % alignment
      || start + length > byteSize(buffer.byteLength) || offset + entries * size > length) invalid();
    return new DataView(binary.buffer, binary.byteOffset + start + offset, entries * size);
  }
  if (accessor.bufferView === undefined && accessor.byteOffset !== undefined) invalid();
  const base = accessor.bufferView === undefined ? undefined : checkRange(accessor, count, components * width, width);
  let previous = -1;
  function matchesBound(bound: unknown, value: number) {
    return Array.isArray(bound) && bound.length === 1 && typeof bound[0] === "number" && Math.fround(bound[0]) === value;
  }
  function checkSample(data: DataView | undefined, offset: number, index: number) {
    if (times) {
      const value = data?.getFloat32(offset, true) ?? 0;
      if (!Number.isFinite(value) || value < 0 || value <= previous
        || (index === 0 && !matchesBound(accessor.min, value))
        || (index === count - 1 && !matchesBound(accessor.max, value))) invalid();
      previous = value;
      return;
    }
    // Cubic rotation tracks store in-tangent, quaternion, out-tangent.
    const rotation = components === 4 && (kind !== "cubic" || index % 3 === 1);
    let squared = 0;
    for (let i = 0; i < components; i++, offset += width) {
      let value = 0;
      if (data) {
        switch (accessor.componentType) {
          case 5126: value = data.getFloat32(offset, true); break;
          // GLTFLoader scales into a Float32Array without clamping signed minima.
          case 5120: value = Math.fround(data.getInt8(offset) * (1 / 127)); break;
          case 5121: value = Math.fround(data.getUint8(offset) * (1 / 255)); break;
          case 5122: value = Math.fround(data.getInt16(offset, true) * (1 / 32767)); break;
          case 5123: value = Math.fround(data.getUint16(offset, true) * (1 / 65535)); break;
          default: invalid();
        }
      }
      if (!Number.isFinite(value)) invalid();
      if (rotation) squared += value * value;
    }
    if (rotation && Math.abs(Math.sqrt(squared) - 1) > quaternionTolerance) invalid();
  }
  // Sparse values replace the base sample. Missing base data represents zeros.
  let cursor = 0;
  function checkBaseUntil(end: number) {
    if (!base && !times && components !== 4) return;
    for (; cursor < end; cursor++) checkSample(base, cursor * components * width, cursor);
  }
  const sparse = accessor.sparse;
  if (sparse === undefined) return checkBaseUntil(count);
  if (!record(sparse) || !record(sparse.indices) || !record(sparse.values)) invalid();
  const entries = byteSize(sparse.count);
  if (!entries || entries > count) invalid();
  const type = sparse.indices.componentType;
  const indexWidth = type === 5121 ? 1 : type === 5123 ? 2 : type === 5125 ? 4 : invalid();
  const indices = checkRange(sparse.indices, entries, indexWidth, indexWidth);
  const values = checkRange(sparse.values, entries, components * width, width);
  for (let i = 0; i < entries; i++) {
    const index = indexWidth === 1 ? indices.getUint8(i)
      : indexWidth === 2 ? indices.getUint16(i * 2, true) : indices.getUint32(i * 4, true);
    if (index < cursor || index >= count) invalid();
    checkBaseUntil(index);
    checkSample(values, i * components * width, index);
    cursor = index + 1;
  }
  checkBaseUntil(count);
}

function checkSampler(gltf: Record<string, unknown>, binary: DataView | undefined, sampler: Record<string, unknown>, path: string) {
  const accessors = list(gltf.accessors);
  const input = referenced(accessors, sampler.input);
  const output = referenced(accessors, sampler.output);
  const interpolation = sampler.interpolation === undefined ? "LINEAR" : sampler.interpolation;
  if (interpolation !== "LINEAR" && interpolation !== "STEP" && interpolation !== "CUBICSPLINE") invalid();
  if (input.type !== "SCALAR" || input.componentType !== 5126
    || typeof input.count !== "number" || !Number.isSafeInteger(input.count) || input.count < 1) invalid();
  const cubic = interpolation === "CUBICSPLINE";
  if (cubic && input.count < 2) invalid();
  const samples = input.count * (cubic ? 3 : 1);
  const type = path === "weights" ? "SCALAR" : path === "rotation" ? "VEC4" : "VEC3";
  if (output.type !== type || typeof output.count !== "number" || !Number.isSafeInteger(output.count)
    || output.count < 1 || (path === "weights" ? output.count % samples !== 0 : output.count !== samples)) invalid();
  const normalized = (path === "rotation" || path === "weights") && output.normalized === true
    && [5120, 5121, 5122, 5123].some(component => component === output.componentType);
  if (output.componentType !== 5126 && !normalized) invalid();
  checkAnimationData(gltf, binary, input, input.count, 1, "time");
  checkAnimationData(gltf, binary, output, output.count, type === "SCALAR" ? 1 : type === "VEC4" ? 4 : 3, cubic ? "cubic" : "linear");
}

// THREE.PropertyBinding.sanitizeNodeName
function bindingName(name: string) {
  return name.replace(/\s/g, "_").replace(/[\[\].:/]/g, "");
}

function nodeLight(node: Record<string, unknown>) {
  const light = record(node.extensions) && node.extensions.KHR_lights_punctual;
  return record(light) ? light.light : undefined;
}

function checkBindingNames(gltf: Record<string, unknown>, nodes: unknown[], targets: Iterable<string>, reserved: Set<string>) {
  const counts = new Map<string, number>();
  const instances = new Map<string, number>();
  const meshNames = new Map<number, string>(), lightNames = new Map<number, string>();
  function reserve(name: string, count = 1, refs = 0) {
    const key = bindingName(name);
    counts.set(key, (counts.get(key) ?? 0) + count);
    if (refs > 1) instances.set(key, Math.max(refs, instances.get(key) ?? 0));
    return key;
  }
  const meshRefs = new Map<number, number>();
  const cameraRefs = new Map<number, number>();
  const lightRefs = new Map<number, number>();
  function reference(refs: Map<number, number>, index: unknown) {
    if (index === undefined) return;
    if (typeof index !== "number" || !Number.isSafeInteger(index)) invalid();
    refs.set(index, (refs.get(index) ?? 0) + 1);
  }
  for (const node of [...list(gltf.scenes), ...nodes]) {
    if (!record(node)) invalid();
    if (typeof node.name === "string") reserve(node.name);
    reference(meshRefs, node.mesh);
    reference(cameraRefs, node.camera);
    reference(lightRefs, nodeLight(node));
  }
  const lighting = record(gltf.extensions) && gltf.extensions.KHR_lights_punctual;
  const lights = record(lighting) ? list(lighting.lights) : [];
  for (const [index, refs] of lightRefs) {
    const light = lights[index];
    if (!record(light)) invalid();
    lightNames.set(index, reserve(String(light.name || `light_${index}`), 1, refs));
  }
  for (const [index, camera] of list(gltf.cameras).entries()) {
    if (!record(camera)) invalid();
    if (typeof camera.name === "string") reserve(camera.name, 1, cameraRefs.get(index));
  }
  const names = [...targets];
  for (const name of names) {
    if (counts.get(name) !== 1 || Object.hasOwn(Object.prototype, name)) invalid();
  }
  // GLTFLoader reserves node names before async mesh creation. A matching mesh
  // does not rename its node, but each primitive consumes a numeric suffix.
  const meshes = list(gltf.meshes);
  const protectedGroups = new Set<number>();
  function firstGroupInstance(candidates: Iterable<string>) {
    let first = Infinity;
    for (const name of candidates) {
      const match = /^_instance_(0|[1-9]\d*)$/.exec(name);
      if (match) first = Math.min(first, Number(match[1]));
    }
    return first;
  }
  const protectedInstance = firstGroupInstance(reserved);
  const targetInstance = firstGroupInstance(names);
  for (const [index, refs] of meshRefs) {
    const mesh = meshes[index];
    if (!record(mesh)) invalid();
    const primitives = list(mesh.primitives);
    // Multiple primitives are wrapped in an unnamed Group. Only the group
    // receives the instance suffix, independently for each shared mesh.
    if (primitives.length > 1 && refs > 1) {
      if (targetInstance < refs) invalid();
      if (protectedInstance < refs) protectedGroups.add(index);
    }
    meshNames.set(index, reserve(String(mesh.name || `mesh_${index}`), primitives.length, primitives.length === 1 ? refs : 0));
  }
  function generatedFrom(name: string) {
    // GLTFLoader uses a plain object for counters, including inherited keys.
    if (name.endsWith("_NaN")) {
      const key = name.slice(0, -4);
      if (Object.hasOwn(Object.prototype, key) && counts.has(key)) return key;
    }
    const suffix = /^(.*)_([1-9]\d*)$/.exec(name);
    return suffix && (counts.get(suffix[1]) ?? 0) > Number(suffix[2]) ? suffix[1] : undefined;
  }
  function generatedSources(name: string) {
    const result: string[] = [];
    const duplicate = generatedFrom(name);
    if (duplicate !== undefined) result.push(duplicate);
    const instance = /^(.*)_instance_(0|[1-9]\d*)$/.exec(name);
    if (instance) {
      const base = instance[1], index = Number(instance[2]);
      const source = generatedFrom(base);
      if ((instances.get(base) ?? 0) > index) result.push(base);
      if (source !== undefined && (instances.get(source) ?? 0) > index) result.push(source);
    }
    return result;
  }
  if (names.some(name => generatedSources(name).length)) invalid();
  // The attachment that receives a suffix can depend on load order. Protect
  // every possible source, but only enforce the boundary on its own branch.
  const protectedSources = new Set(reserved);
  for (const name of reserved) {
    for (const source of generatedSources(name)) protectedSources.add(source);
  }
  // FloorLinkPicker reads userData.name. GLTFLoader copies extras to both
  // the node and its attachments, which can remain separate child objects.
  function protectedExtras(source: unknown) {
    if (!record(source) || !record(source.extras)) return false;
    const extras = source.extras;
    return (typeof extras.name === "string" && reserved.has(extras.name))
      || ["seat", "seatId", "seatAnchor", "collision", "collider", "owner"].some(key => Object.hasOwn(extras, key));
  }
  return (node: Record<string, unknown>, name: string) => {
    const light = nodeLight(node);
    return protectedSources.has(name) || protectedSources.has(bindingName(name)) || protectedExtras(node)
      || (typeof node.mesh === "number" && (protectedGroups.has(node.mesh)
        || protectedSources.has(meshNames.get(node.mesh)!) || protectedExtras(meshes[node.mesh])))
      || (typeof light === "number" && (protectedSources.has(lightNames.get(light)!) || protectedExtras(lights[light])));
  };
}

function protectedNames(manifest: Record<string, unknown>) {
  const names = new Set<string>();
  const anchors = record(manifest.anchors) ? manifest.anchors : {};
  for (const item of [...list(anchors.seatAnchors), ...list(anchors.floorLinks), ...list(manifest.mediaSurfaces)]) {
    if (!record(item)) invalid();
    for (const name of [item.id, item.node, item.surfaceId]) if (typeof name === "string") names.add(name);
  }
  for (const name of [...list(anchors.collisionNodes), ...list(manifest.collisionNodes)]) {
    if (typeof name !== "string") invalid();
    names.add(name);
  }
  const effects = manifest.sceneEffects;
  if (effects !== undefined) {
    if (!isSceneEffects(effects)) invalid();
    for (const effect of effects) {
      names.add(effect.root);
      if (effect.kind === "sprite-loop") names.add(effect.switch.mount).add(effect.switch.handle);
      if (effect.kind === "held-prop") {
        for (const name of [effect.fixture, effect.handle, effect.tip, effect.connector, effect.tether,
          effect.restHose, effect.soundSource]) names.add(name);
      }
    }
  }
  return names;
}

/** Resolve against the source node indices, before a renderer can rename duplicate nodes. */
export function checkSceneResources(manifest: unknown, gltf: unknown, binary?: DataView): SceneResource[] {
  if (!record(manifest)) invalid();
  const resources = manifest.sceneResources;
  if (resources === undefined) return [];
  if (!isSceneResources(resources) || typeof manifest.glbPath !== "string" || !manifest.glbPath.endsWith(".glb")) invalid();
  if (!resources.length) return [];
  if (!record(gltf) || !record(gltf.asset) || gltf.asset.version !== "2.0") invalid();
  const nodes = list(gltf.nodes);
  const sceneIndex = gltf.scene === undefined ? 0 : gltf.scene;
  if (typeof sceneIndex !== "number" || !Number.isSafeInteger(sceneIndex)) invalid();
  const scenes = list(gltf.scenes);
  const scene = scenes[sceneIndex];
  if (!record(scene)) invalid();
  const reserved = protectedNames(manifest);
  const targets = new Map(resources.map(resource => [resource.node, resource]));
  const clips = new Map<string, number>();
  const active = new Map<number, SceneResource>();
  const isProtected = checkBindingNames(gltf, nodes, targets.keys(), reserved);
  const { parents, shared } = sceneHierarchy(scenes, sceneIndex, nodes);
  const checkedTransforms = new Set<number>();

  // Neither an ancestor nor a descendant may move a protected part of the scene.
  const protectedScene = (typeof manifest.sceneId === "string" && reserved.has(sceneBundleGroupName(manifest.sceneId)))
    || isProtected(scene, typeof scene.name === "string" ? scene.name : "");
  const pending = list(scene.nodes).map(index => ({ index, protectedParent: protectedScene, resourceParent: false }));
  const visited = new Set<number>();
  const controlled = new Set<number>();
  const protectedSkins = new Set<number>();
  while (pending.length) {
    const { index, protectedParent, resourceParent } = pending.pop()!;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || visited.has(index)) invalid();
    visited.add(index);
    const node = nodes[index];
    if (!record(node)) invalid();
    const name = typeof node.name === "string" ? node.name : "";
    const resource = targets.get(name);
    const protectedNode = protectedParent || shared.has(index) || isProtected(node, name) || node.camera !== undefined;
    if (resource || resourceParent) {
      if (protectedNode) invalid();
      controlled.add(index);
    }
    if (protectedNode && node.skin !== undefined) {
      if (typeof node.skin !== "number") invalid();
      protectedSkins.add(node.skin);
    }
    if (resource) {
      // Each ancestor contributes to matrixWorld. Shared prefixes only need checking once.
      let current: number | undefined = index;
      while (current !== undefined && !checkedTransforms.has(current)) {
        checkInitialTransform(referenced(nodes, current));
        checkedTransforms.add(current);
        current = parents.get(current);
      }
      active.set(index, resource);
      if (resource.clip) {
        if (clips.has(resource.clip)) invalid();
        clips.set(resource.clip, index);
      }
    }
    for (const child of list(node.children)) {
      pending.push({ index: child, protectedParent: protectedNode, resourceParent: resourceParent || !!resource });
    }
  }
  if (active.size !== resources.length) invalid();
  // A joint can deform a protected mesh from a different branch. Check after
  // traversal so that both the joint and every resource above it are covered.
  for (const index of protectedSkins) {
    const joints = list(referenced(list(gltf.skins), index).joints);
    if (!joints.length) invalid();
    for (const joint of joints) {
      if (typeof joint !== "number" || !visited.has(joint) || controlled.has(joint)) invalid();
    }
  }

  const effects = manifest.sceneEffects;
  if (isSceneEffects(effects) && effects.some(effect =>
    effect.kind === "clip-loop" && effect.clips.some(name => clips.has(name)))) invalid();
  const resolved = new Set<string>();
  const ownedTracks = new Set<string>(), otherTracks = new Set<string>();
  for (const [index, animation] of list(gltf.animations).entries()) {
    if (!record(animation)) invalid();
    const name = typeof animation.name === "string" ? animation.name : "";
    if (!name && clips.has(`animation_${index}`)) invalid();
    const owner = clips.get(name);
    const channels = list(animation.channels);
    const samplers = list(animation.samplers);
    if (animation.parameters !== undefined) invalid(); // Legacy indirection overrides glTF 2 accessor indices.
    if (owner !== undefined) {
      if (resolved.has(name) || !channels.length) invalid();
      resolved.add(name);
    }
    for (const channel of channels) {
      if (!record(channel) || !record(channel.target)) invalid();
      const { node, path } = channel.target;
      if (typeof node !== "number") invalid();
      const target = referenced(nodes, node);
      if (path !== "weights" && target.matrix !== undefined) invalid();
      if (typeof path !== "string" || (owner !== undefined && (node !== owner || !["translation", "rotation", "scale"].includes(path)))) invalid();
      checkSampler(gltf, binary, referenced(samplers, channel.sampler), path);
      const resource = active.get(node);
      if (!resource) continue;
      const props = resource.properties;
      if (resource.clip) {
        const key = `${node}:${path}`;
        if (ownedTracks.has(key) || (owner !== undefined && otherTracks.has(key))) invalid();
        (owner === undefined ? otherTracks : ownedTracks).add(key);
      }
      if (path === "translation" && (props.position || props.pose)) invalid();
      if (path === "rotation" && (props.rotation || props.pose)) invalid();
      if (!["translation", "rotation", "scale", "weights"].includes(path)) invalid();
    }
  }
  if (resolved.size !== clips.size) invalid();
  return resources;
}

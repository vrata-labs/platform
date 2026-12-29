import { LineBasicMaterial, NearestFilter, Points, RepeatWrapping, Vector2,
  type Intersection, type Mesh, type Object3D, type Texture } from "three";

type PrimitiveHit = Intersection & { segment?: { a: number; b: number; t: number } };

function interpolate(hit: PrimitiveHit, value: (index: number) => number) {
  if (hit.segment) {
    const { a, b, t } = hit.segment;
    return (1 - t) * value(a) + t * value(b);
  }
  if (hit.face && hit.barycoord) {
    const { a, b, c } = hit.face;
    const { x, y, z } = hit.barycoord;
    return x * value(a) + y * value(b) + z * value(c);
  }
}

function vertexAlpha(object: Mesh, index: number) {
  const { geometry, morphTargetInfluences: weights } = object;
  const base = Math.fround(geometry.attributes.color.getW(index));
  const targets = geometry.morphAttributes.color;
  if (!targets || !weights) return base;
  // Three sums weights in JS, then uploads the base influence and each weight
  // as floats. morphcolor_vertex accumulates the products before interpolation.
  let alpha = geometry.morphTargetsRelative ? base : multiplyAlpha(base, 1 - weights.reduce((sum, w) => sum + w, 0));
  for (let i = 0; i < targets.length; i++) {
    const weight = Math.fround(weights[i]);
    if (!weight) continue;
    const target = targets[i];
    const delta = multiplyAlpha(weight, target.itemSize === 4 ? target.getW(index) : 1);
    alpha = Math.fround(alpha + delta);
  }
  return alpha;
}

// GLB images are immutable. Read browser-decoded pixels once, never per frame.
const decoded = new WeakMap<object, ImageData | null>();

function pixels(texture: Texture) {
  const image = texture.image as (CanvasImageSource & { width: number; height: number; data?: Uint8Array }) | null;
  if (!image?.width || !image.height) return;
  if (image.data) return image;
  if (!decoded.has(image) && typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    try {
      const context = canvas.getContext("2d");
      context?.drawImage(image, 0, 0);
      decoded.set(image, context?.getImageData(0, 0, canvas.width, canvas.height) ?? null);
    } catch {
      // An unreadable image cannot establish a hole in an obstacle.
      decoded.set(image, null);
    }
  }
  return decoded.get(image);
}

function sample(hit: Intersection, texture: Texture, component: number) {
  const image = pixels(texture);
  if (!image?.data) return 1;
  const { width, height, data } = image;
  // Three's points vertex shader always reads uv. Without it the fragment
  // shader uses gl_PointCoord at the center of the one-pixel glTF point.
  const points = hit.object instanceof Points;
  const channel = points ? 0 : texture.channel;
  const cached = channel === 0 ? hit.uv : channel === 1 ? hit.uv1 : undefined;
  const attribute = (hit.object as Mesh).geometry?.attributes[channel === 0 ? "uv" : `uv${channel}`];
  const uv = cached?.clone() ?? (attribute
    ? new Vector2(interpolate(hit, i => attribute.getX(i)), interpolate(hit, i => attribute.getY(i))) : new Vector2().setScalar(points ? 0.5 : 0));
  if (texture.matrixAutoUpdate) texture.updateMatrix();
  texture.transformUv(uv);
  const wrap = (i: number, size: number, mode: number) => mode === RepeatWrapping
    ? (i + size) % size : Math.max(0, Math.min(size - 1, i));
  const texel = (x: number, y: number) => data[4 * (wrap(y, height, texture.wrapT) * width + wrap(x, width, texture.wrapS)) + component] / 255;
  const x = uv.x * width, y = uv.y * height;
  if (texture.magFilter === NearestFilter) return texel(Math.floor(x), Math.floor(y));
  const i = Math.floor(x - 0.5), j = Math.floor(y - 0.5);
  const u = x - 0.5 - i, v = y - 0.5 - j;
  const row = (n: number) => (1 - u) * texel(i, n) + u * texel(i + 1, n);
  return (1 - v) * row(j) + v * row(j + 1);
}

// WebGL rounds each shader input and product to Float32 before alphaTest.
function multiplyAlpha(alpha: number, factor: number) {
  return Math.fround(alpha * Math.fround(factor));
}

// Raycaster ignores visibility, including changes made after the scene loaded.
export function isVisibleHit(hit: PrimitiveHit): boolean {
  for (let node: Object3D | null = hit.object; node; node = node.parent) {
    if (!node.visible) return false;
  }
  const material = (hit.object as Mesh).material;
  const face = Array.isArray(material) ? material[hit.face?.materialIndex ?? 0] : material;
  if (!face) return true;
  if (!face.visible) return false;
  // Three r176 refreshUniformsLine leaves the shader's alphaTest at its default.
  const cutoff = face instanceof LineBasicMaterial ? 0 : Math.fround(face.alphaTest);
  if (!cutoff && !(face.transparent && !face.depthWrite)) return true;
  let alpha = Math.fround(face.opacity);
  const object = hit.object as Mesh;
  const { map, alphaMap } = face as { map?: Texture; alphaMap?: Texture };
  if (map) alpha = multiplyAlpha(alpha, sample(hit, map, 3));
  // Only points sample alphaMap in map_particle_fragment before color_fragment.
  if (alphaMap && object instanceof Points) alpha = multiplyAlpha(alpha, sample(hit, alphaMap, 1));
  if (face.vertexColors && object.geometry?.attributes.color?.itemSize === 4) {
    alpha = multiplyAlpha(alpha, interpolate(hit, i => vertexAlpha(object, i)) ?? 1);
  }
  if (alphaMap && !(object instanceof Points)) alpha = multiplyAlpha(alpha, sample(hit, alphaMap, 1));
  return alpha >= cutoff && !(face.transparent && alpha === 0 && !face.depthWrite);
}

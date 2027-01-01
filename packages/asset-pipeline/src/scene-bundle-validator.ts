/// <reference path="./gltf-validator.d.ts" />
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import { checkSceneGlb, isSceneResources, parseGlbJson, parseSceneBundleManifest, isFloorPoint, isSceneFloorAreas, isSceneFloorLinks, isWalkablePoint } from "@vrata/shared-types";
import { isSceneAudioWav, isSceneEffects, SCENE_AUDIO_MAX_BYTES, type SceneAudioPath } from "@vrata/shared-types";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { validateBytes } from "gltf-validator";
import type { RoomTemplateSceneContract } from "@vrata/shared-types";
import { validateTemplateScenePair } from "./template-scene-validator.js";

export type SceneBundleValidationSeverity = "error" | "warning";
export type SceneBundleInputType = "directory" | "manifest-file" | "zip";

export interface SceneBundleValidationIssue {
  severity: SceneBundleValidationSeverity;
  path: string;
  code: string;
  message: string;
}

export interface SceneBundleValidationOptions {
  maxMainAssetBytes?: number;
  maxBundleBytes?: number;
  templateContract?: RoomTemplateSceneContract;
  sceneVersion?: string;
}

export interface SceneBundleValidationStats {
  fileCount: number;
  bundleBytes: number;
  mainAssetBytes?: number;
}

export interface SceneBundleValidationResult {
  ok: boolean;
  inputPath: string;
  inputType: SceneBundleInputType | "unknown";
  manifestPath: string | null;
  issues: SceneBundleValidationIssue[];
  stats: SceneBundleValidationStats;
}

export interface SceneBundleReferenceValidationInput {
  storageKey?: string;
  publicUrl?: string;
  provider?: string;
}

const defaultMaxMainAssetBytes = 40 * 1024 * 1024;
const defaultMaxBundleBytes = 50 * 1024 * 1024;
const supportedSceneAssetExtensions = new Set([".glb", ".gltf", ".fbx"]);
const supportedPreviewExtensions = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const supportedMediaSurfaceKinds = new Set(["wall", "table", "laptop", "floating", "custom"]);
const mediaSurfaceMaxPixelSide = 8192;
const mediaSurfaceMaxTotalPixels = 33_554_432;

function issue(severity: SceneBundleValidationSeverity, path: string, code: string, message: string): SceneBundleValidationIssue {
  return { severity, path, code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidMediaSurfacePixelDimension(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= mediaSurfaceMaxPixelSide;
}

export function normalizeSceneBundleRelativePath(value: string): string | null {
  if (!isNonEmptyString(value)) return null;
  if (value.includes("\\")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  if (value.startsWith("/")) return null;
  const parts = value.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) return null;
  return parts.join("/");
}

export function validateSceneBundleReference(input: SceneBundleReferenceValidationInput): SceneBundleValidationIssue[] {
  const issues: SceneBundleValidationIssue[] = [];
  const storageKey = input.storageKey ?? "";
  const normalizedStorageKey = normalizeSceneBundleRelativePath(storageKey);
  if (!normalizedStorageKey) {
    issues.push(issue("error", "storageKey", "invalid_scene_bundle_storage_key", "storageKey must be a non-empty relative path without URL schemes, absolute roots, backslashes, or '..' segments."));
  } else if (basename(normalizedStorageKey) !== "scene.json") {
    issues.push(issue("error", "storageKey", "invalid_scene_bundle_manifest_key", "storageKey must point to a scene.json manifest."));
  }

  if (input.provider && input.provider !== "minio-default" && input.provider !== "s3-compatible") {
    issues.push(issue("error", "provider", "invalid_scene_bundle_provider", "provider must be minio-default or s3-compatible."));
  }

  if (input.publicUrl) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(input.publicUrl);
    } catch {
      issues.push(issue("error", "publicUrl", "invalid_scene_bundle_public_url", "publicUrl must be a valid HTTP(S) URL."));
    }
    if (parsed && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      issues.push(issue("error", "publicUrl", "invalid_scene_bundle_public_url", "publicUrl must use http or https."));
    }
    if (parsed && basename(parsed.pathname) !== "scene.json") {
      issues.push(issue("error", "publicUrl", "invalid_scene_bundle_manifest_url", "publicUrl must point to a scene.json manifest."));
    }
  }

  return issues;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(root: string, current = root): Promise<Array<{ path: string; sizeBytes: number }>> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: Array<{ path: string; sizeBytes: number }> = [];
  for (const entry of entries) {
    const absolutePath = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFiles(root, absolutePath));
      continue;
    }
    if (!entry.isFile()) continue;
    const info = await stat(absolutePath);
    files.push({ path: relative(root, absolutePath).split(sep).join("/"), sizeBytes: info.size });
  }
  return files;
}

interface ZipEntry {
  name: string;
  flags: number;
  checksum: number;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const signature = 0x06054b50;
  const earliestOffset = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= earliestOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === signature) {
      return offset;
    }
  }
  return -1;
}

function parseZipEntries(buffer: Buffer, maxEntries?: number): ZipEntry[] {
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new Error("invalid_zip_archive");
  }
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  let centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (maxEntries !== undefined && (entryCount > maxEntries
    || buffer.readUInt32LE(eocdOffset + 4) !== 0 || buffer.readUInt16LE(eocdOffset + 8) !== entryCount
    || centralDirectoryOffset + buffer.readUInt32LE(eocdOffset + 12) !== eocdOffset
    || eocdOffset + 22 + buffer.readUInt16LE(eocdOffset + 20) !== buffer.length)) {
    throw new Error("invalid_zip_directory");
  }
  const directoryStart = centralDirectoryOffset;
  const entries: ZipEntry[] = [];
  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(centralDirectoryOffset) !== 0x02014b50) {
      throw new Error("invalid_zip_central_directory");
    }
    const compressionMethod = buffer.readUInt16LE(centralDirectoryOffset + 10);
    const compressedSize = buffer.readUInt32LE(centralDirectoryOffset + 20);
    const uncompressedSize = buffer.readUInt32LE(centralDirectoryOffset + 24);
    const fileNameLength = buffer.readUInt16LE(centralDirectoryOffset + 28);
    const extraLength = buffer.readUInt16LE(centralDirectoryOffset + 30);
    const commentLength = buffer.readUInt16LE(centralDirectoryOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(centralDirectoryOffset + 42);
    const flags = buffer.readUInt16LE(centralDirectoryOffset + 8);
    const checksum = buffer.readUInt32LE(centralDirectoryOffset + 16);
    const name = buffer.subarray(centralDirectoryOffset + 46, centralDirectoryOffset + 46 + fileNameLength).toString("utf8");
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error("unsupported_zip64_archive");
    }
    if (maxEntries !== undefined && (localHeaderOffset + 30 > directoryStart || (flags & ~0x080e) !== 0
      || buffer.readUInt16LE(centralDirectoryOffset + 34) !== 0)) throw new Error("invalid_zip_entry");
    entries.push({ name, flags, checksum, compressionMethod, compressedSize, uncompressedSize, localHeaderOffset });
    centralDirectoryOffset += 46 + fileNameLength + extraLength + commentLength;
  }
  if (maxEntries !== undefined && centralDirectoryOffset !== eocdOffset) throw new Error("invalid_zip_directory");
  return entries;
}

function readZipEntry(buffer: Buffer, entry: ZipEntry, maxOutputLength?: number, strict = false): Buffer {
  if (buffer.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50) {
    throw new Error("invalid_zip_local_header");
  }
  const fileNameLength = buffer.readUInt16LE(entry.localHeaderOffset + 26);
  const extraLength = buffer.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + fileNameLength + extraLength;
  if (strict && (buffer.readUInt16LE(entry.localHeaderOffset + 6) !== entry.flags
    || buffer.readUInt16LE(entry.localHeaderOffset + 8) !== entry.compressionMethod
    || buffer.toString("utf8", entry.localHeaderOffset + 30, entry.localHeaderOffset + 30 + fileNameLength) !== entry.name
    || dataStart + entry.compressedSize > buffer.readUInt32LE(findEndOfCentralDirectory(buffer) + 16))) {
    throw new Error("invalid_zip_local_header");
  }
  const compressedData = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.compressionMethod === 0) {
    return compressedData;
  }
  if (entry.compressionMethod === 8) {
    return inflateRawSync(compressedData, maxOutputLength ? { maxOutputLength } : {});
  }
  throw new Error(`unsupported_zip_compression:${entry.compressionMethod}`);
}

async function validateBakedPbrAsset(repositoryPath: string, readAsset: () => Promise<Buffer>,
  hasAsset: (path: string) => boolean | Promise<boolean>): Promise<SceneBundleValidationIssue[]> {
  const extension = extname(repositoryPath).toLowerCase();
  if (extension === ".fbx") {
    return [issue("error", repositoryPath, "unsupported_baked_pbr_asset", "baked-pbr-v1 requires a .glb or .gltf asset.")];
  }

  let gltf: unknown;
  try {
    const bytes = await readAsset();
    gltf = extension === ".glb" ? parseGlbJson(bytes) : JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid glTF asset";
    return [issue("error", repositoryPath, "invalid_baked_pbr_scene_asset", `baked-pbr-v1 asset could not be inspected: ${message}`)];
  }
  if (!isRecord(gltf)) {
    return [issue("error", repositoryPath, "invalid_baked_pbr_scene_asset", "baked-pbr-v1 asset must contain a glTF JSON object.")];
  }
  return checkBakedPbrAsset(repositoryPath, gltf, hasAsset);
}

async function checkBakedPbrAsset(repositoryPath: string, gltf: Record<string, unknown>,
  hasAsset?: (path: string) => boolean | Promise<boolean>): Promise<SceneBundleValidationIssue[]> {
  const issues: SceneBundleValidationIssue[] = [];
  const scenes = Array.isArray(gltf.scenes) ? gltf.scenes : [];
  const nodes = Array.isArray(gltf.nodes) ? gltf.nodes : [];
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  const materials = Array.isArray(gltf.materials) ? gltf.materials : [];
  const textures = Array.isArray(gltf.textures) ? gltf.textures : [];
  const images = Array.isArray(gltf.images) ? gltf.images : [];
  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : [];
  const bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  const sceneIndex = Number.isSafeInteger(gltf.scene) ? Number(gltf.scene) : 0;
  const activeScene = sceneIndex >= 0 && sceneIndex < scenes.length ? scenes[sceneIndex] : null;
  if (!isRecord(activeScene) || !Array.isArray(activeScene.nodes)) {
    return [issue("error", repositoryPath, "invalid_baked_pbr_scene_asset", "baked-pbr-v1 asset must define a valid active scene.")];
  }

  const reachableMeshes = new Set<number>();
  const visitedNodes = new Set<number>();
  const pendingNodes = [...activeScene.nodes];
  while (pendingNodes.length > 0) {
    const nodeIndex = pendingNodes.pop();
    if (!Number.isSafeInteger(nodeIndex) || Number(nodeIndex) < 0 || Number(nodeIndex) >= nodes.length) {
      issues.push(issue("error", repositoryPath, "invalid_baked_pbr_scene_asset", "The active scene contains an invalid node reference."));
      continue;
    }
    const index = Number(nodeIndex);
    if (visitedNodes.has(index)) continue;
    visitedNodes.add(index);
    const node = nodes[index];
    if (!isRecord(node)) {
      issues.push(issue("error", `${repositoryPath}#/nodes/${index}`, "invalid_baked_pbr_scene_asset", "The active scene contains an invalid node."));
      continue;
    }
    if (node.mesh !== undefined) {
      if (!Number.isSafeInteger(node.mesh) || Number(node.mesh) < 0 || Number(node.mesh) >= meshes.length) {
        issues.push(issue("error", `${repositoryPath}#/nodes/${index}/mesh`, "invalid_baked_pbr_scene_asset", "The active scene contains an invalid mesh reference."));
      } else {
        reachableMeshes.add(Number(node.mesh));
      }
    }
    if (Array.isArray(node.children)) pendingNodes.push(...node.children);
  }

  let bakedPrimitiveCount = 0;
  const externalLightmapUris = new Set<string>();
  for (const meshIndex of reachableMeshes) {
    const mesh = meshes[meshIndex];
    if (!isRecord(mesh) || !Array.isArray(mesh.primitives)) {
      issues.push(issue("error", `${repositoryPath}#/meshes/${meshIndex}`, "invalid_baked_pbr_scene_asset", "The active scene contains an invalid mesh."));
      continue;
    }
    mesh.primitives.forEach((primitive, primitiveIndex) => {
      if (!isRecord(primitive)) {
        issues.push(issue("error", `${repositoryPath}#/meshes/${meshIndex}/primitives/${primitiveIndex}`, "invalid_baked_pbr_scene_asset", "The active scene contains an invalid primitive."));
        return;
      }
      if (primitive.material === undefined) return;
      if (!Number.isSafeInteger(primitive.material)
        || Number(primitive.material) < 0
        || Number(primitive.material) >= materials.length) {
        issues.push(issue("error", `${repositoryPath}#/meshes/${meshIndex}/primitives/${primitiveIndex}/material`, "invalid_baked_pbr_scene_asset", "The active scene contains an invalid material reference."));
        return;
      }
      const material = materials[Number(primitive.material)];
      if (!isRecord(material) || !isRecord(material.extras) || material.extras.vrataLightMap !== true) return;
      bakedPrimitiveCount += 1;
      const materialPath = `${repositoryPath}#/materials/${primitive.material}`;
      if (isRecord(material.extensions) && material.extensions.KHR_materials_unlit !== undefined) {
        issues.push(issue("error", materialPath, "invalid_baked_lightmap_material", "Baked materials must use a PBR material, not KHR_materials_unlit."));
      }
      const emissiveTexture = material.emissiveTexture;
      const transform = isRecord(emissiveTexture) && isRecord(emissiveTexture.extensions)
        && isRecord(emissiveTexture.extensions.KHR_texture_transform)
        ? emissiveTexture.extensions.KHR_texture_transform
        : null;
      const texCoord = transform?.texCoord ?? (isRecord(emissiveTexture) ? emissiveTexture.texCoord ?? 0 : 0);
      const textureIndex = isRecord(emissiveTexture) ? emissiveTexture.index : null;
      if (!Number.isSafeInteger(textureIndex)
        || Number(textureIndex) < 0
        || Number(textureIndex) >= textures.length
        || texCoord !== 1) {
        issues.push(issue("error", materialPath, "invalid_baked_lightmap_material", "Baked materials must provide emissiveTexture with texCoord=1."));
      }
      const accessorIndex = isRecord(primitive.attributes) ? primitive.attributes.TEXCOORD_1 : null;
      const accessor = Number.isSafeInteger(accessorIndex) && Number(accessorIndex) >= 0 && Number(accessorIndex) < accessors.length
        ? accessors[Number(accessorIndex)]
        : null;
      if (!isRecord(accessor)
        || accessor.type !== "VEC2"
        || ![5121, 5123, 5126].includes(Number(accessor.componentType))
        || !Number.isSafeInteger(accessor.bufferView)
        || Number(accessor.bufferView) < 0
        || Number(accessor.bufferView) >= bufferViews.length) {
        issues.push(issue("error", `${repositoryPath}#/meshes/${meshIndex}/primitives/${primitiveIndex}`, "missing_baked_lightmap_uv", "Every primitive using a baked material must provide TEXCOORD_1."));
      }

      if (Number.isSafeInteger(textureIndex) && Number(textureIndex) >= 0 && Number(textureIndex) < textures.length) {
        const texture = textures[Number(textureIndex)];
        const basisu = isRecord(texture) && isRecord(texture.extensions) && isRecord(texture.extensions.KHR_texture_basisu)
          ? texture.extensions.KHR_texture_basisu
          : null;
        const imageIndex = basisu?.source ?? (isRecord(texture) ? texture.source : null);
        const image = Number.isSafeInteger(imageIndex) && Number(imageIndex) >= 0 && Number(imageIndex) < images.length
          ? images[Number(imageIndex)]
          : null;
        const embedded = isRecord(image)
          && Number.isSafeInteger(image.bufferView)
          && Number(image.bufferView) >= 0
          && Number(image.bufferView) < bufferViews.length;
        const dataUri = isRecord(image) && typeof image.uri === "string" && image.uri.startsWith("data:");
        const externalUri = isRecord(image) && typeof image.uri === "string" && !dataUri
          ? normalizeSceneBundleRelativePath(image.uri)
          : null;
        if (externalUri) externalLightmapUris.add(externalUri);
        if (!embedded && !dataUri && !externalUri) {
          issues.push(issue("error", materialPath, "invalid_baked_lightmap_material", "The baked emissive texture must reference an embedded or safe relative image."));
        }
      }
    });
  }
  for (const uri of externalLightmapUris) {
    if (!hasAsset || !await hasAsset(uri)) {
      issues.push(issue("error", `${repositoryPath}:${uri}`, "missing_baked_lightmap_image", "The baked emissive texture references a missing image."));
    }
  }
  if (bakedPrimitiveCount === 0) {
    issues.push(issue("error", repositoryPath, "missing_baked_lightmaps", "baked-pbr-v1 requires at least one primitive using a material with extras.vrataLightMap=true."));
  }
  return issues;
}

export async function extractSceneBundleZipToTemp(zipPath: string): Promise<{ root: string; files: string[] }> {
  const buffer = await readFile(zipPath);
  const entries = parseZipEntries(buffer);
  const root = await mkdtemp(join(tmpdir(), "vrata-scene-bundle-zip-"));
  const files: string[] = [];
  try {
    for (const entry of entries) {
      if (entry.name.endsWith("/")) continue;
      const normalizedPath = normalizeSceneBundleRelativePath(entry.name);
      if (!normalizedPath) {
        throw new Error(`unsafe_zip_entry:${entry.name}`);
      }
      const content = readZipEntry(buffer, entry);
      if (content.byteLength !== entry.uncompressedSize) {
        throw new Error(`invalid_zip_entry_size:${entry.name}`);
      }
      const absolutePath = join(root, normalizedPath);
      await mkdir(dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, content);
      files.push(normalizedPath);
    }
    return { root, files };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

const sceneAudioFiles = (manifest: Record<string, unknown>) =>
  new Map(isSceneEffects(manifest.sceneEffects)
    ? manifest.sceneEffects.flatMap(effect => effect.audio ? [[effect.audio.path, effect.audio.sha256] as const] : [])
    : []);
const validSceneAudio = (bytes: Buffer, expected: string) => isSceneAudioWav(bytes) &&
  createHash("sha256").update(bytes).digest("hex") === expected;

/** Approved delivery: model, manifest and only the bounded sounds declared in the manifest. */
export function unpackPersonalScene(zip: Buffer): { manifest: Buffer; model: Buffer; audio: Map<SceneAudioPath, Buffer> } {
  if (zip.byteLength > defaultMaxBundleBytes) throw new Error("private_scene_archive_size");
  const entries = parseZipEntries(zip);
  if (entries.length < 2 || entries.length > 6 || !["scene.json", "scene.glb"].every(path => entries.some(entry => entry.name === path))) {
    throw new Error("private_scene_expected_files");
  }
  const read = (path: string, limit: number) => {
    const entry = entries.find(entry => entry.name === path)!;
    if (entry.uncompressedSize < 1 || entry.uncompressedSize > limit) throw new Error("private_scene_file_size");
    const content = readZipEntry(zip, entry, entry.uncompressedSize);
    if (content.length !== entry.uncompressedSize) throw new Error("private_scene_file_size");
    return content;
  };
  const manifest = read("scene.json", 1024 * 1024);
  const meta: unknown = JSON.parse(manifest.toString("utf8"));
  if (!isRecord(meta) || meta.glbPath !== "scene.glb" || (meta.materialOverrides !== undefined &&
      (!Array.isArray(meta.materialOverrides) || meta.materialOverrides.some(value => !isRecord(value) || value.mapPath !== undefined)))) {
    throw new Error("private_scene_must_be_self_contained");
  }
  if (meta.sceneEffects !== undefined && !isSceneEffects(meta.sceneEffects)) throw new Error("invalid_scene_effects");
  const expectedAudio = sceneAudioFiles(meta);
  if (entries.length !== 2 + expectedAudio.size || ![...expectedAudio.keys()].every(path => entries.some(entry => entry.name === path))) {
    throw new Error("private_scene_expected_files");
  }
  const audio = new Map<SceneAudioPath, Buffer>();
  for (const [path, hash] of expectedAudio) {
    const bytes = read(path, SCENE_AUDIO_MAX_BYTES);
    if (!validSceneAudio(bytes, hash)) throw new Error("invalid_scene_audio");
    audio.set(path, bytes);
  }
  const model = read("scene.glb", defaultMaxMainAssetBytes);
  const glb = meta.sceneResources === undefined ? parseGlbJson(model) : checkSceneGlb(meta, model).json;
  if (!isRecord(glb) || ![glb.buffers, glb.images].every(list => list === undefined ||
      Array.isArray(list) && list.every(entry => isRecord(entry) && entry.uri === undefined))) {
    throw new Error("private_scene_must_be_self_contained");
  }
  return { manifest, model, audio };
}

function pushRequiredStringIssue(issues: SceneBundleValidationIssue[], manifest: Record<string, unknown>, key: string): string | null {
  const value = manifest[key];
  if (!isNonEmptyString(value)) {
    issues.push(issue("error", `scene.json#/${key}`, `invalid_scene_bundle_${key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`, `${key} must be a non-empty string.`));
    return null;
  }
  return value;
}

function validatePosition(issues: SceneBundleValidationIssue[], value: unknown, path: string): boolean {
  if (!isRecord(value)) {
    issues.push(issue("error", path, "invalid_scene_bundle_position", "position must be an object with finite x, y, and z numbers."));
    return false;
  }
  const invalidAxes = ["x", "y", "z"].filter((axis) => !isFiniteNumber(value[axis]));
  for (const axis of invalidAxes) {
    issues.push(issue("error", `${path}/${axis}`, "invalid_scene_bundle_position", `${axis} must be a finite number.`));
  }
  return invalidAxes.length === 0;
}

function validateManifestShape(input: unknown, issues: SceneBundleValidationIssue[], templateSurfaces = false): { glbPath: string | null; preview: string | null; materialMapPaths: string[] } {
  if (!isRecord(input)) {
    issues.push(issue("error", "scene.json", "invalid_scene_bundle_manifest", "scene.json must contain a JSON object."));
    return { glbPath: null, preview: null, materialMapPaths: [] };
  }

  if (input.schemaVersion !== 1) {
    issues.push(issue("error", "scene.json#/schemaVersion", "unsupported_scene_bundle_schema", "schemaVersion must equal 1."));
  }

  const sceneId = pushRequiredStringIssue(issues, input, "sceneId");
  if (sceneId && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sceneId)) {
    issues.push(issue("error", "scene.json#/sceneId", "invalid_scene_bundle_scene_id", "sceneId must be a lower-kebab identifier."));
  }
  pushRequiredStringIssue(issues, input, "label");
  const source = pushRequiredStringIssue(issues, input, "source");
  if (source && (/^[/\\]/.test(source) || /^[a-z]:[\\/]/i.test(source))) {
    issues.push(issue("error", "scene.json#/source", "unsafe_scene_bundle_source", "source must not be a local absolute path."));
  }

  const glbPath = pushRequiredStringIssue(issues, input, "glbPath");
  const normalizedGlbPath = glbPath ? normalizeSceneBundleRelativePath(glbPath) : null;
  if (glbPath && !normalizedGlbPath) {
    issues.push(issue("error", "scene.json#/glbPath", "unsafe_scene_bundle_asset_path", "glbPath must be a relative bundle path without URL schemes, absolute roots, backslashes, or '..' segments."));
  } else if (normalizedGlbPath && !supportedSceneAssetExtensions.has(extname(normalizedGlbPath).toLowerCase())) {
    issues.push(issue("error", "scene.json#/glbPath", "unsupported_scene_bundle_asset_extension", "glbPath must point to .glb, .gltf, or legacy .fbx."));
  } else if (normalizedGlbPath && extname(normalizedGlbPath).toLowerCase() !== ".glb") {
    issues.push(issue("warning", "scene.json#/glbPath", "non_glb_scene_asset", "Production scene bundles should use .glb; .gltf/.fbx remain runtime-compatible legacy formats."));
  }

  if (!Array.isArray(input.spawnPoints) || input.spawnPoints.length === 0) {
    issues.push(issue("error", "scene.json#/spawnPoints", "invalid_scene_bundle_spawn_points", "spawnPoints must be a non-empty array."));
  } else {
    input.spawnPoints.forEach((spawnPoint, index) => {
      const path = `scene.json#/spawnPoints/${index}`;
      if (!isRecord(spawnPoint)) {
        issues.push(issue("error", path, "invalid_scene_bundle_spawn_point", "spawn point must be an object."));
        return;
      }
      if (!isNonEmptyString(spawnPoint.id)) {
        issues.push(issue("error", `${path}/id`, "invalid_scene_bundle_spawn_id", "spawn point id must be a non-empty string."));
      }
      validatePosition(issues, spawnPoint.position, `${path}/position`);
      if (spawnPoint.yaw !== undefined && !isFiniteNumber(spawnPoint.yaw)) {
        issues.push(issue("error", `${path}/yaw`, "invalid_scene_bundle_spawn_yaw", "spawn point yaw must be a finite number when provided."));
      }
    });
    const firstSpawn = input.spawnPoints[0];
    if (isRecord(firstSpawn) && firstSpawn.id !== "main") {
      issues.push(issue("warning", "scene.json#/spawnPoints/0/id", "non_main_first_spawn_point", "The first spawn point should be id=main for product scenes."));
    }
  }

  if (input.renderMode !== undefined && input.renderMode !== "default" && input.renderMode !== "clean") {
    issues.push(issue("error", "scene.json#/renderMode", "invalid_scene_bundle_render_mode", "renderMode must be default or clean."));
  }
  if (input.sceneResources !== undefined && (!isSceneResources(input.sceneResources) || !normalizedGlbPath?.endsWith(".glb"))) {
    issues.push(issue("error", "scene.json#/sceneResources", "invalid_scene_resources", "Resources must declare named GLB nodes, actions and property units."));
  }
  if (input.sceneEffects !== undefined && (!isSceneEffects(input.sceneEffects) || !String(input.glbPath).endsWith(".glb"))) {
    issues.push(issue("error", "scene.json#/sceneEffects", "invalid_scene_effects", "Effects must bind named assets in the bundle GLB."));
  }
  if (input.renderProfile !== undefined && input.renderProfile !== "neutral-pbr" && input.renderProfile !== "baked-pbr-v1") {
    issues.push(issue("error", "scene.json#/renderProfile", "invalid_scene_bundle_render_profile", "renderProfile must be neutral-pbr or baked-pbr-v1 when provided."));
  }

  if (input.bounds !== undefined) {
    if (!isRecord(input.bounds)) {
      issues.push(issue("error", "scene.json#/bounds", "invalid_scene_bundle_bounds", "bounds must be an object with positive width, height, and depth numbers."));
    } else {
      for (const axis of ["width", "height", "depth"]) {
        if (!isFiniteNumber(input.bounds[axis]) || input.bounds[axis] <= 0) {
          issues.push(issue("error", `scene.json#/bounds/${axis}`, "invalid_scene_bundle_bounds", `${axis} must be a positive finite number.`));
        }
      }
    }
  }

  let preview: string | null = null;
  if (input.preview !== undefined) {
    if (!isNonEmptyString(input.preview)) {
      issues.push(issue("error", "scene.json#/preview", "invalid_scene_bundle_preview", "preview must be a non-empty relative path when provided."));
    } else {
      preview = normalizeSceneBundleRelativePath(input.preview);
      if (!preview) {
        issues.push(issue("error", "scene.json#/preview", "unsafe_scene_bundle_preview_path", "preview must be a relative bundle path without URL schemes, absolute roots, backslashes, or '..' segments."));
      } else if (!supportedPreviewExtensions.has(extname(preview).toLowerCase())) {
        issues.push(issue("error", "scene.json#/preview", "unsupported_scene_bundle_preview_extension", "preview must point to .jpg, .jpeg, .png, or .webp."));
      }
    }
  }

  const materialMapPaths: string[] = [];
  if (input.materialOverrides !== undefined) {
    if (!Array.isArray(input.materialOverrides)) {
      issues.push(issue("error", "scene.json#/materialOverrides", "invalid_scene_bundle_material_overrides", "materialOverrides must be an array when provided."));
    } else {
      input.materialOverrides.forEach((entry, index) => {
        const path = `scene.json#/materialOverrides/${index}`;
        if (!isRecord(entry)) {
          issues.push(issue("error", path, "invalid_scene_bundle_material_override", "material override must be an object."));
          return;
        }
        if (!isNonEmptyString(entry.match)) {
          issues.push(issue("error", `${path}/match`, "invalid_scene_bundle_material_override_match", "material override match must be a non-empty string."));
        }
        if (entry.mapPath !== undefined) {
          if (!isNonEmptyString(entry.mapPath)) {
            issues.push(issue("error", `${path}/mapPath`, "invalid_scene_bundle_material_override_map", "mapPath must be a non-empty relative path when provided."));
          } else {
            const normalizedMapPath = normalizeSceneBundleRelativePath(entry.mapPath);
            if (!normalizedMapPath) {
              issues.push(issue("error", `${path}/mapPath`, "unsafe_scene_bundle_material_map_path", "mapPath must be a relative bundle path without URL schemes, absolute roots, backslashes, or '..' segments."));
            } else {
              materialMapPaths.push(normalizedMapPath);
            }
          }
        }
      });
    }
  }

  if (input.anchors !== undefined) {
    if (!isRecord(input.anchors)) {
      issues.push(issue("error", "scene.json#/anchors", "invalid_scene_bundle_anchors", "anchors must be an object when provided."));
    } else {
      if (input.anchors.teleportFloorY !== undefined && !isFiniteNumber(input.anchors.teleportFloorY)) {
        issues.push(issue("error", "scene.json#/anchors/teleportFloorY", "invalid_scene_bundle_teleport_floor_y", "teleportFloorY must be a finite number."));
      }
      const areas = input.anchors.floorAreas;
      if (areas !== undefined && !isSceneFloorAreas(areas)) {
        issues.push(issue("error", "scene.json#/anchors/floorAreas", "invalid_scene_bundle_floor_areas", "Provide finite walkable rectangles, with both ends of each link on a walkable floor."));
      }
      if (input.anchors.floorLinks !== undefined && (!isSceneFloorAreas(areas) || !isSceneFloorLinks(input.anchors.floorLinks, areas))) {
        issues.push(issue("error", "scene.json#/anchors/floorLinks", "invalid_scene_bundle_floor_links", "Each link needs a source floor, an unambiguous model node and a walkable destination."));
      }
      if (input.anchors.seatAnchors !== undefined) {
        if (!Array.isArray(input.anchors.seatAnchors)) {
          issues.push(issue("error", "scene.json#/anchors/seatAnchors", "invalid_scene_bundle_seat_anchors", "seatAnchors must be an array when provided."));
        } else {
          const seatIds = new Set<string>();
          input.anchors.seatAnchors.forEach((seatAnchor, index) => {
            const path = `scene.json#/anchors/seatAnchors/${index}`;
            if (!isRecord(seatAnchor)) {
              issues.push(issue("error", path, "invalid_scene_bundle_seat_anchor", "seat anchor must be an object."));
              return;
            }
            if (!isNonEmptyString(seatAnchor.id)) {
              issues.push(issue("error", `${path}/id`, "invalid_scene_bundle_seat_anchor_id", "seat anchor id must be a non-empty string."));
            } else if (seatIds.has(seatAnchor.id)) {
              issues.push(issue("error", `${path}/id`, "duplicate_scene_bundle_seat_anchor_id", `seat anchor id=${seatAnchor.id} must be unique.`));
            } else {
              seatIds.add(seatAnchor.id);
            }
            validatePosition(issues, seatAnchor.position, `${path}/position`);
            if (seatAnchor.exit !== undefined) validatePosition(issues, seatAnchor.exit, `${path}/exit`);
            if (isSceneFloorAreas(areas) && (!isFloorPoint(seatAnchor.exit) || !isFloorPoint(seatAnchor.position)
              || Math.abs(seatAnchor.position.y - seatAnchor.exit.y) >= 0.01 || !isWalkablePoint(areas, seatAnchor.exit))) {
              issues.push(issue("error", `${path}/exit`, "invalid_scene_bundle_floor_seat_exit", "Provide a walkable exit on the chair's floor."));
            }
            if (seatAnchor.eyeHeight !== undefined && (!isFiniteNumber(seatAnchor.eyeHeight) || seatAnchor.eyeHeight <= 0)) {
              issues.push(issue("error", `${path}/eyeHeight`, "invalid_scene_bundle_seat_eye_height", "eyeHeight above the cushion must be positive."));
            }
            if (!isFiniteNumber(seatAnchor.yaw)) {
              issues.push(issue("error", `${path}/yaw`, "invalid_scene_bundle_seat_anchor_yaw", "yaw must be a finite number."));
            }
            if (!isFiniteNumber(seatAnchor.seatHeight)) {
              issues.push(issue("error", `${path}/seatHeight`, "invalid_scene_bundle_seat_anchor_height", "seatHeight must be a finite number."));
            }
            if (seatAnchor.radius !== undefined && (!isFiniteNumber(seatAnchor.radius) || seatAnchor.radius <= 0)) {
              issues.push(issue("error", `${path}/radius`, "invalid_scene_bundle_seat_anchor_radius", "radius must be a positive finite number."));
            }
          });
        }
      }
    }
  }

  if (input.mediaSurfaces !== undefined) {
    if (!Array.isArray(input.mediaSurfaces)) {
      issues.push(issue("error", "scene.json#/mediaSurfaces", "invalid_scene_bundle_media_surfaces", "mediaSurfaces must be an array when provided."));
    } else if (input.mediaSurfaces.length === 0) {
      issues.push(issue("error", "scene.json#/mediaSurfaces", "invalid_scene_bundle_media_surfaces_empty", "mediaSurfaces must not be empty when provided."));
    } else {
      const surfaceIds = new Set<string>();
      let debugMainCount = 0;
      let f3SurfaceCount = 0;
      let legacySurfaceCount = 0;
      input.mediaSurfaces.forEach((surface, index) => {
        const path = `scene.json#/mediaSurfaces/${index}`;
        if (!isRecord(surface)) {
          issues.push(issue("error", path, "invalid_scene_bundle_media_surface", "media surface must be an object."));
          return;
        }
        if (!isNonEmptyString(surface.surfaceId)) {
          issues.push(issue("error", `${path}/surfaceId`, "invalid_scene_bundle_media_surface_id", "surfaceId must be a non-empty string."));
        } else if (surfaceIds.has(surface.surfaceId)) {
          issues.push(issue("error", `${path}/surfaceId`, "duplicate_scene_bundle_media_surface_id", `surfaceId=${surface.surfaceId} must be unique.`));
        } else {
          surfaceIds.add(surface.surfaceId);
        }
        if (surface.surfaceId === "debug-main") {
          debugMainCount += 1;
        }
        for (const dimension of ["widthM", "heightM"]) {
          if (!isFiniteNumber(surface[dimension]) || surface[dimension] <= 0) {
            issues.push(issue("error", `${path}/${dimension}`, "invalid_scene_bundle_media_surface_dimensions", `${dimension} must be a positive finite number.`));
          }
        }
        const isF3 = surface.representation !== undefined
          || surface.position !== undefined
          || surface.pixelDimensions !== undefined
          || surface.frontFace !== undefined
          || surface.input !== undefined;
        if (isF3) {
          f3SurfaceCount += 1;
          if (surface.representation !== "platform-runtime-plane") {
            issues.push(issue("error", `${path}/representation`, "invalid_scene_bundle_media_surface_representation", "representation must equal platform-runtime-plane."));
          }
          if (!isRecord(surface.position)) {
            issues.push(issue("error", `${path}/position`, "invalid_scene_bundle_media_surface_position", "position must be an object with finite x, y, and z numbers."));
          } else {
            for (const axis of ["x", "y", "z"]) {
              if (!isFiniteNumber(surface.position[axis])) {
                issues.push(issue("error", `${path}/position/${axis}`, "invalid_scene_bundle_media_surface_position", `${axis} must be a finite number.`));
              }
            }
          }
          if (!isFiniteNumber(surface.yaw)) {
            issues.push(issue("error", `${path}/yaw`, "invalid_scene_bundle_media_surface_yaw", "yaw must be a finite number."));
          }
          if (!isRecord(surface.pixelDimensions)) {
            issues.push(issue("error", `${path}/pixelDimensions`, "invalid_scene_bundle_media_surface_pixel_dimensions", `pixelDimensions must contain positive safe integers no greater than ${mediaSurfaceMaxPixelSide}.`));
          } else {
            for (const dimension of ["width", "height"]) {
              if (!isValidMediaSurfacePixelDimension(surface.pixelDimensions[dimension])) {
                issues.push(issue("error", `${path}/pixelDimensions/${dimension}`, "invalid_scene_bundle_media_surface_pixel_dimensions", `${dimension} must be a positive safe integer no greater than ${mediaSurfaceMaxPixelSide}.`));
              }
            }
            if (isValidMediaSurfacePixelDimension(surface.pixelDimensions.width)
              && isValidMediaSurfacePixelDimension(surface.pixelDimensions.height)
              && surface.pixelDimensions.width * surface.pixelDimensions.height > mediaSurfaceMaxTotalPixels) {
              issues.push(issue("error", `${path}/pixelDimensions`, "invalid_scene_bundle_media_surface_pixel_dimensions", `pixel dimensions must not exceed ${mediaSurfaceMaxTotalPixels} total pixels.`));
            }
          }
          if (surface.frontFace !== "local-positive-z") {
            issues.push(issue("error", `${path}/frontFace`, "invalid_scene_bundle_media_surface_front_face", "frontFace must equal local-positive-z."));
          }
          if (!isRecord(surface.input)) {
            issues.push(issue("error", `${path}/input`, "invalid_scene_bundle_media_surface_input", "input must contain enabled and maxDistanceM."));
          } else {
            if (typeof surface.input.enabled !== "boolean") {
              issues.push(issue("error", `${path}/input/enabled`, "invalid_scene_bundle_media_surface_input_enabled", "enabled must be a boolean."));
            }
            if (!isFiniteNumber(surface.input.maxDistanceM) || surface.input.maxDistanceM <= 0) {
              issues.push(issue("error", `${path}/input/maxDistanceM`, "invalid_scene_bundle_media_surface_input_max_distance_m", "maxDistanceM must be a positive finite number."));
            }
          }
        } else {
          legacySurfaceCount += 1;
          if (surface.label !== undefined && !isNonEmptyString(surface.label)) {
            issues.push(issue("error", `${path}/label`, "invalid_scene_bundle_media_surface_label", "label must be a non-empty string."));
          }
          if (surface.kind !== undefined && (typeof surface.kind !== "string" || !supportedMediaSurfaceKinds.has(surface.kind))) {
            issues.push(issue("error", `${path}/kind`, "invalid_scene_bundle_media_surface_kind", "kind must be wall, table, laptop, floating, or custom."));
          }
          const validWidthPx = surface.widthPx === undefined || isValidMediaSurfacePixelDimension(surface.widthPx);
          const validHeightPx = surface.heightPx === undefined || isValidMediaSurfacePixelDimension(surface.heightPx);
          if (!validWidthPx) {
            issues.push(issue("error", `${path}/widthPx`, "invalid_scene_bundle_media_surface_pixel_dimensions", `widthPx must be a positive safe integer no greater than ${mediaSurfaceMaxPixelSide}.`));
          }
          if (!validHeightPx) {
            issues.push(issue("error", `${path}/heightPx`, "invalid_scene_bundle_media_surface_pixel_dimensions", `heightPx must be a positive safe integer no greater than ${mediaSurfaceMaxPixelSide}.`));
          }
          if (validWidthPx && validHeightPx && typeof surface.widthPx === "number" && typeof surface.heightPx === "number"
            && surface.widthPx * surface.heightPx > mediaSurfaceMaxTotalPixels) {
            issues.push(issue("error", path, "invalid_scene_bundle_media_surface_pixel_dimensions", `pixel dimensions must not exceed ${mediaSurfaceMaxTotalPixels} total pixels.`));
          }
          if (!isRecord(surface.transform)) {
            issues.push(issue("error", `${path}/transform`, "invalid_scene_bundle_media_surface_transform", "transform must contain finite x, y, and z numbers."));
          } else {
            for (const axis of ["x", "y", "z"]) {
              if (!isFiniteNumber(surface.transform[axis])) {
                issues.push(issue("error", `${path}/transform/${axis}`, "invalid_scene_bundle_media_surface_transform", `${axis} must be a finite number.`));
              }
            }
            for (const axis of ["yaw", "pitch", "roll"]) {
              if (surface.transform[axis] !== undefined && !isFiniteNumber(surface.transform[axis])) {
                issues.push(issue("error", `${path}/transform/${axis}`, "invalid_scene_bundle_media_surface_transform", `${axis} must be a finite number when provided.`));
              }
            }
          }
          if (surface.visible !== undefined && typeof surface.visible !== "boolean") {
            issues.push(issue("error", `${path}/visible`, "invalid_scene_bundle_media_surface_visibility", "visible must be a boolean when provided."));
          }
          if (surface.allowedObjectTypes !== undefined) {
            if (!Array.isArray(surface.allowedObjectTypes)) {
              issues.push(issue("error", `${path}/allowedObjectTypes`, "invalid_scene_bundle_media_surface_allowed_object_types", "allowedObjectTypes must be an array when provided."));
            } else {
              surface.allowedObjectTypes.forEach((objectType, objectTypeIndex) => {
                if (!isNonEmptyString(objectType)) {
                  issues.push(issue("error", `${path}/allowedObjectTypes/${objectTypeIndex}`, "invalid_scene_bundle_media_surface_allowed_object_type", "allowedObjectTypes entries must be non-empty strings."));
                }
              });
            }
          }
        }
      });
      if (f3SurfaceCount > 0 && legacySurfaceCount > 0) {
        issues.push(issue("error", "scene.json#/mediaSurfaces", "invalid_scene_bundle_media_surfaces_mixed_formats", "mediaSurfaces must use either the F3 form or the deprecated legacy v1 form, not both."));
      } else if (f3SurfaceCount > 0 && !templateSurfaces && debugMainCount !== 1) {
        issues.push(issue("error", "scene.json#/mediaSurfaces", "invalid_scene_bundle_media_surfaces_debug_main_count", `mediaSurfaces must contain exactly one surfaceId=debug-main; received ${debugMainCount}.`));
      }
    }
  }

  return { glbPath: normalizedGlbPath, preview, materialMapPaths };
}

function roomScenePath(path: string): boolean {
  return path.length <= 240 && path.split("/").length <= 8 && normalizeSceneBundleRelativePath(path) !== null
    && path.split("/").every(part => /^[a-z0-9._-]+$/i.test(part));
}

function readRoomSceneZip(zip: Buffer, custom: boolean, selectedPath?: string): Map<string, Buffer> {
  const entries = parseZipEntries(zip, custom ? 6 : 64);
  const declaredBytes = entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
  if (zip.length > defaultMaxBundleBytes || declaredBytes > defaultMaxBundleBytes) throw new Error("scene_bundle_too_large");
  const names = new Set<string>();
  const files = new Map<string, Buffer>();
  for (const entry of entries) {
    const directory = entry.name.endsWith("/");
    const path = directory ? entry.name.slice(0, -1) : entry.name;
    if (!roomScenePath(path) || names.has(path)) throw new Error("invalid_scene_bundle_path");
    names.add(path);
    if (directory) {
      if (custom || entry.uncompressedSize !== 0) throw new Error("invalid_zip_directory_entry");
      continue;
    }
    const limit = path === "scene.json" ? 1024 * 1024 : defaultMaxMainAssetBytes;
    if (entry.uncompressedSize < 1 || entry.uncompressedSize > limit) throw new Error("scene_asset_too_large");
    if (selectedPath !== undefined && path !== selectedPath) continue;
    const bytes = readZipEntry(zip, entry, entry.uncompressedSize, true);
    if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.checksum) throw new Error("invalid_zip_entry_checksum");
    files.set(path, bytes);
  }
  return files;
}

export function readRoomSceneFile(zip: Buffer, path: string): Buffer | undefined {
  return readRoomSceneZip(zip, false, path).get(path);
}

export function catalogSceneModelPath(manifest: unknown): string | null {
  const issues: SceneBundleValidationIssue[] = [];
  const { glbPath } = validateManifestShape(manifest, issues);
  return issues.some(entry => entry.severity === "error") ? null : glbPath;
}

export async function isCatalogSceneModel(path: string, bytes: Buffer,
  readResource: (uri: string) => Promise<Uint8Array>, manifest?: unknown): Promise<boolean> {
  try {
    const extension = extname(path).toLowerCase();
    if (extension === ".fbx") {
      const header = bytes.subarray(0, 64).toString("ascii");
      return header.startsWith("Kaydara FBX Binary  \0\x1a\0") || /^;\s*FBX\s+[\d.]+\s+project file/i.test(header);
    }
    const format = extension === ".glb" ? "glb" : "gltf";
    if (format === "glb") checkSceneGlb(manifest ?? {}, bytes);
    const result = await validateBytes(bytes, { format, externalResourceFunction: async uri => {
      const resource = await readResource(uri);
      // The validator reads the entire backing buffer for external resources.
      return resource.byteOffset === 0 && resource.byteLength === resource.buffer.byteLength
        ? resource : Uint8Array.from(resource);
    } });
    return result.issues.numErrors === 0;
  } catch {
    return false;
  }
}

/** Untrusted room uploads reuse the scene manifest and baked GLB checks without extracting to disk. */
export async function inspectRoomSceneZip(zip: Buffer, custom: boolean,
  validateImage: (path: string, bytes: Buffer) => Promise<void>, templateSurfaces = false): Promise<SceneBundleValidationIssue[]> {
  const issues: SceneBundleValidationIssue[] = [];
  try {
    const files = readRoomSceneZip(zip, custom);
    const manifestBytes = files.get("scene.json");
    if (!manifestBytes) throw new Error("missing_scene_json");
    const manifest: unknown = JSON.parse(manifestBytes.toString("utf8"));
    const { glbPath, preview, materialMapPaths } = validateManifestShape(manifest, issues, templateSurfaces);
    if (issues.some(entry => entry.severity === "error") || !isRecord(manifest)) return issues;
    parseSceneBundleManifest(manifest, templateSurfaces);
    if (!glbPath || extname(glbPath) !== ".glb") throw new Error("room_scene_requires_glb");
    if (custom && (glbPath !== "scene.glb" || preview || materialMapPaths.length > 0)) {
      throw new Error("private_scene_must_be_self_contained");
    }
    const images = preview ? [preview, ...materialMapPaths] : materialMapPaths;
    const audio = sceneAudioFiles(manifest);
    const expected = new Set(["scene.json", glbPath, ...images, ...audio.keys()]);
    if (files.size !== expected.size || [...expected].some(path => !files.has(path))) throw new Error("unexpected_or_missing_scene_file");
    if (images.some(path => !supportedPreviewExtensions.has(extname(path).toLowerCase()))) throw new Error("unsupported_scene_image");
    for (const path of new Set(images)) await validateImage(path, files.get(path)!);
    for (const [path, hash] of audio) {
      const bytes = files.get(path)!;
      if (bytes.length > SCENE_AUDIO_MAX_BYTES || !validSceneAudio(bytes, hash)) throw new Error("invalid_scene_audio");
    }
    const model = files.get(glbPath)!;
    const { json: gltf } = checkSceneGlb(manifest, model);
    if (!isRecord(gltf) || !isRecord(gltf.asset) || gltf.asset.version !== "2.0") throw new Error("invalid_scene_bundle_glb");
    // The browser must not fetch buffers or textures outside the archive.
    if (![gltf.buffers, gltf.images].every(list => list === undefined ||
        Array.isArray(list) && list.every(entry => isRecord(entry) && entry.uri === undefined))) {
      throw new Error("room_scene_requires_embedded_glb_resources");
    }
    const validation = await validateBytes(model, { format: "glb" });
    if (validation.issues.numErrors > 0) throw new Error("invalid_room_scene_gltf");
    if (manifest.renderProfile === "baked-pbr-v1") {
      issues.push(...await checkBakedPbrAsset(glbPath, gltf));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.split(":", 1)[0]! : "";
    const code = /^[a-z][a-z0-9_]{2,80}$/.test(message) ? message : "invalid_scene_bundle_zip";
    issues.push(issue("error", "scene.json", code, "Invalid room scene package."));
  }
  return issues;
}

export async function validateSceneBundlePath(inputPath: string, options: SceneBundleValidationOptions = {}): Promise<SceneBundleValidationResult> {
  const issues: SceneBundleValidationIssue[] = [];
  const resolvedInputPath = resolve(inputPath);
  let inputType: SceneBundleInputType | "unknown" = "unknown";
  let bundleRoot = resolvedInputPath;
  let manifestPath = join(resolvedInputPath, "scene.json");

  try {
    const inputInfo = await stat(resolvedInputPath);
    if (inputInfo.isDirectory()) {
      inputType = "directory";
    } else if (inputInfo.isFile() && basename(resolvedInputPath) === "scene.json") {
      inputType = "manifest-file";
      bundleRoot = dirname(resolvedInputPath);
      manifestPath = resolvedInputPath;
    } else if (inputInfo.isFile() && extname(resolvedInputPath).toLowerCase() === ".zip") {
      inputType = "zip";
    } else {
      issues.push(issue("error", inputPath, "unsupported_scene_bundle_input", "Input must be a scene bundle directory, a scene.json file, or a .zip archive."));
    }
  } catch {
    issues.push(issue("error", inputPath, "scene_bundle_input_not_found", "Input path does not exist."));
  }

  if (issues.some((entry) => entry.severity === "error")) {
    return {
      ok: false,
      inputPath,
      inputType,
      manifestPath: null,
      issues,
      stats: { fileCount: 0, bundleBytes: 0 }
    };
  }

  if (inputType === "zip") {
    let extracted: { root: string; files: string[] } | null = null;
    try {
      extracted = await extractSceneBundleZipToTemp(resolvedInputPath);
      const rootManifestExists = extracted.files.includes("scene.json");
      const sceneJsonFiles = extracted.files.filter((filePath) => basename(filePath) === "scene.json");
      if (!rootManifestExists && sceneJsonFiles.length > 1) {
        return {
          ok: false,
          inputPath,
          inputType: "zip",
          manifestPath: null,
          issues: [issue("error", inputPath, "multiple_scene_json_files", "Zip archives must contain scene.json at the archive root or exactly one scene.json file.")],
          stats: { fileCount: extracted.files.length, bundleBytes: extracted.files.reduce((total) => total, 0) }
        };
      }
      const nestedManifestPath = rootManifestExists ? extracted.root : join(extracted.root, sceneJsonFiles[0] ?? "scene.json");
      const result = await validateSceneBundlePath(nestedManifestPath, options);
      const relativeManifestPath = result.manifestPath ? relative(extracted.root, result.manifestPath).split(sep).join("/") : null;
      return {
        ...result,
        inputPath,
        inputType: "zip",
        manifestPath: relativeManifestPath ? `${inputPath}!/${relativeManifestPath}` : null
      };
    } catch (error) {
      return {
        ok: false,
        inputPath,
        inputType: "zip",
        manifestPath: null,
        issues: [issue("error", inputPath, "invalid_scene_bundle_zip", error instanceof Error ? error.message : "Zip archive could not be read.")],
        stats: { fileCount: 0, bundleBytes: 0 }
      };
    } finally {
      if (extracted) {
        await rm(extracted.root, { recursive: true, force: true });
      }
    }
  }

  const files = await listFiles(bundleRoot);
  const stats: SceneBundleValidationStats = {
    fileCount: files.length,
    bundleBytes: files.reduce((total, file) => total + file.sizeBytes, 0)
  };
  if (stats.bundleBytes > (options.maxBundleBytes ?? defaultMaxBundleBytes)) {
    issues.push(issue("error", bundleRoot, "scene_bundle_too_large", `Bundle is ${stats.bundleBytes} bytes, over the ${options.maxBundleBytes ?? defaultMaxBundleBytes} byte limit.`));
  }

  if (!await exists(manifestPath)) {
    issues.push(issue("error", "scene.json", "missing_scene_json", "Bundle must contain scene.json at its root."));
    return { ok: false, inputPath, inputType, manifestPath, issues, stats };
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid JSON";
    issues.push(issue("error", "scene.json", "invalid_scene_json", `scene.json must be valid JSON: ${message}`));
    return { ok: false, inputPath, inputType, manifestPath, issues, stats };
  }

  const references = validateManifestShape(manifest, issues);
  if (options.templateContract) {
    const inferredSceneVersion = options.sceneVersion ?? (/^\d+\.\d+\.\d+$/.test(basename(bundleRoot)) ? basename(bundleRoot) : null);
    if (!inferredSceneVersion) {
      issues.push(issue("error", "scene.json", "template_scene_version_required", "Template pair validation requires sceneVersion or a semantic-version bundle directory."));
    } else {
      issues.push(...validateTemplateScenePair(manifest, options.templateContract, inferredSceneVersion));
    }
  }
  const pathsToCheck = [
    references.glbPath ? { path: references.glbPath, code: "missing_scene_asset", message: "glbPath points to a missing scene asset." } : null,
    references.preview ? { path: references.preview, code: "missing_scene_preview", message: "preview points to a missing file." } : null,
    ...references.materialMapPaths.map((mapPath) => ({ path: mapPath, code: "missing_scene_material_map", message: "material override mapPath points to a missing file." }))
  ].filter((entry): entry is { path: string; code: string; message: string } => Boolean(entry));

  for (const reference of pathsToCheck) {
    const absolutePath = join(bundleRoot, reference.path);
    if (!absolutePath.startsWith(`${bundleRoot}${sep}`) && absolutePath !== bundleRoot) {
      issues.push(issue("error", reference.path, "unsafe_scene_bundle_asset_path", "Referenced asset path escapes the bundle root."));
      continue;
    }
    try {
      const info = await stat(absolutePath);
      if (!info.isFile()) {
        issues.push(issue("error", reference.path, reference.code, reference.message));
        continue;
      }
      if (reference.path === references.glbPath) {
        stats.mainAssetBytes = info.size;
        if (info.size > (options.maxMainAssetBytes ?? defaultMaxMainAssetBytes)) {
          issues.push(issue("error", reference.path, "scene_asset_too_large", `Scene asset is ${info.size} bytes, over the ${options.maxMainAssetBytes ?? defaultMaxMainAssetBytes} byte limit.`));
        } else if (isRecord(manifest) && manifest.sceneResources !== undefined && isSceneResources(manifest.sceneResources)) {
          try {
            checkSceneGlb(manifest, await readFile(absolutePath));
          } catch {
            issues.push(issue("error", "scene.json#/sceneResources", "invalid_scene_resources", "Resources must resolve to unambiguous, available properties in the active GLB scene."));
          }
        }
      }
    } catch {
      issues.push(issue("error", reference.path, reference.code, reference.message));
    }
  }

  if (isRecord(manifest)) {
    for (const [path, hash] of sceneAudioFiles(manifest)) {
      const asset = join(bundleRoot, path);
      const info = await stat(asset).catch(() => null);
      if (!info?.isFile() || info.size > SCENE_AUDIO_MAX_BYTES ||
        !await readFile(asset).then(bytes => validSceneAudio(bytes, hash), () => false)) {
        issues.push(issue("error", path, "invalid_scene_audio", "Scene audio must be an existing mono PCM WAV matching the manifest digest and limits."));
      }
    }
  }

  if (isRecord(manifest) && manifest.renderProfile === "baked-pbr-v1" && references.glbPath) {
    const assetPath = join(bundleRoot, references.glbPath);
    if (await exists(assetPath)) {
      issues.push(...await validateBakedPbrAsset(references.glbPath, () => readFile(assetPath),
        uri => exists(resolve(dirname(assetPath), uri))));
    }
  }

  return {
    ok: issues.every((entry) => entry.severity !== "error"),
    inputPath,
    inputType,
    manifestPath,
    issues,
    stats
  };
}

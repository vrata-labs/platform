import * as THREE from "three";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";

import { parseSceneBundleManifest, pickSceneSpawnPoint, resolveSceneAssetUrl, type SceneBundleManifest, type SceneBundleSpawnPoint } from "./scene-bundle.js";
import { disposeSceneObject } from "./scene-dispose.js";
import { applyBakedLightMaps } from "./scene-lightmaps.js";
import { SceneEffects } from "./scene-effects.js";
import { checkSceneGlb, sceneBundleGroupName, isSceneAudioWav, SCENE_AUDIO_MAX_BYTES, type SceneBundleIntegrity } from "@vrata/shared-types";
import { assertSelfContainedGlb, sceneDigest, verifySceneBytes } from "./scene-integrity.js";
import { PluginSceneAdapter } from "./plugins/scene-adapter.js";
import type { PrivateSceneFileFetch } from "./private-scene-source.js";
import type { RoomSceneFileFetch } from "./room-scene-source.js";

export interface LoadedSceneBundle {
  pluginScene?: PluginSceneAdapter;
  effects?: SceneEffects;
  manifest: SceneBundleManifest;
  group: THREE.Group;
  spawnPointApplied: boolean;
  spawnPointId: string | null;
  spawnPoint: SceneBundleSpawnPoint | null;
  assetUrl: string;
  assetType: string;
  loadMs: number;
  missingAssets: string[];
}

export interface GltfLoaderOptions {
  renderer?: THREE.WebGLRenderer;
  dracoDecoderPath?: string;
  ktx2TranscoderPath?: string;
}

export function configureGltfLoader(loader: GLTFLoader, options: GltfLoaderOptions = {}): GLTFLoader {
  loader.setMeshoptDecoder(MeshoptDecoder);

  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath(options.dracoDecoderPath ?? "https://www.gstatic.com/draco/versioned/decoders/1.5.7/");
  loader.setDRACOLoader(dracoLoader);

  if (options.renderer) {
    const ktx2Loader = new KTX2Loader();
    ktx2Loader.setTranscoderPath(options.ktx2TranscoderPath ?? "https://unpkg.com/three@0.176.0/examples/jsm/libs/basis/");
    ktx2Loader.detectSupport(options.renderer);
    loader.setKTX2Loader(ktx2Loader);
  }

  return loader;
}

function createSceneGltfLoader(missingAssets: Set<string>, renderer?: THREE.WebGLRenderer): GLTFLoader {
  const manager = new THREE.LoadingManager();
  manager.onError = url => { missingAssets.add(url); };
  return configureGltfLoader(new GLTFLoader(manager), { renderer });
}

async function parseExternalGltf(assetBuffer: ArrayBuffer, resolvedBase: string, requestedBase: string,
  renderer?: THREE.WebGLRenderer) {
  const parse = async (base: string) => {
    // A failed parse can leave requests in flight after the next attempt starts.
    const missingAssets = new Set<string>();
    const gltf = await createSceneGltfLoader(missingAssets, renderer).parseAsync(assetBuffer, base);
    return { gltf, missingAssets };
  };
  if (resolvedBase === requestedBase) return parse(resolvedBase);

  const primary = await parse(resolvedBase).catch(() => null);
  if (!primary) return parse(requestedBase);
  if (primary.missingAssets.size === 0) return primary;

  // Keep the loaded scene unless the original location gives a better result.
  const fallback = await parse(requestedBase).catch(() => null);
  if (!fallback) return primary;
  if (fallback.missingAssets.size < primary.missingAssets.size) {
    disposeSceneObject(primary.gltf.scene);
    return fallback;
  }
  disposeSceneObject(fallback.gltf.scene);
  return primary;
}

function materialOverrideMatches(pattern: string, materialName: string): boolean {
  if (pattern.endsWith("*")) {
    return materialName.startsWith(pattern.slice(0, -1));
  }
  return materialName === pattern;
}

async function applyMaterialOverrides(input: {
  root: THREE.Object3D;
  manifest: SceneBundleManifest;
  bundleUrl: string;
  roomFile?: RoomSceneFileFetch;
}): Promise<string[]> {
  if (!input.manifest.materialOverrides || input.manifest.materialOverrides.length === 0) {
    return [];
  }
  const textureLoader = new THREE.TextureLoader();
  const textureCache = new Map<string, Promise<THREE.Texture>>();
  const missing: string[] = [];
  let pendingRoomTexture = Promise.resolve();
  async function loadTexture(url: string): Promise<THREE.Texture> {
    if (!input.roomFile) return textureLoader.loadAsync(url);
    const response = await input.roomFile(url);
    if (!response.ok) throw new Error("room_scene_texture_unavailable");
    const objectUrl = URL.createObjectURL(await response.blob());
    try { return await textureLoader.loadAsync(objectUrl); }
    finally { URL.revokeObjectURL(objectUrl); }
  }

  input.root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) {
      return;
    }
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    materials.forEach((material) => {
      if (!(material instanceof THREE.Material)) {
        return;
      }
      const override = input.manifest.materialOverrides?.find((entry) => materialOverrideMatches(entry.match, material.name));
      if (!override) {
        return;
      }
      if (override.color && "color" in material) {
        const colorMaterial = material as THREE.MeshBasicMaterial | THREE.MeshStandardMaterial | THREE.MeshPhongMaterial;
        colorMaterial.color.setRGB(override.color.r, override.color.g, override.color.b);
      }
      if (override.mapPath && "map" in material) {
        const mapMaterial = material as THREE.MeshBasicMaterial | THREE.MeshStandardMaterial | THREE.MeshPhongMaterial;
        const textureUrl = resolveSceneAssetUrl(input.bundleUrl, override.mapPath);
        if (!textureCache.has(textureUrl)) {
          const loaded = input.roomFile ? pendingRoomTexture.then(() => loadTexture(textureUrl)) : loadTexture(textureUrl);
          if (input.roomFile) pendingRoomTexture = loaded.then(() => undefined, () => undefined);
          textureCache.set(textureUrl, loaded.then((texture) => {
            texture.colorSpace = THREE.SRGBColorSpace;
            return texture;
          }).catch(error => {
            missing.push(textureUrl);
            throw error;
          }));
        }
        textureCache.get(textureUrl)?.then((texture) => {
          mapMaterial.map = texture;
          mapMaterial.needsUpdate = true;
        }).catch(() => undefined);
      }
    });
  });

  await Promise.allSettled(Array.from(textureCache.values()));
  return missing;
}

async function readSceneAsset(response: Response, onProgress?: (loaded: number, expected: number | null) => void): Promise<ArrayBuffer> {
  if (!onProgress || !response.body) return response.arrayBuffer();
  const length = Number(response.headers.get("content-length"));
  const encoding = response.headers.get("content-encoding");
  let expected = Number.isSafeInteger(length) && length > 0 && (!encoding || encoding === "identity") ? length : null;
  let loaded = 0;
  const measured = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength;
      if (expected !== null && loaded > expected) expected = null;
      onProgress(loaded, expected);
      controller.enqueue(chunk);
    }
  }));
  return new Response(measured).arrayBuffer();
}

export async function loadSceneBundle(input: {
  bundleUrl: string;
  privateFile?: PrivateSceneFileFetch;
  roomFile?: RoomSceneFileFetch;
  templateSurfaces?: boolean;
  integrity?: SceneBundleIntegrity;
  renderer?: THREE.WebGLRenderer;
  onLoadStage?: (stage: string) => void;
  onAssetProgress?: (loaded: number, expected: number | null) => void;
}): Promise<LoadedSceneBundle> {
  const startedAt = performance.now();
  input.onLoadStage?.("manifest_requested");
  if (input.privateFile && !input.integrity) throw new Error("private_scene_integrity_required");
  const fetchBundleFile = input.roomFile ?? fetch;
  const response = input.privateFile ? await input.privateFile("scene.json") : await fetchBundleFile(input.bundleUrl);
  if (!response.ok) {
    throw new Error(`failed_to_load_scene_bundle_manifest:${response.status}`);
  }

  const bytes = await response.arrayBuffer();
  if (input.integrity) {
    await verifySceneBytes(bytes, input.integrity.manifestSha256, "manifest");
    input.onLoadStage?.("manifest_verified");
  }
  const manifestData: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const manifest = parseSceneBundleManifest(manifestData, input.templateSurfaces);
  if (input.integrity && manifest.materialOverrides?.some(override => override.mapPath)) throw new Error("verified_scene_external_resource");
  input.onLoadStage?.("manifest_loaded");
  const group = new THREE.Group();
  group.name = sceneBundleGroupName(manifest.sceneId);
  if (input.privateFile && manifest.glbPath!=="scene.glb") throw new Error("private_scene_expected_glb");
  const logicalBase = input.privateFile || input.roomFile ? input.bundleUrl : response.url;
  const sceneAssetUrl = resolveSceneAssetUrl(logicalBase, manifest.glbPath);
  if ((input.integrity || input.roomFile || manifest.sceneResources) && !/[.]glb$/i.test(sceneAssetUrl)) throw new Error("verified_scene_requires_glb");
  const missingAssets = new Set<string>();
  let effects: SceneEffects | undefined;
  let pluginScene: PluginSceneAdapter | undefined;
  let pin: SceneBundleIntegrity | undefined;
  input.onLoadStage?.("asset_load_started");
  if (/[.]fbx$/i.test(sceneAssetUrl)) {
    if (manifest.renderProfile === "baked-pbr-v1") {
      throw new Error("unsupported_baked_pbr_asset:fbx");
    }
    const manager = new THREE.LoadingManager();
    manager.onError = (url) => {
      missingAssets.add(url);
    };
    const loader = new FBXLoader(manager);
    const fbx = await loader.loadAsync(sceneAssetUrl);
    group.add(fbx);
  } else {
    let gltf;
    if (/[.]glb$/i.test(sceneAssetUrl)) {
      input.onLoadStage?.("asset_response_requested");
      const assetResponse = input.privateFile ? await input.privateFile("scene.glb") : await fetchBundleFile(sceneAssetUrl);
      if (!assetResponse.ok) {
        throw new Error(`failed_to_load_scene_asset:${assetResponse.status}`);
      }
      input.onLoadStage?.("asset_response_received");
      const assetBuffer = await readSceneAsset(assetResponse, input.onAssetProgress);
      input.onLoadStage?.("asset_buffer_loaded");
      if (input.integrity) {
        await verifySceneBytes(assetBuffer, input.integrity.assetSha256, "asset");
        input.onLoadStage?.("asset_verified");
      }
      if (manifest.sceneResources) {
        checkSceneGlb(manifestData, new Uint8Array(assetBuffer));
        pin = input.integrity ?? { manifestSha256: await sceneDigest(bytes), assetSha256: await sceneDigest(assetBuffer) };
      }
      if (input.integrity || input.roomFile || pin) assertSelfContainedGlb(assetBuffer);
      const loader = createSceneGltfLoader(missingAssets, input.renderer);
      gltf = await loader.parseAsync(assetBuffer, new URL("./", sceneAssetUrl).toString());
      input.onLoadStage?.("asset_parsed");
    } else if (/[.]gltf$/i.test(new URL(sceneAssetUrl).pathname) && !sceneAssetUrl.startsWith("data:")) {
      const assetResponse = await fetchBundleFile(sceneAssetUrl);
      if (!assetResponse.ok) throw new Error(`failed_to_load_scene_asset:${assetResponse.status}`);
      const assetBuffer = await readSceneAsset(assetResponse, input.onAssetProgress);
      const requested = new URL("./", sceneAssetUrl);
      const resolved = new URL("./", assetResponse.url || sceneAssetUrl);
      const requestedBase = requested.href;
      const resolvedBase = resolved.origin === requested.origin ? resolved.href : requestedBase;
      const parsed = await parseExternalGltf(assetBuffer, resolvedBase, requestedBase, input.renderer);
      gltf = parsed.gltf;
      for (const url of parsed.missingAssets) missingAssets.add(url);
    } else {
      gltf = await createSceneGltfLoader(missingAssets, input.renderer).loadAsync(sceneAssetUrl);
    }
    try {
      if (manifest.renderProfile === "baked-pbr-v1") {
        const lightMappedMaterialCount = applyBakedLightMaps(gltf.scene);
        if (lightMappedMaterialCount === 0) {
          throw new Error("missing_baked_lightmaps");
        }
      }
      if (manifest.sceneEffects?.length) effects = new SceneEffects(gltf.scene, gltf.animations, manifest.sceneEffects, async (sound, signal) => {
        const audioUrl = resolveSceneAssetUrl(logicalBase, sound.path);
        const audio = input.privateFile ? await input.privateFile(sound.path, signal) :
          input.roomFile ? await input.roomFile(audioUrl, signal) :
          await fetch(audioUrl, { signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
        const reader = audio.body?.getReader();
        try {
          if (!audio.ok || !reader || Number(audio.headers.get("content-length")) > SCENE_AUDIO_MAX_BYTES) throw new Error("scene_audio_unavailable");
          const buffer = new Uint8Array(SCENE_AUDIO_MAX_BYTES);
          let length = 0;
          for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            if (length + value.length > buffer.length) throw new Error("scene_audio_too_large");
            buffer.set(value, length);
            length += value.length;
          }
          const bytes = buffer.slice(0, length);
          if (!isSceneAudioWav(bytes)) throw new Error("invalid_scene_audio");
          await verifySceneBytes(bytes.buffer, sound.sha256, "audio");
          return bytes.buffer;
        } finally {
          if (reader) void reader.cancel().catch(() => undefined);
        }
      });
      if (pin && manifest.sceneResources) pluginScene = new PluginSceneAdapter(gltf.scene, manifest.sceneResources, gltf.animations, pin);
      group.add(gltf.scene);
    } catch (error) {
      disposeSceneObject(gltf.scene);
      throw error;
    }
  }
  input.onLoadStage?.("asset_loaded");
  const missingTextures = await applyMaterialOverrides({
    root: group,
    manifest,
    bundleUrl: logicalBase,
    roomFile: input.roomFile
  });
  for (const url of missingTextures) missingAssets.add(url);
  input.onLoadStage?.("material_overrides_applied");

  const spawnPoint = pickSceneSpawnPoint(manifest);

  return {
    pluginScene,
    effects,
    manifest,
    group,
    spawnPointApplied: false,
    spawnPointId: spawnPoint?.id ?? null,
    spawnPoint,
    assetUrl: sceneAssetUrl,
    assetType: sceneAssetUrl.split(".").pop()?.toLowerCase() ?? "unknown",
    loadMs: Math.round(performance.now() - startedAt),
    missingAssets: Array.from(missingAssets)
  };
}

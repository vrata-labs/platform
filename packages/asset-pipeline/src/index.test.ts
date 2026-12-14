import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { validateSceneBundlePath } from "./scene-bundle-validator.js";
import { validateTemplateScenePair } from "./template-scene-validator.js";
import type { RoomTemplateSceneContract } from "@vrata/shared-types";

async function createSceneBundle(input: {
  sceneJson?: Record<string, unknown>;
  files?: Record<string, string | Buffer>;
} = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "vrata-scene-bundle-"));
  if (input.sceneJson) {
    await writeFile(join(root, "scene.json"), `${JSON.stringify(input.sceneJson, null, 2)}\n`);
  }
  for (const [filePath, content] of Object.entries(input.files ?? {})) {
    const absolutePath = join(root, filePath);
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content);
  }
  return root;
}

function validSceneJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    sceneId: "test-scene-v1",
    label: "Test Scene",
    source: "vrata-test-fixture",
    glbPath: "scene.glb",
    renderProfile: "neutral-pbr",
    spawnPoints: [{ id: "main", position: { x: 0, y: 0, z: 4 }, yaw: Math.PI }],
    bounds: { width: 10, height: 4, depth: 10 },
    preview: "preview.webp",
    ...overrides
  };
}

function createBakedGlbFixture(options: {
  bakedMetadata?: boolean;
  lightmapTexCoord?: number;
  includeLightmapUv?: boolean;
  lightmapAccessorIndex?: number;
  lightmapTextureIndex?: number;
  transformedTexCoord?: number;
  unlit?: boolean;
  includeUnusedBakedMesh?: boolean;
} = {}): Buffer {
  const bakedMetadata = options.bakedMetadata ?? true;
  const lightmapTexCoord = options.lightmapTexCoord ?? 1;
  const includeLightmapUv = options.includeLightmapUv ?? true;
  const emissiveTexture = {
    index: options.lightmapTextureIndex ?? 0,
    texCoord: lightmapTexCoord,
    ...(options.transformedTexCoord === undefined ? {} : {
      extensions: { KHR_texture_transform: { texCoord: options.transformedTexCoord } }
    })
  };
  const material = {
    emissiveTexture,
    ...(bakedMetadata ? { extras: { vrataLightMap: true } } : {}),
    ...(options.unlit ? { extensions: { KHR_materials_unlit: {} } } : {})
  };
  const primitive = {
    attributes: {
      POSITION: 0,
      ...(includeLightmapUv ? { TEXCOORD_1: options.lightmapAccessorIndex ?? 1 } : {})
    },
    material: 0
  };
  const binary = Buffer.alloc(60);
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      { primitives: [primitive] },
      ...(options.includeUnusedBakedMesh ? [{ primitives: [{ ...primitive, material: 1 }] }] : [])
    ],
    materials: [
      material,
      ...(options.includeUnusedBakedMesh ? [{ emissiveTexture, extras: { vrataLightMap: true } }] : [])
    ],
    textures: [{ source: 0 }],
    images: [{ uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }],
    buffers: [{ byteLength: binary.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 24 }
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" }
    ]
  };
  const jsonBytes = Buffer.from(JSON.stringify(gltf));
  const jsonPadding = Buffer.alloc((4 - (jsonBytes.byteLength % 4)) % 4, 0x20);
  const jsonChunk = Buffer.concat([jsonBytes, jsonPadding]);
  const output = Buffer.alloc(12 + 8 + jsonChunk.byteLength + 8 + binary.byteLength);
  output.writeUInt32LE(0x46546c67, 0);
  output.writeUInt32LE(2, 4);
  output.writeUInt32LE(output.byteLength, 8);
  output.writeUInt32LE(jsonChunk.byteLength, 12);
  output.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(output, 20);
  const binaryHeader = 20 + jsonChunk.byteLength;
  output.writeUInt32LE(binary.byteLength, binaryHeader);
  output.writeUInt32LE(0x004e4942, binaryHeader + 4);
  binary.copy(output, binaryHeader + 8);
  return output;
}

function validLegacyMediaSurface(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    surfaceId: "debug-main",
    label: "Legacy screen",
    kind: "wall",
    widthM: 3.2,
    heightM: 1.8,
    widthPx: 1920,
    heightPx: 1080,
    transform: { x: 0, y: 2, z: -5, yaw: 0, pitch: 0, roll: 0 },
    visible: true,
    allowedObjectTypes: ["screen-share"],
    ...overrides
  };
}

const meetingSceneContract: RoomTemplateSceneContract = {
  schemaVersion: 1,
  templateId: "meeting-room-basic",
  templateVersion: "1.0.0",
  sceneId: "meeting-room-v1",
  sceneVersion: "1.0.0",
  surfaces: [
    {
      surfaceId: "debug-main",
      label: "Meeting display",
      purpose: "collaboration",
      allowedObjectTypes: ["screen-share"],
      aspectRatio: { width: 16, height: 9, maxRelativeError: 0.02 }
    },
    {
      surfaceId: "whiteboard-wall",
      label: "Collaboration wall",
      purpose: "collaboration",
      allowedObjectTypes: ["whiteboard"],
      aspectRatio: { width: 48, height: 25, maxRelativeError: 0.02 }
    }
  ],
  seats: { minimum: 4, maximum: 4 }
};

test("validateSceneBundlePath rejects dangling baked texture and UV references", async () => {
  const root = await createSceneBundle({
    sceneJson: validSceneJson({ renderProfile: "baked-pbr-v1" }),
    files: {
      "scene.glb": createBakedGlbFixture({ lightmapTextureIndex: 99, lightmapAccessorIndex: 99 })
    }
  });
  try {
    const result = await validateSceneBundlePath(root);
    assert.equal(result.ok, false);
    assert.equal(result.issues.some(({ code }) => code === "invalid_baked_lightmap_material"), true);
    assert.equal(result.issues.some(({ code }) => code === "missing_baked_lightmap_uv"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validateSceneBundlePath rejects a missing scene asset", async () => {
  const root = await createSceneBundle({ sceneJson: validSceneJson({ glbPath: "missing.glb", preview: undefined }) });
  try {
    const result = await validateSceneBundlePath(root);
    assert.equal(result.ok, false);
    assert.equal(result.issues.some((issue) => issue.code === "missing_scene_asset" && issue.path === "missing.glb"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validateTemplateScenePair preserves legacy aspect and allowlist checks", () => {
  const accepted = validateTemplateScenePair(validSceneJson({
    sceneId: "meeting-room-v1",
    mediaSurfaces: [
      validLegacyMediaSurface(),
      validLegacyMediaSurface({
        surfaceId: "whiteboard-wall",
        widthM: 4.8,
        heightM: 2.5,
        widthPx: 1920,
        heightPx: 1000,
        allowedObjectTypes: ["whiteboard"]
      })
    ],
    anchors: {
      seatAnchors: Array.from({ length: 4 }, (_, index) => ({
        id: `seat-${index}`,
        position: { x: index, y: 0.48, z: 0 },
        yaw: 0,
        seatHeight: 0.06
      }))
    }
  }), meetingSceneContract, "1.0.0");
  const rejected = validateTemplateScenePair(validSceneJson({
    sceneId: "meeting-room-v1",
    mediaSurfaces: [
      validLegacyMediaSurface({ widthM: 2, heightM: 1, allowedObjectTypes: ["whiteboard"] }),
      validLegacyMediaSurface({ surfaceId: "whiteboard-wall", widthM: 4.8, heightM: 2.5, widthPx: 1920, heightPx: 1000, allowedObjectTypes: ["whiteboard"] })
    ],
    anchors: { seatAnchors: [] }
  }), meetingSceneContract, "1.0.0");

  assert.deepEqual(accepted, []);
  assert.equal(rejected.some((entry) => entry.code === "template_surface_aspect_ratio_mismatch"), true);
  assert.equal(rejected.some((entry) => entry.code === "template_surface_object_type_mismatch"), true);
});

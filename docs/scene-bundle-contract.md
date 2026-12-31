# Scene Bundle Contract v1

`vrata` v1 does not read Unity `.unity` scenes directly. A room can optionally point to a scene bundle manifest URL, and the runtime loads the bundle as a web scene.

For product-quality scene authoring and validator thresholds, see `docs/scene-technical-requirements.md`. This document describes the runtime compatibility contract; the requirements document is intentionally stricter for new scenes.

## Room manifest field

- Field: `sceneBundle.url`
- Type: string
- Meaning: absolute or relative URL to `scene.json`
- Compatibility: optional; rooms without `sceneBundle` continue using the built-in fallback scene

An original reference scene includes `sceneBundle.integrity` with the pinned manifest and model hashes. A ZIP selected from a room library uses `sceneBundle.roomArchiveSha256` and a protected room URL instead. A reference ZIP may omit media surfaces for an object-only scene. When it declares surfaces, it must match the template's IDs and aspect ratios; the template still controls which media object types each surface accepts.

## Bundle layout

```text
scenes/the-hall-v1/
  scene.json
  scene.glb
  preview.jpg
```

## Local Validation

Scene authors can validate a bundle directory, `scene.json` file, or `.zip` archive before publishing:

```bash
pnpm --filter @vrata/asset-pipeline build
pnpm exec vrata scenes validate apps/runtime-web/public/assets/scenes/the-hall-v1
pnpm exec vrata scenes validate apps/runtime-web/public/assets/scenes/the-hall-v1 --json
```

The validator checks `scene.json` schema basics, relative path safety, spawn points, referenced main scene assets, optional preview files, optional material override maps, zip entry safety, and basic file size budgets. Human output is intended for local authoring; `--json` returns `{ ok, issues, stats }` with stable `code`, `path`, and `message` fields for CI or upload workflows.

Example CI gate:

```bash
pnpm --filter @vrata/asset-pipeline build
pnpm exec vrata scenes validate path/to/scene-bundle --json
```

## Upload And Publish Flow

Control-plane admins can publish `.zip` scene bundles from `/control-plane`:

- Choose a bundle id and immutable version.
- Select a `.zip` file containing `scene.json` and referenced bundle assets.
- Submit the scene bundle form. The API validates the zip with the shared validator before publishing any metadata.
- A valid upload appears in the registered scene bundles list with size, entry scene, and optional preview.
- Select a room and use `Bind selected scene bundle` to attach the current or selected version.

The upload endpoint is `POST /api/scene-bundles/uploads` with `multipart/form-data` fields:

- `bundle`: required `.zip` file.
- `bundleId`: optional lower-kebab id. Defaults to `scene.json#/sceneId` when omitted.
- `version`: optional immutable version. Defaults to `v1`.

Successful responses return the stored `SceneBundleRecord` plus validation warnings/stats. Invalid bundles return `400` with `error: "scene_bundle_validation_failed"` and validator `issues` containing stable `code`, `path`, and `message` fields. Uploads require the `scene-bundle.write` control-plane permission.

Storage modes:

- Production/staging self-host uploads write objects to MinIO/S3-compatible storage using `SCENE_BUNDLE_PROVIDER`, `MINIO_ENDPOINT`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `MINIO_BUCKET`, and `MINIO_PUBLIC_BASE_URL`.
- `s3-compatible` deployments must additionally configure `SCENE_BUNDLE_S3_ENDPOINT`, `SCENE_BUNDLE_S3_REGION`, `SCENE_BUNDLE_S3_BUCKET`, `SCENE_BUNDLE_S3_PUBLIC_BASE_URL`, `SCENE_BUNDLE_S3_ACCESS_KEY_ID`, and `SCENE_BUNDLE_S3_SECRET_ACCESS_KEY`.
- Dev/test without object-storage credentials uses a local filesystem fallback under `SCENE_BUNDLE_LOCAL_UPLOAD_ROOT` or `apps/runtime-web/public/assets/uploaded-scene-bundles`.
- `FEATURE_SCENE_BUNDLE_UPLOAD=false` disables the upload endpoint while leaving existing metadata/list/bind APIs available.

In production, an unknown provider or missing settings for the selected provider make uploads return `503`. The presence of another provider's credentials does not enable fallback. When registering an existing bundle instead of uploading a ZIP, pass a relative `storageKey` ending in `scene.json`, without a URL scheme, absolute root, backslashes, or empty, `.` or `..` path segments.

## `scene.json`

Required fields:

- `schemaVersion`: `1`
- `sceneId`: stable scene identifier
- `label`: human-readable scene label
- `source`: source system or Unity project label
- `glbPath`: relative path from `scene.json` to the main scene asset file; v1 runtime currently accepts `.gltf`, `.glb`, and `.fbx`
- `spawnPoints`: array of spawn points; runtime v1 uses the first entry. A spawn point can include an optional finite `yaw` in radians.

Optional fields:

- `bounds`: `{ width, height, depth }`
- `renderMode`: `"default"` or `"clean"`; `clean` hides fallback debug geometry and uses the brighter scene lighting path
- `renderProfile`: `"neutral-pbr"` enables opt-in AgX tone mapping with balanced ambient, hemisphere, and directional lighting for authored PBR scenes. Omitted bundles retain legacy rendering.
- `mediaSurfaces`: physical runtime plane geometry for scene-specific media surfaces
- `preview`: relative preview asset path
- `attributions`: optional source credit records displayed in the runtime HUD
- `notes`: free-form export notes

### Walkable levels and seats

Without `anchors.floorAreas`, teleport uses the existing single `teleportFloorY`
plane. A multilevel scene opts into explicit standing footprints in world metres:

- `anchors.floorAreas`: horizontal rectangles `{y, minX, maxX, minZ, maxZ}`.
  Use the clear footprint for the standing user's centre, leaving room for the
  body, furniture and the edge of a landing. Place the spawn inside that footprint.
- `anchors.floorLinks`: optional `{fromY, node, destination: {x,y,z}}` entries.
  `node` names a unique source node in the exported GLB. Point at and select
  its visible geometry with the mouse or XR controller to change levels.
  The same stair node can take users up or down, depending on `fromY`.
  The ray reticle stays on the selected geometry; the destination is a declared
  walkable point, not the intersection with a stair riser.
- A seat anchor's `position.y` identifies the floor and `seatHeight` is the
  cushion height above it. `yaw` is the seated camera heading (radians, looking
  down local -Z). `eyeHeight`, when specified, is the upright eye above the
  cushion in metres; XR aligns the tracked eye at entry, then permits natural
  head motion. Omission preserves existing XR seating.
- `exit: {x,y,z}` on each multilevel seat is a clear standing position on
  that seat's floor. **Stand up** (also in the XR menu) releases the seat and
  moves there; legacy seats without an exit use the room's entry point.

### `baked-pbr-v1` material transport

`renderProfile: "baked-pbr-v1"` combines baked diffuse lighting with standard glTF
PBR materials and environment reflections. The GLB transports an sRGB lightmap as
`emissiveTexture` using effective `texCoord: 1`; every affected mesh must have
`TEXCOORD_1`. If `KHR_texture_transform.texCoord` is present, it overrides the
texture's base UV selection. The profile is supported for GLB/glTF. The active
glTF scene must reach at least one primitive with a valid `vrataLightMap: true`
material; an unused material does not satisfy this requirement.
Material extras identify the conversion:

- `vrataLightMap: true` moves that texture to the runtime lightMap slot.
- `vrataLightMapIntensity` is the finite decode multiplier for the baked encoding.
- `vrataOriginalEmissive` and `vrataOriginalEmissiveIntensity` restore genuine
  emissive surfaces after removing the transport texture from the emissive slot.
- `vrataLightMapIncludesEnvironment: true` declares that the atlas already contains
  environment/indirect diffuse. The runtime then retains environment specular and
  multiscattering but omits the additional IBL diffuse term for that material.
  Omitted/false values retain the historical shading of existing bundles.

The last field describes the atlas encoding, not a scene-specific visual override.
It must be boolean when present. An incompatible Three.js physical shader is
rejected during loading before materials are changed. If a separate custom
material hook removes the physical shader include, the existing shader is retained
and the material reports `fallback` instead of claiming the correction applied.

`sceneDebug.materialSamples` reports `lightMapIntensity` and
`bakedEnvironmentMode` (`legacy`, `pending-compile`, `specular-only`, `fallback`).
New complete-irradiance candidates must demonstrate `specular-only` after their
visible materials compile and must still pass actual source/browser image review.
Preserve the atlas dynamic range and record its encoding/decoding convention;
neither a large intensity nor this metadata repairs clipped lightmap pixels.

### Logical state for scene-owned media surfaces

When issuing a room session token, the API reads media surface identities from the
room's stored scene bundle binding. It signs a bounded `sceneMediaSurfaces` claim
containing IDs, labels and allowed object types. Join-request fields cannot supply
this claim. Room-state verifies the token and registers missing logical surfaces
before its first snapshot, so a custom ID such as `workspace-main` supports shared
objects on the normal room path.

Registration is additive: existing surfaces and active objects survive reconnects;
historical default surfaces are retained. This does not change existing surface
policy, delete old objects, or replace transforms from the client-side manifest.
The normal command permission and object-type checks still apply to new surfaces.
Both legacy `surfaceId` and F3 `id` definitions are supported. If a manifest cannot
be read or its definitions are invalid, no new surfaces are granted and historical
defaults remain available. The runtime's physical/logical mismatch diagnostics
expose any resulting missing binding.

### `attributions`

Scene bundles can declare visible credit records for source assets used by the scene. The runtime shows them in a separate HUD block after the scene bundle loads.

Each entry describes one credited source work:

- `title`: credited work title
- `author`: credited author or licensor name
- `source`: HTTP(S) URL where users can find the original work
- `license`: license label, such as `CC-BY-4.0`
- `authorUrl`: optional HTTP(S) author profile URL
- `licenseUrl`: optional HTTP(S) license URL
- `changes`: optional short note describing modifications made for the scene

### `mediaSurfaces`

Scene bundles can override the built-in fallback media surface meshes without rebuilding the runtime image. The scene owns only physical visual surfaces: plane identity, placement, size, pixel projection, front face, and physical input reachability. Room/template state owns logical purpose, labels, visibility policy, active objects, and allowed object types.

Each entry describes one runtime-visible surface:

- `surfaceId`: non-empty media surface id, unique within the manifest.
- `representation`: exactly `"platform-runtime-plane"`.
- `position`: finite `{ x, y, z }` world position in meters.
- `yaw`: finite rotation around the local Y axis in radians.
- `widthM`, `heightM`: physical plane size in meters.
- `pixelDimensions`: positive safe integer `{ width, height }` backing texture dimensions. Each side is at most `8192`, and total pixels are at most `33,554,432`.
- `frontFace`: exactly `"local-positive-z"`; `THREE.PlaneGeometry` local +Z is the interactive/rendered front face.
- `input`: `{ enabled, maxDistanceM }`, where `enabled` is boolean and `maxDistanceM` is a positive finite near-contact distance used by XR pencil/plane-point input. It does not limit controller or pointer ray reach.

All numeric values must be finite. Physical and pixel dimensions must be positive. A new F3 `mediaSurfaces` array must be non-empty and contain exactly one `debug-main` surface in rooms without a reference layout. A room ZIP selected for a reference template instead uses the template's exact surface IDs and aspect ratios. Surfaces with a required aspect ratio must declare both pixel dimensions. Duplicate IDs are invalid in every format.

If `mediaSurfaces` is omitted, scene loading fails, or scene bundles are disabled, the runtime keeps the built-in fallback layout with the main wall screen, whiteboard wall, and laptop screen. If `mediaSurfaces` is present, only those scene-declared physical meshes are selectable, visible in media-surface diagnostics, and eligible for surface input. A logical room-state surface without corresponding scene geometry does not alias to `debug-main`.

A reference room ZIP that omits `mediaSurfaces` inherits physical planes from the pinned template manifest. At selection, the API verifies the source manifest hash and saves the inherited planes with the room binding. The runtime can then use the selected ZIP and those planes without fetching the original manifest again.

#### Deprecated legacy v1 form

Runtime and asset validation continue to accept the visual `mediaSurfaces` form shipped in Scene Bundle v1 before the F3 projection. Existing bundles can use `surfaceId`, `widthM`, `heightM`, optional `widthPx`/`heightPx`, `label`, `kind`, `visible`, `allowedObjectTypes`, and `transform: { x, y, z, yaw?, pitch?, roll? }`.

- Legacy `widthPx` and `heightPx`, when present, use the same safe-integer, `8192`-per-side, and `33,554,432`-total-pixel budgets as F3.
- Legacy `pitch`, `roll`, `visible`, and `label` remain effective at runtime.
- Legacy `allowedObjectTypes` is validated for compatibility and template-pair checks, but runtime object authorization comes only from logical room/template state.
- Legacy surfaces use the historical `0.06 m` XR near-contact distance and do not limit ray reach.
- An all-legacy array remains valid without `debug-main`. Mixing F3 and legacy entries in one array is rejected explicitly.
- New and republished scene bundles should use the F3 `platform-runtime-plane` form above.

Example:

```json
{
  "schemaVersion": 1,
  "sceneId": "sense-hall-v1",
  "label": "Sense Hall",
  "source": "sensetowervr",
  "glbPath": "scene.glb",
  "renderMode": "clean",
  "renderProfile": "neutral-pbr",
  "spawnPoints": [
    {
      "id": "main",
      "position": { "x": 0, "y": 0, "z": 6 },
      "yaw": 3.141592653589793
    }
  ],
  "mediaSurfaces": [
    {
      "surfaceId": "debug-main",
      "representation": "platform-runtime-plane",
      "position": { "x": -3.4, "y": 1.55, "z": 0.15 },
      "yaw": 1.5707963267948966,
      "widthM": 3.2,
      "heightM": 1.8,
      "pixelDimensions": { "width": 1920, "height": 1080 },
      "frontFace": "local-positive-z",
      "input": { "enabled": true, "maxDistanceM": 0.05 }
    },
    {
      "surfaceId": "whiteboard-wall",
      "representation": "platform-runtime-plane",
      "position": { "x": 3.4, "y": 1.5, "z": 0.5 },
      "yaw": -1.5707963267948966,
      "widthM": 2.4,
      "heightM": 1.25,
      "pixelDimensions": { "width": 1920, "height": 1000 },
      "frontFace": "local-positive-z",
      "input": { "enabled": true, "maxDistanceM": 0.05 }
    }
  ],
  "bounds": { "width": 24, "height": 8, "depth": 24 },
  "preview": "preview.jpg",
  "attributions": [
    {
      "title": "Old Room",
      "author": "Hansalex",
      "authorUrl": "https://sketchfab.com/Hansalex",
      "source": "https://sketchfab.com/3d-models/old-room-6173a3c88c384f768dfc80967b6527b4",
      "license": "CC-BY-4.0",
      "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
      "changes": "Normalized to meters and optimized for Vrata runtime."
    }
  ],
  "notes": "v1 export without Unity behaviors"
}
```

## Runtime behavior

- If `sceneBundle.url` is missing, runtime uses the built-in fallback room.
- If `scene.json` fails validation or has an unknown `schemaVersion`, runtime uses the fallback room.
- If `scene.glb` fails to load, runtime uses the fallback room.
- Successful scene bundle load hides the fallback meshes and applies the first spawn point to the player root.
- Successful scene bundle load applies `mediaSurfaces` when present; the runtime creates, updates, or removes physical plane meshes to match the manifest exactly.
- Successful scene bundle load shows `attributions` in the HUD when present.

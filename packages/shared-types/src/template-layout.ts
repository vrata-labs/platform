import type { RoomTemplateSurface } from "./room-template.js";

interface PhysicalSurface {
  surfaceId: string;
  widthM: number;
  heightM: number;
  widthPx?: number;
  heightPx?: number;
  pixelDimensions?: { width?: number; height?: number };
  visible?: boolean;
}

export function assertTemplateSceneSurfaces(required: RoomTemplateSurface[], physical: PhysicalSurface[] | undefined,
  requirePixelDimensions = false): void {
  const byId = new Map<string, PhysicalSurface>();
  for (const surface of physical ?? []) {
    if (byId.has(surface.surfaceId)) throw new Error(`duplicate_template_surface:${surface.surfaceId}`);
    byId.set(surface.surfaceId, surface);
  }
  const seen = new Set<string>();
  for (const logical of required) {
    if (seen.has(logical.surfaceId)) throw new Error(`duplicate_required_surface:${logical.surfaceId}`);
    seen.add(logical.surfaceId);
    const actual = byId.get(logical.surfaceId);
    if (!actual || actual.visible === false) throw new Error(`missing_template_surface:${logical.surfaceId}`);
    if (logical.aspectRatio) {
      const { width, height, maxRelativeError } = logical.aspectRatio;
      const expected = width / height;
      const pixels = actual.pixelDimensions ?? { width: actual.widthPx, height: actual.heightPx };
      if (Math.abs(actual.widthM / actual.heightM / expected - 1) > maxRelativeError
        || (requirePixelDimensions && (pixels.width === undefined || pixels.height === undefined))
        || (pixels.width === undefined) !== (pixels.height === undefined)
        || (pixels.width !== undefined && pixels.height !== undefined
          && Math.abs(pixels.width / pixels.height / expected - 1) > maxRelativeError)) {
        throw new Error(`template_surface_aspect_mismatch:${logical.surfaceId}`);
      }
    }
  }
  if (byId.size !== seen.size) throw new Error("unexpected_template_surface");
}

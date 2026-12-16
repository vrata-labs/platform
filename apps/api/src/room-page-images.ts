import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";

import sharp from "sharp";
import { readBoundedUpload } from "./request-body.js";

export const MAX_PAGE_IMAGES = 6;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const MAX_IMAGE_EDGE = 1280;
export const MAX_PAGE_IMAGE_BYTES = 768 * 1024;
const MAX_ALT_LENGTH = 180;
const MAX_PARALLEL_UPLOADS = 2;
const UPLOAD_TIMEOUT_MS = 15_000;
let uploads = 0;

const inputFormats = new Map([
  ["image/jpeg", "jpeg"], ["image/png", "png"], ["image/webp", "webp"]
]);

export type RoomPageImage = { id: string; alt: string };
export type StoredPageImage = RoomPageImage & { checksum: string; addedRevision: number };
export type NormalizedPageImage = { bytes: Buffer; checksum: string };

export function validPageImageId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

export function parsePageImageEdits(value: unknown): RoomPageImage[] | null {
  if (!Array.isArray(value) || value.length > MAX_PAGE_IMAGES) return null;
  const ids = new Set<string>();
  const images: RoomPageImage[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Object.keys(item).length !== 2 || !validPageImageId(item.id) || ids.has(item.id)
      || typeof item.alt !== "string" || item.alt.length > MAX_ALT_LENGTH || /[\p{Cc}\p{Surrogate}]/u.test(item.alt)) return null;
    ids.add(item.id);
    images.push({ id: item.id, alt: item.alt.trim() });
  }
  return images;
}

export class PageImageUploadError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export async function receivePageImage(request: IncomingMessage): Promise<NormalizedPageImage> {
  const contentType = request.headers["content-type"] ?? "";
  if (!inputFormats.has(contentType)) throw new PageImageUploadError(415, "unsupported_room_page_image_type");
  if (Number(request.headers["content-length"]) > MAX_UPLOAD_BYTES) {
    throw new PageImageUploadError(413, "room_page_image_too_large");
  }
  if (uploads >= MAX_PARALLEL_UPLOADS) throw new PageImageUploadError(503, "room_page_image_busy");
  uploads++;
  try {
    return await readRoomPageImageUpload(request, contentType);
  } finally {
    uploads--;
  }
}

export async function readRoomPageImageUpload(input: Readable, contentType: string): Promise<NormalizedPageImage> {
  const format = inputFormats.get(contentType);
  if (!format) throw new PageImageUploadError(415, "unsupported_room_page_image_type");
  const bytes = await readBoundedUpload(input, MAX_UPLOAD_BYTES, UPLOAD_TIMEOUT_MS, status =>
    new PageImageUploadError(status, status === 413 ? "room_page_image_too_large"
      : status === 408 ? "room_page_image_timeout" : "incomplete_room_page_image"));
  let output: Buffer;
  try {
    const source = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: "warning" });
    const info = await source.metadata();
    if (info.format !== format || (info.pages ?? 1) !== 1) throw new Error("invalid_image_format");
    output = await source.autoOrient().resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 78 }).toBuffer();
    if (output.length > MAX_PAGE_IMAGE_BYTES) throw new Error("encoded_image_too_large");
  } catch {
    throw new PageImageUploadError(422, "invalid_room_page_image");
  }
  return { bytes: output, checksum: createHash("sha256").update(output).digest("hex") };
}

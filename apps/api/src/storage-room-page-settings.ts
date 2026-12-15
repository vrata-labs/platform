import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

import { supportsStandardRoomOwner } from "./identity/authority.js";
import { MAX_PAGE_IMAGES, type NormalizedPageImage, type RoomPageImage, type StoredPageImage } from "./room-page-images.js";
import type { RoomPageSettings, RoomPageSettingsPatch, RoomPageSource } from "./storage-contracts.js";
import { isPublicPageRoomEligible } from "./storage-room-records.js";

export const MAX_PAGE_DESCRIPTION_LENGTH = 1000;

export function validRoomPageDescription(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PAGE_DESCRIPTION_LENGTH
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\p{Surrogate}]/u.test(value);
}

export type PageSettingsResult =
  | { kind: "updated"; settings: RoomPageSettings; actorId: string; gallery?: GalleryChange }
  | { kind: "unchanged"; settings: RoomPageSettings; images: StoredPageImage[] }
  | { kind: "conflict" | "publication_forbidden" | "gallery_full" | "unknown_image" };

export type GalleryChange = { images: StoredPageImage[]; addition?: { image: StoredPageImage; bytes: Buffer } };

export function canReadRoomPageImages(room: RoomPageSource, verified: boolean): boolean {
  return !!room.settings && (verified || (canPublishRoomPage(room) && room.settings.visibility === "public"));
}

export function legacyPublicCard(room: RoomPageSource): boolean {
  return !room.managed && room.roomType === "standard" && room.roomVisibility === "public" && room.guestAllowed && !room.disabled;
}

export function canReadRoomCard(room: RoomPageSource, verified: boolean): boolean {
  return room.settings ? canReadRoomPageImages(room, verified) : room.managed ? verified : legacyPublicCard(room);
}

export function canEditRoomPage(roomId: string, room: RoomPageSource): boolean {
  if (room.managedPageReadOnly) return false;
  return room.roomType === "personal" || (room.managed ? room.roomType === "standard"
    : supportsStandardRoomOwner({ roomId, roomType: room.roomType }, false));
}

export function canPublishRoomPage(room: RoomPageSource): boolean {
  return room.publicationOptIn === true || (!room.managed && isPublicPageRoomEligible(room.roomType, room.roomVisibility));
}

export function roomPagePublicationOptIn(tenantId: string, roomId: string): boolean {
  const key = `${tenantId}/${roomId}`;
  return (process.env.VRATA_PUBLIC_ROOM_PAGE_ALLOWLIST ?? "").split(",").some(value => value.trim() === key);
}

export function currentPageSettings(room: RoomPageSource): RoomPageSettings {
  if (room.settings) return { ...room.settings, visibility: canPublishRoomPage(room) ? room.settings.visibility : "authenticated" };
  return { visibility: legacyPublicCard(room) ? "public" : "authenticated", description: "", showCount: false, showNames: false, revision: 0 };
}

export function prepareRoomPageSettings(roomId: string, room: RoomPageSource, patch: RoomPageSettingsPatch, actorId: string,
  upload?: NormalizedPageImage): PageSettingsResult | null {
  if (!canEditRoomPage(roomId, room)) return null;
  return planRoomPageSettings(room, patch, actorId, upload);
}

/** The storage caller checks the built-in room registry under the room lock. */
export function prepareBuiltInRoomPage(room: RoomPageSource, expectedRevision: number, description: string,
  upload: NormalizedPageImage): PageSettingsResult {
  const current = currentPageSettings(room);
  const hasImage = room.images.some(image => image.checksum === upload.checksum);
  const alreadyPublished = current.visibility === "public" && current.description === description && current.showCount
    && !current.showNames && hasImage;
  if (alreadyPublished && (current.revision === expectedRevision || current.revision === expectedRevision + 1)) {
    return { kind: "unchanged", settings: current, images: room.images };
  }
  return planRoomPageSettings(room, { expectedRevision, visibility: "public", description, showCount: true, showNames: false },
    "built-in-room-page-operator", hasImage ? undefined : upload);
}

function planRoomPageSettings(room: RoomPageSource, patch: RoomPageSettingsPatch, actorId: string,
  upload?: NormalizedPageImage): PageSettingsResult {
  const current = currentPageSettings(room);
  if (upload && room.images.some(image => image.checksum === upload.checksum
    && (current.revision === patch.expectedRevision || current.revision === patch.expectedRevision + 1
      && image.addedRevision === current.revision))) {
    return { kind: "unchanged", settings: current, images: room.images };
  }
  if (current.revision !== patch.expectedRevision || current.revision === 2_147_483_647) return { kind: "conflict" };
  const { expectedRevision, images: edits, ...changes } = patch;
  const settings = { ...current, ...changes, revision: expectedRevision + 1 };
  if (settings.visibility === "public" && !canPublishRoomPage(room)) return { kind: "publication_forbidden" };
  const result = { kind: "updated", settings, actorId } as const;
  if (upload) {
    if (room.images.length >= MAX_PAGE_IMAGES) return { kind: "gallery_full" };
    const image = { id: randomUUID(), alt: "", checksum: upload.checksum, addedRevision: settings.revision };
    return { ...result, gallery: { images: [...room.images, image], addition: { image, bytes: upload.bytes } } };
  }
  if (!edits) return result;
  const images = mergeImageEdits(room.images, edits);
  return images ? { ...result, gallery: { images } } : { kind: "unknown_image" };
}

function mergeImageEdits(current: StoredPageImage[], edits: RoomPageImage[]): StoredPageImage[] | null {
  const images: StoredPageImage[] = [];
  for (const { id, alt } of edits) {
    const image = current.find(item => item.id === id);
    if (!image) return null;
    images.push({ ...image, alt });
  }
  return images;
}

export async function readRoomPageImage(client: PoolClient, roomId: string, imageId: string): Promise<Buffer | null> {
  const { rows } = await client.query<{ thumbnail: Buffer }>(
    "select thumbnail from room_page_images where room_id=$1 and image_id=$2", [roomId, imageId]);
  return rows[0]?.thumbnail ?? null;
}

/** Call under the same room write lock used to check the session, room and revision. */
export async function saveRoomPageSettings(client: PoolClient, roomId: string, settings: RoomPageSettings, gallery?: GalleryChange): Promise<void> {
  await client.query(`insert into room_page_settings (room_id, visibility, description, show_count, show_names, revision)
    values ($1,$2,$3,$4,$5,$6)
    on conflict (room_id) do update set visibility=excluded.visibility, description=excluded.description,
      show_count=excluded.show_count, show_names=excluded.show_names, revision=excluded.revision`,
   [roomId, settings.visibility, settings.description, settings.showCount, settings.showNames, settings.revision]);
  if (!gallery) return;
  if (gallery.addition) {
    const { image, bytes } = gallery.addition;
    await client.query(`insert into room_page_images (room_id, image_id, position, alt, checksum, added_revision, thumbnail)
      values ($1,$2,$3,$4,$5,$6,$7)`, [roomId, image.id, gallery.images.length - 1, image.alt, image.checksum, image.addedRevision, bytes]);
  } else {
    const ids = gallery.images.map(image => image.id);
    const alts = gallery.images.map(image => image.alt);
    await client.query("delete from room_page_images where room_id=$1 and not (image_id=any($2::uuid[]))", [roomId, ids]);
    await client.query(`update room_page_images i set position=e.ordinality - 1, alt=e.alt
      from unnest($2::uuid[], $3::text[]) with ordinality as e(id, alt, ordinality)
      where i.room_id=$1 and i.image_id=e.id and (i.position,i.alt) is distinct from (e.ordinality - 1,e.alt)`, [roomId, ids, alts]);
  }
}

import type { PoolClient } from "pg";

import { supportsStandardRoomOwner } from "./identity/authority.js";
import type { RoomPageSettings, RoomPageSettingsPatch, RoomPageSource } from "./storage-contracts.js";
import { isPublicPageRoomEligible } from "./storage-room-records.js";

export const MAX_PAGE_DESCRIPTION_LENGTH = 1000;

export type PageSettingsResult =
  | { kind: "updated"; settings: RoomPageSettings; actorId: string }
  | { kind: "conflict" | "publication_forbidden" };

export function legacyPublicCard(room: RoomPageSource): boolean {
  return !room.managed && room.roomType === "standard" && room.roomVisibility === "public" && room.guestAllowed && !room.disabled;
}

export function canEditRoomPage(roomId: string, room: RoomPageSource): boolean {
  if (room.managedPageReadOnly) return false;
  return room.roomType === "personal" || (room.managed ? room.roomType === "standard"
    : supportsStandardRoomOwner({ roomId, roomType: room.roomType }, false));
}

export function canPublishRoomPage(room: RoomPageSource): boolean {
  return !room.managed && isPublicPageRoomEligible(room.roomType, room.roomVisibility);
}

export function currentPageSettings(room: RoomPageSource): RoomPageSettings {
  if (room.settings) return { ...room.settings, visibility: canPublishRoomPage(room) ? room.settings.visibility : "authenticated" };
  return { visibility: legacyPublicCard(room) ? "public" : "authenticated", description: "", showCount: false, showNames: false, revision: 0 };
}

export function prepareRoomPageSettings(roomId: string, room: RoomPageSource, patch: RoomPageSettingsPatch, actorId: string): PageSettingsResult | null {
  if (!canEditRoomPage(roomId, room)) return null;
  const current = currentPageSettings(room);
  if (current.revision !== patch.expectedRevision || current.revision === 2_147_483_647) return { kind: "conflict" };
  const { expectedRevision, ...changes } = patch;
  const settings = { ...current, ...changes, revision: expectedRevision + 1 };
  if (settings.visibility === "public" && !canPublishRoomPage(room)) return { kind: "publication_forbidden" };
  return { kind: "updated", settings, actorId };
}

/** Call under the same room write lock used to check the session, room and revision. */
export async function saveRoomPageSettings(client: PoolClient, roomId: string, settings: RoomPageSettings): Promise<void> {
  await client.query(`insert into room_page_settings (room_id, visibility, description, show_count, show_names, revision)
    values ($1,$2,$3,$4,$5,$6)
    on conflict (room_id) do update set visibility=excluded.visibility, description=excluded.description,
      show_count=excluded.show_count, show_names=excluded.show_names, revision=excluded.revision`,
  [roomId, settings.visibility, settings.description, settings.showCount, settings.showNames, settings.revision]);
}

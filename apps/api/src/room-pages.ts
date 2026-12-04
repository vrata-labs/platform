import type { ServerResponse } from "node:http";

import { isHostControlsEnabled } from "./feature-flags.js";
import { json } from "./http-responses.js";
import type { RoomPageSource, Storage } from "./storage-contracts.js";
import { isPublicPageRoomEligible } from "./storage-room-records.js";

export const ROOM_PAGE_ROUTE = /^\/api\/v1\/rooms\/([^/]+)\/page$/;

function entryStatus(room: RoomPageSource): "ready" | "restricted" | "unavailable" | "ended" {
  if (room.disabled) return "unavailable";
  const sessionControlApplies = room.identityBound || isHostControlsEnabled();
  if (sessionControlApplies && room.ended) return "ended";
  if (!room.guestAllowed || (sessionControlApplies && room.locked)) return "restricted";
  return "ready";
}

export async function serveRoomPage(response: ServerResponse, storage: Promise<Pick<Storage, "readRoomPageSource">>,
  encodedRoomId: string): Promise<void> {
  response.setHeader("x-robots-tag", "noindex");
  let roomId: string;
  try {
    roomId = decodeURIComponent(encodedRoomId);
  } catch {
    return json(response, 404, { error: "room_not_found" });
  }
  if (roomId.includes("\0")) return json(response, 404, { error: "room_not_found" });
  let room: RoomPageSource | null;
  try {
    room = await (await storage).readRoomPageSource(roomId);
  } catch {
    return json(response, 503, { error: "room_page_unavailable" });
  }
  if (!room || room.managed || !isPublicPageRoomEligible(room.roomType, room.roomVisibility)) {
    return json(response, 404, { error: "room_not_found" });
  }
  const joinUrl = `/rooms/${encodeURIComponent(roomId)}`;
  if (!room.settings) {
    if (room.roomVisibility === "public" && room.guestAllowed && !room.disabled) {
      return json(response, 200, { name: room.name, joinUrl });
    }
    return json(response, 404, { error: "room_not_found" });
  }
  if (room.settings.visibility !== "public") return json(response, 404, { error: "room_not_found" });
  const status = entryStatus(room);
  return json(response, 200, {
    name: room.name,
    description: room.settings.description,
    status,
    joinUrl: status === "ready" || status === "restricted" ? joinUrl : null,
    images: []
  });
}

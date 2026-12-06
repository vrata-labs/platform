import type { RoomAdmissionStatus, RoomMonitor, RoomMonitorChange, RoomReadScope } from "@vrata/shared-types";

import { isHostControlsEnabled } from "./feature-flags.js";
import type { RoomPageSource } from "./storage-contracts.js";
import { canReadRoomCard } from "./storage-room-page-settings.js";

export type PageObservation = boolean | "monitor";
export type RoomMonitorMetadata = RoomMonitor["configuration"] & { lastChange: RoomMonitorChange | null };
export type ExternalRead = { head: boolean } &
  ({ operation: "page" | "presence-summary" | "monitor" } | { operation: "image"; imageId: string });
export type ExternalSelection = { count: boolean; names: boolean; monitor: boolean; imageId?: string };

export function entryStatus(room: RoomPageSource): RoomAdmissionStatus {
  if (room.disabled) return "unavailable";
  const sessionControlApplies = room.managed || room.identityBound || isHostControlsEnabled();
  if (sessionControlApplies && room.ended) return "ended";
  if (room.managed || !room.guestAllowed || (sessionControlApplies && room.locked)) return "restricted";
  return "ready";
}

export function canUseRoomReadKeys(room: RoomPageSource): boolean {
  return !room.ended && !room.managedPageReadOnly;
}

export function selectExternalRead(room: RoomPageSource, scopes: RoomReadScope[], read: ExternalRead): ExternalSelection | "forbidden" | "hidden" {
  const page = scopes.includes("page:read");
  const count = scopes.includes("count:read");
  const names = scopes.includes("names:read");
  const monitor = read.operation === "monitor";
  if ((monitor && !scopes.includes("monitor:read")) ||
      ((read.operation === "page" || read.operation === "image") && !page) ||
      (read.operation === "presence-summary" && !count && !names)) return "forbidden";
  const publicCard = canReadRoomCard(room, false);
  if (!monitor && !publicCard) return "hidden";
  return {
    monitor,
    count: !read.head && publicCard && count && room.settings?.showCount === true && read.operation !== "image",
    names: !read.head && publicCard && names && room.settings?.showNames === true && !monitor && read.operation !== "image",
    imageId: read.operation === "image" ? read.imageId : undefined
  };
}

export function roomMonitor(roomId: string, room: RoomPageSource, observePresence: boolean): RoomMonitor {
  const snapshot = room.presence;
  return {
    version: 1,
    roomId,
    checkedAt: new Date().toISOString(),
    admission: { source: "stored-policy", status: entryStatus(room) },
    configuration: { sceneVersion: room.monitor?.sceneVersion ?? null, enabledPluginCount: room.monitor?.enabledPluginCount ?? null },
    presence: !observePresence ? { state: "not-requested" }
      : snapshot?.state === "fresh" && snapshot.count !== undefined
        ? { state: "fresh", count: snapshot.count, measuredAt: snapshot.measuredAt, freshForMs: snapshot.freshForMs }
        : { state: "unknown" },
    lastChange: room.monitor?.lastChange ?? null
  };
}

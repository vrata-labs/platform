import type { RoomAdmissionStatus, RoomMonitor, RoomMonitorChange, RoomMonitorDependency, RoomReadScope } from "@vrata/shared-types";

import { isHostControlsEnabled } from "./feature-flags.js";
import { allowsAnonymousRoomAdmission } from "./identity/authority.js";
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
  const anonymousAdmission = allowsAnonymousRoomAdmission({
    roomType: room.roomType, visibility: room.roomVisibility, guestAllowed: room.guestAllowed
  });
  if (room.managed || !anonymousAdmission || (sessionControlApplies && room.locked)) return "restricted";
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

const DEPENDENCY_FRESH_MS = 15_000;

function dependencyProbe(fetchService: typeof fetch, now: () => number) {
  let endpoint: string | undefined;
  let latest: Extract<RoomMonitorDependency, { measuredAt: string }> | undefined;
  let pending = false;
  return (configured: string | undefined, path: string, enabled: boolean): RoomMonitorDependency => {
    if (!enabled) return { state: "disabled" };
    if (!configured) return { state: "unknown" };
    let url: URL;
    try {
      url = new URL(path, configured);
      if (url.protocol === "ws:") url.protocol = "http:";
      if (url.protocol === "wss:") url.protocol = "https:";
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return { state: "unknown" };
    } catch { return { state: "unknown" }; }
    if (url.href !== endpoint) {
      endpoint = url.href;
      latest = undefined;
    }
    const age = latest ? now() - Date.parse(latest.measuredAt) : Infinity;
    if (age >= DEPENDENCY_FRESH_MS / 2 && !pending) {
      pending = true;
      // No room or account identifiers leave the API. Never wait for a service probe under the room lock.
      void (async () => {
        let reachable = false;
        try {
          const response = await fetchService(url, { redirect: "error", signal: AbortSignal.timeout(1500) });
          reachable = response.ok;
          await response.body?.cancel();
        } catch { /* A failed probe is an observation, not an API error. */ }
        if (endpoint === url.href) latest = { state: reachable ? "reachable" : "unreachable",
          measuredAt: new Date(now()).toISOString(), freshForMs: DEPENDENCY_FRESH_MS };
        pending = false;
      })();
    }
    return latest && age >= 0 && age < DEPENDENCY_FRESH_MS ? latest : { state: "unknown" };
  };
}

export function createRoomDependencyObserver(env: NodeJS.ProcessEnv = process.env, now = Date.now, fetchService = fetch) {
  const roomState = dependencyProbe(fetchService, now);
  const media = dependencyProbe(fetchService, now);
  return (): RoomMonitor["dependencies"] => ({
    roomState: roomState(env.ROOM_STATE_INTERNAL_URL, "/health", env.FEATURE_ROOM_STATE_REALTIME !== "false"),
    media: media(env.LIVEKIT_API_URL || env.LIVEKIT_URL, "/", env.FEATURE_VOICE !== "false" || env.FEATURE_SCREEN_SHARE !== "false")
  });
}

const dependencies = createRoomDependencyObserver();

export function roomMonitor(roomId: string, room: RoomPageSource, observePresence: boolean, observeDependencies: boolean): RoomMonitor {
  const snapshot = room.presence;
  return {
    version: 1,
    roomId,
    checkedAt: new Date().toISOString(),
    admission: { source: "stored-policy", status: entryStatus(room) },
    dependencies: observeDependencies ? dependencies() : { roomState: { state: "unknown" }, media: { state: "unknown" } },
    configuration: { sceneVersion: room.monitor?.sceneVersion ?? null, enabledPluginCount: room.monitor?.enabledPluginCount ?? null },
    presence: !observePresence ? { state: "not-requested" }
      : snapshot?.state === "fresh" && snapshot.count !== undefined
        ? { state: "fresh", count: snapshot.count, measuredAt: snapshot.measuredAt, freshForMs: snapshot.freshForMs }
        : { state: "unknown" },
    lastChange: room.monitor?.lastChange ?? null
  };
}

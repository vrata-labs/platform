export const ROOM_READ_SCOPES = ["page:read", "count:read", "names:read", "monitor:read"] as const;
export type RoomReadScope = typeof ROOM_READ_SCOPES[number];

export type RoomAdmissionStatus = "ready" | "restricted" | "unavailable" | "ended";
export type RoomMonitorChange = {
  operation: "page-settings" | "page-image" | "room-controls" | "scene-version" | "scene-binding" | "room-plugin";
  result: "updated" | "unchanged" | "conflict" | "rejected";
  at: string;
};

export type RoomMonitorDependency =
  | { state: "unknown" | "disabled" }
  | { state: "reachable" | "unreachable"; measuredAt: string; freshForMs: number };

export type RoomMonitor = {
  version: 1;
  roomId: string;
  checkedAt: string;
  admission: { source: "stored-policy"; status: RoomAdmissionStatus };
  dependencies: { roomState: RoomMonitorDependency; media: RoomMonitorDependency };
  configuration: { sceneVersion: string | null; enabledPluginCount: number | null };
  presence:
    | { state: "not-requested" | "unknown" }
    | { state: "fresh"; count: number; measuredAt: string; freshForMs: number };
  lastChange: RoomMonitorChange | null;
};

export type RoomReadKey = { id: string; scopes: RoomReadScope[]; expiresAt: string };
export type IssuedRoomReadKey = RoomReadKey & { token: string };

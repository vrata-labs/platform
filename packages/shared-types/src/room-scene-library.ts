export const MAX_ROOM_SCENE_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_ROOM_SCENE_VERSIONS = 8;
export const MAX_ROOM_SCENE_LIBRARY_BYTES = 200 * 1024 * 1024;
export const ROOM_SCENE_VERSION_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
export const ROOM_SCENE_HASH_PATTERN = /^[a-f0-9]{64}$/;

export function roomSceneManifestPath(roomId: string, hash: string): string {
  return `/api/rooms/${encodeURIComponent(roomId)}/scene-files/${hash}/scene.json`;
}

export function roomSceneHashFromManifestPath(roomId: string, url?: string | null): string | null {
  const hash = url?.split("/")[5];
  return hash && ROOM_SCENE_HASH_PATTERN.test(hash) && url === roomSceneManifestPath(roomId, hash) ? hash : null;
}

export type RoomSceneChoice =
  | { source: "library"; archiveSha256: string }
  | { source: "catalog"; bundleId: string; version: string };

export type ActiveRoomScene = RoomSceneChoice | { source: "legacy" } | null;

export type RoomSceneBindingTarget = RoomSceneChoice | { source: "original" };

export type RoomSceneBinding = {
  revision: string;
  active: ActiveRoomScene;
  restriction: "reference-template" | "managed" | "room-unavailable" | null;
  canRestoreOriginal?: boolean;
  originalArchiveSha256?: string;
};

export type ChangeRoomScene = {
  expectedRevision: string;
  expectedActive: ActiveRoomScene;
  target: RoomSceneBindingTarget;
};

export type RoomSceneVersion = {
  version: string;
  archiveSha256: string;
  sizeBytes: number;
  status: "validated" | "pending-approval" | "approved" | "connected";
  warnings: string[];
};

export type RoomSceneLibrary = {
  uploadAllowed: boolean;
  canDeleteUnused?: boolean;
  items: RoomSceneVersion[];
  binding: RoomSceneBinding;
  catalog: Extract<RoomSceneChoice, { source: "catalog" }>[];
};

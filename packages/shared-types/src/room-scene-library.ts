export const MAX_ROOM_SCENE_ZIP_BYTES = 50 * 1024 * 1024;
export const MAX_ROOM_SCENE_VERSIONS = 8;
export const MAX_ROOM_SCENE_LIBRARY_BYTES = 200 * 1024 * 1024;
export const ROOM_SCENE_VERSION_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

export type RoomSceneVersion = {
  version: string;
  archiveSha256: string;
  sizeBytes: number;
  status: "validated" | "pending-approval";
  warnings: string[];
};

export type RoomSceneLibrary = {
  uploadAllowed: boolean;
  items: RoomSceneVersion[];
};

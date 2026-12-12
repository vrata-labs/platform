import type { RoomPermission, RoomRole } from "@vrata/shared-types";
import type { RoomPresenceMark } from "./room-page-presence.js";

export interface PresenceRecord {
  participantId: string;
  displayName: string;
  role?: RoomRole;
  permissions?: RoomPermission[];
  mode: "desktop" | "mobile" | "vr";
  rootTransform: { x: number; y: number; z: number; yaw?: number; pitch?: number; roll?: number };
  headTransform?: { x: number; y: number; z: number; yaw?: number; pitch?: number; roll?: number };
  bodyTransform?: { x: number; y: number; z: number; yaw?: number; pitch?: number; roll?: number };
  audioJoined?: boolean;
  muted: boolean;
  speaking?: boolean;
  activeMedia: { audio: boolean; screenShare: boolean };
  seq?: number;
  clientTimeMs?: number;
  serverTimeMs?: number;
  updatedAt: string;
}

export function createRoomPresence(presenceByRoom: Map<string, Map<string, PresenceRecord>>, presenceTtlMs: number) {
  type Connection = { authEpoch: number | null; expiresAt: number; record: PresenceRecord | null };
  const connections = new Map<string, Map<string, Map<string, Connection>>>();

  function projectConnections(roomId: string, at: number): void {
    const participants = connections.get(roomId);
    if (!participants) return;
    for (const [id, tabs] of participants) {
      let latest: PresenceRecord | null = null;
      for (const [key, tab] of tabs) {
        if (tab.expiresAt <= at) tabs.delete(key);
        else if (tab.record && (!latest || tab.record.updatedAt >= latest.updatedAt)) latest = tab.record;
      }
      if (latest) {
        const room = presenceByRoom.get(roomId) ?? new Map<string, PresenceRecord>();
        room.set(id, latest);
        presenceByRoom.set(roomId, room);
      } else {
        presenceByRoom.get(roomId)?.delete(id);
      }
      if (!tabs.size) participants.delete(id);
    }
    if (!participants.size) connections.delete(roomId);
  }

  function updateConnection(roomId: string, mark: RoomPresenceMark, record: PresenceRecord | null): void {
    const now = Date.now();
    if (mark.sessionDeadlineMs <= now) return;
    const participants = connections.get(roomId) ?? new Map<string, Map<string, Connection>>();
    const tabs = participants.get(mark.participantId) ?? new Map<string, Connection>();
    const previous = tabs.get(mark.connectionId);
    const sameGeneration = previous?.authEpoch === mark.authEpoch;
    if (record && sameGeneration && previous.record === null && previous.expiresAt > now) return;
    if (!record && mark.connectionId.startsWith("session:")) tabs.delete(mark.connectionId);
    else {
      const deadline = record ? Math.min(mark.sessionDeadlineMs, now + presenceTtlMs) : mark.sessionDeadlineMs;
      tabs.set(mark.connectionId, { authEpoch: mark.authEpoch, record,
        expiresAt: sameGeneration ? Math.max(deadline, previous.expiresAt) : deadline });
    }
    participants.set(mark.participantId, tabs);
    connections.set(roomId, participants);
    cleanupPresence(roomId);
  }

  /** Whether this API still holds the tab locally, e.g. after its shared mark could not be stored. */
  function hasConnection(roomId: string, mark: RoomPresenceMark): boolean {
    return connections.get(roomId)?.get(mark.participantId)?.has(mark.connectionId) ?? false;
  }

  function cleanupPresence(roomId: string): void {
    if (connections.has(roomId)) projectConnections(roomId, Date.now());
    const roomPresence = presenceByRoom.get(roomId);
    if (!roomPresence) return;
    const now = Date.now();
    for (const [participantId, state] of roomPresence.entries()) {
      if (now - Date.parse(state.updatedAt) > presenceTtlMs) roomPresence.delete(participantId);
    }
    if (roomPresence.size === 0) presenceByRoom.delete(roomId);
  }

  function getPresence(roomId: string): PresenceRecord[] {
    cleanupPresence(roomId);
    return Array.from(presenceByRoom.get(roomId)?.values() ?? []);
  }

  function upsertPresence(roomId: string, participantId: string, payload: PresenceRecord): void {
    cleanupPresence(roomId);
    const roomPresence = presenceByRoom.get(roomId) ?? new Map<string, PresenceRecord>();
    roomPresence.set(participantId, payload);
    presenceByRoom.set(roomId, roomPresence);
  }

  function deletePresence(roomId: string, participantId: string): void {
    presenceByRoom.get(roomId)?.delete(participantId);
    connections.get(roomId)?.delete(participantId);
  }

  function clearRoom(roomId: string): void {
    presenceByRoom.delete(roomId);
    connections.delete(roomId);
  }

  function cleanupAllPresence(): void {
    for (const roomId of new Set([...presenceByRoom.keys(), ...connections.keys()])) {
      cleanupPresence(roomId);
    }
  }

  function activeParticipantCount(): number {
    cleanupAllPresence();
    let total = 0;
    for (const roomPresence of presenceByRoom.values()) {
      total += roomPresence.size;
    }
    return total;
  }

  return { getPresence, upsertPresence, updateConnection, hasConnection, deletePresence, clearRoom, cleanupAllPresence, activeParticipantCount };
}

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { IssuedRoomReadKey, RoomReadKey, RoomReadScope } from "@vrata/shared-types";

import { roomFenceTransaction } from "./identity/fence-transaction.js";
import { pageSecret, pageSecretHash } from "./portal-page-login.js";
import { canUseRoomReadKeys, selectExternalRead, type ExternalRead, type ExternalSelection } from "./room-monitor.js";
import type { RoomPageSource } from "./storage-contracts.js";
import { readRoomPageImage } from "./storage-room-page-settings.js";

export const MAX_READ_KEY_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const MAX_ACTIVE_KEYS = 16;
const POLLS_PER_WINDOW = 60;
const WINDOW_MS = 60_000;

export type ReadKeyCommand =
  | { type: "list" }
  | { type: "issue"; scopes: RoomReadScope[]; expiresInSeconds: number }
  | { type: "revoke"; id: string };
export type ReadKeyResult =
  | { type: "list"; items: RoomReadKey[] }
  | { type: "issued"; key: IssuedRoomReadKey }
  | { type: "revoked" }
  | { type: "limit" };
export type AuthorizedReadKeyResult = ReadKeyResult & { actorId: string };
type ReadResult = "ok" | "unauthorized" | "forbidden" | "hidden" | { retryAfter: number };
type Release = (room: RoomPageSource, selection: ExternalSelection, image?: Buffer) => void;
type PollBudget = { windowUntil: number; used: number };
type KeyRecord = RoomReadKey & PollBudget;
type PresenceFields = { showCount: boolean; showNames: boolean };
type Enrich<T> = (roomId: string, room: RoomPageSource, presence: PresenceFields, monitor: boolean) => T;

export interface RoomReadKeys {
  read(roomId: string, hash: string, read: ExternalRead, release: Release): Promise<ReadResult>;
}

function issueKey(command: Extract<ReadKeyCommand, { type: "issue" }>, at: number): IssuedRoomReadKey {
  return { id: randomUUID(), scopes: command.scopes, expiresAt: new Date(at + command.expiresInSeconds * 1000).toISOString(),
    token: pageSecret("rk1") };
}

function consumePoll(key: PollBudget, at: number): number | null {
  if (key.windowUntil <= at) {
    key.windowUntil = at + WINDOW_MS;
    key.used = 0;
  }
  if (key.used >= POLLS_PER_WINDOW) return Math.ceil((key.windowUntil - at) / 1000);
  key.used++;
  return null;
}

export function createMemoryRoomReadKeys(source: (id: string) => RoomPageSource | null, now: () => number,
  enrich: Enrich<RoomPageSource>, image: (roomId: string, id: string) => Buffer | undefined) {
  const rooms = new Map<string, Map<string, KeyRecord>>();
  return {
    deleteRoom(roomId: string) { rooms.delete(roomId); },
    manage(roomId: string, command: ReadKeyCommand): ReadKeyResult {
      const keys = rooms.get(roomId) ?? new Map<string, KeyRecord>();
      const at = now();
      for (const [hash, key] of keys) {
        if (Date.parse(key.expiresAt) <= at || (command.type === "revoke" && key.id === command.id)) keys.delete(hash);
      }
      if (command.type === "revoke") return { type: "revoked" };
      if (command.type === "list") {
        return { type: "list", items: [...keys.values()].map(({ id, scopes, expiresAt }) => ({ id, scopes, expiresAt })) };
      }
      if (keys.size >= MAX_ACTIVE_KEYS) return { type: "limit" };
      const key = issueKey(command, at);
      const { token, ...metadata } = key;
      const hash = pageSecretHash(token);
      keys.set(hash, { ...metadata, windowUntil: 0, used: 0 });
      rooms.set(roomId, keys);
      return { type: "issued", key };
    },
    async read(roomId: string, hash: string, read: ExternalRead, release: Release): Promise<ReadResult> {
      const key = rooms.get(roomId)?.get(hash);
      const at = now();
      if (!key || Date.parse(key.expiresAt) <= at) return "unauthorized";
      const room = source(roomId);
      if (!room || !canUseRoomReadKeys(room)) return "unauthorized";
      const retryAfter = consumePoll(key, at);
      if (retryAfter !== null) return { retryAfter };
      const selection = selectExternalRead(room, key.scopes, read);
      if (typeof selection === "string") return selection;
      const bytes = selection.imageId ? image(roomId, selection.imageId) : undefined;
      if (selection.imageId && !bytes) return "hidden";
      const snapshot = enrich(roomId, room, { showCount: selection.count, showNames: selection.names }, selection.monitor && !read.head);
      release(snapshot, selection, bytes);
      return "ok";
    }
  } satisfies RoomReadKeys & { manage(roomId: string, command: ReadKeyCommand): ReadKeyResult; deleteRoom(roomId: string): void };
}

/** Call under a live owner page session and the room write lock. */
export async function managePostgresRoomReadKeys(client: PoolClient, roomId: string, command: ReadKeyCommand, at: number): Promise<ReadKeyResult> {
  const now = new Date(at);
  if (command.type === "list") {
    const { rows } = await client.query<Omit<RoomReadKey, "expiresAt"> & { expiresAt: Date }>(
      `select key_id as id, scopes, expires_at as "expiresAt" from room_read_keys where room_id=$1 and expires_at>$2 order by expires_at, key_id`,
      [roomId, now]);
    return { type: "list", items: rows.map(row => ({ ...row, expiresAt: row.expiresAt.toISOString() })) };
  }
  if (command.type === "revoke") {
    await client.query("delete from room_read_keys where room_id=$1 and key_id=$2", [roomId, command.id]);
    return { type: "revoked" };
  }
  await client.query("delete from room_read_keys where room_id=$1 and expires_at<=$2", [roomId, now]);
  const { rowCount } = await client.query("select 1 from room_read_keys where room_id=$1 limit $2", [roomId, MAX_ACTIVE_KEYS]);
  if (rowCount === MAX_ACTIVE_KEYS) return { type: "limit" };
  const key = issueKey(command, at);
  await client.query("insert into room_read_keys (room_id,key_id,token_hash,scopes,expires_at) values ($1,$2,$3,$4,$5)",
    [roomId, key.id, pageSecretHash(key.token), key.scopes, key.expiresAt]);
  return { type: "issued", key };
}

export function createPostgresRoomReadKeys(pool: Pool, now: () => number,
  source: (client: PoolClient, id: string) => Promise<RoomPageSource | null>,
  enrich: (client: PoolClient, ...args: Parameters<Enrich<unknown>>) => Promise<RoomPageSource>): RoomReadKeys {
  return {
    read(roomId, hash, read, release) {
      return roomFenceTransaction<ReadResult>(pool, {}, async (client, checkAlive) => {
        const locked = await client.query("select 1 from rooms where room_id=$1 for share", [roomId]);
        if (!locked.rowCount) return "unauthorized";
        // Managed lifecycle updates can lock just the integration row. Use the same order as page sessions.
        const { rows: [managed] } = await client.query<{ status: string; cutoff: Date }>(`
          select status, access_until + grace_seconds * interval '1 second' as cutoff
          from integration_rooms where room_id=$1 for share`, [roomId]);
        if (managed && managed.status !== "active" && managed.status !== "paused") return "unauthorized";
        const { rows: [key] } = await client.query<{ scopes: RoomReadScope[]; expiresAt: Date; windowUntil: Date; used: number }>(`
          select scopes, expires_at as "expiresAt", window_until as "windowUntil", used
          from room_read_keys where room_id=$1 and token_hash=$2 for update`, [roomId, hash]);
        const at = now();
        const deadline = Math.min(key?.expiresAt.getTime() ?? 0, managed?.cutoff.getTime() ?? Infinity);
        if (!key || deadline <= at) return "unauthorized";
        const budget = { used: key.used, windowUntil: key.windowUntil.getTime() };
        const retryAfter = consumePoll(budget, at);
        if (retryAfter !== null) return { retryAfter };
        await client.query("update room_read_keys set window_until=$2, used=$3 where token_hash=$1",
          [hash, new Date(budget.windowUntil), budget.used]);
        const sourceRoom = await source(client, roomId);
        if (!sourceRoom || !canUseRoomReadKeys(sourceRoom)) return "unauthorized";
        const room = managed?.status === "paused" ? { ...sourceRoom, disabled: true } : sourceRoom;
        const selection = selectExternalRead(room, key.scopes, read);
        if (typeof selection === "string") return selection;
        const bytes = selection.imageId ? await readRoomPageImage(client, roomId, selection.imageId) : null;
        if (selection.imageId && !bytes) return "hidden";
        const snapshot = await enrich(client, roomId, room,
          { showCount: selection.count, showNames: selection.names }, selection.monitor && !read.head);
        checkAlive();
        if (deadline <= now()) return "unauthorized";
        release(snapshot, selection, bytes ?? undefined);
        return "ok";
      });
    }
  };
}

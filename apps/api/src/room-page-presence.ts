import type { Pool, PoolClient } from "pg";

import type { RoomPageSettings } from "./storage-contracts.js";

const configuredTtl = Number.parseInt(process.env.PRESENCE_TTL_MS ?? "15000", 10);
export const ROOM_PRESENCE_TTL_MS = Number.isSafeInteger(configuredTtl) && configuredTtl > 0 ? configuredTtl : 15_000;
const POLL_AFTER_MS = Math.min(5_000, Math.max(1, Math.floor(ROOM_PRESENCE_TTL_MS / 2)));
const MAX_NAMES = 200;
const MAX_CONNECTIONS_PER_PARTICIPANT = 16;
// A departed tab keeps its tombstone until its session ends, so a delayed heartbeat never brings it back. Past this
// many tombstones the participant opens no new tab until older ones expire; none is evicted early.
const MAX_DEPARTED_PER_PARTICIPANT = 256;

export type RoomPresenceMark = {
  participantId: string;
  connectionId: string;
  identityId: string | null;
  authEpoch: number | null;
  displayName: string | null;
  sessionDeadlineMs: number;
};

type Lease = RoomPresenceMark & { expiresAtMs: number; left: boolean };
type Presences = Pick<RoomPageSettings, "showCount" | "showNames">;
export type RoomPresenceSummary =
  | { state: "unknown"; pollAfterMs: number }
  | { state: "fresh"; measuredAt: string; freshForMs: number; pollAfterMs: number; count?: number; names?: string[] };

export function presenceRequested(settings: Presences | null): settings is Presences {
  return !!settings && (settings.showCount || settings.showNames);
}

export function publicDisplayName(value: string, participantId: string, identityId?: string): string | null {
  const name = value.replace(/[\p{Cc}\p{Cf}\p{Surrogate}]/gu, "").trim();
  return name && name !== participantId && name !== identityId ? Array.from(name).slice(0, 80).join("") : null;
}

export function unknownPagePresence(): RoomPresenceSummary {
  return { state: "unknown", pollAfterMs: POLL_AFTER_MS };
}

function projectPresence(settings: Presences, measuredAt: number, count: number, expiresAtMs: number | null,
  names: string[]): RoomPresenceSummary {
  if (settings.showNames && names.length > MAX_NAMES) return unknownPagePresence();
  const validUntil = Math.min(measuredAt + ROOM_PRESENCE_TTL_MS, expiresAtMs ?? Infinity);
  return {
    state: "fresh", measuredAt: new Date(measuredAt).toISOString(),
    freshForMs: validUntil - measuredAt, pollAfterMs: POLL_AFTER_MS,
    ...(settings.showCount ? { count } : {}), ...(settings.showNames ? { names } : {})
  };
}

export function createMemoryPagePresence(now: () => number) {
  const startedAt = now();
  const rooms = new Map<string, Map<string, Lease>>();
  function prune(roomId: string, at: number): void {
    const leases = rooms.get(roomId);
    if (!leases) return;
    for (const [id, lease] of leases) if (lease.expiresAtMs <= at) leases.delete(id);
    if (leases.size === 0) rooms.delete(roomId);
  }
  function active(roomId: string, at: number, isCurrent: (mark: RoomPresenceMark) => boolean): Map<string, Lease> {
    const participants = new Map<string, Lease>();
    for (const lease of rooms.get(roomId)?.values() ?? []) {
      if (lease.left || lease.expiresAtMs <= at || !isCurrent(lease)) continue;
      const key = lease.identityId ?? lease.participantId;
      if ((participants.get(key)?.expiresAtMs ?? 0) < lease.expiresAtMs) participants.set(key, lease);
    }
    return participants;
  }
  return {
    write(roomId: string, mark: RoomPresenceMark, left: boolean): boolean {
      const at = now();
      if (mark.sessionDeadlineMs <= at) return false;
      prune(roomId, at);
      const leases = rooms.get(roomId) ?? new Map<string, Lease>();
      const key = JSON.stringify([mark.participantId, mark.connectionId]);
      if (left && mark.connectionId.startsWith("session:")) {
        leases.delete(key);
        return true;
      }
      const previous = leases.get(key);
      if (!previous) {
        if (left) return false;
        let active = 0, departed = 0;
        for (const lease of leases.values()) {
          if (lease.participantId !== mark.participantId) continue;
          if (lease.left) departed++;
          else active++;
        }
        if (active >= MAX_CONNECTIONS_PER_PARTICIPANT || departed >= MAX_DEPARTED_PER_PARTICIPANT) return false;
      }
      const sameGeneration = previous && previous.authEpoch === mark.authEpoch;
      if (previous?.left && sameGeneration && !left) return false;
      const deadline = left ? mark.sessionDeadlineMs : Math.min(mark.sessionDeadlineMs, at + ROOM_PRESENCE_TTL_MS);
      const expiresAtMs = sameGeneration ? Math.max(previous.expiresAtMs, deadline) : deadline;
      leases.set(key, { ...mark, displayName: left ? null : mark.displayName, left, expiresAtMs });
      rooms.set(roomId, leases);
      return true;
    },
    read(roomId: string, settings: Presences, isCurrent: (mark: RoomPresenceMark) => boolean): RoomPresenceSummary {
      const at = now();
      if (at - startedAt < ROOM_PRESENCE_TTL_MS) return unknownPagePresence();
      const participants = active(roomId, at, isCurrent);
      let expiresAtMs = Infinity;
      const names: string[] = [];
      for (const participant of participants.values()) {
        expiresAtMs = Math.min(expiresAtMs, participant.expiresAtMs);
        if (settings.showNames && participant.displayName !== null) names.push(participant.displayName);
      }
      return projectPresence(settings, at, participants.size, expiresAtMs, names.sort());
    },
    participants(roomId: string, isCurrent: (mark: RoomPresenceMark) => boolean) {
      return [...active(roomId, now(), isCurrent).values()].map(({ participantId, displayName }) => ({ participantId, displayName }));
    },
    prune(): void {
      const at = now();
      for (const id of rooms.keys()) prune(id, at);
    },
    deleteRoom(roomId: string): void { rooms.delete(roomId); }
  };
}

export async function writePostgresPagePresence(client: PoolClient, roomId: string, mark: RoomPresenceMark, left: boolean): Promise<boolean> {
  // The caller already owns the room fence; serialize registration only for this participant.
  await client.query("select pg_advisory_xact_lock(hashtext('room-page-presence:' || $1),hashtext($2))",
    [roomId, mark.participantId]);
  if (left && mark.connectionId.startsWith("session:")) {
    await client.query("delete from room_page_presence where room_id=$1 and participant_id=$2 and connection_id=$3",
      [roomId, mark.participantId, mark.connectionId]);
    return true;
  }
  const result = await client.query(`insert into room_page_presence
    (room_id, participant_id, connection_id, identity_id, auth_epoch, display_name, expires_at, departed)
    select $1, $2, $3, $4, $5, case when $8 then null else $6 end,
           case when $8 then $7 else least($7, statement_timestamp() + $9 * interval '1 millisecond') end, $8
     where $7::timestamptz > statement_timestamp()
       and (exists (select 1 from room_page_presence where room_id=$1 and participant_id=$2 and connection_id=$3
         and expires_at > statement_timestamp())
         or (not $8 and (select count(*) filter (where not departed) < $10 and count(*) filter (where departed) < $11
           from room_page_presence where room_id=$1 and participant_id=$2 and expires_at > statement_timestamp())))
    on conflict (room_id, participant_id, connection_id) do update
    set identity_id=excluded.identity_id, auth_epoch=excluded.auth_epoch, display_name=excluded.display_name,
        expires_at=case when room_page_presence.auth_epoch is not distinct from excluded.auth_epoch
                        then greatest(room_page_presence.expires_at, excluded.expires_at) else excluded.expires_at end,
        departed=excluded.departed
     where not room_page_presence.departed or excluded.departed or room_page_presence.expires_at <= statement_timestamp()
        or room_page_presence.auth_epoch is distinct from excluded.auth_epoch`,
   [roomId, mark.participantId, mark.connectionId, mark.identityId, mark.authEpoch, mark.displayName,
     new Date(mark.sessionDeadlineMs), left, ROOM_PRESENCE_TTL_MS, MAX_CONNECTIONS_PER_PARTICIPANT,
     MAX_DEPARTED_PER_PARTICIPANT]);
  return result.rowCount === 1;
}

const ACTIVE_PRESENCE_SQL = `
      with active as (
        select distinct on (coalesce(p.identity_id, p.participant_id))
               p.participant_id, case when $2 then p.display_name end as display_name, p.expires_at
          from room_page_presence p
          join rooms r using (room_id)
          cross join room_identity_protocol_policy policy
          left join room_identity_authority_v2 a on a.room_id=p.room_id and a.tenant_id=r.tenant_id
          left join room_identities_v2 i on i.room_id=p.room_id and i.tenant_id=r.tenant_id and i.identity_id=p.identity_id
          left join integration_rooms ir on ir.room_id=p.room_id
          left join integration_grants g on g.room_id=p.room_id and g.tenant_id=r.tenant_id and g.grant_id::text=i.provenance->>'grantId'
         where p.room_id=$1 and policy.singleton and not p.departed and p.expires_at > statement_timestamp()
           and r.status <> 'disabled' and r.disabled_at is null
           and nullif(coalesce(a.lifecycle, r.session_control)->>'endedAt','') is null
           and not coalesce(coalesce(a.lifecycle, r.session_control)->'removedParticipants' ? p.participant_id, false)
           and (ir.room_id is null or (ir.status='active' and ir.access_until + ir.grace_seconds * interval '1 second' > statement_timestamp()))
           and ((p.identity_id is null and policy.minimum_protocol=1 and a.room_id is null) or
                (policy.minimum_protocol>=2 and i.participant_id=p.participant_id and i.auth_epoch=p.auth_epoch and i.revoked_at is null
                 and (i.provenance->>'kind' not in ('grant','managed-room-administrator','operator-custom-room-administrator')
                   or g.grant_id is not null and g.revoked_at is null)))
          order by coalesce(p.identity_id, p.participant_id), p.expires_at desc, p.connection_id
      )`;

export async function readPostgresPageParticipants(client: PoolClient, roomId: string) {
  const { rows } = await client.query<{ participantId: string; displayName: string | null }>(`${ACTIVE_PRESENCE_SQL}
    select participant_id as "participantId", display_name as "displayName" from active order by display_name, participant_id`,
  [roomId, true]);
  return rows;
}

export async function readPostgresPagePresence(client: PoolClient, roomId: string, settings: Presences): Promise<RoomPresenceSummary> {
  // This optional read must not abort the transaction that authorizes the card.
  await client.query("savepoint room_page_presence_read");
  try {
    const { rows: [snapshot] } = await client.query<{
      measured_at: Date; count: number; expires_at: Date | null; names: string[];
    }>(`${ACTIVE_PRESENCE_SQL}
      select statement_timestamp() as measured_at, count(*)::integer as count, min(expires_at) as expires_at,
             array(select display_name from active where display_name is not null order by display_name collate "C" limit $3) as names
        from active having exists (select 1 from room_identity_protocol_policy where singleton)`,
    [roomId, settings.showNames, MAX_NAMES + 1]);
    await client.query("release savepoint room_page_presence_read");
    return snapshot ? projectPresence(settings, snapshot.measured_at.getTime(), snapshot.count,
      snapshot.expires_at?.getTime() ?? null, snapshot.names) : unknownPagePresence();
  } catch {
    await client.query("rollback to savepoint room_page_presence_read");
    await client.query("release savepoint room_page_presence_read");
    return unknownPagePresence();
  }
}

export async function prunePostgresPagePresence(pool: Pool): Promise<void> {
  await pool.query(`delete from room_page_presence where (room_id, participant_id, connection_id) in (
    select room_id, participant_id, connection_id from room_page_presence
    where expires_at <= statement_timestamp() order by expires_at limit 5000 for update skip locked
  )`);
}

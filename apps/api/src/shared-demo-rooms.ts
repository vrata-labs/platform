import type { Pool, PoolClient } from "pg";
import type { RoomTemplateVersionContractV1 } from "@vrata/shared-types";

import { IdentityStorageError, type RoomIdentityRecord, type RoomIdentityScope } from "./identity/contracts.js";
import { ROOM_PRESENCE_TTL_MS, type RoomPresenceMark } from "./room-page-presence.js";

type DemoBinding = { catalogId: string; templateId: string; templateVersion: string; guestLimit: number | null };
const CATALOG_ID = /^[a-z][a-z0-9-]{0,47}$/;

export function readSharedDemoBindings(raw: string | undefined): DemoBinding[] {
  if (!raw?.trim()) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("invalid_shared_demo_rooms");
  const ids = new Set<string>();
  return parsed.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || !("catalogId" in entry) || !("templateId" in entry) || !("templateVersion" in entry)
      || typeof entry.catalogId !== "string" || !CATALOG_ID.test(entry.catalogId) || ids.has(entry.catalogId)
      || typeof entry.templateId !== "string" || !CATALOG_ID.test(entry.templateId)
      || typeof entry.templateVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(entry.templateVersion)) {
      throw new Error("invalid_shared_demo_room_binding");
    }
    const guestLimit = "guestLimit" in entry ? entry.guestLimit : null;
    // The limit is stored in a PostgreSQL integer column.
    if (guestLimit !== null && (typeof guestLimit !== "number" || !Number.isInteger(guestLimit) || guestLimit < 1 || guestLimit > 2_147_483_647)) {
      throw new Error(`invalid_shared_demo_guest_limit:${entry.catalogId}`);
    }
    ids.add(entry.catalogId);
    return { catalogId: entry.catalogId, templateId: entry.templateId, templateVersion: entry.templateVersion, guestLimit };
  });
}

export function resolveSharedDemoTemplate(binding: DemoBinding, versions: RoomTemplateVersionContractV1[]): RoomTemplateVersionContractV1 {
  const source = versions.find(template => template.templateId === binding.templateId && template.version === binding.templateVersion);
  if (!source) throw new Error(`shared_demo_template_missing:${binding.catalogId}`);
  if (source.defaults.roomType === "standard") return source;
  // The scene and its lock are unchanged. Only the internal template describes a
  // standard room; the owner's personal template retains all of its access rules.
  const copy = structuredClone(source);
  copy.templateId = `shared-demo-${source.templateId}`;
  copy.scene.templateId = copy.templateId;
  copy.defaults.roomType = "standard";
  copy.defaults.visibility = "unlisted";
  return copy;
}

export async function installSharedDemoSchema(client: PoolClient): Promise<void> {
  await client.query(`
    create table if not exists shared_demo_rooms (
      room_id text primary key references rooms(room_id) on delete cascade,
      catalog_id text unique not null,
      capacity integer check (capacity > 0),
      scene_release_id text not null,
      enabled boolean not null,
      media_epoch uuid not null default gen_random_uuid()
    );
    alter table shared_demo_rooms alter column capacity drop not null;
    alter table shared_demo_rooms add column if not exists media_epoch uuid not null default gen_random_uuid();
    create table if not exists shared_demo_visits (
      room_id text not null references shared_demo_rooms(room_id) on delete cascade,
      identity_id text not null,
      participant_id text not null,
      display_name text not null,
      created_at timestamptz not null,
      expires_at timestamptz not null,
      primary key (room_id, identity_id),
      unique (room_id, participant_id)
    );
  `);
}

/** Callers hold the room lock for the entire admission, including insertion of the identity. */
export async function reserveSharedDemoVisit(client: PoolClient, roomId: string): Promise<number> {
  const { rows: [room] } = await client.query<{ capacity: number | null; enabled: boolean }>(
    "select capacity, enabled from shared_demo_rooms where room_id=$1 for share", [roomId]);
  if (!room?.enabled) throw new IdentityStorageError("identity_forbidden");
  // Visits are disposable. Durable room identities never contain a demo
  // visitor, so a rollback cannot resolve one as an ordinary guest.
  await client.query(`delete from shared_demo_visits
    where room_id=$1 and expires_at <= statement_timestamp()`, [roomId]);
  const { rows: [visit] } = await client.query<{ full: boolean; initial_until: Date }>(`
    select $3::integer is not null and count(*) >= $3 as full,
           statement_timestamp() + $2 * interval '1 millisecond' as initial_until
       from shared_demo_visits where room_id=$1 and expires_at > statement_timestamp()`,
  [roomId, ROOM_PRESENCE_TTL_MS * 4, room.capacity]);
  if (visit.full) throw new IdentityStorageError("shared_demo_full");
  return visit.initial_until.getTime();
}

export async function insertSharedDemoVisit(client: PoolClient, identity: RoomIdentityRecord, expiresAtMs: number): Promise<void> {
  await client.query(`insert into shared_demo_visits (room_id, identity_id, participant_id, display_name, created_at, expires_at)
    values ($1,$2,$3,$4,$5,$6)`, [identity.roomId, identity.identityId, identity.participantId, identity.displayName,
    identity.createdAt, new Date(expiresAtMs)]);
}

export async function loadSharedDemoVisits(client: PoolClient, scope: RoomIdentityScope, ids: string[], participantIds: string[]) {
  const { rows } = await client.query<{ identity_id: string; participant_id: string; display_name: string; created_at: Date }>(`
    select identity_id, participant_id, display_name, created_at from shared_demo_visits
      where room_id=$1 and expires_at > statement_timestamp()
        and (identity_id=any($2::text[]) or participant_id=any($3::text[]))`, [scope.roomId, ids, participantIds]);
  return new Map<string, RoomIdentityRecord>(rows.map(row => [row.identity_id, {
    ...scope, identityId: row.identity_id, participantId: row.participant_id, displayName: row.display_name,
    authEpoch: 1, baseRole: "guest", provenance: { kind: "guest" }, createdAt: row.created_at.toISOString(), revokedAt: null
  }]));
}

/** Called under the same room and participant locks as the presence write. */
export async function refreshSharedDemoVisit(client: PoolClient, roomId: string, mark: RoomPresenceMark): Promise<void> {
  const updated = await client.query(`
    update shared_demo_visits v
       set expires_at = coalesce((
         select max(p.expires_at) from room_page_presence p
           where p.room_id=v.room_id and p.participant_id=v.participant_id
             and p.identity_id=v.identity_id and p.auth_epoch=$4
             and not p.departed and p.expires_at > statement_timestamp()
        ), statement_timestamp())
      where v.room_id=$1 and v.identity_id=$2 and v.participant_id=$3 and v.expires_at > statement_timestamp()`,
  [roomId, mark.identityId, mark.participantId, mark.authEpoch]);
  if (updated.rowCount !== 1) throw new IdentityStorageError("identity_not_active");
}

export async function readSharedDemoStatus(pool: Pool | PoolClient, catalogId: string) {
  const { rows: [room] } = await pool.query<{ roomId: string; sceneReleaseId: string; capacity: number | null; count: number; available: boolean }>(`
    select d.room_id as "roomId", d.scene_release_id as "sceneReleaseId", d.capacity,
           occupied.count, d.capacity is null or occupied.reserved < d.capacity as available
       from shared_demo_rooms d join rooms r using (room_id)
       join room_identity_protocol_policy policy on policy.singleton and policy.minimum_protocol >= 2 and policy.media_codec = 3
       left join room_identity_authority_v2 a on a.room_id=r.room_id and a.tenant_id=r.tenant_id
       cross join lateral (
         select count(*) as reserved, count(*) filter (where exists (
           select 1 from room_page_presence p where p.room_id=v.room_id and p.participant_id=v.participant_id
             and p.identity_id=v.identity_id and p.auth_epoch=1 and not p.departed and p.expires_at > statement_timestamp()
         ))::integer as count
           from shared_demo_visits v where v.room_id=d.room_id and v.expires_at > statement_timestamp()
       ) occupied
      where d.catalog_id=$1 and d.enabled and r.status='active' and r.disabled_at is null
        and r.room_type='standard' and r.visibility='unlisted' and not r.guest_allowed
        and coalesce(a.lifecycle,r.session_control)->>'endedAt' is null
       and coalesce(a.lifecycle,r.session_control)->>'lockedAt' is null`, [catalogId]);
  return room ?? null;
}

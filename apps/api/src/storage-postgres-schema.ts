import type { PoolClient } from "pg";
import { MAX_ROOM_SCENE_ZIP_BYTES } from "@vrata/shared-types";

import { MAX_PAGE_IMAGES, MAX_PAGE_IMAGE_BYTES } from "./room-page-images.js";

const DEFAULT_AVATAR_CONFIG_JSON = '{"avatarsEnabled":true,"avatarCatalogUrl":"/assets/avatars/catalog.v1.json","avatarQualityProfile":"desktop-standard","avatarFallbackCapsulesEnabled":true,"avatarSeatsEnabled":true}' as const;
export const DEFAULT_SESSION_CONTROL_JSON = '{"hostParticipantId":null,"presenterParticipantId":null,"presenterGrantedAt":null,"presenterGrantedBy":null,"presenterRevokedAt":null,"presenterRevokedBy":null,"lockedAt":null,"lockedBy":null,"endedAt":null,"endedBy":null,"removedParticipants":{}}' as const;
export const DEFAULT_PERSONAL_STATE_JSON = '{}' as const;

export async function installRoomPageSchema(client: PoolClient): Promise<void> {
  await client.query(`
    alter table rooms add column if not exists scene_binding_revision uuid not null default gen_random_uuid();
    alter table rooms add column if not exists original_scene jsonb;
    alter table rooms add column if not exists reference_scene_archive_url text;
    alter table rooms add column if not exists reference_scene_surfaces jsonb;
    alter table rooms add column if not exists personal_scene_tenant_quota boolean not null default false;
    create or replace function vrata_guard_room_catalog_scene() returns trigger language plpgsql as $$
    declare
      candidate_url text;
      has_catalog_match boolean;
      has_available_match boolean;
    begin
      for candidate_url in
        select distinct url from unnest(array[new.scene_bundle_url, new.original_scene->>'url']) as candidate(url)
          where url is not null and (tg_op = 'INSERT' or
            (url is distinct from old.scene_bundle_url and url is distinct from old.original_scene->>'url'))
          order by url
      loop
        -- Status changes take the conflicting row lock before checking room references.
        -- pg_dump can restore data with an empty search_path.
        execute format($query$
          select count(*) > 0, coalesce(bool_or(status is distinct from 'cleanup-ready'), false)
          from (select status from %I.scene_bundles where public_url = $1 order by bundle_id, version for share) versions
        $query$, tg_table_schema) into has_catalog_match, has_available_match using candidate_url;
        if has_catalog_match and not has_available_match then
          raise exception 'scene_bundle_version_unavailable' using errcode = '23514';
        end if;
      end loop;
      return new;
    end;
    $$;
    create or replace trigger guard_room_catalog_scene before insert or update of scene_bundle_url, original_scene on rooms
      for each row execute function vrata_guard_room_catalog_scene();
    create or replace function vrata_guard_catalog_cleanup() returns trigger language plpgsql as $$
    declare
      still_bound boolean;
    begin
      -- Also protect references when the previous API writes status during a rollback.
      execute format($query$
        select exists(select 1 from %I.rooms where scene_bundle_url = $1 or original_scene->>'url' = $1)
      $query$, tg_table_schema) into still_bound using old.public_url;
      if still_bound then
        raise exception 'scene_bundle_version_still_bound' using errcode = '23514';
      end if;
      return new;
    end;
    $$;
    create or replace trigger guard_catalog_cleanup before update of status on scene_bundles
      for each row when (new.status = 'cleanup-ready' and old.status is distinct from new.status)
      execute function vrata_guard_catalog_cleanup();
    create or replace function vrata_version_room_scene_binding() returns trigger language plpgsql as $$
    begin
      if old.scene_bundle_url is distinct from new.scene_bundle_url or old.original_scene is distinct from new.original_scene then
        new.scene_binding_revision := gen_random_uuid();
      end if;
      return new;
    end;
    $$;
    create or replace trigger version_room_scene_binding before update of scene_bundle_url, original_scene on rooms
      for each row execute function vrata_version_room_scene_binding();
    create or replace function vrata_version_reference_scene_binding() returns trigger language plpgsql as $$
    begin
      new.scene_binding_revision := gen_random_uuid();
      return new;
    end;
    $$;
    create or replace trigger version_reference_scene_binding before update of reference_scene_archive_url, reference_scene_surfaces on rooms
      for each row when (old.reference_scene_archive_url is distinct from new.reference_scene_archive_url
          or old.reference_scene_surfaces is distinct from new.reference_scene_surfaces)
      execute function vrata_version_reference_scene_binding();
    create or replace function vrata_revoke_room_scene_plugin_bindings() returns trigger language plpgsql as $$
    begin
      execute format($query$
        with next_revision as (
          update %1$I.room_plugin_state s set revision = s.revision + 1
          where s.tenant_id = $1 and s.room_id = $2 and exists (
            select 1 from %1$I.room_plugin_bindings b where b.tenant_id = s.tenant_id and b.room_id = s.room_id
              and b.enabled and b.descriptor #>> '{scene,contentHash}' is not null
          )
          returning tenant_id, room_id, revision
        )
        update %1$I.room_plugin_bindings b set enabled = false, generation = r.revision, binding_revision = r.revision
        from next_revision r where b.tenant_id = r.tenant_id and b.room_id = r.room_id
          and b.enabled and b.descriptor #>> '{scene,contentHash}' is not null
      $query$, tg_table_schema) using old.tenant_id, old.room_id;
      return new;
    end;
    $$;
    create or replace trigger revoke_room_scene_plugin_bindings
      after update of scene_bundle_url, reference_scene_archive_url on rooms for each row
      when (coalesce(old.reference_scene_archive_url, old.scene_bundle_url)
        is distinct from coalesce(new.reference_scene_archive_url, new.scene_bundle_url))
      execute function vrata_revoke_room_scene_plugin_bindings();
    create table if not exists room_page_settings (
      room_id text primary key references rooms(room_id) on delete cascade,
      visibility text not null check (visibility in ('public', 'authenticated')),
      description text not null default '',
      revision integer not null default 1 check (revision > 0)
    );
    alter table room_page_settings add column if not exists show_count boolean not null default false;
    alter table room_page_settings add column if not exists show_names boolean not null default false;
    create table if not exists room_page_images (
      room_id text not null references room_page_settings(room_id) on delete cascade,
      image_id uuid not null,
      position integer not null check (position >= 0 and position < ${MAX_PAGE_IMAGES}),
      alt text not null,
      checksum text not null,
      added_revision integer not null,
      thumbnail bytea not null check (octet_length(thumbnail) between 1 and ${MAX_PAGE_IMAGE_BYTES}),
      primary key (room_id, image_id),
      unique (room_id, checksum)
    );
    create table if not exists room_scene_versions (
      room_id text not null references rooms(room_id) on delete cascade,
      tenant_id text not null,
      version text not null check (version ~ '^[a-zA-Z0-9._-]{1,64}$'),
      archive_sha256 text not null check (archive_sha256 ~ '^[a-f0-9]{64}$'),
      size_bytes integer not null check (size_bytes between 1 and ${MAX_ROOM_SCENE_ZIP_BYTES}),
      warnings text[] not null,
      archive bytea not null check (octet_length(archive) = size_bytes),
      uploaded_at timestamptz not null default clock_timestamp(),
      primary key (room_id, tenant_id, version),
      unique (room_id, tenant_id, archive_sha256)
    );
    create table if not exists room_page_sessions (
      token_hash text primary key,
      room_id text not null references rooms(room_id) on delete cascade,
      tenant_id text not null,
      identity_id text not null,
      participant_id text not null,
      auth_epoch integer not null check (auth_epoch > 0),
      role text not null check (role in ('viewer', 'owner', 'administrator')),
      assignment_id text check ((role = 'administrator') = (assignment_id is not null)),
      expires_at_seconds bigint not null check (expires_at_seconds > 0),
      issued_at timestamptz not null default clock_timestamp()
    );
    create index if not exists room_page_sessions_room_expiry on room_page_sessions (room_id, expires_at_seconds);
    create index if not exists room_page_sessions_identity on room_page_sessions (room_id, identity_id, issued_at desc, token_hash);
    create table if not exists managed_room_page_credentials (
      credential_hash text primary key,
      room_id text not null references rooms(room_id) on delete cascade,
      tenant_id text not null,
      principal text not null,
      subject text not null,
      role text not null check (role in ('viewer', 'owner', 'administrator')),
      assignment_id uuid check ((role = 'administrator') = (assignment_id is not null)),
      challenge text,
      return_target text not null check (return_target in ('about', 'admin', 'embedded')),
      origin text not null,
      expires_at timestamptz not null,
      issued_at timestamptz not null default clock_timestamp()
    );
    create index if not exists managed_room_page_credentials_room_expiry on managed_room_page_credentials (room_id, expires_at);
    create index if not exists managed_room_page_credentials_subject
      on managed_room_page_credentials (room_id, subject, issued_at desc, credential_hash);
    create table if not exists room_page_presence (
      room_id text not null references rooms(room_id) on delete cascade,
      participant_id text not null,
      connection_id text not null,
      identity_id text,
      auth_epoch integer,
      display_name text check (char_length(display_name) <= 80),
      expires_at timestamptz not null,
      departed boolean not null,
      primary key (room_id, participant_id, connection_id)
    );
    create index if not exists room_page_presence_expiry on room_page_presence (expires_at);
    create table if not exists room_read_keys (
      token_hash text primary key,
      room_id text not null references rooms(room_id) on delete cascade,
      key_id uuid not null,
      scopes text[] not null check (cardinality(scopes) between 1 and 4 and
        scopes <@ array['page:read','count:read','names:read','monitor:read']),
      expires_at timestamptz not null,
      window_until timestamptz not null default 'epoch',
      used integer not null default 0 check (used between 0 and 60),
      unique (room_id, key_id)
    );
    create table if not exists room_monitor_changes (
      room_id text primary key references rooms(room_id) on delete cascade,
      operation text not null constraint room_monitor_operation_v2
        check (operation in ('page-settings','page-image','room-controls','scene-version','scene-binding','room-plugin')),
      result text not null check (result in ('updated','unchanged','conflict','rejected')),
      at timestamptz not null
    );
    do $page$ begin
      if exists (select 1 from pg_constraint where conrelid='room_monitor_changes'::regclass and conname='room_monitor_changes_operation_check') then
        alter table room_monitor_changes drop constraint room_monitor_changes_operation_check,
          add constraint room_monitor_operation_v2
          check (operation in ('page-settings','page-image','room-controls','scene-version','scene-binding','room-plugin'));
      end if;
    end $page$;
    create or replace function discard_room_read_keys() returns trigger language plpgsql as $page$
    begin
      delete from room_read_keys where room_id=old.room_id;
      if tg_table_name = 'room_identity_authority_v2' then
        if old.owner_identity_id is distinct from new.owner_identity_id then
          delete from room_page_sessions where room_id=old.room_id and identity_id=old.owner_identity_id and role='owner';
        end if;
      elsif tg_table_name = 'integration_rooms' then
        if old.owner_subject is distinct from new.owner_subject then
          delete from managed_room_page_credentials where room_id=old.room_id and subject=old.owner_subject and role='owner';
        end if;
      end if;
      return null;
    end; $page$;
    drop trigger if exists discard_room_read_keys_on_authority_change on room_identity_authority_v2;
    create trigger discard_room_read_keys_on_authority_change
      after update on room_identity_authority_v2 for each row
      when (old.owner_identity_id is distinct from new.owner_identity_id or
        (old.lifecycle->>'endedAt' is null and new.lifecycle->>'endedAt' is not null))
      execute function discard_room_read_keys();
  `);
}

export async function installManagedRoomReadKeyGuard(client: PoolClient): Promise<void> {
  await client.query(`
    drop trigger if exists discard_room_read_keys_on_managed_change on integration_rooms;
    create trigger discard_room_read_keys_on_managed_change
      after update on integration_rooms for each row
      when (old.owner_subject is distinct from new.owner_subject or (old.status <> 'closed' and new.status='closed'))
      execute function discard_room_read_keys();
  `);
}

// Keep the SQL text and execution order compatible with existing installations.
export async function ensurePostgresStorageSchema(client: PoolClient, installRoomExtensions: (client: PoolClient) => Promise<void>,
  requireNewRooms = false): Promise<void> {
  await client.query(`
      create table if not exists tenants (tenant_id text primary key, name text not null);
      create table if not exists templates (
        template_id text primary key,
        label text not null,
        asset_slots jsonb not null,
        current_version text,
        status text
      );
      create table if not exists template_versions (
        template_id text not null,
        version text not null,
        snapshot jsonb not null,
        content_hash text not null,
        created_at timestamptz not null default now(),
        constraint template_versions_pkey primary key (template_id, version),
        constraint template_versions_template_id_fkey foreign key (template_id) references templates(template_id)
      );
      create table ${requireNewRooms ? "" : "if not exists "}rooms (
        room_id text primary key,
        tenant_id text not null references tenants(tenant_id),
        template_id text not null references templates(template_id),
      template_version text,
      template_snapshot jsonb,
      name text not null,
      room_type text not null default 'standard',
      owner_participant_id text,
      status text not null default 'active',
      disabled_at timestamptz,
      disabled_by text,
      visibility text not null default 'public',
      scene_bundle_url text,
      features jsonb not null,
      asset_ids jsonb not null default '[]'::jsonb,
      theme jsonb not null default '{"primaryColor":"#5fc8ff","accentColor":"#163354"}'::jsonb,
      guest_allowed boolean not null default true,
        avatar_config jsonb not null default '{"avatarsEnabled":true,"avatarCatalogUrl":"/assets/avatars/catalog.v1.json","avatarQualityProfile":"desktop-standard","avatarFallbackCapsulesEnabled":true,"avatarSeatsEnabled":true}'::jsonb,
        session_control jsonb not null default '${DEFAULT_SESSION_CONTROL_JSON}'::jsonb,
        personal_state jsonb not null default '{}'::jsonb
       );
      alter table rooms alter column avatar_config set default '{"avatarsEnabled":true,"avatarCatalogUrl":"/assets/avatars/catalog.v1.json","avatarQualityProfile":"desktop-standard","avatarFallbackCapsulesEnabled":true,"avatarSeatsEnabled":true}'::jsonb;
      create table if not exists assets (
        asset_id text primary key,
        tenant_id text not null references tenants(tenant_id),
        kind text not null,
        url text not null,
        validation_status text not null default 'validated',
        processed_url text
      );
      create table if not exists runtime_diagnostics (
        id bigserial primary key,
        room_id text not null,
        payload jsonb not null,
        created_at timestamptz not null default now()
      );
      create table if not exists xr_telemetry (
        id bigserial primary key,
        room_id text not null,
        participant_id text not null,
        payload jsonb not null,
        created_at timestamptz not null default now()
      );
      create table if not exists scene_bundles (
        bundle_id text not null,
        storage_key text not null,
        public_url text not null,
        checksum text,
        size_bytes bigint,
        schema_version integer,
        entry_scene text,
        preview_url text,
        created_by text,
        content_type text not null,
        provider text not null,
        version text not null,
        status text not null default 'active',
        is_current boolean not null default true,
        created_at timestamptz not null default now(),
        primary key (bundle_id, version)
      );
      create table if not exists room_invites (
        invite_id text primary key,
        room_id text not null references rooms(room_id) on delete cascade,
        token_hash text not null unique,
        role text not null default 'guest',
        waiting_room_enabled boolean not null default false,
        created_at timestamptz not null default now(),
        expires_at timestamptz not null,
        revoked_at timestamptz,
        created_by text,
        revoked_by text
      );
      create table if not exists room_waiting_requests (
        request_id text primary key,
        room_id text not null references rooms(room_id) on delete cascade,
        invite_id text not null references room_invites(invite_id) on delete cascade,
        participant_id text not null,
        display_name text not null,
        status text not null default 'pending',
        created_at timestamptz not null default now(),
        decided_at timestamptz,
        decided_by text,
        unique (invite_id, participant_id)
      );
      create table if not exists room_notes (
        note_id text primary key,
        room_id text not null references rooms(room_id) on delete cascade,
        scope text not null,
        owner_participant_id text,
        content text not null,
        updated_at timestamptz not null default now(),
        updated_by text,
        deleted_at timestamptz,
        deleted_by text
      );
      create table if not exists room_note_versions (
        version_id text primary key,
        note_id text not null,
        room_id text not null references rooms(room_id) on delete cascade,
        scope text not null,
        owner_participant_id text,
        content text not null,
        action text not null default 'save',
        restored_from_version_id text,
        created_at timestamptz not null default now(),
        created_by text
      );
      create table if not exists room_documents (
        document_id text primary key,
        room_id text not null references rooms(room_id) on delete cascade,
        tenant_id text not null references tenants(tenant_id),
        filename text not null,
        content_type text not null,
        size_bytes bigint not null,
        storage_key text not null,
        checksum text not null,
        uploaded_by text,
        uploaded_at timestamptz not null default now(),
        deleted_at timestamptz,
        deleted_by text,
        linked_surface_id text,
        metadata jsonb not null default '{}'::jsonb
      );
    `);
  await client.query(`create index if not exists xr_telemetry_room_id_id_idx on xr_telemetry (room_id, id)`);
  await client.query(`create unique index if not exists room_notes_room_scope_owner_idx on room_notes (room_id, scope, coalesce(owner_participant_id, ''))`);
  await client.query(`create index if not exists room_note_versions_note_created_idx on room_note_versions (note_id, created_at desc)`);
  await client.query(`create index if not exists room_note_versions_room_scope_owner_idx on room_note_versions (room_id, scope, coalesce(owner_participant_id, ''), created_at desc)`);
  await client.query(`create index if not exists room_documents_room_uploaded_idx on room_documents (room_id, uploaded_at desc)`);
  await client.query(`alter table room_documents add column if not exists metadata jsonb not null default '{}'::jsonb`);
  await client.query(`alter table room_notes add column if not exists deleted_at timestamptz`);
  await client.query(`alter table room_notes add column if not exists deleted_by text`);
  await client.query(`alter table templates add column if not exists current_version text`);
  await client.query(`alter table templates add column if not exists status text`);
  await client.query(`alter table rooms add column if not exists template_version text`);
  await client.query(`alter table rooms add column if not exists template_snapshot jsonb`);
  await client.query(`
      create table if not exists template_versions (
        template_id text not null,
        version text not null,
        snapshot jsonb not null,
        content_hash text not null,
        created_at timestamptz not null default now(),
        constraint template_versions_pkey primary key (template_id, version),
        constraint template_versions_template_id_fkey foreign key (template_id) references templates(template_id)
      )
    `);
  await client.query(`alter table rooms add column if not exists scene_bundle_url text`);
  await client.query(`alter table rooms add column if not exists status text not null default 'active'`);
  await client.query(`alter table rooms add column if not exists disabled_at timestamptz`);
  await client.query(`alter table rooms add column if not exists disabled_by text`);
  await client.query(`alter table rooms add column if not exists visibility text not null default 'public'`);
  await client.query(`
    alter table rooms add column if not exists remote_browser_url_policy text
      check (remote_browser_url_policy is null or (remote_browser_url_policy = 'public-https' and visibility = 'private'));
    create or replace function vrata_reset_room_browser_url_policy() returns trigger language plpgsql as $$
    begin
      new.remote_browser_url_policy := null;
      return new;
    end;
    $$;
    -- A previous API version can still change visibility without knowing about the new column.
    create or replace trigger reset_room_browser_url_policy before update of visibility on rooms
      for each row when (old.visibility is distinct from new.visibility and new.visibility <> 'private'
        and new.remote_browser_url_policy is not null)
      execute function vrata_reset_room_browser_url_policy();
  `);
  await client.query(`alter table rooms add column if not exists room_type text not null default 'standard'`);
  await client.query(`alter table rooms add column if not exists owner_participant_id text`);
  await client.query(`alter table rooms add column if not exists personal_state jsonb not null default '${DEFAULT_PERSONAL_STATE_JSON}'::jsonb`);
  await client.query(`alter table rooms alter column personal_state set default '${DEFAULT_PERSONAL_STATE_JSON}'::jsonb`);
  await client.query(`update rooms set room_type = 'standard' where room_type is null`);
  await client.query(`update rooms set personal_state = '${DEFAULT_PERSONAL_STATE_JSON}'::jsonb where personal_state is null`);
  await client.query(`update rooms set status = 'disabled' where disabled_at is not null and (status is null or status = 'active')`);
  await client.query(`update rooms set visibility = 'private' where guest_allowed = false and (visibility is null or visibility = 'public')`);
  await client.query(`alter table rooms add column if not exists avatar_config jsonb not null default '${DEFAULT_AVATAR_CONFIG_JSON}'::jsonb`);
  await client.query(`update rooms set avatar_config = '${DEFAULT_AVATAR_CONFIG_JSON}'::jsonb where avatar_config is null`);
  await client.query(`update rooms set avatar_config = '${DEFAULT_AVATAR_CONFIG_JSON}'::jsonb || avatar_config`);
  await client.query(`alter table rooms add column if not exists session_control jsonb not null default '${DEFAULT_SESSION_CONTROL_JSON}'::jsonb`);
  await client.query(`alter table rooms alter column session_control set default '${DEFAULT_SESSION_CONTROL_JSON}'::jsonb`);
  await client.query(`update rooms set session_control = '${DEFAULT_SESSION_CONTROL_JSON}'::jsonb where session_control is null`);
  await client.query(`update rooms set session_control = '${DEFAULT_SESSION_CONTROL_JSON}'::jsonb || session_control`);
  await client.query(`
    alter table rooms add column if not exists remote_browser_policy_revision uuid not null default gen_random_uuid();
    create or replace function vrata_version_room_browser_policy() returns trigger language plpgsql as $$
    begin
      if old.remote_browser_url_policy is distinct from new.remote_browser_url_policy
        or old.visibility is distinct from new.visibility
        or old.status is distinct from new.status
        or old.disabled_at is distinct from new.disabled_at
        or (old.session_control->>'endedAt') is distinct from (new.session_control->>'endedAt') then
        new.remote_browser_policy_revision := gen_random_uuid();
      end if;
      return new;
    end;
    $$;
    -- Fires after reset_room_browser_url_policy, even for older writers.
    create or replace trigger version_room_browser_policy before update of remote_browser_url_policy, visibility, status, disabled_at, session_control on rooms
      for each row execute function vrata_version_room_browser_policy();
  `);
  await client.query(`alter table scene_bundles add column if not exists status text not null default 'active'`);
  await installRoomExtensions(client);
  await client.query(`alter table scene_bundles add column if not exists is_current boolean not null default true`);
  await client.query(`alter table scene_bundles add column if not exists schema_version integer`);
  await client.query(`alter table scene_bundles add column if not exists entry_scene text`);
  await client.query(`alter table scene_bundles add column if not exists preview_url text`);
  await client.query(`alter table scene_bundles add column if not exists created_by text`);
  await client.query(`do $$ begin alter table scene_bundles drop constraint if exists scene_bundles_pkey; alter table scene_bundles add primary key (bundle_id, version); exception when duplicate_object then null; end $$;`);
}

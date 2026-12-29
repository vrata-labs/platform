import type { PoolClient } from "pg";

export async function installRoomPluginSchema(client: PoolClient, requireNew = false): Promise<void> {
  // A concurrent restore can commit after the bootstrap emptiness check.
  const create = requireNew ? "create table" : "create table if not exists";
  await client.query(`
    ${create} room_plugin_state (
      tenant_id text not null, room_id text not null,
      revision bigint not null default 0 check (revision between 0 and 9007199254740991),
      deleting boolean not null default false,
      deletion_id text,
      cleanup_package_ids jsonb not null default '[]' check (jsonb_typeof(cleanup_package_ids)='array' and jsonb_array_length(cleanup_package_ids)<=10),
      check (deleting = (deletion_id is not null)),
      primary key (tenant_id, room_id),
      foreign key (tenant_id, room_id) references rooms(tenant_id, room_id) on delete cascade
    );
    ${create} room_plugin_packages (
      tenant_id text not null, room_id text not null, package_id text not null,
      plugin_id text not null, version text not null,
      artifact_sha256 text not null check (artifact_sha256 ~ '^[a-f0-9]{64}$'),
      byte_length integer not null check (byte_length between 1 and 1048576),
      manifest jsonb not null check (jsonb_typeof(manifest)='object'),
      storage_key text not null unique,
      backend_fingerprint text constraint room_plugin_backend_hash check (backend_fingerprint is null or backend_fingerprint ~ '^[a-f0-9]{64}$'),
      state text not null check (state in ('reserved','ready','cleanup-pending','deleted')),
      upload_settled boolean not null default false,
      check (state='reserved' or upload_settled),
      created_at timestamptz not null,
      primary key (tenant_id, room_id, package_id),
      unique (tenant_id, room_id, plugin_id, version),
      unique (tenant_id, room_id, package_id, plugin_id, version, artifact_sha256),
      foreign key (tenant_id, room_id) references rooms(tenant_id, room_id) on delete restrict
    );
    -- Older records retain NULL, which cannot authorize IO against today's possibly changed target.
    alter table room_plugin_packages add column if not exists backend_fingerprint text;
    do $backend$
    begin
      if not exists (select 1 from pg_constraint where conrelid='room_plugin_packages'::regclass and conname='room_plugin_backend_hash') then
        alter table room_plugin_packages add constraint room_plugin_backend_hash check (backend_fingerprint is null or backend_fingerprint ~ '^[a-f0-9]{64}$');
      end if;
      -- Immutable v1/v2 manifest envelope without source modules or secrets.
      -- Upgrade the pre-requirements CHECK once, under the existing schema transaction.
      if exists (select 1 from pg_constraint where conrelid='room_plugin_packages'::regclass
        and conname='room_plugin_package_manifest_format'
        and strpos(pg_get_constraintdef(oid), '''capabilities''') = 0) then
        alter table room_plugin_packages drop constraint room_plugin_package_manifest_format;
      end if;
      if not exists (select 1 from pg_constraint where conrelid='room_plugin_packages'::regclass and conname='room_plugin_package_manifest_format') then
        alter table room_plugin_packages add constraint room_plugin_package_manifest_format check (
          case
            when jsonb_typeof(manifest) = 'object' then coalesce(
              jsonb_typeof(manifest->'id') = 'string'
              and (manifest->>'id') = plugin_id
              and jsonb_typeof(manifest->'version') = 'string'
              and (manifest->>'version') = version
              and jsonb_typeof(manifest->'displayName') = 'string'
              and octet_length(manifest->>'displayName') between 1 and 128
              and btrim(manifest->>'displayName') <> ''
              and jsonb_typeof(manifest->'configSchema') = 'object'
              and (
                (
                  (manifest->'schemaVersion') = '1'::jsonb
                  and (manifest->'sdkApiVersion') = '1'::jsonb
                  and (manifest - array['schemaVersion','sdkApiVersion','id','version','displayName','requestedCapabilities','configSchema','entrySha256']) = '{}'::jsonb
                  and jsonb_typeof(manifest->'requestedCapabilities') = 'array'
                  and jsonb_typeof(manifest->'entrySha256') = 'string'
                  and (manifest->>'entrySha256') ~ '^[a-f0-9]{64}$'
                )
                or (
                  (manifest->'schemaVersion') = '2'::jsonb
                  and (manifest->'sdkApiVersion') = '2'::jsonb
                  and (manifest - array['schemaVersion','sdkApiVersion','id','version','displayName','configSchema','clientSha256','roomSha256','channels','capabilities']) = '{}'::jsonb
                  and (not (manifest ? 'capabilities') or jsonb_typeof(manifest->'capabilities') = 'array')
                  and jsonb_typeof(manifest->'clientSha256') = 'string'
                  and (manifest->>'clientSha256') ~ '^[a-f0-9]{64}$'
                  and (
                    not (manifest ? 'channels')
                    or jsonb_typeof(manifest->'channels') = 'array'
                  )
                  and (
                    not (manifest ? 'roomSha256')
                    or (
                      jsonb_typeof(manifest->'roomSha256') = 'string'
                      and (manifest->>'roomSha256') ~ '^[a-f0-9]{64}$'
                      and (manifest->>'roomSha256') <> (manifest->>'clientSha256')
                      and (case when jsonb_typeof(manifest->'channels') = 'array' then jsonb_array_length(manifest->'channels') > 0 else false end)
                    )
                  )
                )
              ),
              false
            )
            else false
          end
        );
      end if;
    end; $backend$;
    ${create} room_plugin_bindings (
      tenant_id text not null, room_id text not null, plugin_id text not null,
      package_id text not null, version text not null, artifact_sha256 text not null,
      binding_id text not null, generation bigint not null check (generation between 0 and 9007199254740991),
      binding_revision bigint not null check (binding_revision between 0 and 9007199254740991),
      enabled boolean not null, approved_capabilities jsonb not null check (jsonb_typeof(approved_capabilities)='array'),
      config jsonb not null check (jsonb_typeof(config)='object'),
      descriptor jsonb,
      primary key (tenant_id, room_id, plugin_id),
      foreign key (tenant_id, room_id) references rooms(tenant_id, room_id) on delete restrict,
      foreign key (tenant_id, room_id, package_id, plugin_id, version, artifact_sha256)
        references room_plugin_packages(tenant_id, room_id, package_id, plugin_id, version, artifact_sha256) on delete restrict
    );
    -- Versioned v2 binding descriptor; NULL for v1 bindings so rollback readers ignore it cleanly.
    do $binding_descriptor$
    begin
      if not exists (select 1 from pg_attribute where attrelid='room_plugin_bindings'::regclass and attname='descriptor' and not attisdropped) then
        alter table room_plugin_bindings add column descriptor jsonb;
      end if;
      if not exists (select 1 from pg_constraint where conrelid='room_plugin_bindings'::regclass and conname='room_plugin_binding_descriptor_v2') then
        alter table room_plugin_bindings add constraint room_plugin_binding_descriptor_v2 check (
          descriptor is null or case
            when jsonb_typeof(descriptor) = 'object' then coalesce(
              approved_capabilities = '[]'::jsonb
              and (descriptor ?& array['descriptorVersion','readRoles','operationRoles','capabilities','scene','resources','catalogRefs','policyFingerprint','owner','stateVersion','channels'])
              and (descriptor - array['descriptorVersion','readRoles','operationRoles','capabilities','fallbackModes','scene','resources','catalogRefs','policyFingerprint','owner','stateVersion','channels']) = '{}'::jsonb
              and (descriptor->'descriptorVersion') = '2'::jsonb
              and jsonb_typeof(descriptor->'readRoles') = 'array'
              and jsonb_typeof(descriptor->'operationRoles') = 'object'
              and jsonb_typeof(descriptor->'capabilities') = 'array'
              and (
                not (descriptor ? 'fallbackModes')
                or jsonb_typeof(descriptor->'fallbackModes') = 'array'
              )
              and (
                jsonb_typeof(descriptor->'scene') = 'null'
                or case
                  when jsonb_typeof(descriptor->'scene') = 'object' then (
                    ((descriptor->'scene') - array['version','contentHash']) = '{}'::jsonb
                    and jsonb_typeof((descriptor->'scene')->'version') = 'string'
                    and octet_length((descriptor->'scene')->>'version') between 1 and 256
                    and btrim((descriptor->'scene')->>'version') <> ''
                    and (
                      not ((descriptor->'scene') ? 'contentHash')
                      or (
                        jsonb_typeof((descriptor->'scene')->'contentHash') = 'string'
                        and ((descriptor->'scene')->>'contentHash') ~ '^[a-f0-9]{64}$'
                      )
                    )
                  )
                  else false
                end
              )
              and jsonb_typeof(descriptor->'resources') = 'array'
              and jsonb_typeof(descriptor->'catalogRefs') = 'array'
              and jsonb_typeof(descriptor->'policyFingerprint') = 'string'
              and (descriptor->>'policyFingerprint') ~ '^[a-f0-9]{64}$'
              and jsonb_typeof(descriptor->'owner') = 'string'
              and (descriptor->>'owner') in ('client','room','external','mixed')
              and case
                when jsonb_typeof(descriptor->'stateVersion') = 'number'
                  and (descriptor->>'stateVersion') ~ '^(0|[1-9][0-9]{0,15})$'
                then (
                  ((descriptor->>'owner') = 'client' and ((descriptor->>'stateVersion')::bigint) = 0)
                  or ((descriptor->>'owner') in ('room','external','mixed') and ((descriptor->>'stateVersion')::bigint) between 1 and 9007199254740991)
                )
                else false
              end
              and case
                when jsonb_typeof(descriptor->'channels') = 'array'
                then (
                  ((descriptor->>'owner') = 'client' and jsonb_array_length(descriptor->'channels') = 0)
                  or ((descriptor->>'owner') in ('room','external','mixed') and jsonb_array_length(descriptor->'channels') between 1 and 16)
                )
                else false
              end,
              false
            )
            else false
          end
        );
      end if;
    end; $binding_descriptor$;
    create or replace function room_plugin_package_immutable() returns trigger language plpgsql as $plugin$
    begin
      if (to_jsonb(new)-'state'-'upload_settled') is distinct from (to_jsonb(old)-'state'-'upload_settled') then
        raise exception 'plugin_package_immutable' using errcode='23514';
      end if;
      if new.upload_settled <> old.upload_settled and not (old.state='reserved' and not old.upload_settled and new.upload_settled) then
        raise exception 'plugin_invalid_transition' using errcode='23514';
      end if;
      if new.state <> old.state and not (
        (old.state='reserved' and new.state in ('ready','cleanup-pending')) or
        (old.state='ready' and new.state='cleanup-pending') or
        (old.state='cleanup-pending' and new.state='deleted')
      ) then raise exception 'plugin_invalid_transition' using errcode='23514'; end if;
      return new;
    end; $plugin$;
    drop trigger if exists room_plugin_package_immutable on room_plugin_packages;
    create trigger room_plugin_package_immutable before update on room_plugin_packages
      for each row execute function room_plugin_package_immutable();
    do $plugin_guard$
    begin
      if not exists (select 1 from pg_attribute where attrelid='room_plugin_packages'::regclass and attname='manifest' and not attisdropped and atttypid='jsonb'::regtype and attnotnull)
        or not exists (select 1 from pg_attribute where attrelid='room_plugin_packages'::regclass and attname='backend_fingerprint' and not attisdropped and atttypid='text'::regtype and not attnotnull)
        or not exists (select 1 from pg_attribute where attrelid='room_plugin_bindings'::regclass and attname='descriptor' and not attisdropped and atttypid='jsonb'::regtype and not attnotnull)
        or not exists (select 1 from pg_constraint where conrelid='room_plugin_packages'::regclass and conname='room_plugin_backend_hash' and contype='c' and convalidated)
        or not exists (select 1 from pg_constraint where conrelid='room_plugin_packages'::regclass and conname='room_plugin_package_manifest_format' and contype='c' and convalidated)
        or not exists (select 1 from pg_constraint where conrelid='room_plugin_bindings'::regclass and conname='room_plugin_binding_descriptor_v2' and contype='c' and convalidated)
        or not exists (select 1 from pg_trigger where tgrelid='room_plugin_packages'::regclass and tgname='room_plugin_package_immutable' and tgenabled='O')
      then
        raise exception 'room_plugin_schema_mismatch';
      end if;
    end; $plugin_guard$;
  `);
}

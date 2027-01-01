import type { Pool, PoolClient } from "pg";
import type { RoomPluginSchemaVersion } from "@vrata/room-plugin-sdk";
import { roomFenceTransaction } from "../identity/fence-transaction.js";
import { isCurrentHandler } from "../document-surface-guard-storage.js";
import { PluginHandlerReplaced } from "./access-contracts.js";
import { assertPostgresEffect } from "../identity/postgres.js";
import { IdentityStorageError, type IdentityManagedAccessWindow } from "../identity/contracts.js";
import { assertManagedAccessWindow } from "../identity/authority.js";
import type { RoomPageSource } from "../storage-contracts.js";
import { assertPostgresRoomPagePluginAuthor, type RoomPagePluginAccess } from "../storage-room-page-sessions.js";
import { assertPostgresManagedRoomPagePluginAuthor } from "../storage-managed-room-page-sessions.js";
import { saveMonitorChange } from "../storage-room-monitor.js";
import { ApiPostgresPool } from "../room-session-poll-pool.js";
import { RoomPluginStorageError, type RoomPluginPackage, type RoomPluginPackageState, type RoomPluginScope,
  type RoomPluginRepository, type RoomPluginTransaction, type StoredRoomPluginBinding } from "./contracts.js";
import { assertValidPluginSchemaThreshold, validatePersistedRoomPluginBinding,
  validatePersistedRoomPluginManifest, validatePersistedRoomPluginPackage } from "./format.js";
import { createRoomPluginStorage } from "./storage.js";
import { createRoomPluginAccess } from "./access.js";
import { assertPluginAuthor, assertPluginClock, assertPluginIdentityFloor, pluginSessionGuard, pluginSessionRoles } from "./access-policy.js";

function number(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("invalid_plugin_counter");
  return parsed;
}
function pgErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}
function isPackageTransitionViolation(error: unknown): boolean {
  if (pgErrorCode(error) !== "23514") return false;
  const err = error as { message?: unknown; table?: unknown; constraint?: unknown };
  return err.message === "plugin_invalid_transition"
    || (err.table === "room_plugin_packages" && typeof err.constraint === "string" && err.constraint.startsWith("room_plugin_packages_check"));
}
function mapPackage(row: Record<string, unknown>): RoomPluginPackage {
  const pluginId = String(row.plugin_id);
  const version = String(row.version);
  return { tenantId: String(row.tenant_id), roomId: String(row.room_id), packageId: String(row.package_id),
    pluginId, version, artifactSha256: String(row.artifact_sha256),
    byteLength: number(row.byte_length),
    manifest: validatePersistedRoomPluginManifest(row.manifest, { pluginId, version }),
    storageKey: String(row.storage_key),
    backendFingerprint: row.backend_fingerprint as string | null,
    state: row.state as RoomPluginPackageState, uploadSettled: row.upload_settled as boolean, createdAt: new Date(row.created_at as string).toISOString() };
}
// Join on the complete binding FK so both projections use the same immutable package identity.
const bindingQuery = `select * from room_plugin_packages
  join room_plugin_bindings using (tenant_id, room_id, package_id, plugin_id, version, artifact_sha256)
  where tenant_id=$1 and room_id=$2`;

function mapBinding(row: Record<string, unknown>): StoredRoomPluginBinding {
  const binding: StoredRoomPluginBinding = { tenantId: String(row.tenant_id), roomId: String(row.room_id), pluginId: String(row.plugin_id),
    packageId: String(row.package_id), version: String(row.version), artifactSha256: String(row.artifact_sha256),
    bindingId: String(row.binding_id), generation: number(row.generation), bindingRevision: number(row.binding_revision),
    enabled: row.enabled as boolean, approvedCapabilities: row.approved_capabilities as StoredRoomPluginBinding["approvedCapabilities"],
    config: row.config as StoredRoomPluginBinding["config"],
    descriptor: (row.descriptor ?? undefined) as StoredRoomPluginBinding["descriptor"] };
  return validatePersistedRoomPluginBinding(binding, mapPackage(row));
}

export function createPostgresRoomPlugins(pool: Pool, now = Date.now) {
  return createPostgresRoomPluginAdapter(pool, now).storage;
}

export function createPostgresRoomPluginAdapter(pool: Pool, now = Date.now,
  pageSource?: (client: PoolClient, roomId: string) => Promise<RoomPageSource | null>) {
  const repository: RoomPluginRepository = {
    // No BEGIN or parent FOR SHARE: session-control polls this at 1 Hz per participant.
    async readRevision(scope) {
      const text = "select revision from room_plugin_state where tenant_id=$1 and room_id=$2";
      const values = [scope.tenantId, scope.roomId];
      const { rows: [row] } = pool instanceof ApiPostgresPool
        ? await pool.queryPollHint(text, values)
        : await pool.query(text, values);
      return row ? number(row.revision) : 0;
    },
    transaction: (scope, operation, options) => roomFenceTransaction(pool, { lockTimeoutMs: options?.lockTimeoutMs }, async (client, checkAlive) => {
      // Admission, quotas, CAS, room deletion and authority transitions share the authoritative parent lock.
      const parent = await client.query(`select room_type,status,disabled_at,session_control,
        coalesce(reference_scene_archive_url,scene_bundle_url) as scene_bundle_url,media_incarnation,
        exists(select 1 from integration_rooms m where m.room_id=r.room_id and m.kind='demo-instance') as demo
        from rooms r where tenant_id=$1 and room_id=$2 ${options?.readOnly ? "for share" : "for update"}`, [scope.tenantId, scope.roomId]);
      if (!parent.rowCount) throw new RoomPluginStorageError("room_not_found");
      let pluginSchemaVersion: RoomPluginSchemaVersion | undefined;
      if (options?.access) {
        // Schema init and identity transactions lock rooms before protocol policy. Keep that same order.
        const policy = (await client.query("select minimum_protocol, room_plugin_schema_version from room_identity_protocol_policy where singleton=true for share")).rows[0];
        assertPluginIdentityFloor(policy?.minimum_protocol);
        pluginSchemaVersion = assertValidPluginSchemaThreshold(policy?.room_plugin_schema_version, policy?.minimum_protocol);
      }
      const actor = options?.access?.actor;
      let sessionRoles: RoomPluginTransaction["sessionRoles"];
      let managedAccess: IdentityManagedAccessWindow | undefined;
      let pageAccess: RoomPagePluginAccess | undefined;
      if (actor?.actorType === "room-session") {
        const guard = pluginSessionGuard(actor, options?.access?.author || options?.access?.channel);
        const current = await assertPostgresEffect(client, guard, now, {
          serverAdmission: options?.access && "handler" in options.access
        });
        if (options?.access?.channel) sessionRoles = pluginSessionRoles(current);
        managedAccess = current.managedAccess;
        if (options?.access?.author) {
          assertPluginAuthor({ ...current, roomAdministratorAssignmentId: guard.roomAdministratorAssignmentId },
            parent.rows[0].room_type, parent.rows[0].demo);
        }
      } else if (actor?.actorType === "page-session") {
        if (!options?.access?.author || actor.scope.tenantId !== scope.tenantId || actor.scope.roomId !== scope.roomId) {
          throw new IdentityStorageError("identity_forbidden");
        }
        if (!pageSource) throw new Error("plugin_page_access_not_configured");
        pageAccess = actor.portal
          ? await assertPostgresManagedRoomPagePluginAuthor(client, actor, pageSource, now, !options?.readOnly)
          : await assertPostgresRoomPagePluginAuthor(client, actor, pageSource, now);
        const authority = (await client.query("select lifecycle from room_identity_authority_v2 where tenant_id=$1 and room_id=$2", [scope.tenantId, scope.roomId])).rows[0];
        const room = parent.rows[0];
        if (room.status === "disabled" || room.disabled_at || (authority?.lifecycle ?? room.session_control)?.endedAt) {
          throw new IdentityStorageError("room_blocked");
        }
      } else if (actor) {
        if (actor.actorType !== "administrator" || !options?.access?.author || actor.scope.tenantId !== scope.tenantId || actor.scope.roomId !== scope.roomId) {
          throw new IdentityStorageError("identity_forbidden");
        }
        const authority = (await client.query("select lifecycle from room_identity_authority_v2 where tenant_id=$1 and room_id=$2", [scope.tenantId, scope.roomId])).rows[0];
        const room = parent.rows[0];
        if (room.status === "disabled" || room.disabled_at || (authority?.lifecycle ?? room.session_control)?.endedAt) {
          throw new IdentityStorageError("room_blocked");
        }
      }
      if (options?.access && "handler" in options.access) {
        const handler = options.access.handler;
        if (!handler?.instanceId || !handler.generation) throw new Error("plugin_registration_required");
        if (!await isCurrentHandler(client, handler.generation, handler.instanceId)) throw new PluginHandlerReplaced();
      }
      const checkAccess = () => {
        checkAlive(); assertPluginClock(actor, now); assertManagedAccessWindow(managedAccess, now()); pageAccess?.assertCurrent();
      };
      checkAccess();
      const stored = (await client.query("select revision,deleting,deletion_id,cleanup_package_ids from room_plugin_state where tenant_id=$1 and room_id=$2", [scope.tenantId, scope.roomId])).rows[0];
      const state = stored ? { revision: number(stored.revision), deleting: stored.deleting as boolean, deletionId: stored.deletion_id as string | null,
        cleanupPackageIds: stored.cleanup_package_ids as string[] } : { revision: 0, deleting: false, deletionId: null, cleanupPackageIds: [] };
      const query = (sql: string, values: unknown[] = []) => client.query(sql, [scope.tenantId, scope.roomId, ...values]);
      let initialized = Boolean(stored);
      const assertWritable = () => {
        checkAccess();
        if (options?.readOnly) throw new Error("plugin_read_only_transaction");
      };
      const write = async (sql: string, values: unknown[] = []) => {
        assertWritable();
        // Validate manifest/config before the first write, including metadata initialization.
        if (!initialized) {
          await client.query("insert into room_plugin_state(tenant_id,room_id) values($1,$2) on conflict do nothing", [scope.tenantId, scope.roomId]);
          initialized = true;
          checkAccess();
        }
        return query(sql, values);
      };
      const tx: RoomPluginTransaction = {
        supportsRoomExecution: async generation => generation !== null && isCurrentHandler(client, generation),
        roomInstance: parent.rows[0].media_incarnation,
        managedCutoffMs: managedAccess?.cutoffMs,
        sceneBundleUrl: parent.rows[0].scene_bundle_url ?? undefined,
        state,
        ...(pluginSchemaVersion !== undefined ? { pluginSchemaVersion } : {}),
        sessionRoles,
        actorId: pageAccess?.actorId ?? (actor?.actorType === "room-session" ? actor.proof.identityId : undefined),
        ...((pageAccess || options?.pageDeletion) && !options?.readOnly ? {
          async recordPageChange(result) {
            checkAccess();
            await saveMonitorChange(client, scope.roomId, { operation: "room-plugin", result, at: new Date(now()).toISOString() });
          }
        } : {}),
        checkAccess,
        async saveState() { await write("update room_plugin_state set revision=$3,deleting=$4,deletion_id=$5,cleanup_package_ids=$6::jsonb where tenant_id=$1 and room_id=$2",
          [state.revision, state.deleting, state.deletionId, JSON.stringify(state.cleanupPackageIds)]); },
        async findVersion(pluginId, version) { const row = (await query("select * from room_plugin_packages where tenant_id=$1 and room_id=$2 and plugin_id=$3 and version=$4", [pluginId, version])).rows[0]; return row ? mapPackage(row) : null; },
        async getPackage(id) { const row = (await query("select * from room_plugin_packages where tenant_id=$1 and room_id=$2 and package_id=$3", [id])).rows[0]; return row ? mapPackage(row) : null; },
        async listPackages(includeDeleted = false) { return (await query('select * from room_plugin_packages where tenant_id=$1 and room_id=$2 and ($3 or state<>\'deleted\') order by package_id collate "C"', [includeDeleted])).rows.map(mapPackage); },
        async quota() { const row = (await query(`select count(*) as lifetime_count,count(*) filter(where state<>'deleted') as count,
          coalesce(sum(byte_length) filter(where state<>'deleted'),0) as bytes from room_plugin_packages where tenant_id=$1 and room_id=$2`)).rows[0];
          return { count: number(row.count), bytes: number(row.bytes), lifetimeCount: number(row.lifetime_count) }; },
        async insertPackage(value) {
          assertWritable();
          const normalized = validatePersistedRoomPluginPackage(value);
          if (normalized.tenantId !== scope.tenantId || normalized.roomId !== scope.roomId) {
            throw new RoomPluginStorageError("plugin_invalid_binding");
          }
          try {
            await write(`insert into room_plugin_packages(tenant_id,room_id,package_id,plugin_id,version,artifact_sha256,byte_length,manifest,storage_key,state,upload_settled,created_at,backend_fingerprint)
              values($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)`,
              [normalized.packageId, normalized.pluginId, normalized.version, normalized.artifactSha256, normalized.byteLength,
                JSON.stringify(normalized.manifest), normalized.storageKey, normalized.state, normalized.uploadSettled, normalized.createdAt, normalized.backendFingerprint]);
          } catch (error) {
            if (pgErrorCode(error) === "23505") throw new RoomPluginStorageError("plugin_version_conflict");
            throw error;
          }
        },
        async setPackageState(id, next) {
          try {
            const result = await write("update room_plugin_packages set state=$4 where tenant_id=$1 and room_id=$2 and package_id=$3", [id, next]);
            if (result.rowCount !== 1) throw new RoomPluginStorageError("plugin_package_not_found");
          } catch (error) {
            if (isPackageTransitionViolation(error)) throw new RoomPluginStorageError("plugin_invalid_transition");
            throw error;
          }
        },
        async setUploadSettled(id) {
          try {
            const result = await write("update room_plugin_packages set upload_settled=true where tenant_id=$1 and room_id=$2 and package_id=$3", [id]);
            if (result.rowCount !== 1) throw new RoomPluginStorageError("plugin_package_not_found");
          } catch (error) {
            if (isPackageTransitionViolation(error)) throw new RoomPluginStorageError("plugin_invalid_transition");
            throw error;
          }
        },
        async listBindings() {
          return (await query(`${bindingQuery} order by plugin_id collate "C"`)).rows.map(mapBinding);
        },
        async getBinding(id) {
          const row = (await query(`${bindingQuery} and plugin_id=$3`, [id])).rows[0];
          return row ? mapBinding(row) : null;
        },
        async saveBinding(value) {
          assertWritable();
          const pkgRow = (await query("select * from room_plugin_packages where tenant_id=$1 and room_id=$2 and package_id=$3", [value.packageId])).rows[0];
          if (!pkgRow) throw new RoomPluginStorageError("plugin_invalid_binding");
          const normalized = validatePersistedRoomPluginBinding(value, mapPackage(pkgRow), "write");
          await write(`insert into room_plugin_bindings(tenant_id,room_id,plugin_id,package_id,version,artifact_sha256,binding_id,generation,binding_revision,enabled,approved_capabilities,config,descriptor)
            values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb)
            on conflict(tenant_id,room_id,plugin_id) do update set package_id=excluded.package_id,version=excluded.version,
              artifact_sha256=excluded.artifact_sha256,binding_id=excluded.binding_id,generation=excluded.generation,
              binding_revision=excluded.binding_revision,enabled=excluded.enabled,approved_capabilities=excluded.approved_capabilities,
              config=excluded.config,descriptor=excluded.descriptor`,
            [normalized.pluginId, normalized.packageId, normalized.version, normalized.artifactSha256, normalized.bindingId,
              normalized.generation, normalized.bindingRevision, normalized.enabled, JSON.stringify(normalized.approvedCapabilities),
              JSON.stringify(normalized.config), normalized.descriptor === undefined ? null : JSON.stringify(normalized.descriptor)]);
        },
        async deleteBinding(id) { await write("delete from room_plugin_bindings where tenant_id=$1 and room_id=$2 and ($3::text is null or plugin_id=$3)", [id ?? null]); }
      };
      const result = await operation(tx);
      checkAccess();
      return result;
    })
  };
  return { storage: createRoomPluginStorage(repository), access: createRoomPluginAccess(repository, now), repository };
}

/** Called inside the ordinary room-delete transaction, after locking that same parent row. */
export async function preparePostgresRoomPluginRemoval(client: PoolClient, scope: RoomPluginScope, deletionId?: string): Promise<void> {
  const values = [scope.tenantId, scope.roomId];
  if (deletionId !== undefined) {
    const state = (await client.query("select deletion_id from room_plugin_state where tenant_id=$1 and room_id=$2", values)).rows[0];
    if (state?.deletion_id !== deletionId) throw new RoomPluginStorageError("room_plugin_cleanup_pending");
  }
  const pending = await client.query(`select 1 from room_plugin_packages where tenant_id=$1 and room_id=$2 and state<>'deleted'
    union all select 1 from room_plugin_bindings where tenant_id=$1 and room_id=$2 limit 1`, values);
  if (pending.rowCount) throw new RoomPluginStorageError("room_plugin_cleanup_pending");
  await client.query("delete from room_plugin_packages where tenant_id=$1 and room_id=$2", values);
}

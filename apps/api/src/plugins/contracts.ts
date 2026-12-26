import type {
  AnyRoomPluginManifest,
  RoomPluginBinding,
  RoomPluginCapability,
  RoomPluginConfig,
  RoomPluginSchemaVersion,
  RoomPluginV2CapabilityAccess,
  RoomPluginV2CapabilityId,
  RoomPluginV2ChannelOwner
} from "@vrata/room-plugin-sdk";
import type { RoomMonitorChange } from "@vrata/shared-types";

export const ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION = 2 as const;

export const ROOM_PLUGIN_ACCESS_ROLES = Object.freeze([
  "guest",
  "member",
  "presenter",
  "host",
  "owner",
  "administrator"
] as const);
export type RoomPluginAccessRole = (typeof ROOM_PLUGIN_ACCESS_ROLES)[number];

export const ROOM_PLUGIN_BINDING_CATALOG_KINDS = Object.freeze([
  "public-data",
  "external-api"
] as const);
export type RoomPluginBindingCatalogKind = (typeof ROOM_PLUGIN_BINDING_CATALOG_KINDS)[number];

export const ROOM_PLUGIN_BINDING_OWNERS = Object.freeze([
  "client",
  "room",
  "external",
  "mixed"
] as const);
export type RoomPluginBindingOwner = (typeof ROOM_PLUGIN_BINDING_OWNERS)[number];

export interface RoomPluginBindingScenePin {
  /** Pinned room scene binding revision or version identifier. */
  readonly version: string;
  /** Optional lowercase hex SHA-256 of the pinned scene archive or manifest. */
  readonly contentHash?: string;
}

export interface RoomPluginBindingResourceRef {
  readonly logicalName: string;
  readonly capability: RoomPluginV2CapabilityId;
  readonly hostResource: string;
  readonly access: RoomPluginV2CapabilityAccess;
  readonly property?: string;
  readonly protocolVersion?: number;
}

export interface RoomPluginBindingCatalogRef {
  readonly logicalName: string;
  /** Operator catalog identifier, never a raw external URL or secret. */
  readonly catalogId: string;
  readonly kind: RoomPluginBindingCatalogKind;
  readonly protocolVersion: number;
  /** Lowercase hex SHA-256 fingerprint of the consented catalog target and policy (no secrets). */
  readonly targetFingerprint: string;
  readonly access: RoomPluginV2CapabilityAccess;
}

export interface RoomPluginBindingChannelPermissions {
  /** Roles explicitly allowed to read public snapshots/streams of this channel. Empty means deny-all. */
  readonly readRoles: readonly RoomPluginAccessRole[];
  /** Per-operation roles explicitly allowed to invoke each command. Missing/empty means deny-all. */
  readonly operationRoles: Readonly<Record<string, readonly RoomPluginAccessRole[]>>;
}

export interface RoomPluginBindingChannelDescriptor {
  readonly name: string;
  readonly owner: RoomPluginV2ChannelOwner;
  readonly stateVersion: number;
  readonly snapshotSchemaVersion: number;
  /** Logical catalog reference name; required when owner is "external", forbidden when owner is "room". */
  readonly catalogRef?: string;
  readonly protocolVersion?: number;
  readonly permissions: RoomPluginBindingChannelPermissions;
}

/**
 * Versioned JSONB descriptor persisted in room_plugin_bindings.descriptor for v2 bindings.
 * Stored as SQL NULL (omitted on StoredRoomPluginBinding) for v1 bindings.
 * Contains no secrets, credentials, arbitrary URLs, or plugin source code.
 */
export interface RoomPluginBindingDescriptorV2 {
  readonly descriptorVersion: typeof ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION;
  readonly readRoles: readonly RoomPluginAccessRole[];
  /** Channel name -> command name -> roles. Both names may contain dots. */
  readonly operationRoles: Readonly<Record<string, RoomPluginBindingChannelPermissions["operationRoles"]>>;
  readonly capabilities: readonly RoomPluginV2CapabilityId[];
  readonly fallbackModes?: readonly string[];
  readonly scene: RoomPluginBindingScenePin | null;
  readonly resources: readonly RoomPluginBindingResourceRef[];
  readonly catalogRefs: readonly RoomPluginBindingCatalogRef[];
  /** Lowercase hex SHA-256 fingerprint of the trusted room/operator policy pinned at bind time. */
  readonly policyFingerprint: string;
  readonly owner: RoomPluginBindingOwner;
  readonly stateVersion: number;
  readonly channels: readonly RoomPluginBindingChannelDescriptor[];
}

export type RoomPluginBindingDescriptor = RoomPluginBindingDescriptorV2;

/** Internal, server-resolved scope. This library does not grant author permission. */
export interface RoomPluginScope { tenantId: string; roomId: string }
export type RoomPluginPackageState = "reserved" | "ready" | "cleanup-pending" | "deleted";
export interface RoomPluginPackage extends RoomPluginScope {
  packageId: string;
  pluginId: string;
  version: string;
  artifactSha256: string;
  byteLength: number;
  /** Immutable SDK-validated v1 or v2 manifest without source code or secrets. */
  manifest: AnyRoomPluginManifest;
  storageKey: string;
  /** Server-only target identity. Never serialize this field into author/runtime HTTP responses.
   * Null means an older record has no proven target identity; IO must fail closed, not adopt today's config.
   */
  backendFingerprint: string | null;
  state: RoomPluginPackageState;
  /** Durable acknowledgement of writer completion, never inferred from GET/existence/elapsed time. */
  uploadSettled: boolean;
  createdAt: string;
}
export interface StoredRoomPluginBinding extends RoomPluginBinding, RoomPluginScope {
  packageId: string;
  /** Present for v2 bindings; omitted (SQL NULL) for v1 bindings. */
  descriptor?: RoomPluginBindingDescriptor;
}
export interface RoomPluginBindings { revision: number; bindings: StoredRoomPluginBinding[] }
export interface RoomPluginBindingInput {
  schemaVersion?: 2;
  choice?: import("@vrata/room-plugin-sdk").LocalPluginChoice;
  bindingApproval?: { artifactSha256: string; descriptorSha256: string };
  packageId: string;
  version: string;
  artifactSha256: string;
  enabled: boolean;
  config: RoomPluginConfig;
  approvedCapabilities: readonly RoomPluginCapability[];
  /** Required when an existing binding gains capabilities; tied to exact bytes. */
  capabilityApproval?: { artifactSha256: string; capabilities: readonly RoomPluginCapability[] };
}
export type RoomPluginStorageErrorCode = "room_not_found" | "room_plugin_cleanup_pending" | "plugin_package_not_found"
  | "plugin_version_conflict" | "plugin_upload_pending" | "plugin_package_not_ready" | "plugin_package_bound"
  | "plugin_quota_exceeded" | "plugin_runtime_config_too_large" | "plugin_revision_conflict" | "plugin_invalid_binding" | "plugin_capability_approval_required"
  | "plugin_invalid_transition" | "plugin_revision_exhausted" | "plugin_history_quota_exceeded" | "plugin_invalid_persisted_text";
export class RoomPluginStorageError extends Error {
  constructor(readonly code: RoomPluginStorageErrorCode) { super(code); this.name = "RoomPluginStorageError"; }
}

/** Metadata-only operations. No callback, network IO, authority claim, or caller-supplied manifest. */
export interface RoomPluginStorage {
  reservePackage(scope: RoomPluginScope, originalBytes: Uint8Array, backendFingerprint: string): Promise<{ package: RoomPluginPackage; created: boolean }>;
  /** Only the trusted writer may call this after a terminal PUT acknowledgement or proven quiescence. */
  confirmPackageUpload(scope: RoomPluginScope, packageId: string): Promise<void>;
  publishPackage(scope: RoomPluginScope, packageId: string): Promise<RoomPluginPackage>;
  /** Only a confirmed, settled rejection permits compensation; never use for an unknown remote outcome. */
  failPackageUpload(scope: RoomPluginScope, packageId: string): Promise<RoomPluginPackage>;
  listPackages(scope: RoomPluginScope): Promise<RoomPluginPackage[]>;
  getPackage(scope: RoomPluginScope, packageId: string): Promise<RoomPluginPackage | null>;
  readBindings(scope: RoomPluginScope): Promise<RoomPluginBindings>;
  /** Change hint only: never authority for runtime config, content or effects. */
  readRevision(scope: RoomPluginScope): Promise<number>;
  putBinding(scope: RoomPluginScope, pluginId: string, input: RoomPluginBindingInput, expectedRevision: number): Promise<RoomPluginBindings>;
  removeBinding(scope: RoomPluginScope, pluginId: string, expectedRevision: number): Promise<RoomPluginBindings>;
  beginPackageDeletion(scope: RoomPluginScope, packageId: string): Promise<RoomPluginPackage>;
  confirmPackageDeletion(scope: RoomPluginScope, packageId: string): Promise<void>;
  beginRoomDeletion(scope: RoomPluginScope): Promise<{ deletionId: string; packages: RoomPluginPackage[] }>;
}

export interface RoomPluginRoomState {
  revision: number;
  deleting: boolean;
  deletionId: string | null;
  /** Frozen at room-delete admission: at most ten keys, retained across partial cleanup/restart. */
  cleanupPackageIds: string[];
}
export interface RoomPluginTransaction {
  /** null denotes the unregistered, in-memory room service only. */
  supportsRoomExecution?(generation: string | null): Promise<boolean>;
  roomInstance?: string;
  managedCutoffMs?: number;
  sceneBundleUrl?: string;
  state: RoomPluginRoomState;
  /** Active plugin schema threshold read from API policy when the transaction holds access admission. */
  pluginSchemaVersion?: RoomPluginSchemaVersion;
  actorId?: string;
  sessionRoles?: readonly RoomPluginAccessRole[];
  recordPageChange?(result: RoomMonitorChange["result"]): Promise<void>;
  /** Synchronous check at mutation/release; adapters also check before committing. */
  checkAccess?(): void;
  saveState(): Promise<void>;
  findVersion(pluginId: string, version: string): Promise<RoomPluginPackage | null>;
  getPackage(packageId: string): Promise<RoomPluginPackage | null>;
  listPackages(includeDeleted?: boolean): Promise<RoomPluginPackage[]>;
  quota(): Promise<{ count: number; bytes: number; lifetimeCount: number }>;
  insertPackage(value: RoomPluginPackage): Promise<void>;
  setPackageState(packageId: string, state: RoomPluginPackageState): Promise<void>;
  setUploadSettled(packageId: string): Promise<void>;
  listBindings(): Promise<StoredRoomPluginBinding[]>;
  getBinding(pluginId: string): Promise<StoredRoomPluginBinding | null>;
  saveBinding(value: StoredRoomPluginBinding): Promise<void>;
  deleteBinding(pluginId?: string): Promise<void>;
}
export interface RoomPluginRepository {
  transaction<T>(scope: RoomPluginScope, operation: (transaction: RoomPluginTransaction) => Promise<T>, options?: RoomPluginTransactionOptions): Promise<T>;
  /** Plain committed read without the parent lock; a change hint only. */
  readRevision?(scope: RoomPluginScope): Promise<number>;
}
export interface RoomPluginTransactionOptions {
  readOnly?: boolean;
  lockTimeoutMs?: number;
  /** Records a completed deletion that was already authorized before deleting the blob. */
  pageDeletion?: boolean;
  /** Internal server admission, never a caller/body-selected scope or role. */
  access?: { actor?: import("./access-contracts.js").RoomPluginAuthorActor; author?: boolean; channel?: boolean;
    handler?: { instanceId: string; generation: string } | null };
}

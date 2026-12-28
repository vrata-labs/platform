import type { LocalPluginPolicy, RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import type { PluginScene } from "./local-binding.js";
import type { RoomIdentityProof } from "../identity/contracts.js";
import type { RoomPluginAccessRole, RoomPluginBindingInput, RoomPluginBindings, RoomPluginPackage, RoomPluginScope, StoredRoomPluginBinding } from "./contracts.js";

/** Server-verified admission only. Body/query role, IDs or deadlines are never actors. */
export interface RoomPluginSessionActor {
  actorType: "room-session";
  proof: RoomIdentityProof;
  expiresAtSeconds: number;
  roomAdministratorAssignmentId?: string;
  /** Resolved by Identity v2, never copied from the plugin request. */
  serverAuthority?: Pick<import("../identity/effect-write-guard.js").RoomEffectActor, "role" | "isOwner"> & { revision: number };
}
export interface RoomPluginAdministratorActor {
  actorType: "administrator";
  scope: RoomPluginScope;
}
/** Browser page credential: only its hash crosses into storage, never an RS2/runtime proof. */
export interface RoomPluginPageSessionActor {
  actorType: "page-session";
  scope: RoomPluginScope;
  tokenHash: string;
  portal: boolean;
  /** Configured recipient origin for managed rp1p credentials; null for local rp1. */
  origin: string | null;
}
export type RoomPluginAuthorActor = RoomPluginSessionActor | RoomPluginAdministratorActor | RoomPluginPageSessionActor;

export type RoomPluginAccessErrorCode = "plugin_identity_not_active" | "plugin_author_forbidden" | "plugin_content_not_bound" | "plugin_binding_changed" | "plugin_ticket_invalid";
export class RoomPluginAccessError extends Error {
  constructor(readonly code: RoomPluginAccessErrorCode) { super(code); this.name = "RoomPluginAccessError"; }
}

declare const uploadTicket: unique symbol;
declare const cleanupTicket: unique symbol;
declare const contentTicket: unique symbol;
/** Internal tickets contain server-only metadata; never serialize them to HTTP. */
export interface RoomPluginUploadTicket {
  readonly [uploadTicket]: true;
  readonly package: Readonly<RoomPluginPackage>;
  readonly disposition: "write" | "resume" | "ready";
}
export interface RoomPluginCleanupTicket {
  readonly [cleanupTicket]: true;
  readonly package: Readonly<RoomPluginPackage>;
}
export interface RoomPluginContentTicket {
  readonly [contentTicket]: true;
  readonly package: Readonly<RoomPluginPackage>;
  readonly binding: Readonly<StoredRoomPluginBinding>;
  readonly revision: number;
}
export interface RoomPluginAuthorLibrary extends RoomPluginBindings { local?: LocalPluginPolicy; packages: RoomPluginPackage[] }
export interface RoomPluginRuntimeSnapshot extends RoomPluginBindings {
  local?: Map<string, { clientSha256: string; shared?: { name: string; commands: string[]; motion?: string }[];
    scene?: { manifestSha256: string; assetSha256: string } }>;
  /** Computed at fenced release, bounded by the original session deadline. */
  leaseExpiresAtMs: number;
}

export interface RoomPluginAuthorAccess {
  /** Admission before body buffering; mutations still revalidate independently. */
  authorize(): Promise<string | void>;
  reservePackage(bytes: Uint8Array, backendFingerprint: string): Promise<RoomPluginUploadTicket>;
  publishPackage(ticket: RoomPluginUploadTicket): Promise<RoomPluginPackage>;
  putBinding(pluginId: string, input: RoomPluginBindingInput, expectedRevision: number, scene?: PluginScene, generation?: string | null): Promise<RoomPluginBindings>;
  removeBinding(pluginId: string, expectedRevision: number, format?: 1 | 2): Promise<RoomPluginBindings & {
    previous?: Pick<StoredRoomPluginBinding, "version" | "artifactSha256">;
  }>;
  beginPackageDeletion(packageId: string, format?: 1 | 2): Promise<RoomPluginCleanupTicket>;
  releaseLibrary(send: (library: RoomPluginAuthorLibrary) => undefined, scene?: PluginScene, generation?: string | null): Promise<void>;
}
export interface RoomPluginContentAccess<T> {
  prepareBoundContent(packageId: string): Promise<RoomPluginContentTicket>;
  /** Validates the private object, then rechecks admission before synchronous delivery of only T. */
  releaseBoundContent(ticket: RoomPluginContentTicket, bytes: Uint8Array, send: (part: T) => undefined): Promise<void>;
}
export interface RoomPluginRuntimeAccess extends RoomPluginContentAccess<Uint8Array> {
  client?(bindingId: string, generation: number): RoomPluginContentAccess<{ bytes: Uint8Array; clientPartSha256: string }>;
  /** Point-in-time decision only; never a transferable grant. */
  allowsChannel(pluginId: string, bindingId: string, generation: number,
    action: import("./access-policy.js").PluginChannelAction): Promise<boolean>;
  releaseSnapshot(send: (snapshot: RoomPluginRuntimeSnapshot) => undefined, withShared?: boolean, withExternal?: boolean): Promise<void>;
}
/** Continuations can settle/clean an admitted operation; they cannot publish or bind. */
export interface RoomPluginContinuation {
  settleUpload(ticket: RoomPluginUploadTicket, outcome: "acked" | "rejected"): Promise<RoomPluginCleanupTicket | null>;
  abandonUnpublished(ticket: RoomPluginUploadTicket): Promise<RoomPluginCleanupTicket | null>;
  confirmDeletion(ticket: RoomPluginCleanupTicket): Promise<void>;
}
export class PluginHandlerReplaced extends Error {}
export type PluginHandler = { instanceId: string; generation: string } | null;
export interface ServerPluginSnapshot {
  roomInstance: string;
  revision: number;
  leaseExpiresAtMs: number;
  installedBindingIds: string[];
  bindings: Array<Pick<StoredRoomPluginBinding, "bindingId" | "generation" | "packageId" | "artifactSha256" | "config">
    & { manifest: RoomPluginV2Manifest; roomSha256?: string; descriptorSha256: string; externalCommandEnabled?: true;
      channels: { name: string; readers: RoomPluginAccessRole[]; commands: { name: string; roles: RoomPluginAccessRole[] }[] }[] }>;
}
export type ServerPluginAction =
  | { kind: "command"; channel: string; operation: string }
  | { kind: "subscribe"; channel: string }
  | { kind: "outcome"; channel: string; senderIdentityId: string };
export interface ServerPluginAuthorization {
  roomInstance: string;
  bindingId: string;
  generation: number;
  revision: number;
  packageId: string;
  artifactSha256: string;
  descriptorSha256: string;
  leaseExpiresAtMs: number;
  action: ServerPluginAction;
}
export interface RoomPluginAccessFactory {
  server(actor: RoomPluginSessionActor, handler: PluginHandler, scene?: PluginScene): {
    authorize(request: ServerPluginAuthorization, capture?: (target: import("./external-reader.js").ExternalRead) => void,
      phase?: "external-result"): Promise<boolean>;
    snapshot(send: (value: ServerPluginSnapshot) => undefined): Promise<void>;
    module(target: { roomInstance: string; bindingId: string; generation: number; revision: number; leaseExpiresAtMs: number }):
      RoomPluginContentAccess<{ bytes: Uint8Array; roomSha256: string }>;
  };
  readonly uploadPolicy?: import("./storage.js").RoomPluginUploadPolicy;
  author(actor: RoomPluginAuthorActor, client?: { shared: boolean; external: boolean }): RoomPluginAuthorAccess;
  /** undefined skips scene lookup (v1); null means v2 could not obtain an inventory. */
  runtime(actor: RoomPluginSessionActor, scene?: PluginScene | null): RoomPluginRuntimeAccess;
  readonly continuation: RoomPluginContinuation;
}

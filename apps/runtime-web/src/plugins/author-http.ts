import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_EXTERNAL_ACCEPT, parseRoomPluginJson, validateRoomPluginCapabilities, validateRoomPluginData,
  validateAnyRoomPluginManifest, canonicalPluginDescriptor, ROOM_PLUGIN_V2_LIMITS, validateRoomPluginLogicalName,
  validateRoomPluginSha256, type RoomPluginCapability, type RoomPluginConfig, type AnyRoomPluginManifest,
  type LocalPluginChoice, type LocalPluginPolicy, type LocalPluginTarget, type localPluginDescriptor } from "@vrata/room-plugin-sdk";
import { publicTarget } from "./runtime-dto.js";
import { isSceneEffectId } from "@vrata/shared-types";
import { boundedRoomPluginBody } from "./http.js";

export const ROOM_PLUGIN_LIBRARY_BYTES = ROOM_PLUGIN_LIMITS.packagesPerRoom * (2 * ROOM_PLUGIN_V2_LIMITS.manifestBytes + ROOM_PLUGIN_LIMITS.configBytes + 4096);
const LIBRARY_ITEMS = ROOM_PLUGIN_LIMITS.packagesPerRoom;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const packageStates = ["reserved", "ready", "cleanup-pending"] as const;

export interface RoomPluginAuthorPackage {
  packageId: string; pluginId: string; version: string; artifactSha256: string; byteLength: number;
  manifest: AnyRoomPluginManifest; state: (typeof packageStates)[number]; uploadSettled: boolean;
}
export interface RoomPluginAuthorBinding {
  packageId: string; pluginId: string; version: string; artifactSha256: string; enabled: boolean;
  /** Changes with every write of this binding; a form draft based on an older value is stale. */
  bindingRevision: number;
  descriptor?: {
    channels?: LocalPluginChoice["channels"];
    readRoles: string[];
    sceneContentHash?: string;
    resources: Array<LocalPluginTarget & { logicalName: string }>;
    catalogRefs?: Array<ReturnType<typeof publicTarget> & { logicalName: string }>;
  };
  config: RoomPluginConfig; approvedCapabilities: readonly RoomPluginCapability[];
}
export interface RoomPluginAuthorLibrary {
  local?: LocalPluginPolicy;
  revision: number; packages: readonly RoomPluginAuthorPackage[]; bindings: readonly RoomPluginAuthorBinding[];
}
export interface RoomPluginBindingWrite {
  schemaVersion?: 2;
  local?: { choice: LocalPluginChoice; descriptor: ReturnType<typeof localPluginDescriptor> };
  packageId: string; version: string; artifactSha256: string; enabled: boolean;
  config: RoomPluginConfig; approvedCapabilities: readonly RoomPluginCapability[];
}

export type RoomPluginAuthorFailure = "capability-unavailable" | "local-unavailable" | "unsupported" | "forbidden" | "session" | "conflict" | "approval-required" | "quota"
  | "bound" | "invalid-package" | "version-conflict" | "version-deleted" | "config-invalid" | "too-large" | "runtime-config-too-large" | "pending" | "unavailable";
/** Fixed failure classes only; server text, paths and bodies are never displayed. */
export class RoomPluginAuthorError extends Error {
  constructor(readonly failure: RoomPluginAuthorFailure) { super(failure); this.name = "RoomPluginAuthorError"; }
}
function invalid(): never { throw new RoomPluginAuthorError("unavailable"); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function counter(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}
function identifier(value: unknown, pattern: RegExp, maximum: number): string {
  if (typeof value !== "string" || value.length > maximum || !pattern.test(value)) invalid();
  return value;
}
const pluginId = (value: unknown) => identifier(value, /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/, 64);
const version = (value: unknown) => identifier(value, /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/, 32);
function config(value: unknown): RoomPluginConfig {
  const result = record(validateRoomPluginData(value, { maxBytes: ROOM_PLUGIN_LIMITS.configBytes }));
  if (Object.keys(result).length > ROOM_PLUGIN_LIMITS.configFields
    || Object.values(result).some(item => !["string", "number", "boolean"].includes(typeof item))) invalid();
  return result as RoomPluginConfig;
}

function roles(raw: unknown): string[] {
  if (!Array.isArray(raw) || new Set(raw).size !== raw.length) invalid();
  return raw.map(role => validateRoomPluginLogicalName(role));
}
function target(raw: unknown): LocalPluginTarget {
  const ref = record(raw);
  if (ref.capability !== "input.scene" && ref.capability !== "view.scene" && ref.capability !== "motion.bind") invalid();
  const hostResource = identifier(ref.hostResource, /^node:/, ROOM_PLUGIN_LIMITS.identifierBytes);
  if (!isSceneEffectId(hostResource.slice(5))) invalid();
  return { capability: ref.capability, hostResource,
    ...(ref.capability !== "input.scene" ? { property: validateRoomPluginLogicalName(ref.property) } : {}) };
}
function policy(raw: unknown): LocalPluginPolicy {
  const value = record(raw), scene = value.scene === null ? null : record(value.scene);
  if (!Array.isArray(value.targets) || (!scene && value.targets.length)) invalid();
  if (value.publicTargets !== undefined && (!Array.isArray(value.publicTargets)
    || value.publicTargets.length > ROOM_PLUGIN_V2_LIMITS.capabilities)) invalid();
  if (value.serverTargets !== undefined && (!Array.isArray(value.serverTargets)
    || value.serverTargets.length > ROOM_PLUGIN_V2_LIMITS.capabilities)) invalid();
  const serverTargets = value.serverTargets?.map((item: unknown) => {
    const ref = record(item);
    if (!Array.isArray(ref.methods) || ref.methods.some(method => method !== "GET" && method !== "POST")) invalid();
    return { ...publicTarget(ref, true), methods: ref.methods, recovery: ref.recovery === true, motion: ref.motion === true };
  });
  return { ...(serverTargets ? { serverTargets } : {}),
    ...(value.publicTargets ? { publicTargets: value.publicTargets.map(item => publicTarget(item)) } : {}),
    ...(value.roomPolicyFingerprint !== undefined ? { roomPolicyFingerprint: validateRoomPluginSha256(value.roomPolicyFingerprint) } : {}),
    roles: roles(value.roles), targets: value.targets.map(target), policyFingerprint: validateRoomPluginSha256(value.policyFingerprint),
    scene: scene && { version: validateRoomPluginSha256(scene.version), contentHash: validateRoomPluginSha256(scene.contentHash) } };
}
function assignment(raw: unknown) {
  const value = record(raw);
  if (!Array.isArray(value.resources)) invalid();
  const contentHash = value.scene == null ? undefined : record(value.scene).contentHash;
  const catalogRefs = Array.isArray(value.catalogRefs) ? value.catalogRefs.filter(ref => ref.kind === "public-data" || ref.kind === "external-api")
    .map(ref => ({ ...publicTarget(ref, ref.kind === "external-api"), logicalName: validateRoomPluginLogicalName(ref.logicalName) })) : [];
  const channels = Array.isArray(value.channels) ? value.channels.map(item => {
    const channel = record(item), permissions = record(channel.permissions);
    return { name: validateRoomPluginLogicalName(channel.name), readRoles: roles(permissions.readRoles),
      operationRoles: Object.fromEntries(Object.entries(record(permissions.operationRoles)).map(([key, list]) =>
        [validateRoomPluginLogicalName(key), roles(list)])) };
  }) : [];
  return { ...(channels.length ? { channels } : {}), ...(catalogRefs.length ? { catalogRefs } : {}),
    ...(contentHash !== undefined ? { sceneContentHash: validateRoomPluginSha256(contentHash) } : {}), readRoles: roles(value.readRoles),
    resources: value.resources.flatMap(item => {
      const ref = record(item);
      if (ref.capability !== "input.scene" && ref.capability !== "view.scene" && ref.capability !== "motion.bind") return [];
      return [{ ...target(ref), logicalName: validateRoomPluginLogicalName(ref.logicalName) }];
    }) };
}

export function parseRoomPluginAuthorLibrary(bytes: Uint8Array | string): RoomPluginAuthorLibrary {
  try {
    const root = record(parseRoomPluginJson(bytes, { maxBytes: ROOM_PLUGIN_LIBRARY_BYTES, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth + 3 }));
    if (root.schemaVersion !== undefined && root.schemaVersion !== 2) invalid();
    const local = root.schemaVersion === 2 && root.local !== undefined ? policy(root.local) : undefined;
    if (!Array.isArray(root.packages) || !Array.isArray(root.bindings) || root.packages.length > LIBRARY_ITEMS || root.bindings.length > LIBRARY_ITEMS) invalid();
    const packages = root.packages.map(input => {
      const value = record(input), manifest = validateAnyRoomPluginManifest(value.manifest);
      const state = packageStates.find(item => item === value.state);
      const result = { packageId: identifier(value.packageId, uuid, 36), pluginId: pluginId(value.pluginId), version: version(value.version),
        artifactSha256: validateRoomPluginSha256(value.artifactSha256), byteLength: counter(value.byteLength), manifest,
        state: state ?? invalid(), uploadSettled: value.uploadSettled === true };
      if (manifest.schemaVersion === 2 && root.schemaVersion !== 2) invalid();
      if (manifest.id !== result.pluginId || manifest.version !== result.version) invalid();
      return Object.freeze(result);
    });
    const bindings = root.bindings.map(input => {
      const value = record(input);
      const pkg = packages.find(item => item.packageId === value.packageId);
      if (typeof value.enabled !== "boolean" || !pkg || pkg.pluginId !== value.pluginId || pkg.version !== value.version
        || pkg.artifactSha256 !== value.artifactSha256 || (pkg.manifest.schemaVersion === 2) !== Boolean(value.descriptor)) invalid();
      return Object.freeze({ packageId: identifier(value.packageId, uuid, 36), pluginId: pluginId(value.pluginId), version: version(value.version),
        artifactSha256: validateRoomPluginSha256(value.artifactSha256), enabled: value.enabled, bindingRevision: counter(value.bindingRevision), config: config(value.config),
        ...(value.descriptor ? { descriptor: assignment(value.descriptor) } : {}),
        approvedCapabilities: validateRoomPluginCapabilities(value.approvedCapabilities) });
    });
    if (new Set(bindings.map(binding => binding.pluginId)).size !== bindings.length) invalid();
    return Object.freeze({ revision: counter(root.revision), ...(local ? { local } : {}), packages: Object.freeze(packages), bindings: Object.freeze(bindings) });
  } catch { throw new RoomPluginAuthorError("unavailable"); }
}

export function roomPluginAuthorFailure(status: number, code: unknown, route: "library" | "upload" | "binding" | "package" = "library"): RoomPluginAuthorFailure {
  switch (code) {
    // A deleted release stays an immutable tombstone; re-uploading the same version never succeeds.
    case "plugin_invalid_transition": if (route === "upload") return "version-deleted"; break;
    case "unsupported_capability": return "capability-unavailable";
    case "plugin_invalid_binding": return "local-unavailable";
    case "plugin_identity_not_active": return "unsupported";
    case "plugin_author_forbidden": case "plugin_request_forbidden": return "forbidden";
    case "identity_required": case "identity_session_expired": return "session";
    case "plugin_revision_conflict": case "plugin_package_not_found": case "plugin_binding_changed": return "conflict";
    case "plugin_capability_approval_required": return "approval-required";
    case "plugin_runtime_config_too_large": return "runtime-config-too-large";
    case "plugin_quota_exceeded": case "plugin_history_quota_exceeded": return "quota";
    case "plugin_package_bound": return "bound";
    case "plugin_version_conflict": return "version-conflict";
    case "plugin_body_too_large": return "too-large";
    case "plugin_operation_pending": case "plugin_upload_pending": case "plugin_package_not_ready": case "room_plugin_cleanup_pending": return "pending";
  }
  // An API without plugin routes answers a generic 404: no author panel, not an error.
  if (status === 404) return "unsupported";
  if (status === 401) return "session";
  if (status === 413) return "too-large";
  if (status === 400 && typeof code === "string") return route === "binding" ? "config-invalid" : "invalid-package";
  return "unavailable";
}

/** Author routes with the caller's own RS2 or page session; no admin token, cookies or redirects. */
export function createRoomPluginAuthorHttp(input: {
  apiBaseUrl: string; roomId: string; token(): string | null; fetch?: typeof fetch;
} | {
  request(path: string, init: { method: "GET" | "POST" | "PUT" | "DELETE"; body?: string | Uint8Array; headers: Record<string, string>; signal: AbortSignal }): Promise<Response>;
}) {
  async function call(path: string, method: "GET" | "POST" | "PUT" | "DELETE", body: Uint8Array | object | undefined, maximum: number, timeoutMs: number,
    route: Parameters<typeof roomPluginAuthorFailure>[2]): Promise<Uint8Array> {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const binary = body instanceof Uint8Array;
      const headers: Record<string, string> = { accept: ROOM_PLUGIN_EXTERNAL_ACCEPT };
      if (body !== undefined) headers["content-type"] = binary ? "application/octet-stream" : "application/json";
      const init = { method, headers, signal: abort.signal, body: binary ? body : JSON.stringify(body) };
      let response: Response;
      if ("request" in input) {
        response = await input.request(path, init);
      } else {
        const token = input.token();
        if (!token) throw new RoomPluginAuthorError("session");
        const endpoint = new URL(`/api/rooms/${encodeURIComponent(input.roomId)}/plugins/${path}`, input.apiBaseUrl);
        headers.authorization = `Bearer ${token}`;
        response = await (input.fetch ?? globalThis.fetch).call(globalThis, endpoint.href, {
          ...init, body: init.body as BodyInit | undefined, credentials: "omit", redirect: "error", cache: "no-store"
        });
      }
      if (response.ok) return await boundedRoomPluginBody(response, maximum);
      let code: unknown;
      try { code = record(parseRoomPluginJson(await boundedRoomPluginBody(response, 2048))).error; } catch { code = undefined; }
      throw new RoomPluginAuthorError(roomPluginAuthorFailure(response.status, code, route));
    } catch (error) {
      if (error instanceof RoomPluginAuthorError) throw error;
      throw new RoomPluginAuthorError("unavailable");
    } finally { clearTimeout(timer); abort.abort(); }
  }
  const revisionOf = (bytes: Uint8Array) => {
    try { return counter(record(parseRoomPluginJson(bytes, { maxBytes: 1024 })).revision); }
    catch { throw new RoomPluginAuthorError("unavailable"); }
  };
  const segment = (value: string) => encodeURIComponent(value);
  return {
    async library(): Promise<RoomPluginAuthorLibrary> {
      return parseRoomPluginAuthorLibrary(await call("packages?schemaVersion=2", "GET", undefined, ROOM_PLUGIN_LIBRARY_BYTES, 8000, "library"));
    },
    async upload(bytes: Uint8Array): Promise<void> {
      if (bytes.byteLength > ROOM_PLUGIN_LIMITS.artifactBytes) throw new RoomPluginAuthorError("too-large");
      let format: unknown;
      try { format = record(record(parseRoomPluginJson(bytes, { maxBytes: ROOM_PLUGIN_LIMITS.artifactBytes,
        maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth })).manifest).schemaVersion; }
      catch { throw new RoomPluginAuthorError("invalid-package"); }
      if (format !== 1 && format !== 2) throw new RoomPluginAuthorError("invalid-package");
      await call(format === 2 ? "packages?schemaVersion=2" : "packages", "POST", bytes,
        ROOM_PLUGIN_V2_LIMITS.manifestBytes + 4096, 20_000, "upload");
    },
    /** approval names the exact capabilities the author just confirmed for this exact artifact. */
    async bind(pluginIdValue: string, expectedRevision: number, write: RoomPluginBindingWrite,
      approval: readonly RoomPluginCapability[] | null): Promise<number> {
      const local = write.local;
      const digest = local && await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalPluginDescriptor(local.descriptor)));
      const descriptorSha256 = digest && [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
      const body = { expectedRevision, schemaVersion: write.schemaVersion,
        ...(local ? { choice: local.choice, bindingApproval: { artifactSha256: write.artifactSha256, descriptorSha256 } } : {}),
        packageId: write.packageId, version: write.version, artifactSha256: write.artifactSha256,
        enabled: write.enabled, config: write.config, approvedCapabilities: [...write.approvedCapabilities],
        ...(approval ? { capabilityApproval: { artifactSha256: write.artifactSha256, capabilities: [...approval] } } : {}) };
      return revisionOf(await call(`bindings/${segment(pluginId(pluginIdValue))}`, "PUT", body, 1024, 8000, "binding"));
    },
    async unbind(pluginIdValue: string, expectedRevision: number, format: 1 | 2 = 1): Promise<number> {
      return revisionOf(await call(`bindings/${segment(pluginId(pluginIdValue))}${format === 2 ? "?schemaVersion=2" : ""}`, "DELETE", { expectedRevision }, 1024, 8000, "binding"));
    },
    async remove(packageId: string, format: 1 | 2 = 1): Promise<void> {
      await call(`packages/${segment(identifier(packageId, uuid, 36))}${format === 2 ? "?schemaVersion=2" : ""}`, "DELETE", undefined, 1024, 8000, "package");
    }
  };
}

export type RoomPluginAuthorHttpClient = ReturnType<typeof createRoomPluginAuthorHttp>;

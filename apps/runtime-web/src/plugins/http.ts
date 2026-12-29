import { identityRequirementFromResponse, type IdentityRequirementReason } from "@vrata/shared-types";
import { ROOM_PLUGIN_EXTERNAL_ACCEPT, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, parseRoomPluginJson } from "@vrata/room-plugin-sdk";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath, roomPluginClientPath, ROOM_PLUGIN_RUNTIME_CONFIG_BYTES,
  type RoomPluginRuntimeBinding, type RoomPluginRuntimeSnapshot } from "./runtime-dto.js";
import type { RoomPluginTokenProof } from "./token-bound.js";
import { RoomPluginRuntimeError } from "./runtime-errors.js";

export const ROOM_PLUGIN_SNAPSHOT_TIMEOUT_MS = 2000;

type DenialReason = IdentityRequirementReason | "unsupported" | "changed" | "blocked" | null;

export class RoomPluginHttpError extends RoomPluginRuntimeError {
  constructor(readonly disposition: "unsupported" | "denied" | "blocked" | "changed" | "unavailable" | "legacy",
    readonly denialReason: IdentityRequirementReason | Promise<DenialReason> | null = null) {
    super("network-unavailable"); this.name = "RoomPluginHttpError";
  }
}

function classifyDenial(status: number, bytes: Uint8Array, content: boolean): DenialReason {
  const body = parseRoomPluginJson(bytes);
  if ((status === 403 || status === 409) && body && typeof body === "object" && "error" in body) {
    if (body.error === "plugin_identity_not_active") return "unsupported";
    if (body.error === "room_access_denied") return "blocked";
    if (body.error === "plugin_binding_changed" || (content && body.error === "plugin_content_not_bound")) return "changed";
  }
  return identityRequirementFromResponse(status, body);
}

export async function boundedRoomPluginBody(response: Response, maximum: number): Promise<Uint8Array> {
  const length = response.headers.get("content-length"), encoding = response.headers.get("content-encoding");
  if (length !== null && (!encoding || encoding === "identity") && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > maximum)) {
    void response.body?.cancel().catch(() => undefined); throw new RoomPluginRuntimeError("network-unavailable");
  }
  if (!response.body) throw new RoomPluginRuntimeError("network-unavailable");
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > maximum) throw new RoomPluginRuntimeError("network-unavailable");
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

/** Dedicated bounded fetch. The general session-aware fetch clones JSON errors
 * without a byte cap; this transport classifies only bounded known identity DTOs. */
export function createRoomPluginHttp(input: { apiBaseUrl: string; roomId: string; fetch?: typeof fetch }) {
  const fetcher = input.fetch ?? globalThis.fetch;
  async function load(path: string, proof: RoomPluginTokenProof, signal: AbortSignal, maximum: number, content: boolean,
    onSnapshotMissing?: () => void) {
    if (signal.aborted) throw new RoomPluginHttpError("unavailable");
    const abort = new AbortController();
    const onAbort = () => abort.abort(); signal.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined, rejectAbort!: () => void;
    let abortDisposition: "unavailable" | "blocked" | "denied" = "unavailable";
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = () => reject(new RoomPluginHttpError(abortDisposition)); });
    abort.signal.addEventListener("abort", rejectAbort, { once: true });
    timer = setTimeout(() => abort.abort(), content ? ROOM_PLUGIN_LIMITS.bindingLeaseMs : ROOM_PLUGIN_SNAPSHOT_TIMEOUT_MS);
    let readingReason = false;
    const loading = (async () => {
      const response = await Reflect.apply(fetcher, globalThis, [new URL(path, input.apiBaseUrl).href, {
        headers: { authorization: `Bearer ${proof.token}`, ...(!content && path.includes("?") ? { accept: ROOM_PLUGIN_EXTERNAL_ACCEPT } : {}) },
        credentials: "omit", redirect: "error", cache: "no-store", signal: abort.signal
      }]) as Response;
      if (response.status === 200 && !response.headers.has("content-range"))
        return { bytes: await boundedRoomPluginBody(response, maximum), date: response.headers.get("date") };
      if (!content && response.status === 400) {
        const body = parseRoomPluginJson(await boundedRoomPluginBody(response, 2048));
        if (body && typeof body === "object" && "error" in body && body.error === "plugin_invalid_request")
          throw new RoomPluginHttpError("legacy");
        throw new RoomPluginHttpError("unavailable");
      }
      if (response.status === 404) {
        // A timeout cannot establish that the 404 affects only one package.
        abortDisposition = "blocked";
        if (!content && !abort.signal.aborted) onSnapshotMissing?.();
        const body = await boundedRoomPluginBody(response, 2048).then(bytes => parseRoomPluginJson(bytes)).catch(() => null);
        const code = body && typeof body === "object" && "error" in body ? body.error : null;
        if (content && code === "plugin_package_not_found") throw new RoomPluginHttpError("changed");
        if (code === "not_found") throw new RoomPluginHttpError(content ? "changed" : path.includes("?") ? "legacy" : "unsupported");
        // room_not_found and unrecognised replies cannot establish that only the route or package is missing.
        throw new RoomPluginHttpError("blocked");
      }
      if (response.status === 410 || response.status === 423) {
        void response.body?.cancel().catch(() => undefined);
        throw new RoomPluginHttpError("blocked");
      }
      if (response.status === 401 || response.status === 426 || response.status === 403 || response.status === 409) {
        const reason = Promise.race([boundedRoomPluginBody(response, 2048), cancelled])
          .then(bytes => classifyDenial(response.status, bytes, content)).catch(() => null);
        // Only a content response can revoke one binding without affecting its neighbours.
        if (content && (response.status === 403 || response.status === 409)) {
          // The outer cancellation race must match a failed read of the denial body.
          abortDisposition = "denied";
          const detail = await reason;
          if (detail === "unsupported" || detail === "blocked" || detail === "changed") throw new RoomPluginHttpError(detail);
          throw new RoomPluginHttpError("denied", detail);
        }
        // Snapshot headers revoke the lease even if the bounded reason never arrives.
        readingReason = true;
        throw new RoomPluginHttpError("denied", reason.finally(() => { clearTimeout(timer); abort.abort(); }));
      }
      void response.body?.cancel().catch(() => undefined); throw new RoomPluginHttpError("unavailable");
    })();
    try { return await Promise.race([loading, cancelled]); }
    catch (error) {
      if (error instanceof RoomPluginRuntimeError) throw error;
      throw new RoomPluginHttpError("unavailable");
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!readingReason) { clearTimeout(timer); abort.signal.removeEventListener("abort", rejectAbort); abort.abort(); }
    }
  }
  return {
    async snapshot(proof: RoomPluginTokenProof, signal: AbortSignal, onSnapshotMissing?: () => void): Promise<RoomPluginRuntimeSnapshot> {
      const path = `/api/rooms/${encodeURIComponent(input.roomId)}/plugins/runtime`;
      try {
        const { bytes, date } = await load(`${path}?schemaVersion=2&publicInputs=1`, proof, signal, ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, false, onSnapshotMissing);
        const snapshot = parseRoomPluginRuntimeSnapshot(bytes, input.roomId);
        const timestamp = date ? Date.parse(date) : NaN;
        // HTTP dates truncate fractional seconds. Reserve the entire second.
        if (!Number.isFinite(timestamp) || new Date(timestamp).toUTCString() !== date) return snapshot;
        return Object.freeze({ ...snapshot, serverTimeUpperMs: timestamp + 1000 });
      } catch (error) {
        if (!(error instanceof RoomPluginHttpError) || error.disposition !== "legacy") throw error;
        const { bytes } = await load(path, proof, signal, ROOM_PLUGIN_RUNTIME_CONFIG_BYTES, false, onSnapshotMissing);
        const legacy = parseRoomPluginRuntimeSnapshot(bytes, input.roomId);
        if (legacy.schemaVersion !== 1) throw new RoomPluginRuntimeError("invalid-runtime-config");
        return legacy;
      }
    },
    content(binding: RoomPluginRuntimeBinding, proof: RoomPluginTokenProof, signal: AbortSignal): Promise<Uint8Array> {
      const path = binding.client ? roomPluginClientPath(input.roomId, binding.packageId, binding.bindingId, binding.generation)
        : roomPluginContentPath(input.roomId, binding.packageId);
      if (binding.contentUrl !== path) return Promise.reject(new RoomPluginRuntimeError("invalid-runtime-config"));
      return load(path, proof, signal, binding.client ? ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes : ROOM_PLUGIN_LIMITS.artifactBytes, true)
        .then(response => response.bytes);
    }
  };
}

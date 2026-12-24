import { createHash } from "node:crypto";
import { canonicalPluginDescriptor, parseRoomPluginJson, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_CAPABILITY_SPECS,
  ROOM_PLUGIN_V2_LIMITS, validateRoomPluginDataSchema, type RoomPluginDataSchema } from "@vrata/room-plugin-sdk";
import { RoomPluginStorageError, type RoomPluginBindingCatalogRef } from "./contracts.js";
import { isPluginCatalogId } from "./format.js";

interface PublicInput {
  catalogId: string;
  url: string;
  schema: RoomPluginDataSchema;
  periodMs: number;
  maxBytes: number;
  protocolVersion: number;
  targetFingerprint: string;
}

function parseEntry(raw: unknown): PublicInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)
    || Object.keys(raw).some(key => !["catalogId", "url", "schema", "periodMs", "maxBytes", "protocolVersion"].includes(key))) throw Error();
  const { catalogId, url, schema, periodMs, maxBytes, protocolVersion } = raw as PublicInput;
  if (!isPluginCatalogId(catalogId) || typeof url !== "string"
    || !ROOM_PLUGIN_V2_CAPABILITY_SPECS["data.public.read"].supportedVersions.includes(protocolVersion)
    // Browser timers use a signed 32-bit delay. Larger values can cause immediate retries.
    || !Number.isSafeInteger(periodMs) || periodMs < ROOM_PLUGIN_LIMITS.timerMinIntervalMs || periodMs > 0x7fffffff
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > ROOM_PLUGIN_V2_LIMITS.messageBytes) throw Error();
  const address = new URL(url);
  // Only canonical HTTPS endpoints on explicit DNS hosts. Never interpolate a path into CSP.
  if (address.protocol !== "https:" || address.href !== url || address.username || address.password || /[?#]/.test(url)
    // URL accepts port zero and names beyond the DNS wire limit (253 characters without the final dot).
    || address.port === "0" || address.hostname.length > 253
    || !/^[a-z0-9.-]+$/.test(address.hostname) || !address.hostname.includes(".")
    || /(?:\.localhost|\.local|\.\d+)$/.test(address.hostname)
    || address.hostname.split(".").some(label => !label || label.startsWith("-") || label.endsWith("-") || label.length > 63)) throw Error();
  const entry = { catalogId, url, schema: validateRoomPluginDataSchema(schema), periodMs, maxBytes, protocolVersion };
  return { ...entry, targetFingerprint: createHash("sha256").update(canonicalPluginDescriptor(entry)).digest("hex") };
}

export function parsePublicInputs(text: string) {
  try {
    const raw = parseRoomPluginJson(text, { maxBytes: ROOM_PLUGIN_V2_LIMITS.manifestBytes, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth });
    if (!Array.isArray(raw) || raw.length > ROOM_PLUGIN_V2_LIMITS.capabilities) throw Error();
    const entries = raw.map(parseEntry);
    const byId = new Map(entries.map(input => [input.catalogId, input]));
    if (byId.size !== entries.length) throw Error();
    const origins = new Set(entries.map(input => new URL(input.url).origin));
    return {
      connectSrc: [...origins].join(" ") || "'none'",
      targets: entries.map(({ catalogId, protocolVersion, targetFingerprint }) => ({ catalogId, protocolVersion, targetFingerprint })),
      resolve(ref: RoomPluginBindingCatalogRef) {
        const input = byId.get(ref.catalogId);
        if (!input || ref.kind !== "public-data" || ref.access !== "read"
          || ref.protocolVersion !== input.protocolVersion || ref.targetFingerprint !== input.targetFingerprint) {
          throw new RoomPluginStorageError("plugin_invalid_binding");
        }
        return { logicalName: ref.logicalName, ...structuredClone(input) };
      }
    };
  } catch {
    throw new Error("Invalid ROOM_PLUGIN_PUBLIC_INPUTS");
  }
}

let cached: { text: string; catalog: ReturnType<typeof parsePublicInputs> } | undefined;
export function publicInputs() {
  const text = process.env.ROOM_PLUGIN_PUBLIC_INPUTS ?? "[]";
  if (cached?.text !== text) cached = { text, catalog: parsePublicInputs(text) };
  return cached.catalog;
}

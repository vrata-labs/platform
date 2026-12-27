import { createHash } from "node:crypto";
import { BlockList, isIP, SocketAddress } from "node:net";
import { canonicalPluginDescriptor, isPluginPublicUrl, parseRoomPluginJson, ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_V2_LIMITS, validateRoomPluginDataSchema, validateRoomPluginPositiveVersion,
  type RoomPluginDataSchema } from "@vrata/room-plugin-sdk";
import type { RoomPluginBindingCatalogRef } from "./contracts.js";
import { isPluginCatalogId } from "./format.js";
import { exchange, checkConnectionKey } from "./server-https.js";

type Method = { method: "GET"; response: RoomPluginDataSchema }
  | { method: "POST"; request: RoomPluginDataSchema; response: RoomPluginDataSchema };

export interface ServerConnection {
  catalogId: string;
  protocolVersion: number;
  url: string;
  addresses: string[];
  secretRef: string;
  methods: Method[];
  maxBytes: number;
  timeoutMs: number;
}

// Only global unicast pins. Exclude special-use, documentation and transition networks.
const globalUnicastV6 = new BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");
const excluded = new BlockList();
for (const subnet of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]) {
  const [ip, bits] = subnet.split("/");
  excluded.addSubnet(ip, Number(bits), isIP(ip) === 6 ? "ipv6" : "ipv4");
}

function pin(ip: string) {
  const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
  if (!isIP(ip) || (family === "ipv6" && (ip.includes("%") || !globalUnicastV6.check(ip, family)))
    || excluded.check(ip, family)) throw Error();
  return new SocketAddress({ address: ip, family }).address;
}

function parseMethod(raw: Method): Method {
  const response = validateRoomPluginDataSchema(raw.response);
  if (raw.method === "GET" && Object.keys(raw).length === 2) return { method: raw.method, response };
  if (raw.method === "POST" && Object.keys(raw).length === 3) {
    return { method: raw.method, request: validateRoomPluginDataSchema(raw.request), response };
  }
  throw Error();
}

function parseEntry(raw: ServerConnection) {
  const { catalogId, protocolVersion, url, addresses, secretRef, methods, maxBytes, timeoutMs } = raw;
  if (Object.keys(raw).length !== 8 || !isPluginCatalogId(catalogId) || !isPluginPublicUrl(url)
    || !isPluginCatalogId(secretRef) || secretRef.includes(":")
    || !Array.isArray(addresses) || !addresses.length || addresses.length > ROOM_PLUGIN_V2_LIMITS.arrayItems
    || !Array.isArray(methods) || !methods.length || new Set(methods.map(m => m.method)).size !== methods.length
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > ROOM_PLUGIN_V2_LIMITS.messageBytes
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) throw Error();
  const entry = { catalogId, protocolVersion: validateRoomPluginPositiveVersion(protocolVersion), url, secretRef,
    addresses: addresses.map(pin).sort(), methods: methods.map(parseMethod), maxBytes, timeoutMs };
  const targetFingerprint = createHash("sha256").update(canonicalPluginDescriptor(entry)).digest("hex");
  return { ...entry, targetFingerprint };
}

export function parseServerConnections(text: string, directory = "/run/vrata-plugin-secrets") {
  try {
    const raw = parseRoomPluginJson(text, { maxBytes: ROOM_PLUGIN_V2_LIMITS.manifestBytes, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth });
    if (!Array.isArray(raw) || raw.length > ROOM_PLUGIN_V2_LIMITS.capabilities) throw Error();
    const entries = (raw as unknown as ServerConnection[]).map(parseEntry);
    const byId = new Map(entries.map(entry => [entry.catalogId, entry]));
    if (byId.size !== entries.length) throw Error();
    const active = new Map<string, number>();
    return {
      targets: entries.map(({ catalogId, protocolVersion, targetFingerprint, methods }) =>
        ({ catalogId, protocolVersion, targetFingerprint, methods: methods.map(m => m.method) })),
      async checkSecrets() {
        try {
          for (const entry of entries) await checkConnectionKey(directory, entry.secretRef);
        } catch { throw Error("Invalid ROOM_PLUGIN_SERVER_CONNECTIONS secret"); }
      },
      async call(ref: RoomPluginBindingCatalogRef, method: Method["method"], payload?: unknown,
        read?: { signal: AbortSignal; scope: import("./external-reader.js").ExternalRead["scope"] }) {
        read?.signal.throwIfAborted();
        const entry = byId.get(ref.catalogId);
        const policy = entry?.methods.find(m => m.method === method);
        if (!entry || !policy || ref.kind !== "external-api" || ref.protocolVersion !== entry.protocolVersion
          || ref.targetFingerprint !== entry.targetFingerprint || (ref.access !== "write" && !(ref.access === "read" && method === "GET"))) {
          throw Error("plugin_connection_denied");
        }
        const count = active.get(entry.catalogId) ?? 0;
        if (count >= ROOM_PLUGIN_LIMITS.requestQueueSize) throw Error("plugin_connection_busy");
        active.set(entry.catalogId, count + 1);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        read?.signal.addEventListener("abort", cancel, { once: true });
        const deadline = performance.now() + entry.timeoutMs;
        // An I/O continuation can run before an already due timer.
        function checkDeadline() {
          if (performance.now() >= deadline) controller.abort();
          controller.signal.throwIfAborted();
        }
        const timeout = setTimeout(() => controller.abort(), entry.timeoutMs);
        try {
          // Keep the slot until even a non-cancellable OS lookup has settled.
          const result = exchange(entry, directory, policy, payload, controller.signal, checkDeadline, read?.scope).finally(() => {
            active.set(entry.catalogId, active.get(entry.catalogId)! - 1);
          });
          return await Promise.race([result, new Promise<never>((_, reject) =>
            controller.signal.addEventListener("abort", () => reject(Error()), { once: true }))]);
        } catch {
          const expired = controller.signal.aborted || performance.now() >= deadline;
          throw Error(expired ? "plugin_connection_timeout" : "plugin_connection_failed");
        } finally {
          clearTimeout(timeout);
          read?.signal.removeEventListener("abort", cancel);
        }
      }
    };
  } catch { throw Error("Invalid ROOM_PLUGIN_SERVER_CONNECTIONS"); }
}

let cached: { text: string; catalog: ReturnType<typeof parseServerConnections> } | undefined;
export function serverConnections() {
  const text = process.env.ROOM_PLUGIN_SERVER_CONNECTIONS ?? "[]";
  if (cached?.text !== text) cached = { text, catalog: parseServerConnections(text) };
  return cached.catalog;
}

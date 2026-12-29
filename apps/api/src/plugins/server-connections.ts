import { createHash } from "node:crypto";
import { BlockList, isIP, SocketAddress } from "node:net";
import { canonicalPluginDescriptor, isPluginPublicUrl, isRoomPluginPlainText, parseRoomPluginJson, ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_V2_LIMITS, validateRoomPluginDataSchema, validateRoomPluginDataValue, validateRoomPluginLogicalName, validateRoomPluginPositiveVersion,
  type RoomPluginDataSchema, type RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import type { RoomPluginBindingCatalogRef } from "./contracts.js";
import { isPluginCatalogId } from "./format.js";
import { exchange, checkConnectionKey, type ConnectionContext } from "./server-https.js";

type Exchange = { request: RoomPluginDataSchema; response: RoomPluginDataSchema };
export interface MotionPolicy { metresPerUnit: number; upAxis: "Y" | "Z"; intervalMs: number }
type Method = { method: "GET"; response: RoomPluginDataSchema; motion?: MotionPolicy }
  | ({ method: "POST"; recovery?: Exchange } & Exchange);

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

const motionFields = ["seriesId", "referenceTimeMs", "seqBoundary"];
const hasMotionFields = (schema: Extract<RoomPluginDataSchema, { type: "object" }>) =>
  motionFields.some(key => Object.hasOwn(schema.properties, key));

function supportsMotion(schema: RoomPluginDataSchema, metresPerUnit: number) {
  const object = (s: RoomPluginDataSchema, ...keys: string[]): s is Extract<RoomPluginDataSchema, { type: "object" }> =>
    s?.type === "object" && s.required?.length === keys.length && keys.every(key => s.required?.includes(key));
  if (!object(schema, ...motionFields)) return false;
  const { seriesId, referenceTimeMs, seqBoundary, sample } = schema.properties;
  if (!object(sample, "seriesId", "seq", "sampleTimeMs", "payload")) return false;
  const { seq, sampleTimeMs, payload } = sample.properties;
  if (!object(payload, "position", "orientation") || !supportsIdentifier(seriesId, true)
    || !covers(sample.properties.seriesId, seriesId)) return false;
  const ordered = (start: RoomPluginDataSchema, end: RoomPluginDataSchema, step: number) =>
    coversCounter(start, start) && coversCounter(end, end) && start.type === "number" && end.type === "number"
    && Math.max(0, Math.ceil(start.minimum)) + step <= Math.min(Number.MAX_SAFE_INTEGER, Math.floor(end.maximum));
  const vector = (s: RoomPluginDataSchema, length: number, scale: number, nonzero: boolean) => {
    if (s.type !== "array" || s.minItems > length || s.maxItems < length || s.items.type !== "number") return false;
    const { minimum, maximum, integer } = s.items;
    const low = integer ? Math.ceil(minimum) : minimum;
    const high = integer ? Math.floor(maximum) : maximum;
    return low <= high && (!nonzero || low < 0 || high > 0) && low * scale <= Number.MAX_VALUE && high * scale >= -Number.MAX_VALUE;
  };
  return ordered(seqBoundary, seq, 1) && ordered(referenceTimeMs, sampleTimeMs, 0)
    && vector(payload.properties.position, 3, metresPerUnit, false) && vector(payload.properties.orientation, 4, 1, true);
}

function parseMethod(raw: Method): Method {
  const response = validateRoomPluginDataSchema(raw.response);
  if (raw.method === "GET" && Object.keys(raw).length === 2) return { method: raw.method, response };
  if (raw.method === "GET" && raw.motion && Object.keys(raw).length === 3) {
    const { metresPerUnit, upAxis, intervalMs } = raw.motion;
    if (Object.keys(raw.motion).length !== 3 || !Number.isFinite(metresPerUnit) || metresPerUnit <= 0
      || (upAxis !== "Y" && upAxis !== "Z") || !Number.isSafeInteger(intervalMs) || intervalMs < 1
      || intervalMs > ROOM_PLUGIN_LIMITS.bindingLeaseMs || response.type !== "object"
      || !response.required?.includes("motion")
      || hasMotionFields(response)) throw Error();
    if (!supportsMotion(response.properties.motion, metresPerUnit)) throw Error();
    return { method: raw.method, response, motion: { metresPerUnit, upAxis, intervalMs } };
  }
  if (raw.method === "POST" && Object.keys(raw).length === 3) {
    return { method: raw.method, request: validateRoomPluginDataSchema(raw.request), response };
  }
  if (raw.method === "POST" && raw.recovery && Object.keys(raw).length === 4 && Object.keys(raw.recovery).length === 2) {
    return { method: raw.method, request: validateRoomPluginDataSchema(raw.request), response,
      recovery: { request: validateRoomPluginDataSchema(raw.recovery.request),
        response: validateRoomPluginDataSchema(raw.recovery.response) } };
  }
  throw Error();
}

type ExternalChannel = Extract<NonNullable<RoomPluginV2Manifest["channels"]>[number], { owner: "external" }>;

function accepts(schema: RoomPluginDataSchema, value: string | number | null) {
  try {
    validateRoomPluginDataValue(schema, value);
    return true;
  } catch { return false; }
}

// A string range must admit a nonblank identifier. The SDK checks the actual text on every reply.
function supportsIdentifier(schema: RoomPluginDataSchema, logical = false) {
  const limit = logical ? ROOM_PLUGIN_V2_LIMITS.logicalNameBytes : ROOM_PLUGIN_LIMITS.identifierBytes;
  if (schema.type === "string") return schema.maxBytes > 0 && schema.minBytes <= limit;
  return schema.type === "enum" && schema.values.every(value => {
    if (!logical) return isRoomPluginPlainText(value) && value.trim().length > 0 && Buffer.byteLength(value) <= limit;
    try { validateRoomPluginLogicalName(value); return true; } catch { return false; }
  });
}

// Direction matters: every value allowed on the wire must survive replay, including optional fields.
function covers(target: RoomPluginDataSchema | undefined, source: RoomPluginDataSchema): boolean {
  if (!target) return false;
  if (source.type === "null") return accepts(target, null);
  if (source.nullable && !accepts(target, null)) return false;
  switch (source.type) {
    case "boolean": return target.type === "boolean";
    case "enum": return source.values.every(value => accepts(target, value));
    case "string": return target.type === "string" && target.minBytes <= source.minBytes
      && target.maxBytes >= source.maxBytes && (!target.plainText || !!source.plainText);
    case "number": return target.type === "number" && target.minimum <= source.minimum && target.maximum >= source.maximum
      && (!target.integer || !!source.integer || (source.minimum === source.maximum && Number.isSafeInteger(source.minimum)));
    case "array": return target.type === "array" && target.minItems <= source.minItems && target.maxItems >= source.maxItems
      && (!source.maxItems || covers(target.items, source.items));
    case "object": return target.type === "object" && !target.required?.some(key => !source.required?.includes(key))
      && Object.entries(source.properties).every(([key, field]) => covers(target.properties[key], field));
  }
}

// SDK envelopes only carry nonnegative safe integers, even with a wider wire schema.
function coversCounter(target: RoomPluginDataSchema, source: RoomPluginDataSchema) {
  if (target?.type !== "number" || source?.type !== "number") return false;
  const first = Math.max(0, Math.ceil(source.minimum));
  const last = Math.min(Number.MAX_SAFE_INTEGER, Math.floor(source.maximum));
  return first <= last && target.minimum <= first && target.maximum >= last;
}

// GET must represent both the unchanged state and its successor. The result and
// recovery schemas cover GET revisions by construction (recoveryGuard).
function writableCounter(read: RoomPluginDataSchema, write: RoomPluginDataSchema, advance: number) {
  if (read?.type !== "number" || write?.type !== "number") return;
  const first = Math.max(0, Math.ceil(read.minimum), Math.ceil(write.minimum));
  const lastReadable = Math.min(Number.MAX_SAFE_INTEGER, Math.floor(read.maximum));
  const last = Math.min(Math.floor(write.maximum), lastReadable - advance);
  if (first > last) return;
  return (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && first <= value && value <= last;
}

const jsonBytes = (value: string | number) => Buffer.byteLength(JSON.stringify(value));
const arrayBytes = (count: number, item: number) => 2 + count * item + Math.max(0, count - 1);

// Bound compact JSON without materializing potentially large nested arrays. Field overrides
// apply only to this envelope, never to identically named properties inside a payload.
function maxJsonBytes(schema: RoomPluginDataSchema, fields: Record<string, number> = {}): number {
  const nullable = schema.type !== "null" && schema.nullable ? 4 : 0;
  switch (schema.type) {
    case "null": return 4;
    case "boolean": return 5;
    case "enum": return Math.max(nullable, ...schema.values.map(jsonBytes));
    // A one-byte control character can become \u00xx. Plain text excludes controls.
    case "string": return Math.max(nullable, 2 + schema.maxBytes * (schema.plainText ? 2 : 6));
    // Finite doubles use at most 17 significant digits plus sign, point and exponent or leading zeros.
    case "number": return schema.integer || schema.minimum === schema.maximum
      ? Math.max(nullable, jsonBytes(schema.minimum), jsonBytes(schema.maximum)) : 25;
    case "array": return Math.max(nullable, arrayBytes(schema.maxItems, maxJsonBytes(schema.items)));
    case "object": {
      let bytes = 2;
      for (const [key, field] of Object.entries(schema.properties)) {
        const size = Object.hasOwn(fields, key) ? fields[key] : maxJsonBytes(field);
        if (size) bytes += Number(bytes > 2) + jsonBytes(key) + 1 + size;
      }
      return Math.max(nullable, bytes);
    }
  }
}

// A POST alone, or a snapshot-only response, cannot settle a lost command.
function recoveryGuard({ methods, protocolVersion, maxBytes }: ServerConnection, channel?: ExternalChannel,
  sdkApiVersion?: number): false | ((command: unknown) => boolean) {
  const method = methods.find(m => m.method === "POST");
  const reader = methods.find(m => m.method === "GET");
  const get = reader?.response;
  if (!method?.recovery || get?.type !== "object" || method.request.type !== "object" || method.response.type !== "object") return false;
  const epoch = writableCounter(get.properties.epoch, method.request.properties.epoch, 0);
  const revision = writableCounter(get.properties.revision, method.request.properties.expectedRevision, 1);
  if (!epoch || !revision) return false;
  const { request, response } = method.recovery;
  if (request.type !== "object" || response.type !== "object") return false;
  const { pending, decision, settled, snapshot, connection, nonce } = response.properties;
  const fits = (schema: RoomPluginDataSchema, bytes: number) =>
    schema?.type === "string" && schema.minBytes <= bytes && schema.maxBytes >= bytes;
  const uuid = (schema: RoomPluginDataSchema) => fits(schema, 36);
  const required = (schema: typeof request, ...keys: string[]) => keys.every(key => schema.required?.includes(key));
  const exact = (schema: typeof request, ...keys: string[]) => required(schema, ...keys) && schema.required?.length === keys.length;
  const allowsVersion = (schema: RoomPluginDataSchema, version?: number) => schema?.type === "number"
    && (version === undefined || (schema.minimum <= version && version <= schema.maximum));
  const versions = (schema: typeof request) => allowsVersion(schema.properties.protocolVersion, protocolVersion)
    && allowsVersion(schema.properties.stateVersion, channel?.stateVersion) && required(schema, "protocolVersion", "stateVersion");
  const envelopeKeys = ["sdkApiVersion", "schemaVersion", "epoch", "channel", "kind", "direction", "payload"];
  const envelope = (schema: typeof request, version?: number) => {
    const { schemaVersion, epoch, channel: name } = schema.properties;
    return required(schema, ...envelopeKeys)
      && allowsVersion(schema.properties.sdkApiVersion, sdkApiVersion) && allowsVersion(schemaVersion, version)
      && epoch.type === "number" && (channel ? accepts(name, channel.name) : name.type === "string" || name.type === "enum");
  };
  // After removing the transport fields, both GET and POST must yield an SDK snapshot.
  const snapshotField = (schema: typeof request, key: string, transport: string[]) => {
    if (envelopeKeys.includes(key) || key === "revision" || transport.includes(key)) return true;
    const field = schema.properties[key];
    if (key === "visibility") return accepts(field, "public");
    if (key === "seriesId") return supportsIdentifier(field, true);
    return (key === "referenceTimeMs" || key === "seqBoundary") && coversCounter(field, field);
  };
  const supportsSnapshot = (schema: RoomPluginDataSchema, transport: string[] = []) => schema?.type === "object" && envelope(schema, channel?.publicSnapshot.schemaVersion)
    // Even optional motion fields would make an accepted snapshot differ from GET at the same revision.
    && (!reader?.motion || !hasMotionFields(schema))
    && schema.required?.every(key => snapshotField(schema, key, transport))
    && required(schema, "revision") && schema.properties.revision.type === "number"
    && (!channel || covers(schema.properties.payload, channel.publicSnapshot.schema))
    && accepts(schema.properties.kind, "snapshot") && accepts(schema.properties.direction, "host->client");
  if (decision?.type !== "object" || !exact(decision, "actor", "keyExpiresAtMs", "command", "result")
    || !allowsVersion(decision.properties.keyExpiresAtMs, 1)
    || !allowsVersion(decision.properties.keyExpiresAtMs, Number.MAX_SAFE_INTEGER)) return false;
  const { actor, command, result } = decision.properties;
  const wireVersions = ["protocolVersion", "stateVersion"];
  const supportsCommand = (schema: RoomPluginDataSchema, versions: string[]) => schema.type === "object" && envelope(schema)
    && exact(schema, ...envelopeKeys, ...versions, "commandId", "name", "expectedRevision") && uuid(schema.properties.commandId)
    && (schema.properties.name.type === "string" || schema.properties.name.type === "enum")
    && (!channel || channel.commands.every(c => allowsVersion(schema.properties.schemaVersion, c.schemaVersion)
      && accepts(schema.properties.name, c.name) && covers(schema.properties.payload, c.payloadSchema)))
    && schema.properties.expectedRevision.type === "number"
    && accepts(schema.properties.kind, "command") && accepts(schema.properties.direction, "host->room");
  const resultFields = [...wireVersions, "commandId", "status", "response", "reason"];
  // A rejection must echo the GET snapshot unchanged, including the absence of optional metadata.
  const echoesMetadata = (reply: typeof request) =>
    ["visibility", ...motionFields].every(key => {
      if (required(reply, key) && !required(get, key)) return false;
      const source = get.properties[key];
      if (!source) return true;
      const target = reply.properties[key];
      if (!target) return false;
      if (key === "visibility") return accepts(target, "public");
      return key === "seriesId" ? covers(target, source) : coversCounter(target, source);
    });
  const supportsResult = (schema: RoomPluginDataSchema) => schema.type === "object" && supportsSnapshot(schema, resultFields) && versions(schema)
    && (!schema.properties.reason || supportsIdentifier(schema.properties.reason))
    && required(schema, "commandId", "status") && uuid(schema.properties.commandId)
    && (!channel || channel.commands.every(c => c.outcomeSchema
      ? covers(schema.properties.response, c.outcomeSchema) : !required(schema, "response")))
    && ["accepted", "rejected", "conflict"].every(status => accepts(schema.properties.status, status));
  // Versions, routing fields and generated IDs are checked above against their actual protocol values.
  const replay = (source: typeof request, target: RoomPluginDataSchema, stripped: string[], ...fixed: string[]) => {
    if (target.type !== "object") return false;
    const constants = ["protocolVersion", "stateVersion", "sdkApiVersion", "schemaVersion", "channel", "kind", "direction", ...fixed];
    return !target.required?.some(key => stripped.includes(key) || !source.required?.includes(key))
      && Object.entries(source.properties).every(([key, field]) => {
        if (stripped.includes(key) || constants.includes(key)) return true;
        if (key === "epoch" || key === "revision" || key === "expectedRevision") return coversCounter(target.properties[key], field);
        return covers(target.properties[key], field);
      });
  };
  const validControl = versions(request) && versions(response) && uuid(request.properties.nonce)
    && exact(request, "kind", "protocolVersion", "stateVersion", "nonce", "attempt")
    && allowsVersion(request.properties.attempt, 1) && allowsVersion(request.properties.attempt, Number.MAX_SAFE_INTEGER)
    && accepts(request.properties.kind, "recover")
    && uuid(request.properties.commandId)
    && exact(response, "protocolVersion", "stateVersion", "nonce", "connection", "snapshot", "pending")
    && uuid(nonce) && uuid(connection) && supportsSnapshot(snapshot);
  if (!validControl || pending?.type !== "array" || !uuid(pending.items) || pending.minItems !== 0 || !pending.maxItems) return false;
  const getTransport = reader?.motion ? [...wireVersions, "motion"] : wireVersions;
  const validDecision = fits(actor, 64) && supportsCommand(command, []) && supportsResult(result)
    && versions(get) && supportsSnapshot(get, getTransport) && replay(get, snapshot, getTransport)
    && versions(method.request) && supportsCommand(method.request, wireVersions)
    && replay(method.request, command, wireVersions, "commandId", "name")
    && supportsResult(method.response) && echoesMetadata(method.response)
    && replay(method.response, result, [], "commandId", "status")
    // A decision echoes the epoch, and can report the expected (rejected) or current (conflict) revision.
    && coversCounter(method.response.properties.epoch, method.request.properties.epoch)
    && coversCounter(method.response.properties.revision, method.request.properties.expectedRevision)
    && coversCounter(method.response.properties.revision, get.properties.revision)
    && replay(method.response, snapshot, resultFields);
  if (!validDecision || settled?.type !== "object" || !exact(settled, "commandId", "digest")
    || !uuid(settled.properties.commandId) || !fits(settled.properties.digest, 64)) return false;

  // The cut contains both the current snapshot and the original result. A receipt and a
  // personal decision are mutually exclusive. All room-issued keys are UUIDs.
  const id = jsonBytes("0".repeat(36));
  const hash = jsonBytes("0".repeat(64));
  const logicalName = ROOM_PLUGIN_V2_LIMITS.logicalNameBytes + 2;
  const view = { channel: logicalName, kind: jsonBytes("snapshot"), direction: jsonBytes("host->client") };
  const control = { nonce: id, protocolVersion: jsonBytes(protocolVersion) };
  const receipt = maxJsonBytes(settled, { commandId: id, digest: hash });
  const personal = maxJsonBytes(decision, {
    actor: hash,
    command: maxJsonBytes(command, { channel: logicalName, name: logicalName, commandId: id,
      kind: jsonBytes("command"), direction: jsonBytes("host->room") }),
    result: maxJsonBytes(result, { ...view, commandId: id, status: jsonBytes("accepted") })
  });
  const cut = { ...control, connection: id, pending: arrayBytes(pending.maxItems, id), snapshot: maxJsonBytes(snapshot, view) };
  const fitsBudget = maxJsonBytes(request, { ...control, kind: jsonBytes("recover"), commandId: id }) <= maxBytes
    && maxJsonBytes(response, { ...cut, decision: personal, settled: 0 }) <= maxBytes
    && maxJsonBytes(response, { ...cut, decision: 0, settled: receipt }) <= maxBytes;
  if (!fitsBudget) return false;
  return (command: unknown) => !!command && typeof command === "object" && "epoch" in command && "expectedRevision" in command
    && epoch(command.epoch) && revision(command.expectedRevision);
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
  return { ...entry, targetFingerprint, canWrite: recoveryGuard(entry) };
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
      targets: entries.map(({ catalogId, protocolVersion, targetFingerprint, methods, canWrite }) =>
        ({ catalogId, protocolVersion, targetFingerprint, methods: methods.map(m => m.method),
          ...(methods.some(m => m.method === "GET" && m.motion) ? { motion: true } : {}),
          ...(canWrite ? { recovery: true } : {}) })),
      motionPolicy(catalogId: string) {
        return structuredClone(byId.get(catalogId)?.methods.find(m => m.method === "GET")?.motion);
      },
      supportsChannelRecovery(catalogId: string, channel: ExternalChannel, sdkApiVersion: number) {
        const entry = byId.get(catalogId);
        return !!entry?.canWrite && entry.protocolVersion === channel.protocolVersion
          && !!recoveryGuard(entry, channel, sdkApiVersion);
      },
      async checkSecrets() {
        try {
          for (const entry of entries) await checkConnectionKey(directory, entry.secretRef);
        } catch { throw Error("Invalid ROOM_PLUGIN_SERVER_CONNECTIONS secret"); }
      },
      async call(ref: RoomPluginBindingCatalogRef, method: Method["method"] | "recover", payload?: unknown, context?: ConnectionContext) {
        context?.signal.throwIfAborted();
        const entry = byId.get(ref.catalogId);
        const post = entry?.methods.find(m => m.method === "POST");
        const policy = method === "recover" ? entry?.canWrite && post?.recovery && { method: "POST" as const, ...post.recovery }
          : entry?.methods.find(m => m.method === method);
        if (!entry || !policy || ref.kind !== "external-api" || ref.protocolVersion !== entry.protocolVersion
          || (method === "POST" && post?.recovery && (!entry.canWrite || !entry.canWrite(payload)))
          || ref.targetFingerprint !== entry.targetFingerprint || (ref.access !== "write" && !(ref.access === "read" && method === "GET"))) {
          throw Error("plugin_connection_denied");
        }
        const count = active.get(entry.catalogId) ?? 0;
        if (count >= ROOM_PLUGIN_LIMITS.requestQueueSize) throw Error("plugin_connection_busy");
        active.set(entry.catalogId, count + 1);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        context?.signal.addEventListener("abort", cancel, { once: true });
        const deadline = performance.now() + entry.timeoutMs;
        // An I/O continuation can run before an already due timer.
        function checkDeadline() {
          if (performance.now() >= deadline) controller.abort();
          controller.signal.throwIfAborted();
        }
        const timeout = setTimeout(() => controller.abort(), entry.timeoutMs);
        try {
          // Keep the slot until even a non-cancellable OS lookup has settled.
          const result = exchange(entry, directory, policy, payload, controller.signal, checkDeadline, context).finally(() => {
            active.set(entry.catalogId, active.get(entry.catalogId)! - 1);
          });
          return await Promise.race([result, new Promise<never>((_, reject) =>
            controller.signal.addEventListener("abort", () => reject(Error()), { once: true }))]);
        } catch {
          const expired = controller.signal.aborted || performance.now() >= deadline;
          throw Error(expired ? "plugin_connection_timeout" : "plugin_connection_failed");
        } finally {
          clearTimeout(timeout);
          context?.signal.removeEventListener("abort", cancel);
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

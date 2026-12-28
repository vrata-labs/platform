import { createHash, createHmac, hkdfSync, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalPluginDescriptor, validateRoomPluginV2Message, type RoomPluginJson, type RoomPluginV2CommandMessage, type RoomPluginV2Manifest } from "@vrata/room-plugin-sdk";
import { getRoomSessionTokenSecret } from "@vrata/shared-types/session-token";
import type { PluginHandler } from "./access-contracts.js";
import type { ExternalRead } from "./external-reader.js";
import { serverConnections } from "./server-connections.js";

function ownerScope(scope: ExternalRead["scope"], handler: NonNullable<PluginHandler>, participantId: string, expiresAtMs: number) {
  const { tenantId, roomInstance, bindingId, generation } = scope;
  // The owner keys retries by actor, including retries handled by another API replica.
  const aliasKey = Buffer.from(hkdfSync("sha256", getRoomSessionTokenSecret(), "vrata.room-plugin", "external-actor", 32));
  const actor = createHmac("sha256", aliasKey)
    .update(JSON.stringify([tenantId, roomInstance, bindingId, generation, participantId])).digest("hex");
  return { ...scope, handler: { instanceId: handler.instanceId, generation: handler.generation }, actor, expiresAtMs };
}

type Channel = Extract<NonNullable<RoomPluginV2Manifest["channels"]>[number], { owner: "external" }>;
export const isExternalUuid = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

function parseDecision({ sdkApiVersion }: RoomPluginV2Manifest, channel: Channel, command: RoomPluginV2CommandMessage, result: RoomPluginJson) {
  const { protocolVersion, stateVersion } = channel;
  const definition = channel.commands.find(c => c.name === command.name);
  if (!definition) throw Error();
  const contract = { sdkApiVersion, commands: [{ ...definition, channel: channel.name }],
    snapshots: [{ ...channel.publicSnapshot, channel: channel.name }] };
  if (!result || typeof result !== "object" || !("commandId" in result)) throw Error();
  const { protocolVersion: protocol, stateVersion: version, commandId, status, response, reason, ...view } = result;
  if (protocol !== protocolVersion || version !== stateVersion || commandId !== command.commandId) throw Error();
  const snapshot = validateRoomPluginV2Message(contract, view, { expectedDirection: "host->client" });
  if (snapshot.kind !== "snapshot" || snapshot.epoch !== command.epoch) throw Error();
  if (status === "conflict" && snapshot.revision > command.expectedRevision) return { status, snapshot };
  if ((status !== "accepted" && status !== "rejected")
    || snapshot.revision !== command.expectedRevision + Number(status === "accepted")) throw Error();
  const personal = validateRoomPluginV2Message(contract, {
    sdkApiVersion, kind: "commandOutcome", direction: "host->client", channel: channel.name, name: command.name,
    schemaVersion: command.schemaVersion, commandId, status, epoch: command.epoch, revision: snapshot.revision,
    ...(response === undefined ? {} : { payload: response }), ...(reason === undefined ? {} : { reason })
  }, { expectedDirection: "host->client" });
  return { status, snapshot, personal };
}

/** A recovery POST never contains an operation to execute. The nonce binds the whole cut to this attempt. */
export async function recoverExternal({ scope, manifest, ref }: ExternalRead, handler: NonNullable<PluginHandler>,
  participantId: string, expiresAtMs: number, signal: AbortSignal, admit: () => Promise<boolean>, attempt: number, commandId?: string) {
  const channel = manifest.channels?.find(c => c.name === scope.channel);
  if (channel?.owner !== "external" || channel.connection !== ref.logicalName || ref.access !== "write"
    || channel.protocolVersion !== ref.protocolVersion) throw Error();
  const { protocolVersion, stateVersion } = channel;
  const nonce = randomUUID();
  const context = ownerScope(scope, handler, participantId, expiresAtMs);
  let admissionError: unknown;
  const value = await serverConnections().call(ref, "recover", { kind: "recover", protocolVersion, stateVersion, nonce, attempt,
    ...(commandId ? { commandId } : {}) }, { signal, scope: context, async beforeSend() {
      if (!await admit().catch(error => { admissionError = error; return false; })) throw Error();
      return () => { if (signal.aborted || Date.now() >= expiresAtMs) throw Error(); };
    } }).catch(error => { throw admissionError ?? error; });
  if (!value || typeof value !== "object" || !("connection" in value)) throw Error();
  const { connection, pending, snapshot: view, decision, settled } = value;
  if (value.nonce !== nonce || value.protocolVersion !== protocolVersion || value.stateVersion !== stateVersion
    || !isExternalUuid(connection) || !Array.isArray(pending)
    || !pending.every(isExternalUuid) || new Set(pending).size !== pending.length) throw Error();
  const { sdkApiVersion } = manifest;
  const snapshot = validateRoomPluginV2Message({ sdkApiVersion, snapshots: [{ ...channel.publicSnapshot, channel: channel.name }] },
    view, { expectedDirection: "host->client" });
  if (snapshot.kind !== "snapshot") throw Error();
  const cut = { snapshot, connection, pending };
  if (settled !== undefined) {
    if (decision !== undefined || !commandId || pending.includes(commandId) || !settled || typeof settled !== "object"
      || !("commandId" in settled) || settled.commandId !== commandId
      || typeof settled.digest !== "string" || !/^[a-f0-9]{64}$/.test(settled.digest)) throw Error();
    return { ...cut, settled: { commandId, digest: settled.digest } };
  }
  if (decision === undefined) return cut;
  if (!commandId || pending.includes(commandId) || !decision || typeof decision !== "object" || !("command" in decision)
    || decision.actor !== context.actor || typeof decision.keyExpiresAtMs !== "number"
    || !Number.isSafeInteger(decision.keyExpiresAtMs)) throw Error();
  const input = decision.command;
  if (!input || typeof input !== "object" || !("name" in input)) throw Error();
  const definition = channel.commands.find(c => c.name === input.name);
  if (!definition) throw Error();
  const command = validateRoomPluginV2Message({ sdkApiVersion, commands: [{ ...definition, channel: channel.name }] },
    input, { expectedDirection: "host->room" });
  if (command.kind !== "command" || command.commandId !== commandId || command.epoch === undefined) throw Error();
  const result = parseDecision(manifest, channel, command, decision.result);
  if (command.epoch !== snapshot.epoch) return { ...cut, retired: { commandId,
    digest: createHash("sha256").update(canonicalPluginDescriptor(command)).digest("hex") } };
  if (result.snapshot.revision > snapshot.revision || (result.snapshot.revision === snapshot.revision
    && !isDeepStrictEqual(result.snapshot, snapshot))) {
    // Keep the fence without releasing either view, the private reply or the rotated writer.
    return { pending, disputed: { commandId, epoch: snapshot.epoch, revision: snapshot.revision,
      digest: createHash("sha256").update(canonicalPluginDescriptor(command)).digest("hex"),
      snapshotDigest: createHash("sha256").update(canonicalPluginDescriptor(snapshot)).digest("hex") } };
  }
  return { ...cut, command, result, keyExpiresAtMs: decision.keyExpiresAtMs };
}

export async function writeExternal(target: ExternalRead, input: unknown, operation: string,
  handler: NonNullable<PluginHandler>, participantId: string, expiresAtMs: number, signal: AbortSignal,
  admit: () => Promise<boolean>, connection: string, keyExpiresAtMs = expiresAtMs) {
  const { manifest, ref, scope } = target;
  const channel = manifest.channels?.find(c => c.name === scope.channel);
  const definition = channel?.commands.find(c => c.name === operation);
  if (!connection || !definition || channel?.owner !== "external" || channel.connection !== ref.logicalName
    || ref.access !== "write" || channel.protocolVersion !== ref.protocolVersion) return { status: "denied" };
  const { sdkApiVersion } = manifest;
  const contract = { sdkApiVersion, commands: [{ ...definition, channel: scope.channel }],
    snapshots: [{ ...channel.publicSnapshot, channel: scope.channel }] };
  let sent = false;
  let admissionError: unknown;
  try {
    const command = validateRoomPluginV2Message(contract, input, { expectedDirection: "host->room" });
    if (command.kind !== "command" || command.epoch === undefined) return { status: "denied" };
    const writeScope = { ...ownerScope(scope, handler, participantId, expiresAtMs), connection, keyExpiresAtMs };
    const { protocolVersion, stateVersion } = channel;
    const result = await serverConnections().call(ref, "POST", { ...command, protocolVersion, stateVersion }, {
      signal, scope: writeScope,
      async beforeSend() {
        // The HTTPS adapter normalizes errors. Preserve the local authority's refusal separately.
        if (!await admit().catch(error => { admissionError = error; return false; })) throw Error();
        return () => {
          if (signal.aborted || Date.now() >= expiresAtMs) throw Error();
          sent = true;
        };
      }
    });
    if (!sent) throw Error();
    return parseDecision(manifest, channel, command, result);
  } catch {
    if (admissionError) throw admissionError;
    // Transport errors after req.end cannot prove that the owner did nothing.
    return { status: sent ? "unknown" : "denied" };
  }
}

import { createHmac, hkdfSync } from "node:crypto";
import { validateRoomPluginV2Message } from "@vrata/room-plugin-sdk";
import { getRoomSessionTokenSecret } from "@vrata/shared-types/session-token";
import type { PluginHandler } from "./access-contracts.js";
import type { ExternalRead } from "./external-reader.js";
import { serverConnections } from "./server-connections.js";

export async function writeExternal(target: ExternalRead, input: unknown, operation: string,
  handler: NonNullable<PluginHandler>, participantId: string, expiresAtMs: number, signal: AbortSignal,
  admit: () => Promise<boolean>) {
  const { manifest, ref, scope } = target;
  const channel = manifest.channels?.find(c => c.name === scope.channel);
  const definition = channel?.commands.find(c => c.name === operation);
  if (!definition || channel?.owner !== "external" || channel.connection !== ref.logicalName
    || ref.access !== "write" || channel.protocolVersion !== ref.protocolVersion) return { status: "denied" };
  const { sdkApiVersion } = manifest;
  const contract = { sdkApiVersion, commands: [{ ...definition, channel: scope.channel }],
    snapshots: [{ ...channel.publicSnapshot, channel: scope.channel }] };
  let sent = false;
  let admissionError: unknown;
  try {
    const command = validateRoomPluginV2Message(contract, input, { expectedDirection: "host->room" });
    if (command.kind !== "command" || command.epoch === undefined) return { status: "denied" };
    const { tenantId, roomInstance, bindingId, generation } = scope;
    // The owner keys retries by actor, including retries handled by another API replica.
    const aliasKey = Buffer.from(hkdfSync("sha256", getRoomSessionTokenSecret(), "vrata.room-plugin", "external-actor", 32));
    const actor = createHmac("sha256", aliasKey)
      .update(JSON.stringify([tenantId, roomInstance, bindingId, generation, participantId])).digest("hex");
    const writeScope = { ...scope, handler: { instanceId: handler.instanceId, generation: handler.generation }, actor, expiresAtMs };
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
    if (!sent || !result || typeof result !== "object" || !("commandId" in result)) throw Error();
    const { protocolVersion: protocol, stateVersion: version, commandId, status, response, reason, ...view } = result;
    if (protocol !== protocolVersion || version !== stateVersion || commandId !== command.commandId) throw Error();
    const snapshot = validateRoomPluginV2Message(contract, view, { expectedDirection: "host->client" });
    if (snapshot.kind !== "snapshot" || snapshot.epoch !== command.epoch) throw Error();
    if (status === "conflict" && snapshot.revision > command.expectedRevision) return { status, snapshot };
    if ((status !== "accepted" && status !== "rejected")
      || snapshot.revision !== command.expectedRevision + Number(status === "accepted")) throw Error();
    const personal = validateRoomPluginV2Message(contract, {
      sdkApiVersion, kind: "commandOutcome", direction: "host->client", channel: scope.channel, name: operation,
      schemaVersion: command.schemaVersion, commandId, status, epoch: command.epoch, revision: snapshot.revision,
      ...(response === undefined ? {} : { payload: response }), ...(reason === undefined ? {} : { reason })
    }, { expectedDirection: "host->client" });
    return { status, snapshot, personal };
  } catch {
    if (admissionError) throw admissionError;
    // Transport errors after req.end cannot prove that the owner did nothing.
    return { status: sent ? "unknown" : "denied" };
  }
}

import { canonicalPluginDescriptor, channelRequirements, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, RoomPluginValidationError, parseRoomPluginArtifactEnvelope,
  parseRoomPluginV2ClientArtifactEnvelope, selectRoomPluginV2Capabilities, validateRoomPluginConfig,
  type RoomPluginArtifact, type RoomPluginV2ClientArtifact, type RoomPluginConfig } from "@vrata/room-plugin-sdk";
import { localOfferings, type RoomPluginRuntimeBinding } from "./runtime-dto.js";
import { RoomPluginRuntimeError } from "./runtime-errors.js";

export interface VerifiedRoomPluginArtifact {
  artifact: RoomPluginArtifact | RoomPluginV2ClientArtifact; config: RoomPluginConfig;
  selection?: ReturnType<typeof selectRoomPluginV2Capabilities>;
}
async function sha256(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength); new Uint8Array(buffer).set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}

/** Hash exact private bytes before a VM exists; never import/evaluate the entry. */
export async function verifyRoomPluginArtifact(bytes: Uint8Array, binding: RoomPluginRuntimeBinding): Promise<VerifiedRoomPluginArtifact> {
  const maximum = binding.client ? ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes : ROOM_PLUGIN_LIMITS.artifactBytes;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > maximum) throw new RoomPluginRuntimeError("invalid-artifact");
  if (!globalThis.crypto?.subtle) throw new RoomPluginRuntimeError("insecure-context");
  try {
    const owned = new Uint8Array(bytes);
    if (binding.client) {
      if (await sha256(owned) !== binding.client.clientPartSha256) throw new RoomPluginRuntimeError("integrity-failed");
      const { artifact, clientBytes } = parseRoomPluginV2ClientArtifactEnvelope(owned);
      const { manifest } = artifact;
      if (artifact.sourceArtifactSha256 !== binding.artifactSha256 || manifest.clientSha256 !== binding.client.clientSha256
        || await sha256(clientBytes) !== manifest.clientSha256) throw new RoomPluginRuntimeError("integrity-failed");
      if (manifest.id !== binding.pluginId || manifest.version !== binding.version || binding.approvedCapabilities.length)
        throw new RoomPluginRuntimeError("invalid-artifact");
      const shared = binding.client.shared;
      const moving = shared?.filter(ref => ref.motion) ?? [];
      const targets = binding.client.scene?.resources.filter(ref => ref.capability === "motion.bind") ?? [];
      const external = manifest.channels?.some(channel => channel.owner === "external");
      if ((binding.client.externalReadOnly && !external) || !!manifest.channels?.length !== !!shared
        || manifest.channels?.some(channel => channel.owner !== (external ? "external" : "room")))
        throw new RoomPluginRuntimeError("unsupported-version");
      // Only a required stream with its own granted channel can drive a pose.
      // Optional streams without a resource keep their negotiated static fallback.
      const requirements = channelRequirements(manifest);
      const selection = selectRoomPluginV2Capabilities(requirements, localOfferings(binding).filter(offer => !external || offer.capability !== "room.execute"));
      const streams = selection.capabilities.filter(item => item.capability === "motion.stream.read");
      // Scene assignments belong to the installation. A participant may see only a subset.
      if (targets.some(target => selection.byName[target.logicalName]?.status !== "enabled")
        || streams.length !== targets.length || streams.some(stream =>
        !manifest.channels?.some(channel => channel.name === stream.name)
        || !requirements.some(req => req.name === stream.name && req.required && req.capability === "motion.stream.read"))
        || new Set(moving.map(ref => ref.motion)).size !== moving.length
        || moving.some(ref => {
          const stream = requirements.find(req => req.name === ref.motion)?.resource;
          return (stream !== undefined && stream !== ref.name) || !targets.some(target => target.logicalName === ref.motion);
        })
        || shared?.some(ref => !!ref.motion !== streams.some(stream => stream.name === ref.name)))
        throw new RoomPluginRuntimeError("invalid-artifact");
      if (shared && (!selection.enabledCapabilities.includes("shared.snapshot.read")
        || (!external && !selection.enabledCapabilities.includes("room.execute")) || shared.some(ref => {
          const channel = manifest.channels?.find(item => item.name === ref.name);
          return !channel || ref.commands.some(name => !selection.enabledCapabilities.includes("shared.command.send")
            || !channel.commands.some(command => command.name === name));
        }))) throw new RoomPluginRuntimeError("invalid-artifact");
      for (const { logicalName, targetFingerprint, ...target } of binding.client.publicInputs ?? []) {
        if (selection.byName[logicalName]?.capability !== "data.public.read"
          || await sha256(new TextEncoder().encode(canonicalPluginDescriptor(target))) !== targetFingerprint)
          throw new RoomPluginRuntimeError("invalid-artifact");
      }
      if (binding.client.scene?.resources.some(ref => selection.byName[ref.logicalName]?.capability !== ref.capability))
        throw new RoomPluginRuntimeError("invalid-artifact");
      if (binding.client.ui?.some(id => !selection.enabledCapabilities.includes(id))) throw new RoomPluginRuntimeError("invalid-artifact");
      return Object.freeze({ artifact, selection, config: validateRoomPluginConfig(manifest.configSchema, binding.config) });
    }
    if (await sha256(owned) !== binding.artifactSha256) throw new RoomPluginRuntimeError("integrity-failed");
    const envelope = parseRoomPluginArtifactEnvelope(owned);
    const { manifest } = envelope.artifact;
    if (manifest.id !== binding.pluginId || manifest.version !== binding.version
      || binding.approvedCapabilities.some(capability => !manifest.requestedCapabilities.includes(capability))) {
      throw new RoomPluginRuntimeError("invalid-artifact");
    }
    if (await sha256(envelope.entryBytes) !== manifest.entrySha256) throw new RoomPluginRuntimeError("integrity-failed");
    const config = validateRoomPluginConfig(manifest.configSchema, binding.config);
    return Object.freeze({ artifact: envelope.artifact, config });
  } catch (error) {
    if (error instanceof RoomPluginRuntimeError) throw error;
    if (error instanceof RoomPluginValidationError && error.code.startsWith("unsupported_")) throw new RoomPluginRuntimeError("unsupported-version");
    throw new RoomPluginRuntimeError("invalid-artifact");
  }
}

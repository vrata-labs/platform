import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ROOM_PLUGIN_LIMITS, validateRoomPluginConfig, validateRoomPluginV2Manifest, validateRoomPluginV2Message,
  type RoomPluginJson, type RoomPluginV2CommandMessage, type RoomPluginV2CommandOutcomeMessage,
  type RoomPluginV2Manifest, type RoomPluginV2SnapshotMessage
} from "@vrata/room-plugin-sdk";
import type { PluginAction, ServerBinding } from "./configuration.js";
import type { Member } from "./room-bindings.js";
import { runTransition, type TransitionHost } from "./transition.js";

interface Host extends Omit<TransitionHost, "manifest" | "actorGeneration"> {
  binding: ServerBinding;
  roomId: string;
  signal: AbortSignal;
  current(): boolean;
  member(member: Member): boolean;
  authorize(actor: Pick<Member, "session" | "token">, action: PluginAction, signal: AbortSignal): Promise<number>;
}

interface Position {
  state: RoomPluginJson;
  snapshot: RoomPluginV2SnapshotMessage;
}

type Change = { fromGeneration: number; toGeneration: number; decision: "transfer" | "reset" };
type Result =
  | { status: "busy" | "denied" | "failed" | "invalid" }
  | { status: "snapshot" | "conflict"; snapshot: RoomPluginV2SnapshotMessage }
  | { status: "accepted"; snapshot: RoomPluginV2SnapshotMessage; personal: RoomPluginV2CommandOutcomeMessage }
  | { status: "rejected"; personal: RoomPluginV2CommandOutcomeMessage };

// Only the slot retains positions. Neither a socket nor an old queue can open a successor.
export class BindingMemory {
  private previous?: { generation: number; actorGeneration: number; manifest: RoomPluginV2Manifest; positions: Map<string, Position> }
    | { generation: number };
  // Process restarts lose the in-memory counters. Seed once per binding, then advance on reset.
  private nextEpoch = randomInt(2 ** 48 - 1);

  detach(generation: number) {
    // A gap in server ownership breaks continuity. Retain only the reset boundary and epoch counter.
    this.previous = { generation: this.previous?.generation ?? generation };
  }

  replace(generation: number, lastRevision: number, nextGeneration: number) {
    // Each binding write takes the next library revision (API storage.putBinding).
    // Never bridge an unseen write or a generation whose queue was never confirmed.
    if (nextGeneration !== lastRevision + 1 || (this.previous && this.previous.generation !== generation)) {
      this.detach(generation);
    }
  }

  attach(host: Host) {
    let queue: ReturnType<typeof createQueue> | undefined;
    const manifest = validateRoomPluginV2Manifest(host.binding.manifest);
    return (change?: Change) => {
      if (!host.current()) throw new Error("inactive_binding");
      const { generation, roomSha256 } = host.binding;
      if (!roomSha256 || manifest.roomSha256 !== roomSha256) throw new Error("wrong_room_module");
      validateRoomPluginConfig(manifest.configSchema, host.binding.config);
      const old = this.previous;
      let actorGeneration = generation;
      let positions = new Map<string, Position>();
      if (old?.generation === generation) {
        if (change || !("manifest" in old) || !isDeepStrictEqual(manifest, old.manifest)) throw new Error("binding_changed");
        positions = old.positions;
        actorGeneration = old.actorGeneration;
      } else if (old) {
        if (generation <= old.generation || change?.fromGeneration !== old.generation || change.toGeneration !== generation
          || (change.decision !== "reset" && change.decision !== "transfer")) throw new Error("change_confirmation_required");
        if (change.decision === "transfer") {
          if (!("positions" in old) || !old.positions.size) throw new Error("missing_state");
          for (const name of old.positions.keys()) {
            const before = old.manifest.channels?.find(c => c.name === name);
            const after = manifest.channels?.find(c => c.name === name);
            if (manifest.id !== old.manifest.id || before?.owner !== "room" || after?.owner !== "room"
              || before.stateVersion !== after.stateVersion || !isDeepStrictEqual(before.publicSnapshot, after.publicSnapshot)) {
              throw new Error("incompatible_channel");
            }
          }
          positions = new Map(old.positions);
          actorGeneration = old.actorGeneration;
        }
      } else if (change) {
        throw new Error("missing_state");
      }
      this.previous = { generation, actorGeneration, manifest, positions };
      return queue ??= createQueue(host, manifest, actorGeneration, positions, () => this.nextEpoch++);
    };
  }
}

function createQueue(host: Host, manifest: RoomPluginV2Manifest, actorGeneration: number,
  positions: Map<string, Position>, newEpoch: () => number) {
  const executor = { ...host, manifest, actorGeneration };
  const { sdkApiVersion } = manifest;
  let tail = Promise.resolve();
  let pending = 0;

  async function submit(member: Member, channel: string, input?: RoomPluginV2CommandMessage): Promise<Result> {
    const { session, socket, authority } = member;
    const { participantId, identityId, authorityRevision, roomAdministratorAssignmentId, sessionId, authEpoch } = session;
    const live = () => host.current() && host.member(member) && !socket.aborted && !authority.aborted
      && session.roomId === host.roomId && session.tenantId === host.tenantId && session.roomInstance === host.roomInstance
      && session.participantId === participantId && session.identityId === identityId && session.sessionId === sessionId
      && session.authEpoch === authEpoch && session.authorityRevision === authorityRevision
      && session.roomAdministratorAssignmentId === roomAdministratorAssignmentId;
    if (!live()) return { status: "denied" };
    const definition = manifest.channels?.find(c => c.name === channel);
    if (definition?.owner !== "room") return { status: "invalid" };
    const access = host.binding.channels.find(c => c.name === channel);
    const allowed = (roles: string[]) => roles.includes(session.role === "admin" ? "administrator" : session.role)
      || (session.isOwner && roles.includes("owner"))
      || (session.roomAdministratorAssignmentId && roles.includes("administrator"));
    // A command also returns a personal outcome, which requires channel read access.
    if (!access || !allowed(access.readers)) return { status: "denied" };
    let command: RoomPluginV2CommandMessage | undefined;
    if (input !== undefined) {
      try {
        const operation = definition.commands.find(c => c.name === input.name);
        if (!operation || input.channel !== channel) return { status: "invalid" };
        const grant = access.commands.find(c => c.name === operation.name);
        if (!grant || !allowed(grant.roles)) return { status: "denied" };
        const parsed = validateRoomPluginV2Message({ sdkApiVersion, commands: [{ ...operation, channel }] },
          input, { expectedDirection: "host->room" });
        if (parsed.kind !== "command" || parsed.epoch === undefined) return { status: "invalid" };
        command = parsed;
      } catch { return { status: "invalid" }; }
    }

    if (pending >= ROOM_PLUGIN_LIMITS.requestQueueSize) return { status: "busy" };
    const signal = AbortSignal.any([host.signal, socket, authority]);
    const actor = { session, token: member.token };
    const execute = async (): Promise<Result> => {
      if (!live()) return { status: "denied" };
      const before = positions.get(channel);
      const valid = (until: number) => live() && performance.now() < until && positions.get(channel) === before;
      const context = { channel, participantId };
      if (!command || !before || command.epoch !== before.snapshot.epoch || command.expectedRevision !== before.snapshot.revision) {
        if (command && !before) return { status: "invalid" };
        const until = await host.authorize(actor, { kind: "subscribe", channel }, signal);
        if (!valid(until)) return { status: "denied" };
        if (before) return { status: command ? "conflict" : "snapshot", snapshot: structuredClone(before.snapshot) };
        const initial = await runTransition(executor, { ...context, kind: "init", hostTimeMs: Date.now() }, signal);
        if (initial.status !== "accepted" || !live()) return { status: "denied" };
        if (!valid(await host.authorize(actor, { kind: "subscribe", channel }, signal))) return { status: "denied" };
        const epoch = newEpoch();
        if (!Number.isSafeInteger(epoch)) return { status: "failed" };
        const snapshot: RoomPluginV2SnapshotMessage = {
          sdkApiVersion, kind: "snapshot", direction: "host->client", channel,
          schemaVersion: definition.publicSnapshot.schemaVersion, epoch,
          revision: 0, payload: initial.publicView
        };
        positions.set(channel, { state: initial.state, snapshot });
        return { status: "snapshot", snapshot: structuredClone(snapshot) };
      }
      const proposal = await runTransition(executor, {
        ...context, hostTimeMs: Date.now(), kind: "decide", state: before.state, command
      }, signal);
      if (!live()) return { status: "denied" };
      const readUntil = await host.authorize(actor, { kind: "outcome", channel, senderIdentityId: identityId }, signal);
      if (!valid(readUntil)) return { status: "denied" };
      const { name, schemaVersion, commandId } = command;
      const writeUntil = await host.authorize(actor, { kind: "command", channel, operation: name }, signal);
      if (!valid(Math.min(readUntil, writeUntil))) return { status: "denied" };
      const { epoch } = before.snapshot;
      const revision = before.snapshot.revision + Number(proposal.status === "accepted");
      if (!Number.isSafeInteger(revision)) return { status: "failed" };
      const personal: RoomPluginV2CommandOutcomeMessage = {
        sdkApiVersion, kind: "commandOutcome", direction: "host->client", name, schemaVersion, commandId,
        channel, epoch, revision, status: proposal.status,
        ...(proposal.status === "rejected" ? { reason: proposal.reason } : {}),
        ...(proposal.response === undefined ? {} : { payload: proposal.response })
      };
      if (proposal.status === "rejected") return { status: "rejected", personal };
      const snapshot = { ...before.snapshot, revision, payload: proposal.publicView };
      positions.set(channel, { state: proposal.state, snapshot });
      return { status: "accepted", snapshot: structuredClone(snapshot), personal };
    };
    pending++;
    const work = tail.then(execute).catch((): Result => ({ status: live() ? "failed" : "denied" }));
    tail = work.then(() => { pending--; });
    return work;
  }

  return {
    read: (member: Member, channel: string) => submit(member, channel),
    command: (member: Member, input: RoomPluginV2CommandMessage) => submit(member, input?.channel, input)
  };
}

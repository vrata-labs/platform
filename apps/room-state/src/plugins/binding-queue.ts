import { randomInt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalPluginDescriptor, ROOM_PLUGIN_LIMITS, validateRoomPluginConfig, validateRoomPluginV2Manifest, validateRoomPluginV2Message,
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
type Outcome =
  | { status: "conflict"; snapshot: RoomPluginV2SnapshotMessage }
  | { status: "accepted"; snapshot: RoomPluginV2SnapshotMessage; personal: RoomPluginV2CommandOutcomeMessage }
  | { status: "rejected"; personal: RoomPluginV2CommandOutcomeMessage };
type Result = Outcome | { status: "busy" | "denied" | "failed" | "invalid" | "unknown" }
  | { status: "snapshot"; snapshot: RoomPluginV2SnapshotMessage };

// Reserve a full retry window at issuance, including keys whose command never arrives.
const retryWindowMs = ROOM_PLUGIN_LIMITS.bindingLeaseMs;
const keyCapacity = Math.max(ROOM_PLUGIN_LIMITS.requestQueueSize,
  Math.ceil(ROOM_PLUGIN_LIMITS.requestsPerSecond * retryWindowMs / 1000));

interface Ticket {
  identityId: string;
  participantId: string;
  channel: string;
  epoch: number;
  deadline: number;
  canonical?: string;
  outcome?: Outcome;
}

class CommandKeys {
  private readonly tickets = new Map<string, Ticket>();

  issue(member: Member, channel: string, epoch: number) {
    const now = performance.now();
    for (const [id, ticket] of this.tickets) {
      if (ticket.deadline > now) break;
      this.tickets.delete(id);
    }
    if (this.tickets.size >= keyCapacity) return { status: "busy" } as const;
    const commandId = randomUUID();
    const { identityId, participantId } = member.session;
    this.tickets.set(commandId, { identityId, participantId, channel, epoch, deadline: now + retryWindowMs });
    return { status: "issued", commandId, epoch, validForMs: retryWindowMs } as const;
  }

  lookup(member: Member, channel: string, id: string) {
    const ticket = this.tickets.get(id);
    const { identityId, participantId } = member.session;
    if (ticket && ticket.identityId === identityId && ticket.participantId === participantId
      && ticket.channel === channel && performance.now() < ticket.deadline) return ticket;
  }
}

// Only the slot retains positions. Neither a socket nor an old queue can open a successor.
export class BindingMemory {
  private previous?: { generation: number; actorGeneration: number; manifest: RoomPluginV2Manifest;
    positions: Map<string, Position>; keys: CommandKeys }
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
      let keys = new CommandKeys();
      if (old?.generation === generation) {
        if (change || !("manifest" in old) || !isDeepStrictEqual(manifest, old.manifest)) throw new Error("binding_changed");
        positions = old.positions;
        keys = old.keys;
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
      this.previous = { generation, actorGeneration, manifest, positions, keys };
      return queue ??= createQueue(host, manifest, actorGeneration, positions, keys, () => this.nextEpoch++);
    };
  }
}

function createQueue(host: Host, manifest: RoomPluginV2Manifest, actorGeneration: number,
  positions: Map<string, Position>, keys: CommandKeys, newEpoch: () => number) {
  const executor = { ...host, manifest, actorGeneration };
  const { sdkApiVersion } = manifest;
  let tail = Promise.resolve();
  let pending = 0;
  const inFlight = new Map<Ticket, Promise<Result>>();
  let readingOutcomes = 0;

  function allowed(member: Member, roles: string[]) {
    const { session } = member;
    return roles.includes(session.role === "admin" ? "administrator" : session.role)
      || (session.isOwner && roles.includes("owner"))
      || (session.roomAdministratorAssignmentId && roles.includes("administrator"));
  }

  function issueKey(member: Member, channel: string) {
    if (!host.current() || !host.member(member) || member.socket.aborted || member.authority.aborted) {
      return { status: "denied" } as const;
    }
    const access = host.binding.channels.find(c => c.name === channel);
    if (!access || !allowed(member, access.readers) || !access.commands.some(c => allowed(member, c.roles))) {
      return { status: "denied" } as const;
    }
    const position = positions.get(channel);
    if (!position) return { status: "invalid" } as const;
    return keys.issue(member, channel, position.snapshot.epoch);
  }

  async function submit(member: Member, channel: string,
    request: { kind: "read" } | { kind: "command"; input: RoomPluginV2CommandMessage }
      | { kind: "outcome"; commandId: string }): Promise<Result> {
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
    // A command also returns a personal outcome, which requires channel read access.
    if (!access || !allowed(member, access.readers)) return { status: "denied" };
    let command: RoomPluginV2CommandMessage | undefined;
    if (request.kind === "command") {
      const { input } = request;
      try {
        const operation = definition.commands.find(c => c.name === input.name);
        if (!operation || input.channel !== channel) return { status: "invalid" };
        const grant = access.commands.find(c => c.name === operation.name);
        if (!grant || !allowed(member, grant.roles)) return { status: "denied" };
        const parsed = validateRoomPluginV2Message({ sdkApiVersion, commands: [{ ...operation, channel }] },
          input, { expectedDirection: "host->room" });
        if (parsed.kind !== "command" || parsed.epoch === undefined) return { status: "invalid" };
        command = parsed;
      } catch { return { status: "invalid" }; }
    }

    const signal = AbortSignal.any([host.signal, socket, authority]);
    const actor = { session, token: member.token };
    const id = request.kind === "outcome" ? request.commandId : command?.commandId;
    const ticket = id ? keys.lookup(member, channel, id) : undefined;
    if (request.kind !== "read" && (!ticket || (command && command.epoch !== ticket.epoch))) return { status: "invalid" };
    const current = () => live() && (!ticket || (performance.now() < ticket.deadline
      && positions.get(channel)?.snapshot.epoch === ticket.epoch));
    if (ticket && command) {
      const canonical = canonicalPluginDescriptor(command);
      ticket.canonical ??= canonical;
      if (ticket.canonical !== canonical) return { status: "invalid" };
    }
    const first = ticket && inFlight.get(ticket);
    if (ticket && (!command || first || ticket.outcome)) {
      // Join without taking another execution slot. Each reader needs its own fresh grant.
      if (readingOutcomes >= ROOM_PLUGIN_LIMITS.requestQueueSize) return { status: "busy" };
      readingOutcomes++;
      try {
        const completed = first && await first;
        if (!current()) return { status: "denied" };
        // Pin a retry to its attempt. A separate lookup reads the latest outcome after authorization.
        const attempt = command ? completed ?? ticket.outcome : undefined;
        const until = await host.authorize(actor, { kind: "outcome", channel, senderIdentityId: ticket.identityId }, signal);
        if (!current() || !(performance.now() < until)) return { status: "denied" };
        return structuredClone<Result>(attempt ?? ticket.outcome ?? { status: "unknown" });
      } catch { return { status: "denied" }; }
      finally { readingOutcomes--; }
    }

    if (pending >= ROOM_PLUGIN_LIMITS.requestQueueSize) return { status: "busy" };
    const execute = async (): Promise<Result> => {
      if (!current()) return { status: "denied" };
      const before = positions.get(channel);
      const valid = (until: number) => current() && performance.now() < until && positions.get(channel) === before;
      const context = { channel, participantId };
      if (!command || !before || command.epoch !== before.snapshot.epoch || command.expectedRevision !== before.snapshot.revision) {
        if (command && !before) return { status: "invalid" };
        const until = await host.authorize(actor, { kind: "subscribe", channel }, signal);
        if (!valid(until)) return { status: "denied" };
        if (before) {
          if (!ticket) return { status: "snapshot", snapshot: before.snapshot };
          ticket.outcome = { status: "conflict", snapshot: before.snapshot };
          return ticket.outcome;
        }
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
        return { status: "snapshot", snapshot };
      }
      const proposal = await runTransition(executor, {
        ...context, hostTimeMs: Date.now(), kind: "decide", state: before.state, command
      }, signal);
      if (!current() || !ticket) return { status: "denied" };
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
      if (proposal.status === "rejected") {
        ticket.outcome = { status: "rejected", personal };
      } else {
        const snapshot = { ...before.snapshot, revision, payload: proposal.publicView };
        positions.set(channel, { state: proposal.state, snapshot });
        ticket.outcome = { status: "accepted", snapshot, personal };
      }
      return ticket.outcome;
    };
    pending++;
    const work = tail.then(execute).catch((): Result => ({ status: live() ? "failed" : "denied" }));
    if (ticket) inFlight.set(ticket, work);
    tail = work.then(() => {
      if (ticket) inFlight.delete(ticket);
      pending--;
    });
    // Joined retries may still be awaiting authorization when the first caller gets its copy.
    return structuredClone(await work);
  }

  return {
    issueKey,
    outcome: (member: Member, channel: string, commandId: string) => submit(member, channel, { kind: "outcome", commandId }),
    read: (member: Member, channel: string) => submit(member, channel, { kind: "read" }),
    command: (member: Member, input: RoomPluginV2CommandMessage) => submit(member, input?.channel, { kind: "command", input })
  };
}

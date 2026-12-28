import { createHash, randomInt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalPluginDescriptor, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS, validateRoomPluginConfig, validateRoomPluginV2Manifest, validateRoomPluginV2Message,
  type RoomPluginJson, type RoomPluginV2CommandMessage, type RoomPluginV2CommandOutcomeMessage,
  type RoomPluginV2Manifest, type RoomPluginV2SnapshotMessage
} from "@vrata/room-plugin-sdk";
import type { ExternalRequest, PluginAction, ServerBinding } from "./configuration.js";
import type { Member } from "./room-bindings.js";
import { runTransition, type TransitionHost } from "./transition.js";
import { ExternalChannel, isExternalUuid, type RecoveryDispute } from "./external-channel.js";
import { MotionHistory } from "./external-motion.js";

export interface Host extends Omit<TransitionHost, "manifest" | "actorGeneration"> {
  binding: ServerBinding;
  roomId: string;
  signal: AbortSignal;
  current(): boolean;
  member(member: Member): boolean;
  authorize(actor: Pick<Member, "session" | "token">, action: PluginAction, signal: AbortSignal,
    receive?: (value: unknown) => void, write?: ExternalRequest): Promise<number>;
}

interface Position {
  state: RoomPluginJson;
  snapshot: RoomPluginV2SnapshotMessage;
}
type Notify = (channel: string, revision: number) => void;

type Change = { fromGeneration: number; toGeneration: number; decision: "transfer" | "reset" };
type Outcome =
  | { status: "conflict"; snapshot: RoomPluginV2SnapshotMessage }
  | { status: "accepted"; snapshot: RoomPluginV2SnapshotMessage; personal: RoomPluginV2CommandOutcomeMessage }
  | { status: "rejected"; personal: RoomPluginV2CommandOutcomeMessage };
type Result = (Outcome & { until: number }) | { status: "busy" | "denied" | "failed" | "invalid" }
  | { status: "unknown"; until: number }
  | { status: "snapshot"; snapshot: RoomPluginV2SnapshotMessage; until: number };

// Reserve a full retry window at issuance, including keys whose command never arrives.
const retryWindowMs = ROOM_PLUGIN_LIMITS.bindingLeaseMs;
const commandDigest = (canonical: string) => createHash("sha256").update(canonical).digest("hex");
const snapshotHash = (snapshot: RoomPluginV2SnapshotMessage) => commandDigest(canonicalPluginDescriptor(snapshot));
const keyCapacity = Math.max(ROOM_PLUGIN_LIMITS.requestQueueSize,
  Math.ceil(ROOM_PLUGIN_LIMITS.requestsPerSecond * retryWindowMs / 1000));

type RecoveryCut = Extract<Awaited<ReturnType<ExternalChannel["recover"]>>, { connection: string }>;

interface Ticket {
  identityId: string;
  participantId: string;
  channel: string;
  epoch: number;
  maxExternalRevision?: number;
  deadline: number;
  canonical?: string;
  settledBefore?: RoomPluginV2SnapshotMessage;
  recovered?: true;
  outcome?: Outcome;
}

class CommandKeys {
  private readonly tickets = new Map<string, Ticket>();
  private readonly receipts = new Map<string, { digest: string; deadline: number }>();
  // Survives socket/queue replacement and ticket expiry. Only a definitive answer clears it.
  pendingExternal?: { id: string; ticket: Ticket; before: RoomPluginV2SnapshotMessage };
  private readonly replaced = new Map<string, RoomPluginV2SnapshotMessage>();
  private readonly incompleteHistory = new Set<string>();
  private outstanding = new Set<string>();
  private readonly disputed = new Map<string, {
    channel: string; epoch: number; digest: string; revision?: number; snapshotDigest?: string; before?: RoomPluginV2SnapshotMessage
  }>();
  private overflow = false;

  get blocked() {
    return this.overflow || !!this.pendingExternal || this.outstanding.size > 0;
  }

  nextQuery() {
    return this.pendingExternal?.id ?? this.outstanding.values().next().value;
  }

  beforeDispatch(id: string | undefined, channel: string) {
    if (!id) return;
    const before = this.pendingExternal?.id === id ? this.pendingExternal.before
      : this.tickets.get(id)?.settledBefore ?? this.disputed.get(id)?.before;
    return before?.channel === channel ? before : undefined;
  }

  matchesKnownCommand(command: RoomPluginV2CommandMessage) {
    const id = command.commandId;
    const ticket = this.pendingExternal?.id === id ? this.pendingExternal.ticket : this.tickets.get(id);
    const original = ticket?.canonical;
    const digest = this.disputed.get(id)?.digest ?? this.receipts.get(id)?.digest;
    if (!original && !digest) return true;
    const canonical = canonicalPluginDescriptor(command);
    if ((!original || original === canonical) && (!digest || commandDigest(canonical) === digest)) return true;
    // A conflicting private reply reopens even a publicly settled key. Discard its snapshot.
    if (ticket?.settledBefore && original) this.disputeDispatch(command, ticket.settledBefore);
    else if (this.rememberPending([id]) && digest && !this.disputed.has(id)) {
      this.disputed.set(id, { channel: command.channel, epoch: command.epoch!, digest });
    }
    return false;
  }

  disputeDispatch(command: RoomPluginV2CommandMessage, before: RoomPluginV2SnapshotMessage) {
    const id = command.commandId;
    const ticket = this.pendingExternal?.id === id ? this.pendingExternal.ticket : this.tickets.get(id);
    if (ticket?.canonical && !this.disputed.has(id) && this.rememberPending([id])) {
      this.disputed.set(id, { channel: before.channel, epoch: before.epoch, before, digest: commandDigest(ticket.canonical) });
    }
  }

  disputeRecovery(id: string, dispute: RecoveryDispute, current?: RoomPluginV2SnapshotMessage) {
    if (!this.rememberPending([id])) return;
    const { channel, epoch, revision, digest, snapshotDigest } = dispute;
    const previous = this.disputed.get(id);
    if (previous?.snapshotDigest) return;
    const ticket = this.pendingExternal?.id === id ? this.pendingExternal.ticket : this.tickets.get(id);
    const original = previous?.digest ?? this.receipts.get(id)?.digest
      ?? (ticket?.canonical && commandDigest(ticket.canonical));
    const before = previous?.before ?? this.beforeDispatch(id, channel);
    const retained = this.replaced.get(this.snapshotKey(dispute));
    const reference = retained ?? [before, current].find(view => view?.epoch === epoch && view.revision === revision);
    // A substituted command cannot establish a reference view for the original one.
    this.disputed.set(id, { channel: previous?.channel ?? channel, epoch: previous?.epoch ?? before?.epoch ?? epoch,
      before, digest: original ?? digest, ...(!original || original === digest
        ? { revision, snapshotDigest: reference ? snapshotHash(reference) : snapshotDigest } : {}) });
  }

  private snapshotKey({ channel, epoch, revision }: Pick<RoomPluginV2SnapshotMessage, "channel" | "epoch" | "revision">) {
    return JSON.stringify([channel, epoch, revision]);
  }

  retainSnapshot(snapshot: RoomPluginV2SnapshotMessage, awaitingCut: boolean) {
    if (this.overflow) return;
    const key = this.snapshotKey(snapshot);
    if (this.replaced.has(key)) return;
    // Neither an empty pending list nor a public receipt rules out a later private lookup.
    // Keep recent views between attempts, pinning the existing evidence during recovery.
    if (this.replaced.size >= ROOM_PLUGIN_V2_LIMITS.arrayItems) {
      if (awaitingCut || this.blocked) {
        this.incompleteHistory.add(snapshot.channel);
        return;
      }
      const [oldest, view] = this.replaced.entries().next().value!;
      this.incompleteHistory.add(view.channel);
      this.replaced.delete(oldest);
    }
    this.replaced.set(key, snapshot);
  }

  finishAttempt() {
    this.pendingExternal = undefined;
  }

  agreesWithHistory(command: RoomPluginV2CommandMessage, snapshot: RoomPluginV2SnapshotMessage,
    current: RoomPluginV2SnapshotMessage | undefined, known: (RoomPluginV2SnapshotMessage | undefined)[],
    boundary?: RoomPluginV2SnapshotMessage) {
    const id = command.commandId;
    const dispute = this.disputed.get(id);
    const sameRevision = dispute?.channel === snapshot.channel && dispute.epoch === snapshot.epoch
      && dispute.revision === snapshot.revision;
    if (sameRevision && dispute.snapshotDigest !== snapshotHash(snapshot)) return false;
    const retained = this.replaced.get(this.snapshotKey(snapshot));
    const prior = [retained, current, ...known, boundary].find(view => view?.epoch === snapshot.epoch && view.revision === snapshot.revision
      && !isDeepStrictEqual(view, snapshot));
    // A full history limits confirmation, but must never hide an observed contradiction.
    if (!prior) {
      // Only older revisions may have been lost. The recovery boundary alone cannot prove one.
      return !this.incompleteHistory.has(snapshot.channel) || current?.epoch !== snapshot.epoch
        || snapshot.revision >= current.revision || !!retained || sameRevision
        || known.some(view => isDeepStrictEqual(snapshot, view));
    }
    // Keep the first known view even if polling advances or the queue is replaced.
    this.disputeRecovery(id, { channel: prior.channel, epoch: prior.epoch, revision: prior.revision,
      digest: commandDigest(canonicalPluginDescriptor(command)), snapshotDigest: snapshotHash(prior) });
    return false;
  }

  rememberPending(ids: string[], confirmed?: string) {
    // A later omission is not proof of settlement. Keep every observed key until a keyed confirmation.
    // The catalog bounds an entire array, independently of local ticket issuance.
    // If successive lists exceed that bound, a smaller list cannot repair the lost history.
    if (this.overflow) return false;
    const outstanding = new Set([...this.outstanding, ...ids]);
    if (confirmed) outstanding.delete(confirmed);
    if (outstanding.size > ROOM_PLUGIN_V2_LIMITS.arrayItems) {
      this.overflow = true;
      return false;
    }
    this.outstanding = outstanding;
    return true;
  }

  reconcile(query: string | undefined, cut: RecoveryCut, identityId: string, participantId: string) {
    const pending = this.pendingExternal?.id === query ? this.pendingExternal : undefined;
    const ticket = pending?.ticket ?? (query ? this.tickets.get(query) : undefined);
    const hasDecision = query && (cut.outcome || cut.digest);
    const dispute = query && this.disputed.get(query);
    // A receipt identifies the command, but cannot resolve a disputed view in the active epoch.
    const unresolved = dispute && cut.digest && (cut.snapshot.channel !== dispute.channel
      || cut.snapshot.epoch === dispute.epoch);
    const decisionDigest = cut.digest ?? (cut.command && commandDigest(canonicalPluginDescriptor(cut.command)));
    const matches = !unresolved && (!dispute || decisionDigest === dispute.digest)
      && (!ticket || ((pending || ticket.settledBefore) && this.matches(ticket.canonical, cut)));
    if (query && cut.digest && !ticket && matches) {
      // A receipt carries no sender or expiry. Cover the full remaining retry window without granting access.
      const now = performance.now();
      this.prune(now);
      const receipt = this.receipts.get(query);
      if (receipt ? receipt.digest !== cut.digest : this.receipts.size >= ROOM_PLUGIN_V2_LIMITS.arrayItems) {
        this.rememberPending([...cut.pending, query]);
        return false;
      }
      this.receipts.set(query, { digest: cut.digest, deadline: now + retryWindowMs });
    }
    if (!this.rememberPending(cut.pending, hasDecision && matches ? query : undefined)) return false;
    if (!query || !hasDecision) return true;
    if (!matches) return false;
    this.disputed.delete(query);
    if (cut.outcome) this.retainSnapshot(cut.decisionSnapshot, true);
    // A public receipt releases the writer, but the sender may fetch the private decision later.
    if (ticket) {
      ticket.settledBefore = cut.digest ? pending?.before ?? ticket.settledBefore : undefined;
      ticket.outcome = cut.outcome;
    } else if (cut.outcome && typeof cut.keyDeadline === "number" && performance.now() < cut.keyDeadline) {
      // A lookup or a dependent command can be the first to confirm a pre-restart decision.
      this.prune(performance.now());
      if (this.tickets.size >= keyCapacity) return false;
      this.tickets.set(query, { identityId, participantId, channel: cut.command.channel, epoch: cut.command.epoch!,
        deadline: cut.keyDeadline, outcome: cut.outcome, recovered: true });
      this.receipts.delete(query);
    }
    if (pending) this.pendingExternal = undefined;
    return true;
  }

  private matches(canonical: string | undefined, cut: RecoveryCut) {
    if (!canonical) return false;
    return cut.digest ? commandDigest(canonical) === cut.digest
      : !!cut.command && canonical === canonicalPluginDescriptor(cut.command);
  }

  private prune(now: number) {
    for (const [id, receipt] of this.receipts) {
      if (receipt.deadline <= now) this.receipts.delete(id);
    }
    // Recovered keys can expire before keys issued earlier by this process.
    for (const [id, ticket] of this.tickets) {
      if (ticket.deadline <= now) this.tickets.delete(id);
    }
  }

  issue(member: Member, channel: string, epoch: number, maxExternalRevision?: number) {
    const now = performance.now();
    this.prune(now);
    if (this.tickets.size >= keyCapacity) return { status: "busy" } as const;
    const commandId = randomUUID();
    const { identityId, participantId } = member.session;
    const deadline = now + retryWindowMs;
    this.tickets.set(commandId, { identityId, participantId, channel, epoch, deadline, maxExternalRevision });
    return { status: "issued", commandId, epoch, validForMs: retryWindowMs, until: deadline } as const;
  }

  lookup(member: Member, channel: string, id: string) {
    const ticket = this.tickets.get(id);
    const { identityId, participantId } = member.session;
    if (ticket && ticket.identityId === identityId && ticket.participantId === participantId
      && ticket.channel === channel && performance.now() < ticket.deadline) return ticket;
  }

  has(id: string) {
    return this.tickets.has(id);
  }
}

// Only the slot retains positions. Neither a socket nor an old queue can open a successor.
export class BindingMemory {
  private previous?: { generation: number; actorGeneration: number; manifest: RoomPluginV2Manifest;
    positions: Map<string, Position>; externalSnapshots: Map<string, RoomPluginV2SnapshotMessage>;
    motion: Map<string, MotionHistory>; keys: CommandKeys }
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
      if (manifest.roomSha256 !== roomSha256 || (!roomSha256 && !manifest.channels?.length)) throw new Error("wrong_room_module");
      validateRoomPluginConfig(manifest.configSchema, host.binding.config);
      const old = this.previous;
      let actorGeneration = generation;
      let positions = new Map<string, Position>();
      let externalSnapshots = new Map<string, RoomPluginV2SnapshotMessage>();
      let motion = new Map<string, MotionHistory>();
      let keys = new CommandKeys();
      if (old?.generation === generation) {
        if (change || !("manifest" in old) || !isDeepStrictEqual(manifest, old.manifest)) throw new Error("binding_changed");
        positions = old.positions;
        externalSnapshots = old.externalSnapshots;
        motion = old.motion;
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
      this.previous = { generation, actorGeneration, manifest, positions, externalSnapshots, motion, keys };
      return queue ??= createQueue(host, manifest, actorGeneration, positions, externalSnapshots, motion, keys, () => this.nextEpoch++);
    };
  }
}

function createQueue(host: Host, manifest: RoomPluginV2Manifest, actorGeneration: number,
  positions: Map<string, Position>, externalSnapshots: Map<string, RoomPluginV2SnapshotMessage>,
  motion: Map<string, MotionHistory>, keys: CommandKeys, newEpoch: () => number) {
  const executor = { ...host, manifest, actorGeneration };
  const { sdkApiVersion } = manifest;
  const waiting = new Set<() => Promise<void>>();
  let running = false;
  const inFlight = new Map<Ticket, Promise<Result>>();
  const listeners = new Set<Notify>();
  const external = new Map<string, ExternalChannel>();
  let connection: string | undefined;
  const history = {
    disputeRecovery: keys.disputeRecovery.bind(keys),
    retainSnapshot: (snapshot: RoomPluginV2SnapshotMessage) =>
      host.binding.externalCommandEnabled && keys.retainSnapshot(snapshot, !connection),
    agreesWithHistory: keys.agreesWithHistory.bind(keys),
    disputeDispatch: keys.disputeDispatch.bind(keys),
    matchesKnownCommand: keys.matchesKnownCommand.bind(keys)
  };
  for (const channel of manifest.channels ?? []) {
    if (channel.owner !== "external") continue;
    if (!motion.has(channel.name) && manifest.capabilities?.some(c =>
      c.required && c.capability === "motion.stream.read" && c.name === channel.name)) {
      motion.set(channel.name, new MotionHistory());
    }
    external.set(channel.name, new ExternalChannel(host, channel, allowed, externalSnapshots, history, motion.get(channel.name)));
  }
  let readingOutcomes = 0;
  let checkingFallbacks = 0;
  const fallbackGrants = new WeakMap<Member, Map<string, Promise<number>>>();
  const currentEpoch = (channel: string) => (externalSnapshots.get(channel) ?? positions.get(channel)?.snapshot)?.epoch;

  async function drain() {
    if (running) return;
    running = true;
    for (const start of waiting) {
      waiting.delete(start);
      await start();
    }
    running = false;
  }

  function allowed(member: Member, roles: string[]) {
    const { session } = member;
    return roles.includes(session.role === "admin" ? "administrator" : session.role)
      || (!!session.isOwner && roles.includes("owner"))
      || (!!session.roomAdministratorAssignmentId && roles.includes("administrator"));
  }

  function issueKey(member: Member, channel: string) {
    if (!host.current() || !host.member(member) || member.socket.aborted || member.authority.aborted) {
      return { status: "denied" } as const;
    }
    const access = host.binding.channels.find(c => c.name === channel);
    if (!access || !allowed(member, access.readers) || !access.commands.some(c => allowed(member, c.roles))) {
      return { status: "denied" } as const;
    }
    const snapshot = externalSnapshots.get(channel) ?? positions.get(channel)?.snapshot;
    if (!snapshot) return { status: "invalid" } as const;
    return keys.issue(member, channel, snapshot.epoch, externalSnapshots.get(channel)?.revision);
  }

  async function submit(member: Member, channel: string,
    request: { kind: "read"; cancelled?: AbortSignal } | { kind: "command"; input: RoomPluginV2CommandMessage }
      | { kind: "outcome"; commandId: string }): Promise<Result> {
    const { session, socket, authority } = member;
    const { participantId, identityId, authorityRevision, roomAdministratorAssignmentId, sessionId, authEpoch } = session;
    const cancelled = request.kind === "read" ? request.cancelled : undefined;
    const live = () => !cancelled?.aborted && host.current() && host.member(member) && !socket.aborted && !authority.aborted
      && session.roomId === host.roomId && session.tenantId === host.tenantId && session.roomInstance === host.roomInstance
      && session.participantId === participantId && session.identityId === identityId && session.sessionId === sessionId
      && session.authEpoch === authEpoch && session.authorityRevision === authorityRevision
      && session.roomAdministratorAssignmentId === roomAdministratorAssignmentId;
    if (!live()) return { status: "denied" };
    const definition = manifest.channels?.find(c => c.name === channel);
    if (!definition) return { status: "invalid" };
    if (definition.owner === "external" && request.kind === "read") return external.get(channel)!.read(member, cancelled);
    const access = host.binding.channels.find(c => c.name === channel);
    // A command also returns a personal outcome, which requires channel read access.
    if (!access || !allowed(member, access.readers)) return { status: "denied" };
    if (definition.owner === "external" && !access.commands.some(c => c.roles.length)) return { status: "denied" };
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

    const signal = AbortSignal.any([host.signal, socket, authority, ...(cancelled ? [cancelled] : [])]);
    const actor = { session, token: member.token };
    const id = request.kind === "outcome" ? request.commandId : command?.commandId;
    let ticket = id ? keys.lookup(member, channel, id) : undefined;
    const lookup = definition.owner === "external" && request.kind === "outcome"
      && !keys.has(request.commandId) && isExternalUuid(request.commandId);
    if (request.kind !== "read" && !lookup && (!ticket || (command && command.epoch !== ticket.epoch))) return { status: "invalid" };
    const current = () => live() && (!ticket || (performance.now() < ticket.deadline
      && currentEpoch(channel) === ticket.epoch));
    if (ticket && command) {
      if (ticket.recovered) return { status: "invalid" };
      // The displayed revision may lag behind a poll, but cannot come from a future decision.
      if (ticket.maxExternalRevision !== undefined && command.expectedRevision > ticket.maxExternalRevision) return { status: "invalid" };
      const canonical = canonicalPluginDescriptor(command);
      ticket.canonical ??= canonical;
      if (ticket.canonical !== canonical) return { status: "invalid" };
    }
    const first = ticket && inFlight.get(ticket);
    const reconcile = !first && ((lookup && !ticket) || (ticket && (ticket.settledBefore || keys.pendingExternal?.id === id)));
    // Busy/failed releases the client's command key. Only an unsent attempt can use that shortcut.
    // A failed recovery grants no access. Share only concurrent checks for the same reader and channel.
    const readStoredOutcome = async (): Promise<Result> => {
      if (!current()) return { status: "denied" };
      const grants = fallbackGrants.get(member) ?? new Map<string, Promise<number>>();
      fallbackGrants.set(member, grants);
      let grant = grants.get(channel);
      if (!grant) {
        // A busy lookup is retryable. A busy command would release a possibly applied key.
        if (checkingFallbacks >= ROOM_PLUGIN_LIMITS.requestQueueSize) {
          return { status: command ? "denied" : "busy" };
        }
        checkingFallbacks++;
        grant = host.authorize(actor, { kind: "outcome", channel, senderIdentityId: identityId }, signal)
          .catch(() => 0).finally(() => {
            checkingFallbacks--;
            grants.delete(channel);
          });
        grants.set(channel, grant);
      }
      const until = Math.min(await grant, ticket?.deadline ?? Infinity);
      if (!current() || !(performance.now() < until)) return { status: "denied" };
      return ticket?.outcome ? { ...structuredClone(ticket.outcome), until } : { status: "unknown", until };
    };
    const unavailable = (status: "busy" | "failed"): Result | Promise<Result> =>
      definition.owner === "external" && (reconcile || first || ticket?.outcome || keys.pendingExternal?.id === id)
        ? readStoredOutcome() : { status };
    if (ticket && !reconcile && (!command || first || ticket.outcome || keys.pendingExternal?.id === id)) {
      // Join without taking another execution slot. Each reader needs its own fresh grant.
      if (readingOutcomes >= ROOM_PLUGIN_LIMITS.requestQueueSize) return unavailable("busy");
      readingOutcomes++;
      try {
        const completed = first && await first;
        if (!current()) return { status: "denied" };
        // Pin a retry to its attempt. A separate lookup reads the latest outcome after authorization.
        const attempt = command ? ticket.outcome ?? completed : undefined;
        const pendingAttempt = command && keys.pendingExternal?.id === id;
        const grant = await host.authorize(actor, { kind: "outcome", channel, senderIdentityId: ticket.identityId }, signal);
        const until = Math.min(grant, ticket.deadline);
        if (!current() || !(performance.now() < until)) return { status: "denied" };
        const result = attempt ?? ticket.outcome;
        // A disconnected sender loses its grant, but its POST may have reached the owner.
        if (pendingAttempt || !result || result.status === "unknown") return { status: "unknown", until };
        if (!("personal" in result || "snapshot" in result)) return { status: result.status };
        // Replace the first caller's deadline with this reader's bounded grant.
        return { ...structuredClone(result), until };
      } catch { return { status: "denied" }; }
      finally { readingOutcomes--; }
    }

    if (waiting.size + Number(running) >= ROOM_PLUGIN_LIMITS.requestQueueSize) return unavailable("busy");
    const execute = async (): Promise<Result> => {
      if (!current()) return { status: "denied" };
      if (command && keys.blocked && definition.owner !== "external") return { status: "busy" };
      if (definition.owner === "external") {
        // A preceding command may have recovered this ticket while the retry was queued.
        if (lookup && id && keys.has(id)) {
          ticket = keys.lookup(member, channel, id);
          if (!ticket) return { status: "invalid" };
        }
        if (ticket?.outcome) return readStoredOutcome();
        const owner = external.get(channel)!;
        const pending = keys.pendingExternal;
        if (reconcile || keys.blocked || !connection) {
          // A recovery request rotates the writer even if its response is lost.
          connection = undefined;
          const query = reconcile ? id : keys.nextQuery();
          const before = keys.beforeDispatch(query, channel);
          const recovery = await owner.recover(member, signal, query, before).catch(() => undefined);
          if (recovery === "denied") return { status: "denied" };
          const cut = recovery && "connection" in recovery && keys.pendingExternal === pending ? recovery : undefined;
          if (recovery && !cut) keys.rememberPending(recovery.pending);
          const reconciled = cut && keys.reconcile(query, cut, identityId, participantId);
          if (lookup && id && reconciled && cut?.outcome) {
            ticket = keys.lookup(member, channel, id);
            if (!ticket) return { status: "invalid" };
          }
          if (!current()) return { status: "denied" };
          if (!cut || !reconciled) return unavailable("busy");
          if (!keys.blocked) connection = cut.connection;
          if (reconcile) {
            if (!cut.outcome) return { status: "unknown", until: Math.min(cut.until, ticket?.deadline ?? Infinity) };
            if (!ticket?.outcome) return { status: "invalid" };
            return { ...ticket.outcome, until: Math.min(cut.until, ticket.deadline) };
          }
          if (!connection) return { status: "busy" };
        }
        if (!command || !ticket || ticket.outcome) return { status: "invalid" };
        const before = externalSnapshots.get(channel)!;
        const attempt = keys.pendingExternal = { id: command.commandId, ticket, before };
        let value: unknown;
        let grant = await host.authorize(actor, { kind: "command", channel, operation: command.name }, signal,
          result => { value = result; }, { command, deadline: ticket.deadline, connection }).catch(() => 0);
        if (keys.pendingExternal !== attempt) return { status: "denied" };
        if (value && typeof value === "object" && "status" in value && value.status === "denied") {
          keys.finishAttempt();
          return { status: "denied" };
        }
        if (host.signal.aborted) return { status: "denied" };
        // The owner's decision survives loss of the sender's read grant.
        const last = externalSnapshots.get(channel)!;
        const decision = owner.parseOutcome(command, value, before);
        if (decision) {
          keys.finishAttempt();
          history.retainSnapshot(decision.decisionSnapshot);
        }
        const outcome = decision?.outcome;
        // A definitive reply settles the old POST, but cannot update or report into a new epoch.
        if (last.epoch !== ticket.epoch) return { status: "denied" };
        if (outcome) {
          if (outcome.snapshot && outcome.snapshot.revision > last.revision) {
            history.retainSnapshot(last);
            externalSnapshots.set(channel, outcome.snapshot);
          }
          ticket.outcome = outcome;
        }
        if (!current()) return { status: "denied" };
        // A library edit can invalidate the grant while the command result is in transit.
        if (!(performance.now() < grant)) {
          grant = await host.authorize(actor, { kind: "outcome", channel, senderIdentityId: identityId }, signal);
        }
        const until = Math.min(ticket.deadline, grant);
        if (!current() || !(performance.now() < until)) return { status: "denied" };
        if (!outcome) return { status: "unknown", until };
        return { ...outcome, until };
      }
      const before = positions.get(channel);
      const valid = (until: number) => current() && performance.now() < until && positions.get(channel) === before;
      const context = { channel, participantId };
      if (!command || !before || command.epoch !== before.snapshot.epoch || command.expectedRevision !== before.snapshot.revision) {
        if (command && !before) return { status: "invalid" };
        const until = await host.authorize(actor, { kind: "subscribe", channel }, signal);
        if (!valid(until)) return { status: "denied" };
        if (before) {
          if (!ticket) return { status: "snapshot", snapshot: before.snapshot, until };
          ticket.outcome = { status: "conflict", snapshot: before.snapshot };
          return { ...ticket.outcome, until: Math.min(until, ticket.deadline) };
        }
        const initial = await runTransition(executor, { ...context, kind: "init", hostTimeMs: Date.now() }, signal);
        if (initial.status !== "accepted" || !live()) return { status: "denied" };
        const renewed = await host.authorize(actor, { kind: "subscribe", channel }, signal);
        if (!valid(renewed)) return { status: "denied" };
        const epoch = newEpoch();
        if (!Number.isSafeInteger(epoch)) return { status: "failed" };
        const snapshot: RoomPluginV2SnapshotMessage = {
          sdkApiVersion, kind: "snapshot", direction: "host->client", channel,
          schemaVersion: definition.publicSnapshot.schemaVersion, epoch,
          revision: 0, payload: initial.publicView
        };
        positions.set(channel, { state: initial.state, snapshot });
        return { status: "snapshot", snapshot, until: renewed };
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
        // Notify only on commit, never on a replay. Delivery cannot affect the recorded outcome.
        for (const notify of listeners) queueMicrotask(() => notify(channel, revision));
      }
      return { ...ticket.outcome, until: Math.min(readUntil, ticket.deadline) };
    };
    const work = new Promise<Result>(resolve => {
      const cancel = () => {
        if (waiting.delete(start)) resolve({ status: "denied" });
      };
      const start = async () => {
        signal.removeEventListener("abort", cancel);
        try { resolve(await execute()); }
        catch { resolve(live() ? await unavailable("failed") : { status: "denied" }); }
        finally { if (ticket) inFlight.delete(ticket); }
      };
      waiting.add(start);
      if (request.kind === "read") signal.addEventListener("abort", cancel, { once: true });
    });
    if (ticket) inFlight.set(ticket, work);
    if (!running) queueMicrotask(() => void drain());
    // Joined retries may still be awaiting authorization when the first caller gets its copy.
    return structuredClone(await work);
  }

  return {
    issueKey,
    currentEpoch,
    external: (channel: string) => external.get(channel),
    watch(notify: Notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    // A subscriber has already passed read() for this generation. Recheck its own
    // proof outside the execution queue so a slow reader cannot stall writers.
    async refreshSnapshot(member: Member, channel: string, cancelled: AbortSignal) {
      const signal = AbortSignal.any([host.signal, member.socket, member.authority, cancelled]);
      const position = positions.get(channel);
      const live = () => !signal.aborted && host.current() && host.member(member);
      if (!position || !live()) return;
      const actor = { session: member.session, token: member.token };
      const until = await host.authorize(actor, { kind: "subscribe", channel }, signal);
      if (live() && performance.now() < until) return { snapshot: structuredClone(position.snapshot), until };
    },
    outcome: (member: Member, channel: string, commandId: string) => submit(member, channel, { kind: "outcome", commandId }),
    read: (member: Member, channel: string, cancelled?: AbortSignal) => submit(member, channel, { kind: "read", cancelled }),
    command: (member: Member, input: RoomPluginV2CommandMessage) => submit(member, input?.channel, { kind: "command", input })
  };
}

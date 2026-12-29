import { isDeepStrictEqual } from "node:util";
import { ROOM_PLUGIN_LIMITS, validateRoomPluginV2Message, type RoomPluginV2Manifest,
  type RoomPluginV2CommandMessage, type RoomPluginV2SnapshotMessage } from "@vrata/room-plugin-sdk";
import type { Host } from "./binding-queue.js";
import type { Member } from "./room-bindings.js";
import { parseMotion, type MotionCut, type MotionHistory } from "./external-motion.js";

type Channel = NonNullable<RoomPluginV2Manifest["channels"]>[number];
export interface RecoveryDispute {
  channel: string;
  epoch: number;
  revision: number;
  digest: string;
  snapshotDigest: string;
}
interface DecisionHistory {
  disputeRecovery(id: string, dispute: RecoveryDispute, current?: RoomPluginV2SnapshotMessage): void;
  retainSnapshot(snapshot: RoomPluginV2SnapshotMessage): void;
  matchesKnownCommand(command: RoomPluginV2CommandMessage): boolean;
  disputeDispatch(command: RoomPluginV2CommandMessage, before: RoomPluginV2SnapshotMessage): void;
  agreesWithHistory(command: RoomPluginV2CommandMessage, snapshot: RoomPluginV2SnapshotMessage,
    current: RoomPluginV2SnapshotMessage | undefined, known: (RoomPluginV2SnapshotMessage | undefined)[],
    boundary?: RoomPluginV2SnapshotMessage): boolean;
}
export const isExternalUuid = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
type Result = { status: "snapshot"; snapshot: RoomPluginV2SnapshotMessage; until: number }
  | { status: "denied" | "failed" | "busy" };
interface Reader {
  member: Member;
  signal: AbortSignal;
  deliver(result: Result): void;
  stop(): void;
  shown?: RoomPluginV2SnapshotMessage;
  motion?: (cut: MotionCut, revision: number, valid: () => boolean) => void;
}

/** One non-overlapping GET loop per active binding/channel. Each recipient still needs its own grant. */
export class ExternalChannel {
  private readonly readers = new Set<Reader>();
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private host: Host, private channel: Channel, private allowed: (member: Member, roles: string[]) => boolean,
    private snapshots: Map<string, RoomPluginV2SnapshotMessage>, private history: DecisionHistory,
    private motion?: MotionHistory) {}

  read(member: Member, cancelled?: AbortSignal) {
    return new Promise<Result>(resolve => this.listen(member, cancelled, resolve, true));
  }

  async recover(member: Member, signal: AbortSignal, commandId?: string, before?: RoomPluginV2SnapshotMessage) {
    const { host, channel } = this;
    const atStart = this.snapshots.get(channel.name);
    let value: unknown;
    const until = await host.authorize(member, { kind: "outcome", channel: channel.name,
      senderIdentityId: member.session.identityId }, signal, result => { value = result; }, { recover: true, commandId });
    if (value && typeof value === "object" && "status" in value && value.status === "denied") return "denied" as const;
    if (!value || typeof value !== "object") return;
    const cut = value as Record<string, unknown>;
    const { connection, pending } = cut;
    if (!Array.isArray(pending) || !pending.every(isExternalUuid)
      || new Set(pending).size !== pending.length) return;
    if (until === 0 && connection === undefined) {
      const dispute = cut.disputed as Record<string, unknown> | undefined;
      if (commandId && dispute?.commandId === commandId) {
        const { epoch, revision, digest, snapshotDigest } = dispute;
        if (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0
          && typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0
          && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)
          && typeof snapshotDigest === "string" && /^[a-f0-9]{64}$/.test(snapshotDigest)) {
          this.history.disputeRecovery(commandId, { channel: channel.name, epoch, revision, digest, snapshotDigest },
            this.snapshots.get(channel.name));
        }
      }
      return { pending };
    }
    if (!isExternalUuid(connection)) return;
    // A grant can lapse after the API returned the list, even within the same generation.
    if (signal.aborted || !host.current() || !host.member(member) || !(performance.now() < until)) return { pending };
    // A delayed snapshot can be unusable even though the owner reported outstanding keys.
    try {
      const snapshot = this.parseSnapshot(cut.snapshot);
      const boundary = this.parseRecovery(cut, { until, pending, connection }, snapshot, commandId, before, atStart);
      if (boundary) {
        this.accept(snapshot, atStart);
        return boundary;
      }
    } catch { /* Keep the fence without installing a snapshot or granting a connection. */ }
    return { pending };
  }

  private parseRecovery(cut: Record<string, unknown>, writer: { until: number; pending: string[]; connection: string },
    snapshot: RoomPluginV2SnapshotMessage, commandId: string | undefined, before: RoomPluginV2SnapshotMessage | undefined,
    atStart: RoomPluginV2SnapshotMessage | undefined) {
    const { host, channel } = this;
    const { pending } = writer;
    if (cut.retired !== undefined && (cut.settled !== undefined || before?.epoch === snapshot.epoch)) return;
    const settled = (cut.retired ?? cut.settled) as { commandId?: unknown; digest?: unknown } | undefined;
    if (settled !== undefined && (!commandId || pending.includes(commandId) || settled?.commandId !== commandId
      || typeof settled.digest !== "string" || !/^[a-f0-9]{64}$/.test(settled.digest) || cut.result || cut.command)) return;
    const boundary = { ...writer, digest: typeof settled?.digest === "string" ? settled.digest : undefined, snapshot };
    if (cut.command === undefined && cut.result === undefined) {
      return { ...boundary, command: undefined, outcome: undefined };
    }
    if (!commandId || pending.includes(commandId)) return;
    const input = cut.command;
    if (!input || typeof input !== "object" || !("name" in input)) return;
    const operation = channel.commands.find(c => c.name === input.name);
    if (!operation) return;
    const command = validateRoomPluginV2Message({ sdkApiVersion: host.binding.manifest.sdkApiVersion,
      commands: [{ ...operation, channel: channel.name }] }, input, { expectedDirection: "host->room" });
    if (command.kind !== "command" || command.commandId !== commandId || command.epoch !== snapshot.epoch) return;
    if (!this.history.matchesKnownCommand(command)) return;
    const decision = this.parseOutcome(command, cut.result, before, snapshot, atStart);
    if (!decision) return;
    return { ...boundary, command, ...decision, keyDeadline: cut.keyDeadline };
  }

  parseOutcome(command: RoomPluginV2CommandMessage, value: unknown, before?: RoomPluginV2SnapshotMessage,
    boundary?: RoomPluginV2SnapshotMessage, atStart?: RoomPluginV2SnapshotMessage) {
    const { name: channel, publicSnapshot, commands } = this.channel;
    const { sdkApiVersion } = this.host.binding.manifest;
    try {
      if (!value || typeof value !== "object" || !("status" in value)) return;
      const { status } = value;
      if (status !== "accepted" && status !== "rejected" && status !== "conflict") return;
      // Only a conflict is possible if this new command was already stale at dispatch.
      if (before && status !== "conflict" && command.expectedRevision !== before.revision) {
        this.history.disputeDispatch(command, before);
        return;
      }
      if (!("snapshot" in value)) return;
      const snapshot = validateRoomPluginV2Message({ sdkApiVersion, snapshots: [{ channel, ...publicSnapshot }] },
        value.snapshot, { expectedDirection: "host->client" });
      if (snapshot.kind !== "snapshot" || snapshot.epoch !== command.epoch) return;
      if (before && snapshot.revision < before.revision) {
        this.history.disputeDispatch(command, before);
        return;
      }
      if (!this.history.agreesWithHistory(command, snapshot, this.snapshots.get(channel), [before, atStart], boundary)
        || (boundary && snapshot.revision > boundary.revision)) return;
      if (status === "conflict") return snapshot.revision > command.expectedRevision
        ? { outcome: { status, snapshot }, decisionSnapshot: snapshot } as const : undefined;
      if (snapshot.revision !== command.expectedRevision + Number(status === "accepted")) return;
      const operation = commands.find(c => c.name === command.name);
      if (!operation || !("personal" in value)) return;
      const personal = validateRoomPluginV2Message({ sdkApiVersion, commands: [{ ...operation, channel }] },
        value.personal, { expectedDirection: "host->client" });
      if (personal.kind !== "commandOutcome" || personal.status !== status || personal.commandId !== command.commandId
        || personal.name !== command.name || personal.epoch !== command.epoch
        || personal.revision !== snapshot.revision) return;
      const outcome = status === "rejected" ? { status, personal } as const : { status, snapshot, personal } as const;
      return { outcome, decisionSnapshot: snapshot };
    } catch { return; }
  }

  listen(member: Member, cancelled: AbortSignal | undefined, reply: (result: Result) => void, once = false,
    motion?: Reader["motion"]) {
    const { host, channel } = this;
    const access = host.binding.channels.find(c => c.name === channel.name);
    const signal = AbortSignal.any([host.signal, member.socket, member.authority, ...(cancelled ? [cancelled] : [])]);
    if (!access || !this.allowed(member, access.readers) || !host.current() || !host.member(member) || signal.aborted) {
      return reply({ status: "denied" });
    }
    if (this.readers.size >= ROOM_PLUGIN_LIMITS.requestQueueSize) return reply({ status: "busy" });
    const reader: Reader = {
      member, signal, motion,
      stop: () => {
        signal.removeEventListener("abort", abort);
        this.readers.delete(reader);
        if (!this.readers.size) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
      },
      deliver: result => {
        if (!this.readers.has(reader)) return;
        if (once || result.status !== "snapshot") reader.stop();
        if (result.status === "snapshot") {
          if (reader.shown === result.snapshot) return;
          reader.shown = result.snapshot;
        }
        reply(structuredClone(result));
      }
    };
    const abort = () => reader.deliver({ status: "denied" });
    signal.addEventListener("abort", abort, { once: true });
    this.readers.add(reader);
    if (!this.running && !this.timer) {
      // Collect simultaneous subscriptions before starting their shared GET.
      this.running = true;
      queueMicrotask(() => void this.poll());
    }
  }

  private parseSnapshot(value: unknown) {
    const { name: channel, publicSnapshot } = this.channel;
    const parsed = validateRoomPluginV2Message({ sdkApiVersion: this.host.binding.manifest.sdkApiVersion,
      snapshots: [{ channel, ...publicSnapshot }] }, value, { expectedDirection: "host->client" });
    if (parsed.kind !== "snapshot") throw Error();
    return parsed;
  }

  private accept(parsed: RoomPluginV2SnapshotMessage, atStart: RoomPluginV2SnapshotMessage | undefined) {
    const channel = this.channel.name;
    const last = this.snapshots.get(channel);
    // A GET and recovery may overlap. Never install a delayed response across an epoch change.
    if (last && last !== atStart && parsed.epoch !== last.epoch) throw Error();
    if (last && last.epoch === parsed.epoch && parsed.revision <= last.revision) {
      // A command may have advanced the channel while this GET was in flight.
      if (last !== atStart && parsed.revision < last.revision) {
        if (atStart?.epoch === parsed.epoch && (parsed.revision < atStart.revision
          || (parsed.revision === atStart.revision && !isDeepStrictEqual(parsed, atStart)))) throw Error();
        return last;
      }
      if (!isDeepStrictEqual(last, parsed)) throw Error();
      return last;
    }
    if (last && last.epoch !== parsed.epoch) this.motion?.changeEpoch(last.epoch, parsed.epoch);
    if (last) this.history.retainSnapshot(last);
    this.snapshots.set(channel, parsed);
    return parsed;
  }

  private async poll() {
    this.timer = undefined;
    const batch = [...this.readers];
    const [first, ...others] = batch;
    if (!first) {
      this.running = false;
      return;
    }
    this.running = true;
    const { host } = this;
    const started = performance.now();
    const action = { kind: "subscribe", channel: this.channel.name } as const;
    const live = (reader: Reader) => !reader.signal.aborted && host.current() && host.member(reader.member);
    try {
      if (!live(first)) return first.deliver({ status: "denied" });
      let frame: { snapshot?: unknown; motion?: unknown } = {};
      const atStart = this.snapshots.get(action.channel);
      const grant = await host.authorize(first.member, action, first.signal, value => { frame = value as typeof frame; });
      if (!live(first) || !(performance.now() < grant)) return first.deliver({ status: "denied" });
      const parsed = this.parseSnapshot(frame.snapshot);
      const motion = parseMotion(host.binding.manifest, parsed, frame.motion, this.motion?.cut);
      const cut = motion?.cut;
      const snapshot = this.accept(parsed, atStart);
      const matched = snapshot.revision === parsed.revision;
      if (matched && cut && this.motion) this.motion.cut = cut;
      const deliver = (reader: Reader, latest: RoomPluginV2SnapshotMessage, until: number) => {
        reader.deliver({ status: "snapshot", snapshot: latest, until });
        if (!matched || !cut || latest !== snapshot || !reader.motion) return;
        const valid = () => this.readers.has(reader) && live(reader) && performance.now() < until
          && this.snapshots.get(action.channel) === snapshot && this.motion?.cut === cut;
        if (valid()) reader.motion(motion.deliverSample ? cut : { ...cut, measurement: undefined }, snapshot.revision, valid);
      };
      deliver(first, snapshot, grant);
      if (!others.length) return;
      await Promise.all(others.map(async reader => {
        if (!this.readers.has(reader)) return;
        const until = await host.authorize(reader.member, action, reader.signal);
        if (!live(reader) || !(performance.now() < until)) return reader.deliver({ status: "denied" });
        const latest = this.snapshots.get(action.channel);
        if (!latest || latest.epoch !== snapshot.epoch) return reader.deliver({ status: "denied" });
        deliver(reader, latest, until);
      }));
    } catch {
      for (const reader of batch) reader.deliver({ status: "failed" });
    } finally {
      this.running = false;
      const interval = this.motion?.cut?.intervalMs;
      const delay = interval ? Math.max(1, interval - (performance.now() - started)) : ROOM_PLUGIN_LIMITS.timerMinIntervalMs;
      if (this.readers.size) this.timer = setTimeout(() => void this.poll(), delay);
    }
  }
}

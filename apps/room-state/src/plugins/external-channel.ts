import { isDeepStrictEqual } from "node:util";
import { ROOM_PLUGIN_LIMITS, validateRoomPluginV2Message, type RoomPluginV2Manifest,
  type RoomPluginV2CommandMessage, type RoomPluginV2SnapshotMessage } from "@vrata/room-plugin-sdk";
import type { Host } from "./binding-queue.js";
import type { Member } from "./room-bindings.js";

type Channel = NonNullable<RoomPluginV2Manifest["channels"]>[number];
type Result = { status: "snapshot"; snapshot: RoomPluginV2SnapshotMessage; until: number }
  | { status: "denied" | "failed" | "busy" };
interface Reader {
  member: Member;
  signal: AbortSignal;
  deliver(result: Result): void;
  stop(): void;
  shown?: RoomPluginV2SnapshotMessage;
}

/** One non-overlapping GET loop per active binding/channel. Each recipient still needs its own grant. */
export class ExternalChannel {
  private readonly readers = new Set<Reader>();
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private host: Host, private channel: Channel, private allowed: (member: Member, roles: string[]) => boolean,
    private snapshots: Map<string, RoomPluginV2SnapshotMessage>) {}

  read(member: Member, cancelled?: AbortSignal) {
    return new Promise<Result>(resolve => this.listen(member, cancelled, resolve, true));
  }

  parseOutcome(command: RoomPluginV2CommandMessage, value: unknown, before: RoomPluginV2SnapshotMessage) {
    const { name: channel, publicSnapshot, commands } = this.channel;
    const { sdkApiVersion } = this.host.binding.manifest;
    try {
      if (!value || typeof value !== "object" || !("status" in value)) return;
      const { status } = value;
      if (status !== "accepted" && status !== "rejected" && status !== "conflict") return;
      // Only a conflict is possible if this new command was already stale at dispatch.
      if (status !== "conflict" && command.expectedRevision !== before.revision) return;
      if (!("snapshot" in value)) return;
      const snapshot = validateRoomPluginV2Message({ sdkApiVersion, snapshots: [{ channel, ...publicSnapshot }] },
        value.snapshot, { expectedDirection: "host->client" });
      if (snapshot.kind !== "snapshot" || snapshot.epoch !== command.epoch) return;
      const last = this.snapshots.get(channel);
      if (snapshot.revision < before.revision
        || (snapshot.revision === before.revision && !isDeepStrictEqual(before, snapshot))
        || (last?.epoch === snapshot.epoch && last.revision === snapshot.revision && !isDeepStrictEqual(last, snapshot))) return;
      if (status === "conflict") return snapshot.revision > command.expectedRevision ? { status, snapshot } as const : undefined;
      if (snapshot.revision !== command.expectedRevision + Number(status === "accepted")) return;
      const operation = commands.find(c => c.name === command.name);
      if (!operation || !("personal" in value)) return;
      const personal = validateRoomPluginV2Message({ sdkApiVersion, commands: [{ ...operation, channel }] },
        value.personal, { expectedDirection: "host->client" });
      if (personal.kind !== "commandOutcome" || personal.status !== status || personal.commandId !== command.commandId
        || personal.name !== command.name || personal.epoch !== command.epoch
        || personal.revision !== snapshot.revision) return;
      if (status === "rejected") return { status, personal } as const;
      return { status, snapshot, personal } as const;
    } catch { return; }
  }

  listen(member: Member, cancelled: AbortSignal | undefined, reply: (result: Result) => void, once = false) {
    const { host, channel } = this;
    const access = host.binding.channels.find(c => c.name === channel.name);
    const signal = AbortSignal.any([host.signal, member.socket, member.authority, ...(cancelled ? [cancelled] : [])]);
    if (!access || !this.allowed(member, access.readers) || !host.current() || !host.member(member) || signal.aborted) {
      return reply({ status: "denied" });
    }
    if (this.readers.size >= ROOM_PLUGIN_LIMITS.requestQueueSize) return reply({ status: "busy" });
    const reader: Reader = {
      member, signal,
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

  private accept(value: unknown, atStart: RoomPluginV2SnapshotMessage | undefined) {
    const { name: channel, publicSnapshot } = this.channel;
    const parsed = validateRoomPluginV2Message({ sdkApiVersion: this.host.binding.manifest.sdkApiVersion,
      snapshots: [{ channel, ...publicSnapshot }] }, value, { expectedDirection: "host->client" });
    if (parsed.kind !== "snapshot") throw Error();
    const last = this.snapshots.get(channel);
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
    const action = { kind: "subscribe", channel: this.channel.name } as const;
    const live = (reader: Reader) => !reader.signal.aborted && host.current() && host.member(reader.member);
    try {
      if (!live(first)) return first.deliver({ status: "denied" });
      let value: unknown;
      const atStart = this.snapshots.get(action.channel);
      const grant = await host.authorize(first.member, action, first.signal, snapshot => { value = snapshot; });
      if (!live(first) || !(performance.now() < grant)) return first.deliver({ status: "denied" });
      const snapshot = this.accept(value, atStart);
      first.deliver({ status: "snapshot", snapshot, until: grant });
      if (!others.length) return;
      await Promise.all(others.map(async reader => {
        if (!this.readers.has(reader)) return;
        const until = await host.authorize(reader.member, action, reader.signal);
        if (!live(reader) || !(performance.now() < until)) return reader.deliver({ status: "denied" });
        const latest = this.snapshots.get(action.channel);
        if (!latest || latest.epoch !== snapshot.epoch) return reader.deliver({ status: "denied" });
        reader.deliver({ status: "snapshot", snapshot: latest, until });
      }));
    } catch {
      for (const reader of batch) reader.deliver({ status: "failed" });
    } finally {
      this.running = false;
      if (this.readers.size) this.timer = setTimeout(() => void this.poll(), ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
    }
  }
}

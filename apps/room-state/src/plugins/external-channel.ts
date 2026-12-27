import { isDeepStrictEqual } from "node:util";
import { ROOM_PLUGIN_LIMITS, validateRoomPluginV2Message, type RoomPluginV2Manifest,
  type RoomPluginV2SnapshotMessage } from "@vrata/room-plugin-sdk";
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

  private accept(value: unknown) {
    const { name: channel, publicSnapshot } = this.channel;
    const parsed = validateRoomPluginV2Message({ sdkApiVersion: this.host.binding.manifest.sdkApiVersion,
      snapshots: [{ channel, ...publicSnapshot }] }, value, { expectedDirection: "host->client" });
    if (parsed.kind !== "snapshot") throw Error();
    const last = this.snapshots.get(channel);
    if (last && last.epoch === parsed.epoch && parsed.revision <= last.revision) {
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
      const grant = await host.authorize(first.member, action, first.signal, snapshot => { value = snapshot; });
      if (!live(first) || !(performance.now() < grant)) return first.deliver({ status: "denied" });
      const snapshot = this.accept(value);
      first.deliver({ status: "snapshot", snapshot, until: grant });
      if (!others.length) return;
      await Promise.all(others.map(async reader => {
        if (!this.readers.has(reader)) return;
        const until = await host.authorize(reader.member, action, reader.signal);
        if (!live(reader) || !(performance.now() < until)) return reader.deliver({ status: "denied" });
        reader.deliver({ status: "snapshot", snapshot, until });
      }));
    } catch {
      for (const reader of batch) reader.deliver({ status: "failed" });
    } finally {
      this.running = false;
      if (this.readers.size) this.timer = setTimeout(() => void this.poll(), ROOM_PLUGIN_LIMITS.timerMinIntervalMs);
    }
  }
}

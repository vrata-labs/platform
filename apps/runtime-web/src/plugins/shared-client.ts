import { ROOM_PLUGIN_LIMITS, validateRoomPluginV2Message, type RoomPluginV2Channel,
  type RoomPluginV2SnapshotMessage } from "@vrata/room-plugin-sdk";
import { PLUGIN_SOCKET_VERSION, type PluginSocket } from "../room-state-client.js";
import type { SessionControlPollerTimers } from "../session-control-poller.js";
import type { RoomPluginRuntimeBinding } from "./runtime-dto.js";
import type { SharedEvent, SharedRequest, SharedVersion } from "./ui-protocol.js";

type Frame = Record<string, unknown>;
type Pending = { name: string; version: SharedVersion; commandId: string; deadline: number };
// Only this metadata survives a socket/VM replacement within the same binding.
export type SharedMemory = Map<string, { last?: SharedVersion; pending?: Pending; resetPending?: boolean }>;
type Outcome = Extract<SharedEvent, { type: "shared.outcome" }>;
const same = (a: SharedVersion | undefined, b: SharedVersion) =>
  a?.epoch === b.epoch && a.revision === b.revision;

export function sharedClient(socket: PluginSocket, binding: RoomPluginRuntimeBinding,
  definitions: readonly RoomPluginV2Channel[], memory: SharedMemory, signal: AbortSignal,
  clock: () => number, scheduler: SessionControlPollerTimers, live: () => boolean,
  deliver: (event: SharedEvent) => Promise<boolean>, stop: (unsupported: boolean) => void) {
  const { bindingId, generation } = binding;
  const receivers = new Map<string, (frame: Frame) => void>();
  const subscriptions = new Set<string>();
  const timers = new Set<unknown>();
  const active = () => !signal.aborted && live();
  const fail = (unsupported = false) => { if (!signal.aborted) stop(unsupported); };
  socket.listen(frame => {
    if (typeof frame.requestId !== "string") return;
    const receive = receivers.get(frame.requestId);
    if (!receive || signal.aborted) return;
    if (!live()) return fail();
    if (frame.version !== PLUGIN_SOCKET_VERSION || frame.status === "unsupported") return fail(true);
    try { receive(frame); } catch { fail(); }
  }, signal);
  signal.addEventListener("abort", () => {
    receivers.clear();
    for (const timer of timers) scheduler.cancel(timer);
    timers.clear();
    for (const channel of subscriptions)
      socket.send({ kind: "unsubscribe", requestId: crypto.randomUUID(), bindingId, generation, channel });
    subscriptions.clear();
  }, { once: true });

  function schedule(delay: number, run: () => void) {
    const timer = scheduler.schedule(() => {
      timers.delete(timer);
      if (active()) run(); else fail();
    }, delay);
    timers.add(timer);
    return timer;
  }

  function cancelTimer(timer: unknown) {
    if (timers.delete(timer)) scheduler.cancel(timer);
  }

  function request(kind: string, channel: string | undefined, fields: object, receive: (frame: Frame) => void,
    timeout = () => fail(), delay: number = ROOM_PLUGIN_LIMITS.bindingLeaseMs) {
    if (!active()) return fail();
    const requestId = crypto.randomUUID();
    const timer = schedule(delay, () => {
      receivers.delete(requestId);
      timeout();
    });
    receivers.set(requestId, frame => {
      cancelTimer(timer);
      if (kind !== "subscribe") receivers.delete(requestId);
      if (channel && (frame.bindingId !== bindingId || frame.generation !== generation || frame.channel !== channel)) return fail();
      receive(frame);
    });
    const scope = channel ? { bindingId, generation, channel } : {};
    if (!socket.send({ requestId, kind, ...scope, ...fields })) return fail();
    return () => { receivers.delete(requestId); cancelTimer(timer); };
  }

  function open(definition: RoomPluginV2Channel, commands: readonly string[]) {
    const channel = definition.name;
    const state = memory.get(channel) ?? {};
    memory.set(channel, state);
    let cached: SharedVersion | undefined, shown: SharedVersion | undefined, issuing = false;
    let cancelCommand: (() => void) | void, cancelLookup: (() => void) | void;
    let latest: RoomPluginV2SnapshotMessage | undefined;
    let drawing = false;
    const snapshot = (raw: unknown) => {
      const value = validateRoomPluginV2Message({ sdkApiVersion: 2, snapshots: [{ channel, ...definition.publicSnapshot }] },
        raw, { expectedDirection: "host->client" });
      if (value.kind !== "snapshot" || value.channel !== channel) throw new Error("invalid_snapshot");
      return value;
    };
    function publish(next: RoomPluginV2SnapshotMessage) {
      // Each frame is complete: intermediate revisions may have been coalesced.
      if (latest && (latest.epoch !== next.epoch || latest.revision >= next.revision)) return;
      if (!latest && state.last?.epoch === next.epoch && next.revision < state.last.revision) return fail();
      latest = next;
      if (!drawing) void draw().catch(() => fail());
    }
    async function draw() {
      drawing = true;
      while (active() && latest) {
        const { epoch, revision, payload } = latest;
        const version = { epoch, revision };
        // The VM retains the reset across coalesced revisions. A replacement
        // VM needs it again if no callback completed in the previous one.
        if (state.last && state.last.epoch !== epoch) state.resetPending = true;
        const first = !cached;
        const reset = first && !!state.resetPending;
        if (!await deliver({ sdkApiVersion: 2, type: "shared.snapshot", channel, version, view: payload, reset })
          || !active()) return fail();
        state.last = version;
        if (first && state.pending) {
          if (state.pending.version.epoch !== epoch) state.pending = undefined;
          else reconcile(state.pending);
        }
        if (same(version, latest)) break;
      }
      drawing = false;
    }
    function report(name: string, version: SharedVersion, status: Outcome["status"],
      reason: string | null = null, value: Outcome["value"] = null, completed?: Pending) {
      // Reconciliation can outlive write access. Never forward a personal
      // reply to a guest whose current grant excludes that command.
      if (!commands.includes(name)) {
        if (completed && state.pending === completed) state.pending = undefined;
        return;
      }
      void deliver({ sdkApiVersion: 2, type: "shared.outcome", channel, name, version, status, reason, value })
        .then(ok => {
          if (!ok || !active()) return fail();
          if (completed && state.pending === completed) state.pending = undefined;
        }, () => fail());
    }
    function reconcile(pending: Pending) {
      cancelLookup = request("outcome", channel, { commandId: pending.commandId }, frame => outcome(pending, frame, true));
    }
    function outcome(pending: Pending, frame: Frame, recovering: boolean) {
      if (pending !== state.pending) return;
      const { name, version, commandId } = pending;
      const { status } = frame;
      if (status === "unknown" || (recovering && (status === "busy" || status === "failed" || status === "invalid"))) {
        // Never turn an ambiguous outcome into permission to repeat the effect.
        cancelLookup?.();
        const delay = ROOM_PLUGIN_LIMITS.timerMinIntervalMs;
        const remaining = pending.deadline - clock();
        if (status !== "invalid" && remaining > 0) {
          // A final lookup may be too late, but the original reply can still arrive.
          const retry = schedule(Math.min(delay, remaining), () => {
            if (clock() < pending.deadline) reconcile(pending);
            else { cancelCommand?.(); report(name, version, "unknown"); }
          });
          cancelLookup = () => cancelTimer(retry);
          return;
        }
        cancelCommand?.();
        report(name, version, "unknown");
        return;
      }
      // The command and its lookup can finish in either order. Fence the other
      // reply before awaiting delivery to the guest, while pending still blocks writes.
      cancelCommand?.();
      cancelLookup?.();
      if (status === "conflict") {
        const next = snapshot(frame.snapshot);
        if (next.epoch !== version.epoch) return fail();
        publish(next);
        report(name, version, status, undefined, undefined, pending);
      } else if (status === "accepted" || status === "rejected") {
        const operation = definition.commands.find(item => item.name === name)!;
        const personal = validateRoomPluginV2Message({ sdkApiVersion: 2, commands: [{ ...operation, channel }] },
          frame.personal, { expectedDirection: "host->client" });
        if (personal.kind !== "commandOutcome" || personal.commandId !== commandId || personal.status !== status
          || personal.epoch !== version.epoch || personal.revision !== version.revision + Number(status === "accepted")) return fail();
        if (status === "accepted") {
          const next = snapshot(frame.snapshot);
          if (next.epoch !== version.epoch || next.revision !== personal.revision) return fail();
          publish(next);
        }
        report(name, version, status, personal.reason, personal.payload, pending);
      } else if (status === "busy" || status === "failed") {
        // The original attempt ended without a stored outcome. A reconnect
        // during guest delivery must not look up this key.
        state.pending = undefined;
        report(name, version, status);
      } else return fail();
    }
    return {
      acknowledge(version: SharedVersion | undefined, drawn: boolean) {
        // Process completed events in kernel order. A replay uses the VM's
        // cached revision, even if a newer socket frame is already waiting.
        if (version) cached = version;
        if (drawn) shown = cached;
      },
      displayed: () => shown,
      admitInput(edit?: { version: SharedVersion | undefined }) {
        // A button can itself install the first subscription. A number edit
        // must already have a visible version when typing starts.
        const version = edit ? edit.version : shown;
        if (!drawing && cached && (!edit || (version && same(shown, version) && same(cached, version)))) return true;
        if (version) void deliver({ sdkApiVersion: 2, type: "shared.conflict", channel, version })
          .then(ok => { if (!ok) fail(); }, () => fail());
        return false;
      },
      subscribe() {
        subscriptions.add(channel);
        // After a process restart the socket can open before the room has
        // fetched its module. Retry only the initial read, never a command.
        const deadline = clock() + ROOM_PLUGIN_LIMITS.bindingLeaseMs;
        const attempt = () => {
          const remaining = deadline - clock();
          if (remaining <= 0) return fail();
          request("subscribe", channel, {}, frame => {
            if (!latest && frame.status === "unavailable") {
              receivers.delete(frame.requestId as string);
              schedule(ROOM_PLUGIN_LIMITS.timerMinIntervalMs, attempt);
              return;
            }
            if (frame.status !== "snapshot") return fail();
            publish(snapshot(frame.snapshot));
          }, () => fail(), remaining);
        };
        attempt();
      },
      async send({ name, version, value }: SharedRequest["payload"], valid: () => boolean, remainingMs: number) {
        const operation = definition.commands.find(item => item.name === name);
        if (!operation || !commands.includes(name) || !active() || !cached || !valid()) return false;
        if (state.pending || issuing) {
          report(name, version, "busy");
          return true;
        }
        if (!same(shown, version) || !same(cached, version) || !same(latest, version)) {
          report(name, version, "conflict");
          return true;
        }
        issuing = true;
        try {
          const startedAt = clock();
          // Leave one Worker round trip for completing the current lifecycle.
          const keyWait = remainingMs - ROOM_PLUGIN_LIMITS.workerResponseDeadlineMs;
          if (!(keyWait > 0)) { fail(); return false; }
          const key = await new Promise<Frame | undefined>(resolve => {
            const cancel = () => resolve(undefined);
            signal.addEventListener("abort", cancel, { once: true });
            request("key", channel, {}, frame => {
              signal.removeEventListener("abort", cancel);
              resolve(frame);
            }, () => fail(), keyWait);
          });
          if (!key || !active() || !valid()) return false;
          if (key.status === "busy") { report(name, version, "busy"); return true; }
          if (key.status !== "issued" || key.epoch !== version.epoch || typeof key.commandId !== "string"
            || typeof key.validForMs !== "number" || !Number.isSafeInteger(key.validForMs) || key.validForMs <= 0) {
            fail(); return false;
          }
          const commandId = key.commandId;
          const input = validateRoomPluginV2Message({ sdkApiVersion: 2, commands: [{ ...operation, channel }] }, {
            sdkApiVersion: 2, kind: "command", direction: "host->room", channel, name,
            schemaVersion: operation.schemaVersion, commandId, epoch: version.epoch,
            expectedRevision: version.revision, payload: value
          }, { expectedDirection: "host->room" });
          const deadline = startedAt + key.validForMs;
          const remaining = deadline - clock();
          if (!(remaining > 0) || !active() || !valid()) return false;
          const pending = state.pending = { name, commandId, version, deadline };
          // Start checking halfway through the key lifetime without discarding a slow reply.
          const lookup = schedule(Math.min(ROOM_PLUGIN_LIMITS.bindingLeaseMs, remaining / 2), () => reconcile(pending));
          cancelLookup = () => cancelTimer(lookup);
          cancelCommand = request("command", channel, { input }, frame => outcome(pending, frame, false),
            () => {}, remaining);
          if (!cancelCommand) {
            // No frame left the client. Abort already cancelled both timers.
            if (state.pending === pending) state.pending = undefined;
            return false;
          }
          return active();
        } catch { return false; }
        finally { issuing = false; }
      }
    };
  }
  const channels = new Map(binding.client!.shared!.map(ref =>
    [ref.name, open(definitions.find(item => item.name === ref.name)!, ref.commands)]));
  return {
    acknowledge(snapshot: Extract<SharedEvent, { type: "shared.snapshot" }> | undefined, bits: number) {
      binding.client!.shared!.forEach(({ name }, index) => {
        channels.get(name)!.acknowledge(snapshot?.channel === name ? snapshot.version : undefined, !!(bits & (1 << index)));
      });
    },
    beginEdit() {
      // An input may affect any channel. Keep the versions visible at the
      // first keystroke, including an absent initial snapshot.
      const edits = Array.from(channels.values(), channel => ({ channel, version: channel.displayed() }));
      return () => edits.every(edit => edit.channel.admitInput(edit));
    },
    admitInput() {
      for (const channel of channels.values()) if (!channel.admitInput()) return false;
      return true;
    },
    negotiate() {
      return new Promise<boolean>(resolve => {
        signal.addEventListener("abort", () => resolve(false), { once: true });
        request("hello", undefined, {}, frame => resolve(frame.status === "ready"));
      });
    },
    subscribe() { for (const channel of channels.values()) channel.subscribe(); },
    send(payload: SharedRequest["payload"], valid: () => boolean, remainingMs: number) {
      return channels.get(payload.channel)?.send(payload, valid, remainingMs) ?? Promise.resolve(false);
    }
  };
}

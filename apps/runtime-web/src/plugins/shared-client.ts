import { ROOM_PLUGIN_LIMITS, validateRoomPluginV2Message, type RoomPluginV2Channel,
  type RoomPluginV2SnapshotMessage } from "@vrata/room-plugin-sdk";
import { PLUGIN_SOCKET_VERSION, type PluginSocket } from "../room-state-client.js";
import type { SessionControlPollerTimers } from "../session-control-poller.js";
import type { RoomPluginRuntimeBinding } from "./runtime-dto.js";
import type { SharedEvent, SharedRequest, SharedVersion } from "./ui-protocol.js";
import { snapshotCapacity, type SnapshotWindow } from "./kernel-protocol.js";
import type { MotionPlayback } from "./motion-playback.js";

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
  deliver: (event: SharedEvent, window?: SnapshotWindow) => Promise<boolean>, stop: (unsupported: boolean) => void,
  motion?: ReadonlyMap<string, MotionPlayback>) {
  const { bindingId, generation } = binding;
  const receivers = new Map<string, (frame: Frame) => void>();
  const subscriptions = new Set<string>();
  const issuing = new Set<string>();
  const timers = new Set<unknown>();
  // A clip update can group tracks and may also refresh the panel. Pace
  // complete snapshots before entering QuickJS: guests have no wake-up timer.
  const clips = binding.client?.scene?.resources.filter(r => r.capability === "view.scene" && r.property === "clip").length ?? 0;
  // Leave room for a local refusal and a delayed command outcome.
  const writable = binding.client?.shared?.some(ref => ref.commands.length);
  const fullReserve = Math.min(ROOM_PLUGIN_LIMITS.requestsPerSecond, clips + (binding.client?.ui?.includes("view.ui") ? 1 : 0));
  // Motion panels share the bridge with local commands and remote updates.
  // Keep the latest revision here until a panel slot is free, even without clips.
  const paceSnapshots = clips > 0 || (fullReserve > 0 && binding.client?.shared?.some(ref => ref.motion));
  const capacity = snapshotCapacity(!!writable, fullReserve);
  const requestTimes: number[] = [];
  let firstArrival = 0;
  let initialDispatch: number | undefined;
  const waiting: Array<{ channel: string; draw(window?: SnapshotWindow): Promise<void>; received(): number; replay(): boolean }> = [];
  let panelTimer: unknown;
  // Only a single-channel redraw can be superseded in flight. Its SDK
  // calls still count, but its receipt must not complete the newer draw.
  let activeWindow: SnapshotWindow | undefined;
  let replayingPanel = false;
  let deferredPanel = false;
  let previous: { channel: string; received: number; started: number } | undefined;
  let splitBatch = false;
  let leadingReserve = clips;
  let asynchronous = false;
  let lastCost = 0;
  let dispatched = 0;
  let drawingClips = false;
  let pendingEvents = 0;
  // A queued event can still issue SDK calls. Compute the next window only
  // once the broker has seen every batch, including delayed notifications.
  function reserveInput() {
    if (!paceSnapshots) return;
    pendingEvents++;
    return () => {
      pendingEvents--;
      if (!pendingEvents && !drawingClips && waiting.length) drain(clock(), asynchronous);
    };
  }
  async function notify(event: Exclude<SharedEvent, { type: "shared.snapshot" }>) {
    const release = reserveInput();
    try { return await deliver(event); }
    finally { release?.(); }
  }
  function trim(now: number) {
    while (requestTimes.length && now >= requestTimes[0] + 1000) requestTimes.shift();
  }
  function drain(now = clock(), overlap = false) {
    if (!active()) return fail();
    if (!waiting.length || pendingEvents) {
      drawingClips = false;
      return;
    }
    drawingClips = true;
    trim(now);
    const next = waiting[0];
    const replay = next.replay();
    const { channel } = next;
    const received = next.received();
    const transportMargin = ROOM_PLUGIN_LIMITS.workerResponseDeadlineMs / 2;
    const elapsed = previous ? received - previous.received : 0;
    // A period can be shorter than a second when several draws fit in
    // the window. Overlap transport with expiry for those streams too.
    const sustainable = lastCost > 0 && elapsed * capacity >= lastCost * 1000;
    const switching = previous && previous.channel !== channel;
    // A superseded panel may still be on its way to the broker. Include
    // its call in both the reservation and the prefix kept by the Worker.
    const inTransit = replayingPanel && !dispatched ? 1 : 0;
    function readyAt(reserve: number, available = capacity) {
      const shortage = requestTimes.length + inTransit + reserve - available;
      return shortage > 0 ? (requestTimes[shortage - 1] ?? now) + 1000 : now;
    }
    // A previous draw spaced by a full share of the window can already
    // overlap transport with expiry, subject to the actual batch limit.
    const startup = initialDispatch !== undefined && now < initialDispatch + 1000;
    const periods = lastCost ? Math.floor(capacity / lastCost) : 0;
    const periodic = !startup || (previous && (previous.received - firstArrival) * periods >= 1000);
    const regular = elapsed >= 1000 - transportMargin || (sustainable && overlap && periodic);
    const margin = regular || switching ? transportMargin : 0;
    // A single channel can spend the leading batch's budget even on
    // startup. The kernel waits separately for the panel continuation.
    const leadingBatch = splitBatch && binding.client?.shared?.length === 1;
    // A guest may defer before making any calls, in which case the replay
    // still needs the entire draw. Otherwise only the panel remains.
    const reserve = replay ? (lastCost ? 1 : fullReserve)
      : switching || (regular && splitBatch && !leadingBatch) ? 1
      : leadingBatch ? leadingReserve
      : splitBatch && !startup ? Math.min(clips, fullReserve) : fullReserve;
    // A completed panel restores input. Reserve the two notification slots
    // here; the guest can defer lower priority writes before spending them.
    // A competing snapshot can arrive before the command outcome. Even
    // after a local refusal and a late failure, the next leading batch
    // must fit. A panel replay must respect the same reservation.
    const pendingReserve = leadingBatch && (issuing.has(channel) || memory.get(channel)?.pending) ? leadingReserve : 0;
    const panelCapacity = Math.max(fullReserve, snapshotCapacity(true, fullReserve) - pendingReserve);
    let notBeforeMs = readyAt(reserve, replay ? panelCapacity : snapshotCapacity(!!writable, fullReserve, leadingBatch));
    // Keep the full reservation if it expires in transit. Otherwise don't
    // defer a sustainable stream just because it has unused track grants.
    if (!replay && notBeforeMs - now > margin && sustainable && lastCost < reserve) {
      notBeforeMs = readyAt(lastCost);
    }
    // Keep an incomplete leading group replaceable until every track fits.
    if (notBeforeMs - now > (replay || leadingBatch ? 0 : margin)) {
      const timer = schedule(Math.ceil(notBeforeMs - now), () => { panelTimer = undefined; drain(); });
      if (replay) panelTimer = timer;
      return;
    }
    // The same requests cross three clocks. Pass their position in the
    // window so each stage can expire them at its own processing time.
    // Within the transport margin the actual batch decides whether the
    // notice reserve is needed. Waiting for the first reserved slot here
    // would carry the second channel's latency into every new period.
    const start = switching ? now : notBeforeMs;
    // Count the observed leading batch plus one panel call. Counting each
    // track separately can start a needless replay ahead of a newer anchor.
    const drawCost = Math.min(fullReserve, leadingReserve + 1);
    // Let the guest check the deadline after the clip reply. Transport and
    // the scene write can already have freed the panel slot by then.
    const panelReadyMs = !replay && leadingBatch ? readyAt(drawCost, panelCapacity) : undefined;
    replayingPanel = replay && leadingBatch && lastCost > 0;
    const window = { notBeforeMs: start, panelReadyMs, panelReplay: replayingPanel, keep: Math.min(ROOM_PLUGIN_LIMITS.requestsPerSecond - 1,
      requestTimes.filter(time => time + 1000 > start).length + inTransit) };
    if (!previous) firstArrival = received;
    if (!replay) {
      previous = { channel, received, started: now };
      splitBatch = false;
      lastCost = 0;
    }
    deferredPanel = false;
    dispatched = 0;
    activeWindow = window;
    void waiting.shift()!.draw(window).then(() => {
      if (activeWindow !== window) return;
      activeWindow = undefined;
      replayingPanel = false;
      drain();
    }).catch(() => fail());
  }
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
    waiting.length = 0;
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

  function reconsiderPanel() {
    if (panelTimer === undefined) return;
    cancelTimer(panelTimer);
    panelTimer = undefined;
    drain(clock(), true);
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

  function open(definition: RoomPluginV2Channel, commands: readonly string[], playback?: MotionPlayback) {
    const channel = definition.name;
    const state = memory.get(channel) ?? {};
    memory.set(channel, state);
    // Only a command inherited from the previous VM needs a lock on first draw.
    let recoveringCommand = state.pending;
    let cached: SharedVersion | undefined, shown: SharedVersion | undefined;
    let cancelCommand: (() => void) | void, cancelLookup: (() => void) | void;
    let latest: RoomPluginV2SnapshotMessage | undefined;
    const conflicts = new Set<string>();
    let drawing = false;
    let received = 0;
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
      const first = !latest;
      latest = next;
      received = clock();
      if (first && state.pending) {
        // The key can expire while this channel waits for its first draw.
        if (state.pending.version.epoch !== next.epoch) state.pending = undefined;
        else reconcile(state.pending);
      }
      if (activeWindow && replayingPanel) {
        // Submit the anchor immediately. The kernel orders VM turns, so
        // there is no need to wait for the old panel's frame acknowledgement.
        activeWindow = undefined;
        drawingClips = false;
        enqueue();
      } else if (!drawing) enqueue();
      else reconsiderPanel();
    }
    function enqueue() {
      drawing = true;
      if (!paceSnapshots) return void draw().catch(() => fail());
      waiting.push({ channel, draw, received: () => received, replay: () => !!latest && same(state.last, latest) && deferredPanel });
      if (!drawingClips && !pendingEvents) drain(received, true);
    }
    async function draw(window?: SnapshotWindow) {
      if (!active() || !latest) return;
      const { epoch, revision, payload } = latest;
      const version = { epoch, revision };
      // The VM retains the reset across coalesced revisions. A replacement
      // VM needs it again if no callback completed in the previous one.
      if (state.last && state.last.epoch !== epoch) state.resetPending = true;
      const reset = !cached && !!state.resetPending;
      const recovering = recoveringCommand && state.pending === recoveringCommand && commands.includes(recoveringCommand.name);
      recoveringCommand = undefined;
      if (!await deliver({ sdkApiVersion: 2, type: "shared.snapshot", channel, version, view: payload, reset,
        ...(recovering ? { recovering: true as const } : {}) }, window)
        || !active()) return fail();
      if (window && activeWindow !== window) return;
      state.last = version;
      // Updates during delivery rejoin at the tail, behind other channels.
      if (!same(version, latest) || deferredPanel) enqueue();
      else drawing = false;
    }
    function report(name: string, version: SharedVersion, status: Outcome["status"],
      reason: string | null = null, value: Outcome["value"] = null, completed?: Pending) {
      // Reconciliation can outlive write access. Never forward a personal
      // reply to a guest whose current grant excludes that command.
      if (!commands.includes(name)) {
        if (completed && state.pending === completed) state.pending = undefined;
        reconsiderPanel();
        return;
      }
      void notify({ sdkApiVersion: 2, type: "shared.outcome", channel, name, version, status, reason, value })
        .then(ok => {
          if (!ok || !active()) return fail();
          if (completed && state.pending === completed) state.pending = undefined;
          reconsiderPanel();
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
      recoveringCommand = undefined;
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
      deferOutcomePanel() {
        if (!paceSnapshots || !latest || channels.size !== 1) return;
        // A draw awaiting scene acknowledgement may have already rendered
        // its panel. A newer queued revision supersedes the replay in drain.
        deferredPanel = true;
        if (!drawing) enqueue();
      },
      acknowledge(version: SharedVersion | undefined, drawn: boolean) {
        if (version && cached?.epoch === version.epoch && version.revision < cached.revision) return;
        // Process completed events in kernel order. A replay uses the VM's
        // cached revision, even if a newer socket frame is already waiting.
        if (version) cached = version;
        // A deferred callback has cached the snapshot but the user still
        // edits the previous panel until the redraw actually completes.
        if (drawn && !(version && deferredPanel)) shown = cached;
      },
      displayed: () => shown,
      hasSnapshot: () => !!cached,
      admitInput(edit?: { version: SharedVersion | undefined }) {
        // A button can itself install the first subscription. A number edit
        // must already have a visible version when typing starts.
        const version = edit ? edit.version : shown;
        if (!drawing && cached && (!edit || (version && same(shown, version) && same(cached, version)))) return true;
        if (version) {
          const key = `${version.epoch}:${version.revision}`;
          if (conflicts.has(key)) return false;
          conflicts.add(key);
          void notify({ sdkApiVersion: 2, type: "shared.conflict", channel, version })
            .then(ok => { if (!ok) fail(); }, () => fail())
            .finally(() => conflicts.delete(key));
        }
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
            if (frame.status === "motion_snapshot" || frame.status === "measurement") {
              if (!latest || !playback) return fail();
              playback.receive(frame, latest);
              return;
            }
            if (!latest && frame.status === "unavailable") {
              receivers.delete(frame.requestId as string);
              schedule(ROOM_PLUGIN_LIMITS.timerMinIntervalMs, attempt);
              return;
            }
            if (frame.status !== "snapshot") return fail();
            const next = snapshot(frame.snapshot);
            if (playback && latest && next.epoch !== latest.epoch) return fail();
            publish(next);
          }, () => fail(), remaining);
        };
        attempt();
      },
      async send({ name, version, value }: SharedRequest["payload"], valid: () => boolean, remainingMs: number) {
        const operation = definition.commands.find(item => item.name === name);
        if (!operation || !commands.includes(name) || !active() || !cached || !valid()) return false;
        // The room issues UUIDs. Check the entire wire budget before
        // acknowledging admission, then revalidate with the issued key.
        const contract = { sdkApiVersion: 2, commands: [{ ...operation, channel }] };
        let command;
        try {
          command = validateRoomPluginV2Message(contract, {
            sdkApiVersion: 2, kind: "command", direction: "host->room", channel, name,
            schemaVersion: operation.schemaVersion, commandId: crypto.randomUUID(), epoch: version.epoch,
            expectedRevision: version.revision, payload: value
          }, { expectedDirection: "host->room" });
        }
        catch { return false; }
        if (state.pending || issuing.has(channel)) {
          report(name, version, "busy");
          return true;
        }
        if (!same(shown, version) || !same(cached, version) || !same(latest, version)) {
          report(name, version, "conflict");
          return true;
        }
        const startedAt = clock();
        const keyWait = remainingMs - ROOM_PLUGIN_LIMITS.workerResponseDeadlineMs;
        if (!(keyWait > 0)) { fail(); return false; }
        issuing.add(channel);
        const issued = new Promise<Frame | undefined>(resolve => {
          const cancel = () => resolve(undefined);
          signal.addEventListener("abort", cancel, { once: true });
          request("key", channel, {}, frame => {
            signal.removeEventListener("abort", cancel);
            resolve(frame);
          }, () => fail(), keyWait);
        });
        const sent = issued.then(key => {
          if (!key || !active() || !valid()) return false;
          if (key.status === "busy") { report(name, version, "busy"); return true; }
          if (key.status !== "issued" || key.epoch !== version.epoch || typeof key.commandId !== "string"
            || typeof key.validForMs !== "number" || !Number.isSafeInteger(key.validForMs) || key.validForMs <= 0) {
            fail(); return false;
          }
          const commandId = key.commandId;
          const input = validateRoomPluginV2Message(contract, { ...command, commandId }, { expectedDirection: "host->room" });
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
        }).catch(() => false).finally(() => issuing.delete(channel));
        if (!clips) return sent;
        // Acknowledge local admission so the Worker can process competing
        // snapshots. A lost permit still retires this launch before sending.
        void sent.then(ok => { if (!ok) fail(); });
        return active();
      }
    };
  }
  const channels = new Map(binding.client!.shared!.map(ref =>
    [ref.name, open(definitions.find(item => item.name === ref.name)!, ref.commands, ref.motion ? motion?.get(ref.motion) : undefined)]));
  return {
    reserveInput,
    deferOutcomePanel(channel: string) { channels.get(channel)?.deferOutcomePanel(); },
    requestDispatched() {
      if (!paceSnapshots) return;
      const now = clock();
      trim(now);
      requestTimes.push(now);
      if (drawingClips || replayingPanel) dispatched++;
    },
    snapshotProcessed(requestCount: number, batchCount = 1, panelDeferred = false, window?: SnapshotWindow) {
      if (!paceSnapshots || (window && activeWindow !== window)) return;
      deferredPanel = panelDeferred;
      if (!requestCount) {
        splitBatch = panelDeferred;
        leadingReserve = Math.min(clips, fullReserve);
        return;
      }
      // Fallback for hosts reporting only the completed turn's request count.
      const missing = requestCount - dispatched;
      const now = clock();
      for (let i = 0; i < missing; i++) requestTimes.push(now);
      if (lastCost) {
        // A redraw completes the same snapshot without repeating its clips.
        lastCost += requestCount;
        return;
      }
      lastCost = requestCount;
      const batch = requestTimes.slice(-requestCount);
      initialDispatch ??= batch[0];
      asynchronous = !!previous && batch[0] > previous.started;
      splitBatch = batchCount > 1 || deferredPanel;
      // Each later batch accounts for at least one request. A paired clip
      // followed by a panel therefore needs just one leading slot. Keep
      // this estimate across panel replays; the kernel checks actual sizes.
      leadingReserve = Math.min(clips, fullReserve, requestCount - Math.max(0, batchCount - 1));
    },
    initialSnapshotsReady: () => [...channels.values()].every(channel => channel.hasSnapshot()),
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

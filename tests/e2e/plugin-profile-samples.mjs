export const tick = 50;

export function checkLateEntry(firstRoomState, admitAt) {
  if (!Number.isSafeInteger(firstRoomState) || firstRoomState < admitAt || firstRoomState > admitAt + 15_000) {
    throw Error("profile_late_entry_outside_window");
  }
}

// Run after room entry: the runtime installs its own render hook and a host
// transfer replaces the initial member socket. Only viewers need frame data.
export function startObservation(mode, stats = globalThis.profile) {
  const { socket, scene, frames, anchors } = stats;
  if (socket.readyState !== socket.OPEN) throw Error("profile_connection_lost");
  stats.pinned = true;
  socket.addEventListener("close", () => { stats.closed = true; });
  if (mode === "plain") return;
  const node = scene.getObjectByName(mode === "anchor" ? "Shaft" : "Model");
  if (!node) throw Error("profile_missing_model");
  const render = scene.onBeforeRender;
  scene.onBeforeRender = function (...args) {
    const time = Date.now();
    const angle = node.rotation.z;
    if (mode === "external" && stats.reference) {
      // Linear trajectory at 0.02 m/s.
      frames.push([time, stats.reference + node.position.x * 50_000, angle]);
    } else if (mode === "anchor" && anchors.at(-1)?.speed) {
      const previous = frames.at(-1);
      if (previous && previous[2] === angle) {
        frames.push([time, previous[1], angle]);
      } else {
        // Unwrap near the expected turn, then invert the segment containing
        // the displayed position. A received speed change may still be pending.
        const latest = anchors.at(-1);
        const expected = latest.positionMs + (time - latest.anchorServerTimeMs) * latest.speed;
        const phase = angle * 60_000 / (2 * Math.PI);
        const position = phase + Math.round((expected - phase) / 60_000) * 60_000;
        const anchor = anchors.findLast(a => a.positionMs <= position && a.speed);
        if (anchor) frames.push([time, anchor.anchorServerTimeMs + (position - anchor.positionMs) / anchor.speed, angle]);
      }
    }
    return render.apply(this, args);
  };
}

// Drain reliable snapshots only. Source samples still use the original deadline.
export async function waitForRevision(observer, expected, connected, deadline = Date.now() + 5000) {
  for (;;) {
    if (!connected() || observer.lost) throw Error("profile_connection_lost");
    if (observer.revision === expected && (expected === -1 || observer.receivedAt <= deadline)) return;
    if (observer.revision >= expected || Date.now() >= deadline) throw Error("profile_subscription_incomplete");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

// Shared by the browser and the throttled Node viewer. A retry cannot
// erase the loss of a subscription that already delivered a snapshot.
export function installSubscriptionObserver(target = globalThis) {
  let active;
  const matches = frame => active && frame.bindingId === active.bindingId &&
    frame.generation === active.generation && frame.channel === active.channel;
  target.subscriptionProfile = {
    revision: -1, lost: false,
    subscribe(frame) {
      if (active && this.revision >= 0) this.lost = true;
      active = frame;
    },
    unsubscribe(frame) {
      if (!matches(frame)) return;
      if (this.revision >= 0) this.lost = true;
      active = undefined;
    },
    receive(frame) {
      if (!active || frame.type !== "room_plugin") return false;
      if (frame.status === "unsubscribed") {
        this.unsubscribe(frame);
        return false;
      }
      if (frame.requestId !== active.requestId) return false;
      if (frame.status === "snapshot") {
        if (this.revision !== frame.snapshot.revision) this.receivedAt = Date.now();
        this.revision = frame.snapshot.revision;
      }
      else if (frame.status !== "measurement" && frame.status !== "motion_snapshot") {
        if (this.revision >= 0 || frame.status !== "unavailable") this.lost = true;
        active = undefined;
        return false;
      }
      return true;
    }
  };
}

export function queueMetrics(queues, external) {
  if (queues.length !== 5 || queues.some(q => !q || !Number.isSafeInteger(q.maxBytes) || q.maxBytes <= 0 ||
      !Number.isSafeInteger(q.writes) || q.writes <= 0 || !Number.isSafeInteger(q.replacements) || q.replacements < 0)) {
    throw Error("profile_missing_queue");
  }
  const replacements = queues.reduce((n, q) => n + q.replacements, 0);
  if (external && !replacements) throw Error("profile_missing_replacements");
  return { maxBytes: Math.max(...queues.map(q => q.maxBytes)), replacements };
}

// The owner drops the first reply of the generation. Never resubmit the write.
export async function recoverSlowMark(socket, subscription, snapshot, samples) {
  const { epoch, revision } = snapshot;
  if (revision !== 0 || snapshot.payload.marks !== 0 || !samples.length) throw Error("profile_initial_mark");
  function request(kind, fields = {}) {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      function receive(data) {
        if (data[0] !== 123) return;
        const reply = JSON.parse(data.toString());
        if (reply.type !== "room_plugin" || reply.requestId !== requestId) return;
        clearTimeout(timer);
        socket.off("message", receive);
        if (reply.bindingId !== subscription.bindingId || reply.generation !== subscription.generation ||
            reply.channel !== subscription.channel || reply.version !== subscription.version) {
          return reject(Error("profile_slow_scope"));
        }
        resolve(reply);
      }
      const timer = setTimeout(() => {
        socket.off("message", receive);
        reject(Error(`profile_slow_timeout_${kind}`));
      }, 10_000);
      socket.on("message", receive);
      socket.send(JSON.stringify({ ...subscription, kind, requestId, ...fields }));
    });
  }
  const key = await request("key");
  const { commandId } = key;
  if (key.status !== "issued" || !commandId || key.epoch !== epoch) throw Error("profile_slow_key");
  const before = samples.at(-1);
  const result = await request("command", { input: { sdkApiVersion: 2, kind: "command", direction: "host->room",
    channel: subscription.channel, name: "mark", schemaVersion: 1, commandId, epoch,
    expectedRevision: revision, payload: before[2] } });
  if (result.status !== "unknown") throw Error("profile_slow_unknown");
  const start = performance.now();
  const answer = await request("outcome", { commandId });
  const { personal, snapshot: after } = answer;
  if (answer.status !== "accepted" || personal?.kind !== "commandOutcome" || personal.status !== "accepted" ||
      personal.commandId !== commandId || personal.name !== "mark" || personal.epoch !== epoch ||
      personal.revision !== revision + 1 || after?.epoch !== epoch || after.revision !== personal.revision ||
      after.payload.marks !== 1 || samples.at(-1)[1] <= before[1]) throw Error("profile_slow_outcome");
  return performance.now() - start;
}

// Installed before the first warmup action, after the separate recovery check.
export function installCommandObserver(target = globalThis, clock = performance) {
  const keys = new Map(), issued = new Map(), pending = new Map();
  const ordinarySent = [], pluginSent = [], commands = [], confirmed = [];
  const scope = frame => JSON.stringify([frame.bindingId, frame.generation, frame.channel]);
  let invalid = false;
  target.commandProfile = {
    ordinarySent, pluginSent, commands, confirmed,
    send(frame) {
      if (frame.type === "avatar_reliable_state" && frame.reliableState?.avatarId === "profile" &&
          target.ordinaryProfile.pending.has(frame.reliableState.updatedAt)) {
        ordinarySent.push(Date.now());
      }
      if (frame.type !== "room_plugin") return;
      if (frame.kind === "key") keys.set(frame.requestId, { start: clock.now(), scope: scope(frame) });
      if (frame.kind !== "command") return;
      const { commandId, epoch, expectedRevision, name } = frame.input;
      const key = issued.get(commandId);
      if (!key || key.scope !== scope(frame) || key.epoch !== epoch) invalid = true;
      issued.delete(commandId);
      pending.set(frame.requestId, { ...key, commandId, revision: expectedRevision + 1, name, sent: clock.now() });
      pluginSent.push(Date.now());
    },
    receive(frame) {
      if (frame.type !== "room_plugin") return;
      if (frame.status === "issued") {
        const key = keys.get(frame.requestId);
        if (!key || key.scope !== scope(frame) || !frame.commandId) invalid = true;
        keys.delete(frame.requestId);
        issued.set(frame.commandId, { ...key, epoch: frame.epoch });
      }
      if (frame.status !== "accepted") return;
      const command = pending.get(frame.requestId);
      const { personal, snapshot } = frame;
      if (!command || !personal || !snapshot || command.scope !== scope(frame) || command.commandId !== personal.commandId ||
          personal.kind !== "commandOutcome" || personal.status !== "accepted" || personal.name !== command.name ||
          personal.epoch !== command.epoch || personal.revision !== command.revision ||
          snapshot.epoch !== command.epoch || snapshot.revision !== command.revision) {
        invalid = true;
        return;
      }
      const now = clock.now();
      // The key round trip must not mask a missing 50 ms owner delay.
      if (now - command.sent < 50) invalid = true;
      pending.delete(frame.requestId);
      commands.push(now - command.start);
      confirmed.push(Date.now());
    },
    complete() {
      return !invalid && !keys.size && !issued.size && !pending.size;
    }
  };
}

export function checkCadence(times, from, end, interval) {
  if (times.length !== (end - from) / interval ||
      times.some((time, i) => Math.floor((time - from) / interval) !== i)) throw Error("profile_send_outside_slot");
}

// Self-contained so Playwright can install the same observer in the browser.
export function installOrdinaryObserver(target = globalThis) {
  const pending = new Map();
  const ordinary = [], confirmed = [];
  target.ordinaryProfile = {
    pending, ordinary, confirmed,
    complete(from, end) {
      return !pending.size && confirmed.length === (end - from) / 500 &&
        confirmed.every(time => time >= from && time < end);
    },
    receive(reply) {
      if (reply.type !== "avatar_reliable_state") return;
      const state = reply.reliableState;
      const expected = pending.get(state?.updatedAt);
      if (!expected || state.avatarId !== "profile" || state.participantId !== expected.participantId || state.muted !== expected.muted) return;
      ordinary.push(performance.now() - expected.sent);
      confirmed.push(Date.now());
      pending.delete(state.updatedAt);
    }
  };
}

// The external source uses one series with seqBoundary=0 and a fixed clock.
// The delivery deadline and the source interval are independent: a queued
// warmup frame can arrive well into the measurement window.
export function sampleCounts(samples, origin, start, end) {
  if (!Number.isSafeInteger(origin) || origin <= 0 || origin > start || !(start < end)) {
    throw Error("profile_missing_source_clock");
  }
  const first = Math.ceil((start - origin) / tick);
  const limit = Math.ceil((end - origin) / tick);
  const received = new Set();
  for (const [arrival, seq, sourceTime, bytes] of samples) {
    if (bytes !== 1024) throw Error("profile_measurement_size");
    if (!Number.isSafeInteger(seq) || seq <= 0 || sourceTime !== origin + seq * tick) {
      throw Error("profile_source_cadence");
    }
    if (arrival >= start && arrival < end && seq >= first && seq < limit) received.add(seq);
  }
  return { samples: received.size, gaps: limit - first - received.size };
}

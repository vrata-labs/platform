import { parseRoomPluginJson, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_SOCKET_VERSION as version, type RoomPluginV2CommandMessage } from "@vrata/room-plugin-sdk";
import type { WebSocket } from "ws";
import type { Duplex } from "node:stream";
import type { ActiveBinding, createRoomBindings, Member } from "./room-bindings.js";
import { fresh, type MotionCut } from "./external-motion.js";

type Session = ReturnType<ReturnType<typeof createRoomBindings>["join"]>;
type Queue = ReturnType<ActiveBinding["openQueue"]>;
type ReplyBody = { status: string; epoch?: number; snapshot?: { epoch: number }; personal?: { epoch?: number } };
type Reply = (result: ReplyBody, until?: number) => boolean;

const { requestQueueSize, messageBytes, identifierBytes } = ROOM_PLUGIN_LIMITS;
const byteBudget = requestQueueSize * messageBytes;
// Report only frames not yet passed to send(). The transport owns all unfinished writes.
export const pluginQueueObservers = new WeakMap<WebSocket, (depth: number, bytes: number, replaced: boolean) => void>();
type QueueProfile = {
  writing: number; waiting: number; presence: number; maxBytes: number; replacements: number; writes: number;
};
const profiles = new WeakMap<WebSocket, QueueProfile>();

function record(socket: WebSocket, profile: QueueProfile) {
  profile.maxBytes = Math.max(profile.maxBytes,
    Math.max(profile.writing, socket.bufferedAmount) + profile.waiting + profile.presence);
}

export function observeProfileQueue(socket: WebSocket) {
  const profile = { writing: 0, waiting: 0, presence: 0, maxBytes: 0, replacements: 0, writes: 0 };
  profiles.set(socket, profile);
  pluginQueueObservers.set(socket, (_, bytes, replaced) => {
    profile.waiting = bytes;
    profile.replacements += Number(replaced);
    record(socket, profile);
  });
  return () => ({ type: "profile_queue", maxBytes: profile.maxBytes, replacements: profile.replacements, writes: profile.writes });
}

export function sendRoomFrame(socket: WebSocket, data: string, done?: (error?: Error) => void) {
  const profile = profiles.get(socket);
  if (!profile) return socket.send(data, done);
  const size = Buffer.byteLength(data);
  profile.writing += size;
  profile.writes++;
  socket.send(data, error => {
    profile.writing -= size;
    done?.(error);
  });
  record(socket, profile);
}

// Only participant updates supersede each other. A command or membership
// change publishes immediately and invalidates any older deferred snapshot.
const presenceWrites = new WeakMap<WebSocket, { latest?: string }>();
export function sendRoomSnapshot(socket: WebSocket, data: string, presenceOnly: boolean) {
  const current = presenceWrites.get(socket);
  const profile = profiles.get(socket);
  if (presenceOnly && current && socket.bufferedAmount > 0) {
    current.latest = data;
    if (profile) {
      profile.presence = Buffer.byteLength(data);
      record(socket, profile);
    }
    return;
  }
  if (profile) profile.presence = 0;
  if (!presenceOnly) {
    presenceWrites.delete(socket);
    return sendRoomFrame(socket, data);
  }
  const pending: { latest?: string } = {};
  presenceWrites.set(socket, pending);
  sendRoomFrame(socket, data, error => {
    if (presenceWrites.get(socket) !== pending) return;
    presenceWrites.delete(socket);
    if (!error && pending.latest && socket.readyState === socket.OPEN) sendRoomSnapshot(socket, pending.latest, true);
  });
}
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= identifierBytes;

function fitsCommandBudget(text: string) {
  // Only the original input object counts against the command limit. Skip quoted
  // strings so braces and nested fields named "input" cannot move its boundaries.
  let depth = 0, start = -1;
  for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:\s*)?|[{}[\]]/g)) {
    const [value, quoted, separator] = token;
    if (quoted) {
      if (depth === 1 && separator && JSON.parse(quoted) === "input") start = token.index + value.length;
    } else if (value === "{" || value === "[") {
      depth++;
    } else if (--depth === 1 && start >= 0) {
      return Buffer.byteLength(text.slice(start, token.index + 1)) <= messageBytes;
    }
  }
  return false;
}

function subscribe(queue: Queue, member: Member, channel: string, lifetime: AbortSignal, reply: Reply,
  remove: () => void, motion: (signal: AbortSignal) => MotionSink) {
  const cancelled = new AbortController();
  const signal = AbortSignal.any([lifetime, cancelled.signal]);
  let epoch: number | undefined;
  const external = queue.external(channel);
  if (external) {
    const stop = () => {
      cancelled.abort();
      remove();
    };
    queueMicrotask(() => {
      if (cancelled.signal.aborted) return;
      external.listen(member, signal, result => {
        if (cancelled.signal.aborted) return;
        if (result.status === "snapshot") {
          // A client accepts a new epoch only on a fresh subscription.
          epoch ??= result.snapshot.epoch;
          if (epoch === result.snapshot.epoch && reply({ status: result.status, snapshot: result.snapshot }, result.until)) return;
        }
        stop();
        reply({ status: lifetime.aborted || result.status === "snapshot" ? "revoked" : result.status });
      }, false, motion(signal));
    });
    return stop;
  }
  let delivered = -1, latest = -1;
  let reading = false;
  const stop = (status?: string) => {
    if (cancelled.signal.aborted) return;
    cancelled.abort();
    lifetime.removeEventListener("abort", revoke);
    unwatch();
    remove();
    if (status) reply({ status });
  };
  const revoke = () => stop("revoked");
  // Register before the serialized read. While it runs, remember just one
  // invalidation, even if several commits cross the snapshot boundary.
  const unwatch = queue.watch((changed, revision) => {
    if (changed !== channel || signal.aborted) return;
    latest = revision;
    if (epoch !== undefined && !reading) void refresh().catch(revoke);
  });
  lifetime.addEventListener("abort", revoke, { once: true });
  async function refresh() {
    reading = true;
    while (latest > delivered && !signal.aborted) {
      const update = await queue.refreshSnapshot(member, channel, signal);
      if (signal.aborted) return;
      if (!update) return revoke();
      const { snapshot, until } = update;
      if (snapshot.epoch !== epoch || snapshot.revision <= delivered) return revoke();
      if (!reply({ status: "snapshot", snapshot }, until)) return revoke();
      delivered = snapshot.revision;
    }
    reading = false;
  }
  void queue.read(member, channel, signal).then(result => {
    if (signal.aborted) return;
    if (result.status !== "snapshot") return stop(result.status);
    const { status, snapshot, until } = result;
    if (!reply({ status, snapshot }, until)) return revoke();
    epoch = snapshot.epoch;
    delivered = snapshot.revision;
    return refresh();
  }).catch(() => stop("failed"));
  return stop;
}

type MotionSink = (cut: MotionCut, revision: number, valid: () => boolean) => void;

export function motionFrameMinBytes(value: string = "0") {
  const bytes = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value) || bytes > messageBytes) throw Error("invalid_motion_frame_min_bytes");
  return bytes;
}

export function profileWriteRate(value = "0") {
  const rate = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(rate)) throw Error("invalid_profile_write_rate");
  return rate;
}

// Only the explicitly selected test connection. Writable serializes these calls,
// so a corked batch cannot overtake an unfinished frame or hide in TCP buffers.
export function limitProfileWrites(stream: Duplex, rate: number) {
  const write = stream._write;
  const writev = stream._writev;
  function schedule(bytes: number, send: () => void, done: (error?: Error | null) => void) {
    const deadline = performance.now() + bytes * 1000 / rate;
    function flush() {
      if (stream.destroyed) return done(Error("profile_stream_closed"));
      const remaining = deadline - performance.now();
      if (remaining > 0) setTimeout(flush, Math.ceil(remaining));
      else send();
    }
    flush();
  }
  stream._write = (chunk, encoding, done) => {
    schedule(Buffer.byteLength(chunk, encoding), () => write.call(stream, chunk, encoding, done), done);
  };
  if (writev) stream._writev = (chunks, done) => {
    const bytes = chunks.reduce((sum, { chunk, encoding }) => sum + Buffer.byteLength(chunk, encoding), 0);
    schedule(bytes, () => writev.call(stream, chunks, done), done);
  };
}

export function createPluginMessages(socket: WebSocket, minBytes = 0) {
  const subscriptions = new Map<string, () => void>();
  let pending = 0, bytes = 0;
  // At most one unfinished boundary and one sample per socket. A control
  // snapshot and an accepted reply (snapshot + personal) also need envelopes.
  const controlSlots = 2;
  const controlBytes = (3 + controlSlots) * messageBytes;
  type Frame = { size: number; flush(): boolean };
  type Sample = Frame & { seriesId: string; epoch: number; seq: number };
  const waiting = new Map<AbortSignal, { boundary?: Frame; sample?: Sample; pause(): void }>();
  let writing = false, writingBoundary = false, draining = false;
  function report(replaced = false) {
    const observe = pluginQueueObservers.get(socket);
    if (!observe) return;
    let depth = 0, queuedBytes = 0;
    for (const { boundary, sample } of waiting.values()) {
      depth += Number(!!boundary) + Number(!!sample);
      queuedBytes += (boundary?.size ?? 0) + (sample?.size ?? 0);
    }
    observe(depth, queuedBytes, replaced);
  }
  function remove(signal: AbortSignal) {
    if (waiting.delete(signal)) report();
  }
  function fits(size: number, motion = false) {
    let total = Math.max(bytes, socket.bufferedAmount) + size;
    let slots = pending + (motion ? controlSlots : 0) + (size > 0 ? 1 : 0);
    for (const queued of waiting.values()) {
      for (const frame of [queued.boundary, queued.sample]) {
        if (!frame) continue;
        total += frame.size;
        slots++;
      }
    }
    return slots <= requestQueueSize
      && total <= byteBudget - (motion ? controlBytes : 0);
  }
  function drain() {
    // Socket doubles may complete synchronously inside send().
    if (draining) return;
    draining = true;
    try {
      for (const [signal, next] of waiting) {
        if (next.boundary) {
          if (writingBoundary) continue;
          const boundary = next.boundary;
          next.boundary = undefined;
          report();
          if (!boundary.flush()) {
            next.pause();
            continue;
          }
        }
        if (next.sample && writing) continue;
        remove(signal);
        next.sample?.flush();
      }
    } finally {
      draining = false;
    }
  }
  function write(data: string, size: number, kind: "sample" | "boundary" | "control") {
    if (kind === "sample") writing = true;
    if (kind === "boundary") writingBoundary = true;
    pending++;
    bytes += size;
    try {
      sendRoomFrame(socket, data, error => {
        pending--;
        bytes -= size;
        if (kind === "sample") writing = false;
        if (kind === "boundary") writingBoundary = false;
        if (error) socket.terminate();
        else if (kind !== "control") drain();
      });
      return true;
    } catch { socket.terminate(); return false; }
  }
  function motionSink(fields: object, signal: AbortSignal): MotionSink {
    let series: Pick<MotionCut, "epoch" | "seriesId" | "referenceTimeMs" | "seqBoundary"> | undefined;
    let written: MotionCut["measurement"];
    const pause = () => {
      remove(signal);
      series = undefined;
    };
    signal.addEventListener("abort", pause, { once: true });
    return ({ seriesId, epoch, referenceTimeMs, seqBoundary, measurement }, revision, valid) => {
      if (signal.aborted || !valid()) return;
      let boundary: Frame | undefined, sample: Sample | undefined;
      if (series?.seriesId !== seriesId || series.epoch !== epoch
        || series.referenceTimeMs !== referenceTimeMs || series.seqBoundary !== seqBoundary) {
        series = undefined;
        const snapshot = { status: "motion_snapshot", epoch, revision, seriesId, referenceTimeMs, seqBoundary };
        const data = JSON.stringify({ type: "room_plugin", version, ...fields, ...snapshot });
        const size = Buffer.byteLength(data);
        boundary = { size, flush() {
          if (!fits(size, true) || socket.readyState !== socket.OPEN || signal.aborted || !valid()
            || !write(data, size, "boundary")) return false;
          series = snapshot;
          return true;
        } };
      }
      if (measurement && measurement !== written) {
        // Optional transport padding must count towards queue admission and pending writes.
        const json = JSON.stringify({ type: "room_plugin", version, ...fields, status: "measurement", epoch, measurement });
        const length = Buffer.byteLength(json);
        const size = Math.max(length, minBytes);
        const data = size === length ? json : json + " ".repeat(size - length);
        sample = { size, seriesId, epoch, seq: measurement.seq, flush() {
          if (!fits(size, true)) { pause(); return false; }
          if (socket.readyState !== socket.OPEN || signal.aborted || !valid() || !fresh(measurement.sampleTimeMs)
            || !write(data, size, "sample")) return false;
          written = measurement;
          return true;
        } };
      }
      if (!boundary && !sample) {
        remove(signal);
        return;
      }
      // Refresh a waiting boundary in place. A new rewind cannot inherit
      // an older sample's place ahead of other channels waiting for a boundary.
      const previous = waiting.get(signal);
      if (boundary && !previous?.boundary) waiting.delete(signal);
      waiting.set(signal, { boundary, sample, pause });
      if (!fits(0, true)) return pause();
      const old = previous?.sample;
      report(!!old && !!sample && (old.seriesId !== sample.seriesId || old.epoch !== sample.epoch || old.seq !== sample.seq));
      drain();
    };
  }
  function send(fields: object, result: object, valid?: () => boolean) {
    if (socket.readyState !== socket.OPEN) return false;
    const data = JSON.stringify({ type: "room_plugin", version, ...fields, ...result });
    const size = Buffer.byteLength(data);
    // Include unfinished writes and bytes already queued by other room traffic.
    // Break the connection on overflow: the sender can reconcile by commandId.
    if (!fits(size)) {
      for (const queued of waiting.values()) queued.pause();
    }
    if (!fits(size)) {
      socket.terminate();
      return false;
    }
    // Copying and encoding a reply can outlast the grant that authorized it.
    if (valid && !valid()) return false;
    return write(data, size, "control");
  }

  return (payload: unknown, text: string, session: Session, assignmentId?: string) => {
    const frame = payload as Record<string, unknown>;
    const { requestId, kind, bindingId, generation, channel, commandId, input } = frame;
    const error = (status: string) => send(identifier(requestId) ? { requestId } : {}, { status });
    // Validate original field names and bytes before negotiation or any side effect.
    try {
      parseRoomPluginJson(text, { maxBytes: 2 * messageBytes, maxDepth: ROOM_PLUGIN_LIMITS.dataDepth + 1 });
    } catch { return error("invalid"); }
    if (!session || session.member.socket.aborted || session.member.authority.aborted) return error("denied");
    if (frame.version !== version) return error("unsupported");
    if (!identifier(requestId)) return error("invalid");
    if (kind === "hello") return send({ requestId }, { status: "ready" });
    if (assignmentId !== session.member.session.roomAdministratorAssignmentId) return error("denied");
    if (!identifier(bindingId) || !identifier(channel) || typeof generation !== "number"
      || !Number.isSafeInteger(generation) || generation < 1) return error("invalid");
    const fields = { requestId, bindingId, generation, channel };
    const reply = (result: object) => send(fields, result);
    const key = JSON.stringify([bindingId, generation, channel]);
    if (kind === "unsubscribe") {
      subscriptions.get(key)?.();
      return reply({ status: "unsubscribed" });
    }
    const active = session.resolve(bindingId, generation);
    if (!active) return reply({ status: "unavailable" });
    const { member } = session;
    const lifetime = AbortSignal.any([active.signal, member.socket, member.authority]);
    const current = () => !lifetime.aborted && session.resolve(bindingId, generation) === active;
    try {
      const queue = active.openQueue();
      const guardedReply: Reply = (result, until) => send(fields, result, until === undefined ? undefined : () => {
        // An independent GET can change the epoch between queue completion and socket delivery.
        const epoch = result.personal?.epoch ?? result.snapshot?.epoch ?? result.epoch;
        return current() && performance.now() < until && (epoch === undefined || queue.currentEpoch(channel) === epoch);
      });
      const respond = ({ until, ...body }: ReplyBody & { until?: number }) => {
        if (until === undefined) return reply(current() ? body : { status: "denied" });
        return guardedReply(body, until) || reply({ status: "denied" });
      };
      switch (kind) {
        case "read":
          if (!queue.external(channel)) return reply({ status: "unsupported" });
          void queue.read(member, channel, lifetime).then(respond).catch(() => error("failed"));
          return;
        case "subscribe":
          subscriptions.get(key)?.();
          subscriptions.set(key, subscribe(queue, member, channel, lifetime, guardedReply, () => subscriptions.delete(key),
            signal => motionSink(fields, signal)));
          return;
        case "key":
          return respond(queue.issueKey(member, channel));
        case "command":
          // BindingQueue validates the complete SDK message against this channel's schema.
          if (!input || typeof input !== "object" || !("channel" in input) || input.channel !== channel
            || !fitsCommandBudget(text)) {
            return reply({ status: "invalid" });
          }
          void queue.command(member, input as RoomPluginV2CommandMessage).then(respond).catch(() => error("failed"));
          return;
        case "outcome":
          if (!identifier(commandId)) return reply({ status: "invalid" });
          void queue.outcome(member, channel, commandId).then(respond).catch(() => error("failed"));
          return;
        default:
          return reply({ status: "invalid" });
      }
    } catch { reply({ status: "unavailable" }); }
  };
}

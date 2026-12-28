import { parseRoomPluginJson, ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_SOCKET_VERSION as version, type RoomPluginV2CommandMessage } from "@vrata/room-plugin-sdk";
import type { WebSocket } from "ws";
import type { ActiveBinding, createRoomBindings, Member } from "./room-bindings.js";

type Session = ReturnType<ReturnType<typeof createRoomBindings>["join"]>;
type Queue = ReturnType<ActiveBinding["openQueue"]>;
type ReplyBody = { status: string; epoch?: number; snapshot?: { epoch: number }; personal?: { epoch?: number } };
type Reply = (result: ReplyBody, until?: number) => boolean;

const { requestQueueSize, messageBytes, identifierBytes } = ROOM_PLUGIN_LIMITS;
const byteBudget = requestQueueSize * messageBytes;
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
  remove: () => void) {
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
      });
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

export function createPluginMessages(socket: WebSocket) {
  const subscriptions = new Map<string, () => void>();
  let pending = 0, bytes = 0;
  function send(fields: object, result: object, valid?: () => boolean) {
    if (socket.readyState !== socket.OPEN) return false;
    const data = JSON.stringify({ type: "room_plugin", version, ...fields, ...result });
    const size = Buffer.byteLength(data);
    // Include unfinished writes and bytes already queued by other room traffic.
    // Break the connection on overflow: the sender can reconcile by commandId.
    if (pending >= requestQueueSize || Math.max(bytes, socket.bufferedAmount) + size > byteBudget) {
      socket.terminate();
      return false;
    }
    // Copying and encoding a reply can outlast the grant that authorized it.
    if (valid && !valid()) return false;
    pending++;
    bytes += size;
    try {
      socket.send(data, error => {
        pending--;
        bytes -= size;
        if (error) socket.terminate();
      });
      return true;
    } catch { socket.terminate(); return false; }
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
          subscriptions.set(key, subscribe(queue, member, channel, lifetime, guardedReply, () => subscriptions.delete(key)));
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

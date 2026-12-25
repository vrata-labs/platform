import { isDeepStrictEqual } from "node:util";
import { identityPollIntervalMs } from "../identity-boundary.js";
import type { VerifiedRoomSessionV2 } from "../identity-v2-session.js";
import { RoomAccessDenied, type createConfigurationReader, type ServerBinding } from "./configuration.js";

type ReadConfiguration = ReturnType<typeof createConfigurationReader>;
type Configuration = Awaited<ReturnType<ReadConfiguration>>;
type Scope = Pick<VerifiedRoomSessionV2, "tenantId" | "roomId" | "roomInstance">;

/** Queue, executor and subscriptions share one cancellation signal per active generation. */
export interface ActiveBinding {
  scope: Scope;
  binding: ServerBinding;
  module: Uint8Array;
  state: Map<string, unknown>;
  signal: AbortSignal;
  current(): boolean;
}

interface Slot {
  binding: ServerBinding;
  state: ActiveBinding["state"];
  loading?: AbortController;
  active?: { lifetime: AbortController; instance: ActiveBinding };
}

interface Member {
  session: VerifiedRoomSessionV2;
  token: string;
  socket: AbortSignal;
  alive(): boolean;
  close(): void;
}

class RoomBindings {
  private revision = -1;
  private readonly slots = new Map<string, Slot>();
  private deadline = 0;
  private leaseExpiresAtMs = 0;
  private expiry?: NodeJS.Timeout;
  private pending?: { controller: AbortController; socket: AbortSignal; early: boolean };
  private renewAt = 0;
  private readonly members = new Set<Member>();
  private renewal?: NodeJS.Timeout;
  private disposed = false;

  constructor(readonly scope: Scope, private read: ReadConfiguration, private owner: { current?: RoomBindings },
    private forget: () => void, private start?: (binding: ActiveBinding) => void) {}

  private stop(slot: Slot) {
    slot.loading?.abort();
    slot.loading = undefined;
    slot.active?.lifetime.abort();
    slot.active = undefined;
  }

  private suspend() {
    clearTimeout(this.expiry);
    this.deadline = 0;
    this.leaseExpiresAtMs = 0;
    this.renewAt = 0;
    for (const slot of this.slots.values()) this.stop(slot);
  }

  private revokeAccess() {
    // A module request can report a room-wide denial while a renewal is in flight.
    this.pending?.controller.abort();
    this.pending = undefined;
    this.suspend();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.forget();
    clearInterval(this.renewal);
    this.members.clear();
    this.pending?.controller.abort();
    this.suspend();
    this.slots.clear();
  }

  join(session: VerifiedRoomSessionV2, token: string, alive: () => boolean) {
    const socket = new AbortController();
    const close = () => {
      if (socket.signal.aborted) return;
      socket.abort();
      this.members.delete(member);
      // The cancelled fetch may settle after the old grant expires. Hand off now;
      // its aborted signal prevents a late response from replacing the new snapshot.
      if (this.pending?.socket === socket.signal) {
        this.pending = undefined;
        if (this.members.size) this.renewThroughAnotherMember();
      }
      // A reconnect may resume the same generation, but never its outstanding work.
      if (!this.members.size) {
        clearInterval(this.renewal);
        this.renewal = undefined;
        this.suspend();
        if (this.owner.current !== this) this.dispose();
      }
    };
    const member: Member = { session, token, socket: socket.signal, alive, close };
    this.members.add(member);
    // Socket policy polls can block on document mutations. The configuration API
    // verifies the selected member's session again on each independent renewal.
    this.renewal ??= setInterval(() => {
      this.removeClosingMembers();
      if (this.pending || performance.now() < this.renewAt) return;
      for (const next of this.members) {
        this.members.delete(next);
        this.members.add(next);
        void this.refresh(next, false);
        break;
      }
    }, identityPollIntervalMs).unref();
    // A longer session can arrive after the short grant's alternate search but before renewAt.
    let firstRefresh = true;
    return { refresh: () => {
      const alternate = firstRefresh && performance.now() < this.renewAt && this.leaseExpiresAtMs > 0
        && session.expiresAtSeconds * 1000 > this.leaseExpiresAtMs && this.needsEarlyRenewal();
      firstRefresh = false;
      return this.refresh(member, alternate);
    }, close };
  }

  removeClosingMembers() {
    for (const member of this.members) if (!member.alive()) member.close();
  }

  private isLive(member: Member) {
    if (member.socket.aborted || this.disposed) return false;
    if (member.alive()) return true;
    // WebSocket enters CLOSING before the close event reaches the room.
    member.close();
    return false;
  }

  private hasOpenSocket() {
    for (const member of this.members) if (member.alive()) return true;
    return false;
  }

  private needsEarlyRenewal() {
    return this.deadline - performance.now() <= 2 * identityPollIntervalMs;
  }

  private renewThroughAnotherMember(excludeSessionId?: string) {
    let other: Member | undefined;
    for (const candidate of this.members) {
      if (candidate.session.sessionId === excludeSessionId || !this.isLive(candidate)) continue;
      if (!other || candidate.session.expiresAtSeconds > other.session.expiresAtSeconds) other = candidate;
    }
    if (other) void this.refresh(other, true);
  }

  private async readWhileOpen(member: Member, signal: AbortSignal) {
    // The next room poll can fall after expiry. Recheck the requester halfway
    // through the remaining lease, leaving time for another socket to take over.
    let timer: NodeJS.Timeout | undefined;
    const check = () => {
      const remaining = this.deadline - performance.now();
      if (remaining <= 1 || signal.aborted || !this.isLive(member)) return;
      timer = setTimeout(check, Math.floor(remaining / 2)).unref();
    };
    check();
    try {
      return await this.read(member.session, member.token, signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private async refresh(member: Member, alternate: boolean) {
    if (!this.isLive(member) || (!alternate && performance.now() < this.renewAt)) return;
    const { session, socket } = member;
    if (this.pending) {
      if (alternate) this.pending.early = true;
      return;
    }
    const request = this.pending = { controller: new AbortController(), socket, early: false };
    // Concurrent admissions share the retry interval after a failed API call.
    this.renewAt = performance.now() + identityPollIntervalMs;
    const signal = AbortSignal.any([socket, request.controller.signal]);
    const previous = this.owner.current;
    try {
      const config = await this.readWhileOpen(member, signal);
      if (signal.aborted || !this.isLive(member) || performance.now() >= config.deadline || this.owner.current !== previous) return;
      const shortened = config.deadline < this.deadline;
      this.reconcile(config);
      // Initial socket verifications can arrive out of order. Only a fresh configuration
      // can replace a live room; a competing read must retry against the new owner.
      if (previous !== this) {
        this.owner.current = this;
        previous?.dispose();
      }
      // Only snapshots serialize. A slow package must not hold up renewals or other bindings.
      this.pending = undefined;
      // Another session may outlive this grant. Retry once, before the next poll
      // can miss expiry, without extending the deadline on our own.
      if ((!alternate || request.early) && (shortened || this.needsEarlyRenewal())) {
        this.renewThroughAnotherMember(session.sessionId);
      }
      await Promise.all([...this.slots.values()].map(slot => this.load(slot, config, member)));
    } catch (error) {
      if (error instanceof RoomAccessDenied && !signal.aborted) this.revokeAccess();
      // Transport failures leave the independent expiry timer in force.
    } finally {
      if (this.pending === request) {
        this.pending = undefined;
        // A refusal may settle before close() can hand off the pending request.
        if (request.early || (!alternate && this.deadline > performance.now() && this.needsEarlyRenewal())) {
          this.renewThroughAnotherMember(session.sessionId);
        }
      }
    }
  }

  private async load(slot: Slot, config: Configuration, member: Member) {
    if (slot.active || slot.loading || !this.isLive(member)) return;
    const loading = slot.loading = new AbortController();
    try {
      const module = await config.load(slot.binding, loading.signal);
      if (loading.signal.aborted || !this.isLive(member) || performance.now() >= Math.min(config.deadline, this.deadline)) return;
      const lifetime = new AbortController();
      const instance = {
        scope: this.scope, binding: slot.binding, module, state: slot.state, signal: lifetime.signal,
        current: () => !lifetime.signal.aborted && performance.now() < this.deadline && this.hasOpenSocket()
      };
      slot.active = { lifetime, instance };
      try { this.start?.(instance); }
      catch { this.stop(slot); }
    } catch (error) {
      if (error instanceof RoomAccessDenied && !loading.signal.aborted && !member.socket.aborted) this.revokeAccess();
    } finally {
      if (slot.loading === loading) slot.loading = undefined;
    }
  }

  private reconcile({ snapshot, deadline }: Configuration) {
    const { revision, bindings } = snapshot;
    if (revision < this.revision) throw new Error("stale_plugin_configuration");
    const incoming = new Map<string, ServerBinding>();
    for (const binding of bindings) {
      const previous = this.slots.get(binding.bindingId)?.binding;
      // Restoring an old scene may expose a revoked generation alongside valid changes.
      if (binding.generation <= this.revision) {
        if (!previous) continue;
        if (!isDeepStrictEqual(previous, binding)) throw new Error("stale_plugin_configuration");
      }
      incoming.set(binding.bindingId, binding);
    }
    if (performance.now() >= this.deadline) this.suspend();
    for (const [id, slot] of this.slots) {
      if (incoming.get(id)?.generation === slot.binding.generation) continue;
      this.stop(slot);
      this.slots.delete(id);
    }
    for (const [id, binding] of incoming) {
      if (!this.slots.has(id)) this.slots.set(id, { binding, state: new Map() });
    }
    this.revision = revision;
    this.deadline = deadline;
    this.leaseExpiresAtMs = snapshot.leaseExpiresAtMs;
    const remaining = deadline - performance.now();
    this.renewAt = deadline - remaining / 2;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.suspend(), Math.ceil(remaining));
    this.expiry.unref();
  }
}

export function createRoomBindings(read: ReadConfiguration, start?: (binding: ActiveBinding) => void) {
  const rooms = new Map<string, RoomBindings>();
  const owners = new Map<string, { current?: RoomBindings }>();
  let closed = false;
  return {
    join(session: VerifiedRoomSessionV2, token: string, alive = () => true) {
      const { tenantId, roomId, roomInstance } = session;
      if (closed || !roomInstance) return;
      const key = JSON.stringify([tenantId, roomId, roomInstance]);
      // Removing the last socket can dispose a room awaiting its first snapshot.
      rooms.get(key)?.removeClosingMembers();
      const existing = rooms.get(key);
      if (existing) return existing.join(session, token, alive);
      const owner: { current?: RoomBindings } = owners.get(roomId) ?? {};
      owners.set(roomId, owner);
      const room = new RoomBindings({ tenantId, roomId, roomInstance }, read, owner, () => rooms.delete(key), start);
      rooms.set(key, room);
      return room.join(session, token, alive);
    },
    dispose() {
      closed = true;
      for (const room of rooms.values()) room.dispose();
      rooms.clear();
      owners.clear();
    }
  };
}

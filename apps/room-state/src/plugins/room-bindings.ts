import { isDeepStrictEqual } from "node:util";
import { identityPollIntervalMs } from "../identity-boundary.js";
import { latestVerifiedParticipantAuthority, latestVerifiedRoomSession, type VerifiedParticipantAuthority,
  type VerifiedRoomSessionV2 } from "../identity-v2-session.js";
import { ActionDenied, RoomAccessDenied, SessionDenied, type createConfigurationReader, type ServerBinding } from "./configuration.js";
import { BindingMemory } from "./binding-queue.js";

type ReadConfiguration = ReturnType<typeof createConfigurationReader>;
type Configuration = Awaited<ReturnType<ReadConfiguration>>;
type RenewalResult = "done" | "handoff";
type Scope = Pick<VerifiedRoomSessionV2, "tenantId" | "roomId" | "roomInstance">;

/** Queue, executor and subscriptions share one cancellation signal per active generation. */
export interface ActiveBinding {
  scope: Scope;
  binding: ServerBinding;
  module: Uint8Array;
  signal: AbortSignal;
  current(): boolean;
  openQueue: ReturnType<BindingMemory["attach"]>;
}

interface Slot {
  binding: ServerBinding;
  memory: BindingMemory;
  loading?: AbortController;
  active?: { lifetime: AbortController; instance: ActiveBinding };
}

export interface Member {
  readonly session: VerifiedRoomSessionV2;
  readonly authority: AbortSignal;
  readonly token: string;
  readonly socket: AbortSignal;
  alive(): boolean;
  close(): void;
}

class ParticipantAuthority {
  private current?: VerifiedParticipantAuthority & { isOwner?: true };
  private lifetime = new AbortController();
  sockets = 0;

  observe(incoming: VerifiedRoomSessionV2) {
    const previous = this.current;
    const latest = latestVerifiedParticipantAuthority(previous, incoming);
    const isOwner = latest.authorityRevision === incoming.authorityRevision ? incoming.isOwner : previous?.isOwner;
    this.current = { ...latest, isOwner };
    if (previous && (previous.authEpoch !== latest.authEpoch || previous.authorityRevision !== latest.authorityRevision
      || previous.isOwner !== isOwner || previous.roomAdministratorAssignmentId !== latest.roomAdministratorAssignmentId)) {
      const old = this.lifetime;
      this.lifetime = new AbortController();
      old.abort();
    }
  }

  // Keep the socket's proof and expiry. A new login or administrator assignment cannot renew that proof.
  session(proof: VerifiedRoomSessionV2) {
    const current = this.current!;
    if (proof.authEpoch !== current.authEpoch) return proof;
    return { ...proof, ...current, roomAdministratorAssignmentId: current.roomAdministratorAssignmentId };
  }

  signal(proof: VerifiedRoomSessionV2, expiry: AbortSignal) {
    const current = this.current!;
    if (proof.authEpoch !== current.authEpoch || (proof.roomAdministratorAdmission
      && proof.roomAdministratorAssignmentId !== current.roomAdministratorAssignmentId)) return AbortSignal.abort();
    return AbortSignal.any([this.lifetime.signal, expiry]);
  }
}

class RoomBindings {
  private configuration?: Configuration;
  private revision = -1;
  private readonly slots = new Map<string, Slot>();
  private readonly detached = new Map<string, BindingMemory>();
  private deadline = 0;
  private leaseExpiresAtMs = 0;
  private expiry?: NodeJS.Timeout;
  private pending?: { controller: AbortController; socket: AbortSignal; early: boolean; ready: Promise<RenewalResult> };
  private renewAt = 0;
  private readonly members = new Set<Member>();
  private readonly participants = new Map<string, ParticipantAuthority>();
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
    this.configuration = undefined;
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
    this.participants.clear();
    this.pending?.controller.abort();
    this.suspend();
    this.slots.clear();
    this.detached.clear();
  }

  observe(session: VerifiedRoomSessionV2) {
    this.participants.get(session.participantId)?.observe(session);
  }

  join(session: VerifiedRoomSessionV2, token: string, alive: () => boolean) {
    const { participantId } = session;
    const participant = this.participants.get(participantId) ?? new ParticipantAuthority();
    participant.observe(session);
    participant.sockets++;
    this.participants.set(participantId, participant);
    const socket = new AbortController();
    const close = () => {
      if (socket.signal.aborted) return;
      socket.abort();
      this.members.delete(member);
      participant.sockets--;
      if (!participant.sockets) this.participants.delete(participantId);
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
    let expiry = new AbortController();
    const member: Member = {
      get session() { return participant.session(session); },
      get authority() { return participant.signal(session, expiry.signal); },
      token, socket: socket.signal, alive, close
    };
    const updateSession = (incoming: VerifiedRoomSessionV2) => {
      if (socket.signal.aborted || this.disposed) return;
      const next = latestVerifiedRoomSession(session, incoming);
      participant.observe(next);
      const changed = next.expiresAtSeconds !== session.expiresAtSeconds;
      session = next;
      if (changed) {
        const previous = expiry;
        expiry = new AbortController();
        previous.abort();
      }
    };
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
    const resolve = (bindingId: string, generation: number) => {
      const active = this.slots.get(bindingId)?.active?.instance;
      if (active?.binding.generation === generation && active.current() && this.isLive(member)
        && this.configuration && performance.now() < this.configuration.sessionDeadline(member.session)) return active;
    };
    return { member, updateSession, resolve, refresh: () => {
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
    let finish!: (result: RenewalResult) => void;
    const ready = new Promise<RenewalResult>(resolve => { finish = resolve; });
    const request = this.pending = { controller: new AbortController(), socket, early: false, ready };
    // Concurrent admissions share the retry interval after a failed API call.
    this.renewAt = performance.now() + identityPollIntervalMs;
    const signal = AbortSignal.any([socket, request.controller.signal]);
    const handoff = () => finish("handoff");
    signal.addEventListener("abort", handoff, { once: true });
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
      finish("done");
      // Another session may outlive this grant. Retry once, before the next poll
      // can miss expiry, without extending the deadline on our own.
      if ((!alternate || request.early) && (shortened || this.needsEarlyRenewal())) {
        this.renewThroughAnotherMember(session.sessionId);
      }
      await Promise.all([...this.slots.values()].map(slot => this.load(slot, config, member)));
    } catch (error) {
      if (error instanceof SessionDenied) handoff();
      if (error instanceof RoomAccessDenied && !signal.aborted) this.revokeAccess();
      // Transport failures leave the independent expiry timer in force.
    } finally {
      signal.removeEventListener("abort", handoff);
      finish("done");
      if (this.pending === request) {
        this.pending = undefined;
        // A refusal may settle before close() can hand off the pending request.
        if (request.early || (!alternate && this.deadline > performance.now() && this.needsEarlyRenewal())) {
          this.renewThroughAnotherMember(session.sessionId);
        }
      }
    }
  }

  private async renewExternalRead(actor: Pick<Member, "session" | "token">, revision: number,
    signal: AbortSignal, current: () => boolean) {
    // A renewal already in flight may have captured the library before the edit.
    if (this.revision === revision && this.pending) await this.pending.ready;
    if (this.revision !== revision) return true;
    const reader = [...this.members].find(candidate => candidate === actor);
    if (!reader) return false;
    // Follow a lost session's replacement or take over with this reader.
    // Limit the chain even if more sockets join during the handoff.
    for (let remaining = this.members.size; remaining > 0; remaining--) {
      if (signal.aborted || !current()) return false;
      if (!this.pending) void this.refresh(reader, true);
      const request = this.pending;
      if (!request) return false;
      const outcome = await request.ready;
      if (this.revision !== revision) return true;
      if (outcome !== "handoff" || request.socket === reader.socket) return false;
    }
    return false;
  }

  private async load(slot: Slot, config: Configuration, member: Member) {
    if (slot.active || slot.loading || !this.isLive(member)) return;
    const loading = slot.loading = new AbortController();
    try {
      const module = slot.binding.roomSha256 ? await config.load(slot.binding, loading.signal) : new Uint8Array();
      if (loading.signal.aborted || !this.isLive(member) || performance.now() >= Math.min(config.deadline, this.deadline)) return;
      const lifetime = new AbortController();
      const { bindingId, generation } = slot.binding;
      const current = () => !lifetime.signal.aborted && this.slots.get(bindingId) === slot
        && slot.binding.generation === generation && performance.now() < this.deadline && this.hasOpenSocket();
      const instance: ActiveBinding = {
        scope: this.scope, binding: slot.binding, module, signal: lifetime.signal,
        current,
        openQueue: slot.memory.attach({
          ...this.scope, roomInstance: this.scope.roomInstance!, binding: slot.binding, module,
          signal: lifetime.signal, current,
          member: member => this.members.has(member) && this.isLive(member)
            && !!this.configuration && performance.now() < this.configuration.sessionDeadline(member.session),
          authorize: async (member, action, signal, receive, write) => {
            // Only external reads are repeatable. A library edit can invalidate
            // the request revision without replacing this generation.
            const external = !slot.binding.roomSha256 && action.kind === "subscribe";
            for (let attempt = 0; attempt < 2; attempt++) {
              const grant = this.configuration;
              if (!grant || !current() || signal.aborted) {
                if (write) receive?.({ status: "denied" });
                return 0;
              }
              try {
                const until = await grant.authorize(slot.binding, member.session, member.token, action, signal, receive, write);
                if (!until || this.revision === grant.snapshot.revision) return until;
              } catch (error) {
                if (write && (error instanceof ActionDenied || (error instanceof RoomAccessDenied && !error.deliveryUnknown))) {
                  receive?.({ status: "denied" });
                }
                if (error instanceof RoomAccessDenied && !signal.aborted) this.revokeAccess();
                if (!(error instanceof ActionDenied)) {
                  if (receive && !signal.aborted) throw error;
                  return 0;
                }
              }
              if (!external || attempt || signal.aborted || !current()) return 0;
              if (!await this.renewExternalRead(member, grant.snapshot.revision, signal, current)) return 0;
            }
            return 0;
          }
        })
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

  private reconcile(config: Configuration) {
    const { snapshot, deadline } = config;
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
    if (performance.now() >= this.deadline || !isDeepStrictEqual(this.configuration?.snapshot.handler, snapshot.handler)) {
      this.suspend();
    }
    this.configuration = config;
    const installed = new Set(snapshot.installedBindingIds);
    for (const id of this.detached.keys()) {
      if (!installed.has(id)) this.detached.delete(id);
    }
    for (const [id, slot] of this.slots) {
      if (incoming.get(id)?.generation === slot.binding.generation) continue;
      this.stop(slot);
      const next = incoming.get(id);
      if (next) {
        slot.memory.replace(slot.binding.generation, this.revision, next.generation);
        this.slots.set(id, { binding: next, memory: slot.memory });
      } else {
        if (installed.has(id)) {
          slot.memory.detach(slot.binding.generation);
          this.detached.set(id, slot.memory);
        }
        this.slots.delete(id);
      }
    }
    for (const [id, binding] of incoming) {
      if (this.slots.has(id)) continue;
      this.slots.set(id, { binding, memory: this.detached.get(id) ?? new BindingMemory() });
      this.detached.delete(id);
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
  const roomKey = ({ tenantId, roomId, roomInstance }: Scope) => JSON.stringify([tenantId, roomId, roomInstance]);
  return {
    observe(session: VerifiedRoomSessionV2) {
      rooms.get(roomKey(session))?.observe(session);
    },
    join(session: VerifiedRoomSessionV2, token: string, alive = () => true) {
      const { tenantId, roomId, roomInstance } = session;
      if (closed || !roomInstance) return;
      const key = roomKey(session);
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

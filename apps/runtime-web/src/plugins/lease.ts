import { ROOM_PLUGIN_LIMITS, type RoomPluginCapability } from "@vrata/room-plugin-sdk";
import type { RoomPluginRuntimeBinding, RoomPluginRuntimeSnapshot } from "./runtime-dto.js";
import type { RoomPluginTokenProof } from "./token-bound.js";

type Identity = Pick<RoomPluginRuntimeBinding, "bindingId" | "generation" | "bindingRevision" | "artifactSha256">;
export interface RoomPluginLeaseRequest {
  readonly epoch: number; readonly startedAtMs: number; readonly tokenDeadlineMs: number;
}
export interface RoomPluginEffectPermit extends Identity {
  readonly epoch: number; readonly leaseGeneration: number; readonly snapshotRevision: number; readonly deadlineMs: number;
}
const same = (left: Identity, right: Identity) => left.bindingId === right.bindingId && left.generation === right.generation
  && left.bindingRevision === right.bindingRevision && left.artifactSha256 === right.artifactSha256;
const contentKey = (binding: RoomPluginRuntimeBinding) => JSON.stringify([binding.packageId, binding.pluginId, binding.version,
  binding.client?.clientPartSha256, binding.client?.clientSha256, binding.client?.ui, binding.client?.scene, binding.client?.publicInputs,
  binding.client?.externalReadOnly,
  [...binding.approvedCapabilities].sort(), Object.keys(binding.config).sort().map(key => [key, binding.config[key]])]);

/** Native authority fence. Inputs are already parsed/authenticated DTOs, never VM
 * metadata. Timer delivery is not the authority check: every effect checks time. */
export class RoomPluginBindingLease {
  private epoch = 0;
  private revision = -1;
  private v2Revision = -1;
  private deadlineMs = 0;
  private clientDeadlineMs = 0;
  private clientLeaseGeneration = 0;
  private leaseGeneration = 0;
  private lastRequestStartedAtMs = -Infinity;
  private bindings = new Map<string, Identity>();
  private contents = new Map<string, { identity: RoomPluginRuntimeBinding; key: string; motion: Map<string, string> }>();
  private readonly withdrawn = new Map<string, number>();
  private readonly requests = new WeakSet<RoomPluginLeaseRequest>();
  private readonly permits = new WeakMap<RoomPluginEffectPermit, Identity>();
  constructor(private readonly clock: () => number = () => performance.now()) {}

  beginRequest(proof: RoomPluginTokenProof): RoomPluginLeaseRequest | null {
    const now = this.clock(); this.expire(now);
    if (!Number.isFinite(now) || now < 0 || !proof.token.length || !Number.isFinite(proof.deadlineMs) || now >= proof.deadlineMs) return null;
    const request = Object.freeze({ epoch: this.epoch, startedAtMs: now, tokenDeadlineMs: proof.deadlineMs });
    this.requests.add(request); return request;
  }

  accept(request: RoomPluginLeaseRequest, snapshot: RoomPluginRuntimeSnapshot): false | {
    continuous: boolean; bindings: readonly RoomPluginRuntimeBinding[]; changedGrants: ReadonlySet<string>;
  } {
    if (!this.requests.delete(request)) return false;
    const now = this.clock(); this.expire(now);
    const continuous = this.clientDeadlineMs > now;
    // A withdrawn generation cannot renew authority or constrain an independent binding's deadline.
    const bindings = snapshot.bindings.filter(binding => {
      const withdrawn = this.withdrawn.get(binding.bindingId);
      return withdrawn === undefined || (binding.generation > withdrawn && binding.bindingRevision > this.v2Revision);
    });
    const deadline = Math.min(request.startedAtMs + ROOM_PLUGIN_LIMITS.bindingLeaseMs, request.tokenDeadlineMs);
    // Charge the whole round trip. Missing server time denies only the v2 client.
    const serverTime = snapshot.serverTimeUpperMs;
    const clientDeadline = serverTime !== undefined && Number.isSafeInteger(serverTime) && serverTime > 0
      ? Math.min(deadline, request.startedAtMs + (snapshot.leaseExpiresAtMs - serverTime)) : 0;
    if (request.epoch !== this.epoch || !Number.isFinite(deadline) || !Number.isFinite(now) || now < 0 || !Number.isFinite(request.startedAtMs)
      || request.startedAtMs < 0 || !Number.isFinite(request.tokenDeadlineMs) || now < request.startedAtMs || now >= deadline
      || snapshot.revision < this.revision || snapshot.revision === this.revision && request.startedAtMs < this.lastRequestStartedAtMs) return false;
    const changedGrants = new Set<string>();
    const contents = new Map(bindings.map(binding => [binding.bindingId,
      { identity: binding, key: contentKey(binding), motion: new Map<string, string>() }]));
    for (const [id, value] of contents) {
      const previous = this.contents.get(id);
      // Remember both sides of assignments even while a channel is hidden by a role change.
      if (previous?.identity.generation === value.identity.generation) value.motion = new Map(previous.motion);
      for (const ref of value.identity.client?.shared ?? []) {
        const target = value.motion.get(ref.name);
        if (target === ref.motion) continue;
        if (target !== undefined || !ref.motion || [...value.motion.values()].includes(ref.motion)
          || !value.identity.client?.scene?.resources.some(item => item.capability === "motion.bind" && item.logicalName === ref.motion)) {
          this.invalidate(); return false;
        }
        value.motion.set(ref.name, ref.motion);
      }
      if (!previous) continue;
      const changed = !same(previous.identity, value.identity);
      if (!changed && JSON.stringify(previous.identity.client?.shared) !== JSON.stringify(value.identity.client?.shared))
        changedGrants.add(id);
      if ((!changed && previous.key !== value.key) || (changed && (value.identity.client || previous.identity.client)
        && (value.identity.generation <= previous.identity.generation
          || value.identity.bindingRevision <= (previous.identity.client ? this.v2Revision : this.revision)))) {
        this.invalidate(); return false;
      }
    }
    // Only an accepted v2 list can withdraw a client. Legacy lists omit v2
    // entirely; expiry and reconnect also leave the last identity intact.
    for (const id of contents.keys()) this.withdrawn.delete(id);
    for (const [id, previous] of this.contents) {
      if (!previous.identity.client || contents.has(id)) continue;
      if (snapshot.schemaVersion === 2) this.withdrawn.set(id, previous.identity.generation);
      else contents.set(id, previous);
    }
    this.revision = snapshot.revision;
    if (snapshot.schemaVersion === 2) this.v2Revision = snapshot.revision;
    this.lastRequestStartedAtMs = request.startedAtMs;
    if (!continuous) this.clientLeaseGeneration++;
    this.clientDeadlineMs = clientDeadline > now && bindings.some(binding => binding.client) ? clientDeadline : 0;
    this.deadlineMs = bindings.length && bindings.every(binding => binding.client) ? this.clientDeadlineMs : deadline;
    this.contents = contents;
    const active = this.clientDeadlineMs ? bindings : bindings.filter(binding => !binding.client);
    // Keep permit identity only for uninterrupted grants, even across a revoke/grant cycle.
    this.bindings = new Map(active.map(binding => {
      const previous = this.bindings.get(binding.bindingId);
      const identity = previous && same(previous, binding) && !changedGrants.has(binding.bindingId) ? previous
        : Object.freeze({ bindingId: binding.bindingId, generation: binding.generation,
          bindingRevision: binding.bindingRevision, artifactSha256: binding.artifactSha256 });
      return [binding.bindingId, identity];
    }));
    return { continuous, bindings, changedGrants };
  }

  permit(identity: Identity): RoomPluginEffectPermit | null {
    const now = this.clock(); this.expire(now);
    const current = this.bindings.get(identity.bindingId);
    const client = this.contents.get(identity.bindingId)?.identity.client;
    const deadlineMs = client ? this.clientDeadlineMs : this.deadlineMs;
    if (!current || !same(current, identity) || now >= deadlineMs) return null;
    const leaseGeneration = client ? this.clientLeaseGeneration : this.leaseGeneration;
    const permit = Object.freeze({ ...current, epoch: this.epoch, leaseGeneration, snapshotRevision: this.revision, deadlineMs });
    this.permits.set(permit, current); return permit;
  }

  authorize(binding: RoomPluginRuntimeBinding, capability: RoomPluginCapability | "view.ui" | "view.series" | "data.public.read" | "input.ui" | "view.scene" | "input.scene" | "shared.snapshot.read" | "shared.command.send"): RoomPluginEffectPermit | null {
    const known = this.contents.get(binding.bindingId);
    const granted = capability === "shared.snapshot.read" ? !!binding.client?.shared?.length
      : capability === "shared.command.send" ? binding.client?.shared?.some(ref => ref.commands.length)
      : capability === "data.public.read" ? !!binding.client?.publicInputs?.length
      : capability === "view.series" || capability === "view.ui" || capability === "input.ui"
      ? binding.client?.ui?.includes(capability)
      : capability === "view.scene" || capability === "input.scene"
        ? binding.client?.scene?.resources.some(ref => ref.capability === capability)
        : binding.approvedCapabilities.includes(capability);
    return known && same(known.identity, binding) && known.key === contentKey(binding) && granted
      && JSON.stringify(known.identity.client?.shared) === JSON.stringify(binding.client?.shared)
      ? this.permit(binding) : null;
  }

  isCurrent(permit: RoomPluginEffectPermit): boolean {
    if (!this.permits.has(permit)) return false;
    const now = this.clock(); this.expire(now);
    const current = this.bindings.get(permit.bindingId);
    const client = this.contents.get(permit.bindingId)?.identity.client;
    const valid = Boolean(current && this.permits.get(permit) === current && permit.epoch === this.epoch
      && permit.leaseGeneration === (client ? this.clientLeaseGeneration : this.leaseGeneration)
      && permit.snapshotRevision === this.revision && Number.isFinite(now) && now >= 0 && now < permit.deadlineMs
      && now < (client ? this.clientDeadlineMs : this.deadlineMs));
    if (!valid) this.permits.delete(permit);
    return valid;
  }

  /** Revoke existing permits while keeping the pending snapshot ticket and its original deadline. */
  suspend(): void {
    this.leaseGeneration++; this.clientLeaseGeneration++;
    this.deadlineMs = this.clientDeadlineMs = 0; this.bindings.clear();
  }
  invalidate(): void { this.epoch++; this.suspend(); }
  resetSession(): void {
    this.invalidate(); this.contents.clear(); this.withdrawn.clear();
    this.revision = this.v2Revision = -1; this.lastRequestStartedAtMs = -Infinity;
  }
  diagnostics() {
    const now = this.clock(); this.expire(now);
    return { epoch: this.epoch, revision: this.revision < 0 ? null : this.revision,
      clientRemainingMs: Number.isFinite(now) && now >= 0 ? Math.max(0, this.clientDeadlineMs - now) : 0,
      activeBindings: this.bindings.size, remainingMs: Number.isFinite(now) && now >= 0 ? Math.max(0, this.deadlineMs - now) : 0 };
  }
  private expire(now: number): void {
    if (!Number.isFinite(now) || now < 0 || now >= this.deadlineMs) {
      if (this.deadlineMs) this.leaseGeneration++;
      this.deadlineMs = this.clientDeadlineMs = 0; this.bindings.clear();
    } else if (this.clientDeadlineMs && now >= this.clientDeadlineMs) {
      for (const id of this.bindings.keys()) if (this.contents.get(id)?.identity.client) this.bindings.delete(id);
      this.clientDeadlineMs = 0;
    }
  }
}

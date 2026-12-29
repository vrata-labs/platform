import { validateRoomPluginConfig, type RoomPluginArtifact, type RoomPluginV2ClientArtifact, type RoomPluginCapability, type RoomPluginConfig, type RoomPluginEvent,
  type RoomPluginResponse, type RoomPluginRoomSnapshot } from "@vrata/room-plugin-sdk";
import type { IdentityRequirementReason } from "@vrata/shared-types";
import { createRoomPluginHttp, RoomPluginHttpError, ROOM_PLUGIN_SNAPSHOT_TIMEOUT_MS } from "./http.js";
import { verifyRoomPluginArtifact, type VerifiedRoomPluginArtifact } from "./artifact-verify.js";
import type { SandboxEvent, PublicEvent, LocalAccess, ScenePick, UiAction, SharedEvent } from "./ui-protocol.js";
import { sharedClient, type SharedMemory } from "./shared-client.js";
import { MotionPlayback } from "./motion-playback.js";
import type { PluginSocket } from "../room-state-client.js";
import { publicFeed } from "./public-feed.js";
import type { PluginSceneAdapter } from "./scene-adapter.js";
import type { createPluginUiView } from "./ui-view.js";
import { RoomPluginBindingLease } from "./lease.js";
import { createRoomPluginBroker, type RoomPluginSeatingPort } from "./broker.js";
import { RoomPluginRuntimeError, type RoomPluginRuntimeFailure } from "./runtime-errors.js";
import { SandboxError, type SandboxFailure, type SandboxHostPhase, type SandboxStartupTiming } from "./limits.js";
import type { RoomPluginRuntimeBinding } from "./runtime-dto.js";
import type { RoomPluginTokenProof } from "./token-bound.js";
import type { RoomPluginStatusRow } from "./status-view.js";
import type { SessionControlPollerTimers } from "../session-control-poller.js";
import type { SnapshotWindow } from "./kernel-protocol.js";

export interface RoomPluginInstance {
  readonly state: string; readonly busy: boolean; readonly failure?: SandboxFailure;
  readonly startupTiming?: SandboxStartupTiming;
  event(event: SandboxEvent, canDeliver?: () => boolean, window?: SnapshotWindow): Promise<unknown>; dispose(): Promise<unknown>; terminate(): void;
}
/** Platform seating facts for plugins; absent in runtimes without the adapter. */
export interface RoomPluginSeatingHost {
  /** The room-state server correlates claims; otherwise seating capabilities stay denied. */
  supported(): boolean;
  /** Authenticated room, scene anchors, spawn and the first authoritative occupancy are all in place. */
  ready(): boolean;
  /** Called right before room.ready reaches a seating-capable instance: the arrival window may start. */
  activate(): void;
  snapshot(owner: string, seating: boolean): RoomPluginRoomSnapshot;
  port(owner: string): RoomPluginSeatingPort;
  retire(owner: string): void;
}
export interface RoomPluginCoreContext {
  active: boolean; ready: boolean; online: boolean; visible: boolean;
  connection: "connected" | "reconnecting" | "disconnected";
}
interface RefreshRequest {
  epoch: number; abort: AbortController; startedAtMs: number;
  routeProbe?: Promise<boolean>;
}
interface Entry {
  sharedMemory?: SharedMemory;
  admittedToken?: string;
  discardPendingScene?: () => void;
  motionAges?: RoomPluginStatusRow["motionAges"];
  binding: RoomPluginRuntimeBinding; key: string; generation: number; ordinal: number;
  state: RoomPluginStatusRow["state"]; name: string | null; text: string;
  abort: AbortController; instance?: RoomPluginInstance; starting: boolean; starts: number[];
  connection?: RoomPluginCoreContext["connection"];
  readySent?: boolean;
  sentSeating?: string;
  pendingSeating?: "changed" | "forced";
  /** This preparation outlived its lease while a renewal was in flight, so its guest may have seen a lease denial. */
  leaseGap?: boolean;
}
const seatingCapable = (binding: RoomPluginRuntimeBinding) => binding.approvedCapabilities.some(capability => capability.startsWith("seating."));
const ownerOf = (entry: Entry) => `${entry.binding.bindingId}:${entry.generation}`;
const key = (binding: RoomPluginRuntimeBinding) => JSON.stringify([binding.bindingId, binding.generation, binding.bindingRevision, binding.artifactSha256]);
function hasResetReceipt(result: unknown): result is { deliveredResets: number } {
  return !!result && typeof result === "object" && "deliveredResets" in result && typeof result.deliveredResets === "number";
}

function acknowledgeResets(entry: Entry, result: unknown) {
  if (!hasResetReceipt(result)) return;
  entry.binding.client?.shared?.forEach(({ name }, index) => {
    const state = entry.sharedMemory?.get(name);
    if (state && (result.deliveredResets & (1 << index))) state.resetPending = false;
  });
}

type Failure = RoomPluginRuntimeFailure | SandboxFailure;
type StopReason = "session-stop" | "controller-restart" | "inactive-context" | "unsupported-protocol" | "framework-failure";
type PauseReason = "availability-changed" | "lease-expired" | "refresh-unavailable" | "snapshot-rejected" | "refresh-failed" | "route-probe";
type RetirementReason = StopReason | PauseReason | "binding-removed" | "binding-replaced" | "instance-closed"
  | "start-budget" | "start-failed" | "connection-event-failed" | "seating-event-failed" | "ui-event-failed" | "scene-event-failed" | "public-event-failed" | "shared-event-failed";

/** Native room owner. No await from this controller belongs in room boot, a
 * frame, or a room-state callback. Only its bounded status broker commits effects. */
export class RoomPluginController {
  private readonly lease: RoomPluginBindingLease;
  private readonly http: ReturnType<typeof createRoomPluginHttp>;
  private readonly timers: SessionControlPollerTimers;
  private readonly clock: () => number;
  private entries = new Map<string, Entry>();
  private readonly hiddenClients = new Map<string, Pick<Entry, "key" | "starts" | "sharedMemory">>();
  private unavailable: readonly string[] = [];
  private cache = new Map<string, RoomPluginArtifact>();
  private epoch = 0;
  private active = false;
  private timer: unknown;
  private expiryTimer: unknown;
  private request?: RefreshRequest;
  private nextRefreshAtMs = 0;
  private hintNotBeforeMs = -Infinity;
  private denial: { token: string } | null = null;
  private state: "off" | "unsupported" | "empty" | "running" | "suspended" | "failed" = "off";
  private lastFailure: Failure | null = null;
  private lastHostPhase: SandboxHostPhase | null = null;
  private lastInstanceFailure: Failure | null = null;
  private startupTiming: SandboxStartupTiming | null = null;
  private hostFailed = false;
  private renderFailed = false;
  private frameworkFailed = false;
  private failedEntries = new Map<string, { key: string; code: Failure }>();
  private seatingTimer: unknown;
  private seatingForced = false;
  private nextEntryOrdinal = 0;
  private readonly retirements: Array<{ atMs: number; reason: RetirementReason; ordinal: number; generation: number;
    bindingGeneration: number; bindingRevision: number; state: Entry["state"]; instanceState: string | null; busy: boolean;
    starting: boolean; fetchPending: boolean; leaseValid: boolean; remainingLeaseMs: number; failure: Failure | null }> = [];
  private readonly readyDeliveries: Array<{ sentAtMs: number; completedAtMs: number | null; failedAtMs: number | null; seating: boolean; arrivalAllowed: boolean }> = [];
  // The trusted QuickJS module can miss its load deadline on a busy device; it gets one more
  // attempt (reusing the running compile) before plugins are stopped for this page.
  private wasmLoadRetries = 0;

  constructor(private readonly input: {
    apiBaseUrl: string; roomId: string;
    pluginSocket?: () => PluginSocket | undefined;
    context(): RoomPluginCoreContext;
    proof(): RoomPluginTokenProof | null;
    start(source: string, config: RoomPluginConfig, approved: readonly RoomPluginCapability[],
      dispatch: ReturnType<typeof createRoomPluginBroker>, signal: AbortSignal, sdkApiVersion: 1 | 2,
      startDeadline?: () => number | undefined, ui?: boolean, access?: LocalAccess): Promise<RoomPluginInstance>;
    scene?: () => PluginSceneAdapter | undefined;
    createUi?: (title: string, signal: AbortSignal, send: (action: UiAction) => Promise<boolean>) => ReturnType<typeof createPluginUiView>;
    render(rows: readonly RoomPluginStatusRow[]): void;
    identityRequired?(reason: IdentityRequirementReason): void;
    seating?: RoomPluginSeatingHost;
    sceneEffects?: {
      set(owner: string, id: string, enabled: boolean, live: () => boolean): boolean;
      retire(owner: string): void;
    };
    clock?: () => number; timers?: SessionControlPollerTimers;
    http?: ReturnType<typeof createRoomPluginHttp>;
  }) {
    this.clock = input.clock ?? (() => performance.now());
    this.lease = new RoomPluginBindingLease(this.clock);
    this.http = input.http ?? createRoomPluginHttp(input);
    this.timers = input.timers ?? { schedule: (callback, ms) => setTimeout(callback, ms), cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  }

  start(protocol: 2 | null): void {
    this.stop("controller-restart");
    if (protocol !== 2) { this.state = "unsupported"; return; }
    if (this.frameworkFailed || this.renderFailed) { this.state = "failed"; return; }
    this.active = true; this.state = "empty"; this.kick();
  }
  stop(reason: StopReason = "session-stop"): void {
    this.active = false; this.epoch++; this.request?.abort.abort(); this.request = undefined;
    if (this.timer !== undefined) this.timers.cancel(this.timer);
    if (this.expiryTimer !== undefined) this.timers.cancel(this.expiryTimer);
    if (this.seatingTimer !== undefined) this.timers.cancel(this.seatingTimer);
    this.timer = this.expiryTimer = this.seatingTimer = undefined; this.seatingForced = false; this.lease.resetSession();
    for (const entry of this.entries.values()) this.retire(entry, reason);
    this.entries.clear(); this.hiddenClients.clear(); this.unavailable = []; this.cache.clear(); this.denial = null; this.state = "off"; this.render();
  }
  availabilityChanged(): void {
    if (!this.active) return;
    try {
      const context = this.input.context();
      if (!context.active) { this.stop("inactive-context"); return; }
      this.epoch++; this.request?.abort.abort(); this.request = undefined; this.lease.invalidate(); this.pauseEntries("availability-changed");
      this.state = "suspended"; this.render(); this.kick();
    } catch { this.failFramework("host-unavailable"); }
  }
  connectionChanged(): void {
    if (!this.active) return;
    try {
      const connected = this.input.context().connection === "connected";
      let refresh = Boolean(this.request);
      for (const entry of this.entries.values()) {
        if (entry.binding.client) {
          refresh = true;
          if (!connected) this.suspendClient(entry, "availability-changed");
        } else this.notifyConnection(entry);
      }
      if (!refresh) return;
      const resumeProbe = Boolean(this.request?.routeProbe);
      this.epoch++; this.request?.abort.abort(); this.request = undefined;
      this.render(); this.kick(resumeProbe);
    } catch { this.failFramework("host-unavailable"); }
  }
  kick(resumeProbe = false): void {
    if (this.timer !== undefined) this.timers.cancel(this.timer); this.timer = undefined;
    if (this.active) void this.refresh(resumeProbe).catch(() => this.failFramework("host-unavailable"));
  }
  /** Occupancy, anchors or readiness changed. room.ready is sent once per instance; later
   * changes reach seating-capable instances as coalesced snapshots. A correlated
   * claim rejection forces delivery even when occupancy did not change. */
  seatingChanged(force = false): void {
    if (!this.active) return;
    this.seatingForced ||= force;
    if (this.seatingTimer !== undefined) return;
    this.seatingTimer = this.timers.schedule(() => {
      this.seatingTimer = undefined;
      const forced = this.seatingForced; this.seatingForced = false;
      try { for (const entry of this.entries.values()) this.notifySeating(entry, true, forced); }
      catch { this.failFramework("host-unavailable"); }
    }, 100);
  }
  /** Session-control change hint. It only brings the bounded refresh forward;
   * authority still comes from the runtime snapshot and its lease. */
  observeRevisionHint(value: unknown): void {
    if (!this.active || this.request || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
    const now = this.clock();
    if (value === this.lease.diagnostics().revision || now < this.hintNotBeforeMs) return;
    this.hintNotBeforeMs = now + 500; this.kick();
  }
  diagnostics() {
    return { state: this.state, revision: this.lease.diagnostics().revision, fetchPending: Boolean(this.request),
      instances: this.entries.size, running: [...this.entries.values()].filter(entry => entry.state === "running").length,
      failed: [...this.entries.values()].filter(entry => entry.state === "failed").length,
      remainingLeaseMs: this.lease.diagnostics().remainingMs, lastFailure: this.lastFailure, lastInstanceFailure: this.lastInstanceFailure,
      lastHostPhase: this.lastHostPhase, hostFailed: this.hostFailed, startupTiming: this.startupTiming,
      readyDeliveries: this.readyDeliveries.map(row => ({ ...row })), retirements: this.retirements.map(row => ({ ...row })) };
  }

  private available(): boolean {
    const context = this.input.context();
    return this.active && context.active && context.ready && context.online && context.visible && Boolean(this.input.proof());
  }
  private schedule(): void {
    if (!this.active || this.timer !== undefined) return;
    this.timer = this.timers.schedule(() => { this.timer = undefined; this.kick(); }, Math.max(0, this.nextRefreshAtMs - this.clock()));
  }
  private scheduleExpiry(fromTimer = false): void {
    if (this.expiryTimer !== undefined) this.timers.cancel(this.expiryTimer);
    this.expiryTimer = undefined;
    if (!this.active) return;
    const { remainingMs, clientRemainingMs } = this.lease.diagnostics();
    if (remainingMs > 0) {
      if (!clientRemainingMs) {
        for (const entry of this.entries.values()) if (entry.binding.client) this.suspendClient(entry, "lease-expired");
        if (fromTimer) this.render();
      }
      this.expiryTimer = this.timers.schedule(() => this.scheduleExpiry(true), clientRemainingMs || remainingMs);
      return;
    }
    // Only a timer can interrupt a pending renewal. During installation the answer is already here.
    const renewing = Boolean(fromTimer && this.request && this.clock() - this.request.startedAtMs < ROOM_PLUGIN_SNAPSHOT_TIMEOUT_MS);
    this.pauseEntries("lease-expired", renewing); this.state = "suspended";
    if (fromTimer) this.render();
  }

  private async refresh(resumeProbe: boolean): Promise<void> {
    if (!this.active || this.request) return;
    this.nextRefreshAtMs = this.clock() + 2000;
    try {
      const context = this.input.context();
      if (!context.active) { this.stop("inactive-context"); return; }
      const proof = this.input.proof();
      if (!context.online || !context.visible || !proof || proof.token === this.denial?.token) {
        this.lease.invalidate(); this.pauseEntries("refresh-unavailable"); this.state = "suspended"; this.render(); return;
      }
      const ticket = this.lease.beginRequest(proof); if (!ticket) return;
      const request: RefreshRequest = { epoch: this.epoch, abort: new AbortController(), startedAtMs: ticket.startedAtMs };
      this.request = request;
      let finishProbe: ((accepted: boolean) => void) | undefined;
      const deferCalls = () => {
        request.routeProbe ??= new Promise<boolean>(resolve => {
          finishProbe = resolve;
          request.abort.signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      };
      try {
        // Socket replacement cancels the old wait, but v1 stays suspended even
        // before the replacement request receives its first response headers.
        if (resumeProbe) deferCalls();
        const snapshot = await this.http.snapshot(proof, request.abort.signal, () => {
          if (this.request !== request || request.abort.signal.aborted || this.input.proof()?.token !== proof.token) return;
          // Revoke permits and stop v2 immediately, but wait for the route verdict before retiring v1.
          deferCalls();
          this.lease.suspend(); this.pauseEntries("route-probe", true); this.state = "suspended"; this.render();
        });
        if (!this.active || request.epoch !== this.epoch || request.abort.signal.aborted) return;
        if (this.input.proof()?.token !== proof.token) {
          this.lease.invalidate(); this.pauseEntries("refresh-unavailable"); this.state = "suspended"; this.render(); return;
        }
        const before = this.lease.diagnostics().epoch;
        const accepted = this.lease.accept(ticket, snapshot);
        if (!accepted) {
          if (this.lease.diagnostics().epoch !== before) this.failFramework("invalid-runtime-config");
          else { this.pauseEntries("snapshot-rejected"); this.state = "suspended"; this.render(); }
          return;
        }
        this.denial = null;
        this.unavailable = snapshot.unavailable ?? [];
        const next = new Map(accepted.bindings.map(binding => [binding.bindingId, binding]));
        for (const [id, entry] of this.entries) {
          const binding = next.get(id);
          if (entry.binding.client && !accepted.continuous) this.suspendClient(entry, "lease-expired");
          if (accepted.changedGrants.has(id)) this.suspendClient(entry, "availability-changed");
          if (entry.binding.client && !binding && snapshot.schemaVersion === 1)
            this.hiddenClients.set(id, { key: entry.key, starts: entry.starts, sharedMemory: entry.sharedMemory });
          if (!binding || key(binding) !== entry.key) { this.entries.delete(id); this.retire(entry, binding ? "binding-replaced" : "binding-removed"); }
        }
        for (const id of this.failedEntries.keys()) {
          if (!next.has(id) && (snapshot.schemaVersion === 2 || !this.hiddenClients.has(id))) this.failedEntries.delete(id);
        }
        for (const binding of accepted.bindings) {
          let entry = this.entries.get(binding.bindingId);
          if (!entry) {
            const failed = this.failedEntries.get(binding.bindingId);
            const previous = this.hiddenClients.get(binding.bindingId);
            const hidden = previous?.key === key(binding) ? previous : undefined;
            this.hiddenClients.delete(binding.bindingId);
            entry = { binding, key: key(binding), generation: 0, ordinal: ++this.nextEntryOrdinal, state: failed?.key === key(binding) || this.hostFailed ? "failed" : "loading",
              name: null, text: "", abort: new AbortController(), starting: false, starts: hidden?.starts ?? [], sharedMemory: hidden?.sharedMemory };
            if (failed && failed.key !== entry.key) this.failedEntries.delete(binding.bindingId);
            this.entries.set(binding.bindingId, entry);
          }
          entry.binding = binding;
          if (binding.client && entry.admittedToken !== proof.token) {
            // Renewal can finish between two frames, without draw observing the gap.
            if (entry.admittedToken !== undefined && binding.client.shared?.some(ref => ref.motion))
              this.suspendClient(entry, "availability-changed");
            else entry.discardPendingScene?.();
            entry.admittedToken = proof.token;
          }
          if (!this.available()) continue;
          if (binding.client && !this.lease.permit(binding)) { this.suspendClient(entry, "lease-expired"); continue; }
          if (binding.client && context.connection !== "connected") { this.suspendClient(entry, "availability-changed"); continue; }
          if (entry.state === "failed") continue;
          if (entry.instance && (entry.instance.state === "failed" || entry.instance.state === "disposed")) {
            this.failEntry(entry, entry.instance.failure ?? "instance_closed", "instance-closed"); continue;
          }
          if (entry.instance && entry.instance.state === "ready") {
            entry.state = "running"; this.notifyConnection(entry);
            if (entry.pendingSeating) {
              this.notifySeating(entry, true, entry.pendingSeating === "forced");
              entry.pendingSeating = undefined;
            }
          } else if (!entry.starting && !this.hostFailed) void this.startEntry(entry).catch(() => this.failEntry(entry!, "host-unavailable", "start-failed"));
        }
        if (snapshot.schemaVersion === 2) this.hiddenClients.clear();
        if (!this.hostFailed && [...this.entries.values()].every(entry => entry.state !== "failed")) this.lastFailure = null;
        this.state = this.entries.size ? "running" : "empty"; this.scheduleExpiry(); this.render();
        finishProbe?.(true);
      } catch (error) {
        if (!this.active || request.epoch !== this.epoch || request.abort.signal.aborted) return;
        if (error instanceof RoomPluginHttpError && this.handleAccessFailure(error, proof)) return;
        if (error instanceof RoomPluginRuntimeError && (error.code === "invalid-runtime-config" || error.code === "unsupported-version")) {
          this.failFramework(error.code); return;
        }
        if (error instanceof RoomPluginHttpError && error.disposition === "unavailable" && this.input.proof()?.token === proof.token
          && this.lease.diagnostics().remainingMs > 0) {
          // A missed refresh never renews authority, but it also is not proof of
          // revocation. Existing permits still expire at their original deadline.
          this.lastFailure = "network-unavailable"; return;
        }
        this.lease.invalidate(); this.pauseEntries("refresh-failed"); this.state = "suspended"; this.lastFailure = "network-unavailable"; this.render();
      } finally {
        request.abort.abort(); if (this.request === request) this.request = undefined;
      }
    } finally { this.schedule(); }
  }

  private handleAccessFailure(error: RoomPluginHttpError, proof: RoomPluginTokenProof): boolean {
    if (this.input.proof()?.token !== proof.token) return false;
    if (error.disposition === "unsupported") {
      this.stop("unsupported-protocol"); this.state = "unsupported"; return true;
    }
    if (error.disposition !== "denied" && error.disposition !== "blocked") return false;
    // A concurrent renewal must not reinstall authority after a content denial.
    this.epoch++; this.request?.abort.abort(); this.request = undefined;
    // The denial survives visibility/socket changes. stop() and a fresh grant retire it.
    const denial = error.disposition === "denied" ? { token: proof.token } : null;
    if (denial) this.denial = denial;
    this.lease.invalidate(); this.pauseEntries("refresh-failed"); this.state = "suspended"; this.lastFailure = "network-unavailable"; this.render();
    if (denial && error.denialReason) {
      void Promise.resolve(error.denialReason).then(reason => {
        if (!reason || !this.active || this.denial !== denial || this.input.proof()?.token !== denial.token) return;
        if (reason === "unsupported") {
          this.stop("unsupported-protocol"); this.state = "unsupported";
        } else if (reason === "blocked" || reason === "changed") {
          this.denial = null; // Only the next snapshot can restore access.
        } else this.input.identityRequired?.(reason);
      }).catch(() => { /* Core gate owns its own failure recovery. */ });
    }
    return true;
  }

  private async startEntry(entry: Entry): Promise<void> {
    const now = this.clock(); entry.starts = entry.starts.filter(time => now - time < 600_000);
    if (entry.starts.length >= 3) {
      // v2 must restart even after a normal tab switch. Retry on refresh once the budget recovers.
      if (entry.binding.client) this.suspendClient(entry, "start-budget");
      else this.failEntry(entry, "host-unavailable", "start-budget");
      return;
    }
    entry.starts.push(now); entry.starting = true; entry.state = "loading"; entry.abort = new AbortController();
    const generation = ++entry.generation, signal = entry.abort.signal;
    entry.connection = undefined; entry.readySent = false; entry.leaseGap = false; entry.pendingSeating = undefined;
    const current = () => this.active && this.entries.get(entry.binding.bindingId) === entry && entry.generation === generation && !signal.aborted;
    const proof = this.input.proof();
    try {
      const { binding } = entry;
      if (!proof) throw new RoomPluginRuntimeError("lease-expired");
      const startDeadline = () => {
        if (!current() || !this.available()) return;
        if (binding.client && (this.input.context().connection !== "connected" || this.input.proof()?.token !== proof.token
          || this.clock() >= proof.deadlineMs)) return;
        const permit = this.lease.permit(binding);
        if (permit) return binding.client ? Math.min(permit.deadlineMs, proof.deadlineMs) : permit.deadlineMs;
      };
      let artifact: RoomPluginArtifact | RoomPluginV2ClientArtifact | undefined = binding.client ? undefined : this.cache.get(binding.artifactSha256);
      let config: RoomPluginConfig;
      let selection: VerifiedRoomPluginArtifact["selection"];
      if (artifact) {
        const { manifest } = artifact;
        if (artifact.manifest.id !== entry.binding.pluginId || artifact.manifest.version !== entry.binding.version
          || entry.binding.approvedCapabilities.some(capability => !manifest.requestedCapabilities.includes(capability))) throw new RoomPluginRuntimeError("invalid-artifact");
        try { config = validateRoomPluginConfig(artifact.manifest.configSchema, entry.binding.config); }
        catch { throw new RoomPluginRuntimeError("invalid-artifact"); }
      } else {
        const bytes = await this.http.content(binding, proof, signal);
        if (!current() || (binding.client && startDeadline() === undefined)) return;
        const checked = await verifyRoomPluginArtifact(bytes, binding);
        if (!current()) return;
        artifact = checked.artifact; config = checked.config; selection = checked.selection;
        if ("entry" in artifact) {
          if (this.cache.size >= 2) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(binding.artifactSha256, artifact);
        }
      }
      if (startDeadline() === undefined) return;
      entry.name = artifact.manifest.displayName;
      const owner = ownerOf(entry);
      // Only an accepted renewal can carry access over a token rotation.
      const localLive = () => {
        if (!entry.instance) return startDeadline() !== undefined;
        const latest = this.input.proof();
        return current() && this.available() && this.input.context().connection === "connected"
          && !!latest && latest.token === entry.admittedToken && this.clock() < latest.deadlineMs;
      };
      signal.addEventListener("abort", () => this.input.sceneEffects?.retire(owner), { once: true });
      const effectLive = () => current() && entry.state === "running" && this.available() && this.lease.diagnostics().remainingMs > 0;
      // Any guest event can register onSnapshot and replay a cached version.
      // Block input before the first ui.set or scene.set reaches the host.
      let possibleReplays = 0;
      const motion = new Map<string, MotionPlayback>();
      const inputPaused = () => possibleReplays > 0 || scene?.awaitingReplay();
      let uiActive = false;
      const activateUi = () => {
        // A button may install the first callback, so wait for the initial
        // cache and its scene frame, even when no callback ran yet.
        const client = shared;
        if (uiActive || !ui || (client && !client.initialSnapshotsReady())) return;
        ui.view.activate(client && (() => inputPaused() ? () => false : client.beginEdit()));
        uiActive = true;
      };
      const send = async (event: UiAction | ScenePick | PublicEvent | SharedEvent, attached = () => true, window?: SnapshotWindow) => {
        const panel = event.type === "ui.action";
        const permit = this.lease.authorize(binding, panel ? "input.ui" : event.type === "data.public" ? "data.public.read"
          : event.type === "shared.snapshot" || event.type === "shared.conflict" ? "shared.snapshot.read"
          : event.type === "shared.outcome" ? "shared.command.send" : "input.scene");
        const token = entry.admittedToken;
        if (!entry.instance || entry.state !== "running" || !localLive() || !permit
          || (panel && !this.lease.authorize(binding, "view.ui"))) return false;
        // The kernel queues events in order. A draw already queued ahead of this
        // gesture would let the guest select a position the user has not seen.
        // A pending snapshot reports the rejected gesture even when its outcome
        // is also waiting for the same scene frame.
        const gesture = panel || event.type === "scene.pick";
        if (gesture && shared && (!shared.admitInput() || inputPaused())) return false;
        if ((event.type === "ui.action" || event.type === "scene.pick") && motion.size) {
          if (!streamLive?.()) return false;
          const refs = Array.from(motion.values()).flatMap(stream => stream.displayed ?? []);
          if (refs.length) event = { ...event, motion: refs };
        }
        const releaseInput = gesture || event.type === "data.public" ? shared?.reserveInput() : undefined;
        // Direct snapshots already have a per-channel draw fence in sharedClient.
        const mayReplay = shared && event.type !== "shared.snapshot";
        if (mayReplay && ++possibleReplays === 1) ui?.view.setButtonsPaused(true);
        try {
          const result = await entry.instance.event(event, () => attached() && entry.state === "running" && localLive()
            && token === entry.admittedToken && this.lease.isCurrent(permit), window);
          if (event.type === "shared.outcome" && result && typeof result === "object"
            && "deferredPanel" in result && result.deferredPanel === true) shared?.deferOutcomePanel(event.channel);
          if (event.type === "shared.snapshot" && result && typeof result === "object"
            && "requestCount" in result && typeof result.requestCount === "number") {
            // A terminal panel redraw carries its only batch in the result.
            const batches = "turnCount" in result && typeof result.turnCount === "number" && !("redrawPanel" in result)
              ? result.turnCount - 1 : 1;
            shared?.snapshotProcessed(result.requestCount, batches,
              "deferredPanel" in result && result.deferredPanel === true, window);
          }
          if (shared && scene && !await scene.whenDrawn()) return false;
          if (current() && shared) {
            const drawn = result && typeof result === "object" && "deliveredSnapshots" in result
              && typeof result.deliveredSnapshots === "number" ? result.deliveredSnapshots : 0;
            shared.acknowledge(event.type === "shared.snapshot" ? event : undefined, drawn);
            activateUi();
            acknowledgeResets(entry, result);
          }
          return true;
        } catch (error) {
          if (error instanceof RoomPluginRuntimeError && error.code === "lease-expired") return false;
          if (current()) this.failEntry(entry, error instanceof SandboxError ? error.code : "host-unavailable",
            panel ? "ui-event-failed" : event.type === "data.public" ? "public-event-failed"
              : event.type === "scene.pick" ? "scene-event-failed" : "shared-event-failed");
          return false;
        } finally {
          if (mayReplay && --possibleReplays === 0) ui?.view.setButtonsPaused(false);
          releaseInput?.();
        }
      };
      let shared: ReturnType<typeof sharedClient> | undefined;
      let streamLive: (() => boolean) | undefined;
      const grants = binding.client?.shared;
      if (grants) {
        const socket = this.input.pluginSocket?.();
        if (!("client" in artifact) || !artifact.manifest.channels) throw new RoomPluginRuntimeError("unsupported-version");
        if (!socket) throw new RoomPluginRuntimeError("lease-expired");
        const live = () => localLive() && this.input.pluginSocket?.() === socket && !!this.lease.authorize(binding, "shared.snapshot.read");
        for (const ref of grants) {
          if (!ref.motion) continue;
          const version = selection?.byName[ref.name]?.version;
          if (!version) throw new RoomPluginRuntimeError("unsupported-version");
          motion.set(ref.motion, new MotionPlayback(ref.name, version));
          // Changed grants abort this launch. Avoid serializing the binding on every frame.
          streamLive = () => localLive() && this.input.pluginSocket?.() === socket && !!this.lease.permit(binding);
        }
        shared = sharedClient(socket, binding, artifact.manifest.channels, entry.sharedMemory ??= new Map(), signal,
          this.clock, this.timers, live, (event, window) => send(event, live, window), unsupported => {
            if (!current()) return;
            if (unsupported) this.failEntry(entry, "unsupported-version", "shared-event-failed");
            else { this.suspendClient(entry, "availability-changed"); this.render(); }
          }, motion);
        if (!await shared.negotiate() || !live()) throw new RoomPluginRuntimeError("lease-expired");
      }
      const inputs = binding.client?.publicInputs;
      const needsView = selection?.enabledCapabilities.some(id => id === "view.ui" || id === "input.ui" || id === "view.series" || id === "data.public.read");
      const ui = selection && needsView && this.input.createUi ? {
        selection, view: this.input.createUi(entry.name, signal, send)
      } : undefined;
      if (!ui && needsView)
        throw new RoomPluginRuntimeError("unsupported-version");
      const grant = binding.client?.scene;
      const scene = grant && this.input.scene?.()?.bind(grant, signal,
        streamLive ?? (() => localLive() && !!this.lease.permit(binding)), send,
        // A discarded write may precede the Worker acknowledgement. Obtain a
        // fresh full snapshot even if no further revision is published.
        shared ? () => this.suspendClient(entry, "availability-changed") : undefined, motion, () => {
          entry.motionAges = Array.from(motion.values()).flatMap(({ channel, staleSeconds }) =>
            staleSeconds === undefined ? [] : [{ channel, seconds: staleSeconds }]);
          this.render();
        });
      if (grant && !scene) throw new RoomPluginRuntimeError("unsupported-version");
      entry.discardPendingScene = scene?.discardPending;
      if (scene) signal.addEventListener("abort", () => { entry.discardPendingScene = undefined; }, { once: true });
      const access = selection && (scene || inputs || grants || selection.enabledCapabilities.includes("view.series")) ? {
        ...(grants ? { shared: grants } : {}),
        pick: selection.enabledCapabilities.includes("input.scene"), write: selection.enabledCapabilities.includes("view.scene"),
        series: selection.enabledCapabilities.includes("view.series"), publicNames: inputs?.map(input => input.logicalName),
        minPublicPeriodMs: inputs?.length ? Math.min(...inputs.map(input => input.periodMs)) : undefined
      } : undefined;
      const broker = createRoomPluginBroker({ binding: entry.binding, lease: this.lease, clock: this.clock,
        ui, scene, shared,
        currentBinding: () => current() && (entry.state === "loading" || entry.state === "running") ? entry.binding : null,
        available: () => binding.client ? localLive() : current() && this.available(), proof: this.input.proof,
        seating: seatingCapable(entry.binding) && this.input.seating?.supported() ? this.input.seating.port(ownerOf(entry)) : null,
        setEffectEnabled: (id, enabled) => this.input.sceneEffects?.set(owner, id, enabled, effectLive) ?? false,
        status: text => { entry.text = text; if (!this.render()) throw new RoomPluginRuntimeError("host-unavailable"); } });
      // Retire this launch before QuickJS can turn a temporary loss of admission
      // into a permanent guest failure, including while awaiting a command key.
      const finish = (reply: RoomPluginResponse) => {
        if (current() && !reply.ok && (reply.error === "offline" || reply.error === "lease-expired")) {
          this.suspendClient(entry, reply.error === "offline" ? "availability-changed" : "lease-expired");
          this.render();
        }
        return reply;
      };
      const dispatch: typeof broker = (request, action, canCommit, actionToken, remainingMs) => {
        const probe = this.request?.routeProbe;
        // A queued v1 lifecycle can reach the broker during route negotiation.
        // Wait before dispatch, then recheck the generation, lease and action deadline.
        if (probe && !binding.client && current()) {
          return probe.then(accepted => {
            // Socket replacement cancels the probe without retiring v1. Fence only
            // the waiting instance before its guest can treat cancellation as fatal.
            if (!accepted && current() && entry.instance) this.retire(entry, "route-probe");
            return broker(request, action, () => accepted && (canCommit?.() ?? true));
          });
        }
        const reply = broker(request, action, canCommit, actionToken, remainingMs);
        shared?.requestDispatched();
        if (!binding.client) return reply;
        return "ok" in reply ? finish(reply) : reply.then(finish);
      };
      const instance = await this.input.start("client" in artifact ? artifact.client : artifact.entry, config, binding.approvedCapabilities,
        dispatch, signal, artifact.manifest.sdkApiVersion, binding.client ? startDeadline : undefined, selection?.enabledCapabilities.includes("view.ui") ?? false, access);
      if (startDeadline() === undefined) {
        instance.terminate();
        if (current() && binding.client) entry.abort.abort();
        return;
      }
      this.startupTiming = instance.startupTiming ? { ...instance.startupTiming } : null;
      entry.instance = instance; entry.state = "running";
      activateUi();
      scene?.activate();
      shared?.subscribe();
      if (!current()) return;
      if (inputs && ui) {
        for (const input of inputs) {
          const status = ui.view.publicSource(input.logicalName, input.url);
          let latest = 0, pendingClear = false;
          let confirmed = Promise.resolve();
          status.onConsent(publicFeed(input, signal, () => {
            const permit = localLive() && this.lease.authorize(binding, "data.public.read");
            return permit ? Math.min(permit.deadlineMs, this.input.proof()?.deadlineMs ?? 0) - this.clock() : 0;
          }, (event, attached) => {
            const sequence = ++latest;
            if (event.stale) status.update(true);
            // Capture admission now. The kernel can reject the next queued event
            // before the previous success reaches us, so only order the results.
            const delivery = send(event, attached);
            confirmed = confirmed.then(async () => {
              const delivered = await delivery;
              if (!current()) return;
              if (delivered) {
                pendingClear = false;
                if (!event.stale && sequence === latest && attached()) status.update(false);
                return;
              }
              if (event.stale) pendingClear = true;
              if ((event.stale && attached()) || (sequence === latest && pendingClear)) {
                this.suspendClient(entry, "lease-expired");
                this.render();
              }
            });
          }));
        }
      }
      this.notifyConnection(entry, shared); this.notifySeating(entry, false); this.render();
    } catch (error) {
      if (!current()) return;
      if (proof && error instanceof RoomPluginHttpError && this.handleAccessFailure(error, proof)) return;
      if (entry.leaseGap && !entry.instance) {
        // As with a preparation interrupted at expiry, the failure may come from the denial itself and is not sticky.
        // An installed instance is past that denial: its host fault takes the ordinary failure path below.
        this.retireSeating(entry, "lease-expired", error instanceof SandboxError ? error.code : error instanceof RoomPluginRuntimeError ? error.code : "host-unavailable");
        entry.state = "suspended"; entry.abort.abort(); this.render();
      } else if (error instanceof RoomPluginHttpError || error instanceof RoomPluginRuntimeError && error.code === "lease-expired"
        || error instanceof SandboxError && error.code === "lease_expired") {
        entry.state = "suspended"; entry.abort.abort(); this.render();
      } else {
        const code: Failure = error instanceof SandboxError ? error.code : error instanceof RoomPluginRuntimeError ? error.code : "host-unavailable";
        if (error instanceof SandboxError) this.lastHostPhase = error.hostPhase ?? null;
        if (error instanceof SandboxError || error instanceof RoomPluginRuntimeError) this.startupTiming = error.startupTiming ? { ...error.startupTiming } : null;
        if (code === "wasm_load_failed" && this.wasmLoadRetries < 1) {
          this.wasmLoadRetries++; this.lastInstanceFailure = code;
          // No guest code ran. The next bounded refresh starts this entry again.
          entry.state = "loading"; entry.abort.abort(); this.render(); return;
        }
        if (["wasm_load_failed", "worker_boot_timeout", "host-unavailable", "kernel-transport-timeout", "kernel-unsupported", "kernel-protocol"].includes(code)) this.hostFailed = true;
        this.failEntry(entry, code, "start-failed");
      }
    } finally { if (entry.generation === generation) entry.starting = false; }
  }

  private notifyConnection(entry: Entry, shared?: ReturnType<typeof sharedClient>): void {
    if (!this.available() || entry.state !== "running" || !entry.instance) return;
    const state = this.input.context().connection;
    if (entry.connection === state) return;
    entry.connection = state;
    const generation = entry.generation;
    const release = shared?.reserveInput();
    void entry.instance.event({ sdkApiVersion: 1, type: "room.connection", state }).then(result => {
      if (generation === entry.generation && entry.state === "running") acknowledgeResets(entry, result);
    }).catch(error => {
      if (this.entries.get(entry.binding.bindingId) !== entry || generation !== entry.generation || entry.state === "suspended") return;
      this.failEntry(entry, error instanceof SandboxError ? error.code : "host-unavailable", "connection-event-failed");
    }).finally(release);
  }
  private notifySeating(entry: Entry, changed: boolean, forced = false): void {
    const seating = this.input.seating;
    if (changed && entry.state === "suspended" && entry.instance && this.request?.routeProbe) {
      if (entry.pendingSeating !== "forced") entry.pendingSeating = forced ? "forced" : "changed";
      return;
    }
    if (entry.binding.client || !seating || !this.available() || entry.state !== "running" || !entry.instance) return;
    let event: RoomPluginEvent;
    if (!entry.readySent) {
      if (!seating.ready()) return;
      entry.readySent = true;
      if (seatingCapable(entry.binding) && seating.supported()) seating.activate();
      event = { sdkApiVersion: 1, type: "room.ready", snapshot: seating.snapshot(ownerOf(entry), seatingCapable(entry.binding)) };
    } else if (changed && seatingCapable(entry.binding)) {
      event = { sdkApiVersion: 1, type: "seating.snapshot", snapshot: seating.snapshot(ownerOf(entry), true) };
    } else return;
    const sent = JSON.stringify(event.snapshot);
    if (event.type === "seating.snapshot" && sent === entry.sentSeating && !forced) return;
    entry.sentSeating = sent;
    const delivery = event.type === "room.ready" && this.readyDeliveries.length < 8
      ? { sentAtMs: this.clock(), completedAtMs: null as number | null, failedAtMs: null as number | null,
        seating: seatingCapable(entry.binding), arrivalAllowed: event.snapshot.arrivalAllowed } : null;
    if (delivery) this.readyDeliveries.push(delivery);
    const generation = entry.generation;
    void entry.instance.event(event).then(() => {
      if (delivery) delivery.completedAtMs = this.clock();
    }, error => {
      if (delivery) delivery.failedAtMs = this.clock();
      if (this.entries.get(entry.binding.bindingId) !== entry || generation !== entry.generation || entry.state === "suspended") return;
      this.failEntry(entry, error instanceof SandboxError ? error.code : "host-unavailable", "seating-event-failed");
    });
  }
  private suspendClient(entry: Entry, reason: PauseReason | "start-budget"): void {
    if (entry.state === "failed" || entry.state === "suspended") return;
    this.retireSeating(entry, reason);
    entry.generation++; entry.abort.abort(); entry.instance?.terminate();
    entry.instance = undefined; entry.starting = false; entry.connection = undefined; entry.state = "suspended";
  }
  private pauseEntries(reason: PauseReason, renewing = false): void {
    for (const entry of this.entries.values()) {
      if (entry.state === "failed") continue;
      if (entry.binding.client) { this.suspendClient(entry, reason); continue; }
      if (renewing && entry.starting && !entry.instance) {
        // The preparation and its spent attempt wait for the renewal; a pending claim does not.
        entry.leaseGap = true;
        try { this.input.seating?.retire(ownerOf(entry)); } catch { /* The core seat barrier owns recovery. */ }
        continue;
      }
      // A busy v1 may be awaiting a seat claim. Restarting it would replay room.ready.
      if (!entry.instance || entry.instance.state !== "ready" || (entry.instance.busy && reason !== "route-probe")) {
        this.retireSeating(entry, reason);
        entry.generation++; entry.abort.abort(); entry.instance?.terminate(); entry.instance = undefined; entry.starting = false;
      }
      entry.state = "suspended";
    }
  }
  private retire(entry: Entry, reason: RetirementReason): void {
    this.retireSeating(entry, reason);
    entry.generation++; entry.abort.abort(); const instance = entry.instance; entry.instance = undefined;
    if (!instance) return;
    // Native effects are fenced before guest disposal; busy lifecycles cannot
    // receive a new command. The supervisor owns the finite cleanup deadline.
    if (instance.state === "ready" && !instance.busy) void instance.dispose().catch(() => instance.terminate());
    else instance.terminate();
  }
  /** A pending automatic claim of a retired instance is cancelled; a confirmed seat stays the user's. */
  private retireSeating(entry: Entry, reason: RetirementReason, failure: Failure | null = null): void {
    // Preserve the first bounded branch facts across later healthy instances. No
    // binding IDs, source, tokens, command IDs or URLs belong in this history.
    if (this.retirements.length < 32) this.retirements.push({ atMs: this.clock(), reason, ordinal: entry.ordinal,
      generation: entry.generation, bindingGeneration: entry.binding.generation, bindingRevision: entry.binding.bindingRevision,
      state: entry.state, instanceState: entry.instance?.state ?? null, busy: entry.instance?.busy ?? false,
      starting: entry.starting, fetchPending: Boolean(this.request), leaseValid: Boolean(this.lease.permit(entry.binding)),
      remainingLeaseMs: this.lease.diagnostics().remainingMs, failure });
    try { this.input.seating?.retire(ownerOf(entry)); } catch { /* The core seat barrier owns recovery. */ }
    this.input.sceneEffects?.retire(ownerOf(entry));
  }
  private failEntry(entry: Entry, code: Failure, reason: RetirementReason): void {
    this.retireSeating(entry, reason, code);
    entry.state = "failed"; entry.abort.abort(); entry.instance?.terminate(); entry.instance = undefined; entry.starting = false;
    if (this.entries.get(entry.binding.bindingId) === entry) this.failedEntries.set(entry.binding.bindingId, { key: entry.key, code });
    this.lastFailure = code; this.lastInstanceFailure = code; this.render();
  }
  private seatingSupported(): boolean {
    try { return this.input.seating?.supported() === true; } catch { return false; }
  }
  private failFramework(code: Failure): void {
    this.frameworkFailed = true; this.stop("framework-failure"); this.state = "failed"; this.lastFailure = code;
    if (!this.renderFailed) this.render();
  }
  private render(): boolean {
    if (this.renderFailed) return false;
    try {
      const rows: RoomPluginStatusRow[] = [...this.entries.values()].map(entry => ({ name: entry.name,
        unsupported: this.failedEntries.get(entry.binding.bindingId)?.code === "unsupported-version",
        state: entry.state === "loading" && entry.text ? "running" as const : entry.state,
        text: entry.text, motionAges: entry.motionAges,
        seatingUnavailable: seatingCapable(entry.binding) && !this.seatingSupported(),
        seatingOffered: seatingCapable(entry.binding) && this.seatingSupported() && (entry.state === "running" || entry.state === "loading") }));
      for (const name of this.unavailable) rows.push({ name, state: "failed", text: "", unsupported: true });
      if (this.state === "failed" && !rows.length) rows.push({ name: null, state: "failed", text: "", unsupported: this.lastFailure === "unsupported-version" });
      this.input.render(rows); return true;
    } catch {
      this.renderFailed = true; this.failFramework("host-unavailable"); return false;
    }
  }
}

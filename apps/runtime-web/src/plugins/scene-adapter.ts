import { AnimationClip, Line, LineLoop, LineSegments, Mesh, Object3D, Points, Raycaster, SkinnedMesh, Vector3,
  type Interpolant, type Intersection, type PerspectiveCamera, type Ray } from "three";
import type { SceneBundleIntegrity, SceneResource } from "@vrata/shared-types";
import type { SceneGrant } from "./runtime-dto.js";
import type { ClipPair, ScenePick, SceneUpdate } from "./ui-protocol.js";
import { RoomPluginRuntimeError } from "./runtime-errors.js";
import type { SceneTarget } from "../interaction/interaction-targets.js";
import { isVisibleHit } from "../interaction/visible-hit.js";
import { resolvePlaybackSeconds, type PlaybackAnchor } from "../media/video-playback-clock.js";
import type { RoomClock } from "../room-state-client.js";
import type { MotionPlayback } from "./motion-playback.js";

interface PickListener { current(): boolean; confirm(): void }

function deny(): never { throw new RoomPluginRuntimeError("invalid-runtime-config"); }

// Three uses the object's local average scale for the threshold, and even
// the closest point of a segment can change under non-uniform parent scale.
function intersectThin(object: Line | Points, ray: Ray, near: number, far: number, pixel: number): Intersection | undefined {
  const { attributes, index, drawRange } = object.geometry;
  const start = drawRange.start, end = Math.min(start + drawRange.count, index?.count ?? attributes.position.count);
  // Lines and points share Mesh's position attributes and morph weights.
  const vertexIndex = (i: number) => index ? index.getX(i) : i;
  const vertex = (i: number, out: Vector3) => Mesh.prototype.getVertexPosition.call(object, i, out)
    .applyMatrix4(object.matrixWorld);
  const a = new Vector3(), b = new Vector3(), point = new Vector3(), closest = new Vector3();
  let nearest: Intersection | undefined;
  for (let i = start; i < end; i += object instanceof LineSegments ? 2 : 1) {
    const first = vertexIndex(i);
    let last = first;
    vertex(first, a);
    if (object instanceof Points) {
      closest.copy(a);
      ray.closestPointToPoint(a, point);
    } else {
      if (i + 1 === end && !(object instanceof LineLoop)) break;
      last = vertexIndex(i + 1 === end ? start : i + 1);
      vertex(last, b);
      ray.distanceSqToSegment(a, b, point, closest);
    }
    const distance = point.distanceTo(ray.origin);
    if (distance >= near && distance <= far && point.distanceTo(closest) <= Math.max(Number.EPSILON, pixel * distance)) {
      const length = first === last ? 0 : a.distanceTo(b);
      const t = length ? Math.min(1, a.distanceTo(closest) / length) : 0;
      const hit = { object, distance, point: point.clone(), segment: { a: first, b: last, t } };
      if (!isVisibleHit(hit)) continue;
      nearest = hit;
      far = distance;
    }
  }
  return nearest;
}

// Evaluate the GLTFLoader interpolants (including CUBICSPLINE) directly. No
// mixer name lookup, loop clock or writes to other properties of this node.
function bindClip(node: Object3D, clip: AnimationClip) {
  const tracks = clip.tracks.map(track => {
    const key = (["position", "quaternion", "scale"] as const).find(k => track.name === `${node.name}.${k}`);
    if (!key) deny();
    // Three installs this factory on each track, including custom glTF tracks.
    const sample = (track as typeof track & { createInterpolant(): Interpolant }).createInterpolant();
    const original = node[key].toArray();
    return { key, sample, original };
  });
  return {
    restore() { for (const { key, original } of tracks) node[key].fromArray(original); },
    sample(time: number) {
      if (!Number.isFinite(time) || time < 0 || time > clip.duration) return;
      // Interpolants reuse their own buffers. A rejected sample must not
      // overwrite the last accepted update waiting for the frame.
      const values = tracks.map(({ sample }) => Array.from(sample.evaluate(time) as Float32Array));
      if (values.some(v => !v.every(Number.isFinite))) return;
      return () => tracks.forEach(({ key }, i) => node[key].fromArray(values[i]));
    }
  };
}

function writer(node: Object3D, property: SceneUpdate["property"], clip: AnimationClip | undefined,
  changed: () => void, motion?: MotionPlayback) {
  const position = node.position.clone(), rotation = node.quaternion.clone(), visible = node.visible;
  const animation = property === "clip" ? bindClip(node, clip ?? deny()) : undefined;
  type Frame = (() => void) | PlaybackAnchor;
  let pending: Frame | undefined, displayed: Frame | undefined, applied = false;
  let prepared: (() => void) | undefined;
  let staticSample = false;
  function prepareClip(value: number | PlaybackAnchor) {
    if (!animation || !clip || !(clip.duration >= 0)) return;
    // A zero-duration track has just one pose, independent of room time.
    const frame = typeof value === "number" ? animation.sample(value) : clip.duration > 0 ? value : animation.sample(0);
    if (frame) return () => { pending = frame; };
  }
  return {
    prepareClip,
    set(update: SceneUpdate) {
      if (motion || property !== update.property) return false;
      switch (update.property) {
        case "visibility": pending = () => { node.visible = update.value; }; break;
        case "clip": {
          const apply = prepareClip(update.value);
          if (!apply) return false;
          apply();
          break;
        }
        case "position": pending = () => node.position.fromArray(update.value); break;
        case "rotation": pending = () => node.quaternion.fromArray(update.value).normalize(); break;
        case "pose":
          pending = () => {
            node.position.fromArray(update.value.position);
            node.quaternion.fromArray(update.value.rotation).normalize();
          };
      }
      return true;
    },
    discardPending() { pending = undefined; },
    playing() { return !!motion || typeof displayed === "object"; },
    prepare(roomNowMs?: number | null) {
      prepared = undefined;
      staticSample = false;
      if (motion) return roomNowMs === null ? "unavailable" : true;
      const frame = pending ?? displayed;
      if (!frame) return true;
      if (typeof frame === "function") {
        if (pending || !applied) prepared = frame;
        return true;
      }
      if (roomNowMs === undefined) return "waiting";
      if (roomNowMs === null) return "unavailable";
      if (!clip || !animation) return false;
      const seconds = resolvePlaybackSeconds(frame, clip.duration * 1000, roomNowMs);
      staticSample = frame.speed === 0 || frame.loop === false && (frame.speed > 0 && seconds === clip.duration
        || frame.speed < 0 && seconds === 0);
      prepared = animation.sample(seconds);
      return !!prepared;
    },
    draw(time?: number | null) {
      if (motion) {
        const age = motion.staleSeconds;
        if (motion.draw(time, node.position, node.quaternion)) {
          applied = true;
          changed();
        } else if (!motion.displayed && applied) this.restore();
        return age !== motion.staleSeconds;
      }
      if (!prepared) return;
      // Paused and finished clips can replay without a clock after grant renewal.
      displayed = staticSample ? prepared : pending ?? displayed;
      pending = undefined;
      prepared();
      prepared = undefined;
      if (property !== "visibility") changed();
      applied = true;
    },
    restore(paused = false) {
      // The same VM can resume after token renewal. Only replay what was
      // already on screen, never a command still waiting for its first frame.
      if (!paused) displayed = undefined;
      pending = undefined;
      if (!applied) return false;
      applied = false;
      if (property === "visibility") node.visible = visible;
      if (property === "position" || property === "pose") node.position.copy(position);
      if (property === "rotation" || property === "pose") node.quaternion.copy(rotation);
      animation?.restore();
      if (property !== "visibility") changed();
      return true;
    }
  };
}

/** One lifetime per checked GLB. A launch reserves all its properties before init. */
export class PluginSceneAdapter {
  private readonly nodes = new Map<string, { resource: SceneResource; node: Object3D; clip?: AnimationClip }>();
  private readonly owners = new Set<string>();
  private readonly sessions = new Set<{ draw(roomNowMs?: number | null, clock?: RoomClock): void; release(): void }>();
  private readonly clockReleases: (() => void)[] = [];
  private drawing = false;
  private readonly listeners = new Map<Object3D, Set<PickListener>>();
  private readonly raycaster = new Raycaster();
  private readonly skins = new Map<Object3D, Set<SkinnedMesh>>();
  private readonly dirtySkins = new Set<SkinnedMesh>();
  private readonly dirtyNodes = new Set<Object3D>();
  private readonly externalJoints = new Set<Object3D>();
  private closed = false;

  constructor(private readonly root: Object3D, resources: SceneResource[], animations: AnimationClip[],
    private readonly integrity: SceneBundleIntegrity) {
    for (const resource of resources) {
      const matches = root.getObjectsByProperty("name", resource.node);
      const clip = resource.clip ? animations.find(item => item.name === resource.clip) : undefined;
      if (matches.length !== 1 || (resource.clip && !clip)) deny();
      this.nodes.set(`node:${resource.id}`, { resource, node: matches[0], clip });
    }
    // A joint may deform a mesh in an entirely separate branch of the GLB.
    const managed = new Set([...this.nodes.values()].map(item => item.node));
    root.traverse(mesh => {
      if (!(mesh instanceof SkinnedMesh)) return;
      // In attached bind mode the mesh transform cancels out. Only a
      // transform that also moves its skeleton moves the whole geometry.
      for (let node: Object3D | null = mesh; node; node = node.parent) {
        if (managed.has(node) && mesh.skeleton.bones.some(bone => !node!.getObjectById(bone.id))) {
          this.externalJoints.add(node);
        }
      }
      for (const source of [mesh, ...mesh.skeleton.bones]) {
        for (let node: Object3D | null = source; node; node = node.parent) {
          if (!managed.has(node)) continue;
          const affected = this.skins.get(node) ?? new Set();
          affected.add(mesh);
          this.skins.set(node, affected);
        }
      }
    });
  }

  private refreshGeometry() {
    for (const node of this.dirtyNodes) node.updateMatrixWorld(true);
    this.dirtyNodes.clear();
    for (const mesh of this.dirtySkins) {
      mesh.computeBoundingSphere();
      if (mesh.boundingBox) mesh.computeBoundingBox();
    }
    this.dirtySkins.clear();
  }

  bind(grant: SceneGrant, signal: AbortSignal, live: () => boolean, send: (event: ScenePick, current: () => boolean) => void,
    onDiscard?: () => void, motion?: ReadonlyMap<string, MotionPlayback>, agesChanged?: () => void) {
    if (this.closed || signal.aborted || grant.manifestSha256 !== this.integrity.manifestSha256
      || grant.assetSha256 !== this.integrity.assetSha256) deny();
    const keys = new Set<string>(), writers = new Map<string, ReturnType<typeof writer>>();
    const picks = new Map<Object3D, Set<PickListener>>();
    let active = false;
    let pending = false;
    let rejected = false;
    // A paused launch can owe a redraw even with no new scene.set requests.
    let replay = false;
    const waiters = new Set<(drawn: boolean) => void>();
    const settle = (drawn: boolean) => {
      pending = false;
      for (const resolve of waiters) resolve(drawn);
      waiters.clear();
    };
    const rejectFrame = () => {
      for (const item of writers.values()) item.discardPending();
      settle(false);
      onDiscard?.();
    };
    const discardPending = () => { if (pending) rejectFrame(); };
    const current = () => this.sessions.has(session) && active && !signal.aborted && live();
    const canPick = () => !replay && current();
    for (const ref of grant.resources) {
      if (ref.capability === "motion.bind" && !motion?.has(ref.logicalName)) continue;
      const { resource, node, clip } = this.nodes.get(ref.hostResource) ?? deny();
      if (ref.capability === "input.scene") {
        if (!resource.actions.includes("pick")) deny();
        const callbacks = picks.get(node) ?? new Set();
        callbacks.add({ current: canPick, confirm: () => {
          if (canPick()) send({ sdkApiVersion: 2, type: "scene.pick", input: ref.logicalName }, canPick);
        } });
        picks.set(node, callbacks);
      } else {
        const key = `${ref.hostResource}:${ref.property}`;
        if (!Object.hasOwn(resource.properties, ref.property) || this.owners.has(key) || keys.has(key)) deny();
        if (ref.property !== "visibility" && this.externalJoints.has(node)) deny();
        keys.add(key);
        const playback = ref.capability === "motion.bind" ? motion?.get(ref.logicalName) ?? deny() : undefined;
        writers.set(ref.logicalName, writer(node, ref.property, clip, () => {
          this.dirtyNodes.add(node);
          this.skins.get(node)?.forEach(mesh => this.dirtySkins.add(mesh));
        }, playback));
      }
    }
    let subscribed: RoomClock | undefined;
    let releaseClock: (() => void) | undefined;
    let clockFailed = false;
    const useClock = (clock?: RoomClock) => {
      if (clock === subscribed) return;
      if (releaseClock) {
        if (this.drawing) this.clockReleases.push(releaseClock);
        else releaseClock();
      }
      subscribed = clock;
      clockFailed = false;
      // A retry can finish before the next animation frame. Remember the
      // failed round for each shared binding that was using this clock.
      releaseClock = clock?.acquire(onDiscard ? () => { clockFailed = true; } : undefined);
    };
    const session = {
      draw: (roomNowMs?: number | null, clock?: RoomClock) => {
        if (!current()) {
          useClock();
          if (active) {
            for (const item of writers.values()) if (item.restore(true)) replay = true;
            if (motion?.size) {
              onDiscard?.();
              return;
            }
            discardPending();
          }
          return;
        }
        // Do not acknowledge a partial snapshot while the socket clock is pending.
        const time = clockFailed ? null : roomNowMs;
        clockFailed = false;
        for (const item of writers.values()) {
          const ready = item.prepare(time);
          // Local clients have no snapshot replay. Keep their latest writes
          // through a failed measurement while the same grant remains live.
          if (ready === "waiting" || (ready === "unavailable" && !onDiscard)) {
            useClock(clock);
            return;
          }
          if (ready !== true) {
            // A failed sample must not commit sibling writes or leave a
            // snapshot waiting for a frame that may never become valid.
            if (!rejected) {
              rejected = true;
              rejectFrame();
            }
            return;
          }
        }
        let playing = false, ageChanged = false;
        for (const item of writers.values()) {
          if (item.draw(time)) ageChanged = true;
          playing ||= item.playing();
        }
        if (ageChanged) agesChanged?.();
        useClock(playing ? clock : undefined);
        replay = false;
        if (pending || waiters.size) settle(true);
      },
      release: () => {
        if (!this.sessions.delete(session)) return;
        useClock();
        settle(false);
        signal.removeEventListener("abort", session.release);
        for (const key of keys) this.owners.delete(key);
        for (const item of writers.values()) item.restore();
        if (motion?.size) {
          let stale = false;
          for (const stream of motion.values()) {
            stale ||= stream.staleSeconds !== undefined;
            stream.clear();
          }
          if (stale) agesChanged?.();
        }
        this.refreshGeometry();
        for (const [node, callbacks] of picks) {
          const listeners = this.listeners.get(node);
          for (const callback of callbacks) listeners?.delete(callback);
          if (!listeners?.size) this.listeners.delete(node);
        }
      }
    };
    for (const key of keys) this.owners.add(key);
    this.sessions.add(session);
    signal.addEventListener("abort", session.release, { once: true });
    return {
      activate: () => {
        if (!this.sessions.has(session)) return;
        active = true;
        for (const [node, callbacks] of picks) {
          const listeners = this.listeners.get(node) ?? new Set();
          for (const callback of callbacks) listeners.add(callback);
          this.listeners.set(node, listeners);
        }
      },
      discardPending,
      awaitingReplay: () => replay,
      whenDrawn: () => !rejected && this.sessions.has(session)
        && (pending || replay ? new Promise<boolean>(resolve => waiters.add(resolve)) : true),
      set: (update: SceneUpdate | ClipPair) => {
        if (!this.sessions.has(session)) return false;
        if (!live()) return "lease-expired" as const;
        if (Array.isArray(update)) {
          // Resolve both grants and static samples before replacing either pending frame.
          const [first, second] = update.map(item => writers.get(item.name)?.prepareClip(item.value));
          if (!first || !second) return false;
          first();
          second();
        } else if (!writers.get(update.name)?.set(update)) return false;
        rejected = false;
        pending = true;
        return true;
      }
    };
  }

  pick(ray: Ray, maxDistance: number, surfaces: Iterable<{ object: Object3D }> = [], pixelAtUnitDistance = 0,
    pointerCamera?: PerspectiveCamera): SceneTarget | undefined {
    if (!this.listeners.size) return;
    this.raycaster.ray.copy(ray);
    this.raycaster.near = 0;
    if (pointerCamera) {
      // Camera planes bound view-space depth, not distance along an oblique ray.
      const depth = ray.direction.dot(pointerCamera.getWorldDirection(new Vector3()));
      if (depth <= 0) return;
      this.raycaster.near = pointerCamera.near / depth;
      maxDistance = Math.min(maxDistance, pointerCamera.far / depth);
      pixelAtUnitDistance *= depth;
    }
    this.raycaster.far = maxDistance;
    // Only GLB primitives participate. Effect sprites need a camera even
    // when hidden and must never be raycast as part of the model.
    const hits: Intersection[] = [];
    this.root.traverseVisible(object => {
      if (!object.layers.test(this.raycaster.layers)) return;
      if (object instanceof Mesh) object.raycast(this.raycaster, hits);
      if (object instanceof Line || object instanceof Points) {
        const candidate = intersectThin(object, ray, this.raycaster.near, maxDistance, pixelAtUnitDistance);
        if (candidate) hits.push(candidate);
      }
    });
    const hit = hits.sort((a, b) => a.distance - b.distance).find(isVisibleHit);
    if (!hit) return;
    for (let node: Object3D | null = hit.object; node; node = node.parent) {
      const listeners = this.listeners.get(node);
      if (!listeners) continue;
      const actions = [...listeners].filter(listener => listener.current()).map(listener => listener.confirm);
      if (!actions.length) return;
      // Screens and the active front face of the mirror live outside the GLB.
      this.raycaster.far = hit.distance;
      for (const { object } of surfaces) {
        if (this.raycaster.intersectObject(object, false).some(isVisibleHit)) return;
      }
      return { kind: "scene-pick", point: hit.point, actions };
    }
  }
  draw(clock?: RoomClock) {
    const roomNowMs = clock?.now();
    // The last unsubscribe clears the estimate. Let all bindings acquire
    // the clock for this frame before releasing the previous consumers.
    this.drawing = true;
    try {
      for (const session of this.sessions) session.draw(roomNowMs, clock);
    } finally {
      this.drawing = false;
      for (const release of this.clockReleases) release();
      this.clockReleases.length = 0;
    }
    this.refreshGeometry();
  }
  dispose() {
    this.closed = true;
    for (const session of this.sessions) session.release();
  }
}

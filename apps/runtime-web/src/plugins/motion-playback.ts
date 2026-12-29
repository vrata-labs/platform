import { MathUtils, Quaternion, Vector3 } from "three";
import { ROOM_PLUGIN_V2_LIMITS } from "@vrata/room-plugin-sdk";
import { parsePluginMotion } from "../room-state-client.js";
import type { MotionReference, SharedVersion } from "./ui-protocol.js";

// Strictly increasing integer timestamps: at most one sample per ms.
// Reserve the entire delay window plus both interpolation endpoints.
export const motionProfile = Object.freeze({
  delayMs: ROOM_PLUGIN_V2_LIMITS.motionPlaybackDelayMs,
  staleMs: ROOM_PLUGIN_V2_LIMITS.motionStaleMs,
  capacity: ROOM_PLUGIN_V2_LIMITS.motionPlaybackDelayMs + 2
});
type Packet = ReturnType<typeof parsePluginMotion>;
type Sample = Extract<Packet, { kind: "measurement" }>;

/** One authorised subscription. Never retained in shared command recovery memory. */
export class MotionPlayback {
  private boundary?: Extract<Packet, { kind: "boundary" }>;
  private readonly samples: Sample[] = [];
  private readonly rotation = new Quaternion();
  private epoch = 0;
  private lastTime = -Infinity;
  displayed?: MotionReference;
  staleSeconds?: number;

  constructor(readonly channel: string, private readonly version: number) {}

  receive(frame: Record<string, unknown>, control: SharedVersion) {
    if (frame.epoch !== control.epoch) return;
    const packet = parsePluginMotion(frame, this.channel, this.version);
    const last = this.samples.at(-1);
    if (packet.kind === "boundary") {
      if (frame.revision !== control.revision) return;
      if (this.boundary && (packet.seriesId === this.boundary.seriesId
        || packet.referenceTimeMs <= (last?.sampleTimeMs ?? this.boundary.referenceTimeMs))) return;
      // Input still targets the previous pose until the scene draws this cut.
      this.samples.length = 0;
      this.epoch = control.epoch;
      this.boundary = packet;
      return;
    }
    if (!this.boundary || packet.seriesId !== this.boundary.seriesId
      || packet.seq <= (last?.seq ?? this.boundary.seqBoundary)
      || packet.sampleTimeMs < this.boundary.referenceTimeMs || (last && packet.sampleTimeMs <= last.sampleTimeMs)) return;
    if (this.samples.length === motionProfile.capacity) {
      // Between draws keep the current pair and the newest data. Thin the
      // densest interior interval so a burst cannot evict the playback head.
      const samples = this.samples;
      let drop = 2;
      for (let i = 3; i < samples.length - 1; i++) {
        if (samples[i + 1].sampleTimeMs - samples[i - 1].sampleTimeMs
          < samples[drop + 1].sampleTimeMs - samples[drop - 1].sampleTimeMs) drop = i;
      }
      samples.splice(drop, 1);
    }
    this.samples.push(packet);
  }

  clear() {
    this.samples.length = 0;
    this.boundary = undefined;
    this.displayed = undefined;
    this.staleSeconds = undefined;
    this.lastTime = -Infinity;
  }

  private updateAge(timeMs: number) {
    const age = this.lastTime - timeMs;
    this.staleSeconds = age >= motionProfile.staleMs ? Math.floor(age / 100) / 10 : undefined;
  }

  draw(time: number | null | undefined, position: Vector3, orientation: Quaternion) {
    if (this.displayed && this.displayed.seriesId !== this.boundary?.seriesId) {
      this.displayed = undefined;
      this.staleSeconds = undefined;
    }
    if (time == null || !Number.isFinite(time)) return false;
    this.lastTime = Math.max(this.lastTime, time);
    const target = this.lastTime - motionProfile.delayMs;
    const samples = this.samples;
    // Keep the left endpoint; never extrapolate or show a future sample.
    while (samples.length > 1 && samples[1].sampleTimeMs <= target) samples.shift();
    const [left, right] = samples;
    if (!left || left.sampleTimeMs > target) {
      if (this.boundary) this.updateAge(this.displayed?.timeMs ?? this.boundary.referenceTimeMs);
      return false;
    }
    const span = right && right.sampleTimeMs - left.sampleTimeMs;
    const mix = span && span <= motionProfile.staleMs ? (target - left.sampleTimeMs) / span : 0;
    const timeMs = mix ? target : left.sampleTimeMs;
    // Freeze the actual displayed pose, including a fractional frame before a clock jump.
    if (this.boundary && this.lastTime - timeMs >= motionProfile.staleMs) {
      this.updateAge(this.displayed?.timeMs ?? this.boundary.referenceTimeMs);
      return false;
    }
    this.updateAge(timeMs);
    if (this.displayed?.timeMs === timeMs) return false;
    position.fromArray(left.position);
    orientation.fromArray(left.orientation);
    if (mix) {
      // Keep rounding within the endpoints already validated for Float32.
      for (let i = 0; i < 3; i++) {
        const a = left.position[i], b = right.position[i];
        const value = a + (b - a) * mix;
        position.setComponent(i, MathUtils.clamp(value, Math.min(a, b), Math.max(a, b)));
      }
      orientation.slerp(this.rotation.fromArray(right.orientation), mix);
    }
    this.displayed = { channel: this.channel, epoch: this.epoch, seriesId: left.seriesId,
      seq: left.seq, nextSeq: mix ? right.seq : left.seq, timeMs };
    return true;
  }
}

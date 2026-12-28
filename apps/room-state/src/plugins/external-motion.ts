import { isDeepStrictEqual } from "node:util";
import { ROOM_PLUGIN_LIMITS, validateRoomPluginLogicalName, validateRoomPluginV2Message,
  type RoomPluginV2Manifest, type RoomPluginV2MeasurementMessage, type RoomPluginV2SnapshotMessage } from "@vrata/room-plugin-sdk";

const vector = (length: number) => ({ type: "array", minItems: length, maxItems: length,
  items: { type: "number", minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE } } as const);
const schema = { type: "object", properties: { position: vector(3), orientation: vector(4) },
  required: ["position", "orientation"] } as const;

export interface MotionCut {
  retired: ReadonlySet<string>;
  epoch: number;
  seriesId: string;
  referenceTimeMs: number;
  seqBoundary: number;
  intervalMs: number;
  measurement?: RoomPluginV2MeasurementMessage;
}

export class MotionHistory {
  cut?: MotionCut;
  private retiredEpochs = new Set<number>();

  // Recovery may change the control epoch without providing a motion cut.
  changeEpoch(previous: number, next: number) {
    if (this.retiredEpochs.has(next)
      || Buffer.byteLength(JSON.stringify([...this.retiredEpochs, previous])) > ROOM_PLUGIN_LIMITS.messageBytes) throw Error();
    this.retiredEpochs.add(previous);
    this.cut = undefined;
  }
}

export function fresh(time: number) {
  const age = Date.now() - time;
  return age >= 0 && age < ROOM_PLUGIN_LIMITS.bindingLeaseMs;
}

// Keep the high-water mark across reconnects, but never replay cached measurements.
export function parseMotion(manifest: RoomPluginV2Manifest, snapshot: RoomPluginV2SnapshotMessage,
  input: unknown, previous?: MotionCut): { cut: MotionCut; deliverSample: boolean } | undefined {
  const { channel, epoch } = snapshot;
  const stream = manifest.capabilities?.find(c => c.required && c.name === channel && c.capability === "motion.stream.read");
  if (!stream && input === undefined) return;
  if (!stream || !input || typeof input !== "object" || snapshot.seriesId !== undefined
    || snapshot.seqBoundary !== undefined || snapshot.referenceTimeMs !== undefined) throw Error();
  const { seriesId, referenceTimeMs, seqBoundary, intervalMs, measurement } = input as MotionCut;
  validateRoomPluginLogicalName(seriesId, "$.seriesId");
  if (![referenceTimeMs, seqBoundary, intervalMs].every(n => Number.isSafeInteger(n) && n >= 0)
    || intervalMs < 1 || intervalMs > ROOM_PLUGIN_LIMITS.bindingLeaseMs || referenceTimeMs > Date.now()) throw Error();
  const last = previous?.epoch === epoch ? previous : undefined;
  const same = last?.seriesId === seriesId;
  if (last && (same ? last.referenceTimeMs !== referenceTimeMs || last.seqBoundary !== seqBoundary
    : referenceTimeMs <= (last.measurement?.sampleTimeMs ?? last.referenceTimeMs))) throw Error();
  let retired = last?.retired ?? new Set<string>();
  if (last && !same) {
    // Bound the per-epoch history to one message budget. Never evict a fence.
    if (retired.has(seriesId) || Buffer.byteLength(JSON.stringify([...retired, last.seriesId])) > ROOM_PLUGIN_LIMITS.messageBytes) throw Error();
    retired = new Set(retired).add(last.seriesId);
  }
  // Each GET replaces the delivery grant, even when the high-water mark stays put.
  const cut = { seriesId, referenceTimeMs, seqBoundary, intervalMs, epoch, retired,
    measurement: same ? last.measurement : undefined };
  if (measurement === undefined) return { cut, deliverSample: false };
  const parsed = validateRoomPluginV2Message({ sdkApiVersion: manifest.sdkApiVersion,
    measurements: [{ name: channel, schemaVersion: stream.version, schema }] }, measurement, { expectedDirection: "host->client" });
  if (parsed.kind !== "measurement" || parsed.seriesId !== seriesId || parsed.seq <= seqBoundary
    || parsed.sampleTimeMs < referenceTimeMs || parsed.sampleTimeMs > Date.now()) throw Error();
  // An unchanged pose may outlive its delivery window while control keeps advancing.
  if (parsed.seq === cut.measurement?.seq && isDeepStrictEqual(parsed, cut.measurement)) {
    return { cut, deliverSample: fresh(parsed.sampleTimeMs) };
  }
  if (!fresh(parsed.sampleTimeMs)) throw Error();
  const { orientation } = parsed.payload as { orientation: number[] };
  if (Math.abs(Math.hypot(...orientation) - 1) > Number.EPSILON * orientation.length) throw Error();
  if (same && last.measurement && (parsed.seq <= last.measurement.seq
    || parsed.sampleTimeMs <= last.measurement.sampleTimeMs)) {
    return { cut, deliverSample: false };
  }
  return { cut: { ...cut, measurement: parsed }, deliverSample: true };
}

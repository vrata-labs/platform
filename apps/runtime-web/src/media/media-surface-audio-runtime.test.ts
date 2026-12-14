import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Room, Track } from "livekit-client";
import type { RoomMediaObjectsState } from "@vrata/shared-types";
import { createMediaSurfaceAudioRuntime, type MediaSurfaceAudioNode } from "./media-surface-audio-runtime.js";

type Context = Parameters<typeof createMediaSurfaceAudioRuntime>[0];

function replaceGlobal(t: TestContext, name: string, value: unknown): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  });
}

function harness(t: TestContext) {
  const events: string[] = [];
  const failures = new Map<string, unknown>();
  const step = (event: string) => {
    events.push(event);
    if (failures.has(event)) throw failures.get(event);
  };
  const nodes = new Map<string, MediaSurfaceAudioNode>();
  const views = new Map<string, unknown>([["screen", {}], ["board", {}]]);
  const state = {
    roomMediaObjects: { surfaces: { screen: {}, board: {} } } as unknown as RoomMediaObjectsState | null,
    livekitRoom: {} as Room | null
  };
  const reconciled: Array<{ room: Room | null; reason: string }> = [];
  const reads = { snapshot: 0, room: 0 };
  let onSync = () => {};
  const body = {
    appendChild(element: unknown) { assert.equal(this, body); step("append"); return element; }
  };
  function makeElement() {
    const element = {
      autoplay: false, playsInline: false, style: { display: "initial" },
      play() {
        assert.equal(this, element); step("play");
        return failures.has("play.reject") ? Promise.reject(failures.get("play.reject")) : Promise.resolve();
      },
      remove() { assert.equal(this, element); step("remove"); }
    } as unknown as HTMLMediaElement;
    return element;
  }
  const freshElements = new Set<HTMLMediaElement>();
  replaceGlobal(t, "document", { body, createElement(tag: string) {
    assert.equal(tag, "audio"); const element = makeElement(); freshElements.add(element); return element;
  } });
  class Stream {
    constructor(public tracks: MediaStreamTrack[]) { step("stream"); }
  }
  replaceGlobal(t, "MediaStream", Stream);
  const sampleBuffer = new Uint8Array([1, 2, 3]);
  const analyser = {
    disconnect() { assert.equal(this, analyser); step("analyser.disconnect"); }
  } as unknown as AnalyserNode;
  const source = {
    connect(target: AnalyserNode) { assert.equal(this, source); assert.equal(target, analyser); step("source.connect"); },
    disconnect() { assert.equal(this, source); step("source.disconnect"); }
  } as unknown as MediaStreamAudioSourceNode;
  let streamTracks: MediaStreamTrack[] | null = null;
  const audioContext = {
    createMediaStreamSource(stream: Stream) {
      assert.equal(this, audioContext);
      streamTracks = stream.tracks;
      step("source");
      return source;
    }
  } as unknown as AudioContext;
  const context: Context = {
    mediaSurfaceViews: views,
    mediaSurfaceAudioNodes: nodes,
    get roomMediaObjects() { reads.snapshot++; return state.roomMediaObjects; },
    get livekitRoom() { reads.room++; return state.livekitRoom; },
    getTrackNodeId(track, fallback) {
      assert.equal(this, undefined);
      step(`id:${fallback}`);
      const value = track as Track & { sid?: string; mediaStreamTrack?: MediaStreamTrack };
      return value.sid ?? value.mediaStreamTrack?.id ?? fallback;
    },
    ensureAudioContext() { assert.equal(this, undefined); step("context"); return audioContext; },
    createAudioAnalyser(value) { assert.equal(this, undefined); assert.equal(value, audioContext); step("analyser"); return { analyser, sampleBuffer }; },
    resumeAudioContext() { assert.equal(this, undefined); step("resume"); return Promise.resolve(); },
    reconcileMediaRoomIdleDisconnect(room, reason) {
      assert.equal(this, undefined); step(`idle:${reason}`); reconciled.push({ room, reason });
    },
    syncSurfaceAudioControl() { assert.equal(this, undefined); step("sync"); onSync(); }
  };
  const runtime = createMediaSurfaceAudioRuntime(context);
  function track(id: string | undefined = "track-1", withStream = true) {
    const mediaStreamTrack = withStream ? { id: "raw-track" } as MediaStreamTrack : undefined;
    let element = makeElement();
    const result = {
      sid: id, mediaStreamTrack,
      attach(supplied: HTMLMediaElement) {
        assert.equal(this, result); step("attach");
        assert.equal(freshElements.delete(supplied), true, "attach owns a fresh element, never the SDK recycle pool");
        element = supplied; return element;
      },
      detach() { step("track.detach"); return [element]; }
    } as unknown as Track;
    return { value: result, get element() { return element; }, mediaStreamTrack };
  }
  return { runtime, context, state, events, failures, nodes, views, reads, reconciled, analyser, source, sampleBuffer,
    track, get streamTracks() { return streamTracks; }, set onSync(value: () => void) { onSync = value; } };
}

const activeReason = "media_surface_audio_consumer_active";
const connectEvents = ["id:screen:screen-share-audio", "attach", "append", "play", "context", "analyser", "stream", "source", "resume", "source.connect", `idle:${activeReason}`, "sync"];

test("connection preserves element playback, graph order, receivers and resource identity", t => {
  const h = harness(t), track = h.track();
  assert.equal(h.runtime.connectMediaSurfaceAudioTrack(track.value, "screen"), undefined);
  assert.deepEqual(h.events, connectEvents);
  assert.equal(track.element.autoplay, true);
  assert.equal((track.element as HTMLVideoElement).playsInline, true);
  assert.equal(track.element.style.display, "none");
  assert.deepEqual(h.nodes.get("screen"), { surfaceId: "screen", element: track.element, source: h.source,
    analyser: h.analyser, sampleBuffer: h.sampleBuffer, trackId: "track-1" });
  assert.deepEqual(h.streamTracks, [track.mediaStreamTrack]);
  assert.equal(h.nodes.get("screen")?.sampleBuffer, h.sampleBuffer);
  assert.deepEqual(h.reconciled, [{ room: h.state.livekitRoom, reason: activeReason }]);
});

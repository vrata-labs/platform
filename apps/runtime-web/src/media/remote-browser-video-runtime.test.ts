import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import type { Room, Track } from "livekit-client";
import { REMOTE_BROWSER_OBJECT_TYPE, type MediaObjectInstance, type RemoteBrowserObjectState, type RoomMediaObjectsState } from "@vrata/shared-types";
import { createMediaSurfaceView, DEFAULT_RUNTIME_MEDIA_SURFACES } from "./media-surface-view.js";
import { createRemoteBrowserVideoRuntime, type RemoteBrowserVideoEntry, type RemoteBrowserVideoRuntimeContext } from "./remote-browser-video-runtime.js";

type BrowserObject = MediaObjectInstance<RemoteBrowserObjectState>;
type FrameCallback = (now: number, metadata: { presentedFrames?: number }) => void;
function browser(objectId = "one", surfaceId = "first"): BrowserObject {
  return { objectId, surfaceId, type: REMOTE_BROWSER_OBJECT_TYPE, roomId: "room", ownerParticipantId: "owner",
    status: "active", revision: 1, createdAtMs: 0, updatedAtMs: 0,
    state: { status: "active", surfaceId, mediaTrackSid: "video" } } as BrowserObject;
}
function harness() {
  const events: unknown[][] = [];
  const entries = new Map<string, RemoteBrowserVideoEntry>();
  const retained = new Set<THREE.Texture>();
  const surfaces = new Map(["first", "second"].map(surfaceId => [surfaceId,
    createMediaSurfaceView({ ...DEFAULT_RUNTIME_MEDIA_SURFACES[0], surfaceId })]));
  const state: { room: RoomMediaObjectsState | null; livekit: Room | null; active: BrowserObject | null } = {
    room: null, livekit: null, active: null
  };
  const reads = { room: 0, livekit: 0 };
  const runtime = { sync(object: BrowserObject) { assert.equal(this, runtime); events.push(["sync", object]); } };
  const context: RemoteBrowserVideoRuntimeContext = {
    remoteBrowserVideoByObjectId: entries, retainedDisplayTextures: retained, mediaSurfaceViews: surfaces,
    get roomMediaObjects() { reads.room += 1; return state.room; },
    get livekitRoom() { reads.livekit += 1; return state.livekit; },
    getMediaSurfaceView: function (id) { assert.equal(this, undefined); events.push(["view", id]); return surfaces.get(id)!; },
    applySurfaceTexture: function (id, texture) {
      assert.equal(this, undefined); events.push(["apply", id, texture, [...retained]]);
      (surfaces.get(id)!.object.material as THREE.MeshBasicMaterial).map = texture;
    },
    activeRemoteBrowserObjectForSurface: function (id) { assert.equal(this, undefined); events.push(["active", id]); return state.active; },
    getRemoteBrowserRuntime: function (id) { assert.equal(this, undefined); events.push(["runtime", id]); return runtime; },
    reconcileMediaRoomIdleDisconnect: function (room, reason) { assert.equal(this, undefined); events.push(["idle", room, reason]); }
  };
  const controls = createRemoteBrowserVideoRuntime(context);
  function entry(objectId = "one", surfaceId = "first") {
    const frames: FrameCallback[] = [];
    const video = { paused: false, readyState: 4, currentTime: 1.23456, videoWidth: 1280, videoHeight: 720,
      muted: true, autoplay: true, remove() { assert.equal(this, video); events.push(["element.remove", objectId]); },
      requestVideoFrameCallback(callback: FrameCallback) { assert.equal(this, video); frames.push(callback); return frames.length; }
    };
    const attached = [0, 1].map(index => ({ remove() { events.push(["attached.remove", index]); } }));
    const track = { detach() { assert.equal(this, track); events.push(["detach", objectId]); return attached; } };
    const texture = new THREE.Texture(); texture.addEventListener("dispose", () => events.push(["dispose", objectId]));
    const value: RemoteBrowserVideoEntry = { objectId, surfaceId, track: track as unknown as Track,
      element: video as unknown as HTMLVideoElement, texture, trackSid: "video", playError: null,
      frameCount: 0, lastFrameAtMs: 0, presentedFrames: 0 };
    entries.set(objectId, value);
    return { value, video, track, frames };
  }
  return { controls, context, entries, retained, surfaces, state, reads, events, runtime, entry };
}

test("detach preserves resource cleanup order, object identity, sync receiver and current room", () => {
  const h = harness(); const { value } = h.entry(); const object = browser(); const room = {} as Room;
  h.state.active = object; h.state.livekit = room;
  h.controls.detachRemoteBrowserVideoEntry(value);
  assert.deepEqual(h.events, [["detach", "one"], ["attached.remove", 0], ["attached.remove", 1], ["element.remove", "one"],
    ["view", "first"], ["dispose", "one"], ["active", "first"], ["runtime", "first"], ["sync", object],
    ["idle", room, "remote_browser_consumer_detached_idle"]]);
  assert.equal(h.entries.size, 0); assert.equal(value.surfaceId, "first"); assert.equal(value.texture.isTexture, true);
});

test("a runtime sync failure occurs after removal and prevents idle reconciliation", () => {
  const h = harness(); const { value } = h.entry(); const error = new Error("sync failed"); h.state.active = browser();
  h.runtime.sync = () => { throw error; };
  assert.throws(() => h.controls.detachRemoteBrowserVideoEntry(value), e => e === error);
  assert.equal(h.entries.size, 0); assert.equal(h.reads.livekit, 0); assert.equal(h.events.some(([name]) => name === "idle"), false);
});

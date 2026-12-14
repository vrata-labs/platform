import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import type { Room, Track } from "livekit-client";
import { type MediaObjectInstance, type RoomMediaObjectsState, type ScreenShareObjectState } from "@vrata/shared-types";

import { createMediaSurfaceView, DEFAULT_RUNTIME_MEDIA_SURFACES } from "./media-surface-view.js";
import { createScreenShareRuntime, type ScreenShareRuntimeContext, type ScreenShareRuntimeEntry } from "./screen-share-runtime.js";

type ShareObject = MediaObjectInstance<ScreenShareObjectState>;

function snapshot(...objects: ShareObject[]): RoomMediaObjectsState {
  return { objects: Object.fromEntries(objects.map(object => [object.objectId, object])),
    surfaces: Object.fromEntries(objects.map(object => [object.surfaceId, { surfaceId: object.surfaceId, activeObjectId: object.objectId }])) } as RoomMediaObjectsState;
}
function harness() {
  const events: unknown[][] = [];
  const entries = new Map<string, ScreenShareRuntimeEntry>();
  const retained = new Set<THREE.Texture>();
  const surfaces = new Map(["first", "second"].map(surfaceId => [surfaceId,
    createMediaSurfaceView({ ...DEFAULT_RUNTIME_MEDIA_SURFACES[0], surfaceId })]));
  const state: { room: RoomMediaObjectsState | null; livekit: Room | null } = { room: null, livekit: null };
  const reads = { room: 0, livekit: 0 };
  const debug = { screenShareState: "sharing", screenShare: { remoteSubscribedTrackCount: -1 } };
  const context: ScreenShareRuntimeContext = {
    screenShareRuntimeByObjectId: entries, retainedDisplayTextures: retained, mediaSurfaceViews: surfaces, debugState: debug,
    get roomMediaObjects() { reads.room += 1; return state.room; },
    get livekitRoom() { reads.livekit += 1; return state.livekit; },
    getMediaSurfaceView: function (id) { assert.equal(this, undefined); events.push(["view", id]); return surfaces.get(id)!; },
    applySurfaceTexture: function (id, texture) {
      assert.equal(this, undefined); events.push(["apply", id, texture, [...retained]]);
      (surfaces.get(id)!.object.material as THREE.MeshBasicMaterial).map = texture;
    },
    reconcileMediaRoomIdleDisconnect: function (room, reason) { assert.equal(this, undefined); events.push(["idle", room, reason]); }
  };
  const controls = createScreenShareRuntime(context);
  function entry(objectId = "one", options: Partial<ScreenShareRuntimeEntry> = {}): ScreenShareRuntimeEntry {
    const video = { remove() { assert.equal(this, video); events.push(["element.remove", objectId]); } };
    const track = { detach() {
      assert.equal(this, track); events.push(["detach", objectId]);
      return [0, 1].map(index => ({ remove() { events.push(["attached.remove", index]); } }));
    } };
    const texture = new THREE.Texture();
    texture.addEventListener("dispose", () => events.push(["dispose", objectId]));
    const value: ScreenShareRuntimeEntry = { objectId, surfaceId: "first", ownerParticipantId: "owner", mediaTrackSid: "video",
      remote: true, track: track as unknown as Track, element: video as unknown as HTMLVideoElement,
      texture, stream: null, publishedTracks: [], stopping: false, ...options };
    entries.set(objectId, value);
    return value;
  }
  function mediaTrack(id: string, readyState: MediaStreamTrackState = "live"): MediaStreamTrack {
    const track = { id, readyState, stop() { assert.equal(this, track); events.push(["stop", id]); } };
    return track as unknown as MediaStreamTrack;
  }
  return { controls, context, entries, retained, surfaces, state, reads, debug, events, entry, mediaTrack };
}

test("detach preserves cleanup order, receivers, ended-track rules and diagnostic updates", () => {
  const h = harness(); const streamTrack = h.mediaTrack("stream", "ended"); const published = h.mediaTrack("published");
  const stream = { getTracks() { assert.equal(this, stream); h.events.push(["getTracks"]); return [streamTrack]; } };
  const entry = h.entry("one", { stream: stream as unknown as MediaStream, publishedTracks: [published, h.mediaTrack("ended", "ended")] });
  const room = {} as Room; h.state.livekit = room;
  h.controls.detachScreenShareEntry(entry);
  assert.deepEqual(h.events, [["detach", "one"], ["attached.remove", 0], ["attached.remove", 1], ["element.remove", "one"],
    ["view", "first"], ["dispose", "one"], ["getTracks"], ["stop", "stream"], ["stop", "published"],
    ["idle", room, "screen_share_consumer_detached_idle"]]);
  assert.equal(entry.stopping, true);
  for (const key of ["track", "element", "texture", "stream"] as const) assert.equal(entry[key], null);
  assert.deepEqual(entry.publishedTracks, []); assert.equal(h.entries.size, 0);
  assert.equal(h.debug.screenShareState, "idle"); assert.equal(h.debug.screenShare.remoteSubscribedTrackCount, 0);
});

test("failed local unpublish still stops capture and leaves no stale runtime entry", async () => {
  const h = harness(); h.state.room = snapshot();
  const track = h.mediaTrack("video"); h.entry("one", { remote: false, publishedTracks: [track] });
  h.state.livekit = { localParticipant: { unpublishTrack() { throw new Error("transport_failed"); } } } as unknown as Room;
  h.controls.syncScreenShareRuntimeWithObjects(); await Promise.resolve();
  assert.equal(h.entries.size, 0); assert.equal(h.debug.screenShareState, "stopped");
  assert.equal(h.events.some(([event, id]) => event === "stop" && id === "video"), true);
});

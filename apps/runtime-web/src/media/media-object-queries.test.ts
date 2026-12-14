import test from "node:test";
import assert from "node:assert/strict";
import {
  SCREEN_SHARE_OBJECT_TYPE,
  REMOTE_BROWSER_OBJECT_TYPE,
  type MediaObjectInstance, type MediaSurface, type RoomMediaObjectsState
} from "@vrata/shared-types";
import { createMediaObjectQueries, type MediaObjectQueriesContext } from "./media-object-queries.js";

function object(type: string, id = "first", surfaceId = id, ownerParticipantId = "local"): MediaObjectInstance {
  return {
    objectId: id, type, roomId: "room", surfaceId, ownerParticipantId,
    status: "active", revision: 1, createdAtMs: 0, updatedAtMs: 0,
    state: { status: "active", ownerParticipantId, surfaceId, strokes: [], notes: [], revision: 1,
      pageCount: 3, currentPage: 1, displayMode: "normal" }
  };
}
function surface(surfaceId: string, activeObjectId: string | null): MediaSurface {
  return { surfaceId, activeObjectId, roomId: "room", widthPx: 1280, heightPx: 720,
    inputEnabled: false, mediaAudioEnabled: false, visible: false, allowedObjectTypes: [], lockedByParticipantId: null };
}
function room(...objects: MediaObjectInstance[]): RoomMediaObjectsState {
  return { objects: Object.fromEntries(objects.map(o => [o.objectId, o])),
    surfaces: Object.fromEntries(objects.map(o => [o.surfaceId, surface(o.surfaceId, o.objectId)])) };
}
function harness(initial: RoomMediaObjectsState | null = null, selected = "missing") {
  let state = initial;
  let selection = selected;
  const physical = new Set(Object.keys(initial?.surfaces ?? {}));
  const reads = { state: 0, selection: 0 };
  const context: MediaObjectQueriesContext = {
    get roomMediaObjects() { reads.state += 1; return state; },
    get selectedMediaSurfaceId() { reads.selection += 1; return selection; },
    participantId: "local", mediaSurfaceViews: physical
  };
  const queries = createMediaObjectQueries(context);
  return { queries, physical, reads, setState(next: RoomMediaObjectsState | null) { state = next; },
    select(next: string) { selection = next; }, adoptParticipantId(next: string) { context.participantId = next; } };
}

test("local media lookup follows the server-issued identity after joining", () => {
  const tabShare = object(SCREEN_SHARE_OBJECT_TYPE, "tab-share", "tab-surface", "local");
  const serverShare = object(SCREEN_SHARE_OBJECT_TYPE, "server-share", "server-surface", "server-issued-id");
  const h = harness(room(tabShare, serverShare));
  assert.equal(h.queries.findLocalActiveScreenShareObject()?.objectId, "tab-share");
  h.adoptParticipantId("server-issued-id");
  assert.equal(h.queries.findLocalActiveScreenShareObject()?.objectId, "server-share");
});

test("LiveKit lookup preserves real-track requirements, physical filtering and logical-surface order", () => {
  const first = object(REMOTE_BROWSER_OBJECT_TYPE, "first");
  const second = object(REMOTE_BROWSER_OBJECT_TYPE, "second");
  const setTrack = (o: MediaObjectInstance, track: string) => {
    Object.assign(o.state as object, { mediaParticipantId: "browser-participant", mediaTrackSid: track });
  };
  setTrack(first, "real-video");
  setTrack(second, "mock-remote-browser-video:second");
  const state = room(first, second);
  state.surfaces = { second: state.surfaces.second, first: state.surfaces.first };
  const h = harness(state);
  assert.equal(h.queries.findRemoteBrowserObjectNeedingLiveKitRoom(), first);
  Object.assign(second.state as object, { audioTrackSid: "real-audio" });
  assert.equal(h.queries.findRemoteBrowserObjectNeedingLiveKitRoom(), second);
  h.physical.delete("second");
  assert.equal(h.queries.findRemoteBrowserObjectNeedingLiveKitRoom(), first);
  setTrack(first, "mock-remote-browser-video:first");
  assert.equal(h.queries.findRemoteBrowserObjectNeedingLiveKitRoom(), null);
  h.setState(null);
  assert.equal(h.queries.findRemoteBrowserObjectNeedingLiveKitRoom(), null);
});

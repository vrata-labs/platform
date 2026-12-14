import test from "node:test";
import assert from "node:assert/strict";

import {
  REMOTE_BROWSER_OBJECT_TYPE,
  SCREEN_SHARE_OBJECT_TYPE,
  type MediaObjectInstance,
  type MediaSurface,
  type RemoteBrowserObjectState,
  type RoomMediaObjectsState,
  type ScreenShareObjectState
} from "@vrata/shared-types";

import {
  remoteBrowserObjectForMediaTrack,
  screenShareObjectForMediaTrack
} from "./media-object-state.js";

function createRemoteBrowserObject(state: Partial<RemoteBrowserObjectState> = {}): MediaObjectInstance<RemoteBrowserObjectState> {
  return {
    objectId: "browser-1",
    type: REMOTE_BROWSER_OBJECT_TYPE,
    roomId: "room-1",
    surfaceId: "debug-main",
    ownerParticipantId: "host-1",
    state: {
      status: "idle",
      ownerParticipantId: "host-1",
      surfaceId: "debug-main",
      lastInputEventId: null,
      ...state
    },
    status: "active",
    revision: 1,
    createdAtMs: 0,
    updatedAtMs: 0
  };
}

function createSurface(activeObjectId = "browser-1"): MediaSurface {
  return {
    surfaceId: "debug-main",
    roomId: "room-1",
    widthPx: 1280,
    heightPx: 720,
    inputEnabled: true,
    mediaAudioEnabled: true,
    visible: true,
    allowedObjectTypes: [REMOTE_BROWSER_OBJECT_TYPE],
    activeObjectId,
    lockedByParticipantId: null
  };
}

function createScreenShareObject(): MediaObjectInstance<ScreenShareObjectState> {
  return {
    objectId: "screen-share-1",
    type: SCREEN_SHARE_OBJECT_TYPE,
    roomId: "room-1",
    surfaceId: "debug-main",
    ownerParticipantId: "presenter-1",
    state: {
      status: "active",
      ownerParticipantId: "presenter-1",
      surfaceId: "debug-main",
      mediaTrackSid: "screen-video-1"
    },
    status: "active",
    revision: 1,
    createdAtMs: 0,
    updatedAtMs: 0
  };
}

test("remote browser resolver does not let a pending object hide a stale authoritative SID in either ordering", () => {
  const authoritative = createRemoteBrowserObject({
    status: "active",
    mediaParticipantId: "remote-browser:shared",
    mediaTrackSid: "new-video-sid"
  });
  const pending = createRemoteBrowserObject({
    status: "active",
    mediaParticipantId: "remote-browser:shared",
    mediaTrackSid: undefined
  });
  pending.objectId = "browser-pending";
  pending.surfaceId = "surface-pending";
  pending.state.surfaceId = "surface-pending";
  const mediaObjects = (objects: Array<MediaObjectInstance<RemoteBrowserObjectState>>): RoomMediaObjectsState => ({
    surfaces: Object.fromEntries(objects.map((object) => [object.surfaceId, { ...createSurface(object.objectId), surfaceId: object.surfaceId }])),
    objects: Object.fromEntries(objects.map((object) => [object.objectId, object]))
  });

  for (const objects of [[pending, authoritative], [authoritative, pending]]) {
    assert.equal(remoteBrowserObjectForMediaTrack(mediaObjects(objects), "remote-browser:shared", "stale-video-sid", "video"), null);
    assert.equal(remoteBrowserObjectForMediaTrack(mediaObjects(objects), "remote-browser:shared", "new-video-sid", "video")?.objectId, "browser-1");
  }
});

test("screen-share resolver does not let a pending object hide a stale authoritative SID in either ordering", () => {
  const authoritative = createScreenShareObject();
  const pending = createScreenShareObject();
  pending.objectId = "screen-share-pending";
  pending.surfaceId = "surface-pending";
  pending.state.surfaceId = "surface-pending";
  delete pending.state.mediaTrackSid;
  const mediaObjects = (objects: Array<MediaObjectInstance<ScreenShareObjectState>>): RoomMediaObjectsState => ({
    surfaces: Object.fromEntries(objects.map((object) => [object.surfaceId, {
      ...createSurface(object.objectId),
      surfaceId: object.surfaceId,
      allowedObjectTypes: [SCREEN_SHARE_OBJECT_TYPE]
    }])),
    objects: Object.fromEntries(objects.map((object) => [object.objectId, object]))
  });

  for (const objects of [[pending, authoritative], [authoritative, pending]]) {
    assert.equal(screenShareObjectForMediaTrack(mediaObjects(objects), "presenter-1", "old-screen-video", "video"), null);
    assert.equal(screenShareObjectForMediaTrack(mediaObjects(objects), "presenter-1", "screen-video-1", "video")?.objectId, "screen-share-1");
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import type { Room } from "livekit-client";
import type { SurfaceCommandResult } from "../room-state-client.js";
import { createScreenShareActions, type ScreenShareActionsContext } from "./screen-share-actions.js";

function fixture() {
  const events: string[] = [];
  class Track extends EventTarget {
    readyState = "live";
    constructor(readonly kind: string, readonly id: string) { super(); }
    stop() { this.readyState = "ended"; events.push(`stop:${this.id}`); }
    end() { this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
  }
  const video = new Track("video", "screen-video"), audio = new Track("audio", "screen-audio"), microphone = new Track("audio", "microphone");
  const stream = { getVideoTracks: () => [video], getAudioTracks: () => [audio], getTracks: () => [video, audio] } as unknown as MediaStream;
  const result = (values: Partial<SurfaceCommandResult> = {}): SurfaceCommandResult => ({ accepted: true, permission: "screen-share.start", role: "host", ...values });
  const hooks = {
    step: async (_name: string): Promise<void> => {},
    active: true, connected: true, mock: false, audio: true, mediaPermitted: true
  };
  let revision = 0;
  const room = { localParticipant: {
    async publishTrack(track: MediaStreamTrack) { events.push(`publish:${track.id}`); await hooks.step(`publish:${track.kind}`); return { trackSid: `${track.id}-sid` }; },
    async unpublishTrack(track: MediaStreamTrack) { events.push(`unpublish:${track.id}`); }
  } } as unknown as Room;
  const context: ScreenShareActionsContext = {
    participantId: () => "presenter", connected: () => hooks.connected,
    debugState: { screenShareState: "idle", access: { canStartScreenShare: true, lastDeniedPermission: null },
      screenShare: { active: false, localPublishing: false, publishedTrackSid: null, selectedSurfaceId: null, mediaAudioEnabled: false, errorCode: null } },
    canStart: surfaceId => surfaceId === "pinned-main", mediaAudioEnabled: () => hooks.audio,
    commands: {
      async createScreenShareObjectOnSurface(surfaceId) { assert.equal(surfaceId, "pinned-main"); events.push("create"); await hooks.step("create"); return result({ objectId: "owned-screen", revision }); },
      async patchScreenShareObject(objectId, surfaceId, expectedRevision, patch) {
        assert.equal(objectId, "owned-screen"); assert.equal(surfaceId, "pinned-main"); events.push(patch.type);
        await hooks.step(patch.type); return result({ revision: ++revision });
      }
    },
    async stopFailedShare(objectId, surfaceId) { assert.equal(objectId, "owned-screen"); assert.equal(surfaceId, "pinned-main"); events.push("stop-object"); },
    attach(_stream, input) { assert.equal(_stream, stream); assert.equal(input.surfaceId, "pinned-main"); events.push("attach"); },
    attachMock: () => { events.push("attach-mock"); }, bindEnded: () => { events.push("bind-ended"); },
    async cleanup(inputRoom, _objectId, _stream, tracks) { events.push("cleanup"); for (const track of tracks) await inputRoom?.localParticipant.unpublishTrack(track); },
    errorCode: () => "display_capture_failed", setStatus: message => { events.push(`status:${message}`); },
    syncControls: () => { events.push("sync"); }, report: () => { events.push("report"); }, started: () => { events.push("started"); }
  };
  const actions = createScreenShareActions(context);
  const start = () => actions.start({ surfaceId: "pinned-main", stream, room: hooks.mock ? null : room, assertActive: () => {
    if (!hooks.active) throw new Error("stale-generation");
    if (!hooks.mock && !hooks.mediaPermitted) throw new Error("screen_share_source_not_granted");
  } });
  return { events, hooks, context, video, audio, microphone, stream, start };
}

test("failed audio publication unpublishes the acknowledged video even before attach", async () => {
  const f = fixture(); f.hooks.step = async name => { if (name === "publish:audio") throw new Error("audio-failed"); };
  await assert.rejects(f.start(), /audio-failed/);
  assert.ok(f.events.includes("unpublish:screen-video")); assert.ok(!f.events.includes("attach"));
  assert.equal(f.video.readyState, "ended"); assert.equal(f.audio.readyState, "ended"); assert.equal(f.microphone.readyState, "live");
});

test("native permission loss during publication cleans up the show while room access remains valid", async () => {
  const f = fixture();
  f.hooks.step = async name => { if (name === "publish:video") f.hooks.mediaPermitted = false; };
  await assert.rejects(f.start(), /screen_share_source_not_granted/);
  assert.ok(f.events.includes("unpublish:screen-video"));
  assert.ok(f.events.includes("stop-object"));
  assert.ok(!f.events.includes("attach"));
  assert.equal(f.microphone.readyState, "live");
});

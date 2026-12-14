import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Track, type Room } from "livekit-client";

import { captureAndPublishScreenShareStream, withScreenCaptureBeforeUpgrade } from "./screen-share-capture.js";

type Publication = { trackSid?: string; sid?: string };
type PublishOptions = { name?: string; source?: Track.Source | string };

function replaceProperty(t: TestContext, target: object, key: string, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  });
}

function captureHarness(t: TestContext) {
  const events: string[] = [];
  const stopped: string[] = [];
  const track = (id: string, kind: "video" | "audio", readyState = "live") => ({
    id, kind, readyState,
    stop() { stopped.push(id); events.push(`stop:${id}`); }
  }) as unknown as MediaStreamTrack;
  const video = track("video-1", "video");
  const audio = track("audio-1", "audio");
  const videoTracks = [track("ended-video", "video", "ended"), video, track("video-2", "video")];
  const audioTracks = [track("ended-audio", "audio", "ended"), audio, track("audio-2", "audio")];
  const stream = {
    getVideoTracks() { events.push("video-tracks"); return videoTracks; },
    getAudioTracks() { events.push("audio-tracks"); return audioTracks; },
    getTracks() { events.push("all-tracks"); return [...videoTracks, ...audioTracks]; }
  } as unknown as MediaStream;
  const captures: DisplayMediaStreamOptions[] = [];
  const mediaDevices = {
    async getDisplayMedia(options: DisplayMediaStreamOptions) {
      assert.equal(this, mediaDevices);
      events.push("capture");
      captures.push(options);
      return stream;
    }
  };
  replaceProperty(t, globalThis, "navigator", { mediaDevices });
  const publications: Array<{ track: MediaStreamTrack; options: PublishOptions | undefined }> = [];
  const unpublished: MediaStreamTrack[] = [];
  const behavior = {
    publish: async (value: MediaStreamTrack): Promise<Publication> => ({ trackSid: `published-${value.id}` })
  };
  const localParticipant = {
    async publishTrack(value: MediaStreamTrack, options?: PublishOptions): Promise<Publication> {
      assert.equal(this, localParticipant);
      events.push(`publish:${value.id}`);
      publications.push({ track: value, options });
      return behavior.publish(value);
    },
    async unpublishTrack(track: MediaStreamTrack) { unpublished.push(track); }
  };
  const room = { localParticipant } as unknown as Room;
  return {
    events, stopped, track, video, audio, videoTracks, audioTracks, stream,
    captures, mediaDevices, publications, unpublished, behavior, room,
    capture: (mediaAudioEnabled = false, objectId = "screen-1") =>
      captureAndPublishScreenShareStream(room, { mediaAudioEnabled, objectId })
  };
}

test("denied upgrade stops every pre-captured track without publishing", async t => {
  const h = captureHarness(t);
  await assert.rejects(withScreenCaptureBeforeUpgrade(true, async () => { throw new Error("upgrade_denied"); }), /upgrade_denied/);
  assert.deepEqual(h.stopped, [...h.videoTracks, ...h.audioTracks].map(track => track.id));
  assert.deepEqual(h.publications, []);
});

test("concurrent captures keep independent streams, identifiers and published-track arrays", async (t) => {
  const h = captureHarness(t);
  const secondVideo = h.track("other-video", "video");
  const secondStream = {
    getVideoTracks: () => [secondVideo], getAudioTracks: () => [], getTracks: () => [secondVideo]
  } as unknown as MediaStream;
  let captures = 0;
  t.mock.method(h.mediaDevices, "getDisplayMedia", async () => ++captures === 1 ? h.stream : secondStream);
  const [first, second] = await Promise.all([h.capture(true, "first"), h.capture(false, "second")]);
  assert.equal(first.stream, h.stream);
  assert.equal(second.stream, secondStream);
  assert.deepEqual(first.publishedTracks, [h.video, h.audio]);
  assert.deepEqual(second.publishedTracks, [secondVideo]);
  assert.notEqual(first.publishedTracks, second.publishedTracks);
  assert.equal(first.mediaTrackSid, "published-video-1");
  assert.equal(second.mediaTrackSid, "published-other-video");
});

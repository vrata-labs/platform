import test from "node:test";
import assert from "node:assert/strict";
import { getRoomPermissions, type MediaObjectInstance, type MediaSurface } from "@vrata/shared-types";
import { createMeetingToolTransition, planMeetingTool, type MeetingToolContext, type MeetingToolTransitionState } from "./meeting-tool-transition.js";

const surface = (surfaceId: string, types: string[]): MediaSurface => ({ surfaceId, roomId: "room", label: surfaceId,
  widthPx: 640, heightPx: 360, inputEnabled: true, mediaAudioEnabled: false, visible: true, allowedObjectTypes: types,
  activeObjectId: null, lockedByParticipantId: null });
function context(): MeetingToolContext {
  return { leaseKey: "owned-session-1", blocked: false, connected: true, xrActive: false, participantId: "host", permissions: getRoomPermissions("host"),
    screenSupported: true, screenEnabled: true, documentsEnabled: true, stopRevisionSupported: true,
    selectedSurfaceId: "main", selectedDocumentId: "slides", selectedDocumentChecksum: "own-checksum",
    documents: [{ documentId: "slides", checksum: "own-checksum" }],
    physicalSurfaceIds: new Set(["main", "wall"]), surfaces: { main: surface("main", ["pdf-presentation", "screen-share", "image-viewer", "video-player"]),
      wall: surface("wall", ["whiteboard", "markdown-board"]) }, objects: {} };
}
function occupy(state: MeetingToolContext, surfaceId: string, type: string, revision = 0) {
  const object: MediaObjectInstance = { objectId: `${type}-own`, surfaceId, type, revision, roomId: "room", ownerParticipantId: "host",
    state: {}, status: "active", createdAtMs: 1, updatedAtMs: 1 };
  (state.surfaces as Record<string, MediaSurface>)[surfaceId].activeObjectId = object.objectId;
  (state.objects as Record<string, MediaObjectInstance>)[object.objectId] = object; return object;
}
function fixture() {
  const state = context(), events: string[] = [], changes: MeetingToolTransitionState[] = [];
  const video = { readyState: "live", stop() { this.readyState = "ended"; events.push("stop-capture"); } };
  const stream = { getTracks: () => [video], getVideoTracks: () => [video] } as unknown as MediaStream;
  const hooks = { capture: async () => stream, stop: async () => ({ accepted: true }), start: async () => true, afterStop: () => {} };
  const runtime = createMeetingToolTransition({ current: () => state, changed: value => changes.push(value),
    capture: plan => { events.push("capture"); return hooks.capture(); },
    stop: async plan => {
      events.push("stop-content"); const reply = await hooks.stop();
      if (reply.accepted) (state.surfaces as Record<string, MediaSurface>)[plan.surfaceId].activeObjectId = null;
      hooks.afterStop();
      return reply;
    },
    start: async (plan, input, check) => { events.push("start"); check(); return hooks.start(); } });
  return { state, events, changes, video, stream, hooks, runtime };
}

test("Guest/Member cannot start, and missing/locked/unknown surfaces remain unavailable", () => {
  const state = context(); state.permissions = getRoomPermissions("member");
  assert.equal(planMeetingTool(state, { kind: "board" }).kind, "blocked");
  state.permissions = getRoomPermissions("host"); state.physicalSurfaceIds = new Set();
  assert.equal(planMeetingTool(state, { kind: "screen" }).kind, "blocked");
  state.physicalSurfaceIds = new Set(["main", "wall"]); state.selectedSurfaceId = "wall";
  (state.surfaces as Record<string, MediaSurface>).wall.lockedByParticipantId = "other";
  assert.deepEqual(planMeetingTool(state, { kind: "board" }), { kind: "blocked", reason: "surface-locked" });
  (state.surfaces as Record<string, MediaSurface>).wall.lockedByParticipantId = null; occupy(state, "wall", "external-custom-tool");
  assert.deepEqual(planMeetingTool(state, { kind: "board" }), { kind: "blocked", reason: "unsupported-content" });
});
test("permission loss during start disposes the captured stream", async () => {
  const f = fixture(); occupy(f.state, "main", "pdf-presentation");
  f.hooks.start = async () => { f.state.leaseKey = "lost-permission"; f.runtime.sync(); return false; };
  await f.runtime.request({ kind: "screen" }); await f.runtime.confirm();
  assert.equal(f.runtime.snapshot().message, "context-changed"); assert.equal(f.video.readyState, "ended");
  assert.equal(f.events.filter(value => value === "stop-content").length, 1);
});

test("media admission failure before Stop preserves the PDF and disposes capture", async () => {
  const f = fixture(); occupy(f.state, "main", "pdf-presentation");
  const runtime = createMeetingToolTransition({ current: () => f.state, capture: async () => { f.events.push("capture"); return f.stream; },
    prepareScreen: async () => { f.events.push("prepare"); throw new Error("media-denied"); },
    stop: async () => { throw new Error("must-not-stop"); }, start: async () => { throw new Error("must-not-start"); }, changed() {} });
  await runtime.request({ kind: "screen" }); await runtime.confirm();
  assert.deepEqual(f.events, ["capture", "prepare", "stop-capture"]); assert.equal(f.state.surfaces!.main.activeObjectId, "pdf-presentation-own");
});

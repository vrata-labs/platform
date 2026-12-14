import assert from "node:assert/strict";
import test from "node:test";
import { getRoomPermissions, type MediaSurface } from "@vrata/shared-types";
import { meetingActionReason, type MeetingAvailabilityContext } from "./meeting-availability.js";

const surface = (surfaceId: string, allowedObjectTypes = ["whiteboard", "screen-share", "pdf-presentation"]): MediaSurface => ({
  surfaceId, roomId: "room", label: `Label ${surfaceId}`, widthPx: 1920, heightPx: 1080, inputEnabled: true,
  mediaAudioEnabled: false, visible: true, allowedObjectTypes, activeObjectId: null, lockedByParticipantId: null
});
const context = (): MeetingAvailabilityContext => ({ admitted: true, blocked: false, connected: true,
  permissions: getRoomPermissions("host"), features: { audio: true, screenShare: true, documents: true, notes: true, hostControls: true },
  capabilities: { microphone: true, screenCapture: true, speakerSelection: true }, audioJoined: false, audioBusy: false,
  documentSelected: false, documentDisplayable: false, canManagePeople: true,
  selectedSurfaceId: "screen", localParticipantId: "self", physicalSurfaceIds: new Set(["screen"]), surfaces: { screen: surface("screen") }, objects: {} });
const disabled = { disabled: true, hidden: false };

test("meeting states distinguish joining, blocked session, role, feature, device and connection failures", () => {
  const state = context(); state.admitted = false;
  assert.match(meetingActionReason("start-share", disabled, state)!, /Join the room/);
  state.blocked = true; assert.match(meetingActionReason("start-share", disabled, state)!, /session is unavailable/);
  state.blocked = false; state.admitted = true; state.permissions = getRoomPermissions("guest"); state.capabilities.screenCapture = false;
  assert.match(meetingActionReason("start-share", { disabled: false, hidden: true }, state)!, /Host or Presenter/);
  state.permissions = getRoomPermissions("host"); assert.match(meetingActionReason("start-share", disabled, state)!, /unsupported on this device/);
  state.features.screenShare = false; assert.match(meetingActionReason("start-share", disabled, state)!, /disabled for this room/);
  state.features.screenShare = true; state.capabilities.screenCapture = true; state.connected = false;
  assert.match(meetingActionReason("start-share", disabled, state)!, /connection unavailable/);
  assert.equal(meetingActionReason("notes-editor", disabled, state), null, "HTTP notes do not require the realtime socket");
});

test("surface explanations use real readiness, allowed types, locks and occupancy without stopping existing objects", () => {
  const state = context(); state.surfaces = null;
  assert.match(meetingActionReason("start-whiteboard", disabled, state)!, /surfaces are still loading/);
  state.surfaces = { screen: surface("screen", ["pdf-presentation"]) };
  assert.match(meetingActionReason("start-whiteboard", disabled, state)!, /compatible surface/);
  state.surfaces.screen.allowedObjectTypes.push("whiteboard"); state.surfaces.screen.lockedByParticipantId = "other";
  assert.match(meetingActionReason("start-whiteboard", disabled, state)!, /locked by another/);
  state.surfaces.screen.lockedByParticipantId = null; state.surfaces.screen.activeObjectId = "existing";
  assert.match(meetingActionReason("start-whiteboard", disabled, state)!, /surface is in use/);
  assert.equal(state.surfaces.screen.activeObjectId, "existing");
  state.surfaces.screen.activeObjectId = null; assert.match(meetingActionReason("draw-whiteboard", disabled, state)!, /No whiteboard is open/);
});

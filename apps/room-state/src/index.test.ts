import test from "node:test";
import assert from "node:assert/strict";

import { getRoomPermissions } from "@vrata/shared-types";

import {
  applyMediaObjectCreateCommand,
  applyVerifiedParticipantAccess,
  applySurfaceMediaAudioCommand,
  connectParticipant,
  createRoomStateServer} from "./index.js";
import { SocketAuthorityError } from "./identity-boundary.js";
import type { VerifiedRoomSessionV2 } from "./identity-v2-session.js";

function createSocket() {
  const sent: string[] = [];
  return {
    OPEN: 1,
    readyState: 1,
    sent,
    send(payload: string) {
      sent.push(payload);
    }
  };
}

test("participant-wide authority retires a share once and a delayed overlapping socket cannot restore its grant", () => {
  const server = createRoomStateServer(), a = createSocket(), b = createSocket();
  const presenter: VerifiedRoomSessionV2 = { tenantId: "tenant", roomId: "room", participantId: "speaker", identityId: "identity",
    displayName: "Speaker", authEpoch: 1, sessionId: "first-session", expiresAtSeconds: Math.floor(Date.now() / 1000) + 600,
    authorityRevision: 5, role: "presenter", permissions: getRoomPermissions("presenter") };
  connectParticipant(server, "room", "speaker", a as never, applyVerifiedParticipantAccess(server, presenter));
  connectParticipant(server, "room", "speaker", b as never, applyVerifiedParticipantAccess(server, { ...presenter, sessionId: "other-session" }));
  const created = applyMediaObjectCreateCommand(server, "room", "speaker", { surfaceId: "debug-main", objectType: "screen-share" });
  assert.equal(created.accepted, true);
  a.sent.length = 0; b.sent.length = 0;
  const member: VerifiedRoomSessionV2 = { ...presenter, authorityRevision: 6, role: "member", permissions: getRoomPermissions("member") };
  applyVerifiedParticipantAccess(server, member);
  assert.equal(a.sent.length, 1); assert.equal(b.sent.length, 1);
  assert.equal(server.rooms.get("room")!.mediaObjects.objects[created.objectId!], undefined);
  assert.equal(server.rooms.get("room")!.mediaObjects.surfaces["debug-main"]!.activeObjectId, null);
  assert.equal(server.socketParticipants.get(a as never)!.access.role, "member");
  assert.equal(server.socketParticipants.get(b as never)!.access.role, "member");
  const stale = applyVerifiedParticipantAccess(server, { ...presenter, sessionId: "late-initial-verification" });
  connectParticipant(server, "room", "speaker", createSocket() as never, stale);
  connectParticipant(server, "room", "speaker", createSocket() as never, { role: presenter.role, permissions: presenter.permissions });
  assert.equal(stale.role, "member");
  assert.equal(applyMediaObjectCreateCommand(server, "room", "speaker", { surfaceId: "debug-main", objectType: "screen-share" }).accepted, false);
  const broadcasts = a.sent.length;
  applyVerifiedParticipantAccess(server, member);
  assert.equal(a.sent.length, broadcasts, "unchanged authority is not rebroadcast");
  assert.throws(() => applyVerifiedParticipantAccess(server, { ...presenter, authorityRevision: 6 }),
    error => error instanceof SocketAuthorityError && error.closeCode === 1013);
  assert.equal(server.rooms.get("room")!.participants[0]!.role, "member");
  applyVerifiedParticipantAccess(server, { ...presenter, authorityRevision: 7 });
  assert.equal(server.rooms.get("room")!.mediaObjects.objects[created.objectId!], undefined, "a fresh grant cannot resurrect the retired object");
  assert.equal(applyMediaObjectCreateCommand(server, "room", "speaker", { surfaceId: "debug-main", objectType: "screen-share" }).accepted, true);
});

test("server-issued scene surfaces support shared objects, restrictions and reconnect without reset", () => {
  const server = createRoomStateServer();
  const sceneMediaSurfaces = [{ surfaceId: "workspace-main", label: "Workspace", allowedObjectTypes: ["markdown-board"] }];
  connectParticipant(server, "configured", "host", createSocket() as never, { role: "host", sceneMediaSurfaces });
  const denied = applyMediaObjectCreateCommand(server, "configured", "host", { surfaceId: "workspace-main", objectType: "screen-share" });
  assert.equal(denied.accepted, false);
  const created = applyMediaObjectCreateCommand(server, "configured", "host", { surfaceId: "workspace-main", objectType: "markdown-board" });
  assert.equal(created.accepted, true);
  const observer = createSocket();
  connectParticipant(server, "configured", "observer", observer as never, { role: "guest", sceneMediaSurfaces });
  assert.equal(server.rooms.get("configured")?.mediaObjects.surfaces["workspace-main"]?.activeObjectId, created.objectId);
  const snapshot = JSON.parse(observer.sent[0]!);
  assert.equal(snapshot.room.mediaObjects.surfaces["workspace-main"].activeObjectId, created.objectId);
  assert.equal(applyMediaObjectCreateCommand(server, "configured", "observer", { surfaceId: "workspace-main", objectType: "markdown-board" }).accepted, false);
});

test("surface media audio command is admin-only and broadcasts accepted changes", () => {
  const server = createRoomStateServer();
  const hostSocket = createSocket();
  const adminSocket = createSocket();
  connectParticipant(server, "demo-room", "host", hostSocket as never, { role: "host" });
  connectParticipant(server, "demo-room", "admin", adminSocket as never, { role: "admin" });

  const rejected = applySurfaceMediaAudioCommand(server, "demo-room", "host", {
    commandId: "cmd-host-audio",
    surfaceId: "debug-main",
    enabled: true
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.permission, "surface.configure-audio");
  assert.equal(rejected.blockedReason, "missing-permission");
  assert.equal(server.rooms.get("demo-room")?.mediaObjects.surfaces["debug-main"]?.mediaAudioEnabled, false);

  const accepted = applySurfaceMediaAudioCommand(server, "demo-room", "admin", {
    commandId: "cmd-admin-audio",
    surfaceId: "debug-main",
    enabled: true
  });
  assert.equal(accepted.accepted, true);
  assert.equal(server.rooms.get("demo-room")?.mediaObjects.surfaces["debug-main"]?.mediaAudioEnabled, true);

  const payload = JSON.parse(hostSocket.sent[hostSocket.sent.length - 1]!);
  assert.equal(payload.type, "room_state");
  assert.equal(payload.room.mediaObjects.surfaces["debug-main"].mediaAudioEnabled, true);
});

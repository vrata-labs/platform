import test from "node:test";
import assert from "node:assert/strict";
import { MARKDOWN_BOARD_OBJECT_TYPE } from "@vrata/shared-types";

import {
  createMediaObject,
  createRoomState,
  joinRoom,
  leaveRoom,
  patchMediaObjectState,
  patchRemoteBrowserExecutorState} from "./state.js";

test("markdown board object persists sticky notes and enforces edit permissions", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-markdown-board",
    surfaceId: "debug-main",
    objectType: MARKDOWN_BOARD_OBJECT_TYPE,
    objectId: "sticky-board-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);

  const memberRoom = joinRoom(created.room, "member", { role: "member" });
  const added = patchMediaObjectState(memberRoom, "member", {
    commandId: "cmd-create-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 0,
    patch: {
      type: "create-note",
      inputEventId: "member:note:create:1",
      noteId: "note-1",
      text: "# Decision\n<script>alert(1)</script>",
      x: 0.2,
      y: 0.3,
      width: 0.3,
      height: 0.22,
      color: "#bfdbfe"
    },
    nowMs: 2
  });
  assert.equal(added.result.accepted, true);
  assert.equal(added.result.permission, "markdown-board.edit");
  assert.equal(added.result.revision, 1);
  const addedState = added.room.mediaObjects.objects["sticky-board-1"]?.state as { notes?: Array<{ noteId?: string; authorParticipantId?: string; text?: string; x?: number; y?: number }>; lastInputEventId?: string } | undefined;
  assert.equal(addedState?.notes?.length, 1);
  assert.equal(addedState?.notes?.[0]?.authorParticipantId, "member");
  assert.equal(addedState?.notes?.[0]?.text, "# Decision\n<script>alert(1)</script>");
  assert.equal(addedState?.lastInputEventId, "member:note:create:1");

  const moved = patchMediaObjectState(added.room, "member", {
    commandId: "cmd-move-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 1,
    patch: { type: "move-note", inputEventId: "member:note:move:1", noteId: "note-1", x: 0.6, y: 0.4 },
    nowMs: 3
  });
  assert.equal(moved.result.accepted, true);
  const movedState = moved.room.mediaObjects.objects["sticky-board-1"]?.state as { notes?: Array<{ x?: number; y?: number }> } | undefined;
  assert.equal(movedState?.notes?.[0]?.x, 0.6);
  assert.equal(movedState?.notes?.[0]?.y, 0.4);

  const stale = patchMediaObjectState(moved.room, "member", {
    commandId: "cmd-stale-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 1,
    patch: { type: "update-note", inputEventId: "member:note:update:1", noteId: "note-1", text: "stale" },
    nowMs: 4
  });
  assert.equal(stale.result.accepted, false);
  assert.equal(stale.result.blockedReason, "revision-mismatch");

  const guestRoom = joinRoom(moved.room, "guest");
  const guestEdit = patchMediaObjectState(guestRoom, "guest", {
    commandId: "cmd-guest-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 2,
    patch: { type: "update-note", inputEventId: "guest:note:update:1", noteId: "note-1", text: "guest edit" },
    nowMs: 5
  });
  assert.equal(guestEdit.result.accepted, false);
  assert.equal(guestEdit.result.permission, "markdown-board.edit");
  assert.equal(guestEdit.result.blockedReason, "missing-permission");

  const deleted = patchMediaObjectState(moved.room, "member", {
    commandId: "cmd-delete-note",
    surfaceId: "debug-main",
    objectId: "sticky-board-1",
    expectedRevision: 2,
    patch: { type: "delete-note", inputEventId: "member:note:delete:1", noteId: "note-1" },
    nowMs: 6
  });
  assert.equal(deleted.result.accepted, true);
  assert.equal((deleted.room.mediaObjects.objects["sticky-board-1"]?.state as { notes?: unknown[] } | undefined)?.notes?.length, 0);
});

test("remote-browser object opens URL, streams input, and enforces controller lock", () => {
  const hostRoom = joinRoom(createRoomState("demo"), "host", { role: "host" });
  const created = createMediaObject(hostRoom, "host", {
    commandId: "cmd-create-browser",
    surfaceId: "debug-main",
    objectType: "remote-browser",
    objectId: "browser-1",
    nowMs: 1
  });
  assert.equal(created.result.accepted, true);

  const opened = patchMediaObjectState(created.room, "host", {
    commandId: "cmd-open",
    surfaceId: "debug-main",
    objectId: "browser-1",
    expectedRevision: 0,
    patch: {
      type: "open-url",
      url: "https://example.com/remote-browser-demo.html",
      inputEventId: "host:open:1"
    },
    nowMs: 2
  });
  assert.equal(opened.result.accepted, true);
  assert.equal(opened.result.permission, "remote-browser.open-url");
  const openedState = opened.room.mediaObjects.objects["browser-1"]?.state as {
    status?: string;
    controllerParticipantId?: string;
    executorSessionId?: string;
    executorInstanceId?: string;
    frameStreamId?: string;
    mediaParticipantId?: string;
    mediaTrackSid?: string;
    audioTrackSid?: string;
    currentUrl?: string;
  } | undefined;
  assert.equal(openedState?.status, "loading");
  assert.equal(openedState?.controllerParticipantId, "host");
  assert.equal(openedState?.executorSessionId, "remote-browser:browser-1");
  assert.equal(openedState?.executorInstanceId, "remote-browser:browser-1:instance:1");
  assert.equal(openedState?.frameStreamId, undefined);
  assert.equal(openedState?.mediaParticipantId, "remote-browser:browser-1:instance:1");
  assert.equal(openedState?.mediaTrackSid, undefined);
  assert.equal(openedState?.audioTrackSid, undefined);
  assert.equal(openedState?.currentUrl, "https://example.com/remote-browser-demo.html");

  const staleGeneration = patchRemoteBrowserExecutorState(opened.room, {
    commandId: "cmd-stale-generation",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:stale",
    patch: { type: "mark-publishing", mediaParticipantId: "remote-browser:browser-1", inputEventId: "executor:stale:1" },
    nowMs: 3
  });
  assert.equal(staleGeneration.result.accepted, false);
  assert.equal(staleGeneration.result.blockedReason, "invalid-patch");

  const publishing = patchRemoteBrowserExecutorState(opened.room, {
    commandId: "cmd-publishing",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:1",
    patch: {
      type: "mark-publishing",
      mediaParticipantId: "remote-browser:browser-1:instance:1",
      inputEventId: "executor:publishing:1"
    },
    nowMs: 3
  });
  assert.equal(publishing.result.accepted, true);
  assert.equal((publishing.room.mediaObjects.objects["browser-1"]?.state as { status?: string; streamUpdatedAtMs?: number } | undefined)?.status, "publishing");
  assert.equal((publishing.room.mediaObjects.objects["browser-1"]?.state as { streamUpdatedAtMs?: number } | undefined)?.streamUpdatedAtMs, 3);

  const active = patchRemoteBrowserExecutorState(publishing.room, {
    commandId: "cmd-browser-active",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:1",
    patch: {
      type: "mark-active",
      mediaParticipantId: "remote-browser:browser-1:instance:1",
      mediaTrackSid: "TR_VP",
      audioTrackSid: "TR_AUDIO",
      mediaSourceRect: { x: 12.345, y: 34.567, width: 640.111, height: 360.222, viewportWidth: 1280, viewportHeight: 720 },
      inputEventId: "executor:active:1"
    },
    nowMs: 4
  });
  assert.equal(active.result.accepted, true);
  const activeRemoteBrowserState = active.room.mediaObjects.objects["browser-1"]?.state as {
    status?: string;
    mediaTrackSid?: string;
    audioTrackSid?: string;
    mediaSourceRect?: { x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number };
    loadedAtMs?: number;
    streamStartedAtMs?: number;
  } | undefined;
  assert.equal(activeRemoteBrowserState?.status, "active");
  assert.equal(activeRemoteBrowserState?.mediaTrackSid, "TR_VP");
  assert.equal(activeRemoteBrowserState?.audioTrackSid, "TR_AUDIO");
  assert.deepEqual(activeRemoteBrowserState?.mediaSourceRect, { x: 12.35, y: 34.57, width: 640.11, height: 360.22, viewportWidth: 1280, viewportHeight: 720 });
  assert.equal(activeRemoteBrowserState?.loadedAtMs, 4);
  assert.equal(activeRemoteBrowserState?.streamStartedAtMs, 4);

  const staleInput = patchMediaObjectState(active.room, "host", {
    commandId: "cmd-input-stale-revision",
    surfaceId: "debug-main",
    objectId: "browser-1",
    expectedRevision: 0,
    patch: {
      type: "pointer",
      inputEventId: "host:pointer:1",
      event: {
        eventId: "host:pointer:1",
        roomId: "demo",
        surfaceId: "debug-main",
        objectId: "browser-1",
        participantId: "host",
        source: "mouse",
        kind: "click",
        uv: { u: 0.5, v: 0.5 },
        pixel: { x: 960, y: 540 },
        clientTimeMs: 3,
        seq: 1
      }
    },
    nowMs: 5
  });
  assert.equal(staleInput.result.accepted, true);
  assert.equal(staleInput.result.permission, "remote-browser.input");
  assert.equal((staleInput.room.mediaObjects.objects["browser-1"]?.state as { lastInputSeq?: number } | undefined)?.lastInputSeq, 1);

  const inputApplied = patchRemoteBrowserExecutorState(staleInput.room, {
    commandId: "cmd-input-applied",
    surfaceId: "debug-main",
    objectId: "browser-1",
    executorSessionId: "remote-browser:browser-1",
    executorInstanceId: "remote-browser:browser-1:instance:1",
    patch: {
      type: "mark-input-applied",
      input: {
        inputEventId: "host:pointer:1",
        inputType: "pointer",
        eventKind: "click",
        x: 640.123,
        y: 360.456,
        receivedAtMs: 5,
        appliedAtMs: 7,
        status: "applied",
        pageUrl: "https://example.com/remote-browser-demo.html",
        pageClosed: false,
        targetDetail: "target=VIDEO;events=pointermove:1"
      },
      inputEventId: "executor:input-applied:1"
    },
    nowMs: 7
  });
  assert.equal(inputApplied.result.accepted, true);
  assert.deepEqual((inputApplied.room.mediaObjects.objects["browser-1"]?.state as { lastExecutorInput?: unknown } | undefined)?.lastExecutorInput, {
    inputEventId: "host:pointer:1",
    inputType: "pointer",
    eventKind: "click",
    x: 640.12,
    y: 360.46,
    receivedAtMs: 5,
    appliedAtMs: 7,
    status: "applied",
    pageUrl: "https://example.com/remote-browser-demo.html",
    pageClosed: false,
    targetDetail: "target=VIDEO;events=pointermove:1",
    errorDetail: undefined
  });

  const adminRoom = joinRoom(inputApplied.room, "admin", { role: "admin" });
  const adminInput = patchMediaObjectState(adminRoom, "admin", {
    commandId: "cmd-admin-input",
    surfaceId: "debug-main",
    objectId: "browser-1",
    expectedRevision: inputApplied.result.revision ?? 5,
    patch: {
      type: "pointer",
      inputEventId: "admin:pointer:1",
      event: {
        eventId: "admin:pointer:1",
        roomId: "demo",
        surfaceId: "debug-main",
        objectId: "browser-1",
        participantId: "admin",
        source: "mouse",
        kind: "click",
        uv: { u: 0.5, v: 0.5 },
        pixel: { x: 960, y: 540 },
        clientTimeMs: 6,
        seq: 1
      }
    },
    nowMs: 6
  });
  assert.equal(adminInput.result.accepted, false);
  assert.equal(adminInput.result.blockedReason, "invalid-patch");

  const hostLeft = leaveRoom(adminRoom, "host");
  assert.equal(hostLeft.mediaObjects.surfaces["debug-main"]?.activeObjectId, null);
  assert.equal(hostLeft.mediaObjects.objects["browser-1"], undefined);
});

test("authority demotion retires only owned screen shares, frees surfaces and never resurrects them", () => {
  let room = joinRoom(joinRoom(createRoomState("demo"), "speaker", { role: "presenter" }), "other", { role: "host" });
  room = createMediaObject(room, "speaker", { commandId: "own", surfaceId: "debug-main", objectType: "screen-share", objectId: "own", nowMs: 1 }).room;
  room = createMediaObject(room, "other", { commandId: "foreign", surfaceId: "laptop-screen", objectType: "screen-share", objectId: "foreign", nowMs: 2 }).room;
  room = createMediaObject(room, "speaker", { commandId: "board", surfaceId: "whiteboard-wall", objectType: MARKDOWN_BOARD_OBJECT_TYPE, objectId: "board", nowMs: 3 }).room;
  assert.equal(Object.keys(room.mediaObjects.objects).length, 3);
  const next = joinRoom(room, "speaker", { role: "member" });
  assert.equal(next.mediaObjects.objects.own, undefined);
  assert.equal(next.mediaObjects.surfaces["debug-main"]!.activeObjectId, null);
  assert.deepEqual(next.mediaObjects.objects.foreign, room.mediaObjects.objects.foreign);
  assert.deepEqual(next.mediaObjects.objects.board, room.mediaObjects.objects.board);
  assert.equal(room.mediaObjects.surfaces["debug-main"]!.activeObjectId, "own", "original snapshot is immutable");
  assert.deepEqual(joinRoom(next, "speaker", { role: "member" }), next, "repeat reconciliation is idempotent");
  assert.equal(joinRoom(next, "speaker", { role: "presenter" }).mediaObjects.objects.own, undefined);
  assert.equal(createMediaObject(next, "speaker", { commandId: "denied", objectId: "denied", surfaceId: "debug-main", objectType: "screen-share", nowMs: 4 }).result.accepted, false);
});

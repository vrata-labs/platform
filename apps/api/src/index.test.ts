import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";

import { getRoomPermissions, type RoomRole } from "@vrata/shared-types";
import { signRoomSessionToken } from "@vrata/shared-types/session-token";

async function createMultipartDocumentBody(input: { filename: string; contentType: string; body: Buffer; fields?: Record<string, string> }): Promise<{ body: Buffer; contentType: string }> {
  const boundary = `----vrata-doc-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(input.fields ?? {})) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${input.filename}"\r\nContent-Type: ${input.contentType}\r\n\r\n`));
  parts.push(input.body);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

test("room documents API uploads lists downloads selects and soft-deletes with permissions", async () => {
  process.env.VRATA_DISABLE_AUTOSTART = "1";
  process.env.API_PORT = "4052";
  process.env.CONTROL_PLANE_ADMIN_TOKEN = "test-admin-token";
  process.env.STATE_TOKEN_SECRET = "documents-state-secret";
  process.env.DOCUMENT_LOCAL_UPLOAD_ROOT = await mkdtemp(join(tmpdir(), "vrata-documents-"));
  const module = await import("./index.js");
  const server = module.startApiServer(4052);
  const baseUrl = "http://127.0.0.1:4052";
  const jsonHeaders = { "content-type": "application/json" };
  const tokenFor = (role: RoomRole, participantId: string, roomId: string, permissions = getRoomPermissions(role)) => signRoomSessionToken({
    tenantId: "demo-tenant",
    roomId,
    participantId,
    displayName: participantId,
    role,
    roleSource: "trusted",
    permissions,
    sessionId: `${participantId}-session`,
    iat: 100,
    exp: 4_102_444_800,
    jti: `${participantId}-jti`
  }, "documents-state-secret");

  try {
    const roomResponse = await fetch(`${baseUrl}/api/rooms`, {
      method: "POST",
      headers: { ...jsonHeaders, "x-vrata-admin-token": "test-admin-token" },
      body: JSON.stringify({ roomId: "documents-room", tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Documents Room" })
    });
    assert.equal(roomResponse.status, 201);
    const hostToken = tokenFor("host", "documents-host", "documents-room");
    const memberToken = tokenFor("member", "documents-member", "documents-room");
    const guestToken = tokenFor("guest", "documents-guest", "documents-room");

    const unsupported = await createMultipartDocumentBody({ filename: "page.html", contentType: "text/html", body: Buffer.from("<html></html>") });
    const unsupportedResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      method: "POST",
      headers: { "content-type": unsupported.contentType, "authorization": `Bearer ${hostToken}` },
      body: new Uint8Array(unsupported.body)
    });
    assert.equal(unsupportedResponse.status, 400);
    assert.equal(((await unsupportedResponse.json()) as { error?: string }).error, "unsupported_document_mime");

    const corruptBody = await createMultipartDocumentBody({ filename: "corrupt.pdf", contentType: "application/pdf", body: Buffer.from("%PDF-1.4\nnot-a-page-tree") });
    const corruptResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      method: "POST",
      headers: { "content-type": corruptBody.contentType, "authorization": `Bearer ${hostToken}` },
      body: new Uint8Array(corruptBody.body)
    });
    assert.equal(corruptResponse.status, 422);
    assert.equal(((await corruptResponse.json()) as { error?: string }).error, "corrupt_pdf");

    const pdf = await PDFDocument.create();
    pdf.setTitle("Meeting slides");
    pdf.addPage([640, 360]);
    pdf.addPage([640, 360]);
    const pdfBytes = Buffer.from(await pdf.save());
    const uploadBody = await createMultipartDocumentBody({ filename: "meeting.pdf", contentType: "application/pdf", body: pdfBytes });
    const uploadResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      method: "POST",
      headers: { "content-type": uploadBody.contentType, "authorization": `Bearer ${hostToken}` },
      body: new Uint8Array(uploadBody.body)
    });
    assert.equal(uploadResponse.status, 201);
    const uploaded = (await uploadResponse.json()) as { document: { documentId: string; filename: string; contentType: string; sizeBytes: number; downloadUrl: string; presentationUrl: string; metadata?: { kind?: string; pageCount?: number; title?: string | null } } };
    assert.equal(uploaded.document.filename, "meeting.pdf");
    assert.equal(uploaded.document.contentType, "application/pdf");
    assert.equal(uploaded.document.sizeBytes, pdfBytes.byteLength);
    assert.deepEqual(uploaded.document.metadata, {
      kind: "pdf",
      pageCount: 2,
      title: "Meeting slides",
      author: null,
      firstPageWidthPt: 640,
      firstPageHeightPt: 360
    });

    const presentationBeforeSelection = await fetch(`${baseUrl}${uploaded.document.presentationUrl}`, {
      headers: { "authorization": `Bearer ${guestToken}` }
    });
    assert.equal(presentationBeforeSelection.status, 404);

    const listResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      headers: { "authorization": `Bearer ${memberToken}` }
    });
    assert.equal(listResponse.status, 200);
    const listed = (await listResponse.json()) as { items: Array<{ documentId: string; filename: string }> };
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]?.filename, "meeting.pdf");

    const guestDenied = await fetch(`${baseUrl}${uploaded.document.downloadUrl}`, {
      headers: { "authorization": `Bearer ${guestToken}` }
    });
    assert.equal(guestDenied.status, 403);
    assert.equal(((await guestDenied.json()) as { permission?: string }).permission, "document.download");

    const memberDownload = await fetch(`${baseUrl}${uploaded.document.downloadUrl}`, {
      headers: { "authorization": `Bearer ${memberToken}` }
    });
    assert.equal(memberDownload.status, 200);
    assert.equal(Buffer.from(await memberDownload.arrayBuffer()).toString("utf8"), pdfBytes.toString("utf8"));

    const memberSurfaceDenied = await fetch(`${baseUrl}/api/rooms/documents-room/documents/${uploaded.document.documentId}/surface`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${memberToken}` },
      body: JSON.stringify({ surfaceId: "debug-main" })
    });
    assert.equal(memberSurfaceDenied.status, 403);
    assert.equal(((await memberSurfaceDenied.json()) as { permission?: string }).permission, "document.present");

    const surfaceResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents/${uploaded.document.documentId}/surface`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${hostToken}` },
      body: JSON.stringify({ surfaceId: "debug-main" })
    });
    assert.equal(surfaceResponse.status, 200);
    assert.equal(((await surfaceResponse.json()) as { document: { linkedSurfaceId?: string | null } }).document.linkedSurfaceId, "debug-main");

    const guestPresentation = await fetch(`${baseUrl}${uploaded.document.presentationUrl}`, {
      headers: { "authorization": `Bearer ${guestToken}` }
    });
    assert.equal(guestPresentation.status, 200);
    assert.equal(guestPresentation.headers.get("content-disposition")?.startsWith("inline;"), true);
    assert.equal(Buffer.compare(Buffer.from(await guestPresentation.arrayBuffer()), pdfBytes), 0);

    const deleteDenied = await fetch(`${baseUrl}/api/rooms/documents-room/documents/${uploaded.document.documentId}`, {
      method: "DELETE",
      headers: { "authorization": `Bearer ${memberToken}` }
    });
    assert.equal(deleteDenied.status, 403);

    const deleteResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents/${uploaded.document.documentId}`, {
      method: "DELETE",
      headers: { "authorization": `Bearer ${hostToken}` }
    });
    assert.equal(deleteResponse.status, 200);
    await assert.rejects(readFile(join(process.env.DOCUMENT_LOCAL_UPLOAD_ROOT!, "documents", "demo-tenant", "documents-room", uploaded.document.documentId, "meeting.pdf")));

    const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAD0lEQVR4AWISW+z1H4QBAAAA///iIMP1AAAABklEQVQDAA/LBAeJ81I+AAAAAElFTkSuQmCC", "base64");
    const imageBody = await createMultipartDocumentBody({ filename: "pixel.png", contentType: "image/png", body: pngBytes });
    const imageUploadResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      method: "POST",
      headers: { "content-type": imageBody.contentType, "authorization": `Bearer ${hostToken}` },
      body: new Uint8Array(imageBody.body)
    });
    assert.equal(imageUploadResponse.status, 201);
    const imageUpload = (await imageUploadResponse.json()) as { document: { documentId: string; contentUrl: string; metadata: { kind: string; widthPx: number; heightPx: number; metadataSource: string } } };
    assert.deepEqual(imageUpload.document.metadata, { kind: "image", widthPx: 2, heightPx: 1, metadataSource: "server" });
    const imageBeforeSelection = await fetch(`${baseUrl}${imageUpload.document.contentUrl}`, { headers: { "authorization": `Bearer ${guestToken}` } });
    assert.equal(imageBeforeSelection.status, 404);
    const imageSurfaceResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents/${imageUpload.document.documentId}/surface`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${hostToken}` },
      body: JSON.stringify({ surfaceId: "debug-main" })
    });
    assert.equal(imageSurfaceResponse.status, 200);
    const imageContentResponse = await fetch(`${baseUrl}${imageUpload.document.contentUrl}`, { headers: { "authorization": `Bearer ${guestToken}` } });
    assert.equal(imageContentResponse.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await imageContentResponse.arrayBuffer()), pngBytes), 0);

    const mp4Bytes = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(12)]);
    const invalidVideoBody = await createMultipartDocumentBody({ filename: "clip.mp4", contentType: "video/mp4", body: mp4Bytes });
    const invalidVideoResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      method: "POST",
      headers: { "content-type": invalidVideoBody.contentType, "authorization": `Bearer ${hostToken}` },
      body: new Uint8Array(invalidVideoBody.body)
    });
    assert.equal(invalidVideoResponse.status, 422);
    assert.equal(((await invalidVideoResponse.json()) as { error: string }).error, "video_metadata_missing");
    const videoBody = await createMultipartDocumentBody({
      filename: "clip.mp4",
      contentType: "video/mp4",
      body: mp4Bytes,
      fields: { mediaWidthPx: "640", mediaHeightPx: "360", mediaDurationMs: "5000" }
    });
    const videoUploadResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      method: "POST",
      headers: { "content-type": videoBody.contentType, "authorization": `Bearer ${hostToken}` },
      body: new Uint8Array(videoBody.body)
    });
    assert.equal(videoUploadResponse.status, 201);
    const videoUpload = (await videoUploadResponse.json()) as { document: { documentId: string; contentUrl: string; metadata: { kind: string; widthPx: number; heightPx: number; durationMs: number; container: string; metadataSource: string } } };
    assert.deepEqual(videoUpload.document.metadata, { kind: "video", widthPx: 640, heightPx: 360, durationMs: 5000, container: "mp4", metadataSource: "browser" });
    const videoSurfaceResponse = await fetch(`${baseUrl}/api/rooms/documents-room/documents/${videoUpload.document.documentId}/surface`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${hostToken}` },
      body: JSON.stringify({ surfaceId: "debug-main" })
    });
    assert.equal(videoSurfaceResponse.status, 200);
    const videoContentResponse = await fetch(`${baseUrl}${videoUpload.document.contentUrl}`, { headers: { "authorization": `Bearer ${guestToken}` } });
    assert.equal(videoContentResponse.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await videoContentResponse.arrayBuffer()), mp4Bytes), 0);

    for (const documentId of [imageUpload.document.documentId, videoUpload.document.documentId]) {
      const response = await fetch(`${baseUrl}/api/rooms/documents-room/documents/${documentId}`, {
        method: "DELETE",
        headers: { "authorization": `Bearer ${hostToken}` }
      });
      assert.equal(response.status, 200);
    }

    const listAfterDelete = await fetch(`${baseUrl}/api/rooms/documents-room/documents`, {
      headers: { "authorization": `Bearer ${memberToken}` }
    });
    assert.equal(listAfterDelete.status, 200);
    assert.deepEqual(((await listAfterDelete.json()) as { items: unknown[] }).items, []);

    const metricsResponse = await fetch(`${baseUrl}/metrics`);
    assert.equal(metricsResponse.status, 200);
    const metricsText = await metricsResponse.text();
    assert.match(metricsText, /vrata_documents_uploaded_total\{mime="application\/pdf",result="success"\} 1/);
    assert.match(metricsText, /vrata_document_downloads_total 1/);
    assert.match(metricsText, /vrata_document_permission_denied_total 3/);
    assert.match(metricsText, /vrata_pdf_validation_failures_total\{reason="corrupt_pdf"\} 1/);
    assert.match(metricsText, /vrata_document_presentation_content_total\{result="success"\} 1/);
    assert.match(metricsText, /vrata_documents_uploaded_total\{mime="image\/png",result="success"\} 1/);
    assert.match(metricsText, /vrata_documents_uploaded_total\{mime="video\/mp4",result="success"\} 1/);
    assert.match(metricsText, /vrata_document_media_validation_failures_total\{kind="video",reason="video_metadata_missing"\} 1/);
    assert.match(metricsText, /vrata_document_media_content_total\{kind="image",result="success"\} 1/);
    assert.match(metricsText, /vrata_document_media_content_total\{kind="video",result="success"\} 1/);
    assert.match(metricsText, /vrata_document_blob_deletes_total\{result="success"\} 3/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(process.env.DOCUMENT_LOCAL_UPLOAD_ROOT!, { recursive: true, force: true });
    delete process.env.VRATA_DISABLE_AUTOSTART;
    delete process.env.API_PORT;
    delete process.env.CONTROL_PLANE_ADMIN_TOKEN;
    delete process.env.STATE_TOKEN_SECRET;
    delete process.env.DOCUMENT_LOCAL_UPLOAD_ROOT;
  }
});

test("personal room API creates owner-only room with invite guest and persisted pose", async () => {
  process.env.VRATA_DISABLE_AUTOSTART = "1";
  process.env.API_PORT = "4054";
  process.env.CONTROL_PLANE_ADMIN_TOKEN = "test-admin-token";
  process.env.STATE_TOKEN_SECRET = "personal-state-secret";
  const module = await import("./index.js");
  const server = module.startApiServer(4054);
  const baseUrl = "http://127.0.0.1:4054";
  const jsonHeaders = { "content-type": "application/json" };

  try {
    const createResponse = await fetch(`${baseUrl}/api/personal-room`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ participantId: "owner-019", displayName: "Owner 019" })
    });
    assert.equal(createResponse.status, 201);
    const created = (await createResponse.json()) as { room: { roomId: string; roomType?: string; ownerParticipantId?: string | null; visibility?: string; guestAllowed?: boolean }; roomLink: string };
    assert.equal(created.room.roomType, "personal");
    assert.equal(created.room.ownerParticipantId, "owner-019");
    assert.equal(created.room.visibility, "private");
    assert.equal(created.room.guestAllowed, false);

    const openAgainResponse = await fetch(`${baseUrl}/api/personal-room`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ participantId: "owner-019", displayName: "Owner 019" })
    });
    assert.equal(openAgainResponse.status, 200);
    assert.equal(((await openAgainResponse.json()) as { room: { roomId: string } }).room.roomId, created.room.roomId);

    const ownerTokenResponse = await fetch(`${baseUrl}/api/tokens/state`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ roomId: created.room.roomId, participantId: "owner-019", displayName: "Owner 019" })
    });
    assert.equal(ownerTokenResponse.status, 200);
    const ownerTokenPayload = (await ownerTokenResponse.json()) as { token: string; role: string; access: { canManageRoomSession?: boolean } };
    assert.equal(ownerTokenPayload.role, "host");
    assert.equal(ownerTokenPayload.access.canManageRoomSession, true);

    const deniedResponse = await fetch(`${baseUrl}/api/tokens/state`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ roomId: created.room.roomId, participantId: "other-019", displayName: "Other 019" })
    });
    assert.equal(deniedResponse.status, 403);
    assert.equal(((await deniedResponse.json()) as { reason?: string }).reason, "invite_required");

    const inviteResponse = await fetch(`${baseUrl}/api/rooms/${created.room.roomId}/invites`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${ownerTokenPayload.token}` },
      body: JSON.stringify({ expiresInSeconds: 300, role: "guest" })
    });
    assert.equal(inviteResponse.status, 201);
    const inviteToken = new URL(((await inviteResponse.json()) as { inviteLink: string }).inviteLink).searchParams.get("invite");
    assert.ok(inviteToken);

    const guestTokenResponse = await fetch(`${baseUrl}/api/tokens/state`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ roomId: created.room.roomId, participantId: "guest-019", displayName: "Guest 019", inviteToken })
    });
    assert.equal(guestTokenResponse.status, 200);
    const guestTokenPayload = (await guestTokenResponse.json()) as { token: string; role: string };
    assert.equal(guestTokenPayload.role, "guest");

    const guestStateResponse = await fetch(`${baseUrl}/api/rooms/${created.room.roomId}/personal-state`, {
      headers: { "authorization": `Bearer ${guestTokenPayload.token}` }
    });
    assert.equal(guestStateResponse.status, 403);
    assert.equal(((await guestStateResponse.json()) as { reason?: string }).reason, "owner_required");

    const saveStateResponse = await fetch(`${baseUrl}/api/rooms/${created.room.roomId}/personal-state`, {
      method: "PUT",
      headers: { ...jsonHeaders, "authorization": `Bearer ${ownerTokenPayload.token}` },
      body: JSON.stringify({ lastPose: { position: { x: 1.25, y: 0, z: 4.5 }, yaw: 0.7, pitch: -0.2 } })
    });
    assert.equal(saveStateResponse.status, 200);
    assert.equal(((await saveStateResponse.json()) as { state: { lastPose?: { updatedBy?: string | null } } }).state.lastPose?.updatedBy, "owner-019");

    const loadStateResponse = await fetch(`${baseUrl}/api/rooms/${created.room.roomId}/personal-state`, {
      headers: { "authorization": `Bearer ${ownerTokenPayload.token}` }
    });
    assert.equal(loadStateResponse.status, 200);
    const loadedState = (await loadStateResponse.json()) as { state: { lastPose?: { position: { x: number; z: number }; yaw: number } } };
    assert.equal(loadedState.state.lastPose?.position.x, 1.25);
    assert.equal(loadedState.state.lastPose?.position.z, 4.5);
    assert.equal(loadedState.state.lastPose?.yaw, 0.7);

    const notesResponse = await fetch(`${baseUrl}/api/rooms/${created.room.roomId}/notes/shared`, {
      method: "PUT",
      headers: { ...jsonHeaders, "authorization": `Bearer ${ownerTokenPayload.token}` },
      body: JSON.stringify({ content: "personal note" })
    });
    assert.equal(notesResponse.status, 201);

    const documentsResponse = await fetch(`${baseUrl}/api/rooms/${created.room.roomId}/documents`, {
      headers: { "authorization": `Bearer ${ownerTokenPayload.token}` }
    });
    assert.equal(documentsResponse.status, 200);

    const publicRoomsResponse = await fetch(`${baseUrl}/api/rooms`);
    assert.equal(publicRoomsResponse.status, 200);
    const publicRooms = (await publicRoomsResponse.json()) as { items: Array<{ roomId: string }> };
    assert.equal(publicRooms.items.some((room) => room.roomId === created.room.roomId), false);

    const metricsResponse = await fetch(`${baseUrl}/metrics`);
    assert.equal(metricsResponse.status, 200);
    const metricsText = await metricsResponse.text();
    assert.match(metricsText, /vrata_personal_rooms_created_total 1/);
    assert.match(metricsText, /vrata_personal_room_access_denied_total\{reason="invite_required"\} 1/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    delete process.env.VRATA_DISABLE_AUTOSTART;
    delete process.env.API_PORT;
    delete process.env.CONTROL_PLANE_ADMIN_TOKEN;
    delete process.env.STATE_TOKEN_SECRET;
  }
});

test("host controls enforce lock remove transfer end and audit", async () => {
  process.env.VRATA_DISABLE_AUTOSTART = "1";
  process.env.API_PORT = "4048";
  process.env.CONTROL_PLANE_ADMIN_TOKEN = "test-admin-token";
  process.env.STATE_TOKEN_SECRET = "host-controls-secret";
  const module = await import("./index.js");
  const server = module.startApiServer(4048);
  const baseUrl = "http://127.0.0.1:4048";
  const jsonHeaders = { "content-type": "application/json" };
  const adminHeaders = { ...jsonHeaders, "x-vrata-admin-token": "test-admin-token" };

  const createInvite = async (roomId: string, role: RoomRole) => {
    const response = await fetch(`${baseUrl}/api/rooms/${roomId}/invites`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ expiresInSeconds: 300, role })
    });
    assert.equal(response.status, 201);
    const payload = (await response.json()) as { inviteLink: string };
    return new URL(payload.inviteLink).searchParams.get("invite") ?? "";
  };
  const issueToken = async (roomId: string, participantId: string, role: RoomRole) => {
    const inviteToken = await createInvite(roomId, role);
    const response = await fetch(`${baseUrl}/api/tokens/state`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ roomId, participantId, displayName: participantId, inviteToken })
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { token: string; role: RoomRole; access: { canManageRoomSession?: boolean; canStartScreenShare?: boolean; canCreateRemoteBrowser?: boolean } };
  };
  const putPresence = async (roomId: string, participantId: string, token: string, role: RoomRole) => {
    const response = await fetch(`${baseUrl}/api/rooms/${roomId}/presence/${participantId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "authorization": `Bearer ${token}` },
      body: JSON.stringify({
        participantId,
        displayName: participantId,
        role,
        mode: "desktop",
        rootTransform: { x: 0, y: 0, z: 0 },
        muted: true,
        activeMedia: { audio: false, screenShare: false },
        updatedAt: new Date().toISOString()
      })
    });
    assert.equal(response.status, 200);
  };

  try {
    const createRoomResponse = await fetch(`${baseUrl}/api/rooms`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Host Controls", visibility: "private" })
    });
    assert.equal(createRoomResponse.status, 201);
    const room = (await createRoomResponse.json()) as { roomId: string };

    const host = await issueToken(room.roomId, "host-1", "host");
    assert.equal(host.role, "host");
    assert.equal(host.access.canManageRoomSession, true);
    await putPresence(room.roomId, "host-1", host.token, "host");

    const guest = await issueToken(room.roomId, "guest-1", "guest");
    await putPresence(room.roomId, "guest-1", guest.token, "guest");
    const member = await issueToken(room.roomId, "member-1", "member");
    await putPresence(room.roomId, "member-1", member.token, "member");

    const memberRemoveHost = await fetch(`${baseUrl}/api/rooms/${room.roomId}/participants/host-1/remove`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${member.token}` }
    });
    assert.equal(memberRemoveHost.status, 403);

    const memberGrantSelf = await fetch(`${baseUrl}/api/rooms/${room.roomId}/presenters/member-1/grant`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${member.token}` }
    });
    assert.equal(memberGrantSelf.status, 403);

    const grantPresenter = await fetch(`${baseUrl}/api/rooms/${room.roomId}/presenters/member-1/grant`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` }
    });
    assert.equal(grantPresenter.status, 200);
    assert.equal(((await grantPresenter.json()) as { presenterParticipantId?: string }).presenterParticipantId, "member-1");

    const presenterStatus = await fetch(`${baseUrl}/api/rooms/${room.roomId}/session-control`, {
      headers: { "authorization": `Bearer ${member.token}` }
    });
    assert.equal(presenterStatus.status, 200);
    const presenterPayload = (await presenterStatus.json()) as { role?: RoomRole; token?: string; access?: { canManageRoomSession?: boolean; canStartScreenShare?: boolean; canCreateRemoteBrowser?: boolean }; state?: { presenterParticipantId?: string | null } };
    assert.equal(presenterPayload.role, "presenter");
    assert.equal(presenterPayload.state?.presenterParticipantId, "member-1");
    assert.equal(presenterPayload.access?.canStartScreenShare, true);
    assert.equal(presenterPayload.access?.canCreateRemoteBrowser, true);
    assert.equal(presenterPayload.access?.canManageRoomSession, false);
    assert.equal(typeof presenterPayload.token, "string");

    const presenterLock = await fetch(`${baseUrl}/api/rooms/${room.roomId}/session-control/lock`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${presenterPayload.token}` }
    });
    assert.equal(presenterLock.status, 403);

    const presenterMetrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(presenterMetrics.status, 200);
    const presenterMetricsText = await presenterMetrics.text();
    assert.match(presenterMetricsText, /vrata_presenter_changes_total\{action="grant",result="denied"\} 1/);
    assert.match(presenterMetricsText, /vrata_presenter_changes_total\{action="grant",result="allowed"\} 1/);
    assert.match(presenterMetricsText, /vrata_active_presenter_sessions 1/);

    const revokePresenter = await fetch(`${baseUrl}/api/rooms/${room.roomId}/presenters/member-1/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` }
    });
    assert.equal(revokePresenter.status, 200);
    assert.equal(((await revokePresenter.json()) as { presenterParticipantId?: string | null }).presenterParticipantId, null);

    const revokedStatus = await fetch(`${baseUrl}/api/rooms/${room.roomId}/session-control`, {
      headers: { "authorization": `Bearer ${presenterPayload.token}` }
    });
    assert.equal(revokedStatus.status, 200);
    const revokedPayload = (await revokedStatus.json()) as { role?: RoomRole; access?: { canStartScreenShare?: boolean }; state?: { presenterParticipantId?: string | null } };
    assert.equal(revokedPayload.role, "member");
    assert.equal(revokedPayload.access?.canStartScreenShare, false);
    assert.equal(revokedPayload.state?.presenterParticipantId, null);

    const revokedMetrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(revokedMetrics.status, 200);
    const revokedMetricsText = await revokedMetrics.text();
    assert.match(revokedMetricsText, /vrata_presenter_changes_total\{action="revoke",result="allowed"\} 1/);
    assert.match(revokedMetricsText, /vrata_active_presenter_sessions 0/);

    const removeGuest = await fetch(`${baseUrl}/api/rooms/${room.roomId}/participants/guest-1/remove`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` }
    });
    assert.equal(removeGuest.status, 200);
    const removedGuestState = await fetch(`${baseUrl}/api/tokens/state`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${guest.token}` },
      body: JSON.stringify({ roomId: room.roomId, participantId: "guest-1", displayName: "guest-1" })
    });
    assert.equal(removedGuestState.status, 403);
    assert.equal(((await removedGuestState.json()) as { reason?: string }).reason, "participant_removed");

    const lockResponse = await fetch(`${baseUrl}/api/rooms/${room.roomId}/session-control/lock`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` }
    });
    assert.equal(lockResponse.status, 200);
    assert.ok(((await lockResponse.json()) as { state: { lockedAt?: string | null } }).state.lockedAt);

    const lockedGuest = await fetch(`${baseUrl}/api/tokens/state`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ roomId: room.roomId, participantId: "guest-locked", displayName: "guest-locked", inviteToken: await createInvite(room.roomId, "guest") })
    });
    assert.equal(lockedGuest.status, 403);
    assert.equal(((await lockedGuest.json()) as { reason?: string }).reason, "room_locked");

    const unlockResponse = await fetch(`${baseUrl}/api/rooms/${room.roomId}/session-control/unlock`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` }
    });
    assert.equal(unlockResponse.status, 200);
    assert.equal(((await unlockResponse.json()) as { state: { lockedAt?: string | null } }).state.lockedAt, null);

    const nextHostBase = await issueToken(room.roomId, "guest-2", "guest");
    await putPresence(room.roomId, "guest-2", nextHostBase.token, "guest");
    const grantNextHostPresenter = await fetch(`${baseUrl}/api/rooms/${room.roomId}/presenters/guest-2/grant`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` }
    });
    assert.equal(grantNextHostPresenter.status, 200);
    const transferResponse = await fetch(`${baseUrl}/api/rooms/${room.roomId}/host/transfer`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` },
      body: JSON.stringify({ participantId: "guest-2" })
    });
    assert.equal(transferResponse.status, 200);
    const transferPayload = (await transferResponse.json()) as { hostParticipantId?: string; state?: { presenterParticipantId?: string | null } };
    assert.equal(transferPayload.hostParticipantId, "guest-2");
    assert.equal(transferPayload.state?.presenterParticipantId, null);

    const transferMetrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(transferMetrics.status, 200);
    assert.match(await transferMetrics.text(), /vrata_active_presenter_sessions 0/);

    const promotedStatus = await fetch(`${baseUrl}/api/rooms/${room.roomId}/session-control`, {
      headers: { "authorization": `Bearer ${nextHostBase.token}` }
    });
    assert.equal(promotedStatus.status, 200);
    const promotedPayload = (await promotedStatus.json()) as { role?: string; token?: string; access?: { canManageRoomSession?: boolean } };
    assert.equal(promotedPayload.role, "host");
    assert.equal(promotedPayload.access?.canManageRoomSession, true);
    assert.equal(typeof promotedPayload.token, "string");

    const oldHostRemove = await fetch(`${baseUrl}/api/rooms/${room.roomId}/participants/member-1/remove`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${host.token}` }
    });
    assert.equal(oldHostRemove.status, 403);

    const endResponse = await fetch(`${baseUrl}/api/rooms/${room.roomId}/session-control/end`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${promotedPayload.token}` }
    });
    assert.equal(endResponse.status, 200);
    assert.ok(((await endResponse.json()) as { state: { endedAt?: string | null } }).state.endedAt);

    const endedState = await fetch(`${baseUrl}/api/tokens/state`, {
      method: "POST",
      headers: { ...jsonHeaders, "authorization": `Bearer ${nextHostBase.token}` },
      body: JSON.stringify({ roomId: room.roomId, participantId: "guest-2", displayName: "guest-2" })
    });
    assert.equal(endedState.status, 403);
    assert.equal(((await endedState.json()) as { reason?: string }).reason, "session_ended");

    const auditResponse = await fetch(`${baseUrl}/api/audit/control-plane`, {
      headers: { "x-vrata-admin-token": "test-admin-token" }
    });
    assert.equal(auditResponse.status, 200);
    const auditPayload = (await auditResponse.json()) as { items: Array<{ action?: string; result?: string; reason?: string }> };
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.participant.remove" && item.result === "allowed"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.lock" && item.result === "allowed"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.presenter.grant" && item.result === "allowed"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.presenter.revoke" && item.result === "allowed"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.host.transfer" && item.result === "allowed"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.end" && item.result === "allowed"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.presenter.grant" && item.result === "denied"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "room.session-control.participant.remove" && item.result === "denied"), true);
    assert.equal(auditPayload.items.some((item) => item.action === "invite.use" && item.result === "denied" && item.reason === "room_locked"), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    delete process.env.VRATA_DISABLE_AUTOSTART;
    delete process.env.API_PORT;
    delete process.env.CONTROL_PLANE_ADMIN_TOKEN;
    delete process.env.STATE_TOKEN_SECRET;
  }
});

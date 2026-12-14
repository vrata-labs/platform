# API Contracts

## Overview

The API layer starts as the boundary between runtime, room state, and media services. `M0` contracts are intentionally narrow and versioned through manifest schema.

## Endpoints

### `GET /health`

Returns service liveness for local and staging smoke checks.

Response:

```json
{
  "status": "ok",
  "service": "api",
  "port": 4000
}
```

Once identity floor 2 is active, `features.identityProtocolVersion` is `2`; the runtime uses it to choose how it reads
template defaults before entry and how it requests room access.

### `GET /api/rooms/:roomId/manifest`

Returns the room manifest used by runtime boot.

Response shape:

```json
{
  "schemaVersion": 1,
  "tenantId": "demo-tenant",
  "roomId": "demo-room",
  "template": "meeting-room-basic",
  "features": {
    "voice": true,
    "spatialAudio": true,
    "screenShare": false
  },
  "quality": {
    "default": "desktop-standard",
    "mobile": "mobile-lite",
    "xr": "xr"
  },
  "access": {
    "joinMode": "link",
    "guestAllowed": true
  }
}
```

### `GET /api/rooms/:roomId/prejoin-settings`

Anonymous pre-join read of a room's template settings. The identity boundary does not filter it by path: it answers
only rooms an anonymous guest enters by link (public or unlisted, guests allowed, not disabled, not portal-managed).
The settings are copied field by field and carry nothing else of the room.

```json
{
  "roomId": "demo-room",
  "settings": {
    "layout": "meeting",
    "notes": { "enabled": true, "defaultScope": "shared" },
    "audio": { "enabled": true, "spatial": true, "joinMutedByDefault": false, "participantLayout": "round-table" },
    "presentation": { "enabled": true, "surfaceId": "debug-main" }
  }
}
```

`settings` is `null` for such a room without template settings. Every other room, including a missing one, gets
the refusal of an anonymous manifest read: `409 identity_upgrade_required` at floor 2 or for a bound room,
otherwise `404 room_not_found`. At floor 2 the runtime reads this route before the guest screen; at floor 1 it
keeps reading the manifest.

### `POST /api/tokens/state`

Returns a short-lived signed room session token used by runtime, `apps/room-state`, and media token issuing.

Request:

```json
{
  "roomId": "demo-room",
  "participantId": "p1",
  "displayName": "Guest",
  "requestedRole": "guest"
}
```

Response:

```json
{
  "token": "base64url-payload.hmac-signature",
  "expiresInSeconds": 900,
  "sessionId": "session-id",
  "role": "guest",
  "permissions": ["room.join", "audio.join", "surface.view"]
}
```

For legacy (protocol 1) sessions, signed payload claims include `tenantId`, `roomId`, `participantId`, `displayName`, `role`, optional `roleSource`, `permissions`, `sessionId`, `iat`, `exp`, and `jti`. The server normalizes permissions from the signed role when validating the token.

An identity-v2 room session is proof of a server-issued identity, session and epoch in a particular tenant and room. It does not carry the current role or permissions as authority. The server resolves those from current room state in storage. A matching public `participantId` alone cannot reopen or renew an identity. An expired session can be identified as `401 identity_session_expired` only after verifying its signature, scope, participant where specified, and current identity/epoch. That result grants no access. An operation that reads guarded data or changes room state must also check current authority at response release or at the protected write. Expiry or revocation before that point must not release data or commit the effect. See [Identity v2](arch/2026-09-28-room-identity-activation.md).

### `POST /api/tokens/media`

Returns a media-plane join token payload for `LiveKit`.

Requires `Authorization: Bearer <room-session-token>`. The session token must match the requested room and participant. Requested media sources can narrow the grant; the server decides what may be published. A derived credential cannot outlive the original proof or a tighter room cutoff, even if checking current authority takes time. See [Media Plane](media-plane.md#publication-authority).

Request:

```json
{
  "roomId": "demo-room",
  "participantId": "p1",
  "canPublishAudio": true,
  "canPublishVideo": false
}
```

Runtime-mutating endpoints also require the same session token:

- `PUT /api/rooms/:roomId/presence/:participantId`
- `DELETE /api/rooms/:roomId/presence/:participantId`
- `POST /api/rooms/:roomId/diagnostics`
- `PUT /api/rooms/:roomId/xr-telemetry/:participantId`
- `POST /api/tokens/remote-browser-frame`

For presence PUT and DELETE, pass the same optional `connection` query value per tab (16–64 ASCII letters, digits or hyphens). If it is absent or invalid, the session ID is used. Multiple tabs count as one participant; an explicit departure ends only that connection.

Response:

```json
{
  "token": "base64url-encoded-payload",
  "expiresInSeconds": 900,
  "livekitUrl": "ws://localhost:7880"
}
```

### Control-plane AuthN/AuthZ

Control-plane protected actions are deny-by-default. They require either `x-vrata-admin-token: <CONTROL_PLANE_ADMIN_TOKEN>` or `Authorization: Bearer <room-session-token>`.

Only the `CONTROL_PLANE_ADMIN_TOKEN` header is an operator/admin identity. Signed room-session tokens can authorize only explicitly allowed room-scoped actions; a room-session role named `admin` is not treated as a control-plane admin.

Host-owned control-plane actions require a trusted room-session role source. Tokens minted through dev-role query mode are valid runtime tokens but are denied for control-plane host-owned actions.

Missing identity returns `401` with `reason: "missing_identity"`. A valid identity without the declared permission returns `403` with `reason: "permission_denied"`.

The current permission matrix is documented in [`docs/security/permissions.md`](./security/permissions.md). The protected endpoint groups are:

- tenant writes
- room create/update/delete
- host-own-room scene-bundle binding
- asset writes
- scene-bundle writes
- XR telemetry admin/host-own-room reads
- control-plane audit reads

Every protected authorization decision writes a control-plane audit entry with `requestId`, `actor`, `action`, `object`, `permission`, and `result`. Operators can inspect the bounded in-memory log with `GET /api/audit/control-plane` using an admin identity.

### Portal integration API

`/integration/v1/*` is the server-to-server API for a portal-managed deployment. It is disabled unless `VRATA_PORTAL_MANAGED=true`, is not routed by the public ingress, and is described in [`docs/integration-api.md`](./integration-api.md). On such a deployment the state, media and presence endpoints above answer `404 room_not_found` for unknown rooms and `410 access_expired` / `423 room_paused` for managed rooms outside their access window; tokens of managed rooms never outlive the room's effective cutoff.

### Room administrators

These identity-v2 routes require the current owner of a standalone personal or supported standard room. An operator assigns the first standard-room owner; this does not confer personal-room or Host permissions:

| Route | Request and result |
| --- | --- |
| `GET /api/rooms/:roomId/administrators` | `200 {revision, items}`. Each active item has `assignmentId`, `participantId`, `displayName`, `assignedAt`, including participants who have left. |
| `POST /api/rooms/:roomId/administrators` | `{participantId, expectedRevision}`; `201 {assignment, revision}` or `200` with the same shape when the assignment already exists. |
| `POST /api/rooms/:roomId/administrators/:assignmentId/revoke` | `{expectedRevision}`; `200 {assignmentId, revokedAt, revision}`. Repeating a revoke at the current revision returns the original `revokedAt`. |

Use the roster's `revision` as `expectedRevision`. A stale roster produces `409 authority_conflict`, and an unknown target or assignment produces `404`. Identity-v2 admission and the `participant` object of `/session-control` report `isRoomPageOwner` for the current page owner and add `isRoomPageAdministrator: true` for a standard-room page administrator. These page roles grant no meeting permissions in a standard room. Runtime administrator assignments continue to report `isRoomAdministrator: true` and expose `roomAdministratorRevision` in the session response and session-control view. The base role and session authority revision are independent. `canManageRoomAdministrators` marks the owner-only roster controls. `removeProtectedParticipantIds` identifies present personal-room administrators whom the caller may neither remove nor give the host or presenter role. In a standard room, the current host receives only the participant IDs of the active page owner and administrators in `removeOnlyProtectedParticipantIds`; they may still receive meeting roles. The client intersects that list with its visible meeting roster. The list does not report who is online. Both lists are omitted when empty. The view can also disable ownership transfer for addressed custom rooms. Portal roster routes are documented separately in [Integration API](integration-api.md#room-administrator-extension-room-administrator-v1).

With a v2 room session, `GET /session-control` may return `503 identity_authority_unavailable` if the shared database pool has too little capacity or a required read must wait for a database lock. Retry on the next poll; a `503` does not invalidate the session.

### Room notes

- `GET`, `PUT`, and `DELETE /api/rooms/:roomId/notes/{shared|private}` read, save, and delete notes. Reading uses `notes.view`. Shared writes, deletes and restores use `notes.edit`; for private notes the permission is `notes.view` plus the owner check. Every room session is limited to its own room and its own private notes, including Hosts and room administrators. An operator acting with the control-plane token can address private notes with `participantId`; a room session cannot supply another participant's ID.
- A missing or deleted note reads as an empty note. `/versions` exposes the accessible history; `POST .../restore` accepts a `versionId` for that note and creates a new revision. Restoring a version does not rewrite existing history.
- `GET /api/rooms/:roomId/notes/export` applies the same private-note filter before looking up versions. A room session's archive includes shared and its own private notes, including accessible deleted entries and history; the operator export can include all participants' notes. JSON, Markdown and ZIP use the same filter. ZIP contains `room-notes.json`, `room-notes.md`, per-note Markdown files and a `board.json` marker identifying the live board as excluded; it does not export board strokes.
- Identity-v2 reads and exports recheck access before sending bytes. Writes and restores report success after the guarded write. If the commit outcome cannot be established, the audit records uncertainty rather than success or denial.

### Room documents and presentation media

- `GET /api/rooms/:roomId/documents` requires `document.view`.
- `POST /api/rooms/:roomId/documents` requires `document.upload`. PDF, PNG, JPEG, WebP, MP4, and WebM uploads are validated before storage. Images use server-read dimensions; video containers are sniffed and browser-read dimensions/duration are bounded by the server.
- `GET /api/rooms/:roomId/documents/:documentId/download` requires `document.download` and returns an attachment.
- `POST /api/rooms/:roomId/documents/:documentId/surface` requires `document.present`; only validated PDF, image, and video documents can be bound.
- An action authorized by a room administrator assignment uses `surface-guard` instead of `surface`. The binding changes when room-state confirms the selection for the current assignment; the legacy endpoint returns `409 surface_guard_required`.
- `GET /api/rooms/:roomId/documents/:documentId/presentation` requires `surface.view`, returns an inline PDF only while the document is bound, and is used by in-room viewers including guests.
- `GET /api/rooms/:roomId/documents/:documentId/content` requires `surface.view` and returns bounded image/video bytes only while the document is bound.
- `DELETE /api/rooms/:roomId/documents/:documentId` requires `document.delete`. It commits the deletion marker first, then removes matching active PDF/image/video objects through the internal room-state API and deletes the bytes. A cleanup failure returns `503 document_cleanup_unavailable`; the document remains unavailable and an authorized caller can retry DELETE to finish cleanup.
- Document bytes in object storage are read through a signed server-side request. A configured legacy store is used on a confirmed missing object (`404`, or `ENOENT` for a local file). Access denial or storage failure must surface as an error; it does not justify reading a different store or a public object URL.

The `presenter`, `host`, and operator `admin` roles have `document.present`. Members and guests remain view-only for presentation state. Images are limited to 16,384 pixels per dimension and 67 million pixels; videos are limited to four hours. Configure the shared PDF/image/video upload size with `DOCUMENT_UPLOAD_MAX_BYTES` and page count with `PDF_PRESENTATION_MAX_PAGES`. Video delivery intentionally uses the bounded upload blob; adaptive streaming and transcoding are not provided.

## Notes

- Room session tokens are signed with `STATE_TOKEN_SECRET` and expire through the `exp` claim.
- Dev role escalation through `requestedRole` is allowed only when the dev-role query mode is enabled; production-safe configs disable it.
- `schemaVersion` must remain explicit in every manifest.
- Runtime should degrade gracefully if media or XR features are unavailable.

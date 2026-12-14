# Room State Service

## Current baseline

- `apps/room-state` now exposes a lightweight authoritative room-state service over WebSocket.
- `roomId` and `participantId` address a WebSocket connection. In production the socket also needs a valid signed room-session token; the address alone confers no authority.
- The server keeps room state in memory and broadcasts `room_state` snapshots after joins, updates, and disconnects.

## Purpose

- This is the first step away from purely API-polled presence.
- It creates a dedicated state authority for realtime room membership and participant transforms.

## Current shape

- Health endpoint: `/health`
- WebSocket message in:
  - `participant_update`
- WebSocket message out:
  - `room_state`

Media surfaces are included in each full snapshot, together with `serverTimeMs`. The built-in `pdf-presentation`, `image-viewer`, and `video-player` objects store authoritative presentation state. Video state stores a playback position plus a server-time anchor rather than trusting client timestamps. Mutations use the existing revisioned `surface_patch_object_state` command and require `document.present`; viewers receive the same state without control permission.

Document deletion calls `DELETE /api/internal/rooms/:roomId/documents/:documentId/media-objects` with the internal service token. The room-state service removes matching PDF/image/video objects, frees their surfaces, and broadcasts the updated snapshot. The legacy `/presentation` cleanup alias remains accepted during the API/room-state rollout boundary.

Room state is currently process-memory state. Late join is supported while the service remains alive, but active presentation/page state is not restored after a room-state process restart.

### Identity v2 authority

Room-state tracks the administrator revision separately from the base role revision. A delegated surface command keeps the assignment generation it entered with. For an assignment-only session (`roomAdministratorAdmission`), relevant base-role commands also depend on that generation. Reassignment never upgrades a queued command.

The API records delegated mutations through `mark` with `delegatedEffect`. For changes such as a scene effect switch with no document binding, it records a room-level receipt over the same generation and ordinal. Room-state publishes after acceptance. `authorize-administrator` checks current access for a probe or delayed remote-browser start; it is also used in memory mode, where there is no persisted handler.

An ordinary participant transform update cannot change that client's role, permissions, or another participant's state. Surface commands additionally check the permitted object type and the surfaces of the signed template policy; a client cannot extend the allowlist. See [scene-owned media state](scene-bundle-contract.md#logical-state-for-scene-owned-media-surfaces).

### Legacy socket during an identity upgrade

Pose traffic is allowed only within the connection's bounded verification lease. A legacy command that can change room state waits for any in-flight policy poll and then reads policy afresh. A room that now requires v2 closes the legacy socket with `identity_upgrade_required` before dispatching that command. An unavailable authority also closes the socket; an earlier successful poll is not permission to proceed. Coalescing pending pose updates does not reorder them across a state-changing command or across admission generations.

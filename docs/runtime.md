# Runtime

## Current baseline

- Runtime boot fetches room manifest from API.
- Join mode resolves to desktop or mobile on entry and to VR while an immersive session is active.
- Voice session planning fetches media token and `livekitUrl`.
- A compatible browser can enter an immersive WebXR session on the room renderer without leaving the room.

## Current runtime modules

- `apps/runtime-web/src/index.ts`
- `apps/runtime-web/src/voice.ts`
- `apps/runtime-web/src/xr.ts`
- `apps/runtime-web/src/hardening.ts`
- `packages/runtime-core/src/*`

## Entry, language and leaving

- Preflight (`#guest-onboarding`) asks for a display name only; the microphone is requested only by "Check microphone" or "Join Audio". A refused, missing or unusable microphone gets its own message and the guest enters muted. "Enter in VR" appears where an immersive session can start; once the room is ready, one press enters VR (`#vr-ready`), since the session needs a fresh user gesture.
- The critical UI (preflight, room actions and audio, statuses, XR menu, ended and left screens, the session update dialog) is in Russian and English: `apps/runtime-web/src/i18n/`. The language is the tab's choice, then `?lang=`, then the portal cookie `vrata-locale`, then the browser, else English. The switch in the panel changes texts in place; the address and the room session stay.
- "Leave the space" (panel button, XR menu) ends XR, removes the presence, stops media and room-state and goes to the way back from the grant exchange (`returnUrls`, made by the platform from `VRATA_RETURN_TARGETS`, see `docs/integration-api.md`). Without one it shows the left screen with "Return to the space". The tab keeps the way back next to the room identity, so a reload or Back enters the same room again.
- The XR menu opens with B or Y: microphone, "Back to screen" (ends only the XR session, the room stays), "Leave the space" (a second press within four seconds) and "Close". While it is open, locomotion gets a resting input sample. A system end of the XR session keeps the room as well.

## Scene loading and fallback

- Check a reference scene's required surfaces before mounting it or applying its spawn point. Dispose a rejected candidate. If setup fails after attachment, detach and dispose the scene, reset its render profile and restore the requested clean mode and fallback environment.
- Reject invalid private scene descriptor times before fetching asset bytes. A file response of `403` can trigger one descriptor renewal for the same binding. If renewal is refused, stop loading instead of reusing the refused descriptor.
- A scene file read retries only the explicit busy reply (`503` with `Retry-After: 1`) within a bounded budget. An ordinary `503` surfaces immediately; aborting the load cancels the wait between attempts.

## XR input and avatars

- The XR menu consumes input on the frame that opens or closes it as well as while it is open. A simultaneous trigger or stick action does not reach room interaction or locomotion. A trigger held through menu close must not become a fresh press.
- If an XR frame loses grip tracking, omit the untracked grip rotation instead of publishing a cached grip or borrowing the target ray's orientation. An independently tracked target ray remains usable.
- A gap in pose frames does not by itself hide the last visible procedural hands of a remote participant who is still present.
- Apply seat yaw on entry to a seat. While the same seat keeps the position locked, do not reapply its yaw on every frame.

## Meeting tools and departure

- Opening a tool releases pointer lock and clears held scene keys. "Back to scene" focuses the canvas without changing history; movement requires a fresh key press. Closing a tool returns focus to a visible, enabled control if the opener is unavailable.
- In the desktop/mobile departure dialog, cancellation keeps the participant and their draft in the same room. A failed or unconfirmed save also keeps the room open. Downloading a draft does not permit departure until the participant confirms having the exact current copy.

## Participants and room administrators

The owner of a personal room can assign an administrator from a participant's card in **People**. The card remains available for revocation after that administrator leaves. The roster of an addressed custom room is managed in the portal. The room panel updates administration controls in an open session when the assignment changes. Only the owner can manage assignments or transfer ownership where the room supports it.

An observed departure or loss of authority invalidates a pending action confirmation. Close it, restore safe focus, and require a new confirmation even if a stale presence result arrives or authority returns. Revoking an offline administrator is bound to the exact assignment, so a later reassignment of the same person cannot be removed by the old confirmation.

## PDF presentations

- Hosts, assigned presenters and active room administrators can upload a validated PDF from the Documents panel and select an available room surface.
- Page changes, large mode, and the selected document are authoritative `pdf-presentation` media-object state. Full room snapshots restore the current page for late joiners while the room-state process remains alive.
- Participants render the active PDF through the authenticated presentation-content endpoint. Library download permission is not required to view the in-room surface.
- Browser rendering uses PDF.js canvas textures. Thumbnails are lazy browser renders and the HUD caps the visible thumbnail strip at 50 pages; documents may contain up to `PDF_PRESENTATION_MAX_PAGES` pages, default `250`.
- The client must validate the document-surface guard before changing a protected show. A missing guard or a blank document object cannot authorize an unguarded Stop or replacement. Unlink only after a Stop receipt for the exact object and revision; if Stop is unconfirmed, read the current state instead of sending a second write.
- If a sent upload or deletion has an uncertain result, report uncertainty and refresh the library while view access remains. Do not retry the write automatically. If a newer mutation makes that refresh stale, retry the read once. An upload refused before it was sent does not need reconciliation.

## Image and video surfaces

- Hosts, assigned presenters and active room administrators can select validated PNG, JPEG, WebP, MP4, or WebM documents for any compatible media surface.
- `image-viewer` state synchronizes document identity and `contain`/`cover` fit. `video-player` additionally synchronizes play, pause, seek, loop, duration, and a server-time playback anchor.
- Viewers fetch active media through the authenticated content endpoint. Image and video bytes are converted to local Blob URLs; the renderer owns and revokes those URLs when media changes or stops.
- Video clients compare local playback with the authoritative server anchor. Small drift is corrected with a bounded playback-rate adjustment, while seeks and large drift use a direct seek. Late joiners restore the current position from `serverTimeMs` in the room snapshot.
- While dragging a video seek control, keep the user's preview until release and send one seek for a valid change. Blur, cancelled capture, loss of control or a replaced/inactive video discards the drag. A late release sends nothing; the shared position is shown again and a fresh keyboard seek still works.
- Video sound follows the existing per-surface media-audio policy and is muted by default. Adaptive streaming, transcoding, and editing are out of scope; keep `DOCUMENT_UPLOAD_MAX_BYTES` appropriate for bounded Blob playback.
- Native PowerPoint editing, slide animations, and persistence across a room-state service restart are not included.

## Microphone and media connection

- If microphone capture finishes after the operation is invalidated, stop that capture before publishing. If publication itself completes late, stop and unpublish its track from the original media room, without touching its replacement.
- Repeated idle checks do not extend the disconnect deadline for the same media room. A new consumer or owner cancels it. When the deadline fires, recheck room identity and ownership before disconnecting.

## Room behaviors

- Fetch runtime bindings and package bytes only through paths computed from the current room and package ID. Reject a mismatched content URL before issuing a request. Authenticate in the bearer header; browser cookies, redirects and cached responses are not used. Enforce the response size limit on streamed bytes too (64 KiB for the runtime DTO, 1 MiB for a package).
- A lower binding revision or an earlier request's reply at the same revision cannot renew the current lease. At unchanged binding identity, generation, revision and hash, inconsistent package metadata, settings or permissions are not a renewal. A new room revision invalidates effects authorized under the old revision, even if another binding caused the change.
- A cached, verified package still needs a current binding whose plugin ID and version match the manifest, whose capabilities are a subset of those requested, and whose configuration passes the manifest schema. See the [author guide](room-plugins/author-guide.md).

## Experimental remote browser

- Remote browser controls are shown only when API health reports `remoteBrowserEnabled=true`; enabled controls carry an `Experimental` badge.
- API token issuance, room-state object creation/input, executor HTTP sessions, and frame WebSockets independently enforce the same disabled state.
- Hosts can open only allowlisted origins. Existing permission and controller-lock rules still govern URL changes and input.
- Executor sessions expire after `REMOTE_BROWSER_SESSION_TTL_SECONDS` and are closed on stop, replacement, process shutdown, or owner cleanup. The executor rejects starts beyond `REMOTE_BROWSER_MAX_SESSIONS`.
- Runtime diagnostics expose enabled/experimental state and stable executor errors such as `remote_browser_disabled`, `session_limit_exceeded`, and `session_expired` without including tokens.

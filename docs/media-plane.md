# Media Plane

## Scope

The media plane owns realtime voice and later screen share transport. It does not own presence, room state, or scene logic.

## `M0` baseline

- `LiveKit` is the transport layer.
- Runtime explicitly requests a media token through `apps/api`.
- Voice join is user-triggered through `Join Audio` UX.
- Spatial audio remains a client-side runtime concern layered on top of remote audio tracks.

## Initial contracts

- `POST /api/tokens/media` returns a server-issued `LiveKit` token and `livekitUrl` after validating the room session token.
- Runtime plans a voice session from room manifest + media token, then connects with the `livekit-client` SDK.
- `Join Audio` publishes the local microphone only after a user gesture; the same control becomes `Leave Audio` after a successful join.
- `Leave Audio` unpublishes the local microphone track and leaves the media room available for passive receive/screen-share use.
- Presence schema includes `muted` and `activeMedia` fields for future sync and UI hooks.

## Publication authority

- A LiveKit grant is tied to the exact room and media identity, with a server-chosen source class. Camera, microphone and screen are separate sources. A client cannot widen the source permissions by requesting another role, overriding SDK checks or relabeling its peer. See [the media identity and activation contract](arch/2026-09-28-room-identity-activation.md).
- Revoking Presenter access reconciles screen publication at the media server even if the client never polls again. For an eligible publisher that had microphone and screen, this removes screen sources and their tracks while keeping microphone permission. A removed participant or a retired media generation is not covered by this exception.
- A frame credential for the experimental browser is scoped to the current executor instance, room, media object and frame stream. It cannot be reused when the object or executor instance is replaced or after the underlying authority expires. See [frame credentials and negotiated peer lease](arch/2026-09-28-room-identity-activation.md#frame-credentials-and-negotiated-peer-lease-published).

## Implemented runtime diagnostics

- Local media debug state: `not_joined`, `joining`, `joined`, `muted`, `degraded`, `failed`.
- Local publish state: `publishedAudio`, `audioSource`, and microphone level.
- Remote receive state: `subscribedAudioCount`, speaker level, and spatial audio source attachment.
- WebRTC/TURN transport diagnostics in the runtime debug payload and public diagnostics page.

# Room behaviors: author guide

A room behavior is an external `.vrata-plugin.json` package built with `@vrata/room-plugin-sdk` (see `packages/room-plugin-sdk/README.md` for the SDK, CLI and examples). The platform never builds, installs or trusts author code: every package runs as data inside an isolated QuickJS sandbox with no page, network, token or media access.

## Choosing and installing an SDK

Read `/assets/plugin-sdk/releases.json` on the target installation. `current`
selects the recommended SDK; each release has an immutable URL, version and
SHA-256. Pin a trusted record, reject a download over 1 MiB and check the hash
before extracting or running anything. SDK 0.1.0–0.3.0 target v1. SDK 0.4.0
supports v1 and v2. Follow the [standalone build instructions](../../packages/room-plugin-sdk/README.md#build-a-v2-application-outside-the-workspace)
in that release with Node 22. Each example depends on the matching tarball
beside its package.json. Upload the CLI output, never the SDK archive.

Check that the server permits v2 writes and the room advertises all required
capabilities at the requested versions. A compatible reader alone cannot run
v2. For v2 use `schemaVersion: 2`, `sdkApiVersion: 2`, a client and optionally
a separate room module. Check each command and snapshot schema independently
of the state and connection protocol versions. Use only declared optional
fallbacks. A client cannot request a private projection of a shared snapshot.

## Who can manage behaviors

- The current room-page owner or an active room administrator can manage behaviors with their room-page session. A Host, personal-room owner or eligible runtime administrator can use the in-meeting authoring path with an identity-v2 session. A platform administrator can also manage behaviors through the API.
- The base Member, Guest and Presenter roles do not confer these privileges. The API checks current authority on every request.
- On a server whose shared identity floor is still 1 the behavior routes are closed: the room UI shows no author panel and loads no sandbox.

## Room UI

Open **Manage space → Room behaviors**. Eligible authors without room-page management access can use **More tools and details → Room behaviors** in the meeting.

1. **Upload package** — choose a `.vrata-plugin.json` file (up to 1 MiB). Uploading stores an immutable version; it does not run anything.
2. Review the plugin name, ID, exact version, size and SHA-256 prefix, and the **permissions requested by this exact version**. Each permission starts unchecked for a first install and for every permission a newer version adds.
3. Fill the settings generated from the manifest config schema and tick the permissions you accept for this room.
4. **Enable version X** binds that exact package hash, settings and permissions. Only admitted readers receive the authorized view.

Later:

- **Switch to version X** updates or rolls back to another stored version. Permissions that version adds need a new explicit confirmation.
- **Apply settings** changes settings of the enabled version.
- If the installed or selected version uses shared channels, both actions are unavailable. Choose **Disable**, then **Remove from room** and install the desired version with fresh permissions and state.
- **Disable** stops the behavior for everyone. People who are already seated keep their seats.
- In the panel, choose **Disable** before **Remove from room**. Removing unbinds the behavior and stops future execution. **Delete version X** removes a stored version that is not bound. A bound version cannot be deleted.

Writes are paused while the browser is offline and the list is re-read when the connection returns. A conflicting change made elsewhere shows a short message and refreshes the list instead of overwriting it.

## V2 assignments and diagnosis

Select the exact version, map logical names, choose reader roles, then grant
each command separately and confirm the resulting assignment. Management
authority, package approval, reading a channel and sending commands are
independent. Identity v2 supplies the current participant and role. A changed
assignment requires a fresh review. Access expires or can be revoked while a
command is queued; a public snapshot never carries a personal reply.

For a plugin that uses scene objects, activate a compatible ZIP under **Scene model** first. Map the objects and grant guests only the access they need. Replacing the ZIP invalidates the old assignment even if the node names are identical. Select the objects again and approve the assignment for the new ZIP. Before changing the ZIP or settings of an application whose channels are all room-owned, disable and remove its binding. To restart that application with the same ZIP, package version, and saved settings, explicitly enable it again. It starts a fresh instance with no previous state.

- `local-trainer`: choose pick and position resources for each of `bearing`
  and `shaft` in a compatible scene. Check reset from two independent clients.
- `public-chart`: select the approved HTTPS feed for `prices`. The host polls
  after consent; switch Gold/Silver and check the stale indication if polls stop.
- `chess`: allow room execution and `board.move` for players. To use the same
  client with an external owner, remove `room.execute`, omit the room bundle,
  change `board.owner` to `external`, add `connection: "rules"` and
  `protocolVersion: 2`, bump the package version and repack. Verify the client
  hash is unchanged. To change owners, click **Disable**, then **Remove from room**
  on the existing installation. Select the new version, choose the connection,
  confirm permissions again and click **Enable version**. The new installation
  starts with fresh state; the position does not transfer.
- `machine`: map the two clips, allow room execution and grant `machine.mode`
  to operators. A late viewer should see the current phase and pause.
- `vodohod`: map `navigation` to the operator's connection with motion enabled,
  `hull` to a pose resource and `voyage.mark` to the host. The example's
  `owner.js` supplies test model logic only; the HTTPS contract is below.

For a failed upload run `vrata-room-plugin validate` on the exact file.
On success compare `artifactSha256` with the upload. On failure the CLI
reports `error.code`. For the field path, call `validateAnyRoomPluginArtifact(bytes)`
from `@vrata/room-plugin-sdk/artifact` and inspect `RoomPluginValidationError.path`
on the caught validation error. For an empty view check session access,
binding generation, scene assignments, consent and first snapshot. If a
control is unavailable, check the operation role, active writer and pending
outcomes before changing permissions. Compare `epoch` and `revision` with the
displayed snapshot, not the library revision. Diagnose with counts, ages and
status codes; keep credentials, source, request bodies and private replies
out of logs.

## External owner protocol

The operator registers a fixed HTTPS endpoint, pinned addresses, secret
reference, protocol, size/time budgets and allowed request/response schemas
in the server catalog. Authors select a logical connection only. A writable
target must support GET, POST and recovery for the full selected schemas;
otherwise use a compatible read-only package and grant no commands. Its
manifest must omit `shared.command.send` or make it optional with an explicit
supported fallback. External chess and Vodohod both require `shared.command.send`;
removing all command grants alone fails with `unsupported_capability`. Authenticate
the server bearer credential before using `X-Vrata-Scope` (base64url JSON).
Partition by `tenantId`, `roomInstance`, `bindingId`, `generation`, then
`channel`. Each channel has one owner. Return HTTP 200 JSON for valid results.

1. **GET** returns `protocolVersion`, `stateVersion` and a flat SDK snapshot:
   `sdkApiVersion`, `kind: "snapshot"`, `direction: "host->client"`, `channel`,
   `schemaVersion`, `epoch`, `revision`, `payload`. Reset starts a new epoch.
   For motion add `motion: {seriesId, referenceTimeMs, seqBoundary, sample?}`.
   Use integer Unix milliseconds for both timestamps. Keep `referenceTimeMs`
   and `seqBoundary` fixed within a series. A sample carries the same `seriesId`,
   `seq > seqBoundary`, `sampleTimeMs >= referenceTimeMs` and
   `payload: {position: [x,y,z], orientation: [i,j,k,w]}` in the catalog units
   and axes, with a unit quaternion. Increase both `seq` and `sampleTimeMs`
   for each new sample. Neither timestamp may be in the future on the room
   clock. New samples must satisfy
   `0 <= roomNowMs - sampleTimeMs < ROOM_PLUGIN_LIMITS.bindingLeaseMs`.
   An exact repeat of the last accepted sample can accompany a control update
   after this window, but the room will skip the stale pose. On seek, use a
   `seriesId` unused in this epoch and a reference strictly later than the
   last accepted sample time (or the previous reference if no sample was
   accepted). Motion never advances the control revision.
2. **Recovery POST** opens or replaces a writer before commands and after
   restart or lost replies. Check scope `handler.instanceId`, monotonic
   `handler.generation`, `actor` and `expiresAtMs`. Compare handler generations
   as decimal integers encoded as strings. Accept a newer generation or, for
   the same generation and instance, a strictly increasing `attempt`.
   Body: `{kind:"recover", protocolVersion, stateVersion, nonce, attempt,
   commandId?}`. Atomically fence the old writer and return both versions,
   echoed `nonce`, fresh lowercase `connection` UUID, `snapshot` (SDK fields only)
   and all unique outstanding command UUIDs for the binding in `pending`.
   Recovery never executes a command.
3. **Command POST** carries the SDK `host->room` command plus both versions.
   Check `connection` and `handler` in `X-Vrata-Scope`, unexpired authority, channel,
   epoch, schema and `expectedRevision` at commit. Use scope `actor` and
   `keyExpiresAtMs`. Store the original command, outcome and effect atomically
   by scoped channel, epoch, actor and `commandId`. Return the stored result
   for an identical retry; refuse different input under that key. Return the
   flat versioned snapshot without motion plus `commandId` and `status`:
   `accepted` advances one revision, `rejected` keeps it, `conflict` returns
   the newer view. Keep optional `reason` and personal `response` separate
   from the public payload.
4. **Reconcile** a requested completed key with `decision: {actor,
   keyExpiresAtMs, command, result}` in the recovery response. Preserve the
   original expiry and SDK command without transport versions. For another
   actor or channel return only `settled: {commandId, digest}` with lowercase
   SHA-256 of UTF-8 `canonicalPluginDescriptor(command)`. Never return both
   or list a completed key in `pending`. A refusal before dispatch has no
   effect. After dispatch a timeout, invalid answer or lost connection can
   mean `unknown`. A missing key or inconsistent view proves no cancellation.
   Keep dependent writes closed until reconciliation; never retry with a
   fresh ID to resolve uncertainty. Reject late writes from the old connection.

## Limits

### Embedded scene animation

SDK package 0.3.0 adds `scene.effects.setEnabled`. A scene bundle can declare
`sceneEffects: [{ "id": "flight", "kind": "clip-loop", "root": "carrier", "clips": ["flight-path", "spin"] }]`.

The author can also set `audio: { path, sha256, gain, nearM, farM }` on a clip effect.
Use a relative `audio/name.wav` path and the lowercase SHA-256 of the file. The
format is mono 16-bit PCM WAV, 16–48 kHz, at most 16 seconds. `gain` is at most
0.25; attenuation starts at `nearM` and reaches silence at `farM`. The sound
follows the effect root and respects the visitor's **Scene sounds** toggle.
The visitor need not join voice or publish a microphone. The plug-in still
controls only the declared effect ID, never a file, output device or audio graph.
The root and clips must exist inside its GLB. Clip tracks can animate only a
position, quaternion or scale inside that subtree. The model stays hidden until
an approved room behavior calls `await context.sdk.scene.effects.setEnabled("flight", true)`.
Passing `false` withdraws that behavior's request. Another active binding can
still request the same effect. On expiry, removal or loss of session authority,
playback stops unless another live binding requests it. Every client plays
locally; phase is not synchronized. Neither a URL nor a node handle crosses the
plugin boundary. Unknown effect IDs are rejected.

At most 10 stored packages and 10 MiB per room, 2 enabled behaviors at once, 1 MiB per package. A version number cannot be reused with different contents; publish a new version instead.

## V1 API

The [room-page routes](../room-pages-api.md#плагины-комнаты) use a room-page session. The same operations remain available to eligible runtime or platform administrators through the room-scoped routes with a VR session bearer token or the platform administrator header:

- `GET /api/rooms/:roomId/plugins/packages` — library: packages, bindings and the room plugin revision.
- `POST /api/rooms/:roomId/plugins/packages` — upload package bytes.
- `PUT /api/rooms/:roomId/plugins/bindings/:pluginId` — `expectedRevision`, exact `packageId`/`version`/`artifactSha256`, `enabled`, `config`, `approvedCapabilities` and, for new permissions, `capabilityApproval` for the same artifact hash.
- `DELETE /api/rooms/:roomId/plugins/bindings/:pluginId` — unbind with `expectedRevision`.
- `DELETE /api/rooms/:roomId/plugins/packages/:packageId` — delete an unbound version.

Room-scoped author endpoints accept exactly one credential: an identity-v2 bearer or the platform administrator header. Runtime binding and package-content endpoints require an admitted identity-v2 session. Room-scoped routes do not authenticate with cookies or query parameters and reject duplicate or mixed authorization headers. Browser origin checks do not trust the request's `Host`.

The server checks access before reading a write body. Uploads are limited to 1 MiB both by the declared length and by the actual bytes read. Incomplete, ambiguous or timed-out uploads do not reserve a package or write its blob. The binding update body has a separate limit; its `config` is limited to 16 KiB.

Locking entry does not remove a participant who is already admitted. Replacing the Host removes that person's Host-only authoring authority, but does not end their runtime subscription. Removing the participant or ending the meeting prevents issuing package content to their old session.

Identity-v2 `GET /session-control` can carry `pluginBindingsRevision` to prompt early revalidation. It grants no authority. The client always re-reads `GET /plugins/runtime`; a binding lease is at most five seconds from request start and cannot outlive the session token used for the request.

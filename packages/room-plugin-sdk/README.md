# @vrata/room-plugin-sdk

SDK APIs and package schemas v1 and v2 for external, untrusted Vrata room plugins.
Apache-2.0. This package has no workspace or runtime-web dependencies. Its TypeScript
configuration is standalone; pnpm pack includes built JavaScript, declarations,
source, license and seven standalone examples.

## Build a v2 application outside the workspace

Use Node 22 and a fresh directory. Set `ORIGIN` to your trusted Vrata HTTPS
origin without a trailing slash. Check `current` in `/assets/plugin-sdk/releases.json`
when choosing a release; pin the version and digest for repeat builds. These
instructions select the version matching the examples in this archive.

```sh
set -eu
curl -fsS "$ORIGIN/assets/plugin-sdk/releases.json" -o releases.json
version=0.4.0
file="vrata-room-plugin-sdk-$version.tgz"
hash=$(node -p "require('./releases.json').releases.find(r => r.package === '@vrata/room-plugin-sdk' && r.version === '$version').sha256")
curl -fsS --max-filesize 1048576 "$ORIGIN/assets/plugin-sdk/$version/$hash/$file" -o "$file"
printf '%s  %s\n' "$hash" "$file" | sha256sum -c -
example=chess
tar -xzf "$file" "package/examples/$example"
cp "$file" "package/examples/$example/"
cd "package/examples/$example"
npm install --ignore-scripts
npm run build
```

Upload only the resulting `.vrata-plugin.json` in Room behaviors. The build
scripts show the full `bundle`, `pack`, `validate` sequence. Bundle `client`
and optional `room` separately; neither output may import another module.
`validateRoomPluginV2Artifact` from `@vrata/room-plugin-sdk/artifact` checks
the whole file in Node. Only the extracted client runs in the browser VM.
Neither VM gets network access, tokens, storage or scene objects.

| Example | Assignments and first check |
|---|---|
| `local-trainer` | Map `bearing` and `shaft` to selectable parts and `moveBearing` and `moveShaft` to their writable resources. Assemble and reset in one browser; another stays unchanged. |
| `public-chart` | Assign `prices` to an approved public feed; the client draws `chart`. Accept reading the source, then switch Gold/Silver locally. |
| `chess` | Enable `room.execute` and snapshot access for `board`. Grant the move command to players; a viewer sees the same position. |
| `machine` | Assign the two clip resources `shaft` and `bearing`, enable room execution and grant control to the operator. Check pause and resume with a late viewer. |
| `vodohod` | Select a protected `navigation` connection with motion for `voyage` and map `hull` to a pose node. Grant `mark` only to the leader. |

Use the manifest as the list of logical names; select actual resources and
role policies when installing. Package approval does not grant a viewer
command authority. Check the active session, role, binding generation and
selected resources on denial. A missing required capability or incompatible
version blocks installation; only declared optional fallbacks can substitute.
Package semver is independent of `schemaVersion` and `sdkApiVersion` (both 2
here), capability versions, channel `stateVersion`, command and public snapshot
schemas, and external `protocolVersion`. Keep v1 for v1-only hosts.

To check an artifact, run `./node_modules/.bin/vrata-room-plugin validate`
with the output filename. The CLI reports `error.code` on failure. For the
field path, call `validateAnyRoomPluginArtifact(bytes)` from
`@vrata/room-plugin-sdk/artifact` and inspect `RoomPluginValidationError.path`
on the caught validation error. Compare the exact
file digest with the upload, then check the selected owner, scene and first
snapshot. A conflict requires a fresh view; an unknown outcome requires
reconciliation by command ID before another dependent action. Never log
tokens, operation bodies or private replies.

The following single-entry examples and lifecycle instructions describe v1.

## Public exports

- `@vrata/room-plugin-sdk`: browser-safe DTOs, capability/resource constants,
  stable error codes, `validateRoomPluginConfigSchema`, `validateRoomPluginConfig`,
  `validateRoomPluginCapabilities`, `validateRoomPluginData`,
  `parseRoomPluginJson`, `validateRoomPluginRequest`, `parseRoomPluginRequest`,
  `validateRoomPluginEvent`, `parseRoomPluginEvent`, `validateRoomPluginResponse`,
  `parseRoomPluginResponse`, `validateRoomPluginInstanceIdentity` and
  `roomPluginUtf8ByteLength`, `parseRoomPluginArtifactEnvelope`,
  `validateRoomPluginManifest` and `validateRoomPluginSha256`.
- `@vrata/room-plugin-sdk/artifact`: Node >=22 packaging and validation:
  `createRoomPluginArtifact`, `validateRoomPluginArtifact`,
  `validateRoomPluginManifest`, `validateRoomPluginModule`,
  `validateRoomPluginSha256` and `roomPluginSha256`.

Workspace type exports point to `src/*.ts` so lint/typecheck work before a build.
Published type exports point to `dist/*.d.ts` through `publishConfig`; external
authors type-check declarations instead of compiling the SDK implementation
with their own flags. The public declarations need only ES2022 types, not DOM
or Node ambient types. The artifact implementation still requires Node >=22
at runtime. Workspace and published ESM/default exports point to `dist/*.js`;
the explicit require condition uses the separate `dist/commonjs/*.js` graph.
This prevents CJS transforms from being reused for ESM imports of the same file
in mixed loaders such as Playwright. The package build generates both graphs.

For v1 the CLI and author API use `validateRoomPluginArtifact` with
original bytes, rather than independently validating or reserializing an upload.
All validation failures throw `RoomPluginValidationError` with stable `code` and
a bounded `path`. Never render an exception from plugin code as trusted HTML.

The browser-safe envelope parser shares the Node validator's manifest and bounded
JSON rules but does **not** establish either checksum or parse JavaScript syntax.
Runtime hosts must verify exact artifact bytes and decoded entry bytes with
WebCrypto before passing the source only to the isolated VM. Node packaging/API
validation additionally rejects unsupported module syntax and imports with Acorn.
Neither parser executes an author's module. Browser entry exports do not import
Node crypto, Acorn or the packaging tools.

## Artifact v1

One UTF-8 `.vrata-plugin.json` file, without ZIP, assets, entry paths or resolvers:

```json
{
  "manifest": {
    "schemaVersion": 1,
    "sdkApiVersion": 1,
    "id": "welcome-status",
    "version": "1.0.0",
    "displayName": "Welcome status",
    "requestedCapabilities": ["status.set"],
    "configSchema": {
      "greeting": { "type": "string", "required": false, "minLength": 1, "maxLength": 256 }
    },
    "entrySha256": "<64 lowercase SHA-256 hex characters>"
  },
  "entry": "export function init(context) { return context.sdk.status.set('Welcome'); }"
}
```

Both version fields are integer `1`, not semver ranges. Plugin `version` is
release `MAJOR.MINOR.PATCH` without leading zeroes, prerelease or build metadata.
`id` is a lowercase dotted/hyphenated identifier, at most 64 ASCII characters;
`displayName` is nonempty, control-free and at most 128 UTF-8 bytes.
Unknown fields, unknown/repeated capabilities and nested capability lists fail.
No publisher string or checksum confers trust or author permission.

`entrySha256` covers exactly the UTF-8 bytes of decoded `entry`; CRLF, whitespace
and Unicode composition are preserved. `validateRoomPluginArtifact` returns
`artifactSha256` for **the entire original file's bytes**, `entrySha256`,
`byteLength`, `entryByteLength`, the frozen data-only artifact and an owned copy
of `bytes`. Outer whitespace/order therefore changes the artifact hash without
changing the entry hash. Store those original bytes; do not JSON.stringify the
parsed artifact for storage. The returned byte array is caller-owned and must
not be modified after validation. An optional expected artifact hash validates
content on download. Hashes are integrity identifiers, not signatures.

`createRoomPluginArtifact(manifestWithoutEntrySha256, bundledJs)` sorts object
keys, adds a final LF, computes the entry hash and passes the exact resulting bytes through the
same validator. It does not bundle, run scripts, install dependencies or fetch.

## JavaScript and lifecycle

Author TypeScript outside the platform, erase type imports and bundle all code
into one **ES2020 module**. Named exports `init(context)`,
`onEvent(event, context)` and `dispose(context)` implement the lifecycle;
callbacks are optional. T03 must validate actual QuickJS compatibility and
callback callability before execution. Newer syntax must be transpiled to
ES2020. No browser or Node environment is implied.

Acorn 8.18.0 parses the module without executing it. The AST rejects all static
imports, dynamic import expressions, sourced re-exports and import.meta,
including imports inside functions. Comments/strings/regex literals are not
treated as imports. This is a syntax/import contract, **not a proof that code is
safe or terminating**. Generated code, eval strings, native calls, regex costs
and globals cannot be secured by a static allowlist. The QuickJS VM must have
no external module loader, DOM/network/Node globals or implicit host APIs.
Plugin source must never run in native eval, Function, script or import().

Lifecycle is load/init -> events -> dispose for one
`(roomSession, bindingId, generation)`. Init/handler/job failure stops that
instance, with no automatic restart loop. Host-only `RoomPluginInstanceIdentity`
and `RoomPluginBinding` are not VM data. The broker stamps generation/revision
and rechecks session, lease, capability, user override and quotas on each
request; a plugin cannot supply participantId, roomId, credentials or pose.
`validateRoomPluginInstanceIdentity` makes an owned frozen host-metadata copy
with exactly bindingId/generation/bindingRevision; the counters must be
nonnegative safe integers. It validates shape, not authority: create this
metadata from trusted session/binding state, never from plugin data. Match all
three fields to the current host instance before accepting a Worker reply.
Old callbacks/replies after update/disable must be ignored. A failed/disabled
plugin does not unseat a successfully seated user.

## SDK operations and data minimization

The complete flat capability allowlist is:

| Capability / wire operation | Payload | Authority |
| --- | --- | --- |
| `seating.claimSelfOnEntry` | `{ seatId }` | One arrival permission; real seat; current own session; one claim in-flight |
| `seating.cancelPendingOwnClaim` | `{}` | Only own pending claim; cannot release confirmed seating |
| `status.set` | `{ text }` | Plain text, 512 UTF-8 bytes, at most 2 updates/second |
| `scene.effects.setEnabled` | `{ effectId, enabled }` | Request or withdraw a declared effect for this binding; no node handles, URLs or guest-supplied clips |

Requests have exactly `{ sdkApiVersion, requestId, operation, payload }`.
Request/seat identifiers are nonempty, control-free and <=128 UTF-8 bytes.
Plain-text fields, including statuses, display names, binding and seat IDs and
aliases, reject Unicode control and formatting characters and line or paragraph
separators. Valid multilingual text is preserved without normalization. Public
plugin IDs use the separate ASCII manifest grammar.
The VM facade exposes `context.sdk.seating.claimSelfOnEntry(seatId)`,
`cancelPendingOwnClaim()`, `context.sdk.status.set(text)` and
`context.sdk.scene.effects.setEnabled(effectId, enabled)` as promises.
`RoomPluginResponse` describes success/denial; results contain no server IDs.
There is no claim on behalf of another participant or arbitrary movement API.

SDK operation promises settle only after the trusted broker has accepted or
rejected the request; enqueuing a VM DTO is not a successful host effect. Denials
reject with a stable broker code, never a raw host exception. The host validates
the current native session, binding generation, approvals and lease synchronously
at commit. Responses cannot revive a fenced or disposed instance. Unsupported
seating stays `capability-denied` until the platform adapter is available.

Events are `room.ready`, `room.connection`, `seating.snapshot` and
`lifecycle.dispose`. Ready/seat snapshots contain only own binding-scoped alias,
arrival permission and seat IDs/yaw/occupancy aliases. The broker creates these
pseudonyms; the validator cannot prove their provenance. Real participantId,
other display names, DOM/Three objects, raw room/debug state, notes, documents,
admin/media/session tokens, storage credentials and sockets never enter the VM.
Ready must follow authenticated entry, loaded anchors, applied spawn and an
authoritative occupancy snapshot. XR/manual movement closes arrival permission
as defined by the core broker, not the plugin.

Render status with textContent and a trusted `Плагин <displayName>:` prefix. HTML-like
characters remain plain text. Plugin status cannot replace system warnings.
An empty string clears status. Resource constants describe policy;
validation alone does not implement throttling or seating authority.

## Flat config

At most 32 ASCII identifiers (letter first, then letters/digits/underscore,
<=64 characters). Each field has explicit `type` and boolean `required`:

- string: integer `minLength`/`maxLength`, 0..4096 **UTF-8 bytes**;
- number: finite `minimum`/`maximum`, ordered inclusively;
- boolean: no additional fields;
- enum: 1..32 unique nonempty strings, each <=256 UTF-8 bytes.

No defaults/coercion, patterns, refs, unions, nested values or executable schema.
Missing optional values stay missing. Unknown config keys fail. Schema and
config are independently bounded to 16 KiB. Config values must be finite JSON
scalars of exactly the declared type; null is not a config value.

## Parser and native-data boundary

Artifact bytes <=1 MiB and config/message bytes <=16 KiB are checked **before**
decoding/JSON.parse. Depth <=8 counts object/array containers, with root depth 1;
a lexical scan rejects deep serialized input before parsing. Duplicate object
keys (including escaped duplicates), malformed UTF-8, BOM and unpaired
surrogates are rejected. Native data is traversed with property descriptors,
not getters/toJSON/iterators. It rejects custom prototypes, class instances,
accessors, symbols, nonenumerable fields, sparse/extended arrays, nonfinite
numbers, undefined/functions/handles and cycles. Plain and null-prototype
records are accepted and copied to frozen null-prototype records. Reserved
`__proto__`, `prototype` and `constructor` keys are forbidden everywhere.
Null is valid JSON and empty seat occupancy, but not a record/manifest/schema.

These native validators are not a sandbox for live Proxy objects: reflective
operations can trigger proxy traps. VM serialization must enforce byte/depth,
allocation and execution limits **inside the VM before native structured clone
or JSON dump**, then send only bounded DTO bytes. Do not pass live VM handles.
HTTP upload handlers must bound the stream before buffering; a Uint8Array limit
does not retrospectively bound network allocation.

## Resource contract

`ROOM_PLUGIN_LIMITS` defines the plan's initial limits for T03/T04/T07:

- 1 MiB/artifact; 10 saved packages, 2 enabled plugins and 10 MiB total per room;
- VM heap 16 MiB, VM stack 32 KiB, WASM linear memory capped at 48 MiB
  (not whole browser/process memory); the initial 256 KiB stack candidate was
  reduced after compiled Chromium recursion probes exhausted native stack first;
- 50 ms per bounded init/handler/continuation execution turn, including job drain;
  500 ms independent Worker command response deadline, including response delivery;
- rolling VM execution <=100 ms/second and <=2 s/minute; init separately bounded;
- timer interval >=250 ms, at most 4 timers;
- <=10 SDK requests/second, queue <=32, one seat claim in-flight;
- messages/config <=16 KiB, depth <=8; binding lease <=5 seconds.

Waiting for a trusted host response does not execute the VM and cannot occupy a
Worker command indefinitely: the host wait is bounded separately to at most the
binding lease. Every resumed turn is charged to the same rolling execution
budgets. A pending lifecycle promise with no outstanding SDK request is an error,
not an unbounded wait. Only the first module/init computation has the separately
bounded init allowance; continuation work does not inherit that exemption.

These are shared definitions, not a completed sandbox guarantee. The spike must
enforce VM interrupt/job/allocation limits and independent Worker termination,
including sustained low-cost work and noninterruptible native calls.

## Author and compatibility boundary

Upload/install requires identity-protocol-v2 proof and fresh room authority:
effective trusted Host bound to current host identity, proven personal-room
owner or platform admin. A supplied participantId, legacy JWT, query role or
empty host field is insufficient. T01a is the mandatory gate before author
routes. The SDK exposes no author endpoints and no trust switch. Package
versions are immutable per room/id/version; bindings pin full artifact hash,
approved capabilities/config and optimistic revision, not latest. Additional
capabilities require explicit new approval. Room/tenant access and quotas
belong to authenticated storage/API, independently of validation.

`RoomPluginSessionControlFields.pluginBindingsRevision` is optional for old API
compatibility. Missing support means normal entry/manual seating, not permission
to run unvalidated code. Existing media-extension contracts are independent.

## External CLI

Install the SDK tarball in an independent author project. Release metadata at
`/assets/plugin-sdk/releases.json` provides `package`, `version`, `sha256` and
`url`. The immutable download URL is identified by SDK version and archive
content hash; `sha256` covers the downloaded tarball bytes. Verify that SHA-256
before installing the file. This distribution needs no private workspace or npm publication
credentials. Public registry dependencies are pinned: Acorn 8.18.0 and esbuild
0.25.12, including esbuild's platform-specific executable.

```sh
npm install --ignore-scripts /absolute/path/to/vrata-room-plugin-sdk-0.4.0.tgz
./node_modules/.bin/vrata-room-plugin bundle --entry src/entry.ts --out entry.bundle.mjs
./node_modules/.bin/vrata-room-plugin pack --manifest manifest.json --entry entry.bundle.mjs --out example.vrata-plugin.json
./node_modules/.bin/vrata-room-plugin validate example.vrata-plugin.json
./node_modules/.bin/vrata-room-plugin --help
```

Bundle's default project boundary is the **realpath of the current working
directory**, not the entry's directory. Run from the author project root so
`src/entry.ts` can import sibling `node_modules`. From another directory, choose
the boundary explicitly with `bundle --entry <file> --out <file> --root <project>`;
file arguments remain relative to cwd. Entry and every loaded dependency must
resolve inside that canonical root. Absolute/relative escapes, escaping symlinks,
out-of-root package main targets and ancestor node_modules fallback are rejected
before source inclusion. The resolver checks only named package candidates on
the importer-to-root chain; it does not search the disk. A filesystem-root cwd
requires explicit --root. Choose a narrow author directory; --root is the user's
explicit filesystem access choice, not a VM authority grant.

Use `manifest.json` with the artifact manifest fields **except entrySha256**;
pack computes that checksum. Bundle accepts JS/TS entry files and statically
resolvable local JS/TS/JSON dependencies, with fixed neutral ESM / ES2020 output.
Conditional exports follow each import site's kind: import uses import and
CommonJS require uses require. No custom module/browser/node conditions are enabled.
For legacy dual packages without exports, ESM imports retain module selection;
bare-root require prefers main. Main-only/module-only packages, scoped package
subpaths and exports maps remain with esbuild's native resolution. Legacy metadata
reads are bounded to 32 KiB and 128 packages and use the same canonical root guards.
All executable dependencies are bundled; SDK type-only imports disappear. Author
tsconfig/build plugins, package install/prepare scripts, remote imports, source
maps, archives and assets are not build inputs supported by this CLI. Dynamic
imports left in output fail the shared module validator. Node-only globals and
computed require are not a supported VM API. Static validation is still not a
sandbox guarantee; native execution of artifact code remains forbidden.

The compiler never executes author JavaScript. Only the author-local `bundle`
command loads esbuild. API `validateRoomPluginArtifact` neither runs this CLI nor
installs dependencies, invokes build scripts or fetches anything. Pack and validate
use the existing shared artifact validator, including exact-byte hashes.

Input files must be regular local files: manifest <=32 KiB, entry/bundled module
and artifact <=1 MiB; each loaded dependency <=1 MiB, total source <=8 MiB and
<=128 source files. Reads check stat size before allocation and enforce the limit
while reading; UTF-8 decoding is fatal. The entry uses its actual canonical file
identity, so cyclic imports share live exports instead of creating a second
virtual entry module. Canonical source bytes are cached; source-count quota is
charged before a new load, and serialized reads check the remaining aggregate
budget before allocation. Artifact/config/message limits remain
the SDK contract's existing limits. Output directories must already exist.
Only explicit --out files are written, by same-directory temporary file + atomic
rename after validation. Existing regular outputs can be replaced; symlinks and
directories are rejected. A collision with an existing temporary filename fails
with `io_error` and leaves both that file and the selected output unchanged.
Identical source/dependency trees with the pinned compiler produce identical
bundle/artifact bytes across project locations.

Each invocation writes one JSON record to stdout. Success contains command,
hashes and byte counts; failures contain only a stable error.code, without source,
manifest props, filenames, exception text or stack traces. Exit codes:

| Exit | Meaning | Example codes |
| --- | --- | --- |
| 0 | Success / --help | — |
| 2 | Usage or nonlocal input path | cli_usage, local_path_required, explicit_root_required |
| 3 | Rejected input/artifact | SDK validation codes, source_outside_root, dependency_not_local, manifest_too_large, package_manifest_too_large, entry_too_large, source_graph_too_large, unsupported_entry_type, unsupported_source_type |
| 4 | File I/O | io_error, input_not_regular, output_not_regular, root_not_directory |
| 5 | Compiler/tool failure | bundle_failed, bundler_version_mismatch, internal_error |

## Build, test and standalone examples

Workspace dependencies are installed through pnpm and the shared lockfile.
Package checks compile before testing built files:

```sh
pnpm --filter @vrata/room-plugin-sdk build
pnpm --filter @vrata/room-plugin-sdk test
```

After building, use **pnpm pack** into an existing output directory:

```sh
pnpm --dir packages/room-plugin-sdk pack --pack-destination /absolute/existing/output-directory
```

pnpm applies the published declaration overrides. npm pack does not apply these
overrides and is not the SDK release packaging command. The package tests inspect
the real pnpm tarball's manifest and exported files to enforce this contract.

Copy either `examples/welcome-status` or `examples/auto-seat` to a fresh directory
outside the monorepo. Download/copy the verified SDK tarball into that project as
`vrata-room-plugin-sdk-0.4.0.tgz` **before install**. Both manifests depend on
`file:./vrata-room-plugin-sdk-0.4.0.tgz`, so a missing tarball fails locally instead
of querying the registry for an unrelated SDK package. Then run from that project:

```sh
npm install --ignore-scripts
npm run build
```

Each project's explicit author build invokes the public CLI bundle/pack/validate
commands and produces `entry.bundle.mjs` and one `.vrata-plugin.json` file. It
uses only the installed SDK, never runtime-web or private platform source. Both
checked-in artifacts are reproduced by the CLI integration tests.

- **welcome-status**: a multilingual configurable greeting through status.set.
- **auto-seat scaffold**: starts only on room.ready with arrivalAllowed, preserves
  an existing own seat, rotates a stable seat-ID ordering by a deterministic hash
  of the binding-scoped own alias, tries at most 8 different candidates and a
  5-second arrival window. Busy requires a newer seating snapshot before retry.
  Disconnect/dispose invalidates pending callbacks and cancels only own pending
  claims. It never emits pose, release-confirmed-seat, participantId or authority
  commands. The broker must enforce authenticated readiness, real anchors,
  generation/lease, manual veto and no arrival grant in XR. Unsupported/denied
  seating produces no seating action and a plain status when status is available.

The scaffold has no timer facade: it checks the deadline on each event/reply;
the host broker/supervisor independently enforces expiry and response deadlines.
This is author scaffolding for the T09/T10 adapter, not a claim that current
seating execution is available. Dynamic VM execution, UI upload and concurrent
seating acceptance remain the T08/T16 and T10 integration gates, as defined by
the plan; artifact build/validation is the T06 gate.

SDK and both sample sources/content are Apache-2.0. The SDK includes the full
LICENSE; each sample includes its license notice, and generated entry code
retains an SPDX/license comment. Authors bundling third-party code must retain
that code's own license notices; the CLI preserves recognized inline legal comments.

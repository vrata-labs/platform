import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esm from "../index.js";
import * as esmArtifact from "../artifact.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "package.json"));

const isGraphError = (ctor: Function, code: string) => (cause: unknown): boolean =>
  cause instanceof ctor && typeof cause === "object" && cause !== null && "code" in cause && cause.code === code;

test("require/import use distinct graphs with matching public values and shared errors within each graph", () => {
  const cjs = require("@vrata/room-plugin-sdk");
  const cjsArtifact = require("@vrata/room-plugin-sdk/artifact");
  assert.match(require.resolve("@vrata/room-plugin-sdk"), /[/\\]dist[/\\]commonjs[/\\]index\.js$/);
  assert.match(fileURLToPath(import.meta.resolve("@vrata/room-plugin-sdk")), /[/\\]dist[/\\]index\.js$/);
  assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort());
  assert.deepEqual(Object.keys(cjsArtifact).sort(), Object.keys(esmArtifact).sort());
  assert.deepEqual(cjs.ROOM_PLUGIN_LIMITS, esm.ROOM_PLUGIN_LIMITS);
  assert.equal(cjs.ROOM_PLUGIN_V2_SCHEMA_VERSION, esm.ROOM_PLUGIN_V2_SCHEMA_VERSION);
  assert.equal(cjs.ROOM_PLUGIN_V2_SDK_API_VERSION, esm.ROOM_PLUGIN_V2_SDK_API_VERSION);
  assert.deepEqual(cjs.ROOM_PLUGIN_SUPPORTED_SCHEMA_VERSIONS, esm.ROOM_PLUGIN_SUPPORTED_SCHEMA_VERSIONS);
  assert.throws(() => cjsArtifact.validateRoomPluginArtifact("bad"), error => error instanceof cjs.RoomPluginValidationError);
  assert.throws(() => esmArtifact.validateRoomPluginArtifact("bad"), error => error instanceof esm.RoomPluginValidationError);
});

test("v2 artifacts round-trip identically from ESM and CommonJS and reject tampering or unknown versions", () => {
  const cjs = require("@vrata/room-plugin-sdk");
  const cjsArtifact = require("@vrata/room-plugin-sdk/artifact");
  const manifestInput = {
    schemaVersion: 2 as const,
    sdkApiVersion: 2 as const,
    id: "dual-format-v2",
    version: "1.0.0",
    displayName: "Dual format v2",
    configSchema: { label: { type: "string" as const, required: false, minLength: 1, maxLength: 64 } }
  };
  const client = "export function init(context) { return context.config.label ?? 'ok'; }\n";

  const esmCreated = esmArtifact.createRoomPluginV2Artifact(manifestInput, client);
  const cjsCreated = cjsArtifact.createRoomPluginV2Artifact(manifestInput, client);
  assert.deepEqual(cjsCreated.bytes, esmCreated.bytes);
  assert.equal(cjsCreated.artifactSha256, esmCreated.artifactSha256);
  assert.equal(cjsCreated.clientSha256, esmCreated.clientSha256);

  const esmValidated = esmArtifact.validateAnyRoomPluginArtifact(cjsCreated.bytes, cjsCreated.artifactSha256);
  const cjsValidated = cjsArtifact.validateAnyRoomPluginArtifact(esmCreated.bytes, esmCreated.artifactSha256);
  assert.equal(esmValidated.schemaVersion, 2);
  if (esmValidated.schemaVersion !== 2) assert.fail("expected v2");
  assert.equal(cjsValidated.schemaVersion, 2);
  assert.equal(cjsValidated.clientSha256, esmValidated.clientSha256);

  const esmEnvelope = esm.parseAnyRoomPluginArtifactEnvelope(cjsCreated.bytes);
  const cjsEnvelope = cjs.parseAnyRoomPluginArtifactEnvelope(esmCreated.bytes);
  assert.equal(esmEnvelope.schemaVersion, 2);
  if (esmEnvelope.schemaVersion !== 2) assert.fail("expected v2");
  assert.equal(cjsEnvelope.schemaVersion, 2);
  assert.deepEqual(cjsEnvelope.clientBytes, esmEnvelope.clientBytes);

  // Strict v1 rejects v2 in both module graphs.
  assert.throws(() => cjsArtifact.validateRoomPluginArtifact(cjsCreated.bytes), isGraphError(cjs.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => esmArtifact.validateRoomPluginArtifact(esmCreated.bytes), isGraphError(esm.RoomPluginValidationError, "unsupported_schema_version"));

  // Tampered client module and unknown schemaVersion fail with each graph's RoomPluginValidationError.
  const tamperedClient = JSON.stringify({
    manifest: { ...esmCreated.artifact.manifest },
    client: client + " "
  });
  assert.throws(() => cjsArtifact.validateAnyRoomPluginArtifact(tamperedClient), isGraphError(cjs.RoomPluginValidationError, "entry_checksum_mismatch"));
  assert.throws(() => esmArtifact.validateAnyRoomPluginArtifact(tamperedClient), isGraphError(esm.RoomPluginValidationError, "entry_checksum_mismatch"));
  assert.throws(() => cjsArtifact.validateRoomPluginV2Artifact(cjsCreated.bytes, "0".repeat(64)), isGraphError(cjs.RoomPluginValidationError, "artifact_checksum_mismatch"));
  assert.throws(() => esmArtifact.validateRoomPluginV2Artifact(esmCreated.bytes, "0".repeat(64)), isGraphError(esm.RoomPluginValidationError, "artifact_checksum_mismatch"));

  const unknownVersion = JSON.stringify({
    manifest: { ...esmCreated.artifact.manifest, schemaVersion: 3 },
    client
  });
  assert.throws(() => cjsArtifact.validateAnyRoomPluginArtifact(unknownVersion), isGraphError(cjs.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => esmArtifact.validateAnyRoomPluginArtifact(unknownVersion), isGraphError(esm.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => cjs.parseAnyRoomPluginArtifactEnvelope(unknownVersion), isGraphError(cjs.RoomPluginValidationError, "unsupported_schema_version"));
  assert.throws(() => esm.parseAnyRoomPluginArtifactEnvelope(unknownVersion), isGraphError(esm.RoomPluginValidationError, "unsupported_schema_version"));
});

test("capability selection, bounded data schemas and v2 messages match across ESM and CommonJS graphs", () => {
  const cjs = require("@vrata/room-plugin-sdk");
  assert.deepEqual(cjs.ROOM_PLUGIN_V2_LIMITS, esm.ROOM_PLUGIN_V2_LIMITS);
  assert.deepEqual(cjs.ROOM_PLUGIN_V2_CAPABILITIES, esm.ROOM_PLUGIN_V2_CAPABILITIES);
  assert.deepEqual(cjs.ROOM_PLUGIN_V2_REJECTED_CAPABILITIES, esm.ROOM_PLUGIN_V2_REJECTED_CAPABILITIES);

  const reqs = [
    { name: "boardRead", capability: "shared.snapshot.read", version: 1, access: "read" as const, required: true },
    { name: "hullView", capability: "view.scene", version: 1, access: "write" as const, required: false, fallback: { mode: "panel-only" } }
  ];
  const host = [{ capability: "shared.snapshot.read" as const, versions: [1], access: "read" as const }];
  const esmSelected = esm.selectRoomPluginV2Capabilities(reqs, host);
  const cjsSelected = cjs.selectRoomPluginV2Capabilities(reqs, host);
  assert.deepEqual(cjsSelected, esmSelected);

  const fallbackReqs = [
    {
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write" as const,
      required: false,
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }
  ];
  const fallbackHost = [
    { capability: "motion.bind" as const, versions: [1], access: "write" as const, resources: [{ name: "ship.hull", access: "write" as const, protocolVersion: 2 }] }
  ];
  const fallbackBindings = [{ logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write" as const, protocolVersion: 2 }];
  assert.deepEqual(
    cjs.selectRoomPluginV2Capabilities(fallbackReqs, fallbackHost, fallbackBindings),
    esm.selectRoomPluginV2Capabilities(fallbackReqs, fallbackHost, fallbackBindings)
  );
  assert.throws(
    () => cjs.selectRoomPluginV2Capabilities(
      [...fallbackReqs, { name: "hullMotion", capability: "motion.bind", version: 1, access: "write", required: true, resource: "ship.hull" }],
      fallbackHost,
      fallbackBindings
    ),
    isGraphError(cjs.RoomPluginValidationError, "owner_conflict")
  );
  assert.throws(
    () => esm.selectRoomPluginV2Capabilities(
      [...fallbackReqs, { name: "hullMotion", capability: "motion.bind", version: 1, access: "write" as const, required: true, resource: "ship.hull" }],
      fallbackHost,
      fallbackBindings
    ),
    isGraphError(esm.RoomPluginValidationError, "owner_conflict")
  );

  assert.throws(
    () => cjs.selectRoomPluginV2Capabilities([{ name: "hand", capability: "shared.personalSnapshots", version: 1, access: "read", required: true }], host),
    isGraphError(cjs.RoomPluginValidationError, "unsupported_personal_snapshots")
  );
  assert.throws(
    () => esm.selectRoomPluginV2Capabilities([{ name: "hand", capability: "shared.personalSnapshots", version: 1, access: "read", required: true }], host),
    isGraphError(esm.RoomPluginValidationError, "unsupported_personal_snapshots")
  );

  const contract = {
    sdkApiVersion: 2 as const,
    commands: [{ channel: "board", name: "move", schemaVersion: 1, payloadSchema: { type: "object" as const, properties: { to: { type: "string" as const, minBytes: 2, maxBytes: 2 } }, required: ["to"] } }]
  };
  const cmd = { sdkApiVersion: 2, kind: "command", direction: "client->host", channel: "board", name: "move", schemaVersion: 1, commandId: "c1", expectedRevision: 0, payload: { to: "e4" } };
  assert.deepEqual(cjs.validateRoomPluginV2Message(contract, cmd, { grantedAccess: "write" }), esm.validateRoomPluginV2Message(contract, cmd, { grantedAccess: "write" }));
  assert.throws(
    () => cjs.validateRoomPluginV2Message(contract, cmd, { grantedAccess: "read" }),
    isGraphError(cjs.RoomPluginValidationError, "write_not_allowed")
  );
  assert.throws(
    () => esm.validateRoomPluginV2Message(contract, cmd, { grantedAccess: "read" }),
    isGraphError(esm.RoomPluginValidationError, "write_not_allowed")
  );
  const outcome = { sdkApiVersion: 2, kind: "commandOutcome", direction: "host->client", channel: "board", name: "move", schemaVersion: 1, commandId: "c1", status: "accepted" };
  assert.throws(
    () => cjs.validateRoomPluginV2Message(contract, outcome, { grantedCapabilities: ["shared.snapshot.read"] }),
    isGraphError(cjs.RoomPluginValidationError, "write_not_allowed")
  );
  assert.throws(
    () => esm.validateRoomPluginV2Message(contract, outcome, { grantedCapabilities: ["shared.snapshot.read"] }),
    isGraphError(esm.RoomPluginValidationError, "write_not_allowed")
  );
});

test("two-part v2 artifacts and verifiable client extraction match across ESM and CommonJS graphs", () => {
  const cjs = require("@vrata/room-plugin-sdk");
  const cjsArtifact = require("@vrata/room-plugin-sdk/artifact");
  const serverMarker = "CJS_ESM_SERVER_ONLY_MARKER";
  const manifestInput = {
    schemaVersion: 2 as const,
    sdkApiVersion: 2 as const,
    id: "dual-two-part",
    version: "1.0.0",
    displayName: "Dual two-part",
    configSchema: {},
    channels: [
      {
        name: "board",
        owner: "room" as const,
        stateVersion: 1,
        commands: [
          {
            name: "move",
            schemaVersion: 1,
            payloadSchema: { type: "object" as const, properties: { to: { type: "string" as const, minBytes: 2, maxBytes: 2 } }, required: ["to"] }
          }
        ],
        publicSnapshot: {
          schemaVersion: 1,
          visibility: "public" as const,
          schema: { type: "object" as const, properties: { turn: { type: "enum" as const, values: ["white", "black"] } }, required: ["turn"] }
        }
      }
    ]
  };
  const client = "export function init() { return 'client'; }\n";
  const room = `const secret = "${serverMarker}";\nexport function decide(s) { return { state: s, publicView: { turn: 'white' }, secret }; }\n`;

  const esmCreated = esmArtifact.createRoomPluginV2Artifact(manifestInput, client, room);
  const cjsCreated = cjsArtifact.createRoomPluginV2Artifact(manifestInput, client, room);
  assert.deepEqual(cjsCreated.bytes, esmCreated.bytes);
  assert.equal(cjsCreated.roomSha256, esmCreated.roomSha256);

  const esmExtracted = esmArtifact.extractRoomPluginV2ClientArtifact(cjsCreated.bytes, cjsCreated.artifactSha256);
  const cjsExtracted = cjsArtifact.extractRoomPluginV2ClientArtifact(esmCreated.bytes, esmCreated.artifactSha256);
  assert.deepEqual(cjsExtracted.bytes, esmExtracted.bytes);
  assert.equal(cjsExtracted.clientPartSha256, esmExtracted.clientPartSha256);
  assert.equal(new TextDecoder().decode(esmExtracted.bytes).includes(serverMarker), false);

  assert.deepEqual(cjs.parseRoomPluginV2ClientArtifactEnvelope(esmExtracted.bytes).clientBytes, esm.parseRoomPluginV2ClientArtifactEnvelope(cjsExtracted.bytes).clientBytes);
  assert.equal(cjsArtifact.validateRoomPluginV2ClientArtifact(esmExtracted.bytes, { expectedSourceArtifactSha256: esmCreated.artifactSha256 }).clientSha256, esmCreated.clientSha256);

  const tamperedRoom = JSON.stringify({ ...JSON.parse(new TextDecoder().decode(esmCreated.bytes)), room: room + " " });
  assert.throws(() => cjsArtifact.validateRoomPluginV2Artifact(tamperedRoom), isGraphError(cjs.RoomPluginValidationError, "room_checksum_mismatch"));
  assert.throws(() => esmArtifact.validateRoomPluginV2Artifact(tamperedRoom), isGraphError(esm.RoomPluginValidationError, "room_checksum_mismatch"));

  const conflictingOwners = { ...manifestInput, channels: [manifestInput.channels[0], manifestInput.channels[0]] };
  assert.throws(() => cjsArtifact.createRoomPluginV2Artifact(conflictingOwners, client, room), isGraphError(cjs.RoomPluginValidationError, "owner_conflict"));
  assert.throws(() => esmArtifact.createRoomPluginV2Artifact(conflictingOwners, client, room), isGraphError(esm.RoomPluginValidationError, "owner_conflict"));

  assert.throws(() => cjsArtifact.createRoomPluginV2Artifact(manifestInput, client, client), isGraphError(cjs.RoomPluginValidationError, "invalid_module"));
  assert.throws(() => esmArtifact.createRoomPluginV2Artifact(manifestInput, client, client), isGraphError(esm.RoomPluginValidationError, "invalid_module"));
});

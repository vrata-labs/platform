import { ROOM_PLUGIN_V2_CAPABILITY_SPECS, type RoomPluginV2CapabilityId } from "@vrata/room-plugin-sdk";
import {
  createRoomPluginArtifact,
  createRoomPluginV2Artifact,
  type ValidatedRoomPluginArtifact,
  type ValidatedRoomPluginV2Artifact
} from "@vrata/room-plugin-sdk/artifact";
import {
  ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
  type RoomPluginBindingDescriptorV2,
  type RoomPluginPackage,
  type RoomPluginPackageState,
  type RoomPluginRepository,
  type RoomPluginScope,
  type StoredRoomPluginBinding
} from "./contracts.js";
import { validatePersistedRoomPluginManifest } from "./format.js";
import { roomPluginPrefix } from "./storage.js";
import { SceneResourceInventory } from "./access-policy.js";
import { resourceGlb } from "@vrata/shared-types/testing/scene-resources";

export const RW_FIXTURE_BACKEND_FINGERPRINT = "a".repeat(64);

function required(capability: RoomPluginV2CapabilityId, resource?: string) {
  return { name: resource ?? capability, capability, version: 1, required: true,
    access: ROOM_PLUGIN_V2_CAPABILITY_SPECS[capability].access, ...(resource ? { resource } : {}) };
}

const sceneResources = [
  { id: "valve_a", node: "Valve", actions: ["pick"], properties: { rotation: "quaternion", visibility: "boolean" } },
  { id: "other", node: "Other", actions: [], properties: { rotation: "quaternion" } },
  { id: "chess_board", node: "Board", actions: ["pick"], properties: {} },
  { id: "chess_pieces", node: "Pieces", actions: [], properties: { pose: "m+quaternion" } },
  { id: "arm_joint", node: "Arm", actions: [], properties: { pose: "m+quaternion" } }
];
const model = resourceGlb(sceneResources.map(({ node }) => ({ name: node })));

export function fixturePolicy(descriptor: RoomPluginBindingDescriptorV2) {
  return { descriptor, currentScene: descriptor.scene, availableResources: descriptor.resources,
    sceneInventory: descriptor.scene ? new SceneResourceInventory(descriptor.scene, { glbPath: "scene.glb", sceneResources }, model) : undefined,
    availableCatalogRefs: descriptor.catalogRefs,
    availableCapabilities: descriptor.capabilities.map(capability => ({ capability, versions: [1] })) };
}
export const RW_FIXTURE_POLICY_FINGERPRINT = "c".repeat(64);
export const RW_FIXTURE_SCENE_HASH = "d".repeat(64);
export const RW_FIXTURE_PUBLIC_CATALOG_FINGERPRINT = "e".repeat(64);
export const RW_FIXTURE_EXTERNAL_CATALOG_FINGERPRINT = "f".repeat(64);
export const RW_MAX_CHANNEL = `${"c".repeat(32)}.${"c".repeat(31)}`;
export const RW_MAX_OPERATION = `${"o".repeat(32)}.${"o".repeat(31)}`;

export const RW_FIXTURE_ROOM_MARKERS = Object.freeze({
  chess: "VRATA_ROOM_ONLY_MARKER_CHESS_9f21",
  hybrid: "VRATA_ROOM_ONLY_MARKER_HYBRID_4c88",
  reservedSettled: "VRATA_ROOM_ONLY_MARKER_RESERVED_7b03",
  deleted: "VRATA_ROOM_ONLY_MARKER_DELETED_2a19"
} as const);

export interface MixedLibraryFixturePackage {
  readonly key: string;
  readonly record: RoomPluginPackage;
  readonly artifact: ValidatedRoomPluginArtifact | ValidatedRoomPluginV2Artifact;
}

export interface MixedLibraryFixture {
  readonly scope: RoomPluginScope;
  readonly revision: number;
  readonly packages: readonly MixedLibraryFixturePackage[];
  readonly bindings: readonly StoredRoomPluginBinding[];
  readonly byKey: Readonly<Record<string, MixedLibraryFixturePackage>>;
}

function fixtureUuid(ordinal: number): string {
  return `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
}

function fixtureTimestamp(ordinal: number): string {
  return new Date(Date.UTC(2026, 11, 15, 12, 0, ordinal)).toISOString();
}

function buildPackageRecord(
  scope: RoomPluginScope,
  ordinal: number,
  artifact: ValidatedRoomPluginArtifact | ValidatedRoomPluginV2Artifact,
  options: {
    state: RoomPluginPackageState;
    uploadSettled: boolean;
    backendFingerprint?: string | null;
  }
): RoomPluginPackage {
  const packageId = fixtureUuid(ordinal);
  const manifest = validatePersistedRoomPluginManifest(artifact.artifact.manifest);
  return {
    tenantId: scope.tenantId,
    roomId: scope.roomId,
    packageId,
    pluginId: manifest.id,
    version: manifest.version,
    artifactSha256: artifact.artifactSha256,
    byteLength: artifact.byteLength,
    manifest,
    storageKey: `${roomPluginPrefix(scope)}${packageId}/${artifact.artifactSha256}.vrata-plugin.json`,
    backendFingerprint: options.backendFingerprint === undefined ? RW_FIXTURE_BACKEND_FINGERPRINT : options.backendFingerprint,
    state: options.state,
    uploadSettled: options.uploadSettled,
    createdAt: fixtureTimestamp(ordinal)
  };
}

/**
 * Deterministic R-fixture covering all W storage record kinds:
 * - v1 ready bound (descriptor=NULL), v1 ready with backend_fingerprint=NULL, v1 deleted tombstone
 * - v2 ready client-only with scene resources (owner=client, stateVersion=0)
 * - v2 ready client-only with public-data catalogRef & fallbackModes (owner=client, scene=null)
 * - v2 ready client+room (owner=room, stateVersion=1)
 * - v2 ready client+external channel with motion resources & external-api catalogRef (owner=external, stateVersion=3)
 * - v2 ready hybrid client+room+external (owner=mixed, stateVersion=4)
 * - v2 reserved unsettled, v2 reserved settled, v2 cleanup-pending, v2 deleted tombstone
 */
export function createMixedLibraryFixture(scope: RoomPluginScope, { optionalMotion = false } = {}): MixedLibraryFixture {
  const owned: RoomPluginScope = { tenantId: scope.tenantId, roomId: scope.roomId };

  const legacyWelcomeArtifact = createRoomPluginArtifact(
    {
      schemaVersion: 1,
      sdkApiVersion: 1,
      id: "legacy-welcome",
      version: "1.0.0",
      displayName: "Legacy Welcome",
      requestedCapabilities: ["status.set"],
      configSchema: {
        greeting: { type: "string", required: true, minLength: 1, maxLength: 64 }
      }
    },
    "export function init(ctx) { ctx.setStatus('welcome'); }"
  );

  const legacyNullBackendArtifact = createRoomPluginArtifact(
    {
      schemaVersion: 1,
      sdkApiVersion: 1,
      id: "legacy-null-backend",
      version: "1.0.0",
      displayName: "Legacy Null Backend",
      requestedCapabilities: [],
      configSchema: {}
    },
    "export function init() { return 'legacy-null'; }"
  );

  const legacyDeletedArtifact = createRoomPluginArtifact(
    {
      schemaVersion: 1,
      sdkApiVersion: 1,
      id: "legacy-deleted",
      version: "1.0.0",
      displayName: "Legacy Deleted",
      requestedCapabilities: ["status.set"],
      configSchema: {}
    },
    "export function init() { return 'legacy-deleted'; }"
  );

  const v2LocalTrainerArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-local-trainer",
      version: "2.0.0",
      displayName: "Local Valve Trainer",
      capabilities: [required("input.ui"), required("input.scene", "valve.pick"),
        required("view.ui"), required("view.scene", "valve.pose")],
      configSchema: {
        difficulty: { type: "enum", required: true, values: ["basic", "advanced"] }
      }
    },
    "export function mount() { return 'local-trainer-client'; }"
  );

  const v2PublicChartArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-public-chart",
      version: "2.0.0",
      displayName: "Public Quotes Chart",
      capabilities: [required("input.ui"), required("data.public.read", "market.quotes"),
        { name: "chart", capability: "view.series", version: 1, access: "write", required: false,
          fallback: { mode: "table_only", capability: "view.ui", capabilityVersion: 1 } }],
      configSchema: {
        symbol: { type: "string", required: true, minLength: 1, maxLength: 16 }
      }
    },
    "export function mount() { return 'public-chart-client'; }"
  );

  const v2RoomChessArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-room-chess",
      version: "2.1.0",
      displayName: "Room Chess",
      capabilities: [required("input.ui"), required("input.scene", "board.pick"), required("view.ui"),
        required("view.scene", "pieces.pose"), required("shared.snapshot.read"),
        required("shared.command.send"), required("room.execute")],
      configSchema: {
        rated: { type: "boolean", required: false }
      },
      channels: [
        {
          name: "board",
          owner: "room",
          stateVersion: 1,
          commands: [
            {
              name: "move",
              schemaVersion: 1,
              payloadSchema: {
                type: "object",
                properties: {
                  from: { type: "string", minBytes: 2, maxBytes: 4, plainText: true },
                  to: { type: "string", minBytes: 2, maxBytes: 4, plainText: true }
                },
                required: ["from", "to"]
              },
              outcomeSchema: {
                type: "object",
                properties: { accepted: { type: "boolean" } },
                required: ["accepted"]
              }
            },
            {
              name: "reset",
              schemaVersion: 1,
              payloadSchema: { type: "object", properties: {} }
            },
            {
              name: "piece.move",
              schemaVersion: 1,
              payloadSchema: { type: "object", properties: {} }
            }
          ],
          publicSnapshot: {
            schemaVersion: 1,
            visibility: "public",
            schema: {
              type: "object",
              properties: {
                turn: { type: "enum", values: ["white", "black"] },
                ply: { type: "number", minimum: 0, maximum: 500, integer: true }
              },
              required: ["turn", "ply"]
            }
          }
        },
        ...[["board.piece", "move"], [RW_MAX_CHANNEL, RW_MAX_OPERATION]].map(([name, operation]) => ({
          name,
          owner: "room" as const,
          stateVersion: 1,
          commands: [{ name: operation, schemaVersion: 1, payloadSchema: { type: "object" as const, properties: {} } }],
          publicSnapshot: { schemaVersion: 1, schema: { type: "object" as const, properties: {} } }
        }))
      ]
    },
    "export function mount() { return 'chess-client'; }",
    `export function decide() { return '${RW_FIXTURE_ROOM_MARKERS.chess}'; }`
  );

  const v2ExternalSimArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-external-sim",
      version: "2.0.0",
      displayName: "External Motion Sim",
      capabilities: [required("view.ui"),
        ...(optionalMotion ? [
          { ...required("motion.stream.read"), name: "sim" },
          { ...required("motion.stream.read"), name: "missing", required: false, fallback: { mode: "static" } }
        ] : [required("motion.stream.read")]),
        { ...required("motion.bind", "rig.arm"), resource: optionalMotion ? "sim" : "rig.arm" },
        required("shared.snapshot.read"), required("shared.command.send")],
      configSchema: {},
      channels: [
        {
          name: "sim",
          owner: "external",
          connection: "sim.gateway",
          protocolVersion: 2,
          stateVersion: 3,
          commands: [
            {
              name: "impulse",
              schemaVersion: 1,
              payloadSchema: {
                type: "object",
                properties: { force: { type: "number", minimum: 0, maximum: 100 } },
                required: ["force"]
              }
            }
          ],
          publicSnapshot: {
            schemaVersion: 2,
            schema: {
              type: "object",
              properties: { angle: { type: "number", minimum: -360, maximum: 360 } },
              required: ["angle"]
            }
          }
        }
      ]
    },
    "export function mount() { return 'external-sim-client'; }"
  );

  const v2HybridAppArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-hybrid-app",
      version: "2.2.0",
      displayName: "Hybrid Room + External",
      capabilities: [required("view.ui"), required("view.series"), required("shared.snapshot.read"),
        required("shared.command.send"), required("room.execute")],
      configSchema: {},
      channels: [
        {
          name: "table",
          owner: "room",
          stateVersion: 2,
          commands: [
            {
              name: "select",
              schemaVersion: 1,
              payloadSchema: {
                type: "object",
                properties: { slot: { type: "number", minimum: 0, maximum: 16, integer: true } },
                required: ["slot"]
              }
            }
          ],
          publicSnapshot: {
            schemaVersion: 1,
            schema: {
              type: "object",
              properties: { activeSlot: { type: "number", minimum: 0, maximum: 16, integer: true } },
              required: ["activeSlot"]
            }
          }
        },
        {
          name: "telemetry",
          owner: "external",
          connection: "sim.feed",
          protocolVersion: 1,
          stateVersion: 4,
          commands: [],
          publicSnapshot: {
            schemaVersion: 1,
            schema: {
              type: "object",
              properties: { tempC: { type: "number", minimum: -100, maximum: 500 } },
              required: ["tempC"]
            }
          }
        }
      ]
    },
    "export function mount() { return 'hybrid-client'; }",
    `export function decide() { return '${RW_FIXTURE_ROOM_MARKERS.hybrid}'; }`
  );

  const v2ReservedUnsettledArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-reserved-unsettled",
      version: "2.0.0",
      displayName: "V2 Reserved Unsettled",
      configSchema: {}
    },
    "export function mount() { return 'reserved-unsettled'; }"
  );

  const v2ReservedSettledArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-reserved-settled",
      version: "2.0.0",
      displayName: "V2 Reserved Settled",
      configSchema: {},
      channels: [
        {
          name: "stage",
          owner: "room",
          stateVersion: 1,
          commands: [],
          publicSnapshot: {
            schemaVersion: 1,
            schema: { type: "object", properties: { ready: { type: "boolean" } }, required: ["ready"] }
          }
        }
      ]
    },
    "export function mount() { return 'reserved-settled-client'; }",
    `export function decide() { return '${RW_FIXTURE_ROOM_MARKERS.reservedSettled}'; }`
  );

  const v2CleanupPendingArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-cleanup-pending",
      version: "2.0.0",
      displayName: "V2 Cleanup Pending",
      configSchema: {},
      channels: [
        {
          name: "feed",
          owner: "external",
          connection: "feed.readonly",
          stateVersion: 1,
          commands: [],
          publicSnapshot: {
            schemaVersion: 1,
            schema: { type: "object", properties: { tick: { type: "number", minimum: 0, maximum: 1000000, integer: true } } }
          }
        }
      ]
    },
    "export function mount() { return 'cleanup-pending-client'; }"
  );

  const v2DeletedArtifact = createRoomPluginV2Artifact(
    {
      schemaVersion: 2,
      sdkApiVersion: 2,
      id: "v2-deleted",
      version: "2.0.0",
      displayName: "V2 Deleted Tombstone",
      configSchema: {},
      channels: [
        {
          name: "archive",
          owner: "room",
          stateVersion: 1,
          commands: [],
          publicSnapshot: {
            schemaVersion: 1,
            schema: { type: "object", properties: { done: { type: "boolean" } } }
          }
        }
      ]
    },
    "export function mount() { return 'deleted-client'; }",
    `export function decide() { return '${RW_FIXTURE_ROOM_MARKERS.deleted}'; }`
  );

  const packages: MixedLibraryFixturePackage[] = [
    {
      key: "legacyWelcome",
      artifact: legacyWelcomeArtifact,
      record: buildPackageRecord(owned, 1, legacyWelcomeArtifact, { state: "ready", uploadSettled: true })
    },
    {
      key: "legacyNullBackend",
      artifact: legacyNullBackendArtifact,
      record: buildPackageRecord(owned, 2, legacyNullBackendArtifact, { state: "ready", uploadSettled: true, backendFingerprint: null })
    },
    {
      key: "legacyDeleted",
      artifact: legacyDeletedArtifact,
      record: buildPackageRecord(owned, 3, legacyDeletedArtifact, { state: "deleted", uploadSettled: true })
    },
    {
      key: "v2LocalTrainer",
      artifact: v2LocalTrainerArtifact,
      record: buildPackageRecord(owned, 4, v2LocalTrainerArtifact, { state: "ready", uploadSettled: true })
    },
    {
      key: "v2PublicChart",
      artifact: v2PublicChartArtifact,
      record: buildPackageRecord(owned, 5, v2PublicChartArtifact, { state: "ready", uploadSettled: true })
    },
    {
      key: "v2RoomChess",
      artifact: v2RoomChessArtifact,
      record: buildPackageRecord(owned, 6, v2RoomChessArtifact, { state: "ready", uploadSettled: true })
    },
    {
      key: "v2ExternalSim",
      artifact: v2ExternalSimArtifact,
      record: buildPackageRecord(owned, 7, v2ExternalSimArtifact, { state: "ready", uploadSettled: true })
    },
    {
      key: "v2HybridApp",
      artifact: v2HybridAppArtifact,
      record: buildPackageRecord(owned, 8, v2HybridAppArtifact, { state: "ready", uploadSettled: true })
    },
    {
      key: "v2ReservedUnsettled",
      artifact: v2ReservedUnsettledArtifact,
      record: buildPackageRecord(owned, 9, v2ReservedUnsettledArtifact, { state: "reserved", uploadSettled: false })
    },
    {
      key: "v2ReservedSettled",
      artifact: v2ReservedSettledArtifact,
      record: buildPackageRecord(owned, 10, v2ReservedSettledArtifact, { state: "reserved", uploadSettled: true })
    },
    {
      key: "v2CleanupPending",
      artifact: v2CleanupPendingArtifact,
      record: buildPackageRecord(owned, 11, v2CleanupPendingArtifact, { state: "cleanup-pending", uploadSettled: true })
    },
    {
      key: "v2Deleted",
      artifact: v2DeletedArtifact,
      record: buildPackageRecord(owned, 12, v2DeletedArtifact, { state: "deleted", uploadSettled: true })
    }
  ];

  const byKey: Record<string, MixedLibraryFixturePackage> = {};
  for (const item of packages) byKey[item.key] = item;

  const localTrainerDescriptor: RoomPluginBindingDescriptorV2 = {
    descriptorVersion: ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
    readRoles: ["guest", "member", "presenter", "host", "owner", "administrator"],
    operationRoles: {},
    capabilities: ["input.ui", "input.scene", "view.ui", "view.scene"],
    scene: { version: "trainer-scene@1.0.0", contentHash: RW_FIXTURE_SCENE_HASH },
    resources: [
      { logicalName: "valve.pick", capability: "input.scene", hostResource: "node:valve_a", access: "read", protocolVersion: 1 },
      { logicalName: "valve.pose", capability: "view.scene", hostResource: "node:valve_a", property: "rotation", access: "write", protocolVersion: 1 }
    ],
    catalogRefs: [],
    policyFingerprint: RW_FIXTURE_POLICY_FINGERPRINT,
    owner: "client",
    stateVersion: 0,
    channels: []
  };

  const publicChartDescriptor: RoomPluginBindingDescriptorV2 = {
    descriptorVersion: ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
    readRoles: ["guest", "member", "presenter", "host", "owner"],
    operationRoles: {},
    capabilities: ["input.ui", "view.ui", "data.public.read"],
    fallbackModes: ["table_only"],
    scene: null,
    resources: [],
    catalogRefs: [
      {
        logicalName: "market.quotes",
        catalogId: "catalog:public:quotes-v1",
        kind: "public-data",
        protocolVersion: 1,
        targetFingerprint: RW_FIXTURE_PUBLIC_CATALOG_FINGERPRINT,
        access: "read"
      }
    ],
    policyFingerprint: RW_FIXTURE_POLICY_FINGERPRINT,
    owner: "client",
    stateVersion: 0,
    channels: []
  };

  const roomChessDescriptor: RoomPluginBindingDescriptorV2 = {
    descriptorVersion: ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
    readRoles: ["guest", "member", "presenter", "host", "owner", "administrator"],
    operationRoles: {
      board: { move: ["member", "presenter", "host", "owner"], reset: ["host", "owner", "administrator"], "piece.move": ["member"] },
      "board.piece": { move: ["host"] },
      [RW_MAX_CHANNEL]: { [RW_MAX_OPERATION]: ["owner"] }
    },
    capabilities: ["input.ui", "input.scene", "view.ui", "view.scene", "shared.snapshot.read", "shared.command.send", "room.execute"],
    scene: { version: "chess-hall@2.1.0", contentHash: RW_FIXTURE_SCENE_HASH },
    resources: [
      { logicalName: "board.pick", capability: "input.scene", hostResource: "node:chess_board", access: "read", protocolVersion: 1 },
      { logicalName: "pieces.pose", capability: "view.scene", hostResource: "node:chess_pieces", property: "pose", access: "write", protocolVersion: 1 }
    ],
    catalogRefs: [],
    policyFingerprint: RW_FIXTURE_POLICY_FINGERPRINT,
    owner: "room",
    stateVersion: 1,
    channels: [
      {
        name: "board",
        owner: "room",
        stateVersion: 1,
        snapshotSchemaVersion: 1,
        permissions: {
          readRoles: ["guest", "member", "presenter", "host", "owner", "administrator"],
          operationRoles: {
            move: ["member", "presenter", "host", "owner"],
            "piece.move": ["member", "host"],
            reset: ["host", "owner", "administrator"]
          }
        }
      },
      {
        name: "board.piece",
        owner: "room",
        stateVersion: 1,
        snapshotSchemaVersion: 1,
        permissions: { readRoles: ["member", "host"], operationRoles: { move: ["member", "host"] } }
      },
      {
        name: RW_MAX_CHANNEL,
        owner: "room",
        stateVersion: 1,
        snapshotSchemaVersion: 1,
        permissions: { readRoles: ["owner"], operationRoles: { [RW_MAX_OPERATION]: ["owner"] } }
      }
    ]
  };

  const externalSimDescriptor: RoomPluginBindingDescriptorV2 = {
    descriptorVersion: ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
    readRoles: ["member", "presenter", "host", "owner"],
    operationRoles: { sim: { impulse: ["presenter", "host", "owner"] } },
    capabilities: ["view.ui", "motion.stream.read", "motion.bind", "shared.snapshot.read", "shared.command.send"],
    ...(optionalMotion ? { fallbackModes: ["static"] } : {}),
    scene: { version: "lab-rig@3.0.0" },
    resources: [
      { logicalName: "rig.arm", capability: "motion.bind", hostResource: "node:arm_joint", property: "pose", access: "write", protocolVersion: 1 }
    ],
    catalogRefs: [
      {
        logicalName: "sim.gateway",
        catalogId: "external:sim-gateway-v2",
        kind: "external-api",
        protocolVersion: 2,
        targetFingerprint: RW_FIXTURE_EXTERNAL_CATALOG_FINGERPRINT,
        access: "write"
      }
    ],
    policyFingerprint: RW_FIXTURE_POLICY_FINGERPRINT,
    owner: "external",
    stateVersion: 3,
    channels: [
      {
        name: "sim",
        owner: "external",
        stateVersion: 3,
        snapshotSchemaVersion: 2,
        catalogRef: "sim.gateway",
        protocolVersion: 2,
        permissions: {
          readRoles: ["member", "presenter", "host", "owner"],
          operationRoles: {
            impulse: ["presenter", "host", "owner"]
          }
        }
      }
    ]
  };

  const hybridAppDescriptor: RoomPluginBindingDescriptorV2 = {
    descriptorVersion: ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
    readRoles: ["guest", "member", "presenter", "host", "owner"],
    operationRoles: { table: { select: ["host", "owner"] } },
    capabilities: ["view.ui", "view.series", "shared.snapshot.read", "shared.command.send", "room.execute"],
    scene: null,
    resources: [],
    catalogRefs: [
      {
        logicalName: "sim.feed",
        catalogId: "external:telemetry-feed-v1",
        kind: "external-api",
        protocolVersion: 1,
        targetFingerprint: RW_FIXTURE_EXTERNAL_CATALOG_FINGERPRINT,
        access: "read"
      }
    ],
    policyFingerprint: RW_FIXTURE_POLICY_FINGERPRINT,
    owner: "mixed",
    stateVersion: 4,
    channels: [
      {
        name: "table",
        owner: "room",
        stateVersion: 2,
        snapshotSchemaVersion: 1,
        permissions: {
          readRoles: ["guest", "member", "presenter", "host", "owner"],
          operationRoles: { select: ["host", "owner"] }
        }
      },
      {
        name: "telemetry",
        owner: "external",
        stateVersion: 4,
        snapshotSchemaVersion: 1,
        catalogRef: "sim.feed",
        protocolVersion: 1,
        permissions: {
          readRoles: ["guest", "member", "presenter", "host", "owner"],
          operationRoles: {}
        }
      }
    ]
  };

  const makeBinding = (
    pkg: RoomPluginPackage,
    ordinal: number,
    options: {
      enabled: boolean;
      config: StoredRoomPluginBinding["config"];
      approvedCapabilities: StoredRoomPluginBinding["approvedCapabilities"];
      descriptor?: RoomPluginBindingDescriptorV2;
    }
  ): StoredRoomPluginBinding => ({
    tenantId: owned.tenantId,
    roomId: owned.roomId,
    packageId: pkg.packageId,
    pluginId: pkg.pluginId,
    version: pkg.version,
    artifactSha256: pkg.artifactSha256,
    bindingId: fixtureUuid(100 + ordinal),
    generation: ordinal,
    bindingRevision: ordinal,
    enabled: options.enabled,
    approvedCapabilities: options.approvedCapabilities,
    config: options.config,
    ...(options.descriptor !== undefined ? { descriptor: options.descriptor } : {})
  });

  const bindings: StoredRoomPluginBinding[] = [
    makeBinding(byKey.legacyWelcome.record, 1, {
      enabled: true,
      approvedCapabilities: ["status.set"],
      config: { greeting: "Hello from v1" }
    }),
    makeBinding(byKey.v2LocalTrainer.record, 2, {
      enabled: false,
      approvedCapabilities: [],
      config: { difficulty: "basic" },
      descriptor: localTrainerDescriptor
    }),
    makeBinding(byKey.v2PublicChart.record, 3, {
      enabled: false,
      approvedCapabilities: [],
      config: { symbol: "BTCUSD" },
      descriptor: publicChartDescriptor
    }),
    makeBinding(byKey.v2RoomChess.record, 4, {
      enabled: true,
      approvedCapabilities: [],
      config: { rated: true },
      descriptor: roomChessDescriptor
    }),
    makeBinding(byKey.v2ExternalSim.record, 5, {
      enabled: false,
      approvedCapabilities: [],
      config: {},
      descriptor: externalSimDescriptor
    }),
    makeBinding(byKey.v2HybridApp.record, 6, {
      enabled: false,
      approvedCapabilities: [],
      config: {},
      descriptor: hybridAppDescriptor
    })
  ];

  return { scope: owned, revision: bindings.length, packages, bindings, byKey };
}

/**
 * Seeds the complete mixed v1/v2 R-fixture through real lifecycle transitions
 * so both PostgreSQL triggers/constraints and Memory parity rules are exercised.
 */
export async function seedMixedLibraryFixture(
  repository: RoomPluginRepository,
  scope: RoomPluginScope
): Promise<MixedLibraryFixture> {
  const fixture = createMixedLibraryFixture(scope);
  await seedLibraryRecords(repository, fixture);
  return fixture;
}

export async function seedLibraryRecords(
  repository: RoomPluginRepository,
  fixture: Pick<MixedLibraryFixture, "scope" | "packages" | "bindings" | "revision">
): Promise<void> {
  await repository.transaction(fixture.scope, async tx => {
    for (const { record } of fixture.packages) {
      await tx.insertPackage({ ...record, state: "reserved", uploadSettled: false });
      if (record.uploadSettled) {
        await tx.setUploadSettled(record.packageId);
      }
      if (record.state === "ready") {
        await tx.setPackageState(record.packageId, "ready");
      } else if (record.state === "cleanup-pending") {
        await tx.setPackageState(record.packageId, "cleanup-pending");
      } else if (record.state === "deleted") {
        await tx.setPackageState(record.packageId, "cleanup-pending");
        await tx.setPackageState(record.packageId, "deleted");
      }
    }
    for (const binding of fixture.bindings) {
      await tx.saveBinding(binding);
    }
    tx.state.revision = fixture.revision;
    await tx.saveState();
  });
}

import test from "node:test";
import assert from "node:assert/strict";
import {
  assertRoomPluginV2CapabilityAccess,
  selectRoomPluginV2Capabilities,
  validateRoomPluginLogicalName,
  validateRoomPluginV2CapabilityRequirements,
  validateRoomPluginV2HostCapabilities,
  validateRoomPluginV2ResourceBindings,
  type RoomPluginV2CapabilityRequirement,
  type RoomPluginV2HostCapability,
  type RoomPluginV2ResourceBinding
} from "../capabilities.js";
import { RoomPluginValidationError, type RoomPluginValidationErrorCode } from "../errors.js";
import { localPluginDescriptor } from "../local-binding.js";
import { validateRoomPluginV2Manifest } from "../manifest.js";
import { readFileSync } from "node:fs";

test("room approval requires a supported owner and explicit channel grants for known roles", () => {
  const example = JSON.parse(readFileSync(new URL("../../examples/chess/manifest.json", import.meta.url), "utf8"));
  const manifest = validateRoomPluginV2Manifest({ ...example, clientSha256: "1".repeat(64), roomSha256: "2".repeat(64) });
  const local = { roles: ["guest", "member", "host"], policyFingerprint: "a".repeat(64), scene: null, targets: [] };
  const policy = { ...local, roomPolicyFingerprint: "b".repeat(64) };
  const readRoles = ["member", "guest"];
  const board = { name: "board", readRoles, operationRoles: { move: ["member"] } };
  const choice = { readRoles, assignments: {}, channels: [board] };
  error(() => localPluginDescriptor(manifest, local, choice), "unsupported_capability");
  error(() => localPluginDescriptor(manifest, policy, { ...choice, channels: [] }), "unsupported_capability");
  const invalid: Record<string, string[]>[] = [{ move: ["host"] }, { move: ["unknown"] }, { move: ["member", "member"] }, { reset: ["member"] }];
  for (const operationRoles of invalid) {
    error(() => localPluginDescriptor(manifest, policy, { ...choice, channels: [{ ...board, operationRoles }] }), "invalid_data");
  }
  const approved = localPluginDescriptor(manifest, policy, choice);
  assert.equal(approved.policyFingerprint, policy.roomPolicyFingerprint);
  assert.deepEqual(approved.channels[0].permissions, { readRoles: ["guest", "member"], operationRoles: { move: ["member"] } });
  assert.deepEqual(approved.operationRoles, { board: { move: ["member"] } });
});

test("external approval pins the stream, node and server connection independently of command roles", () => {
  const example = JSON.parse(readFileSync(new URL("../../examples/vodohod/manifest.json", import.meta.url), "utf8"));
  const manifest = validateRoomPluginV2Manifest({ ...example, clientSha256: "1".repeat(64) });
  const target = { catalogId: "source", protocolVersion: 2, targetFingerprint: "a".repeat(64),
    methods: ["GET", "POST"], recovery: true, motion: true };
  const policy = { roles: ["guest", "host"], policyFingerprint: "b".repeat(64), roomPolicyFingerprint: "c".repeat(64),
    scene: { version: "v1", contentHash: "d".repeat(64) }, serverTargets: [target],
    targets: [{ capability: "motion.bind" as const, hostResource: "node:model", property: "pose" }] };
  const readRoles = policy.roles;
  const choice = { readRoles, assignments: { hull: 0, navigation: 1 },
    channels: [{ name: "voyage", readRoles, operationRoles: { mark: ["host"] } }] };
  const approved = localPluginDescriptor(manifest, policy, choice);
  assert.equal(approved.descriptorVersion satisfies 2, 2);
  assert.equal(approved.owner satisfies "client" | "room" | "external", "external");
  assert.equal(approved.resources[0].hostResource, "node:model");
  assert.equal(approved.catalogRefs[0].targetFingerprint, target.targetFingerprint);
  assert.deepEqual(approved.operationRoles, { voyage: { mark: ["host"] } });
  const mark = ["host", "guest"];
  const existing = localPluginDescriptor(manifest, policy, { ...choice,
    channels: [{ ...choice.channels[0], operationRoles: { mark } }] });
  assert.deepEqual(existing.channels[0].permissions.operationRoles.mark, mark);
  for (const patch of [{ motion: false }, { recovery: false }, { protocolVersion: 1 }, { methods: ["GET"] }]) {
    assert.throws(() => localPluginDescriptor(manifest, { ...policy, serverTargets: [{ ...target, ...patch }] }, choice));
  }
  assert.throws(() => localPluginDescriptor({ ...manifest, capabilities: manifest.capabilities!.map(req =>
    req.name === "hull" ? { ...req, resource: "other" } : req) }, policy, choice));
  for (const [capability, version] of [["view.scene", 1], ["motion.bind", 2]] as const) {
    const alternate = { ...manifest, capabilities: manifest.capabilities!.map(req => req.name === "hull"
      ? { ...req, capability, version, required: false,
        fallback: { mode: "moving", capability: "motion.bind", capabilityVersion: 1 } } : req) };
    error(() => localPluginDescriptor(alternate, policy, choice), "invalid_data");
  }
});

function error(action: () => unknown, code: RoomPluginValidationErrorCode, path?: string): void {
  assert.throws(action, (cause: unknown) =>
    cause instanceof RoomPluginValidationError
    && cause.code === code
    && (path === undefined || cause.path === path));
}

const fullHost: readonly RoomPluginV2HostCapability[] = [
  { capability: "input.ui", versions: [1], access: "read" },
  { capability: "input.scene", versions: [1], access: "read", resources: [{ name: "ship.hull", access: "read" }] },
  { capability: "view.ui", versions: [1], access: "write" },
  { capability: "view.series", versions: [1], access: "write" },
  { capability: "view.scene", versions: [1], access: "write", resources: [{ name: "ship.hull", access: "write" }] },
  { capability: "data.public.read", versions: [1], access: "read", resources: [{ name: "market.quotes", access: "read", protocolVersion: 1 }] },
  { capability: "shared.snapshot.read", versions: [1], access: "read", resources: [{ name: "chess.board", access: "read", protocolVersion: 1 }] },
  { capability: "shared.command.send", versions: [1], access: "write", resources: [{ name: "chess.board", access: "write", protocolVersion: 1 }] },
  { capability: "room.execute", versions: [1], access: "write" },
  { capability: "motion.stream.read", versions: [1], access: "read", resources: [{ name: "ship.pose", access: "read", protocolVersion: 2 }] },
  { capability: "motion.bind", versions: [1], access: "write" }
];

test("scene and public modes require assignments even without an inventory or a resource hint", () => {
  for (const capability of ["input.scene", "view.scene", "motion.bind", "data.public.read"] as const) {
    const access = fullHost.find(item => item.capability === capability)!.access;
    const offer = { capability, access, versions: [1] };
    const request = { name: "target", capability, access, version: 1, required: true };
    for (const host of [[offer], [{ ...offer, resources: [] }]]) {
      for (const req of [request, { ...request, resource: "target" }]) {
        error(() => selectRoomPluginV2Capabilities([req], host), "unsupported_capability");
        const passive = selectRoomPluginV2Capabilities([
          { ...req, required: false, fallback: { mode: "hidden" } }
        ], host).byName.target!;
        assert.equal(passive.fallbackMode, "hidden");
        assert.equal(passive.capability, null);
        assert.equal(passive.hostResource, null);
      }
    }
    const assigned = { ...offer, resources: [{ name: request.name, access, protocolVersion: 2 }] };
    const active = selectRoomPluginV2Capabilities([request], [assigned]).byName.target!;
    assert.equal(active.hostResource, request.name);
    assert.equal(active.protocolVersion, 2);
  }
});

test("only the primary mode requires its hint; aliases never borrow another assignment", () => {
  const writer = { name: "ship.hull", capability: "view.scene", access: "write", version: 1, required: true };
  const alias = { ...writer, name: "hullView", resource: writer.name, required: false,
    fallback: { mode: "panel", capability: "view.ui", capabilityVersion: 1 } };
  for (const resources of [[], [{ name: writer.name, access: "write", protocolVersion: 1 }]]) {
    const panel = selectRoomPluginV2Capabilities([alias], [
      { capability: "view.scene", versions: [1], access: "write", resources: [] },
      { capability: "view.ui", versions: [1], access: "write", resources }
    ]).byName.hullView!;
    assert.equal(panel.capability, "view.ui");
    assert.equal(panel.hostResource, null);
    assert.equal(panel.protocolVersion, null);
  }
  for (const requirements of [[writer, alias], [alias, writer]]) {
    const selected = selectRoomPluginV2Capabilities(requirements, fullHost);
    assert.equal(selected.byName[writer.name]?.hostResource, writer.name);
    assert.equal(selected.byName.hullView?.capability, "view.ui");
    assert.equal(selected.byName.hullView?.hostResource, null);
    assert.equal(selected.byName.hullView?.protocolVersion, null);
  }
  const reverse = { ...alias, capability: "view.ui",
    fallback: { mode: "scene", capability: "view.scene", capabilityVersion: 1 } };
  error(() => selectRoomPluginV2Capabilities([reverse], fullHost), "unsupported_capability");
  const scene = selectRoomPluginV2Capabilities([{ ...reverse, name: writer.name }], fullHost);
  assert.equal(scene.byName[writer.name]?.fallbackMode, "scene");
  assert.equal(scene.byName[writer.name]?.hostResource, writer.name);
});

test("Named assignments apply to the offered mode, not the whole requirement", () => {
  const policy = { requiredFor: new Set(["view.scene", "data.public.read"] as const) };
  const select = (req: RoomPluginV2CapabilityRequirement, host = fullHost) =>
    selectRoomPluginV2Capabilities([req], host, undefined, policy).capabilities[0]!;
  const hull = { name: "hullView", capability: "view.scene", access: "write", version: 1, required: true } as const;
  const panel = { mode: "panel", capability: "view.ui", capabilityVersion: 1 };
  error(() => select(hull), "unsupported_capability");
  for (const req of [hull, { ...hull, resource: "ship.hull" }]) {
    const active = select({ ...req, required: false, fallback: panel });
    assert.equal(active.capability, "view.ui");
    assert.equal(active.hostResource, null);
    const passive = select({ ...req, required: false, fallback: { mode: "hidden" } });
    assert.equal(passive.capability, null);
    assert.equal(passive.hostResource, null);
  }
  const input = { name: "market.quotes", capability: "input.ui", version: 1, access: "read", required: false,
    fallback: { mode: "feed", capability: "data.public.read", capabilityVersion: 1 } } as const;
  const primary = select(input);
  assert.equal(primary.status, "enabled");
  assert.equal(primary.hostResource, null);
  const withoutUI = fullHost.filter(item => item.capability !== "input.ui");
  const feed = select(input, withoutUI);
  assert.equal(feed.status, "fallback");
  assert.equal(feed.hostResource, input.name);
  assert.equal(feed.protocolVersion, 1);
  error(() => select({ ...input, name: "missing" }, withoutUI), "unsupported_capability");
});

test("selectRoomPluginV2Capabilities negotiates required capabilities, installer bindings and independent versions", () => {
  const requirements: readonly RoomPluginV2CapabilityRequirement[] = [
    { name: "controls", capability: "input.ui", version: 1, access: "read", required: true },
    { name: "instruments", capability: "view.ui", version: 1, access: "write", required: true },
    { name: "boardRead", capability: "shared.snapshot.read", version: 1, access: "read", required: true, snapshotScope: "public" },
    { name: "boardWrite", capability: "shared.command.send", version: 1, access: "write", required: true },
    { name: "poseStream", capability: "motion.stream.read", version: 1, access: "read", required: true }
  ];
  const bindings: readonly RoomPluginV2ResourceBinding[] = [
    { logicalName: "boardRead", hostResource: "chess.board", grantedAccess: "read", protocolVersion: 1 },
    { logicalName: "boardWrite", hostResource: "chess.board", grantedAccess: "write", protocolVersion: 1 },
    { logicalName: "poseStream", hostResource: "ship.pose", grantedAccess: "read", protocolVersion: 2 }
  ];

  const selection = selectRoomPluginV2Capabilities(requirements, fullHost, bindings);
  assert.equal(selection.capabilities.length, 5);
  assert.equal(selection.byName.boardRead?.status, "enabled");
  assert.equal(selection.byName.boardRead?.access, "read");
  assert.equal(selection.byName.boardRead?.hostResource, "chess.board");
  assert.equal(selection.byName.boardWrite?.status, "enabled");
  assert.equal(selection.byName.boardWrite?.access, "write");
  assert.equal(selection.byName.poseStream?.protocolVersion, 2);
  assert.deepEqual(selection.activeFallbackModes, []);

  // Independent capability version and protocol version mismatches fail explicitly.
  error(() => selectRoomPluginV2Capabilities(
    [{ name: "boardRead", capability: "shared.snapshot.read", version: 2, access: "read", required: true }],
    fullHost
  ), "unsupported_version", "$.capabilities[0].version");

  error(() => selectRoomPluginV2Capabilities(
    [{ name: "poseStream", capability: "motion.stream.read", version: 1, access: "read", required: true }],
    fullHost,
    [{ logicalName: "poseStream", hostResource: "ship.pose", grantedAccess: "read", protocolVersion: 1 }]
  ), "unsupported_version", "$.resourceBindings.poseStream");
});

test("unknown required capability is explicitly rejected", () => {
  error(() => selectRoomPluginV2Capabilities(
    [{ name: "hands", capability: "xr.handTracking", version: 1, access: "read", required: true }],
    fullHost
  ), "unsupported_capability", "$.capabilities[0].capability");

  // Required known capability missing from a constrained host is also rejected.
  const readOnlyHost = fullHost.filter(item => item.access === "read");
  error(() => selectRoomPluginV2Capabilities(
    [{ name: "boardWrite", capability: "shared.command.send", version: 1, access: "write", required: true }],
    readOnlyHost
  ), "unsupported_capability", "$.capabilities[0].capability");
});

test("optional capability activates only declared fallback mode or fallback capability without escalating access", () => {
  const hostWithoutScene = fullHost.filter(item => item.capability !== "view.scene");

  // Optional 3D view degrades to declared instruments-only mode when scene capability is absent.
  const degraded = selectRoomPluginV2Capabilities([
    { name: "instruments", capability: "view.ui", version: 1, access: "write", required: true },
    {
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "instruments-only" }
    }
  ], hostWithoutScene);

  assert.equal(degraded.byName.instruments?.status, "enabled");
  assert.equal(degraded.byName.hullView?.status, "fallback");
  assert.equal(degraded.byName.hullView?.capability, null);
  assert.equal(degraded.byName.hullView?.fallbackMode, "instruments-only");
  assert.deepEqual(degraded.activeFallbackModes, ["instruments-only"]);

  // Optional capability with declared alternate capability switches to that capability.
  const alternate = selectRoomPluginV2Capabilities([
    {
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "ui-fallback", capability: "view.ui", capabilityVersion: 1 }
    }
  ], hostWithoutScene);
  assert.equal(alternate.byName.hullView?.status, "fallback");
  assert.equal(alternate.byName.hullView?.capability, "view.ui");
  assert.equal(alternate.byName.hullView?.version, 1);
  assert.equal(alternate.byName.hullView?.fallbackMode, "ui-fallback");

  // Unknown optional capability with declared fallback still succeeds in fallback mode.
  const unknownOptional = selectRoomPluginV2Capabilities([
    {
      name: "haptics",
      capability: "xr.haptics",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "visual-only" }
    }
  ], fullHost);
  assert.equal(unknownOptional.byName.haptics?.status, "fallback");
  assert.equal(unknownOptional.byName.haptics?.fallbackMode, "visual-only");

  // Optional capability without declared fallback is rejected.
  error(() => validateRoomPluginV2CapabilityRequirements([
    { name: "hullView", capability: "view.scene", version: 1, access: "write", required: false }
  ]), "invalid_capability_fallback", "$.capabilities[0].fallback");

  // Required capability cannot declare a fallback.
  error(() => validateRoomPluginV2CapabilityRequirements([
    { name: "hullView", capability: "view.scene", version: 1, access: "write", required: true, fallback: { mode: "none" } }
  ]), "invalid_capability_fallback", "$.capabilities[0].fallback");

  // Fallback capability cannot escalate read -> write.
  error(() => validateRoomPluginV2CapabilityRequirements([
    {
      name: "feed",
      capability: "data.public.read",
      version: 1,
      access: "read",
      required: false,
      fallback: { mode: "bad-escalation", capability: "view.ui", capabilityVersion: 1 }
    }
  ]), "write_not_allowed", "$.capabilities[0].fallback.capability");

  // Fallback capability absent on host is rejected.
  error(() => selectRoomPluginV2Capabilities([
    {
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "missing-alt", capability: "view.series", capabilityVersion: 1 }
    }
  ], hostWithoutScene.filter(item => item.capability !== "view.series")), "unsupported_capability");
});

test("hidden-hand personal snapshots are explicitly rejected and never advertised", () => {
  // Card game requiring per-recipient hidden hand fails explicitly.
  error(() => selectRoomPluginV2Capabilities([
    { name: "table", capability: "shared.snapshot.read", version: 1, access: "read", required: true },
    { name: "hand", capability: "shared.personalSnapshots", version: 1, access: "read", required: true }
  ], fullHost), "unsupported_personal_snapshots", "$.capabilities[1].capability");

  // Requesting personal scope on shared.snapshot.read fails explicitly.
  error(() => validateRoomPluginV2CapabilityRequirements([
    { name: "hand", capability: "shared.snapshot.read", version: 1, access: "read", required: true, snapshotScope: "personal" }
  ]), "unsupported_personal_snapshots", "$.capabilities[0].snapshotScope");

  // Host is forbidden from advertising shared.personalSnapshots.
  error(() => validateRoomPluginV2HostCapabilities([
    { capability: "shared.personalSnapshots" as unknown as "shared.snapshot.read", versions: [1], access: "read" }
  ]), "unsupported_personal_snapshots", "$.hostCapabilities[0].capability");

  // Optional fallback cannot target shared.personalSnapshots.
  error(() => validateRoomPluginV2CapabilityRequirements([
    {
      name: "table",
      capability: "shared.snapshot.read",
      version: 1,
      access: "read",
      required: false,
      fallback: { mode: "hidden", capability: "shared.personalSnapshots", capabilityVersion: 1 }
    }
  ]), "unsupported_personal_snapshots", "$.capabilities[0].fallback.capability");

  // Optional personalSnapshots with a declared public-only fallback never enables personalSnapshots.
  const openCards = selectRoomPluginV2Capabilities([
    {
      name: "hand",
      capability: "shared.personalSnapshots",
      version: 1,
      access: "read",
      required: false,
      fallback: { mode: "open-table" }
    }
  ], fullHost);
  assert.equal(openCards.byName.hand?.status, "fallback");
  assert.equal(openCards.byName.hand?.capability, null);
  assert.equal(openCards.byName.hand?.fallbackMode, "open-table");
});

test("logical name validation and name conflicts are detected across requirements, resources and bindings", () => {
  for (const badName of ["", " ", "1part", ".a", "a.", "a..b", "a/b", "a b", "a.b.c.d", "__proto__", "constructor", "a.prototype", "a".repeat(65)]) {
    error(() => validateRoomPluginLogicalName(badName), "invalid_name");
  }
  assert.equal(validateRoomPluginLogicalName("model.pose"), "model.pose");

  // Duplicate requirement logical names.
  error(() => validateRoomPluginV2CapabilityRequirements([
    { name: "board", capability: "shared.snapshot.read", version: 1, access: "read", required: true },
    { name: "board", capability: "shared.command.send", version: 1, access: "write", required: true }
  ]), "name_conflict", "$.capabilities[1].name");

  // Two write requirements claiming the same scene resource are allowed (ownership resolved at selection).
  assert.equal(validateRoomPluginV2CapabilityRequirements([
    { name: "hullA", capability: "view.scene", version: 1, access: "write", required: true, resource: "ship.hull" },
    { name: "hullB", capability: "motion.bind", version: 1, access: "write", required: true, resource: "ship.hull" }
  ]).length, 2);

  // Two read requirements reading the same resource are allowed.
  assert.equal(validateRoomPluginV2CapabilityRequirements([
    { name: "readA", capability: "shared.snapshot.read", version: 1, access: "read", required: true, resource: "chess.board" },
    { name: "readB", capability: "motion.stream.read", version: 1, access: "read", required: true, resource: "chess.board" }
  ]).length, 2);

  // Conflicting installer bindings (duplicate logicalName only; write target conflicts resolved at selection).
  error(() => validateRoomPluginV2ResourceBindings([
    { logicalName: "a", hostResource: "node1", grantedAccess: "write" },
    { logicalName: "a", hostResource: "node2", grantedAccess: "write" }
  ]), "name_conflict", "$.resourceBindings[1].logicalName");

  // Two write bindings targeting the same host resource are allowed (ownership resolved at selection).
  assert.equal(validateRoomPluginV2ResourceBindings([
    { logicalName: "writerA", hostResource: "ship.hull", grantedAccess: "write" },
    { logicalName: "writerB", hostResource: "ship.hull", grantedAccess: "write" }
  ]).length, 2);

  // Duplicate host resource names inside a capability offering.
  error(() => validateRoomPluginV2HostCapabilities([
    {
      capability: "view.scene",
      versions: [1],
      access: "write",
      resources: [
        { name: "ship.hull", access: "write" },
        { name: "ship.hull", access: "write" }
      ]
    }
  ]), "name_conflict", "$.hostCapabilities[0].resources[1].name");
});

test("read permission never expands to write during requirement validation, binding or runtime access checks", () => {
  // Read-only capability cannot be requested with write access.
  for (const readCap of ["input.ui", "data.public.read", "shared.snapshot.read", "motion.stream.read"]) {
    error(() => validateRoomPluginV2CapabilityRequirements([
      { name: "bad", capability: readCap, version: 1, access: "write", required: true }
    ]), "write_not_allowed", "$.capabilities[0].access");
  }

  // Binding a write capability with grantedAccess: "read" fails with write_not_allowed.
  error(() => selectRoomPluginV2Capabilities(
    [{ name: "boardWrite", capability: "shared.command.send", version: 1, access: "write", required: true }],
    fullHost,
    [{ logicalName: "boardWrite", hostResource: "chess.board", grantedAccess: "read" }]
  ), "write_not_allowed", "$.resourceBindings.boardWrite");

  // Binding a write capability to a read-only host resource fails with write_not_allowed.
  const hostWithReadOnlyBoard: readonly RoomPluginV2HostCapability[] = [
    { capability: "shared.command.send", versions: [1], access: "write", resources: [{ name: "chess.board", access: "read" }] }
  ];
  error(() => selectRoomPluginV2Capabilities(
    [{ name: "boardWrite", capability: "shared.command.send", version: 1, access: "write", required: true }],
    hostWithReadOnlyBoard,
    [{ logicalName: "boardWrite", hostResource: "chess.board", grantedAccess: "write" }]
  ), "write_not_allowed", "$.resourceBindings.boardWrite");

  // Negotiated read-only capability cannot authorize write operations.
  const readSelection = selectRoomPluginV2Capabilities(
    [{ name: "boardRead", capability: "shared.snapshot.read", version: 1, access: "read", required: true }],
    fullHost
  );
  assert.equal(assertRoomPluginV2CapabilityAccess(readSelection, "boardRead", "read").capability, "shared.snapshot.read");
  error(() => assertRoomPluginV2CapabilityAccess(readSelection, "boardRead", "write"), "write_not_allowed");
  error(() => assertRoomPluginV2CapabilityAccess(readSelection, "boardWrite", "write"), "unsupported_capability");

  // Invalid numeric versions are rejected cleanly.
  for (const badVersion of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    error(() => validateRoomPluginV2CapabilityRequirements([
      { name: "boardRead", capability: "shared.snapshot.read", version: badVersion, access: "read", required: true }
    ]), "invalid_number");
  }
  for (const badVersion of [0, "1", null]) {
    error(() => validateRoomPluginV2CapabilityRequirements([
      { name: "boardRead", capability: "shared.snapshot.read", version: badVersion, access: "read", required: true }
    ]), "unsupported_version");
  }
});

test("a resource has at most one write owner after resolving all bindings", () => {
  // Direct requirement resource collides with an installer resource binding targeting the same host resource.
  error(() => selectRoomPluginV2Capabilities(
    [
      { name: "ship.hull", capability: "view.scene", version: 1, access: "write", required: true, resource: "ship.hull" },
      { name: "hullMotion", capability: "motion.bind", version: 1, access: "write", required: true }
    ],
    fullHost,
    [{ logicalName: "hullMotion", hostResource: "ship.hull", grantedAccess: "write" }]
  ), "owner_conflict", "$.resourceBindings.hullMotion");

  // Reversed order: bound write resource followed by direct requirement resource targeting the same host resource.
  error(() => selectRoomPluginV2Capabilities(
    [
      { name: "hullMotion", capability: "motion.bind", version: 1, access: "write", required: true },
      { name: "ship.hull", capability: "view.scene", version: 1, access: "write", required: true, resource: "ship.hull" }
    ],
    fullHost,
    [{ logicalName: "hullMotion", hostResource: "ship.hull", grantedAccess: "write" }]
  ), "owner_conflict", "$.capabilities[1].resource");

  // Rebinding a distinct logical resource onto the same host resource as another direct writer fails.
  error(() => selectRoomPluginV2Capabilities(
    [
      { name: "hullView", capability: "view.scene", version: 1, access: "write", required: true, resource: "logical.hull" },
      { name: "ship.hull", capability: "motion.bind", version: 1, access: "write", required: true, resource: "ship.hull" }
    ],
    fullHost.map(item => item.capability === "motion.bind"
      ? { ...item, resources: [{ name: "ship.hull", access: "write" }] } : item),
    [{ logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write" }]
  ), "owner_conflict", "$.capabilities[1].resource");

  // Two requirements using the same write capability cannot share one resolved host resource.
  error(() => selectRoomPluginV2Capabilities(
    [
      { name: "ship.hull", capability: "view.scene", version: 1, access: "write", required: true, resource: "ship.hull" },
      { name: "hullB", capability: "view.scene", version: 1, access: "write", required: true }
    ],
    fullHost,
    [{ logicalName: "hullB", hostResource: "ship.hull", grantedAccess: "write" }]
  ), "owner_conflict", "$.resourceBindings.hullB");

  // One reader and one writer resolving to the same host resource (mixed direct + bound) remain allowed.
  const readAndWrite = selectRoomPluginV2Capabilities(
    [
      { name: "ship.hull", capability: "input.scene", version: 1, access: "read", required: true, resource: "ship.hull" },
      { name: "hullMotion", capability: "motion.bind", version: 1, access: "write", required: true }
    ],
    fullHost,
    [{ logicalName: "hullMotion", hostResource: "ship.hull", grantedAccess: "write" }]
  );
  assert.equal(readAndWrite.byName["ship.hull"]?.hostResource, "ship.hull");
  assert.equal(readAndWrite.byName["ship.hull"]?.access, "read");
  assert.equal(readAndWrite.byName.hullMotion?.hostResource, "ship.hull");
  assert.equal(readAndWrite.byName.hullMotion?.access, "write");

  // Optional write requirement that degrades to fallback (hostResource: null) does not block another writer.
  const hostWithoutScene = fullHost.filter(item => item.capability !== "view.scene");
  const fallbackThenWrite = selectRoomPluginV2Capabilities(
    [
      {
        name: "hullView",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        resource: "ship.hull",
        fallback: { mode: "instruments-only" }
      },
      { name: "hullMotion", capability: "motion.bind", version: 1, access: "write", required: true }
    ],
    hostWithoutScene,
    [{ logicalName: "hullMotion", hostResource: "ship.hull", grantedAccess: "write" }]
  );
  assert.equal(fallbackThenWrite.byName.hullView?.status, "fallback");
  assert.equal(fallbackThenWrite.byName.hullView?.hostResource, null);
  assert.equal(fallbackThenWrite.byName.hullMotion?.status, "enabled");
  assert.equal(fallbackThenWrite.byName.hullMotion?.hostResource, "ship.hull");

  // Distinct resolved host resources for two writers succeed.
  const twoHullHost: readonly RoomPluginV2HostCapability[] = [
    ...fullHost.filter(item => item.capability !== "view.scene"),
    {
      capability: "view.scene",
      versions: [1],
      access: "write",
      resources: [
        { name: "ship.hull.left", access: "write" },
        { name: "ship.hull.right", access: "write" }
      ]
    }
  ];
  const distinctWriters = selectRoomPluginV2Capabilities(
    [
      { name: "hullLeft", capability: "view.scene", version: 1, access: "write", required: true, resource: "left" },
      { name: "hullRight", capability: "motion.bind", version: 1, access: "write", required: true, resource: "right" }
    ],
    twoHullHost,
    [
      { logicalName: "hullLeft", hostResource: "ship.hull.left", grantedAccess: "write" },
      { logicalName: "hullRight", hostResource: "ship.hull.right", grantedAccess: "write" }
    ]
  );
  assert.equal(distinctWriters.byName.hullLeft?.hostResource, "ship.hull.left");
  assert.equal(distinctWriters.byName.hullRight?.hostResource, "ship.hull.right");
});

test("active fallback modes enforce the same resource, access, version and single-writer checks as primary modes", () => {
  const fallbackHost: readonly RoomPluginV2HostCapability[] = [
    {
      capability: "motion.bind",
      versions: [1],
      access: "write",
      resources: [
        { name: "ship.hull", access: "write", protocolVersion: 2 },
        { name: "ship.readonly", access: "read", protocolVersion: 1 },
        { name: "ship.unversioned", access: "write" }
      ]
    },
    {
      capability: "view.ui",
      versions: [1],
      access: "write",
      resources: [{ name: "panel.main", access: "write", protocolVersion: 1 }]
    },
    {
      capability: "shared.snapshot.read",
      versions: [1],
      access: "read",
      resources: [{ name: "chess.board", access: "read", protocolVersion: 1 }]
    },
    { capability: "view.series", versions: [1], access: "write" }
  ];

  // Missing resource in active fallback offering is rejected for both binding and direct resource.
  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    fallbackHost,
    [{ logicalName: "hullView", hostResource: "ship.missing", grantedAccess: "write" }]
  ), "unsupported_capability", "$.resourceBindings.hullView");

  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      resource: "ship.missing",
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    fallbackHost
  ), "unsupported_capability", "$.capabilities[0].resource");

  // Read-only binding cannot satisfy a write active fallback (with or without explicit host resources).
  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    fallbackHost,
    [{ logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "read", protocolVersion: 2 }]
  ), "write_not_allowed", "$.resourceBindings.hullView");

  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "series-alt", capability: "view.series", capabilityVersion: 1 }
    }],
    fallbackHost,
    [{ logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "read" }]
  ), "write_not_allowed", "$.resourceBindings.hullView");

  // Read-only host resource cannot satisfy a write active fallback (binding or direct resource).
  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    fallbackHost,
    [{ logicalName: "hullView", hostResource: "ship.readonly", grantedAccess: "write", protocolVersion: 1 }]
  ), "write_not_allowed", "$.resourceBindings.hullView");

  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "ship.readonly",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      resource: "ship.readonly",
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    fallbackHost
  ), "write_not_allowed", "$.capabilities[0].resource");

  // Capability version and resource protocolVersion mismatches fail explicitly in active fallback.
  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "motion-v2", capability: "motion.bind", capabilityVersion: 2 }
    }],
    fallbackHost
  ), "unsupported_version", "$.capabilities[0].fallback.capabilityVersion");

  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    fallbackHost,
    [{ logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write", protocolVersion: 1 }]
  ), "unsupported_version", "$.resourceBindings.hullView");

  error(() => selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    fallbackHost,
    [{ logicalName: "hullView", hostResource: "ship.unversioned", grantedAccess: "write", protocolVersion: 1 }]
  ), "unsupported_version", "$.resourceBindings.hullView");

  // Single-writer ownership conflicts across primary + active fallback, active fallback + primary, and active fallback + active fallback.
  error(() => selectRoomPluginV2Capabilities(
    [
      { name: "seriesWriter", capability: "view.series", version: 1, access: "write", required: true },
      {
        name: "ship.hull",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        resource: "ship.hull",
        fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
      }
    ],
    fallbackHost,
    [{ logicalName: "seriesWriter", hostResource: "ship.hull", grantedAccess: "write" }]
  ), "owner_conflict", "$.capabilities[1].resource");

  error(() => selectRoomPluginV2Capabilities(
    [
      {
        name: "ship.hull",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        resource: "ship.hull",
        fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
      },
      { name: "seriesWriter", capability: "view.series", version: 1, access: "write", required: true }
    ],
    fallbackHost,
    [{ logicalName: "seriesWriter", hostResource: "ship.hull", grantedAccess: "write" }]
  ), "owner_conflict", "$.resourceBindings.seriesWriter");

  error(() => selectRoomPluginV2Capabilities(
    [
      {
        name: "ship.hull",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        resource: "ship.hull",
        fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
      },
      {
        name: "boardCmd",
        capability: "shared.command.send",
        version: 1,
        access: "write",
        required: false,
        fallback: { mode: "series-alt", capability: "view.series", capabilityVersion: 1 }
      }
    ],
    fallbackHost,
    [{ logicalName: "boardCmd", hostResource: "ship.hull", grantedAccess: "write" }]
  ), "owner_conflict", "$.resourceBindings.boardCmd");

  // Positive: active fallback resolves bound resource and protocolVersion identically to primary mode.
  const boundFallback = selectRoomPluginV2Capabilities(
    [
      {
        name: "hullView",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
      },
      {
        name: "panelView",
        capability: "shared.command.send",
        version: 1,
        access: "write",
        required: false,
        resource: "panel.main",
        fallback: { mode: "ui-alt", capability: "view.ui", capabilityVersion: 1 }
      }
    ],
    fallbackHost,
    [
      { logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write", protocolVersion: 2 },
      { logicalName: "panelView", hostResource: "panel.main", grantedAccess: "write", protocolVersion: 1 }
    ]
  );
  assert.equal(boundFallback.byName.hullView?.status, "fallback");
  assert.equal(boundFallback.byName.hullView?.capability, "motion.bind");
  assert.equal(boundFallback.byName.hullView?.version, 1);
  assert.equal(boundFallback.byName.hullView?.access, "write");
  assert.equal(boundFallback.byName.hullView?.fallbackMode, "motion-alt");
  assert.equal(boundFallback.byName.hullView?.hostResource, "ship.hull");
  assert.equal(boundFallback.byName.hullView?.protocolVersion, 2);
  assert.equal(boundFallback.byName.panelView?.status, "fallback");
  assert.equal(boundFallback.byName.panelView?.capability, "view.ui");
  assert.equal(boundFallback.byName.panelView?.hostResource, "panel.main");
  assert.equal(boundFallback.byName.panelView?.protocolVersion, 1);
  assert.equal(assertRoomPluginV2CapabilityAccess(boundFallback, "hullView", "write").hostResource, "ship.hull");

  // Positive: primary capability present without the requested resource degrades to active fallback that owns it.
  const hostWithDifferentSceneResource: readonly RoomPluginV2HostCapability[] = [
    ...fallbackHost,
    { capability: "view.scene", versions: [1], access: "write", resources: [{ name: "other.mesh", access: "write" }] }
  ];
  const degradedByMissingResource = selectRoomPluginV2Capabilities(
    [{
      name: "ship.hull",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      resource: "primary.mesh",
      fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
    }],
    hostWithDifferentSceneResource
  );
  assert.equal(degradedByMissingResource.byName["ship.hull"]?.status, "fallback");
  assert.equal(degradedByMissingResource.byName["ship.hull"]?.capability, "motion.bind");
  assert.equal(degradedByMissingResource.byName["ship.hull"]?.hostResource, "ship.hull");
  assert.equal(degradedByMissingResource.byName["ship.hull"]?.protocolVersion, 2);

  // Positive: write requirement degrading to an active read-only fallback accepts read binding and coexists with a single writer.
  const readOnlyFallback = selectRoomPluginV2Capabilities(
    [
      {
        name: "boardAccess",
        capability: "shared.command.send",
        version: 1,
        access: "write",
        required: false,
        fallback: { mode: "observer-only", capability: "shared.snapshot.read", capabilityVersion: 1 }
      },
      { name: "boardWriter", capability: "view.series", version: 1, access: "write", required: true, resource: "chess.board" }
    ],
    fallbackHost,
    [
      { logicalName: "boardAccess", hostResource: "chess.board", grantedAccess: "read", protocolVersion: 1 },
      { logicalName: "boardWriter", hostResource: "chess.board", grantedAccess: "write" }
    ]
  );
  assert.equal(readOnlyFallback.byName.boardAccess?.status, "fallback");
  assert.equal(readOnlyFallback.byName.boardAccess?.capability, "shared.snapshot.read");
  assert.equal(readOnlyFallback.byName.boardAccess?.access, "read");
  assert.equal(readOnlyFallback.byName.boardAccess?.hostResource, "chess.board");
  assert.equal(readOnlyFallback.byName.boardAccess?.protocolVersion, 1);
  assert.equal(readOnlyFallback.byName.boardWriter?.hostResource, "chess.board");
  assert.equal(assertRoomPluginV2CapabilityAccess(readOnlyFallback, "boardAccess", "read").hostResource, "chess.board");
  error(() => assertRoomPluginV2CapabilityAccess(readOnlyFallback, "boardAccess", "write"), "write_not_allowed");
});

test("fallback mode without a capability never receives a resource even when a resource or binding is supplied", () => {
  const hostWithoutScene: readonly RoomPluginV2HostCapability[] = [
    ...fullHost.filter(item => item.capability !== "view.scene" && item.capability !== "motion.bind"),
    {
      capability: "motion.bind",
      versions: [1],
      access: "write",
      resources: [{ name: "ship.hull", access: "write", protocolVersion: 2 }]
    }
  ];

  // Passive fallback with both direct resource and installer binding gets null resource/protocolVersion and does not block a writer.
  const passiveWithBinding = selectRoomPluginV2Capabilities(
    [
      {
        name: "hullView",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        resource: "logical.hull",
        fallback: { mode: "instruments-only" }
      },
      { name: "ship.hull", capability: "motion.bind", version: 1, access: "write", required: true, resource: "ship.hull" }
    ],
    hostWithoutScene,
    [{ logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write", protocolVersion: 2 }]
  );
  assert.equal(passiveWithBinding.byName.hullView?.status, "fallback");
  assert.equal(passiveWithBinding.byName.hullView?.capability, null);
  assert.equal(passiveWithBinding.byName.hullView?.version, null);
  assert.equal(passiveWithBinding.byName.hullView?.fallbackMode, "instruments-only");
  assert.equal(passiveWithBinding.byName.hullView?.hostResource, null);
  assert.equal(passiveWithBinding.byName.hullView?.protocolVersion, null);
  assert.equal(passiveWithBinding.byName["ship.hull"]?.status, "enabled");
  assert.equal(passiveWithBinding.byName["ship.hull"]?.hostResource, "ship.hull");
  assert.equal(passiveWithBinding.byName["ship.hull"]?.protocolVersion, 2);
  error(() => assertRoomPluginV2CapabilityAccess(passiveWithBinding, "hullView", "read"), "unsupported_capability");
  error(() => assertRoomPluginV2CapabilityAccess(passiveWithBinding, "hullView", "write"), "unsupported_capability");

  // Passive fallback triggered by missing resource on an otherwise present primary capability also receives no resource.
  const hostWithOtherResource: readonly RoomPluginV2HostCapability[] = [
    { capability: "view.scene", versions: [1], access: "write", resources: [{ name: "other.mesh", access: "write" }] }
  ];
  const missingResourcePassive = selectRoomPluginV2Capabilities(
    [{
      name: "hullView",
      capability: "view.scene",
      version: 1,
      access: "write",
      required: false,
      fallback: { mode: "panel-only" }
    }],
    hostWithOtherResource,
    [{ logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write", protocolVersion: 2 }]
  );
  assert.equal(missingResourcePassive.byName.hullView?.status, "fallback");
  assert.equal(missingResourcePassive.byName.hullView?.capability, null);
  assert.equal(missingResourcePassive.byName.hullView?.hostResource, null);
  assert.equal(missingResourcePassive.byName.hullView?.protocolVersion, null);

  // Optional personalSnapshots degrading to passive open-table mode never receives a resource even with binding.
  const openTable = selectRoomPluginV2Capabilities(
    [{
      name: "hand",
      capability: "shared.personalSnapshots",
      version: 1,
      access: "read",
      required: false,
      resource: "chess.board",
      fallback: { mode: "open-table" }
    }],
    fullHost,
    [{ logicalName: "hand", hostResource: "chess.board", grantedAccess: "read", protocolVersion: 1 }]
  );
  assert.equal(openTable.byName.hand?.status, "fallback");
  assert.equal(openTable.byName.hand?.capability, null);
  assert.equal(openTable.byName.hand?.hostResource, null);
  assert.equal(openTable.byName.hand?.protocolVersion, null);
});

test("owner conflict is checked by resolved destinations, not declared bindings; passive fallback never reserves", () => {
  const direct = [
    { name: "hullMotion", capability: "motion.bind", version: 1, access: "write", required: true, resource: "ship.hull" },
    { name: "ship.hull", capability: "view.scene", version: 1, access: "write", required: false, resource: "ship.hull",
      fallback: { mode: "instruments-only" } }
  ];
  const bindings = [{ logicalName: "hullMotion", hostResource: "ship.hull", grantedAccess: "write" }];
  const passive = selectRoomPluginV2Capabilities(direct, fullHost.filter(item => item.capability !== "view.scene"), bindings);
  assert.equal(passive.byName.hullMotion?.hostResource, "ship.hull");
  assert.equal(passive.byName["ship.hull"]?.status, "fallback");
  assert.equal(passive.byName["ship.hull"]?.hostResource, null);
  error(() => selectRoomPluginV2Capabilities(direct, fullHost, bindings), "owner_conflict", "$.capabilities[1].resource");

  // Two requirements binding to the same logicalName resource but resolving to different host resources are allowed.
  const distinctBindings = selectRoomPluginV2Capabilities(
    [
      { name: "hullLeft", capability: "view.scene", version: 1, access: "write", required: true, resource: "logical.hull" },
      { name: "hullRight", capability: "motion.bind", version: 1, access: "write", required: true, resource: "logical.hull" }
    ],
    [
      { capability: "view.scene", versions: [1], access: "write", resources: [{ name: "ship.hull.left", access: "write" }] },
      { capability: "motion.bind", versions: [1], access: "write", resources: [{ name: "ship.hull.right", access: "write" }] }
    ],
    [
      { logicalName: "hullLeft", hostResource: "ship.hull.left", grantedAccess: "write" },
      { logicalName: "hullRight", hostResource: "ship.hull.right", grantedAccess: "write" }
    ]
  );
  assert.equal(distinctBindings.byName.hullLeft?.hostResource, "ship.hull.left");
  assert.equal(distinctBindings.byName.hullRight?.hostResource, "ship.hull.right");

  // Two requirements binding to different logicalName resources but resolving to the same host resource fail.
  error(() => selectRoomPluginV2Capabilities(
    [
      { name: "hullLeft", capability: "view.scene", version: 1, access: "write", required: true, resource: "left" },
      { name: "hullRight", capability: "motion.bind", version: 1, access: "write", required: true, resource: "right" }
    ],
    [
      { capability: "view.scene", versions: [1], access: "write", resources: [{ name: "ship.hull", access: "write" }] },
      { capability: "motion.bind", versions: [1], access: "write", resources: [{ name: "ship.hull", access: "write" }] }
    ],
    [
      { logicalName: "hullLeft", hostResource: "ship.hull", grantedAccess: "write" },
      { logicalName: "hullRight", hostResource: "ship.hull", grantedAccess: "write" }
    ]
  ), "owner_conflict", "$.capabilities[1].resource");

  // Passive fallback (no capability) does not reserve the resource even when binding exists.
  const hostWithoutScene: readonly RoomPluginV2HostCapability[] = [
    { capability: "motion.bind", versions: [1], access: "write", resources: [{ name: "ship.hull", access: "write" }] }
  ];
  const passiveThenWrite = selectRoomPluginV2Capabilities(
    [
      {
        name: "hullView",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        resource: "logical.hull",
        fallback: { mode: "instruments-only" }
      },
      { name: "hullMotion", capability: "motion.bind", version: 1, access: "write", required: true, resource: "ship.hull" }
    ],
    hostWithoutScene,
    [
      { logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write" },
      { logicalName: "hullMotion", hostResource: "ship.hull", grantedAccess: "write" }
    ]
  );
  assert.equal(passiveThenWrite.byName.hullView?.status, "fallback");
  assert.equal(passiveThenWrite.byName.hullView?.hostResource, null);
  assert.equal(passiveThenWrite.byName.hullMotion?.status, "enabled");
  assert.equal(passiveThenWrite.byName.hullMotion?.hostResource, "ship.hull");

  // Active fallback (with capability) does reserve the resource and conflicts with another writer.
  const hostWithFallback: readonly RoomPluginV2HostCapability[] = [
    { capability: "view.scene", versions: [1], access: "write", resources: [{ name: "other.mesh", access: "write" }] },
    { capability: "motion.bind", versions: [1], access: "write", resources: [{ name: "ship.hull", access: "write" }] },
    { capability: "view.series", versions: [1], access: "write", resources: [{ name: "ship.hull", access: "write" }] }
  ];
  error(() => selectRoomPluginV2Capabilities(
    [
      {
        name: "hullView",
        capability: "view.scene",
        version: 1,
        access: "write",
        required: false,
        resource: "ship.hull",
        fallback: { mode: "motion-alt", capability: "motion.bind", capabilityVersion: 1 }
      },
      { name: "seriesWriter", capability: "view.series", version: 1, access: "write", required: true, resource: "ship.hull" }
    ],
    hostWithFallback,
    [
      { logicalName: "hullView", hostResource: "ship.hull", grantedAccess: "write" },
      { logicalName: "seriesWriter", hostResource: "ship.hull", grantedAccess: "write" }
    ]
  ), "owner_conflict", "$.resourceBindings.seriesWriter");
});

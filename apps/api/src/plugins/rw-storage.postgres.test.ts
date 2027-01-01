import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import fs, { mkdtemp, rm, stat, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, before, describe, type TestContext } from "node:test";
import { deleteDocumentBytes, readDocumentBytes } from "../document-storage.js";
import { Client, Pool } from "pg";
import { inspectRoomSceneZip, unpackPersonalScene } from "@vrata/asset-pipeline";
import { sceneResourceCases } from "@vrata/shared-types/testing/scene-resources";
import { roomSceneManifestPath } from "@vrata/shared-types";
import { serverPolicyFingerprint } from "./local-binding.js";
import { createStoredZip } from "../stored-zip.js";
import { canonicalPluginDescriptor, localPluginDescriptor, ROOM_PLUGIN_LIMITS, RoomPluginValidationError, type RoomPluginV2CapabilityRequirement } from "@vrata/room-plugin-sdk";
import { createRoomPluginArtifact, createRoomPluginV2Artifact, validateAnyRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import { clientModuleReader, createRoomPluginAccess, roomModuleReader } from "./access.js";
import { PluginHandlerReplaced, type RoomPluginSessionActor, type ServerPluginAction, type ServerPluginSnapshot } from "./access-contracts.js";
import { allowsPluginChannel, bindingDescriptorSha256, resolvePluginBinding, SceneResourceInventory, type RoomPluginBindingPolicy } from "./access-policy.js";
import { parseRoomPluginBindingHttpBody } from "./http-dto.js";
import { createRoomPluginStorage } from "./storage.js";
import { MemoryStorage, PostgresStorage } from "../storage.js";
import {
  ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION,
  RoomPluginStorageError,
  type RoomPluginBindingInput,
  type RoomPluginBindingDescriptorV2,
  type RoomPluginRepository,
  type RoomPluginRoomState,
  type RoomPluginScope,
  type StoredRoomPluginBinding
} from "./contracts.js";
import {
  assertValidPackageTransition,
  assertValidPluginSchemaThreshold,
  validatePersistedRoomPluginBinding,
  validatePersistedRoomPluginManifest,
  validatePersistedRoomPluginPackage,
  validateRoomPluginBindingDescriptor
} from "./format.js";
import { createMemoryRoomPlugins } from "./memory.js";
import { roomPluginLibraryHttpDto } from "./http-dto.js";
import { createPostgresRoomPluginAdapter } from "./postgres.js";
import { activateRoomPluginsV2 } from "./activate-v2.js";
import { pluginHttpFixture, pluginHttpRequest, pluginHttpResponse } from "./http-test-helper.js";
import { handleRoomPluginHttp } from "./http.js";
import { pluginReaderDist } from "./rollback-fixture.test-helper.js";
import { releaseServerPlugins } from "./server-http.js";
import { createRoomPluginHttpPackageService, RoomPluginHttpOperationPending } from "./package-http-service.js";
import { RoomPluginBlobIoError } from "./blob-errors.js";
import { createRoomPluginBlobStorage, isUnrecoverableBlobRead } from "./blob-storage.js";
import { IdentityStorageError } from "../identity/contracts.js";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomIdentityService } from "../identity/service.js";
import { resolveRoomRequestV2 } from "../identity/http-authority.js";
import {
  RW_FIXTURE_BACKEND_FINGERPRINT,
  RW_FIXTURE_POLICY_FINGERPRINT,
  RW_FIXTURE_SCENE_HASH,
  RW_FIXTURE_ROOM_MARKERS,
  RW_MAX_CHANNEL,
  RW_MAX_OPERATION,
  createMixedLibraryFixture,
  fixturePolicy as trustedPolicy,
  seedLibraryRecords,
  seedMixedLibraryFixture
} from "./rw-storage-fixture.test-helper.js";

const skipPostgres = !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI;

test("scene resource GLBs: API inventory, room ZIP and personal release accept only checked targets", async () => {
  for (const { name, manifest, model, ok } of sceneResourceCases()) {
    const inventory = () => new SceneResourceInventory({ version: "fixture" }, manifest, model);
    if (ok) assert.doesNotThrow(inventory, name);
    else assert.throws(inventory, /invalid_scene_resources/, name);
    const zip = createStoredZip([{ name: "scene.json", content: JSON.stringify(manifest) }, { name: "scene.glb", content: model }]);
    const issues = await inspectRoomSceneZip(zip, true, async () => assert.fail());
    assert.deepEqual(issues.filter(issue => issue.severity === "error").map(issue => issue.code), ok ? [] : ["invalid_scene_resources"], name);
    if (ok) assert.deepEqual(unpackPersonalScene(zip).model, model);
    else assert.throws(() => unpackPersonalScene(zip), /invalid_scene_resources/, name);
  }
});

function isolatedBindingWriter(repository: RoomPluginRepository, policy: RoomPluginBindingPolicy) {
  return createRoomPluginAccess(repository, Date.now, {
    validate: validateAnyRoomPluginArtifact,
    assertWritable(version, active) { assert.equal(version, active); }
  }, policy);
}

async function exerciseCapabilityAdmission(repository: RoomPluginRepository, scope: RoomPluginScope) {
  const fixture = await seedMixedLibraryFixture(repository, scope);
  const chart = fixture.bindings.find(item => item.packageId === fixture.byKey.v2PublicChart.record.packageId)!;
  const descriptor = chart.descriptor!;
  const current = trustedPolicy(descriptor);
  const { manifest } = fixture.byKey.v2PublicChart.record;
  assert.ok(manifest.schemaVersion === 2);
  const hidden = { ...manifest, capabilities: manifest.capabilities!.map(req =>
    req.name === "chart" ? { ...req, fallback: { mode: "hidden" } } : req) };
  const withoutChart = { ...descriptor, capabilities: ["input.ui", "data.public.read"], fallbackModes: ["hidden"] };
  assert.deepEqual(validateRoomPluginBindingDescriptor(withoutChart, hidden), withoutChart);
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...descriptor, fallbackModes: ["hidden"] }, hidden),
    hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor(descriptor, { ...manifest, capabilities: [] }),
    hasStorageError("plugin_invalid_binding"));
  let policy = current;
  const author = isolatedBindingWriter(repository, () => policy).author({ actorType: "administrator", scope });
  // Free one of the two active slots without changing the v1 binding.
  const chess = fixture.bindings.find(item => item.packageId === fixture.byKey.v2RoomChess.record.packageId)!;
  const { revision } = await author.putBinding(chess.pluginId, {
    schemaVersion: 2, packageId: chess.packageId, version: chess.version, artifactSha256: chess.artifactSha256,
    approvedCapabilities: [], config: chess.config, enabled: false
  }, fixture.revision);
  const put = (expected = revision) => author.putBinding(chart.pluginId, {
    schemaVersion: 2, packageId: chart.packageId, version: chart.version, artifactSha256: chart.artifactSha256,
    approvedCapabilities: [], config: chart.config, enabled: true,
    bindingApproval: { artifactSha256: chart.artifactSha256, descriptorSha256: bindingDescriptorSha256(policy.descriptor) }
  }, expected);
  for (const unavailable of ["input.ui", "view.ui"]) {
    policy = { ...current, availableCapabilities: current.availableCapabilities.filter(item => item.capability !== unavailable) };
    await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
  }
  policy = { ...current, availableCatalogRefs: [] };
  await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
  policy = { ...current, availableCapabilities: current.availableCapabilities.map(item =>
    item.capability === "input.ui" ? { ...item, versions: [2] } : item) };
  await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
  policy = { ...current, availableCapabilities: [...current.availableCapabilities, { capability: "view.series", versions: [1] }] };
  await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
  for (const candidate of [
    trustedPolicy({ ...descriptor, fallbackModes: ["not_declared"] }),
    trustedPolicy({ ...descriptor, fallbackModes: [] }),
    trustedPolicy({ ...descriptor, capabilities: ["input.ui", "data.public.read", "motion.stream.read"] }),
    trustedPolicy({ ...descriptor, capabilities: [...descriptor.capabilities, "motion.stream.read"] }),
    trustedPolicy({ ...descriptor, catalogRefs: [{ ...descriptor.catalogRefs[0], logicalName: "other" }] })
  ]) {
    policy = candidate;
    await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
    await assert.rejects(repository.transaction(scope, tx => tx.saveBinding({ ...chart, descriptor: candidate.descriptor })),
      hasStorageError("plugin_invalid_binding"));
  }
  policy = current;
  await put();
  const saved = await createRoomPluginStorage(repository).readBindings(scope);
  assert.equal(saved.revision, revision + 1);
  assert.deepEqual(saved.bindings.find(item => item.pluginId === chart.pluginId)?.descriptor, descriptor);
  policy = trustedPolicy({ ...descriptor, capabilities: ["input.ui", "view.series", "data.public.read"], fallbackModes: [] });
  const primary = await put(saved.revision);
  assert.deepEqual(primary.bindings.find(item => item.pluginId === chart.pluginId)?.descriptor, policy.descriptor);
}

test("Policy resolves the requirement alias before comparing primary, active and passive grants", () => {
  const fixture = createMixedLibraryFixture({ tenantId: "tenant", roomId: "resource-alias" });
  const pkg = fixture.byKey.v2LocalTrainer.record;
  assert.ok(pkg.manifest.schemaVersion === 2);
  const base = fixture.bindings.find(item => item.packageId === pkg.packageId)!.descriptor!;
  const input = { name: "controls", capability: "input.ui", version: 1, access: "read", required: true } as const;
  const hull = { name: "hullView", resource: "ship.hull", capability: "view.scene", version: 1,
    access: "write", required: false } as const;
  const active = { ...pkg.manifest, capabilities: [input, { ...hull,
    fallback: { mode: "panel", capability: "view.ui", capabilityVersion: 1 } }] };
  const passive = { ...pkg.manifest, capabilities: [input, { ...hull, fallback: { mode: "hidden" } }] };
  const node = { ...base.resources[1], logicalName: hull.name };
  const panel = { ...node, capability: "view.ui" as const, hostResource: "panel:hull", protocolVersion: 2 };
  const primary: RoomPluginBindingDescriptorV2 = { ...base, capabilities: ["input.ui", "view.scene"], resources: [node] };
  const replacement: RoomPluginBindingDescriptorV2 = { ...base, capabilities: ["input.ui", "view.ui"],
    resources: [panel], fallbackModes: ["panel"] };
  const hidden: RoomPluginBindingDescriptorV2 = { ...base, capabilities: ["input.ui"], resources: [], fallbackModes: ["hidden"] };
  const admit = (manifest: typeof pkg.manifest, descriptor: RoomPluginBindingDescriptorV2,
    availableResources: RoomPluginBindingDescriptorV2["resources"]) => resolvePluginBinding(() => ({
      ...trustedPolicy(descriptor), availableResources,
      availableCapabilities: trustedPolicy(base).availableCapabilities
    }), { ...pkg, manifest });

  assert.deepEqual(admit(active, primary, [node, panel]), primary);
  assert.throws(() => resolvePluginBinding(() => ({ ...trustedPolicy(primary), sceneInventory: undefined }),
    { ...pkg, manifest: active }), hasStorageError("plugin_invalid_binding"));
  const noPick = { ...base, resources: [{ ...base.resources[0], hostResource: "node:other" }, base.resources[1]] };
  assert.throws(() => resolvePluginBinding(() => trustedPolicy(noPick), pkg), hasStorageError("plugin_invalid_binding"));
  for (const changed of [{ ...node, property: "position" }, { ...node, property: "pick" },
    { ...node, hostResource: "node:missing" }]) {
    assert.throws(() => admit(active, { ...primary, resources: [changed] }, [changed]), hasStorageError("plugin_invalid_binding"));
  }
  const updated = { ...primary, scene: { version: "next" } };
  assert.throws(() => resolvePluginBinding(() => ({ ...trustedPolicy(updated), sceneInventory: trustedPolicy(primary).sceneInventory }),
    { ...pkg, manifest: active }), hasStorageError("plugin_invalid_binding"));
  assert.deepEqual(admit(active, updated, [node]), updated);
  assert.deepEqual(admit(active, replacement, [panel]), replacement);
  const unboundPanel = { ...replacement, resources: [] };
  assert.deepEqual(admit(active, unboundPanel, []), unboundPanel);
  assert.deepEqual(validateRoomPluginBindingDescriptor(unboundPanel, active), unboundPanel);
  assert.deepEqual(admit(passive, hidden, []), hidden);
  assert.deepEqual(validateRoomPluginBindingDescriptor(hidden, passive), hidden);
  assert.deepEqual(validateRoomPluginBindingDescriptor(replacement, active), replacement);
  assert.throws(() => admit(passive, hidden, [node]), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => admit(active, replacement, [node, panel]), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => admit(active, { ...replacement, resources: [] }, [panel]), hasStorageError("plugin_invalid_binding"));
  for (const changed of [{ ...node, protocolVersion: 2 }, { ...node, hostResource: "node:other" },
    { ...node, access: "read" as const }]) {
    assert.throws(() => admit(active, primary, [changed]), hasStorageError("plugin_invalid_binding"));
  }
});

async function exercisePassiveAlias(repository: RoomPluginRepository, scope: RoomPluginScope) {
  const fixture = createMixedLibraryFixture(scope);
  const trainer = fixture.bindings.find(item => item.packageId === fixture.byKey.v2LocalTrainer.record.packageId)!;
  const base = trainer.descriptor!;
  const writer = { name: "ship.hull", capability: "view.scene", version: 1, access: "write", required: true } as const;
  const optional = { ...writer, name: "hullView", required: false, fallback: { mode: "hidden" } };
  const target = { ...base.resources[1], logicalName: writer.name };
  const hidden: RoomPluginBindingDescriptorV2 = {
    ...base, capabilities: ["view.scene"], resources: [target], fallbackModes: ["hidden"]
  };
  let policy = trustedPolicy(hidden);
  const access = isolatedBindingWriter(repository, () => policy);
  const author = access.author({ actorType: "administrator", scope });
  const reader = createRoomPluginStorage(repository);
  let revision = 0;
  async function publish(capabilities: RoomPluginV2CapabilityRequirement[], pluginId = trainer.pluginId) {
    const { bytes, artifact } = createRoomPluginV2Artifact({
      schemaVersion: 2, sdkApiVersion: 2, id: pluginId, version: `2.0.${revision}`,
      displayName: "Hull", configSchema: {}, capabilities
    }, "export function mount() {}");
    const ticket = await author.reservePackage(bytes, RW_FIXTURE_BACKEND_FINGERPRINT);
    await access.continuation.settleUpload(ticket, "acked");
    const { packageId, version, artifactSha256 } = await author.publishPackage(ticket);
    const put = () => author.putBinding(pluginId, {
      schemaVersion: 2, packageId, version, artifactSha256, approvedCapabilities: [], config: {}, enabled: true,
      bindingApproval: { artifactSha256, descriptorSha256: bindingDescriptorSha256(policy.descriptor) }
    }, revision);

    return {
      async rejectDescriptor(descriptor: RoomPluginBindingDescriptorV2) {
        policy = trustedPolicy(descriptor);
        await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
        assert.throws(() => validateRoomPluginBindingDescriptor(descriptor, artifact.manifest),
          hasStorageError("plugin_invalid_binding"));
      },
      async reject(candidate: typeof policy) {
        policy = candidate;
        await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
      },
      async accept(candidate: typeof policy) {
        policy = candidate;
        const saved = await put();
        assert.deepEqual(saved.bindings.find(item => item.pluginId === pluginId)?.descriptor, candidate.descriptor);
        revision = saved.revision;
        const snapshot = await reader.readBindings(scope);
        const stored = snapshot.bindings.find(item => item.pluginId === pluginId);
        assert.equal(stored?.packageId, packageId);
        assert.deepEqual(stored?.descriptor, candidate.descriptor);
      }
    };
  }

  for (const alias of [optional, { ...optional, resource: writer.name }]) {
    for (const capabilities of [[writer, alias], [alias, writer]]) {
      const binding = await publish(capabilities);
      const second = { ...target, logicalName: optional.name };
      await binding.rejectDescriptor({ ...hidden, fallbackModes: [], resources: [target, second] });
      await binding.reject({ ...trustedPolicy(hidden), availableResources: [{ ...target, access: "read" }] });
      await binding.rejectDescriptor({ ...hidden, resources: [] });
      await binding.accept(trustedPolicy(hidden));
    }
  }

  const chart = fixture.bindings.find(item => item.packageId === fixture.byKey.v2PublicChart.record.packageId)!;
  const source = chart.descriptor!.catalogRefs[0];
  const quotes = { name: source.logicalName, capability: "data.public.read", access: "read", version: 1, required: true } as const;
  const panel = { mode: "panel", capability: "view.ui", capabilityVersion: 1 };
  const manual = { mode: "manual", capability: "input.ui", capabilityVersion: 1 };
  const extra = { ...source, logicalName: "extra" };
  const backup = { ...source, logicalName: "backup" };
  const mixed = await publish([
    writer, quotes,
    { ...optional, resource: writer.name, fallback: panel },
    { ...quotes, name: extra.logicalName, required: false, fallback: manual },
    { ...quotes, name: backup.logicalName, required: false, fallback: { mode: "hidden" } }
  ]);
  const reduced: RoomPluginBindingDescriptorV2 = { ...hidden,
    capabilities: ["view.scene", "data.public.read", "view.ui", "input.ui"],
    catalogRefs: [source], fallbackModes: ["panel", "manual", "hidden"] };
  await mixed.rejectDescriptor({ ...reduced, catalogRefs: [] });
  await mixed.reject({ ...trustedPolicy(reduced), availableCatalogRefs: [{ ...source, protocolVersion: 2 }] });
  await mixed.reject({ ...trustedPolicy(reduced), availableCatalogRefs: [source, extra] });
  await mixed.accept(trustedPolicy(reduced));
  await mixed.accept(trustedPolicy({ ...reduced, capabilities: ["view.scene", "data.public.read"],
    catalogRefs: [source, extra, backup], fallbackModes: [],
    resources: [target, { ...target, logicalName: optional.name, hostResource: "node:other" }] }));

  const reverse = await publish([{ ...quotes, name: extra.logicalName, capability: "input.ui", required: false,
    fallback: { mode: "feed", capability: quotes.capability, capabilityVersion: 1 } }]);
  const feed: RoomPluginBindingDescriptorV2 = { ...reduced, resources: [], capabilities: ["data.public.read"],
    catalogRefs: [extra], fallbackModes: ["feed"] };
  const controls: RoomPluginBindingDescriptorV2 = { ...feed, capabilities: ["input.ui"], catalogRefs: [], fallbackModes: [] };
  const both = [...trustedPolicy(controls).availableCapabilities, ...trustedPolicy(feed).availableCapabilities];
  await reverse.rejectDescriptor({ ...feed, catalogRefs: [] });
  await reverse.reject({ ...trustedPolicy(feed), availableCapabilities: both });
  await reverse.accept({ ...trustedPolicy(controls), availableCapabilities: both, availableCatalogRefs: [extra] });
  await reverse.accept(trustedPolicy(feed));

  const sceneFallback = await publish([{ ...writer, capability: "view.ui", required: false, resource: "panel.main",
    fallback: { mode: "scene", capability: writer.capability, capabilityVersion: 1 } }]);
  const scene: RoomPluginBindingDescriptorV2 = { ...hidden, fallbackModes: ["scene"] };
  const inventory = trustedPolicy(scene);
  const withPanel = { ...inventory,
    availableCapabilities: [...inventory.availableCapabilities, { capability: "view.ui" as const, versions: [1] }] };
  await sceneFallback.rejectDescriptor({ ...scene, resources: [] });
  await sceneFallback.reject({ ...withPanel, availableResources: [{ ...target, logicalName: "panel.main" }] });
  await sceneFallback.accept(withPanel);
  const competitor = await publish([writer], "second-writer");
  await competitor.reject(trustedPolicy({ ...hidden, fallbackModes: [] }));
  await competitor.accept(trustedPolicy({ ...hidden, fallbackModes: [], resources: [{ ...target, property: "visibility" }] }));
}

async function exerciseRoomMetadata(repository: RoomPluginRepository, scope: RoomPluginScope,
  proof: RoomPluginSessionActor["proof"], postgres?: PostgresStorage) {
  const fixture = createMixedLibraryFixture(scope);
  const chess = fixture.byKey.v2RoomChess;
  const { manifest } = chess.record;
  assert.ok(manifest.schemaVersion === 2);
  const chessDescriptor = fixture.bindings.find(item => item.packageId === chess.record.packageId)!.descriptor!;
  const base: RoomPluginBindingDescriptorV2 = { ...chessDescriptor,
    capabilities: chessDescriptor.capabilities.filter(id => id !== "shared.command.send"),
    policyFingerprint: serverPolicyFingerprint, scene: { version: RW_FIXTURE_SCENE_HASH, contentHash: RW_FIXTURE_SCENE_HASH } };
  const external = fixture.bindings.find(item => item.descriptor?.owner === "external")!.descriptor!;
  const chart = fixture.bindings.find(item => item.descriptor?.capabilities.includes("data.public.read"))!.descriptor!;
  const capabilities = manifest.capabilities!.filter(req => req.capability !== "shared.command.send").map(req => req.capability === "room.execute"
    ? { ...req, required: false, fallback: { mode: "hidden" } } : req);
  const expected = { ...manifest, capabilities, configSchema: {
    ...manifest.configSchema, offset: { type: "number" as const, required: false, minimum: -1, maximum: 1 }
  } };
  const raw = JSON.stringify({ ...chess.artifact.artifact, manifest: expected }).replace('"minimum":0', '"minimum":-0');
  assert.match(raw, /"minimum":-0/);
  const bytes = new TextEncoder().encode(raw);
  let descriptor = base;
  const policy = () => trustedPolicy(descriptor);
  const access = isolatedBindingWriter(repository, policy);
  const author = access.author({ actorType: "administrator", scope });
  const ticket = await author.reservePackage(bytes, RW_FIXTURE_BACKEND_FINGERPRINT);
  await access.continuation.settleUpload(ticket, "acked");
  const pkg = await author.publishPackage(ticket);
  const { packageId, artifactSha256, version, pluginId } = pkg;
  assert.equal(artifactSha256, createHash("sha256").update(raw).digest("hex"));
  assert.deepEqual(pkg.manifest, expected);
  const put = (revision: number) => author.putBinding(pluginId, {
    schemaVersion: 2, packageId, artifactSha256, version, enabled: true, config: {}, approvedCapabilities: [],
    bindingApproval: { artifactSha256, descriptorSha256: bindingDescriptorSha256(descriptor) }
  }, revision);
  const initial = await put(0);
  let revision = initial.revision;
  const binding = (await createRoomPluginStorage(repository).readBindings(scope)).bindings[0];
  assert.deepEqual(binding.descriptor, base);
  const invalid: RoomPluginBindingDescriptorV2[] = [
    { ...base, capabilities: base.capabilities.filter(id => id !== "room.execute"), fallbackModes: ["hidden"] },
    { ...base, catalogRefs: external.catalogRefs },
    { ...base, catalogRefs: chart.catalogRefs },
    { ...base, capabilities: [...base.capabilities, "data.public.read"] }
  ];
  for (const candidate of invalid) {
    descriptor = candidate;
    await assert.rejects(put(initial.revision), hasStorageError("plugin_invalid_binding"));
    assert.throws(() => validateRoomPluginBindingDescriptor(candidate), hasStorageError("plugin_invalid_binding"));
    assert.throws(() => validatePersistedRoomPluginBinding({ ...binding, descriptor }, pkg),
      hasStorageError("plugin_invalid_binding"));
    await assert.rejects(repository.transaction(scope, tx => tx.saveBinding({ ...binding, descriptor })),
      hasStorageError("plugin_invalid_binding"));
  }
  descriptor = base;
  const client = clientModuleReader(repository, policy, binding, {
    actorType: "room-session", proof, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60
  });
  const room = roomModuleReader(repository, policy, binding, () => true);
  const clientTicket = await client.prepareBoundContent(packageId);
  const roomTicket = await room.prepareBoundContent(packageId);
  assert.deepEqual(roomTicket.package.manifest, expected);
  const delivered: string[] = [];
  await client.releaseBoundContent(clientTicket, bytes, part => {
    assert.equal(part.sourceArtifactSha256, artifactSha256);
    const payload = JSON.parse(new TextDecoder().decode(part.bytes));
    assert.deepEqual(payload.manifest, expected);
    assert.equal(Object.hasOwn(payload, "room"), false);
    delivered.push(payload.client);
  });
  await room.releaseBoundContent(roomTicket, bytes, part => {
    assert.equal(part.roomSha256, manifest.roomSha256);
    delivered.push(new TextDecoder().decode(part.bytes));
  });
  assert.match(delivered[0], /chess-client/);
  assert.match(delivered[1], /export function decide/);

  const actor = { actorType: "room-session" as const, proof, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
    serverAuthority: { role: "guest" as const, isOwner: false, revision: 0 } };
  const instanceId = randomUUID();
  const handler = postgres ? { instanceId, generation: (await postgres.activateSurfaceHandler("0", instanceId))! } : null;
  const runtime = createRoomPluginAccess(repository);
  if (!postgres) await assert.rejects(runtime.server(actor, null).snapshot(() => assert.fail()), hasStorageError("plugin_package_not_ready"));
  const server = postgres ? access.server(actor, handler) : runtime.server(actor, null, {
    hash: RW_FIXTURE_SCENE_HASH, manifestSha256: RW_FIXTURE_SCENE_HASH, assetSha256: RW_FIXTURE_SCENE_HASH,
    inventory: policy().sceneInventory!
  });
  const snapshots: ServerPluginSnapshot[] = [];
  await server.snapshot(value => { snapshots.push(value); });
  const [snapshot] = snapshots;
  assert.equal(snapshot.bindings.length, 1);
  assert.equal(snapshot.bindings[0].roomSha256, manifest.roomSha256);
  assert.deepEqual(snapshot.bindings[0].manifest, expected);
  assert.deepEqual(snapshot.bindings[0].channels[0].commands.filter(c => c.roles.length), []);
  assert.match(snapshot.roomInstance, /^[a-f0-9]{32}$/);
  const target = { ...snapshot.bindings[0], roomInstance: snapshot.roomInstance, revision: snapshot.revision,
    leaseExpiresAtMs: snapshot.leaseExpiresAtMs };
  const read = { ...target, action: { kind: "subscribe" as const, channel: "board" } };
  assert.equal(await server.authorize(read), true);
  assert.equal(await server.authorize({ ...target, action: { kind: "outcome", channel: "board", senderIdentityId: proof.identityId } }), false);
  assert.equal(await server.authorize({ ...target, action: { kind: "command", channel: "board", operation: "move" } }), false);
  const denied = () => assert.fail("stale server release");
  await assert.rejects(server.module({ ...target, roomInstance: "other" }).prepareBoundContent(packageId));
  await assert.rejects(server.module({ ...target, generation: binding.generation + 1 }).prepareBoundContent(packageId));
  await assert.rejects(server.module({ ...target, leaseExpiresAtMs: Date.now() }).prepareBoundContent(packageId));
  await assert.rejects(server.module({ ...target, leaseExpiresAtMs: actor.expiresAtSeconds * 1000 }).prepareBoundContent(packageId));
  await assert.rejects(server.module({ ...target, revision: target.revision - 1 }).prepareBoundContent(packageId));
  const readerForServer = server.module(target);
  const prepared = await readerForServer.prepareBoundContent(packageId);
  await readerForServer.releaseBoundContent(prepared, bytes, part => { assert.equal(part.roomSha256, manifest.roomSha256); });
  let clock = target.leaseExpiresAtMs - 1;
  let expireDuringPolicy = false;
  const timed = createRoomPluginAccess(repository, () => clock, undefined, () => {
    if (expireDuringPolicy) clock = target.leaseExpiresAtMs + 1;
    return policy();
  }).server(actor, handler).module(target);
  const timedTicket = await timed.prepareBoundContent(packageId);
  expireDuringPolicy = true;
  await assert.rejects(timed.releaseBoundContent(timedTicket, bytes, denied), /plugin_binding_changed/);
  assert.equal(clock, target.leaseExpiresAtMs + 1);
  if (postgres && handler) {
    await assert.rejects(access.server(actor, null).snapshot(denied), /plugin_registration_required/);
    await assert.rejects(access.server(actor, { ...handler, instanceId: randomUUID() }).snapshot(denied), PluginHandlerReplaced);
    const cutoff = Date.now() + 3000;
    await postgres.updateManagedRoomAccess(scope.roomId, 0, {
      accessUntil: new Date(cutoff - 1000).toISOString(), graceSeconds: 1
    }, randomUUID());
    await server.snapshot(value => { assert.equal(value.leaseExpiresAtMs, cutoff); });
    await assert.rejects(readerForServer.releaseBoundContent(prepared, bytes, denied), /plugin_binding_changed/);
    const limited = server.module({ ...target, leaseExpiresAtMs: cutoff });
    const ticket = await limited.prepareBoundContent(packageId);
    const secret = randomUUID();
    const { sessionToken } = await createRoomIdentityService(postgres.roomIdentities, secret)
      .issueSession(createRoomIdentityCodec(secret).sign(proof), scope);
    const verify = () => resolveRoomRequestV2({ storage: postgres, secret, token: sessionToken });
    const verified = await verify();
    assert.ok(verified);
    const admitted = access.server({ ...actor, proof: verified.identity, expiresAtSeconds: verified.expiresAtSeconds }, handler);
    await postgres.updateManagedRoomAccess(scope.roomId, 1, { status: "paused" }, randomUUID());
    await assert.rejects(admitted.snapshot(denied), /room_blocked/);
    await assert.rejects(limited.releaseBoundContent(ticket, bytes, denied), /room_blocked/);
    const reply = pluginHttpResponse();
    await releaseServerPlugins(postgres, verified, { handler, roomInstance: verified.roomInstance, sessionId: verified.sessionId },
      reply.response, denied);
    assert.equal(reply.captured.statusCode, 403);
    assert.deepEqual(reply.json(), { error: "room_access_denied" });
    await assert.rejects(verify(), /room_paused/);
    await postgres.updateManagedRoomAccess(scope.roomId, 2, {
      status: "active", accessUntil: new Date(actor.expiresAtSeconds * 1000).toISOString()
    }, randomUUID());
    const next = await postgres.activateSurfaceHandler(handler.generation, randomUUID());
    assert.ok(next && next !== handler.generation);
    const installer = runtime.author({ actorType: "administrator", scope });
    await installer.releaseLibrary(library => { assert.equal(library.local?.roomPolicyFingerprint, undefined); }, undefined, handler.generation);
    const example = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "generation.check", version,
      displayName: "Generation", configSchema: {}, channels: [manifest.channels![0]],
      capabilities: manifest.capabilities!.filter(req => req.capability.startsWith("shared.") || req.capability === "room.execute")
    }, "export function init() {}", "export function init() { return 1 }");
    const upload = await installer.reservePackage(example.bytes, RW_FIXTURE_BACKEND_FINGERPRINT);
    await runtime.continuation.settleUpload(upload, "acked");
    const item = await installer.publishPackage(upload);
    const channel = manifest.channels![0], readRoles = ["host"];
    const choice = { assignments: {}, readRoles, channels: [{ name: channel.name, readRoles,
      operationRoles: Object.fromEntries(channel.commands.map(cmd => [cmd.name, readRoles])) }] };
    let descriptorSha256 = "";
    await installer.releaseLibrary(library => {
      assert.equal(library.local?.roomPolicyFingerprint, serverPolicyFingerprint);
      const selected = localPluginDescriptor(example.artifact.manifest, library.local, choice);
      descriptorSha256 = createHash("sha256").update(canonicalPluginDescriptor(selected)).digest("hex");
    }, undefined, next);
    const install = (generation: string) => installer.putBinding(item.pluginId, { schemaVersion: 2, packageId: item.packageId,
      version, artifactSha256: item.artifactSha256, enabled: true, config: {}, approvedCapabilities: [], choice,
      bindingApproval: { artifactSha256: item.artifactSha256, descriptorSha256 } }, initial.revision, undefined, generation);
    const current = await postgres.activateSurfaceHandler(next, randomUUID());
    assert.ok(current);
    await assert.rejects(install(next), { code: "unsupported_capability" });
    const installed = await install(current);
    assert.ok(installed.bindings.some(b => b.pluginId === item.pluginId && b.enabled));
    const disabled = await installer.putBinding(item.pluginId, { schemaVersion: 2, packageId: item.packageId,
      version, artifactSha256: item.artifactSha256, enabled: false, config: {}, approvedCapabilities: [] }, installed.revision);
    revision = (await installer.removeBinding(item.pluginId, disabled.revision, 2)).revision;
    await assert.rejects(readerForServer.releaseBoundContent(prepared, bytes, denied), PluginHandlerReplaced);
    await assert.rejects(server.snapshot(denied), PluginHandlerReplaced);
    await assert.rejects(server.authorize({ ...read, leaseExpiresAtMs: Date.now() + ROOM_PLUGIN_LIMITS.bindingLeaseMs }),
      PluginHandlerReplaced);
  }

  const missingResource = isolatedBindingWriter(repository, () => ({ ...policy(), availableResources: [] }))
    .author({ actorType: "administrator", scope });
  const reader = createRoomPluginStorage(repository);
  for (const [before, after] of [[-0, 0], [0, -0]] as const) {
    const config = { offset: before };
    const input = { schemaVersion: 2 as const, packageId, artifactSha256, version, approvedCapabilities: [] };
    const enabled = await author.putBinding(pluginId, {
      ...input, enabled: true, config,
      bindingApproval: { artifactSha256, descriptorSha256: bindingDescriptorSha256(base) }
    }, revision);
    assert.equal(config.offset, before);
    if (!postgres) await assert.rejects(readerForServer.releaseBoundContent(prepared, bytes, denied), /plugin_binding_changed/);
    assert.deepEqual(enabled.bindings[0].config, { offset: 0 });
    const saved = (await reader.readBindings(scope)).bindings[0];
    assert.deepEqual(saved.config, { offset: 0 });
    assert.deepEqual(validatePersistedRoomPluginBinding({ ...saved, config }, pkg).config, { offset: 0 });

    const disable = (offset: number) => missingResource.putBinding(pluginId,
      { ...input, enabled: false, config: { offset } }, enabled.revision);
    await assert.rejects(disable(1), hasStorageError("plugin_invalid_binding"));
    const disabled = await disable(after);
    const stored = (await reader.readBindings(scope)).bindings[0];
    assert.equal(stored.enabled, false);
    if (!postgres) assert.equal(await server.authorize({ ...read, revision: disabled.revision, generation: stored.generation }), false);
    assert.deepEqual(stored.config, { offset: 0 });
    assert.deepEqual(stored.descriptor, base);
    revision = disabled.revision;
  }
  assert.deepEqual(bytes, new TextEncoder().encode(raw));
}

test("Memory validates room grants and delivers both modules for raw negative-zero metadata", async () => {
  const scope = { tenantId: "tenant", roomId: "room-metadata" };
  const proof = { ...scope, identityId: "identity", participantId: "participant", authEpoch: 1 };
  const adapter = createMemoryRoomPlugins(() => ({ ...scope, sceneBundleUrl: roomSceneManifestPath(scope.roomId, RW_FIXTURE_SCENE_HASH) }), {
    roomInstance: () => "1".repeat(32),
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => ({ identity: proof, role: "guest" as const, permissions: [], isOwner: false })
  });
  await exerciseRoomMetadata(adapter.repository, scope, proof);
});

for (const backend of ["Memory", "PostgreSQL"]) {
  test(`${backend} fences plugin commands, subscriptions and private outcomes against the original session`,
    { skip: backend === "PostgreSQL" && skipPostgres }, async t => {
      const fixtureDatabase = backend === "PostgreSQL" ? await createIsolatedPostgres(fn => t.after(fn)) : undefined;
      const pool = fixtureDatabase?.pool;
      const storage = pool ? new PostgresStorage(pool) : new MemoryStorage();
      if (storage instanceof PostgresStorage) await storage.init();
      await storage.identityProtocol.raise(2);
      if (pool) await pool.query("update room_identity_protocol_policy set room_plugin_schema_version=2 where singleton");
      if (storage instanceof MemoryStorage) t.mock.method(storage["identityPolicy"], "currentRoomPluginSchemaVersion", () => 2);
      const repository = storage instanceof MemoryStorage
        ? storage["pluginAdapter"].repository : createPostgresRoomPluginAdapter(pool!).repository;
      const personal = await storage.createPersonalOwnedRoom({
        tenantId: "demo-tenant", templateId: "personal-workspace-basic", displayName: "Owner"
      });
      const { tenantId, roomId } = personal.room;
      const scope = { tenantId, roomId };
      const selectScene = async (hash: string) => {
        const revision = storage instanceof MemoryStorage ? await storage.roomSceneRevision(roomId)
          : (await pool!.query<{ scene_binding_revision: string }>(
            "select scene_binding_revision from rooms where room_id = $1", [roomId]
          )).rows[0]!.scene_binding_revision;
        const selected = await storage.setRoomSceneBundleUrl(tenantId, roomId, roomSceneManifestPath(roomId, hash), {
          revision, assertCurrent() {}
        });
        assert.ok(selected);
      };
      await selectScene(RW_FIXTURE_SCENE_HASH);
      const owner = { actorType: "room-session" as const, proof: personal.identity, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 };
      const member = await storage.roomIdentities.create({ ...scope, displayName: "Player", baseRole: "member",
        provenance: { kind: "invite", inviteId: randomUUID(), role: "member" } });
      const { participantId, identityId } = member;
      const secret = randomUUID();
      const { sessionToken } = await createRoomIdentityService(storage.roomIdentities, secret)
        .issueSession(createRoomIdentityCodec(secret).sign(member), scope);
      const verify = async () => {
        const session = await resolveRoomRequestV2({ storage, secret, token: sessionToken });
        assert.ok(session?.roomInstance);
        return session;
      };
      const fixture = await seedMixedLibraryFixture(repository, scope);
      const binding = fixture.bindings.find(b => b.packageId === fixture.byKey.v2RoomChess.record.packageId)!;
      const descriptor = binding.descriptor!;
      let policy = trustedPolicy(descriptor);
      const access = isolatedBindingWriter(repository, () => policy);
      t.mock.method(storage.roomPluginAccess, "server", access.server);
      const instanceId = randomUUID();
      const handler = storage instanceof PostgresStorage
        ? { instanceId, generation: (await storage.activateSurfaceHandler("0", instanceId))! } : null;
      const initial = await verify();
      const target = { bindingId: binding.bindingId, generation: binding.generation, packageId: binding.packageId,
        artifactSha256: binding.artifactSha256, descriptorSha256: bindingDescriptorSha256(descriptor), revision: fixture.revision };
      const request = async (session: typeof initial, action: ServerPluginAction, expected: number,
        changes: Record<string, unknown> = {}, sessionId = session.sessionId) => {
        const leaseExpiresAtMs = Date.now() + ROOM_PLUGIN_LIMITS.bindingLeaseMs;
        const response = pluginHttpResponse();
        await releaseServerPlugins(storage, session, { handler, roomInstance: session.roomInstance, sessionId,
          authorize: { ...target, identityId, authorityRevision: session.authority.revision,
            roomAdministratorAssignmentId: session.roomAdministratorAssignmentId ?? null, leaseExpiresAtMs, action, ...changes }
        }, response.response, () => assert.fail("authorization cannot read code"));
        assert.equal(response.captured.statusCode, expected, response.captured.bytes.toString());
        assert.equal(response.captured.sends, 1);
        if (expected === 200) assert.deepEqual(response.json(), { allowed: true, leaseExpiresAtMs });
        else assert.equal(response.json().allowed, undefined);
      };
      const command = { kind: "command" as const, channel: "board", operation: "piece.move" };
      const reset = { ...command, operation: "reset" };
      const subscribe = { kind: "subscribe" as const, channel: "board" };
      const outcome = { kind: "outcome" as const, channel: "board", senderIdentityId: identityId };
      await request(initial, command, 200);
      await request(initial, subscribe, 200);
      await request(initial, outcome, 200);
      await request(initial, reset, 403);
      await request(initial, { ...outcome, senderIdentityId: owner.proof.identityId }, 403);
      await request(initial, { ...subscribe, channel: RW_MAX_CHANNEL }, 403);
      await request(initial, { ...outcome, channel: RW_MAX_CHANNEL }, 403);
      await request(initial, command, 400, {}, randomUUID());
      await request(initial, command, 400, { role: "host" });
      await request(initial, command, 403, { authorityRevision: initial.authority.revision + 1 });
      await request({ ...initial, expiresAtSeconds: Math.floor(Date.now() / 1000) }, command, 403);
      if (handler) {
        const generation = handler.generation;
        handler.generation = String(BigInt(generation) + 1n);
        await request(initial, command, 409);
        handler.generation = generation;
      }
      let unlock!: () => void;
      const held = new Promise<void>(resolve => { unlock = resolve; });
      let locked!: () => void;
      const ready = new Promise<void>(resolve => { locked = resolve; });
      const writer = repository.transaction(scope, async () => { locked(); await held; });
      await ready;
      try {
        await request(initial, command, 403, { leaseExpiresAtMs: Date.now() + 50 });
      } finally { unlock(); await writer; }
      for (const change of [{ identityId: owner.proof.identityId }, { generation: binding.generation + 1 },
        { revision: fixture.revision - 1 }, { packageId: randomUUID() }, { descriptorSha256: "0".repeat(64) },
        { artifactSha256: "0".repeat(64) }, { leaseExpiresAtMs: Date.now() }]) await request(initial, command, 403, change);
      policy = { ...policy, currentScene: null };
      await request(initial, command, 403);
      policy = trustedPolicy(descriptor);
      // Pause after session validation, before authorization under the room lock.
      async function changeWhileCommandIsQueued<T>(session: typeof initial, change: () => Promise<T>): Promise<T> {
        let entered!: () => void;
        const waiting = new Promise<void>(resolve => { entered = resolve; });
        let resume!: () => void;
        const gate = new Promise<void>(resolve => { resume = resolve; });
        const delayed = isolatedBindingWriter({ ...repository, async transaction(...args) {
          entered();
          await gate;
          return repository.transaction(...args);
        } }, () => policy);
        const pause = t.mock.method(storage.roomPluginAccess, "server", delayed.server);
        const queued = request(session, command, 403);
        try {
          await Promise.race([waiting, queued.then(() => assert.fail("command did not reach the room lock"))]);
          return await change();
        } finally {
          pause.mock.restore();
          resume();
          await queued;
        }
      }
      const assigned = await changeWhileCommandIsQueued(initial, () =>
        storage.roomAdministrators.execute(owner, { type: "assign", participantId, expectedRevision: 0 }));
      assert.ok(assigned.type === "assign");
      const delegated = await verify();
      assert.equal(delegated.authority.revision, initial.authority.revision);
      await request(delegated, command, 200);
      assert.equal(await access.author({ ...owner, proof: member, roomAdministratorAssignmentId: assigned.assignment.assignmentId })
        .authorize(), identityId);
      await request(delegated, { ...command, channel: "board.piece", operation: "move" }, 403);
      await request(delegated, reset, 200);
      const revoked = await storage.roomAdministrators.execute(owner, { type: "revoke",
        assignmentId: assigned.assignment.assignmentId, expectedRevision: assigned.revision });
      await request(delegated, reset, 403);
      await storage.roomAdministrators.execute(owner, { type: "assign", participantId, expectedRevision: revoked.revision });
      const renewed = await verify();
      await request(delegated, reset, 403);
      await request(renewed, reset, 403, { roomAdministratorAssignmentId: delegated.roomAdministratorAssignmentId });
      await request(renewed, reset, 200);
      await storage.roomIdentities.transition(scope, owner, renewed.authority.revision,
        { type: "grant-presenter", targetParticipantId: participantId });
      await request(renewed, command, 403);
      await request(renewed, subscribe, 403);
      const presenter = await verify();
      await request(presenter, command, 403);
      await request(presenter, subscribe, 200);
      await request(presenter, reset, 200);
      await request(presenter, outcome, 200);
      await storage.roomIdentities.transition(scope, owner, presenter.authority.revision,
        { type: "revoke-presenter", targetParticipantId: participantId });
      const restored = await verify();
      assert.equal(restored.role, renewed.role);
      await request(renewed, command, 403);
      await request(restored, command, 200);
      await changeWhileCommandIsQueued(restored, async () => {
        const nextHash = "e".repeat(64);
        if (!fixtureDatabase) return selectScene(nextHash);
        const { pool, schema } = fixtureDatabase;
        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query("select set_config('search_path', '', true)");
          const rooms = `"${schema}".rooms`;
          const revision = async () => (await client.query<{ scene_binding_revision: string }>(
            `select scene_binding_revision from ${rooms} where room_id = $1`, [roomId]
          )).rows[0]!.scene_binding_revision;
          const before = await revision();
          const setOriginal = () => client.query(`update ${rooms} set original_scene = $2::jsonb where room_id = $1`,
            [roomId, JSON.stringify({ url: roomSceneManifestPath(roomId, RW_FIXTURE_SCENE_HASH) })]);
          await setOriginal();
          const after = await revision();
          assert.notEqual(after, before);
          await setOriginal();
          assert.equal(await revision(), after);
          await client.query(`update ${rooms} set scene_bundle_url = $2 where room_id = $1`,
            [roomId, roomSceneManifestPath(roomId, nextHash)]);
          await client.query("commit");
        } finally {
          await client.query("rollback").finally(() => client.release());
        }
      });
      const afterSceneChange = await storage.roomPlugins.readBindings(scope);
      const revokedBinding = afterSceneChange.bindings.find(item => item.bindingId === target.bindingId)!;
      assert.equal(revokedBinding.enabled, false);
      assert.ok(revokedBinding.generation > target.generation);
      await request(restored, command, 403);
      await storage.roomIdentities.revoke(scope, identityId, member.authEpoch);
      await request(restored, reset, 403);
      await request(restored, subscribe, 403);
      await request(restored, outcome, 403);
    });

  test(`${backend} rechecks private guest access before server snapshot, preparation and release`,
    { skip: backend === "PostgreSQL" && skipPostgres }, async t => {
      const pool = backend === "PostgreSQL" ? (await createIsolatedPostgres(fn => t.after(fn))).pool : undefined;
      const storage = pool ? new PostgresStorage(pool) : new MemoryStorage();
      if (storage instanceof PostgresStorage) await storage.init();
      await storage.identityProtocol.raise(2);
      if (pool) await pool.query("update room_identity_protocol_policy set room_plugin_schema_version=2 where singleton");
      const repository = storage instanceof MemoryStorage
        ? storage["pluginAdapter"].repository : createPostgresRoomPluginAdapter(pool!).repository;
      if (storage instanceof MemoryStorage) t.mock.method(storage["identityPolicy"], "currentRoomPluginSchemaVersion", () => 2);
      const tenantId = `pt_${"A".repeat(26)}`, ownerSubject = `acct_${"B".repeat(26)}`, roomId = randomUUID();
      const scope = { tenantId, roomId }, managedBy = "portal:test";
      await storage.upsertIntegrationTenant({ tenantId, managedBy, displayName: "Private" });
      const scene = await storage.registerPrivateSceneVersion({
        tenantId, bundleId: "private", version: "v1", bundleVersionId: randomUUID(), archiveSha256: "a".repeat(64),
        contentHash: `sha256:${"b".repeat(64)}`, sizeBytes: 2, state: "candidate", createdAt: new Date().toISOString(),
        validation: { issues: [] }, files: [{ path: "scene.json", contentType: "application/json", sha256: "c".repeat(64), sizeBytes: 2 }]
      });
      assert.ok(scene);
      const previous = process.env.VRATA_PRIVATE_SCENE_APPROVAL;
      t.after(() => {
        if (previous === undefined) delete process.env.VRATA_PRIVATE_SCENE_APPROVAL;
        else process.env.VRATA_PRIVATE_SCENE_APPROVAL = previous;
      });
      process.env.VRATA_PRIVATE_SCENE_APPROVAL = JSON.stringify({ tenantId, ownerSubject, guestAccessRoomId: roomId,
        bundleId: scene.bundleId, version: scene.version, archiveSha256: scene.archiveSha256 });
      const accessUntil = new Date(Date.now() + 120_000).toISOString();
      await storage.createManagedRoom({ ...scope, name: "Private" }, { managedBy, kind: "custom", customVersion: scene,
        ownerSubject, accessUntil, graceSeconds: 0, operationId: randomUUID() });
      assert.ok(await storage.publishPrivateScene(roomId, scene.bundleVersionId, null, randomUUID()));
      const mode = async (guestAccess: "public" | "owner") => {
        const revision = (await storage.getRoom(roomId))!.managed!.revision;
        const updated = await storage.updateManagedRoomAccess(roomId, revision, { guestAccess }, randomUUID());
        assert.ok(updated && typeof updated === "object");
        return updated.managed!.revision;
      };
      const grantId = randomUUID();
      const grant = await storage.issueManagedRoomGrant({ roomId, grantId, purpose: "visit", role: "guest", maxUses: 1,
        expiresAt: accessUntil, operationId: randomUUID(), codeHash: "d".repeat(64), expectedRoomRevision: await mode("public") });
      assert.ok(grant && typeof grant === "object");
      const identity = await storage.roomIdentities.create({ ...scope, displayName: "Guest", baseRole: "guest",
        provenance: { kind: "grant", role: "guest", grantId } });
      const secret = randomUUID();
      const { sessionToken } = await createRoomIdentityService(storage.roomIdentities, secret)
        .issueSession(createRoomIdentityCodec(secret).sign(identity), scope);
      const verified = await resolveRoomRequestV2({ storage, secret, token: sessionToken });
      assert.ok(verified?.privateGuest);
      const fixture = await seedMixedLibraryFixture(repository, scope);
      const chess = fixture.byKey.v2RoomChess;
      const binding = fixture.bindings.find(b => b.packageId === chess.record.packageId)!;
      const instanceId = randomUUID();
      const handler = storage instanceof PostgresStorage
        ? { instanceId, generation: (await storage.activateSurfaceHandler("0", instanceId))! } : null;
      const server = isolatedBindingWriter(repository, () => trustedPolicy(binding.descriptor!)).server({
        actorType: "room-session", proof: verified.identity, expiresAtSeconds: verified.expiresAtSeconds
      }, handler);
      const snapshots: ServerPluginSnapshot[] = [];
      await server.snapshot(value => { snapshots.push(value); });
      const reader = server.module({ ...binding, ...snapshots[0] });
      const ticket = await reader.prepareBoundContent(binding.packageId);
      await mode("owner");
      assert.ok(await storage.roomIdentities.resolve(identity));
      const denied = () => assert.fail("withdrawn guest access");
      await assert.rejects(server.snapshot(denied), /identity_forbidden/);
      await assert.rejects(reader.prepareBoundContent(binding.packageId), /identity_forbidden/);
      await mode("public");
      await assert.rejects(reader.releaseBoundContent(ticket, chess.artifact.bytes, denied), /identity_forbidden/);
    });
}

test("Memory rechecks the scene after reading the last server package", async () => {
  const scope = { tenantId: "tenant", roomId: "server-scene" };
  const proof = { ...scope, identityId: "identity", participantId: "participant", authEpoch: 1 };
  let sceneBundleUrl = roomSceneManifestPath(scope.roomId, RW_FIXTURE_SCENE_HASH);
  const window = { status: "active", cutoffMs: Date.now() + 3000 };
  const { repository } = createMemoryRoomPlugins(() => ({ ...scope, sceneBundleUrl }), {
    managedWindow: () => window,
    roomInstance: () => "1".repeat(32), minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check: () => ({ identity: proof, role: "guest" as const, permissions: [], isOwner: false })
  });
  const fixture = await seedMixedLibraryFixture(repository, scope);
  const [chess, hybrid] = fixture.bindings.filter(b => b.descriptor?.capabilities.includes("room.execute"));
  const descriptor = { ...chess.descriptor!, policyFingerprint: serverPolicyFingerprint,
    scene: { version: RW_FIXTURE_SCENE_HASH, contentHash: RW_FIXTURE_SCENE_HASH } };
  let switchScene = false;
  const server = createRoomPluginAccess({
    transaction: (scope, operation, options) => repository.transaction(scope, tx => {
      tx.listBindings = async () => [{ ...chess, descriptor }, { ...hybrid, enabled: true }];
      const read = tx.getPackage;
      tx.getPackage = async id => {
        if (switchScene && id === hybrid.packageId) sceneBundleUrl = roomSceneManifestPath(scope.roomId, "f".repeat(64));
        return read(id);
      };
      return operation(tx);
    }, options)
  }).server({ actorType: "room-session", proof, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 }, null, {
    hash: RW_FIXTURE_SCENE_HASH, manifestSha256: RW_FIXTURE_SCENE_HASH, assetSha256: RW_FIXTURE_SCENE_HASH,
    inventory: trustedPolicy(descriptor).sceneInventory!
  });
  const snapshots: string[][] = [];
  const capture = () => server.snapshot(value => {
    assert.equal(value.leaseExpiresAtMs, window.cutoffMs);
    assert.deepEqual(value.installedBindingIds, [chess.bindingId, hybrid.bindingId]);
    if (!switchScene) {
      const channels = value.bindings[0].channels;
      const board = channels.find(c => c.name === "board")!;
      assert.ok(board.readers.includes("member"));
      assert.deepEqual(board.commands.find(c => c.name === "reset")?.roles, ["host", "owner", "administrator"]);
      assert.deepEqual(board.commands.find(c => c.name === "piece.move")?.roles, ["member"]);
      assert.deepEqual(channels.find(c => c.name === "board.piece")?.commands, [{ name: "move", roles: ["host"] }]);
    }
    snapshots.push(value.bindings.map(b => b.bindingId));
  });
  await capture();
  switchScene = true;
  await capture();
  assert.deepEqual(snapshots, [[chess.bindingId], []]);
  window.status = "paused";
  await assert.rejects(capture(), /room_blocked/);
});

test("Memory replays named scene and public assignments independently for primary and fallback modes", async () => {
  const scope = { tenantId: "tenant", roomId: "passive-alias" };
  const adapter = createMemoryRoomPlugins(() => scope, {
    minimum: () => 2, pluginSchemaVersion: () => 2, check: () => undefined, now: Date.now
  });
  await exercisePassiveAlias(adapter.repository, scope);
});

test("Memory binds only available requirements and the author's declared replacement", async () => {
  const scope = { tenantId: "tenant", roomId: "requirements" };
  const adapter = createMemoryRoomPlugins(() => scope, {
    minimum: () => 2, pluginSchemaVersion: () => 2, check: () => undefined, now: Date.now
  });
  await exerciseCapabilityAdmission(adapter.repository, scope);
});

test("PostgreSQL upgrades the old manifest CHECK once and reads negotiated W bindings after reinstall",
  { skip: skipPostgres, timeout: 60_000 }, async t => {
    const { pool } = await createIsolatedPostgres(fn => t.after(fn));
    const storage = new PostgresStorage(pool);
    await storage.init();
    await pool.query(`alter table room_plugin_packages drop constraint room_plugin_package_manifest_format,
      add constraint room_plugin_package_manifest_format check (
        (manifest - array['schemaVersion','sdkApiVersion','id','version','displayName','configSchema',
          'clientSha256','roomSha256','channels','requestedCapabilities','entrySha256']) = '{}'::jsonb)`);
    await storage.init();
    const constraint = async () => (await pool.query(`select oid from pg_constraint
      where conrelid='room_plugin_packages'::regclass and conname='room_plugin_package_manifest_format'`)).rows[0].oid;
    const upgraded = await constraint();
    await storage.identityProtocol.raise(2);
    await pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 2 where singleton = true");
    const { tenantId, roomId } = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Requirements" });
    const repository = createPostgresRoomPluginAdapter(pool).repository;
    await exerciseCapabilityAdmission(repository, { tenantId, roomId });
    const aliases = await storage.createRoom({ tenantId, templateId: "meeting-room-basic", name: "Passive alias" });
    const aliasScope = { tenantId, roomId: aliases.roomId };
    await exercisePassiveAlias(repository, aliasScope);
    const managed = { tenantId: randomUUID(), managedBy: "portal:test" };
    await storage.upsertIntegrationTenant({ ...managed, displayName: "Metadata" });
    const metadata = await storage.createManagedRoom({ tenantId: managed.tenantId, templateId: "meeting-room-basic", name: "Room metadata" },
      { managedBy: managed.managedBy, kind: "reference", accessUntil: new Date(Date.now() + 120_000).toISOString(),
        graceSeconds: 0, operationId: randomUUID() });
    const metadataScope = { tenantId: metadata.tenantId, roomId: metadata.roomId };
    const guest = await storage.roomIdentities.admit({ ...metadataScope, displayName: "Guest" });
    await exerciseRoomMetadata(repository, metadataScope, guest, storage);
    const reader = createRoomPluginStorage(repository);
    const snapshot = await reader.readBindings({ tenantId, roomId });
    const aliasSnapshot = await reader.readBindings(aliasScope);
    await storage.init();
    assert.equal(await constraint(), upgraded);
    assert.deepEqual(await reader.readBindings({ tenantId, roomId }), snapshot);
    assert.deepEqual(await reader.readBindings(aliasScope), aliasSnapshot);
  });

async function exerciseBindingRace(repository: RoomPluginRepository, scope: RoomPluginScope) {
  const fixture = createMixedLibraryFixture(scope);
  const first = fixture.byKey.v2RoomChess;
  const { manifest } = first.record;
  assert.ok(manifest.schemaVersion === 2);
  const descriptor = fixture.bindings.find(item => item.pluginId === manifest.id)!.descriptor!;
  const access = isolatedBindingWriter(repository, () => trustedPolicy(descriptor));
  const author = access.author({ actorType: "administrator", scope });
  const storage = createRoomPluginStorage(repository);
  const publish = async (bytes: Uint8Array): Promise<RoomPluginBindingInput> => {
    const ticket = await author.reservePackage(bytes, RW_FIXTURE_BACKEND_FINGERPRINT);
    await access.continuation.settleUpload(ticket, "acked");
    const { packageId, version, artifactSha256 } = await author.publishPackage(ticket);
    return { schemaVersion: 2, packageId, version, artifactSha256, approvedCapabilities: [], config: { rated: true },
      enabled: true, bindingApproval: { artifactSha256, descriptorSha256: bindingDescriptorSha256(descriptor) } };
  };
  const original = await publish(first.artifact.bytes);
  const upgraded = await publish(createRoomPluginV2Artifact({
    schemaVersion: manifest.schemaVersion, sdkApiVersion: manifest.sdkApiVersion, id: manifest.id,
    displayName: manifest.displayName, version: "2.1.1", configSchema: manifest.configSchema, channels: manifest.channels,
    capabilities: manifest.capabilities
  }, "export function mount() {}", "export function decide() {}").bytes);
  const put = (input: RoomPluginBindingInput, revision: number) => author.putBinding(manifest.id, input, revision);
  const initial = (await put(original, 0)).bindings[0];
  assert.equal(initial.generation, 1);
  await assert.rejects(put({ ...upgraded, bindingApproval: original.bindingApproval }, 1),
    hasStorageError("plugin_capability_approval_required"));
  const disable = { ...original, enabled: false };
  delete disable.bindingApproval;
  const results = await Promise.allSettled([put(disable, 1), put(upgraded, 1)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  for (const result of results) if (result.status === "rejected") assert.ok(hasStorageError("plugin_revision_conflict")(result.reason));
  const winner = (await storage.readBindings(scope)).bindings[0];
  assert.equal(winner.bindingId, initial.bindingId);
  assert.equal(winner.generation, 2);
  assert.equal(winner.enabled, results[1].status === "fulfilled");
  assert.equal(winner.packageId, winner.enabled ? upgraded.packageId : original.packageId);
  const updated = (await put(upgraded, 2)).bindings[0];
  assert.equal(updated.generation, 3);
  assert.equal(updated.artifactSha256, upgraded.artifactSha256);
  assert.deepEqual(updated.descriptor, descriptor);
  const [deletion, edit] = await Promise.allSettled([storage.beginRoomDeletion(scope), put(original, 3)]);
  assert.equal(deletion.status, "fulfilled");
  if (edit.status === "rejected") assert.ok(hasStorageError("room_plugin_cleanup_pending")(edit.reason));
  assert.deepEqual(await storage.readBindings(scope), { revision: edit.status === "fulfilled" ? 5 : 4, bindings: [] });
  await assert.rejects(put(original, 4), hasStorageError("room_plugin_cleanup_pending"));
}

test("Memory serializes disable, package upgrade and room deletion on the binding revision", async () => {
  const scope = { tenantId: "tenant", roomId: "race" };
  const adapter = createMemoryRoomPlugins(() => scope, {
    minimum: () => 2, pluginSchemaVersion: () => 2, check: () => undefined, now: Date.now
  });
  await exerciseBindingRace(adapter.repository, scope);
});

test("PostgreSQL serializes disable, package upgrade and room deletion after repeated schema installation",
  { skip: skipPostgres, timeout: 60_000 }, async t => {
    const { pool } = await createIsolatedPostgres(fn => t.after(fn));
    const storage = new PostgresStorage(pool);
    await storage.init();
    await storage.identityProtocol.raise(2);
    await pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 2 where singleton = true");
    await storage.init();
    const { tenantId, roomId } = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Binding race" });
    await exerciseBindingRace(createPostgresRoomPluginAdapter(pool).repository, { tenantId, roomId });
  });

test("Binding consent pins policy, targets and resources; current session roles gate each channel operation", async () => {
  const scope = { tenantId: "tenant", roomId: "admission" };
  const proof = { ...scope, identityId: "identity", participantId: "participant", authEpoch: 1 };
  let role: "member" | "guest" | "host" = "member";
  let threshold: 1 | 2 = 1;
  const adapter = createMemoryRoomPlugins(() => scope, {
    minimum: () => 2, pluginSchemaVersion: () => threshold, now: Date.now,
    check: () => ({ identity: proof, role, permissions: [], isOwner: false })
  });
  const fixture = await seedMixedLibraryFixture(adapter.repository, scope);
  const binding = fixture.bindings.find(item => item.packageId === fixture.byKey.v2RoomChess.record.packageId)!;
  const descriptor = binding.descriptor!;
  let policy = trustedPolicy(descriptor);
  const access = isolatedBindingWriter(adapter.repository, () => policy);
  const author = access.author({ actorType: "administrator", scope });
  const runtime = access.runtime({ actorType: "room-session", proof, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 });
  const body = { schemaVersion: 2, expectedRevision: fixture.revision, enabled: true, approvedCapabilities: [],
    packageId: binding.packageId, version: binding.version, artifactSha256: binding.artifactSha256, config: binding.config,
    bindingApproval: { artifactSha256: binding.artifactSha256, descriptorSha256: bindingDescriptorSha256(descriptor) } };
  const parse = (data: unknown) => parseRoomPluginBindingHttpBody(Buffer.from(JSON.stringify(data)));
  assert.throws(() => parse({ ...body, role: "host" }));
  assert.throws(() => parse({ ...body, bindingApproval: undefined }));
  const { input, expectedRevision } = parse(body);
  const put = () => author.putBinding(binding.pluginId, input, expectedRevision);
  await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
  threshold = 2;
  await assert.rejects(adapter.access.author({ actorType: "administrator", scope }).putBinding(binding.pluginId, input, expectedRevision),
    hasStorageError("plugin_invalid_binding"));
  policy = { ...trustedPolicy(descriptor), availableResources: [] };
  await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
  policy = { ...trustedPolicy(descriptor), currentScene: { version: "changed" } };
  await assert.rejects(put(), hasStorageError("plugin_invalid_binding"));
  policy = trustedPolicy({ ...descriptor, operationRoles: {
    ...descriptor.operationRoles, board: { ...descriptor.operationRoles.board, move: ["guest", "member"] }
  } });
  await assert.rejects(put(), hasStorageError("plugin_capability_approval_required"));
  const external = fixture.bindings.find(item => item.packageId === fixture.byKey.v2ExternalSim.record.packageId)!;
  const target = external.descriptor!;
  policy = trustedPolicy({ ...target, catalogRefs: target.catalogRefs.map(ref => ({ ...ref, targetFingerprint: "1".repeat(64) })) });
  await assert.rejects(author.putBinding(external.pluginId, {
    ...input, packageId: external.packageId, artifactSha256: external.artifactSha256, version: external.version, config: {},
    bindingApproval: { artifactSha256: external.artifactSha256, descriptorSha256: bindingDescriptorSha256(target) }
  }, expectedRevision), hasStorageError("plugin_capability_approval_required"));
  policy = trustedPolicy(descriptor);
  const saved = (await put()).bindings.find(item => item.bindingId === binding.bindingId)!;
  const allowed = (operation?: string, channel = "board") => runtime.allowsChannel(saved.pluginId, saved.bindingId, saved.generation,
    operation ? { kind: "command", operation, channel } : { kind: "read", channel });
  assert.equal(await allowed(), true);
  assert.equal(await allowed("move"), true);
  assert.equal(await allowed("piece.move"), true);
  assert.equal(await allowed("move", "board.piece"), false);
  assert.equal(await allowed("reset"), false);
  assert.equal(await allowed("other"), false);
  assert.equal(await allowed(undefined, "other"), false);
  role = "guest";
  assert.equal(await allowed("move"), false);
  role = "host";
  assert.equal(await allowed("piece.move"), false);
  assert.equal(await allowed("move", "board.piece"), true);
  assert.equal(await allowed("reset"), true);
  policy = trustedPolicy({ ...descriptor, policyFingerprint: "2".repeat(64) });
  assert.equal(await allowed(), false);
  const disabled = { ...input, enabled: false };
  delete disabled.bindingApproval;
  await author.putBinding(saved.pluginId, disabled, saved.bindingRevision);
  policy = trustedPolicy(descriptor);
  assert.equal(await allowed(), false);
});

function hasStorageError(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof RoomPluginStorageError, `expected RoomPluginStorageError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

function hasPgCode(code: string, constraint?: string, message?: string) {
  return (error: unknown) => {
    assert.ok(error && typeof error === "object", `expected pg error ${code}`);
    const pgError = error as { code?: unknown; constraint?: unknown; message?: unknown };
    assert.equal(pgError.code, code, `expected SQLSTATE ${code}, got ${String(pgError.code)} (${String(pgError.message)})`);
    if (constraint !== undefined) assert.equal(pgError.constraint, constraint);
    if (message !== undefined) assert.equal(pgError.message, message);
    return true;
  };
}

function sortBindings(bindings: readonly StoredRoomPluginBinding[]): StoredRoomPluginBinding[] {
  return [...bindings].sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
}

async function createIsolatedPostgres(onCleanup: (fn: () => Promise<void>) => void) {
  assert.ok(process.env.VRATA_TEST_POSTGRES_URL, "VRATA_TEST_POSTGRES_URL must be set");
  const schema = `rw_plugin_${randomUUID().replaceAll("-", "")}`;
  const root = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL });
  await root.query(`create schema "${schema}"`);
  const connection = new URL(process.env.VRATA_TEST_POSTGRES_URL);
  connection.searchParams.set("options", `-c search_path=${schema},public`);
  const pool = new Pool({ connectionString: connection.href });
  onCleanup(async () => {
    await pool.end();
    await root.query(`drop schema "${schema}" cascade`);
    await root.end();
  });
  return { schema, pool, connectionHref: connection.href };
}

async function requiredPluginReader(pool: Pool, packageId?: string): Promise<number> {
  const guard = new URL("../../../../tools/identity-rollback-guard.mjs", import.meta.url).href;
  const { ROOM_PLUGIN_READER_SQL }: { ROOM_PLUGIN_READER_SQL: string } = await import(guard);
  // Isolate each real fixture row without changing its state or removing bindings.
  const prefix = packageId === undefined ? "" :
    "with room_plugin_packages as (select * from room_plugin_packages where package_id = $1) ";
  const result = await pool.query<{ required_reader: number }>(prefix + ROOM_PLUGIN_READER_SQL,
    packageId === undefined ? [] : [packageId]);
  assert.equal(result.rows.length, 1);
  return result.rows[0]!.required_reader;
}

async function stripTask4Schema(pool: Pool): Promise<void> {
  await pool.query(`
    drop trigger if exists vrata_identity_room_plugin_schema_monotonic on room_identity_protocol_policy;
    drop function if exists vrata_identity_room_plugin_schema_monotonic();
    alter table room_identity_protocol_policy drop constraint if exists identity_protocol_room_plugin_schema_version;
    alter table room_identity_protocol_policy drop column if exists room_plugin_schema_version;
    alter table room_plugin_bindings drop constraint if exists room_plugin_binding_descriptor_v2;
    alter table room_plugin_bindings drop column if exists descriptor;
    alter table room_plugin_packages drop constraint if exists room_plugin_package_manifest_format;
  `);
}

async function snapshotCatalog(pool: Pool) {
  const tables = ["room_identity_protocol_policy", "room_plugin_state", "room_plugin_packages", "room_plugin_bindings"];
  const columns = (await pool.query<{ table_name: string; column_name: string; data_type: string; not_null: boolean }>(`
    select c.relname as table_name, a.attname as column_name, format_type(a.atttypid, a.atttypmod) as data_type, a.attnotnull as not_null
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = current_schema() and c.relname = any($1::text[]) and a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attname
  `, [tables])).rows;
  const constraints = (await pool.query<{ table_name: string; name: string; contype: string; validated: boolean; definition: string }>(`
    select c.relname as table_name, con.conname as name, con.contype::text as contype, con.convalidated as validated, pg_get_constraintdef(con.oid) as definition
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = current_schema() and c.relname = any($1::text[])
    order by c.relname, con.conname
  `, [tables])).rows;
  const triggers = (await pool.query<{ table_name: string; name: string; enabled: string; function_name: string; prosrc: string }>(`
    select c.relname as table_name, t.tgname as name, t.tgenabled::text as enabled, p.proname as function_name, p.prosrc as prosrc
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_proc p on p.oid = t.tgfoid
    where n.nspname = current_schema() and c.relname = any($1::text[]) and not t.tgisinternal
    order by c.relname, t.tgname
  `, [tables])).rows;
  return { columns, constraints, triggers };
}

test("R-fixture covers all W record kinds without leaking room source or secrets into persisted metadata", () => {
  const scope: RoomPluginScope = { tenantId: "demo-tenant", roomId: "fixture-room" };
  const fixture = createMixedLibraryFixture(scope);
  assert.equal(fixture.packages.length, 12);
  assert.equal(fixture.packages.filter(item => item.record.state !== "deleted").length, 10);
  assert.equal(fixture.packages.filter(item => item.record.state === "deleted").length, 2);
  assert.equal(fixture.bindings.length, 6);

  const states = new Set(fixture.packages.map(item => `${item.record.state}:${item.record.uploadSettled}`));
  assert.deepEqual(states, new Set([
    "ready:true",
    "reserved:false",
    "reserved:true",
    "cleanup-pending:true",
    "deleted:true"
  ]));
  assert.equal(fixture.packages.some(item => item.record.backendFingerprint === null), true);

  const owners = new Set(
    fixture.bindings
      .filter(binding => binding.descriptor !== undefined)
      .map(binding => {
        assert.equal(binding.descriptor!.descriptorVersion, ROOM_PLUGIN_BINDING_DESCRIPTOR_VERSION);
        return binding.descriptor!.owner;
      })
  );
  assert.deepEqual(owners, new Set(["client", "room", "external", "mixed"]));
  assert.equal(fixture.bindings.some(binding => binding.descriptor === undefined), true);

  const markerValues = Object.values(RW_FIXTURE_ROOM_MARKERS);
  for (const item of fixture.packages) {
    const validated = validatePersistedRoomPluginPackage(item.record);
    assert.deepEqual(validated, item.record);
    assert.equal(Object.getPrototypeOf(validated.manifest), Object.prototype);
    const manifestJson = JSON.stringify(validated.manifest);
    for (const marker of markerValues) assert.equal(manifestJson.includes(marker), false);
    for (const forbidden of ["entry", "client", "room", "secret", "token", "password"]) {
      assert.equal(Object.hasOwn(validated.manifest, forbidden), false);
    }
  }
  const byPackageId = new Map(fixture.packages.map(item => [item.record.packageId, item.record]));
  for (const binding of fixture.bindings) {
    const pkg = byPackageId.get(binding.packageId)!;
    const validated = validatePersistedRoomPluginBinding(binding, pkg);
    assert.deepEqual(validated, binding);
    const bindingJson = JSON.stringify(validated);
    for (const marker of markerValues) assert.equal(bindingJson.includes(marker), false);
  }
});

test("Binding command grants require separately valid names and a command declared on that channel", () => {
  const fixture = createMixedLibraryFixture({ tenantId: "tenant", roomId: "command-policy" });
  const { manifest } = fixture.byKey.v2RoomChess.record;
  assert.ok(manifest.schemaVersion === 2);
  const binding = fixture.bindings.find(item => item.pluginId === manifest.id)!;
  const descriptor = binding.descriptor!;
  const validate = (operationRoles: unknown) => validateRoomPluginBindingDescriptor({ ...descriptor, operationRoles }, manifest);
  for (const invalid of [
    undefined, { "board.move": ["member"] }, { "": { move: ["member"] } }, { board: { "": ["member"] } },
    { other: { move: ["member"] } }, { board: { unknown: [] } }, { "board.piece": { reset: ["host"] } },
    { [`${RW_MAX_CHANNEL}c`]: { move: ["member"] } }, { board: { [`${RW_MAX_OPERATION}o`]: ["member"] } }
  ]) {
    assert.throws(() => validate(invalid), hasStorageError("plugin_invalid_binding"));
  }
  const action = { kind: "command" as const, channel: "board", operation: "piece.move" };
  for (const grants of [{}, { board: {} }, { board: { "piece.move": [] } }, { board: { "piece.move": ["owner"] } }]) {
    assert.equal(allowsPluginChannel({ ...binding, descriptor: validate(grants) }, ["member", "owner"], action), false);
  }
  for (const name of ["", "unknown", "toString"]) {
    assert.equal(allowsPluginChannel(binding, ["member"], { ...action, channel: name }), false);
    assert.equal(allowsPluginChannel(binding, ["member"], { ...action, operation: name }), false);
  }
});

test("R/W format validation rejects secrets, source fields, malformed descriptors, invalid transitions and bad thresholds", () => {
  const scope: RoomPluginScope = { tenantId: "demo-tenant", roomId: "validate-room" };
  const fixture = createMixedLibraryFixture(scope);
  const v1Pkg = fixture.byKey.legacyWelcome.record;
  const v2RoomPkg = fixture.byKey.v2RoomChess.record;
  const v2ExternalPkg = fixture.byKey.v2ExternalSim.record;
  const v2LocalBinding = fixture.bindings.find(item => item.pluginId === "v2-local-trainer")!;
  const v2RoomBinding = fixture.bindings.find(item => item.pluginId === "v2-room-chess")!;
  const v2ExternalBinding = fixture.bindings.find(item => item.pluginId === "v2-external-sim")!;

  for (const extra of [
    { secret: "shh" },
    { token: "bearer-123" },
    { entry: "export function init() {}" },
    { client: "export function mount() {}" },
    { room: "export function decide() {}" }
  ]) {
    assert.throws(() => validatePersistedRoomPluginManifest({ ...v2RoomPkg.manifest, ...extra }), RoomPluginValidationError);
  }
  assert.throws(() => validatePersistedRoomPluginManifest({ ...v2RoomPkg.manifest, schemaVersion: 3 }), RoomPluginValidationError);
  assert.throws(
    () => validatePersistedRoomPluginManifest(v2RoomPkg.manifest, { pluginId: "other-plugin", version: v2RoomPkg.version }),
    hasStorageError("plugin_invalid_binding")
  );
  assert.throws(
    () => validatePersistedRoomPluginManifest({ ...v1Pkg.manifest, displayName: "bad\u0000name" }),
    (error: unknown) => error instanceof RoomPluginValidationError || (error instanceof RoomPluginStorageError && error.code === "plugin_invalid_persisted_text")
  );

  const validLocalDesc = v2LocalBinding.descriptor!;
  const validRoomDesc = v2RoomBinding.descriptor!;
  const validExternalDesc = v2ExternalBinding.descriptor!;

  // Version / shape / unknown fields / role checks
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, descriptorVersion: 1 }), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, descriptorVersion: 3 }), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, secret: "nope" }), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, readRoles: ["superadmin"] }), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, readRoles: ["host", "host"] }), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, policyFingerprint: "not-hex" }), hasStorageError("plugin_invalid_binding"));

  // Scene pin & resource ownership/access checks
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, scene: null }), hasStorageError("plugin_invalid_binding"));
  assert.throws(
    () => validateRoomPluginBindingDescriptor({
      ...validLocalDesc,
      resources: [
        { logicalName: "valve.a", capability: "view.scene", hostResource: "node:valve_a", property: "rotation", access: "write" },
        { logicalName: "valve.b", capability: "view.scene", hostResource: "node:valve_a", property: "rotation", access: "write" }
      ]
    }),
    hasStorageError("plugin_invalid_binding")
  );
  assert.throws(
    () => validateRoomPluginBindingDescriptor({
      ...validLocalDesc,
      resources: [{ logicalName: "valve.pick", capability: "input.scene", hostResource: "node:valve_a", access: "write" }]
    }),
    hasStorageError("plugin_invalid_binding")
  );

  // Catalog ref URL & access checks
  assert.throws(
    () => validateRoomPluginBindingDescriptor({
      ...validLocalDesc,
      catalogRefs: [{
        logicalName: "quotes",
        catalogId: "https://example.com/quotes",
        kind: "public-data",
        protocolVersion: 1,
        targetFingerprint: RW_FIXTURE_POLICY_FINGERPRINT,
        access: "read"
      }]
    }),
    hasStorageError("plugin_invalid_binding")
  );
  assert.throws(
    () => validateRoomPluginBindingDescriptor({
      ...validLocalDesc,
      catalogRefs: [{
        logicalName: "quotes",
        catalogId: "catalog:public:quotes",
        kind: "public-data",
        protocolVersion: 1,
        targetFingerprint: RW_FIXTURE_POLICY_FINGERPRINT,
        access: "write"
      }]
    }),
    hasStorageError("plugin_invalid_binding")
  );
  assert.throws(
    () => validateRoomPluginBindingDescriptor({
      ...validExternalDesc,
      catalogRefs: [{ ...validExternalDesc.catalogRefs[0]!, access: "read" }]
    }),
    hasStorageError("plugin_invalid_binding")
  );

  // Owner / stateVersion / channels / manifest cross-checks
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validLocalDesc, stateVersion: 1 }), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validRoomDesc, stateVersion: 0 }), hasStorageError("plugin_invalid_binding"));
  assert.throws(() => validateRoomPluginBindingDescriptor({ ...validRoomDesc, owner: "mixed" }), hasStorageError("plugin_invalid_binding"));
  assert.throws(
    () => validateRoomPluginBindingDescriptor(
      {
        ...validRoomDesc,
        channels: [{
          ...validRoomDesc.channels[0]!,
          permissions: { readRoles: ["host"], operationRoles: { undeclared: ["host"] } }
        }, ...validRoomDesc.channels.slice(1)]
      },
      v2RoomPkg.manifest.schemaVersion === 2 ? v2RoomPkg.manifest : undefined
    ),
    hasStorageError("plugin_invalid_binding")
  );
  assert.throws(
    () => validateRoomPluginBindingDescriptor(validRoomDesc, v2ExternalPkg.manifest.schemaVersion === 2 ? v2ExternalPkg.manifest : undefined),
    hasStorageError("plugin_invalid_binding")
  );

  // v1 vs v2 binding boundary
  const v1Binding = fixture.bindings.find(item => item.pluginId === "legacy-welcome")!;
  assert.throws(
    () => validatePersistedRoomPluginBinding({ ...v1Binding, descriptor: validLocalDesc }, v1Pkg),
    hasStorageError("plugin_invalid_binding")
  );
  assert.throws(
    () => validatePersistedRoomPluginBinding({ ...v2RoomBinding, descriptor: undefined }, v2RoomPkg),
    hasStorageError("plugin_invalid_binding")
  );
  assert.throws(
    () => validatePersistedRoomPluginBinding({ ...v2RoomBinding, approvedCapabilities: ["status.set"] }, v2RoomPkg),
    hasStorageError("plugin_invalid_binding")
  );

  // Package transitions & schema threshold
  assert.throws(() => assertValidPackageTransition({ state: "reserved", uploadSettled: false }, { state: "ready" }), hasStorageError("plugin_invalid_transition"));
  assert.throws(() => assertValidPackageTransition({ state: "ready", uploadSettled: true }, { state: "deleted" }), hasStorageError("plugin_invalid_transition"));
  assert.throws(() => assertValidPackageTransition({ state: "deleted", uploadSettled: true }, { state: "ready" }), hasStorageError("plugin_invalid_transition"));
  assert.throws(() => assertValidPackageTransition({ state: "ready", uploadSettled: true }, { uploadSettled: false }), hasStorageError("plugin_invalid_transition"));

  assert.equal(assertValidPluginSchemaThreshold(1, 1), 1);
  assert.equal(assertValidPluginSchemaThreshold(1, 2), 1);
  assert.equal(assertValidPluginSchemaThreshold(2, 2), 2);
  assert.throws(() => assertValidPluginSchemaThreshold(2, 1), /room_plugin_schema_version_invalid/);
  assert.throws(() => assertValidPluginSchemaThreshold(0, 2), /room_plugin_schema_version_invalid/);
  assert.throws(() => assertValidPluginSchemaThreshold(3, 2), /room_plugin_schema_version_invalid/);
});

const invalidChartConfigs: StoredRoomPluginBinding["config"][] = [{}, { symbol: 42 }];

async function assertIndependentReads(repository: RoomPluginRepository, scope: RoomPluginScope) {
  const fixture = await seedMixedLibraryFixture(repository, scope);
  const chart = fixture.byKey.v2PublicChart.record;
  const chartBinding = fixture.bindings.find(item => item.packageId === chart.packageId)!;
  for (const config of [...invalidChartConfigs, { symbol: "BTC\0USD" }]) {
    await assert.rejects(repository.transaction(scope, tx => tx.saveBinding({ ...chartBinding, config })),
      hasStorageError("plugin_invalid_binding"));
  }
  const pkg = fixture.byKey.v2RoomChess.record;
  const binding = fixture.bindings.find(item => item.packageId === pkg.packageId)!;
  const metadata: RoomPluginRoomState = { revision: fixture.revision, deleting: false, deletionId: null, cleanupPackageIds: [] };
  await repository.transaction(scope, async tx => {
    assert.deepEqual(tx.state, metadata);
    const savedChart = await tx.getBinding(chart.pluginId);
    assert.ok(savedChart);
    assert.deepEqual(savedChart.config, { symbol: "BTCUSD" });
    for (const config of invalidChartConfigs) {
      assert.throws(() => validatePersistedRoomPluginBinding({ ...savedChart, config }, chart),
        hasStorageError("plugin_invalid_binding"));
    }
    for (const snapshot of [
      await tx.getPackage(pkg.packageId),
      await tx.findVersion(pkg.pluginId, pkg.version),
      (await tx.listPackages(true)).find(item => item.packageId === pkg.packageId)
    ]) {
      assert.ok(snapshot);
      assert.deepEqual(snapshot, pkg);
      snapshot.state = "deleted";
      Object.assign(snapshot.manifest, { displayName: "Local edit" });
      assert.deepEqual(await tx.getPackage(pkg.packageId), pkg);
    }
    for (const snapshot of [
      await tx.getBinding(pkg.pluginId),
      (await tx.listBindings()).find(item => item.pluginId === pkg.pluginId)
    ]) {
      assert.ok(snapshot?.descriptor);
      assert.deepEqual(snapshot, binding);
      assert.equal(bindingDescriptorSha256(snapshot.descriptor), bindingDescriptorSha256(binding.descriptor!));
      const command = (channel: string, operation: string) => ({ kind: "command" as const, channel, operation });
      assert.equal(allowsPluginChannel(snapshot, ["member"], command("board", "piece.move")), true);
      assert.equal(allowsPluginChannel(snapshot, ["member"], command("board.piece", "move")), false);
      assert.equal(allowsPluginChannel(snapshot, ["host"], command("board", "piece.move")), false);
      assert.equal(allowsPluginChannel(snapshot, ["host"], command("board.piece", "move")), true);
      assert.equal(allowsPluginChannel(snapshot, ["owner"], command(RW_MAX_CHANNEL, RW_MAX_OPERATION)), true);
      Object.assign(snapshot.config, { localEdit: true });
      Object.assign(snapshot.descriptor.channels[0]!, { stateVersion: 999 });
      assert.deepEqual(await tx.getBinding(pkg.pluginId), binding);
    }
    await tx.saveState();
    tx.state.revision++;
    tx.state.cleanupPackageIds.push(pkg.packageId);
  });
  await repository.transaction(scope, async tx => {
    assert.deepEqual(tx.state, metadata);
    assert.deepEqual(await tx.listPackages(true), fixture.packages.map(item => item.record));
    assert.deepEqual(await tx.listBindings(), sortBindings(fixture.bindings));
  }, { readOnly: true });
}

test("Memory validates v2 settings against the package and returns independent snapshots", async () => {
  const scope = { tenantId: "demo-tenant", roomId: "snapshot-room" };
  await assertIndependentReads(createMemoryRoomPlugins(() => scope).repository, scope);
});

test("Memory policy exposes separate plugin schema threshold starting at v1", async () => {
  const storage = new MemoryStorage();
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  await storage.identityProtocol.raise(2);
  assert.equal(await storage.identityProtocol.minimum(), 2);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);

  let floor = 2;
  let pluginThreshold: 1 | 2 = 1;
  const scope: RoomPluginScope = { tenantId: "demo-tenant", roomId: "threshold-room" };
  const adapter = createMemoryRoomPlugins(
    id => (id === scope.roomId ? { tenantId: scope.tenantId } : undefined),
    { minimum: () => floor, pluginSchemaVersion: () => pluginThreshold, check: () => undefined, now: Date.now }
  );
  assert.equal(
    await adapter.repository.transaction(scope, async tx => tx.pluginSchemaVersion, { readOnly: true, access: {} }),
    1
  );
  pluginThreshold = 2;
  assert.equal(
    await adapter.repository.transaction(scope, async tx => tx.pluginSchemaVersion, { readOnly: true, access: {} }),
    2
  );
  floor = 1;
  await assert.rejects(
    adapter.repository.transaction(scope, async tx => tx.pluginSchemaVersion, { readOnly: true, access: {} }),
    /plugin_identity_not_active/
  );
});

test("PostgreSQL catalog and constraints before and after two schema installs preserve old v1 rows and trigger", {
  skip: skipPostgres,
  timeout: 60_000
}, async t => {
  const { pool } = await createIsolatedPostgres(fn => t.after(fn));
  const storage = new PostgresStorage(pool);
  await storage.init();

  const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Pre-Task-4 Room" });
  const scope: RoomPluginScope = { tenantId: room.tenantId, roomId: room.roomId };

  // Simulate an existing pre-Task-4 database before applying the R/W migration.
  await stripTask4Schema(pool);

  const oldV1 = createRoomPluginArtifact(
    {
      schemaVersion: 1,
      sdkApiVersion: 1,
      id: "pre-task4-status",
      version: "1.0.0",
      displayName: "Pre-Task-4 Status",
      requestedCapabilities: ["status.set"],
      configSchema: { label: { type: "string", required: true, minLength: 1, maxLength: 32 } }
    },
    "export function init(ctx) { ctx.setStatus('legacy'); }"
  );
  const oldNullBackend = createRoomPluginArtifact(
    {
      schemaVersion: 1,
      sdkApiVersion: 1,
      id: "pre-task4-null-backend",
      version: "1.0.0",
      displayName: "Pre-Task-4 Null Backend",
      requestedCapabilities: [],
      configSchema: {}
    },
    "export function init() {}"
  );
  const oldPackageId = randomUUID();
  const oldNullPackageId = randomUUID();
  const oldBindingId = randomUUID();
  const oldCreatedAt = "2026-10-01T00:00:00.000Z";

  await pool.query("insert into room_plugin_state(tenant_id, room_id, revision) values($1, $2, 1)", [scope.tenantId, scope.roomId]);
  await pool.query(`
    insert into room_plugin_packages(
      tenant_id, room_id, package_id, plugin_id, version, artifact_sha256, byte_length,
      manifest, storage_key, backend_fingerprint, state, upload_settled, created_at
    ) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,'ready',true,$11)
  `, [
    scope.tenantId, scope.roomId, oldPackageId, "pre-task4-status", "1.0.0", oldV1.artifactSha256, oldV1.byteLength,
    JSON.stringify(oldV1.artifact.manifest), `room-plugins/old/${oldPackageId}.json`, RW_FIXTURE_BACKEND_FINGERPRINT, oldCreatedAt
  ]);
  await pool.query(`
    insert into room_plugin_packages(
      tenant_id, room_id, package_id, plugin_id, version, artifact_sha256, byte_length,
      manifest, storage_key, backend_fingerprint, state, upload_settled, created_at
    ) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,null,'ready',true,$10)
  `, [
    scope.tenantId, scope.roomId, oldNullPackageId, "pre-task4-null-backend", "1.0.0", oldNullBackend.artifactSha256, oldNullBackend.byteLength,
    JSON.stringify(oldNullBackend.artifact.manifest), `room-plugins/old/${oldNullPackageId}.json`, oldCreatedAt
  ]);
  await pool.query(`
    insert into room_plugin_bindings(
      tenant_id, room_id, plugin_id, package_id, version, artifact_sha256, binding_id,
      generation, binding_revision, enabled, approved_capabilities, config
    ) values ($1,$2,$3,$4,$5,$6,$7,1,1,true,$8::jsonb,$9::jsonb)
  `, [
    scope.tenantId, scope.roomId, "pre-task4-status", oldPackageId, "1.0.0", oldV1.artifactSha256, oldBindingId,
    JSON.stringify(["status.set"]), JSON.stringify({ label: "old-row" })
  ]);

  assert.equal(await requiredPluginReader(pool), 1);
  const before = await snapshotCatalog(pool);
  assert.equal(before.columns.some(col => col.table_name === "room_identity_protocol_policy" && col.column_name === "room_plugin_schema_version"), false);
  assert.equal(before.columns.some(col => col.table_name === "room_plugin_bindings" && col.column_name === "descriptor"), false);
  assert.equal(before.constraints.some(con => con.name === "room_plugin_package_manifest_format"), false);
  assert.equal(before.constraints.some(con => con.name === "room_plugin_binding_descriptor_v2"), false);
  assert.equal(before.constraints.some(con => con.name === "identity_protocol_room_plugin_schema_version"), false);
  const triggerBefore = before.triggers.find(tr => tr.table_name === "room_plugin_packages" && tr.name === "room_plugin_package_immutable");
  assert.ok(triggerBefore);

  // First schema install on top of pre-Task-4 schema + existing v1 rows.
  await storage.init();
  const afterFirst = await snapshotCatalog(pool);
  assert.deepEqual(
    afterFirst.columns.find(col => col.table_name === "room_identity_protocol_policy" && col.column_name === "room_plugin_schema_version"),
    { table_name: "room_identity_protocol_policy", column_name: "room_plugin_schema_version", data_type: "integer", not_null: true }
  );
  assert.deepEqual(
    afterFirst.columns.find(col => col.table_name === "room_plugin_bindings" && col.column_name === "descriptor"),
    { table_name: "room_plugin_bindings", column_name: "descriptor", data_type: "jsonb", not_null: false }
  );
  for (const [table, name] of [
    ["room_identity_protocol_policy", "identity_protocol_room_plugin_schema_version"],
    ["room_plugin_packages", "room_plugin_backend_hash"],
    ["room_plugin_packages", "room_plugin_package_manifest_format"],
    ["room_plugin_bindings", "room_plugin_binding_descriptor_v2"]
  ] as const) {
    const found = afterFirst.constraints.find(con => con.table_name === table && con.name === name);
    assert.ok(found, `missing constraint ${table}.${name}`);
    assert.equal(found.contype, "c");
    assert.equal(found.validated, true);
  }
  const triggerAfterFirst = afterFirst.triggers.find(tr => tr.table_name === "room_plugin_packages" && tr.name === "room_plugin_package_immutable");
  assert.deepEqual(triggerAfterFirst, triggerBefore, "room_plugin_package_immutable trigger and function must remain unchanged");
  assert.ok(afterFirst.triggers.find(tr => tr.table_name === "room_identity_protocol_policy" && tr.name === "vrata_identity_room_plugin_schema_monotonic" && tr.enabled === "O"));

  // Existing old v1 rows remain intact with SQL NULL descriptor and exact hashes.
  const rawBinding = (await pool.query("select descriptor from room_plugin_bindings where tenant_id=$1 and room_id=$2 and plugin_id='pre-task4-status'", [scope.tenantId, scope.roomId])).rows[0];
  assert.equal(rawBinding.descriptor, null);
  const readBack = await storage.roomPlugins.readBindings(scope);
  assert.equal(readBack.revision, 1);
  assert.equal(readBack.bindings.length, 1);
  assert.equal(Object.hasOwn(readBack.bindings[0]!, "descriptor"), false);
  assert.equal(readBack.bindings[0]!.artifactSha256, oldV1.artifactSha256);
  assert.deepEqual(readBack.bindings[0]!.config, { label: "old-row" });
  const oldPkg = await storage.roomPlugins.getPackage(scope, oldPackageId);
  assert.equal(oldPkg?.artifactSha256, oldV1.artifactSha256);
  assert.equal(oldPkg?.backendFingerprint, RW_FIXTURE_BACKEND_FINGERPRINT);
  const oldNullPkg = await storage.roomPlugins.getPackage(scope, oldNullPackageId);
  assert.equal(oldNullPkg?.artifactSha256, oldNullBackend.artifactSha256);
  assert.equal(oldNullPkg?.backendFingerprint, null);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);

  // Second schema install is idempotent across catalog, constraints, triggers and data.
  await storage.init();
  const afterSecond = await snapshotCatalog(pool);
  assert.deepEqual(afterSecond, afterFirst);
  assert.deepEqual(await storage.roomPlugins.readBindings(scope), readBack);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
});

async function releaseFixture(t: TestContext, pool: Pool) {
  const database = (await pool.query(`select system_identifier::text || ':' || oid::text as identity
    from pg_control_system(), pg_database where datname=current_database()`)).rows[0].identity;
  const release = { attempt: "12-1", candidate: "b".repeat(40), rollback: "a".repeat(40) };
  const path = "/run/vrata-plugin-activation.json";
  const read = fs.readFile;
  t.mock.method(fs, "readFile", async (...args: Parameters<typeof read>) => {
    if (args[0] === "/proc/self/mountinfo") return `1 2 0:1 /grant ${path} ro - ext4 /dev/test rw`;
    if (args[0] === path) return JSON.stringify({ database, ...release, bootstrap: false, formats: "1,2" });
    return read(...args);
  });
  return (target = pool, overrides = {}) =>
    activateRoomPluginsV2(target, false, database, undefined, { ...release, ...overrides });
}

test("PostgreSQL policy threshold room_plugin_schema_version starts at v1, enforces floor-2 and monotonic guard", {
  skip: skipPostgres,
  timeout: 60_000
}, async t => {
  const { pool } = await createIsolatedPostgres(fn => t.after(fn));
  const storage = new PostgresStorage(pool);
  await storage.init();
  const adapter = createPostgresRoomPluginAdapter(pool);
  const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Policy Room" });
  const scope: RoomPluginScope = { tenantId: room.tenantId, roomId: room.roomId };

  assert.equal(await storage.identityProtocol.minimum(), 1);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  const activate = await releaseFixture(t, pool);
  await assert.rejects(activate(), /room_plugin_activation_requires_identity_v2/);

  await assert.rejects(
    pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 2 where singleton = true"),
    hasPgCode("23514", "identity_protocol_room_plugin_schema_version")
  );
  // BEFORE UPDATE monotonic guard runs before CHECK constraints when lowering 1 -> 0.
  await assert.rejects(
    pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 0 where singleton = true"),
    hasPgCode("23514", undefined, "room_plugin_schema_downgrade_forbidden")
  );
  // CHECK constraint independently rejects 0 (evaluated before PK on INSERT, with no BEFORE INSERT trigger).
  await assert.rejects(
    pool.query("insert into room_identity_protocol_policy (singleton, minimum_protocol, room_plugin_schema_version) values (true, 1, 0)"),
    hasPgCode("23514", "identity_protocol_room_plugin_schema_version")
  );
  await assert.rejects(
    pool.query("update room_identity_protocol_policy set room_plugin_schema_version = null where singleton = true"),
    hasPgCode("23502")
  );
  await assert.rejects(
    pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 3 where singleton = true"),
    hasPgCode("23514", "identity_protocol_room_plugin_schema_version")
  );

  // Raising identity protocol to 2 leaves the separate plugin threshold at v1.
  await storage.identityProtocol.raise(2);
  assert.equal(await storage.identityProtocol.minimum(), 2);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  assert.equal(
    await adapter.repository.transaction(scope, async tx => tx.pluginSchemaVersion, { readOnly: true, access: {} }),
    1
  );

  // At floor 2, threshold 2 is valid, readable by R, monotonic and survives re-init.
  assert.equal(await requiredPluginReader(pool), 1);
  const database = (await pool.query(`select system_identifier::text || ':' || oid::text as identity
    from pg_control_system(), pg_database where datname=current_database()`)).rows[0].identity;
  await assert.rejects(activateRoomPluginsV2(pool, false, "0:0"), /room_plugin_activation_database_mismatch/);
  assert.deepEqual(await activateRoomPluginsV2(pool, true, database), { before: 1, after: 1, raised: false, dryRun: true });
  await assert.rejects(activateRoomPluginsV2(pool, false, database), /release_required/);
  for (const mismatch of [{ attempt: "12-2" }, { candidate: "c".repeat(40) }, { rollback: "d".repeat(40) }]) {
    await assert.rejects(activate(pool, mismatch), /release_mismatch/);
  }
  const results = await Promise.all([activate(), activate()]);
  assert.deepEqual(results.map(r => r.before).sort(), [1, 2]);
  assert.equal(results.filter(r => r.raised).length, 1);
  assert.equal(await requiredPluginReader(pool), 2);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 2);
  assert.equal(
    await adapter.repository.transaction(scope, async tx => tx.pluginSchemaVersion, { readOnly: true, access: {} }),
    2
  );
  await assert.rejects(
    pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 1 where singleton = true"),
    hasPgCode("23514", undefined, "room_plugin_schema_downgrade_forbidden")
  );
  await assert.rejects(
    pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 0 where singleton = true"),
    hasPgCode("23514", undefined, "room_plugin_schema_downgrade_forbidden")
  );
  await assert.rejects(
    pool.query("update room_identity_protocol_policy set room_plugin_schema_version = 3 where singleton = true"),
    hasPgCode("23514", "identity_protocol_room_plugin_schema_version")
  );
  await storage.init();
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 2);
  assert.equal(await requiredPluginReader(pool), 2);
  assert.equal((await pool.query("select count(*)::int as total from room_plugin_packages")).rows[0].total, 0);
});

async function exerciseV2Compensation(repository: RoomPluginRepository, scope: RoomPluginScope,
  block: (blocked: boolean) => Promise<void>) {
  const access = createRoomPluginAccess(repository);
  const author = access.author({ actorType: "administrator", scope });
  const { v2PublicChart, v2RoomChess, v2LocalTrainer, v2ExternalSim, v2HybridApp } = createMixedLibraryFixture(scope).byKey;
  const cases = [v2PublicChart, v2RoomChess, v2LocalTrainer, v2ExternalSim];
  for (const [index, item] of cases.entries()) {
    const f = pluginHttpFixture();
    const put = f.blobs.put;
    f.blobs.put = async (...args) => {
      if (!index) throw new RoomPluginBlobIoError("put", new Error("rejected"));
      await put(...args);
      if (item !== v2ExternalSim) await block(true);
    };
    const service = createRoomPluginHttpPackageService(access, f.deps.getBlobs);
    if (item === v2LocalTrainer || item === v2ExternalSim) {
      if (item === v2ExternalSim) f.blobs.read = async () => Buffer.from("corrupt");
      const remove = f.blobs.delete;
      f.blobs.delete = async () => {
        f.blobs.delete = remove;
        throw new RoomPluginBlobIoError("delete", new Error("temporary"));
      };
      await assert.rejects(service.savePackage(author, item.artifact.bytes, 2), /plugin_operation_pending/);
      const pending = await repository.transaction(scope, async tx => {
        assert.deepEqual(await tx.quota(), { count: 1, bytes: item.artifact.bytes.byteLength, lifetimeCount: index + 1 });
        return tx.findVersion(item.record.pluginId, item.record.version);
      }, { readOnly: true });
      assert.equal(pending?.state, "cleanup-pending");
      assert.ok(pending?.uploadSettled);
      // Recreate the service and its ticket maps, retaining only persisted metadata and bytes.
      const restarted = createRoomPluginAccess(repository);
      const retry = createRoomPluginHttpPackageService(restarted, f.deps.getBlobs);
      const caller = restarted.author({ actorType: "administrator", scope });
      if (item === v2ExternalSim) await block(true);
      await assert.rejects(retry.deletePackage(caller, pending.packageId, 2), /room_blocked/);
      await block(false);
      await assert.rejects(retry.deletePackage(caller, pending.packageId), /plugin_package_not_found/);
      assert.ok(f.objects.has(pending.storageKey));
      await retry.deletePackage(caller, pending.packageId, 2);
    } else {
      await assert.rejects(service.savePackage(author, item.artifact.bytes, 2), index ? /room_blocked/ : /plugin_blob_put_failed/);
      await block(false);
    }
    assert.equal(f.calls.filter(call => call === "delete").length, 1);
    assert.equal(f.objects.size, 0);
    await repository.transaction(scope, async tx => {
      assert.deepEqual(await tx.quota(), { count: 0, bytes: 0, lifetimeCount: index + 1 });
      assert.equal((await tx.findVersion(item.record.pluginId, item.record.version))?.state, "deleted");
    }, { readOnly: true });
  }

  const root = await mkdtemp(join(tmpdir(), "plugin-compensation-"));
  try {
    const blobs = createRoomPluginBlobStorage({ type: "local", provider: "minio-default", root, publicBaseUrl: "" });
    const { artifact, record } = v2HybridApp;
    const service = createRoomPluginHttpPackageService(access, () => ({
      ...blobs,
      async put(target, key, bytes) {
        await blobs.put(target, key, bytes);
        await truncate(join(root, key), ROOM_PLUGIN_LIMITS.artifactBytes + 1);
      },
      async delete() { throw new RoomPluginBlobIoError("delete", new Error("temporary")); }
    }));
    await assert.rejects(service.savePackage(author, artifact.bytes, 2), /plugin_operation_pending/);
    const lifetimeCount = cases.length + 1;
    const pending = await repository.transaction(scope, async tx => {
      assert.deepEqual(await tx.quota(), { count: 1, bytes: artifact.bytes.byteLength, lifetimeCount });
      return tx.findVersion(record.pluginId, record.version);
    }, { readOnly: true });
    assert.equal(pending?.state, "cleanup-pending");
    assert.ok(pending?.uploadSettled);
    const file = join(root, pending.storageKey);
    assert.equal((await stat(file)).size, ROOM_PLUGIN_LIMITS.artifactBytes + 1);
    const restarted = createRoomPluginAccess(repository);
    const retry = createRoomPluginHttpPackageService(restarted, () => blobs);
    await retry.deletePackage(restarted.author({ actorType: "administrator", scope }), pending.packageId, 2);
    await assert.rejects(stat(file), { code: "ENOENT" });
    await repository.transaction(scope, async tx => {
      assert.deepEqual(await tx.quota(), { count: 0, bytes: 0, lifetimeCount });
      assert.equal((await tx.findVersion(record.pluginId, record.version))?.state, "deleted");
    }, { readOnly: true });

    const lost = createMixedLibraryFixture(scope).byKey.v2ReservedSettled;
    const interrupted = createRoomPluginHttpPackageService(access, () => ({
      ...blobs,
      async read() { throw new RoomPluginBlobIoError("read", new Error("temporary")); }
    }));
    await assert.rejects(interrupted.savePackage(author, lost.artifact.bytes, 2), /plugin_blob_read_failed/);
    const reserved = await repository.transaction(scope, tx => tx.findVersion(lost.record.pluginId, lost.record.version),
      { readOnly: true });
    assert.equal(reserved?.state, "reserved");
    assert.ok(reserved?.uploadSettled);
    await rm(join(root, reserved.storageKey));
    const recovered = createRoomPluginAccess(repository);
    const resumed = createRoomPluginHttpPackageService(recovered, () => blobs);
    const caller = recovered.author({ actorType: "administrator", scope });
    await assert.rejects(resumed.savePackage(caller, lost.artifact.bytes, 2), /plugin_blob_read_failed/);
    await repository.transaction(scope, async tx => {
      assert.deepEqual(await tx.quota(), { count: 0, bytes: 0, lifetimeCount: lifetimeCount + 1 });
      assert.equal((await tx.getPackage(reserved.packageId))?.state, "deleted");
    }, { readOnly: true });
  } finally { await rm(root, { recursive: true, force: true }); }
  await exerciseS3Retries(repository, scope, block);
}

test("open 404 bodies cannot block legacy documents or confirm a missing plugin", { timeout: 6000 }, async () => {
  const legacy: string[] = [];
  const closed: Promise<unknown>[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/legacy/document") {
      legacy.push(req.method!);
      return req.method === "GET" ? res.end("old") : res.writeHead(204).end();
    }
    closed.push(once(res, "close"));
    res.writeHead(404).write("<Error><Code>NoSuchKey</Code></Error>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const current = { type: "s3", provider: "minio-default", endpoint: `http://127.0.0.1:${address.port}`,
      bucket: "plugins", region: "test", accessKeyId: "test", secretAccessKey: "test" } as const;
    const stores = { current, legacy: { ...current, bucket: "legacy" } };
    assert.deepEqual(await readDocumentBytes(stores, "document", 3), { bytes: Buffer.from("old"), legacy: true });
    await deleteDocumentBytes(stores, "document");
    assert.deepEqual(legacy, ["GET", "DELETE"]);
    const scope = { tenantId: "test", roomId: randomUUID() };
    const key = createMixedLibraryFixture(scope).byKey.v2CleanupPending.record.storageKey;
    const blobs = createRoomPluginBlobStorage(current);
    await Promise.all([assert.rejects(blobs.read(scope, key), error => error instanceof RoomPluginBlobIoError
      && !isUnrecoverableBlobRead(error)), assert.rejects(blobs.delete(scope, key), RoomPluginBlobIoError)]);
    assert.equal(closed.length, 4);
    await Promise.all(closed);
  } finally { server.closeAllConnections(); server.close(); }
});

async function exerciseS3Retries(repository: RoomPluginRepository, scope: RoomPluginScope,
  block: (blocked: boolean) => Promise<void>) {
  const { legacyWelcome, v2Deleted, v2CleanupPending, v2ReservedUnsettled } = createMixedLibraryFixture(scope).byKey;
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  let putStatus = 200;
  const delayed: Array<() => void> = [];
  let getStatus = 200;
  let deleteStatus = 503;
  let errorBody = "";
  const server = createServer(async (req, res) => {
    const key = req.url!;
    requests.push(req.method!);
    if (key === "/error") return res.writeHead(200).end("<html>Proxy error</html>");
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      if (putStatus !== 200) {
        delayed.push(() => { objects.set(key, Buffer.concat(chunks)); });
        return res.writeHead(putStatus, putStatus === 303 ? { location: "/error" } : {}).end(errorBody);
      }
      objects.set(key, Buffer.concat(chunks));
      return res.writeHead(200).end();
    }
    if (req.method === "DELETE") {
      if (deleteStatus === 204) objects.delete(key);
      return res.writeHead(deleteStatus).end(errorBody);
    }
    if (getStatus === 302) return res.writeHead(302, { location: "/error" }).end();
    const bytes = objects.get(key);
    if (!bytes) return res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
    if (getStatus === 404) return res.writeHead(404).end(errorBody);
    res.writeHead(getStatus).end(getStatus === 206 ? bytes.subarray(0, 10) : bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const blobs = createRoomPluginBlobStorage({ type: "s3", provider: "minio-default",
      endpoint: `http://127.0.0.1:${address.port}`, bucket: "plugins", region: "test",
      accessKeyId: "test", secretAccessKey: "test" });
    const actor = { actorType: "administrator", scope } as const;
    const access = createRoomPluginAccess(repository);
    const service = createRoomPluginHttpPackageService(access, () => ({
      ...blobs, async put(...args) { await blobs.put(...args); await block(true); }
    }));
    const { artifact, record } = v2CleanupPending;
    await assert.rejects(service.savePackage(access.author(actor), artifact.bytes, 2), /plugin_operation_pending/);
    await block(false);
    const pending = await repository.transaction(scope, tx => tx.findVersion(record.pluginId, record.version), { readOnly: true });
    assert.equal(pending?.state, "cleanup-pending");
    const restarted = createRoomPluginAccess(repository);
    const retry = createRoomPluginHttpPackageService(restarted, () => blobs);
    const author = restarted.author(actor);
    deleteStatus = 404;
    const ambiguous = [
      "Proxy error", "<Error><Code>NoSuchBucket</Code></Error>",
      "<Error><Code>NoSuchKey</Code></Error><Error><Code>NoSuchBucket</Code></Error>",
      "<Error><Code>NoSuchKey</Code><Key>other</Key></Error>",
      "<Error><Code>NoSuchKey</Code><BucketName>other</BucketName></Error>",
      "<Error><Code>NoSuchKey</Code><Code>NoSuchBucket</Code></Error>"
    ];
    for (errorBody of ambiguous) {
      await assert.rejects(retry.deletePackage(author, pending.packageId, 2), /plugin_operation_pending/);
      assert.equal(objects.size, 1);
      await repository.transaction(scope, async tx => {
        assert.equal((await tx.getPackage(pending.packageId))?.state, "cleanup-pending");
        assert.equal((await tx.quota()).bytes, artifact.bytes.byteLength);
      }, { readOnly: true });
    }
    deleteStatus = 204;
    await retry.deletePackage(author, pending.packageId, 2);
    assert.equal(objects.size, 0);
    await repository.transaction(scope, async tx => {
      assert.equal((await tx.getPackage(pending.packageId))?.state, "deleted");
      assert.equal((await tx.quota()).bytes, 0);
    }, { readOnly: true });

    deleteStatus = 404;
    errorBody = `<Error><Code>NoSuchKey</Code><Key>${pending.storageKey}</Key><BucketName>plugins</BucketName></Error>`;
    await blobs.delete(scope, pending.storageKey);

    putStatus = 403;
    errorBody = "<Error><Code>RequestTimeTooSkewed</Code></Error>";
    for (const { artifact, record } of [legacyWelcome, v2Deleted]) {
      deleteStatus = 403;
      requests.length = 0;
      const format = record.manifest.schemaVersion;
      await assert.rejects(retry.savePackage(author, artifact.bytes, format), /plugin_operation_pending/);
      assert.deepEqual(requests, ["PUT", "DELETE"]);
      const rejected = await repository.transaction(scope, async tx => {
        assert.equal((await tx.quota()).bytes, artifact.bytes.byteLength);
        return tx.findVersion(record.pluginId, record.version);
      }, { readOnly: true });
      assert.equal(rejected?.state, "cleanup-pending");
      assert.equal(rejected.uploadSettled, true);
      // After clock correction a new service can complete the signed DELETE.
      deleteStatus = 204;
      const recovered = createRoomPluginAccess(repository);
      await createRoomPluginHttpPackageService(recovered, () => blobs)
        .deletePackage(recovered.author(actor), rejected.packageId, format);
      await repository.transaction(scope, async tx => {
        assert.equal((await tx.getPackage(rejected.packageId))?.state, "deleted");
        const quota = await tx.quota();
        assert.equal(quota.count, 0);
        assert.equal(quota.bytes, 0);
      }, { readOnly: true });
    }
    putStatus = 200;
    requests.length = 0;
    const save = () => retry.savePackage(author, v2ReservedUnsettled.artifact.bytes, 2);
    for (getStatus of [206, 302]) {
      await assert.rejects(save(), /plugin_blob_read_failed/);
      assert.equal(objects.size, 1);
    }
    getStatus = 404;
    for (errorBody of ambiguous) await assert.rejects(save(), /plugin_blob_read_failed/);
    getStatus = 200;
    assert.equal((await save()).state, "ready");
    assert.deepEqual(requests, ["PUT", "GET", "GET", ...ambiguous.map(() => "GET"), "GET"]);

    let quotaBytes = v2ReservedUnsettled.artifact.bytes.byteLength;
    errorBody = "<Error><Code>AccessDenied</Code></Error>";
    putStatus = 403;
    await assert.rejects(blobs.put(scope, pending.storageKey, artifact.bytes), /plugin_blob_put_failed/);
    for (errorBody of [
      "<Error><Code>RequestTimeTooSkewed</Code><Key>other</Key></Error>",
      "<Error><Code>RequestTimeTooSkewed</Code><Code>AccessDenied</Code></Error>"
    ]) await assert.rejects(blobs.put(scope, pending.storageKey, artifact.bytes), /plugin_blob_write_unconfirmed/);
    delayed.length = 0;
    for (putStatus of [202, 303, 499, 403]) {
      if (putStatus === 403) errorBody = "Proxy error";
      requests.length = 0;
      const id = `late-put-${putStatus}`;
      const { bytes } = createRoomPluginV2Artifact({
        schemaVersion: 2, sdkApiVersion: 2, id, version: "2.0.0", displayName: id, configSchema: {}
      }, "export function mount() {}");
      const upload = () => retry.savePackage(author, bytes, 2);
      await assert.rejects(upload(), /plugin_operation_pending/);
      const count: number = objects.size;
      const completePut = delayed.shift();
      assert.ok(completePut);
      completePut();
      assert.equal(objects.size, count + 1);
      await assert.rejects(upload(), /plugin_upload_pending/);
      assert.deepEqual(requests, ["PUT"]);
      quotaBytes += bytes.byteLength;
      await repository.transaction(scope, async tx => {
        const late = await tx.findVersion(id, "2.0.0");
        assert.equal(late?.state, "reserved");
        assert.equal(late.uploadSettled, false);
        assert.equal((await tx.quota()).bytes, quotaBytes);
      }, { readOnly: true });
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("Memory releases v2 quota only after confirmed cleanup and retries ambiguous S3 responses", async () => {
  const scope = { tenantId: "demo-tenant", roomId: "compensation" };
  let blocked = false;
  const adapter = createMemoryRoomPlugins(() => scope, {
    minimum: () => 2, pluginSchemaVersion: () => 2, now: Date.now,
    check() { if (blocked) throw new IdentityStorageError("room_blocked"); }
  });
  await exerciseV2Compensation(adapter.repository, scope, async value => { blocked = value; });
});

test("PostgreSQL releases v2 quota only after confirmed cleanup and retries ambiguous S3 responses", {
  skip: skipPostgres, timeout: 60_000
}, async t => {
  const { pool } = await createIsolatedPostgres(fn => t.after(fn));
  const storage = new PostgresStorage(pool);
  await storage.init();
  await storage.identityProtocol.raise(2);
  const activate = await releaseFixture(t, pool);
  await activate();
  const { tenantId, roomId } = await storage.createRoom({
    tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Compensation"
  });
  await exerciseV2Compensation(createPostgresRoomPluginAdapter(pool).repository, { tenantId, roomId }, async blocked => {
    await pool.query("update rooms set disabled_at=case when $3 then now() end where tenant_id=$1 and room_id=$2",
      [tenantId, roomId, blocked]);
  });
});

test("PostgreSQL policy restore fences v2 settlement and compensation before publication", {
  skip: skipPostgres, timeout: 60_000
}, async t => {
  const { pool, schema, connectionHref } = await createIsolatedPostgres(fn => t.after(fn));
  const storage = new PostgresStorage(pool);
  await storage.init();
  await storage.identityProtocol.raise(2);
  const url = new URL(connectionHref);
  const env = { ...process.env, PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)) };
  const dump = execFileSync("pg_dump", ["--table", `${schema}.room_identity_protocol_policy`,
    "--clean", "--no-owner", "--no-privileges"], { env, stdio: "pipe" });
  const restore = () => execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1"], { env, input: dump, stdio: "pipe" });
  const activate = await releaseFixture(t, pool);
  await activate();
  const { tenantId, roomId } = await storage.createRoom({
    tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Policy restore"
  });
  const scope = { tenantId, roomId };
  const access = storage.roomPluginAccess;
  const author = access.author({ actorType: "administrator", scope });
  const { bytes } = createMixedLibraryFixture(scope).byKey.v2RoomChess.artifact;
  const f = pluginHttpFixture();
  const ticket = await author.reservePackage(bytes, f.blobs.backendFingerprint);
  await f.blobs.put(scope, ticket.package.storageKey, bytes);
  restore();
  await assert.rejects(access.continuation.settleUpload(ticket, "acked"), hasStorageError("plugin_invalid_transition"));
  assert.deepEqual(await storage.roomPlugins.listPackages(scope), [ticket.package]);
  await activate();
  assert.equal(await access.continuation.settleUpload(ticket, "acked"), null);

  const read = f.blobs.read;
  const service = createRoomPluginHttpPackageService(access, () => ({
    ...f.blobs,
    async read(target, key) {
      const stored = await read(target, key);
      restore();
      await pool.query("update rooms set disabled_at=now() where tenant_id=$1 and room_id=$2", [tenantId, roomId]);
      return stored;
    }
  }));
  await assert.rejects(service.savePackage(author, bytes, 2), error => {
    assert.ok(error instanceof RoomPluginHttpOperationPending);
    assert.ok(error.cause instanceof IdentityStorageError && error.cause.code === "room_blocked");
    return hasStorageError("plugin_invalid_transition")(error.cleanupCause);
  });
  assert.deepEqual(await storage.roomPlugins.listPackages(scope), [{ ...ticket.package, uploadSettled: true }]);
  assert.ok(f.objects.has(ticket.package.storageKey));
  assert.ok(!f.calls.includes("delete"));
  await pool.query("update rooms set disabled_at=null where tenant_id=$1 and room_id=$2", [tenantId, roomId]);
  await assert.rejects(author.publishPackage(ticket), hasStorageError("plugin_invalid_transition"));
  await activate();
  const retry = createRoomPluginHttpPackageService(access, f.deps.getBlobs);
  assert.equal((await retry.savePackage(author, bytes, 2)).state, "ready");
  assert.equal(f.calls.filter(call => call === "put").length, 1);

  const next = await author.reservePackage(createMixedLibraryFixture(scope).byKey.v2LocalTrainer.artifact.bytes,
    f.blobs.backendFingerprint);
  restore();
  await storage.roomPlugins.beginRoomDeletion(scope);
  const cleanup = await access.continuation.settleUpload(next, "rejected");
  assert.ok(cleanup);
  await access.continuation.confirmDeletion(cleanup);
  assert.equal((await storage.roomPlugins.getPackage(scope, next.package.packageId))?.state, "deleted");
});

test("PostgreSQL bootstrap requires its original installation even after restore into the same database", {
  skip: skipPostgres, timeout: 60_000
}, async t => {
  // The installer checks every user schema, so unrelated fixtures must live in another database.
  const url = new URL(process.env.VRATA_TEST_POSTGRES_URL!);
  const root = new Pool({ connectionString: url.href });
  const name = `bootstrap_${randomUUID().replaceAll("-", "")}`;
  url.pathname = `/${name}`;
  const connectionHref = url.href;
  const pool = new Pool({ connectionString: connectionHref });
  let created = false;
  t.after(async () => {
    try {
      await pool.end();
      if (created) await root.query(`drop database "${name}"`);
    } finally { await root.end(); }
  });
  await root.query(`create database "${name}" template template0`);
  created = true;
  const storage = new PostgresStorage(pool);
  const database = (await pool.query(`select system_identifier::text || ':' || oid::text as identity
    from pg_control_system(), pg_database where datname=current_database()`)).rows[0].identity;
  const command = (...args: string[]) => runCommand([], args);
  const runCommand = (options: string[], args: string[]) => JSON.parse(execFileSync(process.execPath, [
    ...options,
    fileURLToPath(new URL("./activate-v2.js", import.meta.url)), ...args
  ], { env: { ...process.env, POSTGRES_URL: connectionHref, STATE_TOKEN_SECRET: randomUUID() }, encoding: "utf8", stdio: "pipe" }));
  const fresh = ["--activate-fresh-with-identity-v2", "--database", database];
  const candidate = "b".repeat(40);
  const args = [...fresh, "--release", "12-1", candidate];
  const bootstrap = (overrides = {}) => {
    const grant = { bootstrap: true, database, attempt: "12-1", candidate, rollback: null, formats: "1,2", ...overrides };
    // Simulate only the container mount; execute the actual CLI and installation transaction.
    const preload = `
      import fs from "node:fs/promises";
      const read = fs.readFile, path = "/run/vrata-plugin-activation.json";
      fs.readFile = async (file, ...rest) => {
        if (file === "/proc/self/mountinfo") return "1 2 0:1 /grant " + path + " ro - ext4 /dev/test rw";
        if (file === path) return JSON.stringify(${JSON.stringify(grant)});
        return read(file, ...rest);
      };`;
    return runCommand(["--import", "data:text/javascript," + encodeURIComponent(preload)], args);
  };
  assert.throws(() => command(...fresh));
  assert.throws(() => command(...args));
  for (const mismatch of [{ bootstrap: false }, { database: "0:0" }, { attempt: "12-2" },
    { candidate: "a".repeat(40) }, { rollback: candidate }, { formats: "1" }]) {
    assert.throws(() => bootstrap(mismatch));
  }
  assert.equal((await pool.query("select to_regclass('room_identity_protocol_policy') as policy")).rows[0].policy, null);
  const verify = (proof: string) => command("--verify-bootstrap", "--database", database, "--installation", proof);
  await pool.query("create schema restored; create table restored.rooms (id int)");
  assert.throws(bootstrap);
  await pool.query("drop schema restored cascade");
  const { stagingTemplateRooms } = await import(new URL("../../../../tools/seed-staging-template-fixtures.mjs", import.meta.url).href);
  const fixtures = await stagingTemplateRooms();
  await assert.rejects(storage.bootstrapPluginDatabase(database, async client => {
    assert.deepEqual((await client.query("select room_id from rooms where room_id like 'qa-legacy-%'")).rows
      .map(row => row.room_id).sort(), fixtures.map((room: { roomId: string }) => room.roomId).sort());
    throw new Error("abort activation");
  }, fixtures), /abort activation/);
  assert.equal((await pool.query("select to_regclass('rooms') as rooms")).rows[0].rooms, null);
  await storage.init();
  await storage.identityProtocol.raise(2);
  assert.throws(() => command("--confirm-irreversible"));
  const policyFile = async () => (await pool.query(`select tableoid::text || ':' || pg_relation_filenode(tableoid)::text as id
    from room_identity_protocol_policy`)).rows[0].id;
  const original = await policyFile();
  const env = { ...process.env, PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)) };
  const dump = execFileSync("pg_dump", ["--schema", "public", "--clean", "--if-exists", "--no-owner", "--no-privileges"],
    { env, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });
  const { tenantId, roomId } = await storage.createRoom({
    tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Restore"
  });
  // A data-only restore can add a room without replacing any table or adding a single plugin.
  const rooms = execFileSync("pg_dump", ["--schema=public", "--data-only", "--inserts", "--on-conflict-do-nothing"],
    { env, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });
  await pool.query("delete from rooms where room_id=$1", [roomId]);
  assert.equal((await pool.query("select 1 from rooms where room_id=$1", [roomId])).rowCount, 0);
  execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1"], { env, input: rooms, stdio: "pipe" });
  assert.equal((await pool.query("select 1 from rooms where room_id=$1", [roomId])).rowCount, 1);
  assert.equal((await pool.query("select 1 from room_plugin_packages union all select 1 from room_plugin_state union all select 1 from room_plugin_bindings")).rowCount, 0);
  assert.equal(await policyFile(), original);
  assert.throws(bootstrap);
  assert.throws(() => verify(original));
  await assert.rejects(activateRoomPluginsV2(pool, false, database, original), /bootstrap_unconfirmed/);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  const f = pluginHttpFixture();
  const access = storage.roomPluginAccess;
  const legacy = await createRoomPluginHttpPackageService(access, f.deps.getBlobs).savePackage(
    access.author({ actorType: "administrator", scope: { tenantId, roomId } }), f.bytes);
  // Interrupt a clean restore just after recreating public. Neither the old
  // command nor self-supplied release arguments can install a new floor here.
  const cleanDump = execFileSync("pg_dump", ["--schema=public", "--clean", "--if-exists", "--no-owner",
    "--no-privileges", "--inserts", "--on-conflict-do-nothing"], { env, stdio: "pipe", encoding: "utf8" });
  const boundary = "CREATE SCHEMA public;";
  assert.ok(cleanDump.includes(boundary));
  const apply = (input: string) => execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1"], { env, input, stdio: "pipe" });
  apply(cleanDump.slice(0, cleanDump.indexOf(boundary) + boundary.length));
  assert.throws(() => command(...fresh));
  assert.throws(() => command(...args));
  assert.equal((await pool.query("select to_regclass('room_identity_protocol_policy') as policy")).rows[0].policy, null);
  apply(cleanDump);
  const restoredPolicy = await policyFile();
  assert.notEqual(restoredPolicy, original);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  assert.deepEqual(await storage.roomPlugins.listPackages({ tenantId, roomId }), [legacy]);
  const truncate = "truncate room_plugin_bindings, room_plugin_packages, room_plugin_state";
  for (const mode of ["--data-only", "--clean"]) {
    const library = execFileSync("pg_dump", ["--table", "public.room_plugin_*", mode, "--no-owner", "--no-privileges"],
      { env, stdio: "pipe" });
    await pool.query(truncate);
    execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1"], { env, input: library, stdio: "pipe" });
    assert.deepEqual(await storage.roomPlugins.listPackages({ tenantId, roomId }), [legacy]);
    assert.throws(bootstrap);
    assert.equal(await policyFile(), restoredPolicy);
    assert.throws(() => verify(restoredPolicy));
    await assert.rejects(activateRoomPluginsV2(pool, true, database, restoredPolicy), /room_plugin_bootstrap_unconfirmed/);
    assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  }
  const partial = execFileSync("pg_dump", ["--table=public.room_plugin_*", "--section=pre-data", "--section=data",
    "--no-owner", "--no-privileges"], { env, stdio: "pipe" });
  await pool.query(`insert into tenants values ('restored', 'Restored');
    insert into assets (asset_id, tenant_id, kind, url) values ('saved', 'restored', 'image', '/saved')`);
  const assets = execFileSync("pg_dump", ["--table=public.tenants", "--table=public.assets",
    "--no-owner", "--no-privileges"], { env, stdio: "pipe" });
  const role = (await pool.query("select quote_ident(current_user) as name")).rows[0].name;
  await pool.query(`alter schema public rename to ${role}`);
  const roleDump = execFileSync("pg_dump", ["--schema", role, "--no-owner", "--no-privileges"],
    { env, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });
  await pool.query(`alter schema ${role} rename to public`);
  const reset = "drop schema public cascade; create schema public";
  // Restore from a separate session after the emptiness check, before the corresponding DDL.
  async function raceRestore(input: Buffer, ddl: string, expected: RegExp | ReturnType<typeof hasPgCode>) {
    await pool.query(reset);
    const installer = await pool.connect();
    const query = installer.query;
    let restored = false;
    const hook = t.mock.method(installer, "query", (...args: unknown[]) => {
      if (!restored && String(args[0]).includes(ddl)) {
        execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1"], { env, input, stdio: "pipe", timeout: 5000 });
        restored = true;
      }
      return Reflect.apply(query, installer, args);
    });
    installer.release();
    try {
      await assert.rejects(storage.bootstrapPluginDatabase(database, async () => assert.fail("unexpected activation"), fixtures),
        expected);
    } finally { hook.mock.restore(); }
    assert.ok(restored);
    assert.deepEqual((await pool.query(`select to_regclass('rooms') as rooms,
      to_regclass('room_identity_protocol_policy') as policy`)).rows, [{ rooms: null, policy: null }]);
  }
  await raceRestore(partial, "room_plugin_state (", hasPgCode("42P07"));
  assert.deepEqual((await pool.query("select package_id from room_plugin_packages")).rows, [{ package_id: legacy.packageId }]);
  await raceRestore(assets, "tenants (tenant_id text", /room_plugin_bootstrap_not_new/);
  assert.deepEqual((await pool.query(`select tenant_id, asset_id from tenants join assets using (tenant_id)`)).rows,
    [{ tenant_id: "restored", asset_id: "saved" }]);
  assert.equal((await pool.query("select to_regclass('room_plugin_packages') as packages")).rows[0].packages, null);
  await pool.query(reset);
  // CREATE has finished, so catalog SHARE locks succeed. COMMIT between the
  // observer's empty snapshot and activation must still invalidate bootstrap.
  const restore = await pool.connect();
  let committed = false;
  let checks = 0;
  const query = Client.prototype.query;
  const hook = t.mock.method(Client.prototype, "query", function(this: Client, ...args: unknown[]) {
    const result = Reflect.apply(query, this, args);
    if (!String(args[0]).includes("current_schema() = 'public'")) return result;
    if (++checks !== 2) return result;
    return Promise.resolve(result).then(async rows => {
      await restore.query("commit");
      committed = true;
      return rows;
    });
  });
  try {
    await restore.query(`begin; create schema restored; create table restored.room_plugin_packages(package_id text);
      insert into restored.room_plugin_packages values ('legacy')`);
    await assert.rejects(storage.bootstrapPluginDatabase(database, async () => assert.fail("unexpected activation"), fixtures),
      /room_plugin_bootstrap_database_busy/);
    assert.ok(committed);
  } finally {
    hook.mock.restore();
    if (!committed) await restore.query("rollback");
    restore.release();
  }
  assert.deepEqual((await pool.query(`select package_id, to_regclass('public.room_identity_protocol_policy') as policy
    from restored.room_plugin_packages`)).rows, [{ package_id: "legacy", policy: null }]);
  await pool.query("drop schema restored cascade");
  // The default "$user", public path would switch policy tables after the observer's check.
  await assert.rejects(storage.bootstrapPluginDatabase(database, async client => {
    assert.throws(() => execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose"], {
      env, input: roleDump.toString().replace("SET lock_timeout = 0;", "SET lock_timeout = '300ms';"),
      stdio: "pipe", timeout: 5000
    }), (error: { stderr?: Buffer }) => /55P03/.test(String(error.stderr)));
    await assert.rejects(pool.query("set local lock_timeout='300ms'; create table public.restored(id int)"),
      hasPgCode("55P03"));
    assert.equal((await client.query("show search_path")).rows[0].search_path, "public");
    throw new Error("abort after concurrent restore");
  }, fixtures), /abort after concurrent restore/);
  execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1"], { env, input: roleDump, stdio: "pipe" });
  assert.throws(bootstrap);
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  assert.deepEqual(await storage.roomPlugins.listPackages({ tenantId, roomId }), [legacy]);
  await pool.query(`drop schema ${role} cascade`);
  const { installation, raised } = bootstrap();
  assert.equal(raised, true);
  assert.equal(installation, await policyFile());
  assert.equal(await storage.identityProtocol.minimum(), 2);
  assert.ok(await storage.identityProtocol.mediaNamespace());
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 2);
  assert.equal((await pool.query(`select 1 from room_page_settings where room_id like 'qa-legacy-room-pages-model-%'
    and visibility='authenticated'`)).rowCount, 2);
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { once } from "node:events";
    import { startApiServer } from "./apps/api/dist/index.js";
    import { seedStagingTemplateFixtures } from "./tools/seed-staging-template-fixtures.mjs";
    const server = startApiServer(0);
    await once(server, "listening");
    const { rooms } = await seedStagingTemplateFixtures("http://127.0.0.1:" + server.address().port,
      process.env.CONTROL_PLANE_ADMIN_TOKEN, (url, options) => {
        if (options.method === "POST") throw new Error("missing bootstrap room");
        return fetch(url, options);
      });
    process.exit(rooms.length === ${fixtures.length} ? 0 : 1);
  `], { cwd: new URL("../../../../", import.meta.url), stdio: "ignore", timeout: 15000,
    env: { NODE_ENV: "test", POSTGRES_URL: connectionHref, STATE_TOKEN_SECRET: randomUUID(), CONTROL_PLANE_ADMIN_TOKEN: randomUUID() } });
  await storage.init();
  assert.throws(bootstrap);
  assert.deepEqual(verify(installation), { ok: true, before: 2, after: 2, raised: false, dryRun: true });
  // Rewriting the heap preserves the table OID. Even an idempotent retry must verify the proof.
  await pool.query("vacuum full room_identity_protocol_policy");
  assert.equal((await pool.query("select tableoid::text as oid from room_identity_protocol_policy")).rows[0].oid,
    installation.split(":")[0]);
  await assert.rejects(activateRoomPluginsV2(pool, false, database, installation), /bootstrap_installation_mismatch/);
  execFileSync("psql", ["-Xq", "-v", "ON_ERROR_STOP=1"], { env, input: dump, stdio: "pipe" });
  // The same dump arriving before the one-shot installer must never gain a new proof.
  assert.throws(bootstrap);
  await storage.init();
  await assert.rejects(activateRoomPluginsV2(pool, false, database, installation), /bootstrap_installation_mismatch/);
  assert.throws(() => verify(installation));
  assert.throws(() => command("--confirm-irreversible", "--database", database));
  assert.throws(() => command("--confirm-irreversible", "--database", database,
    "--release", "12-1", "b".repeat(40), "a".repeat(40)));
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
});

test("PostgreSQL serializes activation with upload admission and keeps mixed writes across restart", {
  skip: skipPostgres, timeout: 60_000
}, async t => {
  const { pool, connectionHref } = await createIsolatedPostgres(fn => t.after(fn));
  const storage = new PostgresStorage(pool);
  await storage.init();
  await storage.identityProtocol.raise(2);
  const { tenantId, roomId } = await storage.createRoom({
    tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Upload race"
  });
  const scope = { tenantId, roomId };
  const f = pluginHttpFixture();
  const bytes = createMixedLibraryFixture(scope).byKey.v2RoomChess.artifact.bytes;
  const save = (api: PostgresStorage, format: 1 | 2) => {
    const access = api.roomPluginAccess;
    return createRoomPluginHttpPackageService(access, f.deps.getBlobs).savePackage(
      access.author({ actorType: "administrator", scope }), format === 2 ? bytes : f.bytes, format);
  };
  await assert.rejects(save(storage, 2), hasStorageError("plugin_invalid_transition"));
  assert.deepEqual(await storage.roomPlugins.listPackages(scope), []);
  assert.equal(f.objects.size, 0);
  await save(storage, 1);
  // Hold the author admission open. The raising transaction must wait for its shared policy lock.
  const contender = new Pool({ connectionString: connectionHref, statement_timeout: 300, max: 1 });
  const activate = await releaseFixture(t, pool);
  try {
    await createPostgresRoomPluginAdapter(pool).repository.transaction(scope, async tx => {
      assert.equal(tx.pluginSchemaVersion, 1);
      await assert.rejects(activate(contender), hasPgCode("57014"));
    }, { access: { actor: { actorType: "administrator", scope }, author: true } });
  } finally { await contender.end(); }
  assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  const [activation, raced] = await Promise.all([activate(),
    save(storage, 2).catch(error => {
      if (!hasStorageError("plugin_invalid_transition")(error)) throw error;
      return null;
    })]);
  assert.equal(activation.raised, true);
  const ready = raced ?? await save(storage, 2);
  const restarted = new PostgresStorage(pool);
  await restarted.init();
  assert.deepEqual(await activate(), { before: 2, after: 2, dryRun: false, raised: false });
  assert.deepEqual(await save(restarted, 2), ready);
  assert.deepEqual((await restarted.roomPlugins.listPackages(scope)).map(pkg => pkg.manifest.schemaVersion).sort(), [1, 2]);
  assert.equal(f.calls.filter(call => call === "put").length, 2);
});

test("PostgreSQL v1 -> pinned R -> W -> pinned R -> W preserves the full mixed plugin library", {
  skip: skipPostgres, timeout: 300_000
}, async t => {
  const v1 = pathToFileURL(await pluginReaderDist(t, "v1") + "/");
  const reader = pathToFileURL(await pluginReaderDist(t, "R") + "/");
  const legacy: typeof import("../storage.js") = await import(new URL("storage.js", v1).href);
  const R: typeof import("../storage.js") = await import(new URL("storage.js", reader).href);
  const postgresR: typeof import("./postgres.js") = await import(new URL("plugins/postgres.js", reader).href);
  const httpR: typeof import("./http.js") = await import(new URL("plugins/http.js", reader).href);
  const { pool } = await createIsolatedPostgres(fn => t.after(fn));
  const old = new legacy.PostgresStorage(pool);
  await old.init();
  await old.identityProtocol.raise(2);
  const { room, identity } = await old.createPersonalOwnedRoom({
    tenantId: "demo-tenant", templateId: "personal-workspace-basic", displayName: "Owner"
  });
  const scope = { tenantId: room.tenantId, roomId: room.roomId };
  const f = pluginHttpFixture();
  const fixture = createMixedLibraryFixture(scope, { optionalMotion: true });
  const chess = fixture.byKey.v2RoomChess;
  const trainer = fixture.byKey.v2LocalTrainer.record;
  // A local binding reaches the format check even without the shared-channel Accept profile.
  const bytes = createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id: trainer.pluginId,
    version: "1.0.0", displayName: "Legacy trainer", configSchema: {}, requestedCapabilities: [] },
    "export function init() {}").bytes;
  const reserved = (await old.roomPlugins.reservePackage(scope, bytes, RW_FIXTURE_BACKEND_FINGERPRINT)).package;
  f.objects.set(reserved.storageKey, bytes);
  await old.roomPlugins.confirmPackageUpload(scope, reserved.packageId);
  const alternative = await old.roomPlugins.publishPackage(scope, reserved.packageId);
  const input = { packageId: alternative.packageId, version: alternative.version, artifactSha256: alternative.artifactSha256,
    enabled: false, config: {}, approvedCapabilities: [] };
  const original = await old.roomPlugins.putBinding(scope, alternative.pluginId, input, 0);
  assert.equal(await requiredPluginReader(pool), 1);
  const first = new R.PostgresStorage(pool);
  await first.init();
  assert.equal(await first.identityProtocol.roomPluginSchemaVersion(), 1);
  assert.deepEqual(await first.roomPlugins.readBindings(scope), original);
  const writer = new PostgresStorage(pool);
  await writer.init();
  assert.deepEqual(await writer.roomPlugins.readBindings(scope), original);
  const activate = await releaseFixture(t, pool);
  assert.equal((await activate()).raised, true);
  assert.equal(await requiredPluginReader(pool), 2);
  const adapter = createPostgresRoomPluginAdapter(pool);
  // Keep the active library within its package quota while retaining both in-flight upload states.
  const other = await writer.createRoom({ tenantId: scope.tenantId, templateId: "meeting-room-basic", name: "Pending uploads" });
  const pendingScope = { tenantId: other.tenantId, roomId: other.roomId };
  const active = fixture.packages.filter(p => p.record.state !== "reserved");
  const pending = createMixedLibraryFixture(pendingScope).packages.filter(p => p.record.state === "reserved");
  await seedLibraryRecords(adapter.repository, { ...fixture, packages: active });
  await seedLibraryRecords(adapter.repository, { scope: pendingScope, packages: pending, bindings: [], revision: 0 });
  for (const { record, artifact } of [...active, ...pending]) {
    if (record.uploadSettled && record.state !== "deleted") f.objects.set(record.storageKey, artifact.bytes);
  }
  const actor = { actorType: "room-session" as const, proof: identity, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60 };
  function requests(storage: PostgresStorage, handle: typeof handleRoomPluginHttp) {
    return async (method: string, route: string, status: number, body?: unknown) => {
      const result = pluginHttpResponse();
      const data = body instanceof Uint8Array ? body : body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const url = new URL(`https://example.test/api/rooms/${scope.roomId}/plugins/${route}`);
      assert.ok(await handle(pluginHttpRequest(method, undefined, data), result.response, url,
        { storage, resolveActor: async () => actor, getBlobs: f.deps.getBlobs }));
      assert.equal(result.captured.statusCode, status, `${method} ${route}: ${result.captured.statusCode}`);
      return result;
    };
  }
  const write = requests(writer, handleRoomPluginHttp);
  const extra = createRoomPluginV2Artifact({ schemaVersion: 2, sdkApiVersion: 2, id: "rollback-extra",
    version: "2.0.0", displayName: "Unbound", configSchema: {} }, "export function mount() {}");
  const upload = (await write("POST", "packages?schemaVersion=2", 201, extra.bytes)).json().package;
  const expectedObjects = structuredClone(f.objects);
  const packages = async (repo: RoomPluginRepository) => {
    const list = (roomScope: RoomPluginScope) =>
      repo.transaction(roomScope, tx => tx.listPackages(true), { readOnly: true });
    assert.deepEqual(await list(pendingScope), pending.map(p => p.record));
    return list(scope);
  };
  const expectedPackages = await packages(adapter.repository);
  assert.equal(expectedPackages.length, active.length + 2);
  for (const { record } of active) {
    assert.deepEqual(expectedPackages.find(p => p.packageId === record.packageId), record);
  }
  const expectedBindings = await writer.roomPlugins.readBindings(scope);
  assert.deepEqual(new Set(expectedBindings.bindings), new Set(fixture.bindings));
  // R sees the package-wide stream grant; W restores the missing channel's fallback.
  const simId = fixture.byKey.v2ExternalSim.record.packageId;
  assert.deepEqual(expectedBindings.bindings.find(b => b.packageId === simId)?.descriptor?.fallbackModes, ["static"]);
  const expectedR = {
    ...expectedBindings,
    bindings: expectedBindings.bindings.map(b => b.packageId === simId && b.descriptor
      ? { ...b, descriptor: { ...b.descriptor, fallbackModes: [] } } : b)
  };
  const legacyPackage = fixture.byKey.legacyWelcome.record;
  async function checkLegacy(call: ReturnType<typeof requests>, revision = fixture.revision) {
    const library = (await call("GET", "packages", 200)).json();
    assert.equal(library.revision, revision);
    assert.deepEqual(library.packages.map((p: { packageId: string }) => p.packageId).sort(),
      [alternative.packageId, legacyPackage.packageId, fixture.byKey.legacyNullBackend.record.packageId].sort());
    assert.deepEqual(library.bindings.map((b: { packageId: string }) => b.packageId), [legacyPackage.packageId]);
    const runtime = (await call("GET", "runtime", 200)).json();
    assert.equal(runtime.revision, revision);
    assert.equal(runtime.bindings.length, 1);
    assert.equal(runtime.bindings[0].packageId, legacyPackage.packageId);
    const content = await call("GET", `packages/${legacyPackage.packageId}/content`, 200);
    assert.deepEqual(content.captured.bytes, Buffer.from(fixture.byKey.legacyWelcome.artifact.bytes));
    await call("GET", `packages/${chess.record.packageId}/content`, 403);
    const route = `bindings/${alternative.pluginId}`;
    const cas = { expectedRevision: revision };
    assert.equal((await call("PUT", route, 400, { ...cas, ...input })).json().error, "plugin_invalid_binding");
    assert.equal((await call("DELETE", route, 400, cas)).json().error, "plugin_invalid_binding");
    assert.equal((await call("DELETE", `bindings/${chess.record.pluginId}`, 400, cas)).json().error, "plugin_invalid_binding");
    await call("DELETE", `packages/${upload.packageId}`, 404);
  }
  await checkLegacy(write);
  const rollback = new R.PostgresStorage(pool);
  await rollback.init();
  assert.equal(await rollback.identityProtocol.roomPluginSchemaVersion(), 2);
  const repoR = postgresR.createPostgresRoomPluginAdapter(pool).repository;
  assert.deepEqual(await packages(repoR), expectedPackages);
  assert.deepEqual(await rollback.roomPlugins.readBindings(scope), expectedR);
  const read = requests(rollback, httpR.handleRoomPluginHttp);
  await checkLegacy(read);
  const metadata = (await read("GET", "packages?schemaVersion=2", 200)).json();
  const expectedMetadata = roomPluginLibraryHttpDto({
    ...expectedR, packages: expectedPackages.filter(p => p.state !== "deleted")
  }, 2);
  assert.deepEqual(metadata.bindings, expectedMetadata.bindings);
  assert.deepEqual(metadata.packages, expectedMetadata.packages);
  const snapshot = (await read("GET", "runtime?schemaVersion=2", 200)).json();
  const hidden = snapshot.bindings.find((b: { packageId: string }) => b.packageId === chess.record.packageId);
  assert.equal(hidden.available, false);
  assert.ok(!("contentUrl" in hidden));
  await read("POST", "packages?schemaVersion=2", 400, extra.bytes);
  await read("DELETE", `packages/${upload.packageId}?schemaVersion=2`, 400);
  const unbind = `bindings/${trainer.pluginId}?schemaVersion=2`;
  await read("DELETE", unbind, 400, { expectedRevision: fixture.revision });
  assert.deepEqual(await packages(repoR), expectedPackages);
  assert.deepEqual(await rollback.roomPlugins.readBindings(scope), expectedR);
  const updated = await read("PUT", `bindings/${legacyPackage.pluginId}`, 200, {
    expectedRevision: fixture.revision, packageId: legacyPackage.packageId, version: legacyPackage.version,
    artifactSha256: legacyPackage.artifactSha256, enabled: true, approvedCapabilities: ["status.set"],
    config: { greeting: "Edited during rollback" }
  });
  assert.equal(updated.json().revision, fixture.revision + 1);
  const afterEdit = await rollback.roomPlugins.readBindings(scope);
  assert.deepEqual(afterEdit.bindings.filter(b => b.descriptor), expectedR.bindings.filter(b => b.descriptor));
  const edited = afterEdit.bindings.find(b => b.packageId === legacyPackage.packageId);
  assert.ok(edited);
  assert.deepEqual(edited.config, { greeting: "Edited during rollback" });
  const expectedRestart = {
    revision: fixture.revision + 1,
    bindings: expectedBindings.bindings.map(b => b.packageId === legacyPackage.packageId ? edited : b)
  };
  const restarted = new PostgresStorage(pool);
  await restarted.init();
  assert.equal(await requiredPluginReader(pool), 2);
  assert.deepEqual(await packages(createPostgresRoomPluginAdapter(pool).repository), expectedPackages);
  assert.deepEqual(await restarted.roomPlugins.readBindings(scope), expectedRestart);
  assert.deepEqual(f.objects, expectedObjects);
  const resume = requests(restarted, handleRoomPluginHttp);
  await checkLegacy(resume, fixture.revision + 1);
  assert.equal((await resume("POST", "packages?schemaVersion=2", 201, extra.bytes)).json().package.packageId, upload.packageId);
  await resume("DELETE", unbind, 200, { expectedRevision: afterEdit.revision });
  assert.deepEqual(await restarted.roomPlugins.readBindings(scope), {
    revision: afterEdit.revision + 1,
    bindings: expectedRestart.bindings.filter(b => b.packageId !== trainer.packageId)
  });
});

test("PostgreSQL lock timeout rolls back schema installation and runtime plugin transactions atomically", {
  skip: skipPostgres,
  timeout: 60_000
}, async t => {
  const { pool, connectionHref } = await createIsolatedPostgres(fn => t.after(fn));
  const storage = new PostgresStorage(pool);
  await storage.init();

  await t.test("schema install rolls back both policy and plugin DDL on lock timeout and releases init advisory lock", async () => {
    await stripTask4Schema(pool);
    const before = await snapshotCatalog(pool);

    const blocker = await pool.connect();
    const timedPool = new Pool({ connectionString: connectionHref, lock_timeout: 150, max: 1 });
    try {
      await blocker.query("begin");
      await blocker.query("lock table room_plugin_bindings in access share mode");
      await assert.rejects(new PostgresStorage(timedPool).init(), hasPgCode("55P03"));
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
      await timedPool.end();
    }

    // Nothing from installRoomIdentitySchema or installRoomPluginSchema leaked past ROLLBACK.
    const afterFailed = await snapshotCatalog(pool);
    assert.deepEqual(afterFailed, before);

    // Init advisory lock was released in finally.
    const probe = await pool.connect();
    try {
      const lockResult = await probe.query<{ acquired: boolean }>(
        "select pg_try_advisory_lock(hashtextextended('vrata:postgres-storage-init:v1', 0)) as acquired"
      );
      assert.equal(lockResult.rows[0]?.acquired, true);
      await probe.query("select pg_advisory_unlock(hashtextextended('vrata:postgres-storage-init:v1', 0))");
    } finally {
      probe.release();
    }

    // Subsequent clean install succeeds.
    await storage.init();
    assert.equal(await storage.identityProtocol.roomPluginSchemaVersion(), 1);
  });

  await t.test("runtime plugin transaction respects rooms -> policy lock order and rolls back on lock timeout", async () => {
    await storage.identityProtocol.raise(2);
    const adapter = createPostgresRoomPluginAdapter(pool);
    const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Lock Timeout Room" });
    const scope: RoomPluginScope = { tenantId: room.tenantId, roomId: room.roomId };

    // Case 1: contention on parent rooms row.
    const roomBlocker = await pool.connect();
    try {
      await roomBlocker.query("begin");
      await roomBlocker.query("select 1 from rooms where tenant_id=$1 and room_id=$2 for update", [scope.tenantId, scope.roomId]);
      await assert.rejects(
        adapter.repository.transaction(scope, async tx => {
          tx.state.revision = 9;
          await tx.saveState();
        }, { lockTimeoutMs: 100 }),
        hasPgCode("55P03")
      );
    } finally {
      await roomBlocker.query("rollback").catch(() => undefined);
      roomBlocker.release();
    }
    assert.equal(await adapter.repository.readRevision!(scope), 0);

    // Case 2: rooms acquired, then contention on room_identity_protocol_policy FOR SHARE.
    const policyBlocker = await pool.connect();
    try {
      await policyBlocker.query("begin");
      await policyBlocker.query("lock table room_identity_protocol_policy in exclusive mode");
      await assert.rejects(
        adapter.repository.transaction(scope, async tx => {
          tx.state.revision = 5;
          await tx.saveState();
        }, { access: {}, lockTimeoutMs: 100 }),
        hasPgCode("55P03")
      );
    } finally {
      await policyBlocker.query("rollback").catch(() => undefined);
      policyBlocker.release();
    }
    assert.equal(await adapter.repository.readRevision!(scope), 0);
    assert.equal((await pool.query("select count(*)::int as c from room_plugin_state where tenant_id=$1 and room_id=$2", [scope.tenantId, scope.roomId])).rows[0].c, 0);
  });
});

// These cases mutate only their own rooms. Install the full schema and template
// catalog once; migration, lock and protocol-changing tests retain separate schemas.
describe("PostgreSQL mixed libraries", { skip: skipPostgres, concurrency: false }, () => {
  let pool: Pool;
  let storage: PostgresStorage;
  let cleanup: (() => Promise<void>) | undefined;
  const options = { timeout: 60_000 };
  before(async () => {
    const isolated = await createIsolatedPostgres(fn => { cleanup = fn; });
    pool = isolated.pool;
    storage = new PostgresStorage(pool);
    await storage.init();
  }, options);
  after(async () => { await cleanup?.(); }, options);

  test("PostgreSQL preserves hashes, enforces DB CHECK constraints and trigger immutability on mixed R-fixture",
    options, () => checkMixedConstraints(pool, storage));
  test("PostgreSQL returns independent snapshots and rejects invalid v2 settings and descriptors on both reads",
    options, () => checkMixedSnapshots(pool, storage));
  test("PostgreSQL cleans up dependent mixed v1/v2 data safely while preserving hashes through tombstones and isolating other rooms",
    options, () => checkMixedCleanup(pool, storage));
});

async function checkMixedConstraints(pool: Pool, storage: PostgresStorage) {
  const adapter = createPostgresRoomPluginAdapter(pool);
  const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Mixed Constraint Room" });
  const scope: RoomPluginScope = { tenantId: room.tenantId, roomId: room.roomId };
  const fixture = await seedMixedLibraryFixture(adapter.repository, scope);

  // Every seeded package keeps its exact artifact hash, manifest and null/non-null backend_fingerprint.
  const allPackages = await adapter.repository.transaction(scope, tx => tx.listPackages(true), { readOnly: true });
  assert.deepEqual(allPackages, fixture.packages.map(item => item.record));

  // Existing trigger room_plugin_package_immutable keeps hashes and manifests immutable for v2 rows too.
  const v2RoomPkg = fixture.byKey.v2RoomChess.record;
  await assert.rejects(
    pool.query("update room_plugin_packages set artifact_sha256=$1 where tenant_id=$2 and room_id=$3 and package_id=$4", [
      "9".repeat(64), scope.tenantId, scope.roomId, v2RoomPkg.packageId
    ]),
    hasPgCode("23514", undefined, "plugin_package_immutable")
  );
  await assert.rejects(
    pool.query("update room_plugin_packages set manifest=manifest || '{\"displayName\":\"Tampered\"}'::jsonb where tenant_id=$1 and room_id=$2 and package_id=$3", [
      scope.tenantId, scope.roomId, v2RoomPkg.packageId
    ]),
    hasPgCode("23514", undefined, "plugin_package_immutable")
  );
  await assert.rejects(
    pool.query("update room_plugin_packages set state='ready' where tenant_id=$1 and room_id=$2 and package_id=$3", [
      scope.tenantId, scope.roomId, fixture.byKey.v2Deleted.record.packageId
    ]),
    hasPgCode("23514", undefined, "plugin_invalid_transition")
  );
  assert.equal((await storage.roomPlugins.getPackage(scope, v2RoomPkg.packageId))?.artifactSha256, v2RoomPkg.artifactSha256);

  // DB CHECK room_plugin_package_manifest_format blocks secrets, embedded source, bad versions and mismatches even on direct SQL.
  const invalidManifestCases: Array<{ version: string; manifest: unknown }> = [
    { version: "9.0.0", manifest: { ...v2RoomPkg.manifest, version: "9.0.0", secret: "leaked" } },
    { version: "9.0.1", manifest: { ...v2RoomPkg.manifest, version: "9.0.1", client: "export function mount() {}" } },
    { version: "9.0.2", manifest: { ...v2RoomPkg.manifest, version: "9.0.2", room: "export function decide() {}" } },
    { version: "9.0.3", manifest: { ...v2RoomPkg.manifest, version: "9.0.3", schemaVersion: 3 } },
    { version: "9.0.4", manifest: { ...v2RoomPkg.manifest, version: "9.0.4", id: "mismatched-plugin-id" } },
    { version: "9.0.5", manifest: { ...v2RoomPkg.manifest, version: "9.9.9" } },
    { version: "9.0.6", manifest: { ...v2RoomPkg.manifest, version: "9.0.6", roomSha256: v2RoomPkg.manifest.schemaVersion === 2 ? v2RoomPkg.manifest.clientSha256 : "1".repeat(64) } },
    { version: "9.0.7", manifest: { ...v2RoomPkg.manifest, version: "9.0.7", channels: [] } },
    { version: "9.0.8", manifest: { ...v2RoomPkg.manifest, version: "9.0.8", capabilities: {} } }
  ];
  for (const testCase of invalidManifestCases) {
    const pkgId = randomUUID();
    await assert.rejects(
      pool.query(`
        insert into room_plugin_packages(
          tenant_id, room_id, package_id, plugin_id, version, artifact_sha256, byte_length,
          manifest, storage_key, backend_fingerprint, state, upload_settled, created_at
        ) values ($1,$2,$3,$4,$5,$6,64,$7::jsonb,$8,$9,'reserved',false,now())
      `, [
        scope.tenantId, scope.roomId, pkgId, v2RoomPkg.pluginId, testCase.version,
        "1".repeat(64), JSON.stringify(testCase.manifest), `room-plugins/bad/${pkgId}.json`, RW_FIXTURE_BACKEND_FINGERPRINT
      ]),
      hasPgCode("23514", "room_plugin_package_manifest_format")
    );
  }

  // DB CHECK room_plugin_binding_descriptor_v2 blocks JSON null, empty objects (NULL check bypass), secret keys,
  // non-empty v1 capabilities on v2 rows, and invalid owner/stateVersion/channels combinations.
  const v2LocalBinding = fixture.bindings.find(item => item.pluginId === "v2-local-trainer")!;
  const validDesc = v2LocalBinding.descriptor!;
  const invalidDescriptors: Array<{ approvedCapabilities?: string[]; descriptor: unknown }> = [
    { descriptor: null }, // JSONB 'null'::jsonb, NOT SQL NULL
    { descriptor: {} },
    { descriptor: { ...validDesc, descriptorVersion: 1 } },
    { descriptor: { ...validDesc, secret: "forbidden" } },
    { approvedCapabilities: ["status.set"], descriptor: validDesc },
    { descriptor: { ...validDesc, owner: "client", stateVersion: 1 } },
    { descriptor: { ...validDesc, owner: "room", stateVersion: 0, channels: [] } },
    { descriptor: { ...validDesc, owner: "room", stateVersion: 1, channels: [] } },
    { descriptor: { ...validDesc, owner: "client", stateVersion: "0" } },
    { descriptor: { ...validDesc, owner: "client", stateVersion: 1.5 } },
    { descriptor: { ...validDesc, scene: { version: "" } } },
    { descriptor: { ...validDesc, scene: 123 } }
  ];
  for (const testCase of invalidDescriptors) {
    await assert.rejects(
      pool.query(
        "update room_plugin_bindings set approved_capabilities=$1::jsonb, descriptor=$2::jsonb where tenant_id=$3 and room_id=$4 and plugin_id=$5",
        [
          JSON.stringify(testCase.approvedCapabilities ?? []),
          JSON.stringify(testCase.descriptor),
          scope.tenantId,
          scope.roomId,
          v2LocalBinding.pluginId
        ]
      ),
      hasPgCode("23514", "room_plugin_binding_descriptor_v2")
    );
  }

  // Strict v1 storage API rejects v2 uploads and v2 bindings, while still mutating v1 bindings cleanly in the mixed room.
  await assert.rejects(
    storage.roomPlugins.reservePackage(scope, fixture.byKey.v2LocalTrainer.artifact.bytes, RW_FIXTURE_BACKEND_FINGERPRINT),
    RoomPluginValidationError
  );
  await assert.rejects(
    storage.roomPlugins.putBinding(
      scope,
      v2LocalBinding.pluginId,
      {
        packageId: v2LocalBinding.packageId,
        version: v2LocalBinding.version,
        artifactSha256: v2LocalBinding.artifactSha256,
        enabled: false,
        config: { difficulty: "basic" },
        approvedCapabilities: []
      },
      fixture.revision
    ),
    hasStorageError("plugin_invalid_binding")
  );
  const v1Pkg = fixture.byKey.legacyWelcome.record;
  const updated = await storage.roomPlugins.putBinding(
    scope,
    v1Pkg.pluginId,
    {
      packageId: v1Pkg.packageId,
      version: v1Pkg.version,
      artifactSha256: v1Pkg.artifactSha256,
      enabled: true,
      config: { greeting: "Updated v1 inside mixed room" },
      approvedCapabilities: ["status.set"]
    },
    fixture.revision
  );
  assert.equal(updated.revision, fixture.revision + 1);
  const updatedV1 = updated.bindings.find(item => item.pluginId === v1Pkg.pluginId)!;
  assert.equal(Object.hasOwn(updatedV1, "descriptor"), false);
  assert.deepEqual(updatedV1.config, { greeting: "Updated v1 inside mixed room" });
  const survivingV2 = updated.bindings.find(item => item.pluginId === v2LocalBinding.pluginId)!;
  assert.deepEqual(survivingV2.descriptor, validDesc);
  const legacy = roomPluginLibraryHttpDto({ ...updated, packages: allPackages.filter(pkg => pkg.state !== "deleted") });
  assert.equal(legacy.revision, updated.revision);
  assert.deepEqual(legacy.bindings.map(binding => binding.packageId), [v1Pkg.packageId]);
  assert.deepEqual(legacy.bindings[0]!.config, updatedV1.config);
  assert.ok(legacy.packages.every(pkg => pkg.manifest.schemaVersion === 1));
}

async function checkMixedSnapshots(pool: Pool, storage: PostgresStorage) {
  const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Snapshot Room" });
  const scope = { tenantId: room.tenantId, roomId: room.roomId };
  const { repository } = createPostgresRoomPluginAdapter(pool);
  await assertIndependentReads(repository, scope);
  const { bindings } = await storage.roomPlugins.readBindings(scope);
  const chart = bindings.find(item => item.pluginId === "v2-public-chart")!;
  const setChartConfig = async (config: StoredRoomPluginBinding["config"]) => {
    const result = await pool.query(`update room_plugin_bindings set config=$1::jsonb
      where tenant_id=$2 and room_id=$3 and plugin_id=$4`, [JSON.stringify(config), scope.tenantId, scope.roomId, chart.pluginId]);
    assert.equal(result.rowCount, 1);
  };
  for (const config of invalidChartConfigs) {
    await setChartConfig(config);
    await assert.rejects(repository.transaction(scope, tx => tx.getBinding(chart.pluginId), { readOnly: true }),
      hasStorageError("plugin_invalid_binding"));
    await assert.rejects(storage.roomPlugins.readBindings(scope), hasStorageError("plugin_invalid_binding"));
  }
  await setChartConfig(chart.config);
  assert.deepEqual((await storage.roomPlugins.readBindings(scope)).bindings, bindings);
  const target = bindings.find(item => item.pluginId === "v2-room-chess")!;
  const other = bindings.find(item => item.pluginId === "v2-external-sim")!;
  assert.ok(other.descriptor);
  for (const descriptor of [JSON.stringify(other.descriptor), null]) {
    const result = await pool.query(`update room_plugin_bindings set descriptor=$1::jsonb
      where tenant_id=$2 and room_id=$3 and plugin_id=$4`, [descriptor, scope.tenantId, scope.roomId, target.pluginId]);
    assert.equal(result.rowCount, 1);
    await assert.rejects(
      repository.transaction(scope, tx => tx.getBinding(target.pluginId), { readOnly: true }),
      hasStorageError("plugin_invalid_binding")
    );
    await assert.rejects(storage.roomPlugins.readBindings(scope), hasStorageError("plugin_invalid_binding"));
  }
}

async function checkMixedCleanup(pool: Pool, storage: PostgresStorage) {
  const adapter = createPostgresRoomPluginAdapter(pool);

  const targetRoom = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Target Cleanup Room" });
  const neighborRoom = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Neighbor Intact Room" });
  const targetScope: RoomPluginScope = { tenantId: targetRoom.tenantId, roomId: targetRoom.roomId };
  const neighborScope: RoomPluginScope = { tenantId: neighborRoom.tenantId, roomId: neighborRoom.roomId };

  const targetFixture = await seedMixedLibraryFixture(adapter.repository, targetScope);
  const neighborFixture = await seedMixedLibraryFixture(adapter.repository, neighborScope);

  // Active packages and bindings block room deletion and premature package deletion.
  await assert.rejects(storage.deleteRoom(targetScope.roomId), hasStorageError("room_plugin_cleanup_pending"));
  await assert.rejects(
    storage.deleteRoom(targetScope.roomId, { tenantId: targetScope.tenantId, deletionId: randomUUID() }),
    hasStorageError("room_plugin_cleanup_pending")
  );
  await assert.rejects(
    storage.roomPlugins.beginPackageDeletion(targetScope, targetFixture.byKey.v2RoomChess.record.packageId),
    hasStorageError("plugin_package_bound")
  );
  await assert.rejects(
    storage.roomPlugins.beginPackageDeletion(targetScope, targetFixture.byKey.v2ReservedUnsettled.record.packageId),
    hasStorageError("plugin_upload_pending")
  );

  // Room deletion removes all v1/v2 bindings, moves ready & settled reservations to cleanup-pending, and leaves unsettled reservation intact.
  const intent = await storage.roomPlugins.beginRoomDeletion(targetScope);
  assert.equal(intent.packages.length, 10);
  const afterBeginBindings = await storage.roomPlugins.readBindings(targetScope);
  assert.deepEqual(afterBeginBindings.bindings, []);
  assert.equal(afterBeginBindings.revision, targetFixture.revision + 1);

  const unsettledId = targetFixture.byKey.v2ReservedUnsettled.record.packageId;
  const settledId = targetFixture.byKey.v2ReservedSettled.record.packageId;
  assert.equal(intent.packages.find(pkg => pkg.packageId === unsettledId)?.state, "reserved");
  assert.equal(intent.packages.find(pkg => pkg.packageId === settledId)?.state, "cleanup-pending");
  await assert.rejects(
    storage.deleteRoom(targetScope.roomId, { tenantId: targetScope.tenantId, deletionId: intent.deletionId }),
    hasStorageError("room_plugin_cleanup_pending")
  );

  // Settle the unsettled v2 upload and confirm deletion of every active package while verifying hashes remain intact on tombstones.
  await storage.roomPlugins.failPackageUpload(targetScope, unsettledId);
  for (const pkg of intent.packages) {
    await storage.roomPlugins.confirmPackageDeletion(targetScope, pkg.packageId);
    const tombstone = await storage.roomPlugins.getPackage(targetScope, pkg.packageId);
    assert.equal(tombstone?.state, "deleted");
    assert.equal(tombstone?.artifactSha256, pkg.artifactSha256);
    assert.deepEqual(tombstone?.manifest, pkg.manifest);
  }

  // Final room deletion removes room, plugin state, packages and bindings completely.
  assert.equal(await storage.deleteRoom(targetScope.roomId, { tenantId: targetScope.tenantId, deletionId: intent.deletionId }), true);
  for (const table of ["rooms", "room_plugin_state", "room_plugin_packages", "room_plugin_bindings"]) {
    const count = (await pool.query<{ c: number }>(`select count(*)::int as c from ${table} where tenant_id=$1 and room_id=$2`, [targetScope.tenantId, targetScope.roomId])).rows[0].c;
    assert.equal(count, 0, `${table} must have zero rows after room cleanup`);
  }

  // Neighbor room's mixed v1/v2 library is untouched.
  const neighborPackages = await adapter.repository.transaction(neighborScope, tx => tx.listPackages(true), { readOnly: true });
  assert.deepEqual(neighborPackages, neighborFixture.packages.map(item => item.record));
  const neighborBindings = await storage.roomPlugins.readBindings(neighborScope);
  assert.deepEqual(neighborBindings, { revision: neighborFixture.revision, bindings: sortBindings(neighborFixture.bindings) });
}

test("Unknown, missing and nonnumeric package formats override known versions in the rollback probe", {
  skip: skipPostgres
}, async t => {
  const { pool } = await createIsolatedPostgres(fn => t.after(fn));
  await new PostgresStorage(pool).init();
  const guard = new URL("../../../../tools/identity-rollback-guard.mjs", import.meta.url).href;
  const { ROOM_PLUGIN_READER_SQL }: { ROOM_PLUGIN_READER_SQL: string } = await import(guard);
  for (const manifest of [{}, { schemaVersion: null }, { schemaVersion: "2" }, { schemaVersion: 3 }]) {
    const result = await pool.query(`with room_plugin_packages(manifest) as (
      values ('{"schemaVersion":2}'::jsonb), ($1::jsonb)
    ) ${ROOM_PLUGIN_READER_SQL}`, [JSON.stringify(manifest)]);
    assert.equal(result.rows[0].required_reader, 3);
  }
});

test("PostgreSQL and Memory adapters match identically on the full mixed R-fixture, errors and cleanup", {
  skip: skipPostgres,
  timeout: 60_000
}, async t => {
  const { pool } = await createIsolatedPostgres(fn => t.after(fn));
  const pgStorage = new PostgresStorage(pool);
  await pgStorage.init();
  await pgStorage.identityProtocol.raise(2);

  const room = await pgStorage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Parity Room" });
  const scope: RoomPluginScope = { tenantId: room.tenantId, roomId: room.roomId };
  let memExists = true;
  const pgAdapter = createPostgresRoomPluginAdapter(pool);
  const memAdapter = createMemoryRoomPlugins(
    id => (memExists && id === scope.roomId ? { tenantId: scope.tenantId } : undefined),
    { minimum: () => 2, pluginSchemaVersion: () => 1, check: () => undefined, now: Date.now }
  );

  const fixture = await seedMixedLibraryFixture(pgAdapter.repository, scope);
  await seedMixedLibraryFixture(memAdapter.repository, scope);
  assert.equal(await requiredPluginReader(pool), 2);
  for (const { record } of fixture.packages) {
    assert.equal(await requiredPluginReader(pool, record.packageId), record.manifest.schemaVersion, record.state);
  }

  // Full read parity: active packages, full package history, individual lookups, quota, bindings, revision and policy threshold.
  assert.deepEqual(
    await pgAdapter.storage.listPackages(scope),
    await memAdapter.storage.listPackages(scope)
  );
  assert.deepEqual(
    await pgAdapter.repository.transaction(scope, tx => tx.listPackages(true), { readOnly: true }),
    await memAdapter.repository.transaction(scope, tx => tx.listPackages(true), { readOnly: true })
  );
  for (const { record } of fixture.packages) {
    assert.deepEqual(
      await pgAdapter.storage.getPackage(scope, record.packageId),
      await memAdapter.storage.getPackage(scope, record.packageId)
    );
  }
  assert.deepEqual(
    await pgAdapter.repository.transaction(scope, tx => tx.quota(), { readOnly: true }),
    await memAdapter.repository.transaction(scope, tx => tx.quota(), { readOnly: true })
  );
  assert.deepEqual(
    await pgAdapter.storage.readBindings(scope),
    await memAdapter.storage.readBindings(scope)
  );
  assert.equal(
    await pgAdapter.storage.readRevision(scope),
    await memAdapter.storage.readRevision(scope)
  );
  assert.equal(
    await pgAdapter.repository.transaction(scope, async tx => tx.pluginSchemaVersion, { readOnly: true, access: {} }),
    await memAdapter.repository.transaction(scope, async tx => tx.pluginSchemaVersion, { readOnly: true, access: {} })
  );

  // Error parity on invalid package insert, invalid transition, missing package and invalid v2 binding.
  const duplicatePkg = fixture.byKey.v2RoomChess.record;
  for (const adapter of [pgAdapter, memAdapter]) {
    const author = adapter.access.author({ actorType: "administrator", scope });
    await author.releaseLibrary(library => {
      const legacy = roomPluginLibraryHttpDto(library);
      assert.equal(legacy.revision, fixture.revision);
      assert.deepEqual(legacy.bindings.map(binding => binding.packageId), [fixture.byKey.legacyWelcome.record.packageId]);
      assert.ok(legacy.packages.every(pkg => pkg.manifest.schemaVersion === 1));
      assert.equal(roomPluginLibraryHttpDto(library, 2).bindings.length, fixture.bindings.length);
    });
    await assert.rejects(author.removeBinding(duplicatePkg.pluginId, fixture.revision), hasStorageError("plugin_invalid_binding"));
    await assert.rejects(author.beginPackageDeletion(fixture.byKey.v2CleanupPending.record.packageId),
      hasStorageError("plugin_package_not_found"));
    assert.equal(await adapter.storage.readRevision(scope), fixture.revision);
    await assert.rejects(
      adapter.repository.transaction(scope, tx => tx.insertPackage({ ...duplicatePkg, state: "reserved", uploadSettled: false })),
      hasStorageError("plugin_version_conflict")
    );
    await assert.rejects(
      adapter.repository.transaction(scope, tx => tx.setPackageState(fixture.byKey.v2Deleted.record.packageId, "ready")),
      hasStorageError("plugin_invalid_transition")
    );
    await assert.rejects(
      adapter.repository.transaction(scope, tx => tx.setPackageState(fixture.byKey.v2ReservedUnsettled.record.packageId, "ready")),
      hasStorageError("plugin_invalid_transition")
    );
    await assert.rejects(
      adapter.repository.transaction(scope, tx => tx.setPackageState(randomUUID(), "ready")),
      hasStorageError("plugin_package_not_found")
    );
    const badBinding: StoredRoomPluginBinding = {
      ...fixture.bindings.find(item => item.pluginId === "v2-local-trainer")!,
      descriptor: {
        ...(fixture.bindings.find(item => item.pluginId === "v2-local-trainer")!.descriptor as RoomPluginBindingDescriptorV2),
        scene: null
      }
    };
    await assert.rejects(
      adapter.repository.transaction(scope, tx => tx.saveBinding(badBinding)),
      hasStorageError("plugin_invalid_binding")
    );
  }

  // Cleanup parity: beginRoomDeletion -> failPackageUpload -> confirmPackageDeletion -> room delete guard.
  const pgIntent = await pgAdapter.storage.beginRoomDeletion(scope);
  const memIntent = await memAdapter.storage.beginRoomDeletion(scope);
  assert.deepEqual(pgIntent.packages, memIntent.packages);
  assert.deepEqual(await pgAdapter.storage.readBindings(scope), await memAdapter.storage.readBindings(scope));

  const unsettledId = fixture.byKey.v2ReservedUnsettled.record.packageId;
  assert.deepEqual(
    await pgAdapter.storage.failPackageUpload(scope, unsettledId),
    await memAdapter.storage.failPackageUpload(scope, unsettledId)
  );
  for (const pkg of pgIntent.packages) {
    await pgAdapter.storage.confirmPackageDeletion(scope, pkg.packageId);
    await memAdapter.storage.confirmPackageDeletion(scope, pkg.packageId);
  }
  assert.deepEqual(
    await pgAdapter.repository.transaction(scope, tx => tx.listPackages(true), { readOnly: true }),
    await memAdapter.repository.transaction(scope, tx => tx.listPackages(true), { readOnly: true })
  );

  assert.equal(await pgStorage.deleteRoom(scope.roomId, { tenantId: scope.tenantId, deletionId: pgIntent.deletionId }), true);
  memAdapter.assertRoomDeletable(scope, memIntent.deletionId);
  memExists = false;
  await assert.rejects(pgAdapter.storage.listPackages(scope), hasStorageError("room_not_found"));
  await assert.rejects(memAdapter.storage.listPackages(scope), hasStorageError("room_not_found"));
});

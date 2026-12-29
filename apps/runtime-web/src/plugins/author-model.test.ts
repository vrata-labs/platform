import test from "node:test";
import assert from "node:assert/strict";
import type { LocalPluginChoice, RoomPluginCapability, RoomPluginManifest } from "@vrata/room-plugin-sdk";
import type { RoomPluginAuthorBinding, RoomPluginAuthorPackage } from "./author-http.js";
import { initialRoomPluginApproval, planRoomPluginAuthorAction,
  roomPluginAuthorEntries } from "./author-model.js";

const schema = { greeting: { type: "string", required: true, minLength: 1, maxLength: 32 },
  count: { type: "number", required: false, minimum: 1, maximum: 8 }, loud: { type: "boolean", required: false },
  tone: { type: "enum", required: false, values: ["calm", "warm"] } } as const;
let next = 0;
function pkg(pluginId: string, version: string, capabilities: RoomPluginCapability[] = ["status.set"], state: RoomPluginAuthorPackage["state"] = "ready"): RoomPluginAuthorPackage {
  const id = String(++next).padStart(12, "0");
  const manifest: RoomPluginManifest = { schemaVersion: 1, sdkApiVersion: 1, id: pluginId, version, displayName: `${pluginId} name`,
    requestedCapabilities: capabilities, configSchema: schema, entrySha256: "e".repeat(64) };
  return { packageId: `00000000-0000-4000-8000-${id}`, pluginId, version, artifactSha256: id.padStart(64, "a"), byteLength: 10, manifest, state, uploadSettled: state === "ready" };
}
const bound = (value: RoomPluginAuthorPackage, enabled = true, approved: RoomPluginCapability[] = ["status.set"]): RoomPluginAuthorBinding => ({
  packageId: value.packageId, pluginId: value.pluginId, version: value.version, artifactSha256: value.artifactSha256,
  enabled, bindingRevision: 1, config: { greeting: "hello", count: 2 }, approvedCapabilities: approved });

test("approval starts unchecked for a first install and for capabilities gained by another version", () => {
  const first = pkg("external.seat", "1.0.0"), gained = pkg("external.seat", "1.1.0", ["status.set", "seating.claimSelfOnEntry"]);
  const library = { revision: 1, packages: [first, gained], bindings: [] };
  assert.deepEqual(initialRoomPluginApproval(roomPluginAuthorEntries(library)[0], first), []);
  const entry = roomPluginAuthorEntries({ ...library, bindings: [bound(first)] })[0];
  assert.deepEqual(initialRoomPluginApproval(entry, gained), ["status.set"]);
});

test("local approval selects checked resources by requirement name, denies unsupported owners and never implies a role", () => {
  const value = pkg("local.viewer", "1.0.0");
  const manifest = { schemaVersion: 2, sdkApiVersion: 2, id: value.pluginId, version: value.version,
    displayName: "Local", clientSha256: "c".repeat(64), configSchema: {}, capabilities: [
      { name: "part", capability: "view.scene", version: 1, access: "write", required: true, resource: "hint" },
      { name: "optional", capability: "data.public.read", version: 1, access: "read", required: false, fallback: { mode: "offline" } }
    ] } as const;
  const local = { roles: ["member", "host"], policyFingerprint: "a".repeat(64),
    targets: [{ capability: "view.scene", hostResource: "node:handle", property: "visibility" }],
    scene: { version: "b".repeat(64), contentHash: "b".repeat(64) } } as const;
  const library = { revision: 3, packages: [{ ...value, manifest }], bindings: [], local };
  const intent = { type: "enable", pluginId: value.pluginId, packageId: value.packageId, approved: [], config: {},
    choice: { readRoles: ["member"], assignments: { part: 0 } }, confirmed: true } as const;
  const plan = planRoomPluginAuthorAction(library, intent);
  assert.ok(plan.ok && plan.operation === "bind" && plan.write.local);
  assert.deepEqual(plan.write.local.descriptor.resources.map(ref => ref.hostResource), ["node:handle"]);
  assert.deepEqual(plan.write.local.descriptor.fallbackModes, ["offline"]);
  assert.deepEqual(plan.write.local.descriptor.readRoles, ["member"]);
  assert.deepEqual(planRoomPluginAuthorAction(library, { ...intent, confirmed: false }), { ok: false, reason: "approval-required" });
  const invalid: LocalPluginChoice[] = [{ ...intent.choice, readRoles: [] }, { ...intent.choice, readRoles: ["unknown"] },
    { ...intent.choice, assignments: {} }, { ...intent.choice, assignments: { part: 1 } }];
  for (const choice of invalid) {
    assert.equal(planRoomPluginAuthorAction(library, { ...intent, choice }).ok, false);
  }
  assert.equal(planRoomPluginAuthorAction({ ...library, packages: [{ ...value, manifest: { ...manifest, roomSha256: "a".repeat(64) } }] }, intent).ok, false);
});

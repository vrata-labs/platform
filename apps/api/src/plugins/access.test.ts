import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import { MemoryStorage } from "../storage.js";
import type { Storage } from "../storage-contracts.js";
import { IdentityStorageError, type RoomIdentityRecord } from "../identity/contracts.js";
import { RoomPluginAccessError,
  type RoomPluginSessionActor } from "./access-contracts.js";
import { RoomPluginStorageError, type RoomPluginScope } from "./contracts.js";

const fingerprint = "b".repeat(64);
function artifact(id = "welcome-status", version = "1.0.0") {
  return createRoomPluginArtifact({ schemaVersion: 1, sdkApiVersion: 1, id, version, displayName: id,
    requestedCapabilities: ["status.set"], configSchema: { greeting: { type: "string", required: true, minLength: 0, maxLength: 40 } } },
  "globalThis.pluginAccessMustNeverExecute = true; export function init() {}").bytes;
}
function code(expected: string) {
  return (error: unknown) => {
    assert.ok(error instanceof IdentityStorageError || error instanceof RoomPluginStorageError || error instanceof RoomPluginAccessError);
    assert.equal(error.code, expected); return true;
  };
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
interface Fixture { storage: Storage; now(): number; setNow(value: number): void; pool?: Pool; probe?: Pool }
function actor(f: Fixture, proof: RoomIdentityRecord): RoomPluginSessionActor {
  return { actorType: "room-session", proof, expiresAtSeconds: Math.ceil((f.now() + 60_000) / 1000) };
}
function mutationProof(f: Fixture, proof: RoomIdentityRecord) {
  return { ...proof, expiresAtSeconds: Math.floor(f.now() / 1000) + 900 };
}
async function room(f: Fixture) {
  const value = await f.storage.createRoom({ tenantId: "demo-tenant", name: "Guarded plugins" });
  const scope = { tenantId: value.tenantId, roomId: value.roomId };
  const host = await f.storage.roomIdentities.create({ ...scope, displayName: "Host", baseRole: "member",
    provenance: { kind: "invite", inviteId: randomUUID(), role: "host" } });
  await f.storage.roomIdentities.claimHost(mutationProof(f, host), 0);
  const session = actor(f, host), author = f.storage.roomPluginAccess.author(session);
  return { scope, host, session, author };
}
async function participant(f: Fixture, scope: RoomPluginScope, role: "member" | "guest" = "member") {
  return f.storage.roomIdentities.create({ ...scope, displayName: role, baseRole: role,
    provenance: role === "guest" ? { kind: "guest" } : { kind: "invite", inviteId: randomUUID(), role } });
}

test("Memory transfer during awaited metadata prevents a private-copy commit", async () => {
  let checks = 0, tracking = false;
  const admitted = deferred();
  const clock = () => { if (tracking && ++checks === 1) admitted.resolve(); return Date.now(); };
  const f: Fixture = { storage: new MemoryStorage(clock), now: clock, setNow() {} };
  await f.storage.identityProtocol.raise(2);
  const r = await room(f), next = await participant(f, r.scope);
  checks = 0; tracking = true;
  const reserving = r.author.reservePackage(artifact(), fingerprint);
  const denied = assert.rejects(reserving, code("plugin_author_forbidden"));
  await admitted.promise;
  assert.equal(checks, 1, "the initial guard has passed and metadata is already operating on the private copy");
  await f.storage.roomIdentities.transferHost(mutationProof(f, r.host), next.identityId, 1);
  await denied;
  assert.deepEqual(await f.storage.roomPlugins.listPackages(r.scope), []);
});

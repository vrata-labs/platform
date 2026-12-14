import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStorage } from "../storage.js";
import type { RoomIdentityEffectStorage, RuntimeDiagnosticRecord } from "../storage-contracts.js";
import { createRoomIdentityService } from "./service.js";

const NOW = Date.parse("2026-10-01T00:00:00.000Z");
const SECRET = "memory-telemetry-stage-test-secret-32-bytes";
const ADMIN = { actorType: "admin-token" as const, actorId: "test-admin", role: "admin" as const };
type Effect<T> = (scoped: RoomIdentityEffectStorage) => Promise<T>;

const diagnostic = (label: string) => ({ participantId: label, localPosition: { x: 1, z: 2 } }) as unknown as RuntimeDiagnosticRecord;

async function telemetry(storage: MemoryStorage, roomId: string) {
  return { diagnostics: (await storage.getDiagnostics(roomId)).map(entry => entry.participantId),
    xr: (await storage.getXrTelemetry(roomId)).map(entry => entry.payload.label) };
}

async function identityFixture() {
  const clock = { now: NOW };
  const storage = new MemoryStorage(() => clock.now);
  const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Telemetry stage",
    sessionControl: { hostParticipantId: "stage-host" } });
  const scope = { tenantId: room.tenantId, roomId: room.roomId };
  await storage.identityProtocol.raise(2);
  const service = createRoomIdentityService(storage.roomIdentities, SECRET, () => clock.now);
  const recovery = await service.issueRecovery({ ...scope, targetParticipantId: "stage-host", targetRole: "host",
    expiresAt: new Date(NOW + 120_000).toISOString(), issuer: ADMIN });
  const host = await service.redeemRecovery(recovery.credential, scope);
  const guard = { ...host.identity, permission: "room.join" as const, expiresAtSeconds: NOW / 1000 + 60 };
  const run = <T>(effect: Effect<T>) => storage.withRoomIdentityEffect(guard, effect);
  return { clock, storage, scope, guard, roomId: room.roomId, run };
}

test("room mismatch is rejected, release stops later writes, and an escaped facade is closed", async () => {
  const f = await identityFixture();
  const other = await f.storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Other room" });
  let escaped!: RoomIdentityEffectStorage;
  let sent = 0;
  await f.run(async scoped => {
    escaped = scoped;
    await assert.rejects(scoped.addDiagnostic(other.roomId, diagnostic("crossed")), /room_effect_room_mismatch/);
    await assert.rejects(scoped.addXrTelemetry(other.roomId, "p", { label: "crossed" }), /room_effect_room_mismatch/);
    await scoped.addDiagnostic(f.roomId, diagnostic("before-release"));
    scoped.releaseResponse(() => { sent += 1; });
    assert.throws(() => scoped.addXrTelemetry(f.roomId, "p", { label: "after-release" }), /room_effect_response_released/);
  });
  assert.equal(sent, 1);
  assert.throws(() => escaped.addDiagnostic(f.roomId, diagnostic("escaped")), /room_effect_scope_closed/);
  assert.deepEqual(await telemetry(f.storage, f.roomId), { diagnostics: ["before-release"], xr: [] });
  assert.deepEqual(await telemetry(f.storage, other.roomId), { diagnostics: [], xr: [] });
});

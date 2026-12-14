import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStorage } from "./storage.js";
import type { VirtualRoomEffectOptions, VirtualRoomEffectStorage } from "./storage-contracts.js";
import { IdentityBoundaryError } from "./identity/legacy-boundary.js";

const NOW = Date.parse("2026-10-01T00:00:00.000Z");
const EXPIRES = NOW / 1000 + 60;
const ROOM = "virtual-meeting";
const KNOWN = new Set(["callback_failed", "room_effect_room_mismatch", "room_effect_scope_closed", "room_effect_response_released",
  "room_write_fence_required", "virtual_room_release_requires_read_fence", "virtual_room_release_required", "invalid_virtual_room_effect"]);
const write = (): VirtualRoomEffectOptions => ({ roomWrite: true, expiresAtSeconds: EXPIRES });
const read = (): VirtualRoomEffectOptions => ({ expiresAtSeconds: EXPIRES });
const pin = (): VirtualRoomEffectOptions => ({ pinAbsence: true, expiresAtSeconds: EXPIRES });

// Assertion output carries only allow-listed reasons; unexpected errors are never printed.
function label(error: unknown): string {
  if (error instanceof assert.AssertionError) throw error;
  if (error instanceof IdentityBoundaryError) return `${error.status}:${error.reason}`;
  return error instanceof Error && KNOWN.has(error.message) ? error.message : "unexpected_error";
}
const outcome = (pending: Promise<unknown>) => pending.then(() => "ok", label);

function fixture() {
  const clock = { now: NOW };
  const storage = new MemoryStorage(() => clock.now);
  let entered = 0;
  const run = <T>(options: VirtualRoomEffectOptions, effect: (scoped: VirtualRoomEffectStorage) => Promise<T>) =>
    storage.withLegacyVirtualRoomEffect(ROOM, options, scoped => { entered += 1; return effect(scoped); });
  const stored = async () => ({ diagnostics: (await storage.getDiagnostics(ROOM)).map(entry => entry.participantId),
    xr: (await storage.getXrTelemetry(ROOM)).map(entry => entry.payload.label) });
  return { clock, storage, run, stored, entered: () => entered };
}

test("an existing room in any tenant, floor 2 and malformed or elapsed original deadlines deny before the callback", async () => {
  const taken = fixture();
  await taken.storage.createTenant({ tenantId: "other-tenant", name: "Other" });
  await taken.storage.createRoom({ roomId: ROOM, tenantId: "other-tenant", templateId: "meeting-room-basic", name: "Other tenant room" });
  for (const options of [write(), read(), pin()]) assert.equal(await outcome(taken.run(options, async () => undefined)), "409:room_state_changed");
  const raised = fixture();
  await raised.storage.identityProtocol.raise(2);
  for (const options of [write(), read(), pin()]) assert.equal(await outcome(raised.run(options, async () => undefined)), "409:identity_upgrade_required");
  const malformed = fixture();
  for (const expiresAtSeconds of [null, String(EXPIRES), EXPIRES + 0.5, Number.MAX_SAFE_INTEGER, NOW / 1000]) {
    const options = { roomWrite: true, expiresAtSeconds } as unknown as VirtualRoomEffectOptions;
    assert.equal(await outcome(malformed.run(options, async () => undefined)), "401:identity_session_expired");
  }
  assert.deepEqual([taken.entered(), raised.entered(), malformed.entered()], [0, 0, 0]);
});

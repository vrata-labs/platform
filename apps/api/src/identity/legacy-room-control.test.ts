import assert from "node:assert/strict";
import test from "node:test";
import type { RoomSessionControlState } from "../storage-contracts.js";
import { LegacyAdmissionDeadlineExpired } from "./legacy-admission-write.js";
import {
  captureLegacyRoomControl, LegacyRoomControlInvariant, reduceLegacyRoomControl,
  type LegacyControlActor, type LegacyRoomControlCommand, type LegacyRoomControlDecision, type LegacyRoomControlSnapshot, type LegacyRoomPresence
} from "./legacy-room-control.js";

const NOW = Date.parse("2026-10-01T00:00:00.000Z");
const EXP = NOW + 600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const AT = iso(NOW);
const SCOPE = Object.freeze({ tenantId: "tenant-1", roomId: "room-1" });
const FORBIDDEN = "403:forbidden:permission_denied";
const NOT_FOUND = "404:participant_not_found:-";

type Session = Extract<LegacyControlActor, { kind: "session" }>;
const ADMIN: LegacyControlActor = { kind: "admin", actorId: "control-plane-admin" };
const host = (over: Partial<Session> = {}): Session => ({ kind: "session", tenantId: "tenant-1", roomId: "room-1", participantId: "host-1",
  role: "host", roleSource: "trusted", lease: { kind: "bearer", expiresAtMs: EXP }, ...over });
const LOCK = { type: "lock" } as const, UNLOCK = { type: "unlock" } as const, END = { type: "end" } as const;
const remove = (targetParticipantId: string, reason: string | null = null) => ({ type: "remove", targetParticipantId, reason }) as const;
const grant = (targetParticipantId: string) => ({ type: "grant-presenter", targetParticipantId }) as const;
const revoke = (targetParticipantId: string) => ({ type: "revoke-presenter", targetParticipantId }) as const;
const transfer = (targetParticipantId: string) => ({ type: "transfer-host", targetParticipantId }) as const;
const SEVEN: LegacyRoomControlCommand[] = [LOCK, UNLOCK, END, remove("p-2"), grant("p-2"), revoke("p-2"), transfer("p-2")];

interface Extra { presence?: LegacyRoomPresence; scope?: { tenantId: string; roomId: string }; snapshot?: Partial<LegacyRoomControlSnapshot>;
  hostControlsEnabled?: boolean; atMs?: number }
const fresh = (rawControl: unknown, over: Partial<LegacyRoomControlSnapshot> = {}): LegacyRoomControlSnapshot =>
  ({ ...SCOPE, status: "active", disabledAt: null, rawControl, ...over });
function guard(actor: LegacyControlActor, command: LegacyRoomControlCommand, extra: Extra = {}) {
  const sampled = command.type === "grant-presenter" || command.type === "transfer-host";
  return captureLegacyRoomControl({ scope: extra.scope ?? SCOPE, actor, command, hostControlsEnabled: extra.hostControlsEnabled ?? true,
    ...(sampled ? { presence: extra.presence ?? (() => true) } : {}) }, {});
}
function reduce(actor: LegacyControlActor, command: LegacyRoomControlCommand, rawControl: unknown, extra: Extra = {}): LegacyRoomControlDecision {
  return reduceLegacyRoomControl(guard(actor, command, extra), fresh(rawControl, { ...extra.scope, ...extra.snapshot }), extra.atMs ?? NOW);
}
// Scalar summaries keep whole records out of assertion diffs.
function label(error: unknown): string {
  if (error instanceof LegacyAdmissionDeadlineExpired) return `expired:${error.kind}`;
  if (error instanceof LegacyRoomControlInvariant) return error.code;
  throw error;
}
function outcome(...args: Parameters<typeof reduce>): string {
  try {
    const d = reduce(...args);
    return d.kind === "refused" ? `${d.status}:${d.error}:${d.reason ?? "-"}` : d.kind;
  } catch (error) { return label(error); }
}
function patch(...args: Parameters<typeof reduce>): Readonly<RoomSessionControlState> {
  const d = reduce(...args);
  if (d.kind !== "apply") return assert.fail(`expected a patch, got ${d.kind}`);
  return d.patch;
}

test("authority is decided on the fresh locked row: exact scope, a trusted host MAC, and the current seat", () => {
  const long = "t".repeat(201), wide = { scope: { tenantId: long, roomId: "room-1" } };
  const rows: Array<[string, Session, unknown, Extra, string]> = [
    ["vacant seat", host(), {}, {}, "apply"],
    ["empty seat", host(), { hostParticipantId: "" }, {}, "apply"],
    ["null seat", host(), { hostParticipantId: null }, {}, "apply"],
    ["own seat", host(), { hostParticipantId: "host-1" }, {}, "apply"],
    ["another seat", host(), { hostParticipantId: "host-2" }, {}, FORBIDDEN],
    ["member MAC", host({ role: "member" }), {}, {}, FORBIDDEN],
    ["presenter MAC", host({ role: "presenter" }), {}, {}, FORBIDDEN],
    ["admin-role MAC is not the admin token", host({ role: "admin" }), {}, {}, FORBIDDEN],
    ["default source", host({ roleSource: "default" }), {}, {}, FORBIDDEN],
    ["dev-query source", host({ roleSource: "dev-query" }), {}, {}, FORBIDDEN],
    ["another tenant", host({ tenantId: "tenant-2" }), {}, {}, FORBIDDEN],
    ["tenant differs by case", host({ tenantId: "Tenant-1" }), {}, {}, FORBIDDEN],
    ["another room", host({ roomId: "room-2" }), {}, {}, FORBIDDEN],
    ["saved 201-char tenant, exact", host({ tenantId: long }), {}, wide, "apply"],
    ["saved 201-char tenant, other MAC tenant", host(), {}, wide, FORBIDDEN]
  ];
  for (const [name, actor, raw, extra, expected] of rows) {
    assert.equal(outcome(actor, LOCK, raw, extra), expected, name);
    if (expected === FORBIDDEN) assert.deepEqual(SEVEN.map(command => outcome(actor, command, raw, extra)), SEVEN.map(() => FORBIDDEN), name);
  }
});

test("target checks keep the legacy order and answers, repeats re-stamp, and a transfer moves authority", () => {
  const gone = { removedParticipants: { "p-2": { removedAt: AT } } }, absent = { presence: () => false };
  const rows: Array<[string, LegacyControlActor, LegacyRoomControlCommand, unknown, Extra, string]> = [
    ["self removal", host(), remove("host-1"), { hostParticipantId: "host-1" }, {}, "400:cannot_remove_self:-"],
    ["self removal from a vacant seat", host(), remove("host-1"), {}, {}, "400:cannot_remove_self:-"],
    ["admin removes the current host", ADMIN, remove("host-1"), { hostParticipantId: "host-1" }, {}, "apply"],
    ["grant to a removed target", host(), grant("p-2"), gone, {}, NOT_FOUND],
    ["grant to an absent target", host(), grant("p-2"), {}, absent, NOT_FOUND],
    ["revoke of a removed presenter", host(), revoke("p-2"), { ...gone, presenterParticipantId: "p-2" }, {}, NOT_FOUND],
    ["revoke of another presenter", host(), revoke("p-2"), { presenterParticipantId: "p-3" }, {}, "404:presenter_not_found:-"],
    ["revoke after a revoke", host(), revoke("p-2"), { presenterParticipantId: null, presenterRevokedAt: AT }, {}, "404:presenter_not_found:-"],
    ["transfer to a removed target", host(), transfer("p-2"), gone, {}, NOT_FOUND],
    ["transfer to an absent target", host(), transfer("p-2"), {}, absent, NOT_FOUND],
    ["removal of a removed target", host(), remove("p-2"), gone, {}, "apply"]
  ];
  for (const [name, actor, command, raw, extra, expected] of rows) assert.equal(outcome(actor, command, raw, extra), expected, name);
  const later = { atMs: NOW + 1000 }, stamp = iso(NOW + 1000);
  assert.deepEqual(patch(host(), LOCK, { lockedAt: AT, lockedBy: "host-0" }, later), { lockedAt: stamp, lockedBy: "host-1" });
  assert.deepEqual(patch(host(), grant("p-2"), { presenterParticipantId: "p-2", presenterGrantedAt: AT }, later), { presenterParticipantId: "p-2",
    presenterGrantedAt: stamp, presenterGrantedBy: "host-1", presenterRevokedAt: null, presenterRevokedBy: null });
  const raw = { hostParticipantId: "host-1", spare: true }, moved = { ...raw, ...patch(host(), transfer("p-2"), raw) };
  assert.deepEqual([outcome(host(), LOCK, moved), outcome(host(), transfer("host-1"), moved), outcome(host({ participantId: "p-2" }), LOCK, moved)],
    [FORBIDDEN, FORBIDDEN, "apply"]);
});

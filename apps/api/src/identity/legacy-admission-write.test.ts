import assert from "node:assert/strict";
import test from "node:test";
import { listReferenceTemplateVersionContracts } from "@vrata/templates";
import { signRoomSessionToken, type RoomSessionTokenPayload } from "@vrata/shared-types/session-token";
import type { RoomInviteRecord, RoomRecord, WaitingRoomRequestRecord } from "../storage-contracts.js";
import { evaluateLegacyAdmission, type LegacyAdmissionContext, type LegacyAdmissionRequest, type LegacyAdmissionSnapshot } from "./legacy-state-admission.js";
import {
  assertLegacyAdmissionPlanDeadlines, decideLegacyAdmissionWrite, LegacyAdmissionDeadlineExpired,
  planLegacyAdmissionWrite, type LegacyAdmissionDeadline, type LegacyAdmissionWritePlan
} from "./legacy-admission-write.js";

const SECRET = "legacy-write-fixture-key";
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const nowS = NOW / 1000;
const HOUR = 3_600_000;
const SCENE = "https://cdn.example.test/scene.glb";
const reference = listReferenceTemplateVersionContracts()[0];
const iso = (ms: number) => new Date(ms).toISOString();

function room(overrides: Partial<RoomRecord> = {}): RoomRecord {
  const features = { voice: true, spatialAudio: true, screenShare: true };
  const theme = { primaryColor: "#000000", accentColor: "#ffffff" };
  return {
    roomId: "room-1", tenantId: "tenant-1", templateId: reference.templateId, templateVersion: reference.version,
    templateSnapshot: { ...structuredClone(reference), roomConfig: {
      roomType: "standard", visibility: "public", guestAllowed: true, sceneBundleUrl: SCENE, features, theme,
      avatarConfig: { avatarsEnabled: true, avatarQualityProfile: "desktop-standard", avatarFallbackCapsulesEnabled: true }
    } },
    name: "Room", visibility: "public", sceneBundleUrl: SCENE, features, theme, assetIds: [], ...overrides
  };
}
const priv = (overrides: Partial<RoomRecord> = {}) => room({ visibility: "private", ...overrides });
const invite = (overrides: Partial<RoomInviteRecord> = {}): RoomInviteRecord => ({ inviteId: "invite-1", roomId: "room-1", tokenHash: "hash-1",
  role: "member", protocolVersion: 1, waitingRoomEnabled: true, createdAt: iso(NOW - 60_000), expiresAt: iso(NOW + HOUR), ...overrides });
const directHost = (overrides: Partial<RoomInviteRecord> = {}) => invite({ role: "host", waitingRoomEnabled: false, ...overrides });
const snap = (r: RoomRecord, i: RoomInviteRecord | null = null, w: WaitingRoomRequestRecord | null = null): LegacyAdmissionSnapshot => ({ room: r, invite: i, waiting: w });
const req = (overrides: Partial<LegacyAdmissionRequest> = {}): LegacyAdmissionRequest => ({ mode: "admit", requestId: "req-1", explicitParticipantId: "p-1",
  participantId: "p-1", displayName: "Pat", requested: { role: "member", roleSource: "default" }, inviteTokenHash: null, ...overrides });
const ctx = (overrides: Partial<LegacyAdmissionContext> = {}): LegacyAdmissionContext => ({ rawBearer: null, secret: SECRET, nowMs: NOW,
  accessPolicyEnabled: true, hostControlsEnabled: true, ...overrides });
const bearer = (overrides: Partial<RoomSessionTokenPayload> = {}) => signRoomSessionToken({ tenantId: "tenant-1", roomId: "room-1", participantId: "p-1",
  displayName: "Pat", role: "host", roleSource: "trusted", permissions: [], sessionId: "sess-1", iat: nowS - 60, exp: nowS + 600, jti: "jti-1", ...overrides }, SECRET);

const invited: Partial<LegacyAdmissionRequest> = { inviteTokenHash: "hash-1" };

function plan(request: LegacyAdmissionRequest, initial: LegacyAdmissionSnapshot, c: LegacyAdmissionContext): LegacyAdmissionWritePlan | null {
  return planLegacyAdmissionWrite(evaluateLegacyAdmission(request, initial, c), request, initial, c);
}
// Scalar summaries keep credentials and whole records out of assertion diffs.
function decide(p: LegacyAdmissionWritePlan | null, request: LegacyAdmissionRequest, fresh: LegacyAdmissionSnapshot, c: LegacyAdmissionContext): string {
  if (!p) return "no_plan";
  try {
    const d = decideLegacyAdmissionWrite(p, request, fresh, c);
    if (d.write === "refuse") return `refuse:${d.reason}:${d.accessRequestId ?? "-"}`;
    return d.write === "none_pending" ? `none_pending:${d.accessRequestId}` : d.write;
  } catch (error) {
    if (error instanceof LegacyAdmissionDeadlineExpired) return `expired:${error.kind}`;
    throw error;
  }
}
function lapse(p: LegacyAdmissionWritePlan | null, nowMs: number): string {
  if (!p) return "no_plan";
  try {
    assertLegacyAdmissionPlanDeadlines(p, nowMs);
    return "live";
  } catch (error) {
    if (error instanceof LegacyAdmissionDeadlineExpired) return `expired:${error.kind}`;
    throw error;
  }
}

test("a presented MAC's signed expiry bounds a fresh-invite plan without lending its role or subject", () => {
  const soon: LegacyAdmissionDeadline = { kind: "bearer", expiresAtMs: NOW + 1000 };
  const guest = bearer({ role: "member", roleSource: "default", exp: nowS + 1 });
  const foreign = bearer({ roomId: "room-2", participantId: "p-9", exp: nowS + 1 });
  const presented: Array<[string, LegacyAdmissionSnapshot, string, string]> = [
    ["default guest MAC beside a waiting invite", snap(priv(), invite()), guest, "insert_pending"],
    ["default guest MAC beside a direct host invite", snap(priv(), directHost()), guest, "set_host"],
    ["foreign trusted host MAC beside a waiting invite", snap(priv(), invite()), foreign, "insert_pending"]
  ];
  for (const [name, initial, rawBearer, live] of presented) {
    const p = plan(req(invited), initial, ctx({ rawBearer }));
    if (!p) return assert.fail(name);
    assert.deepEqual([p.deadline, p.presentedBearerDeadline, Object.isFrozen(p.presentedBearerDeadline)],
      [{ kind: "invite", expiresAtMs: NOW + HOUR }, soon, true], name);
    if (p.mode === "claim_host") assert.equal(p.decision.source.kind, "invite", name);
    assert.deepEqual([lapse(p, NOW + 999), lapse(p, NOW + 1000)], ["live", "expired:bearer"], name);
    assert.deepEqual([decide(p, req(invited), initial, ctx({ rawBearer, nowMs: NOW + 999 })),
      decide(p, req(invited), initial, ctx({ rawBearer, nowMs: NOW + 1000 }))], [live, "expired:bearer"], name);
  }
});

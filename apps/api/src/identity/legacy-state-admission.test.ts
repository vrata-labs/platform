import assert from "node:assert/strict";
import test from "node:test";
import { listReferenceTemplateVersionContracts } from "@vrata/templates";
import { signRoomSessionToken, type RoomSessionTokenPayload } from "@vrata/shared-types/session-token";
import type { RoomInviteRecord, RoomRecord, WaitingRoomRequestRecord } from "../storage-contracts.js";
import {
  classifyLegacyBearer, evaluateLegacyAdmission, normalizeLegacyParticipant,
  type LegacyAdmissionContext, type LegacyAdmissionOutcome,
  type LegacyAdmissionRequest, type LegacyAdmissionSnapshot} from "./legacy-state-admission.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const SECRET = "legacy-admission-fixture-key";
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const nowS = NOW / 1000;
const SCENE = "https://cdn.example.test/scene.glb";
const reference = listReferenceTemplateVersionContracts()[0];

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
const snap = (r: RoomRecord, i: RoomInviteRecord | null = null, w: WaitingRoomRequestRecord | null = null): LegacyAdmissionSnapshot => ({ room: r, invite: i, waiting: w });
function req(overrides: Partial<LegacyAdmissionRequest> = {}): Mutable<LegacyAdmissionRequest> {
  return { mode: "admit", requestId: "req-1", explicitParticipantId: "p-1", participantId: "p-1", displayName: "Pat",
    requested: { role: "member", roleSource: "default" }, inviteTokenHash: null, ...overrides };
}
function ctx(overrides: Partial<LegacyAdmissionContext> = {}): Mutable<LegacyAdmissionContext> {
  return { rawBearer: null, secret: SECRET, nowMs: NOW, accessPolicyEnabled: true, hostControlsEnabled: true, ...overrides };
}
function bearer(overrides: Partial<RoomSessionTokenPayload> = {}, secret = SECRET): string {
  return signRoomSessionToken({ tenantId: "tenant-1", roomId: "room-1", participantId: "p-1", displayName: "Pat", role: "member", roleSource: "trusted",
    permissions: [], sessionId: "sess-1", iat: nowS - 60, exp: nowS + 600, jti: "jti-1", ...overrides }, secret);
}

// Scalar summaries keep credentials and whole records out of assertion diffs.
function summary(outcome: LegacyAdmissionOutcome): string {
  switch (outcome.kind) {
    case "admit": return `admit:${outcome.decision.role}:${outcome.decision.roleSource}:${outcome.decision.source.kind}`;
    case "deny": return `deny:${outcome.reason}:${outcome.inviteId ?? "-"}:${outcome.accessRequestId ?? "-"}`;
    case "session": return `session:${outcome.result.code}`;
    case "upgrade_required": return "upgrade_required";
    case "waiting": return `waiting:${outcome.inviteId}:${outcome.requestId ?? "-"}`;
  }
}

// The rotated-key probe reads the wall clock, so this proof stays unexpired on any run date.

const renew: Partial<LegacyAdmissionRequest> = { mode: "renew" };

test("a genuinely signed proof whose subject no selector can hold is invalid_payload and never copies its role", () => {
  const fresh: Partial<LegacyAdmissionRequest> = { explicitParticipantId: null, participantId: "minted-1" };
  for (const participantId of ["p".repeat(201), "p\u0000id", "p\nid"]) {
    const rawBearer = bearer({ participantId, role: "host" });
    const classified = classifyLegacyBearer(ctx({ rawBearer }), room(), null);
    assert.equal(classified.kind === "unusable" && classified.result.code, "invalid_payload");
    assert.equal(normalizeLegacyParticipant(null, classified, () => "minted-1"), "minted-1");
    assert.equal(summary(evaluateLegacyAdmission(req(fresh), snap(room()), ctx({ rawBearer }))), "admit:member:default:public");
    assert.equal(summary(evaluateLegacyAdmission(req(fresh), snap(priv()), ctx({ rawBearer }))), "deny:invite_required:-:-");
    assert.equal(summary(evaluateLegacyAdmission(req({ ...fresh, ...renew }), snap(priv()), ctx({ rawBearer }))), "session:invalid_payload");
  }
  assert.equal(classifyLegacyBearer(ctx({ rawBearer: bearer({ participantId: "p".repeat(200) }) }), room(), null).kind, "valid");
});

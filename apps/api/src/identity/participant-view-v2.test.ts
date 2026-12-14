import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStorage } from "../storage.js";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomIdentityService } from "./service.js";
import { resolveRoomRequestV2 } from "./http-authority.js";
import { IdentityBoundaryError } from "./legacy-boundary.js";
import { readParticipantSessionViewV2 } from "./participant-view-v2.js";

async function fixture() {
  let at = Date.now(); const now = () => at;
  const storage = new MemoryStorage(now);
  const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Owned participant view", sessionControl: { hostParticipantId: null } });
  const scope = { tenantId: room.tenantId, roomId: room.roomId };
  await storage.identityProtocol.raise(2);
  const create = (name: string) => storage.roomIdentities.create({ ...scope, displayName: name, baseRole: "member",
    provenance: { kind: "invite", inviteId: `owned-${name}-invite`, role: "member" } });
  const host = await create("Host"), member = await create("Member");
  const admin = { actorType: "admin-token", actorId: "owned-admin", role: "admin" } as const;
  await storage.roomIdentities.transition(scope, admin, 0, { type: "transfer-host", targetParticipantId: host.participantId });
  const secret = "owned-participant-view-signing-secret-32-bytes";
  const verify = async (viewer: typeof member) => {
    const credential = createRoomIdentityCodec(secret).sign(viewer, { nowSeconds: Math.floor(now() / 1000) });
    const issued = await createRoomIdentityService(storage.roomIdentities, secret, now).issueSession(credential, scope);
    return (await resolveRoomRequestV2({ storage, secret, token: issued.sessionToken, expectedRoomId: room.roomId, now }))!;
  };
  return { storage, room, scope, host, member, admin, verify, verified: await verify(member), now, setTime: (next: number) => { at = next; } };
}

test("v2 GET projection reads fresh coherent rights instead of its entry-time cached role and mints no credential", async () => {
  const f = await fixture(); assert.equal(f.verified.role, "member");
  await f.storage.roomIdentities.transition(f.scope, f.admin, 1, { type: "grant-presenter", targetParticipantId: f.member.participantId });
  const payload = await readParticipantSessionViewV2(f.storage, f.verified, f.now);
  assert.equal(payload.authorityRevision, 2); assert.equal(payload.participant.role, "presenter");
  assert.equal(payload.participant.access.canStartScreenShare, true);
  assert.equal(payload.state.presenterParticipantId, f.member.participantId);
  assert.equal(payload.slots.presenter?.displayName, "Member");
  assert.equal(payload.slots.host?.participantId, f.host.participantId);
  for (const field of ["token", "identityCredential", "sessionId", "identityId", "authEpoch"]) assert.equal(field in payload, false);
  assert.deepEqual(Object.keys(payload.state).sort(), ["endedAt", "hostParticipantId", "lockedAt", "presenterParticipantId"]);
  assert.ok(!JSON.stringify(payload).includes(f.member.identityId));
});

test("v2 view rejects a revoked subject and does not publish partial slot data", async () => {
  const f = await fixture(); await f.storage.roomIdentities.revoke(f.scope, f.member.identityId, f.member.authEpoch);
  await assert.rejects(readParticipantSessionViewV2(f.storage, f.verified, f.now), error => error instanceof IdentityBoundaryError
    && error.status === 409 && error.reason === "identity_recovery_required");
});

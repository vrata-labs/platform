import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStorage } from "../storage.js";
import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomIdentityService } from "./service.js";
import { resolveRoomRequestV2 } from "./http-authority.js";
import { IdentityBoundaryError } from "./legacy-boundary.js";
import type { RoomIdentityProof } from "./contracts.js";
import { assertParticipantViewDeadline, readParticipantSessionViewV2, releaseParticipantSessionViewV2 } from "./participant-view-v2.js";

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

test("v2 view pins the original MAC deadline across an awaited lookup", async t => {
  const f = await fixture(), original = f.storage.roomIdentities.resolveView;
  const deadline = Math.floor(f.now() / 1000) + 1; f.verified.expiresAtSeconds = deadline;
  t.mock.method(f.storage.roomIdentities, "resolveView", async (proof: RoomIdentityProof) => {
    const view = await original(proof);
    f.verified.expiresAtSeconds += 1000; f.setTime(deadline * 1000); return view;
  });
  await assert.rejects(readParticipantSessionViewV2(f.storage, f.verified, f.now), error => error instanceof IdentityBoundaryError
    && error.status === 401 && error.reason === "identity_session_expired");
});

test("v2 view rejects a revoked subject and does not publish partial slot data", async () => {
  const f = await fixture(); await f.storage.roomIdentities.revoke(f.scope, f.member.identityId, f.member.authEpoch);
  await assert.rejects(readParticipantSessionViewV2(f.storage, f.verified, f.now), error => error instanceof IdentityBoundaryError
    && error.status === 409 && error.reason === "identity_recovery_required");
});

test("view storage failures and invalid clocks become a fixed unavailable boundary", async t => {
  const f = await fixture();
  t.mock.method(f.storage.roomIdentities, "resolveView", async () => { throw new Error("private-database-address"); });
  await assert.rejects(readParticipantSessionViewV2(f.storage, f.verified, f.now), error => error instanceof IdentityBoundaryError
    && error.status === 503 && error.reason === "identity_authority_unavailable");
  assert.throws(() => assertParticipantViewDeadline(100, () => NaN), error => error instanceof IdentityBoundaryError && error.status === 503);
});

test("memory releases a standard host's protected roster in the same turn as its authority read", async () => {
  const f = await fixture();
  await f.storage.roomIdentities.assignFirstOwner(f.scope, f.admin, f.member.participantId, 1);
  const verified = await f.verify(f.host);
  const guard = { ...verified.identity, expiresAtSeconds: verified.expiresAtSeconds, permission: "room.join" } as const;
  await f.storage.withRoomIdentityEffect(guard, async scoped => {
    const events: string[] = [];
    const transfer = Promise.resolve().then(() => {
      events.push("transfer");
      return f.storage.roomIdentities.transition(f.scope, f.admin, 2, { type: "transfer-host", targetParticipantId: f.member.participantId });
    });
    const release = releaseParticipantSessionViewV2(scoped, verified, view => {
      assert.deepEqual(view.removeOnlyProtectedParticipantIds, [f.member.participantId]);
      events.push("release");
    });
    await Promise.all([transfer, release]);
    assert.deepEqual(events, ["release", "transfer"]);
  });
  await f.storage.withRoomIdentityEffect(guard, scoped => releaseParticipantSessionViewV2(scoped, verified, view => {
    assert.equal(view.participant.role, "member");
    assert.equal(view.removeOnlyProtectedParticipantIds, undefined);
  }));
});

test("v2 view sends removal-only protection to a standard host and keeps personal and managed rooms unchanged", async () => {
  const storage = new MemoryStorage();
  await storage.identityProtocol.raise(2);
  const secret = "owned-participant-view-signing-secret-32-bytes";
  const admin = { actorType: "admin-token", actorId: "owned-admin", role: "admin" } as const;
  const codec = createRoomIdentityCodec(secret);
  const create = (room: { tenantId: string; roomId: string }, displayName: string) => storage.roomIdentities.create({ ...room, displayName,
    baseRole: "member", provenance: { kind: "invite", inviteId: randomUUID(), role: "member" } });
  const session = (record: Awaited<ReturnType<typeof create>>, room: { tenantId: string; roomId: string }) => ({ actorType: "room-session" as const,
    proof: record, expiresAtSeconds: codec.verify(codec.sign(record), room)!.expiresAtSeconds });
  const payloadFor = async (record: Awaited<ReturnType<typeof create>>, room: { tenantId: string; roomId: string }) => {
    const issued = await createRoomIdentityService(storage.roomIdentities, secret).issueSession(codec.sign(record), room);
    const verified = (await resolveRoomRequestV2({ storage, secret, token: issued.sessionToken, expectedRoomId: room.roomId }))!;
    const payload = await readParticipantSessionViewV2(storage, verified);
    return { remove: payload.removeProtectedParticipantIds, removeOnly: payload.removeOnlyProtectedParticipantIds?.sort() };
  };

  const standard = await storage.createAdministrativeRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Standard view" });
  const [owner, administrator, host] = await Promise.all(["Owner", "Administrator", "Host"].map(name => create(standard, name)));
  await storage.roomIdentities.assignFirstOwner(standard, admin, owner.participantId, 0);
  await storage.roomAdministrators.execute(session(owner, standard), { type: "assign", participantId: administrator.participantId, expectedRevision: 0 });
  await storage.roomIdentities.transition(standard, admin, 1, { type: "transfer-host", targetParticipantId: host.participantId });
  assert.deepEqual(await payloadFor(host, standard), { remove: undefined, removeOnly: [administrator.participantId, owner.participantId].sort() });

  const personal = await storage.createPersonalOwnedRoom({ tenantId: "demo-tenant", templateId: "personal-workspace-basic", name: "Personal view", displayName: "Owner" });
  const [personalAdministrator, personalHost] = await Promise.all(["Administrator", "Host"].map(name => create(personal.room, name)));
  await storage.roomAdministrators.execute(session(personal.identity, personal.room),
    { type: "assign", participantId: personalAdministrator.participantId, expectedRevision: 0 });
  const personalRevision = (await storage.roomIdentities.resolveView(personal.identity))!.authority.revision;
  await storage.roomIdentities.transition(personal.room, admin, personalRevision, { type: "transfer-host", targetParticipantId: personalHost.participantId });
  assert.deepEqual(await payloadFor(personalHost, personal.room),
    { remove: [personalAdministrator.participantId], removeOnly: undefined });

  const managed = await storage.createManagedRoom({ roomId: randomUUID(), tenantId: "pt_01JBQ7Z8K3M4N5P6Q7R8S9T0VW", name: "Managed view" }, {
    managedBy: "portal:stage", kind: "reference", accessUntil: new Date(Date.now() + 3_600_000).toISOString(), graceSeconds: 0, operationId: randomUUID() });
  const [managedHost] = await Promise.all(["Host", "Member"].map(name => create(managed, name)));
  await storage.roomIdentities.transition(managed, admin, 0, { type: "transfer-host", targetParticipantId: managedHost.participantId });
  assert.deepEqual(await payloadFor(managedHost, managed), { remove: undefined, removeOnly: undefined });
});

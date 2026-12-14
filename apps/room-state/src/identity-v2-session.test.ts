import assert from "node:assert/strict";
import test from "node:test";
import { getRoomPermissions } from "@vrata/shared-types";
import { latestVerifiedRoomSession, latestVerifiedParticipantAuthority } from "./identity-v2-session.js";
import { SocketAuthorityError } from "./identity-boundary.js";

const session = {
  tenantId: "tenant", roomId: "room", participantId: "server-id", identityId: "server-identity",
  displayName: "Participant", authEpoch: 1, sessionId: "session", expiresAtSeconds: Math.floor(Date.now() / 1000) + 600,
  authorityRevision: 1, role: "member", permissions: getRoomPermissions("member")
};

test("a delayed old role cannot overwrite a newer authority revision or another identity epoch", () => {
  const member = { ...session, role: "member" as const, permissions: getRoomPermissions("member"), authorityRevision: 1 };
  const host = { ...session, role: "host" as const, permissions: getRoomPermissions("host"), authorityRevision: 2 };
  assert.deepEqual(latestVerifiedRoomSession(null, member), member);
  assert.deepEqual(latestVerifiedRoomSession(member, host), host);
  assert.deepEqual(latestVerifiedRoomSession(host, member), host, "a slow poll cannot reinstate old membership");
  assert.throws(() => latestVerifiedRoomSession(host, { ...host, authEpoch: 2 }),
    error => error instanceof SocketAuthorityError && error.closeCode === 1008);
  assert.throws(() => latestVerifiedRoomSession(host, { ...host, role: "member", permissions: getRoomPermissions("member") }),
    error => error instanceof SocketAuthorityError && error.closeCode === 1013);
});

test("participant authority is shared across sessions but never across principals or older epochs", () => {
  const prior = latestVerifiedParticipantAuthority(undefined, { ...session, role: "member", authorityRevision: 6 });
  const oldHost = { ...session, sessionId: "other", authorityRevision: 5, role: "host" as const, permissions: getRoomPermissions("host") };
  assert.equal(latestVerifiedParticipantAuthority(prior, oldHost), prior);
  for (const invalid of [{ ...oldHost, tenantId: "other" }, { ...oldHost, identityId: "other" }, { ...oldHost, authEpoch: 0 }]) {
    assert.throws(() => latestVerifiedParticipantAuthority(prior, invalid), error => error instanceof SocketAuthorityError && error.closeCode === 1008);
  }
  const newerEpoch = latestVerifiedParticipantAuthority(prior, { ...session, role: "member", authEpoch: 2, authorityRevision: 1 });
  assert.equal(newerEpoch.authEpoch, 2);
  assert.throws(() => latestVerifiedParticipantAuthority(newerEpoch, { ...oldHost, authorityRevision: 99 }),
    error => error instanceof SocketAuthorityError && error.closeCode === 1008);
  assert.equal("sessionId" in newerEpoch, false, "shared authority must not retain another socket's continuity proof");
});

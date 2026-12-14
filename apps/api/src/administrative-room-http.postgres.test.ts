import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { REMOTE_BROWSER_ROOM_POLICY_PATH } from "@vrata/shared-types";
import { AUTHOR_HTTP_INTERNAL_TOKEN, startAuthorHttpFixture, authorHttpBearer, type AuthorHttpResponse } from "./plugins/author-http.test-helper.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 120_000 };
function noGrant(response: AuthorHttpResponse) {
  for (const value of ["identityCredential", '"token"', "rs2.", "ri2.", "sessionId"]) assert.equal(response.bytes.toString().includes(value), false);
}

test("only the room administrator can read or change the browser URL policy of a saved private room", postgres, async t => {
  const h = await startAuthorHttpFixture(t, 2, false, false, {});
  const { room, host } = await h.room();
  const member = await h.session(room.roomId);
  const other = await h.room();
  const path = `/api/rooms/${room.roomId}`;
  const read = (headers: Record<string, string> = h.adminHeaders, roomPath = path) => h.request(roomPath, "GET", headers);
  const patch = (body: unknown, headers: Record<string, string> = h.adminHeaders, roomPath = path) => h.request(roomPath, "PATCH", headers, body);
  const control = async (token: string) => {
    const result = await h.request(`${path}/session-control`, "GET", authorHttpBearer(token));
    assert.equal(result.status, 200);
    return result.json<{ participant: { role: string; permissions: string[] } }>().participant;
  };
  const policy = { remoteBrowserUrlPolicy: "public-https" };
  const decide = (roomId = room.roomId, headers = { "x-vrata-internal-token": AUTHOR_HTTP_INTERNAL_TOKEN }) =>
    h.request(REMOTE_BROWSER_ROOM_POLICY_PATH, "POST", headers, { roomId });
  assert.equal((await read()).json().remoteBrowserUrlPolicy, "allowlist");
  assert.deepEqual((await decide()).json(), { roomId: room.roomId, mode: "allowlist" });
  assert.equal((await patch(policy)).status, 400);
  assert.equal((await patch({ visibility: "unlisted", ...policy })).status, 400);
  assert.equal((await patch({ remoteBrowserUrlPolicy: null })).status, 400);
  assert.equal((await read()).json().visibility, "public");

  assert.equal((await patch({ visibility: "private" })).status, 200);
  const permissions = await Promise.all([control(host.token), control(member.token)]);
  assert.deepEqual(permissions.map(participant => participant.role), ["host", "member"]);
  const changed = await patch(policy);
  assert.equal(changed.status, 200);
  assert.equal(changed.json().remoteBrowserUrlPolicy, "public-https");
  assert.equal((await read()).json().remoteBrowserUrlPolicy, "public-https");
  const grant = (await decide()).json();
  assert.deepEqual(grant, { roomId: room.roomId, tenantId: room.tenantId, mode: "public-https",
    policyRevision: (await h.storage.getRoomForRemoteBrowser(room.roomId))?.policyRevision, validForMs: 10_000 });
  assert.deepEqual((await decide(other.room.roomId)).json(), { roomId: other.room.roomId, mode: "allowlist" });
  assert.equal((await decide("unknown-room")).status, 403);
  for (const token of [host.token, member.token]) {
    const headers = authorHttpBearer(token);
    const details = await read(headers);
    assert.equal(details.status, 200);
    assert.equal(details.json().remoteBrowserUrlPolicy, undefined);
    assert.equal((await patch({ remoteBrowserUrlPolicy: "allowlist" }, headers)).status, 403);
    assert.equal((await h.request(REMOTE_BROWSER_ROOM_POLICY_PATH, "POST", headers, { roomId: room.roomId })).status, 403);
  }
  assert.deepEqual(await Promise.all([control(host.token), control(member.token)]), permissions);
  const stale = await h.held(room.roomId, () => patch(policy), async client => {
    await client.query("update rooms set visibility='unlisted' where room_id=$1", [room.roomId]);
  });
  assert.deepEqual([stale.status, stale.json().error], [409, "room_visibility_changed"]);
  const afterRace = (await read()).json();
  assert.deepEqual([afterRace.visibility, afterRace.remoteBrowserUrlPolicy], ["unlisted", "allowlist"]);
  assert.deepEqual((await decide()).json(), { roomId: room.roomId, mode: "allowlist" });
  assert.equal((await patch({ visibility: "private", ...policy })).status, 200);
  assert.notEqual((await decide()).json().policyRevision, grant.policyRevision);
  await h.storage.updateRoom(room.roomId, { status: "disabled" });
  assert.equal((await decide()).status, 403);
  assert.equal((await read()).json().remoteBrowserUrlPolicy, "public-https");
  assert.equal((await read(h.adminHeaders, `/api/rooms/${other.room.roomId}`)).json().remoteBrowserUrlPolicy, "allowlist");
  const virtual = await patch({ visibility: "private", ...policy }, h.adminHeaders, `/api/rooms/virtual-${randomUUID()}`);
  assert.equal(virtual.status, 404);
  await h.storage.transitionReferenceTemplateCatalog("active");
  const reference = await h.storage.createRoom({ name: "Reference private room", templateId: "meeting-room-basic", visibility: "private" });
  assert.equal((await patch(policy, h.adminHeaders, `/api/rooms/${reference.roomId}`)).status, 400);
});

test("floor2 personal reference provisioning requires invited identity and explicit Owner handoff, not raw IDs", postgres, async t => {
  const h = await startAuthorHttpFixture(t, 2, false, true);
  await h.storage.transitionReferenceTemplateCatalog("active");
  const input = { roomId: `personal-${randomUUID()}`, tenantId: "demo-tenant", templateId: "personal-room-basic", name: "Proof-bound recipient" };
  const create = (extra: Record<string, unknown> = {}) => h.request("/api/rooms", "POST", h.adminHeaders, { ...input, ...extra });
  for (const extra of [{ ownerParticipantId: "public-owner" }, { sessionControl: { hostParticipantId: "raw-host" } },
    { sessionControl: { presenterParticipantId: "raw-presenter" } }]) {
    const refused = await create(extra); assert.equal(refused.status, 409); noGrant(refused); assert.equal(await h.storage.getRoom(input.roomId), null);
  }
  const result = await create({ ownerParticipantId: null }); assert.equal(result.status, 201); noGrant(result);
  const room = result.json<{ roomId: string; roomType: string; ownerParticipantId: string | null; visibility: string; guestAllowed: boolean }>();
  assert.deepEqual([room.roomType, room.ownerParticipantId, room.visibility, room.guestAllowed], ["personal", null, "private", false]);
  assert.equal(await h.storage.hasRoomIdentityAuthority(room.roomId), false);
  const item = async (headers: Record<string, string> = h.adminHeaders) => {
    const value = await h.request(`/api/rooms/${room.roomId}`, "GET", headers); assert.equal(value.status, 200);
    return value.json<{ ownerParticipantId: string | null; currentOwnerParticipantId?: string | null }>();
  };
  const createdView = await item();
  assert.deepEqual([createdView.ownerParticipantId, createdView.currentOwnerParticipantId], [null, null]);
  const recipient = await h.session(room.roomId, "member");
  const authority = await h.storage.roomIdentities.authority({ tenantId: input.tenantId, roomId: room.roomId }); assert.ok(authority);
  assert.equal(authority.hostIdentityId, null); assert.equal(authority.ownerIdentityId, null);
  const handoff = await h.request(`/api/rooms/${room.roomId}/owner/transfer`, "POST", h.adminHeaders,
    { participantId: recipient.participantId, expectedRevision: authority.revision });
  assert.equal(handoff.status, 200);
  const ownerView = await item();
  assert.deepEqual([ownerView.ownerParticipantId, ownerView.currentOwnerParticipantId], [null, recipient.participantId]);
  assert.equal("currentOwnerParticipantId" in await item(authorHttpBearer(recipient.token)), false);
  assert.equal((await h.request("/api/rooms", "GET", h.adminHeaders)).bytes.toString().includes("currentOwnerParticipantId"), false);
  const explicit = await h.request(`/api/rooms/${room.roomId}/invites`, "POST", h.adminHeaders, { role: "member", expiresInSeconds: 3600 });
  assert.equal(explicit.status, 201);
  const invited = await h.admit(room.roomId, { inviteToken: new URL(explicit.json<{ inviteLink: string }>().inviteLink).searchParams.get("invite") });
  assert.equal(invited.status, 200);
  assert.deepEqual([invited.json().role, invited.json().isOwner], ["member", false]);
  await h.request(`/api/rooms/${room.roomId}`, "PATCH", h.adminHeaders, { currentOwnerParticipantId: "forged-current-owner" });
  assert.equal((await item()).currentOwnerParticipantId, recipient.participantId);
  const control = await h.request(`/api/rooms/${room.roomId}/session-control`, "GET", authorHttpBearer(recipient.token));
  assert.equal(control.status, 200); const projection = control.json<{ participant: { role: string; isOwner: boolean }; state: { hostParticipantId: string | null } }>();
  assert.deepEqual([projection.participant.role, projection.participant.isOwner, projection.state.hostParticipantId], ["member", true, null]);
  for (const change of [{ name: "Renamed unowned reference" }, { theme: { primaryColor: "#111111", accentColor: "#222222" } }, { ownerParticipantId: null }]) {
    assert.equal((await h.request(`/api/rooms/${room.roomId}`, "PATCH", h.adminHeaders, change)).status, 200);
  }
  assert.equal((await h.request(`/api/rooms/${room.roomId}/disable`, "POST", h.adminHeaders)).status, 200);
  assert.equal((await h.request(`/api/rooms/${room.roomId}/enable`, "POST", h.adminHeaders)).status, 200);
  assert.equal((await h.request(`/api/rooms/${room.roomId}`, "PATCH", h.adminHeaders, { ownerParticipantId: recipient.participantId })).status, 409);
  assert.equal((await h.request(`/api/rooms/${room.roomId}`, "PATCH", h.adminHeaders, { sessionControl: { hostParticipantId: recipient.participantId } })).status, 409);
  const row = (await h.pool.query("select owner_participant_id from rooms where room_id=$1", [room.roomId])).rows[0];
  assert.equal(row.owner_participant_id, null);
  const session = await h.request("/api/control-plane/session", "GET", h.adminHeaders);
  assert.equal(session.json().minimumIdentityProtocol, 2);
});

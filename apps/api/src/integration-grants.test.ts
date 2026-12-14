import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createRoomIdentityCodec } from "@vrata/shared-types/identity-credential";
import { createRoomSessionV2Codec } from "@vrata/shared-types/room-session-v2";

import { admitV2RoomSession } from "./identity/http-admission.js";
import { resolveRoomRequestV2 } from "./identity/http-authority.js";
import { createIntegrationRoutes } from "./integration-routes.js";
import { completeGrantRevocation } from "./grant-revocation.js";
import { exchangeRoomGrant } from "./room-grant-exchange.js";
import { MemoryStorage } from "./storage.js";
import { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion, type IntegrationTestKey } from "./testing/integration-assertions.js";

const stage = createIntegrationTestKey("portal-stage-1", "portal:stage");
const prod = createIntegrationTestKey("portal-prod-1", "portal:prod");
const secret = "integration-grants-state-secret-0123456789";
process.env.VRATA_PORTAL_MANAGED = "true";
process.env.VRATA_INTEGRATION_KEYS = integrationKeysEnv([stage, prod]);
process.env.VRATA_DEMO_POLICIES = JSON.stringify([{ policyId: "qa-demo-v1", templates: ["meeting-room-basic"], absoluteLifetimeSeconds: 1800, idleTimeoutSeconds: 600,
  maxParticipants: 2, features: { voice: true, screenShare: false, documents: false, upload: false, remoteBrowser: false } }]);
process.env.RUNTIME_BASE_URL = "https://app.example.test";

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const tenantId = () => `pt_${Array.from({ length: 26 }, () => ULID_ALPHABET[randomInt(ULID_ALPHABET.length)]).join("")}`;
const key = () => `key_${randomUUID().replaceAll("-", "")}`;
const future = (seconds = 1200) => new Date(Date.now() + seconds * 1000).toISOString();

async function harness() {
  const storage = new MemoryStorage();
  await storage.transitionReferenceTemplateCatalog("active");
  const accessChanged: string[] = [];
  const route = createIntegrationRoutes({ getRequestId: () => `req_${randomUUID()}`, logEvent: () => undefined, stateSecret: () => secret,
    accessChanged: roomId => accessChanged.push(roomId) });
  const server = createServer((request, response) => {
    const pending = route(request, response, request.method ?? "GET", new URL(request.url ?? "/", "http://platform.internal"), storage);
    if (!pending) return void response.writeHead(418).end();
    pending.catch(error => { if (!response.headersSent) response.writeHead(500).end(String(error)); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function call(method: string, path: string, input: { body?: unknown; idempotencyKey?: string; as?: IntegrationTestKey; scope?: string[] } = {}) {
    const headers: Record<string, string> = { "content-type": "application/json",
      authorization: `Bearer ${signIntegrationAssertion(input.as ?? stage, input.scope ? { scope: input.scope } : {})}` };
    if (input.idempotencyKey) headers["idempotency-key"] = input.idempotencyKey;
    const response = await fetch(`${baseUrl}${path}`, { method, headers, body: input.body === undefined ? undefined : JSON.stringify(input.body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as Record<string, any> : null };
  }
  async function room(body: Record<string, unknown>, as = stage) {
    const tenant = tenantId();
    assert.equal((await call("PUT", `/integration/v1/tenants/${tenant}`, { body: { displayName: "Acme" }, idempotencyKey: key(), as })).status, 200);
    const created = await call("POST", `/integration/v1/tenants/${tenant}/rooms`, { body: { template: { templateId: "meeting-room-basic", version: "2.0.0" }, name: "Room", accessUntil: future(), ...body }, idempotencyKey: key(), as });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return { tenant, roomId: created.body!.roomId as string, room: created.body!, path: `/integration/v1/tenants/${tenant}/rooms/${created.body!.roomId}` };
  }
  return { storage, call, room, accessChanged, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test("account grants: one participant per account on every device, first host only, and a revoke ends the account's access", async () => {
  const h = await harness();
  try {
    await h.storage.identityProtocol.raise(2);
    const meeting = await h.room({ kind: "reference", visibility: "unlisted" });
    const [owner, colleague] = ["acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VW", "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VX"];
    const issue = async (role: string, subject: string) => {
      const grant = await h.call("POST", `${meeting.path}/grants`, { body: { role, purpose: "visit", subject }, idempotencyKey: key() });
      assert.equal(grant.status, 201, JSON.stringify(grant.body));
      assert.deepEqual([grant.body!.role, grant.body!.subject, grant.body!.maxUses], [role, subject, 1]);
      return { grantId: grant.body!.grantId as string, code: new URL(grant.body!.entryUrl).hash.slice("#grant=".length) };
    };
    const exchange = async (code: string) => exchangeRoomGrant({ storage: h.storage, secret, requestId: "req_account", reserveAdmission: async () => true,
      payload: { roomId: meeting.roomId, code, displayName: "Account" } });
    const scope = { tenantId: meeting.tenant, roomId: meeting.roomId };

    const ownerGrant = await issue("host", owner);
    const host = await exchange(ownerGrant.code);
    assert.equal(host.status, 200, JSON.stringify(host.body));
    assert.match(host.body.participantId as string, /^acct_[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.deepEqual([host.body.role, JSON.stringify(host.body).includes(owner)], ["host", false], "the subject stays inside the platform");
    const laptop = await exchange((await issue("host", owner)).code);
    assert.deepEqual([laptop.body.participantId, laptop.body.role], [host.body.participantId, "host"], "a second device is the same participant");
    const member = await exchange((await issue("host", colleague)).code);
    assert.deepEqual([member.status, member.body.role], [200, "member"], "a later host grant does not take the room");
    assert.notEqual(member.body.participantId, host.body.participantId);

    // Revoking one grant of the account ends its access: both devices, and its other open grants.
    const unused = await issue("member", owner);
    const revoked = await h.call("POST", `${meeting.path}/grants/${ownerGrant.grantId}/revoke`, { body: { reason: "left the team" }, idempotencyKey: key() });
    assert.equal(revoked.status, 200);
    for (const credential of [host.body.identityCredential, laptop.body.identityCredential]) {
      const current = await h.storage.roomIdentities.resolve(createRoomIdentityCodec(secret).verify(credential, scope)!);
      assert.equal(current, null);
    }
    assert.deepEqual([(await exchange(unused.code)).status, (await h.storage.getManagedRoomGrant(unused.grantId))?.revokedAt !== null], [410, true]);
    assert.equal((await h.storage.listIncompleteManagedGrantRevocations()).every(grant => grant.grantId !== ownerGrant.grantId), true);
    assert(await h.storage.roomIdentities.resolve(createRoomIdentityCodec(secret).verify(member.body.identityCredential, scope)!), "another account keeps its access");

    // A new grant after the revoke is a new participant without the host it had.
    const back = await exchange((await issue("host", owner)).code);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.notEqual(back.body.participantId, host.body.participantId);
    assert.equal(back.body.role, "member");
  } finally {
    await h.close();
  }
});

test("a guest of a grant never becomes host, by the host's transfer or an administrator's", async () => {
  const h = await harness();
  try {
    await h.storage.identityProtocol.raise(2);
    const meeting = await h.room({ kind: "reference", visibility: "unlisted" });
    const scope = { tenantId: meeting.tenant, roomId: meeting.roomId };
    const enter = async (body: Record<string, unknown>) => {
      const grant = await h.call("POST", `${meeting.path}/grants`, { body: { purpose: "visit", ...body }, idempotencyKey: key() });
      assert.equal(grant.status, 201, JSON.stringify(grant.body));
      const entry = await exchangeRoomGrant({ storage: h.storage, secret, requestId: "req_host", reserveAdmission: async () => true,
        payload: { roomId: meeting.roomId, code: new URL(grant.body!.entryUrl).hash.slice("#grant=".length) } });
      assert.equal(entry.status, 200, JSON.stringify(entry.body));
      const { identityCredential, sessionToken } = entry.body;
      const proof = createRoomIdentityCodec(secret).verify(identityCredential, scope);
      assert.ok(proof);
      const state = await resolveRoomRequestV2({ storage: h.storage, secret, token: sessionToken });
      assert.equal(state?.role, entry.body.role);
      const renewed = await admitV2RoomSession({ storage: h.storage, room: state!.room, secret,
        payload: { ...scope, identityProtocolVersion: 2, identityCredential }, hashInvite: () => assert.fail("not an invite") });
      assert.equal(renewed.status, 200);
      assert.ok(createRoomIdentityCodec(secret).verify(renewed.body.identityCredential, scope));
      assert.ok(createRoomSessionV2Codec(secret).verify(renewed.body.token, scope));
      return { participantId: proof.participantId, proof };
    };
    const host = await enter({ role: "host", subject: "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VW" });
    const member = await enter({ role: "member", subject: "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VX" });
    const guest = await enter({ role: "guest" });
    const expiresAtSeconds = Math.floor(Date.now() / 1000) + 600;
    const revision = (await h.storage.roomIdentities.authority(scope))!.revision;
    await assert.rejects(h.storage.roomIdentities.transferHost({ ...host.proof, expiresAtSeconds }, guest.proof.identityId, revision), /identity_forbidden/);
    for (const actor of [{ actorType: "room-session" as const, proof: host.proof, expiresAtSeconds }, { actorType: "admin-token" as const, actorId: "operator", role: "admin" as const }]) {
      await assert.rejects(h.storage.roomIdentities.transition(scope, actor, revision, { type: "transfer-host", targetParticipantId: guest.participantId }), /identity_forbidden/);
    }
    // The host hands over to an account instead.
    await h.storage.roomIdentities.transition(scope, { actorType: "room-session", proof: host.proof, expiresAtSeconds }, revision, { type: "transfer-host", targetParticipantId: member.participantId });
    assert.deepEqual([(await h.storage.roomIdentities.resolve(member.proof))!.role, (await h.storage.roomIdentities.resolve(guest.proof))!.role], ["host", "guest"]);
  } finally {
    await h.close();
  }
});

test("an account revoke has one boundary: late finishers, stalled exchanges and repeats never reach a later entry", async () => {
  const h = await harness();
  try {
    await h.storage.identityProtocol.raise(2);
    const meeting = await h.room({ kind: "reference", visibility: "unlisted" });
    const scope = { tenantId: meeting.tenant, roomId: meeting.roomId };
    const subject = "acct_01JBQ7Z8K3M4N5P6Q7R8S9T0VW";
    const issue = async () => {
      const grant = await h.call("POST", `${meeting.path}/grants`, { body: { role: "member", purpose: "visit", subject }, idempotencyKey: key() });
      assert.equal(grant.status, 201, JSON.stringify(grant.body));
      return { grantId: grant.body!.grantId as string, code: new URL(grant.body!.entryUrl).hash.slice("#grant=".length) };
    };
    const exchange = (code: string, storage = h.storage) => exchangeRoomGrant({ storage, secret, requestId: "req_boundary", reserveAdmission: async () => true,
      payload: { roomId: meeting.roomId, code } });
    const revoke = (grantId: string) => h.call("POST", `${meeting.path}/grants/${grantId}/revoke`, { body: {}, idempotencyKey: key() });
    const active = async (entry: Awaited<ReturnType<typeof exchange>>) =>
      (await h.storage.roomIdentities.resolve(createRoomIdentityCodec(secret).verify(entry.body.identityCredential, scope)!)) !== null;

    // The credentials never carry the subject.
    const first = await exchange((await issue()).code);
    for (const credential of [first.body.identityCredential, first.body.sessionToken] as string[]) {
      assert.equal(Buffer.from(credential.split(".")[1]!, "base64url").toString("utf8").includes(subject), false);
    }

    // Revoking an unused grant ends the generation at once; the finisher of the used grant comes later.
    const unused = await issue();
    assert.equal((await revoke(unused.grantId)).status, 200);
    assert.equal(await active(first), false);
    const later = await exchange((await issue()).code);
    assert.equal(later.status, 200);
    assert.notEqual(later.body.participantId, first.body.participantId);
    for (const pending of await h.storage.listIncompleteManagedGrantRevocations()) await completeGrantRevocation(h.storage, pending);
    assert.equal(await active(later), true, "a late finisher of the earlier revoke leaves the later entry");

    // A repeat of the first revoke with another key takes no grant issued since.
    const spare = await issue();
    assert.equal((await revoke(unused.grantId)).status, 200);
    assert.equal((await h.storage.getManagedRoomGrant(spare.grantId))?.revokedAt, null);

    // An exchange stalled after its grant was consumed: the revoke and a new entry happen meanwhile.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let consumed!: () => void;
    const reached = new Promise<void>(resolve => { consumed = resolve; });
    const stalling = new Proxy(h.storage, { get(target, property, receiver) {
      if (property === "consumeManagedRoomGrant") {
        return async (...args: Parameters<typeof target.consumeManagedRoomGrant>) => { const result = await target.consumeManagedRoomGrant(...args); consumed(); await gate; return result; };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    } }) as typeof h.storage;
    const stalled = exchange(spare.code, stalling);
    await reached;
    assert.equal((await revoke(spare.grantId)).status, 200);
    assert.equal(await active(later), false);
    const newest = await exchange((await issue()).code);
    release();
    assert.deepEqual([(await stalled).status, await active(newest)], [410, true], "the stalled exchange does not withdraw a generation it did not create");
    for (const pending of await h.storage.listIncompleteManagedGrantRevocations()) await completeGrantRevocation(h.storage, pending);
    assert.equal(await active(newest), true);

    // A failed link of an account entry withdraws nothing: the next device resumes the same participant.
    let failNext = true;
    const flaky = new Proxy(h.storage, { get(target, property, receiver) {
      if (property === "recordManagedRoomGrantIdentity" && failNext) return async () => { failNext = false; throw new Error("link_failed"); };
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    } }) as typeof h.storage;
    const retryable = await issue();
    await assert.rejects(exchange(retryable.code, flaky), /link_failed/);
    assert.equal((await h.storage.getManagedRoomGrant(retryable.grantId))?.usedCount, 0);
    const resumed = await exchange(retryable.code);
    assert.deepEqual([resumed.body.participantId, await active(newest)], [newest.body.participantId, true]);
  } finally {
    await h.close();
  }
});

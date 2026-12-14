import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { initialSurfaceStamp, type PublishedSurface, type SurfaceMark } from "./document-surface-guard-storage.js";
import { surfaceGuardInternalPath } from "./document-surface-guard-http.js";
import { AUTHOR_HTTP_INTERNAL_TOKEN, authorHttpBearer, startAuthorHttpFixture } from "./plugins/author-http.test-helper.js";
import type { RoomDocumentRecord, RoomRecord } from "./storage-contracts.js";

const postgres = { skip: !process.env.VRATA_TEST_POSTGRES_URL && !process.env.CI, timeout: 60_000 };
const surfaceId = "debug-main";
const checksum = "fixture-sha";
type Snapshot = PublishedSurface & { version: 1; assignment: string | null; binding: string; linkedSurfaceId: string | null };
type Applied = { version: 1; assignment: string; binding: string; document: RoomDocumentRecord; restored: RoomDocumentRecord | null; pendingSurfaceId?: string };

async function fixture(t: TestContext, floor: 1 | 2 = 1, personal = false) {
  let published: PublishedSurface | null = null;
  const peer = createServer((request, response) => {
    assert.equal(request.headers["x-vrata-internal-token"], AUTHOR_HTTP_INTERNAL_TOKEN);
    if (request.url?.startsWith(surfaceGuardInternalPath) && published) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: 1, ...published }));
    } else response.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(peer, "listening");
  t.after(() => new Promise<void>(resolve => peer.close(() => resolve())));
  const h = await startAuthorHttpFixture(t, floor, false, false, {
    authorityUrl: `http://127.0.0.1:${(peer.address() as { port: number }).port}`
  });
  const owned = personal ? await h.request("/api/personal-room", "POST", {}, { identityProtocolVersion: 2, displayName: "Owner" }) : null;
  assert.ok(!owned || owned.status === 201);
  const ownedRoom = owned?.json<{ room: RoomRecord; identityCredential: string }>();
  const room = ownedRoom?.room ?? await h.storage.createRoom({ roomId: randomUUID(), tenantId: "demo-tenant",
    templateId: "meeting-room-basic", name: "Guarded surface" });
  const admission = async () => {
    if (floor === 2) {
      const ownerSession = ownedRoom ? await h.admit(room.roomId, { identityCredential: ownedRoom.identityCredential }) : null;
      assert.ok(!ownerSession || ownerSession.status === 200);
      const host = ownerSession?.json<Awaited<ReturnType<typeof h.session>>>() ?? await h.session(room.roomId, "host");
      const member = await h.session(room.roomId);
      const lifecycle = { room, host };
      if (!personal) await h.transition(lifecycle, `presenters/${member.participantId}/grant`, member);
      return { actorId: member.participantId, token: member.token, lifecycle, member };
    }
    const actorId = randomUUID();
    const { inviteToken } = await h.invite(room.roomId, "host");
    const admitted = await h.request("/api/tokens/state", "POST", {}, { roomId: room.roomId, participantId: actorId, inviteToken });
    assert.equal(admitted.status, 200);
    return { actorId, token: admitted.json<{ token: string }>().token };
  };
  const { actorId, token, lifecycle, member } = await admission();
  const headers = authorHttpBearer(token);
  const makeDoc = async (name: string) => (await h.storage.createRoomDocument({
    roomId: room.roomId, tenantId: room.tenantId, documentId: randomUUID(), checksum,
    filename: `${name}.pdf`, sizeBytes: 4, contentType: "application/pdf", storageKey: `fixture/${name}.pdf`,
    metadata: { kind: "pdf", pageCount: 2 }
  })).documentId;
  const [oldDoc, nextDoc, otherDoc] = await Promise.all(["old", "next", "other"].map(makeDoc));
  const path = (doc: string) => `/api/rooms/${room.roomId}/documents/${doc}/surface`;
  const internal = (body: object) => h.request(surfaceGuardInternalPath, "POST", { "x-vrata-internal-token": AUTHOR_HTTP_INTERNAL_TOKEN }, body);
  async function observe() {
    const reply = await internal({ action: "observe" });
    assert.equal(reply.status, 200, reply.bytes.toString());
    return { observedGeneration: reply.json<{ generation: string }>().generation, instanceId: randomUUID() };
  }
  const activate = (attempt: Awaited<ReturnType<typeof observe>>) => internal({ action: "activate", ...attempt });
  let attempt = await observe();
  let handler: { instanceId: string; generation: string };
  let ordinal = 0;
  async function start() {
    const result = await activate(attempt);
    assert.equal(result.status, 200);
    handler = { instanceId: attempt.instanceId, generation: result.json<{ generation: string }>().generation };
    published = { generation: handler.generation, stamp: initialSurfaceStamp, object: null };
  }
  async function replace() { attempt = await observe(); await start(); }
  const post = (doc: string, action: object) => h.request(`${path(doc)}-guard`, "POST", headers, { ...action, surfaceId });
  const read = (doc: string) => h.request(`${path(doc)}-guard?surfaceId=${surfaceId}`, "GET", headers);
  async function snapshot(doc: string) {
    const result = await read(doc);
    assert.equal(result.status, 200, result.bytes.toString());
    return result.json<Snapshot>();
  }
  const legacy = (doc: string, value: string | null) => h.request(path(doc), "POST", headers, { surfaceId: value });
  const linked = async (doc: string) => (await h.storage.getRoomDocument(room.roomId, doc))?.linkedSurfaceId;
  type MarkDetails = Pick<SurfaceMark, "transition" | "selection" | "cleanupBinding">;
  function prepare(object: PublishedSurface["object"], details?: MarkDetails) {
    const stamp = randomUUID();
    const changes = [{ surfaceId, stamp, previousStamp: published!.stamp, ...details }];
    return { mark: { action: "mark", ...handler, roomId: room.roomId, ordinal: String(++ordinal), changes,
      selectionAuthority: details?.selection || details?.cleanupBinding ? { legacyRole: "host" } : undefined },
      publication: { object, stamp, generation: handler.generation } };
  }
  function publish(surface: PublishedSurface) { published = surface; }
  async function change(object: PublishedSurface["object"], details?: MarkDetails) {
    const update = prepare(object, details);
    const result = await internal(update.mark);
    assert.equal(result.status, 200, result.bytes.toString());
    publish(update.publication);
  }
  const bind = (doc: string, basis: Snapshot, object: NonNullable<PublishedSurface["object"]>, commands: object = {}) =>
    post(doc, { action: "bind", generation: basis.generation, stamp: basis.stamp, binding: basis.binding,
      assignment: basis.assignment, objectId: object.objectId, revision: object.revision, ...commands });
  const unlink = (doc: string, basis: Snapshot, stopCommandId: string) => post(doc, { action: "unlink",
    generation: basis.generation, stamp: basis.stamp, binding: basis.binding, assignment: basis.assignment, stopCommandId });
  const object = (documentId: string | null, revision = 0) =>
    ({ objectId: randomUUID(), type: "pdf-presentation", revision, documentId, checksum: documentId ? checksum : null });
  const transition = (kind: "create" | "stop", commandId: string, value: NonNullable<PublishedSurface["object"]>, owner: string = actorId) =>
    ({ transition: { kind, commandId, actorId: owner, objectId: value.objectId, documentId: value.documentId } });
  return { h, room, actorId, oldDoc, nextDoc, otherDoc, start, replace, observe, activate, read, snapshot, post, legacy, linked, prepare,
    internal, change, publish, bind, unlink, object, transition, token, lifecycle, member, published: () => published!, activation: () => attempt };
}

test("delegated document binding commits only with the current assignment's surface selection", postgres, async t => {
  const f = await fixture(t, 2, true);
  const root = `/api/rooms/${f.room.roomId}`;
  const roster = `${root}/administrators`;
  const ownerHeaders = authorHttpBearer(f.lifecycle!.host.token);
  const delegateHeaders = authorHttpBearer(f.token);
  const assign = async (expectedRevision: number) => {
    const response = await f.h.request(roster, "POST", ownerHeaders, { participantId: f.actorId, expectedRevision });
    assert.equal(response.status, 201);
    return response.json<{ assignment: { assignmentId: string } }>().assignment.assignmentId;
  };
  const verify = await f.h.request("/api/internal/identity-session/verify", "POST", { "x-vrata-internal-token": AUTHOR_HTTP_INTERNAL_TOKEN },
    { roomId: f.room.roomId, participantId: f.actorId, sessionToken: f.token });
  assert.equal(verify.status, 200);
  const authority = verify.json<Record<string, unknown>>();
  const assignmentId = await assign(0);
  assert.equal((await f.h.request(`${root}/documents/${f.oldDoc}/surface`, "POST", ownerHeaders, { surfaceId })).status, 200);
  assert.deepEqual((await f.legacy(f.nextDoc, surfaceId)).json(), { error: "surface_guard_required" });
  assert.deepEqual((await f.legacy(f.oldDoc, null)).json(), { error: "surface_guard_required" });
  await f.start();
  const current = f.object(f.oldDoc, 2);
  await f.change(current);
  const prepare = async (documentId: string, object: NonNullable<PublishedSurface["object"]>) => {
    const reply = await f.bind(documentId, await f.snapshot(documentId), object);
    assert.equal(reply.status, 200, reply.bytes.toString());
    const receipt = reply.json<Applied>();
    assert.equal(receipt.pendingSurfaceId, surfaceId);
    assert.equal(receipt.document.linkedSurfaceId, null);
    const selection = { assignment: receipt.assignment, actorId: f.actorId, objectId: object.objectId, documentId, checksum };
    const next = { ...object, revision: object.revision + 1, documentId, checksum };
    return f.prepare(next, { selection });
  };
  const confirm = (pending: Awaited<ReturnType<typeof prepare>>, generation: string) => f.internal({
    ...pending.mark, action: "mark-administrator", selectionAuthority: undefined,
    delegatedEffect: { actorId: f.actorId, permission: "document.present", authority: { ...authority, roomAdministratorAssignmentId: generation } }
  });
  const first = await prepare(f.nextDoc, current);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], [surfaceId, null]);
  assert.equal((await f.h.request(`${root}/documents/${f.nextDoc}/presentation`, "GET", delegateHeaders)).status, 404);
  assert.equal((await confirm(first, assignmentId)).status, 200);
  assert.deepEqual((await confirm(first, assignmentId)).json(), { status: "marked" });
  f.publish(first.publication);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], [null, surfaceId]);

  const delayed = await prepare(f.otherDoc, first.publication.object!);
  assert.equal((await f.h.request(`${roster}/${assignmentId}/revoke`, "POST", ownerHeaders, { expectedRevision: 1 })).status, 200);
  assert.deepEqual((await confirm(first, assignmentId)).json(), { status: "marked" },
    "revocation does not discard an already committed selection receipt");
  assert.equal((await confirm(delayed, assignmentId)).status, 409);
  const reassigned = await assign(2);
  assert.deepEqual((await confirm(delayed, reassigned)).json(), { status: "selection_changed" });
  assert.deepEqual([await f.linked(f.nextDoc), await f.linked(f.otherDoc)], [surfaceId, null]);

  const basis = await f.snapshot(f.nextDoc);
  const stop = f.prepare(null, f.transition("stop", "stop-selected", first.publication.object!));
  const stopMark = { ...stop.mark, action: "mark-administrator", delegatedEffect: {
    actorId: f.actorId, permission: "surface.stop-object", authority: { ...authority, roomAdministratorAssignmentId: reassigned }
  } };
  assert.equal((await f.internal({ ...stopMark, action: "mark" })).status, 400);
  assert.equal((await f.internal({ ...stopMark, delegatedEffect: undefined })).status, 400);
  assert.deepEqual((await f.internal(stopMark)).json(), { status: "marked" });
  f.publish(stop.publication);
  assert.equal(await f.linked(f.nextDoc), null, "stopping removes the public binding before the browser sends unlink");
  assert.deepEqual((await f.unlink(f.nextDoc, basis, "stop-selected")).json<Applied>().document.linkedSurfaceId, null);
  assert.equal((await f.h.request(`${roster}/${reassigned}/revoke`, "POST", ownerHeaders, { expectedRevision: 3 })).status, 200);
  assert.deepEqual((await f.internal(stopMark)).json(), { status: "marked" }, "an already committed stop survives revocation");
  assert.equal((await f.unlink(f.nextDoc, basis, "stop-selected")).status, 403);
  assert.deepEqual((await f.h.request(`${root}/documents/${f.nextDoc}/presentation`, "GET", delegateHeaders)).json(),
    { error: "presentation_not_active" });
});

test("guarded HTTP: old room-state unavailable, old HTTP remains compatible, rollback checks two independent generations", postgres, async t => {
  const f = await fixture(t);
  assert.equal((await f.read(f.oldDoc)).status, 503, "old room-state publishes no authenticated guard snapshot");
  assert.equal((await f.post(f.nextDoc, { action: "rollback", assignment: randomUUID() })).status, 503);
  assert.equal(await f.linked(f.nextDoc), null);
  assert.equal((await f.legacy(f.oldDoc, surfaceId)).status, 200);
  await f.start();
  const current = f.object(f.oldDoc, 2);
  await f.change(current);
  const b = await f.snapshot(f.nextDoc);
  const assigned = await f.bind(f.nextDoc, b, current);
  assert.equal(assigned.status, 200, assigned.bytes.toString());
  const { assignment, document, pendingSurfaceId } = assigned.json<Applied>();
  assert.equal(pendingSurfaceId, undefined);
  assert.equal(document.linkedSurfaceId, surfaceId);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], [null, surfaceId]);
  assert.deepEqual(document.metadata, { kind: "pdf", pageCount: 2 });
  const ordinary = await f.post(f.nextDoc, { action: "rollback", assignment });
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.json<Applied>().restored?.documentId, f.oldDoc);
  assert.equal((await f.post(f.nextDoc, { action: "rollback", assignment })).status, 409, "one attempt is consumed");

  const retry = (await f.bind(f.nextDoc, await f.snapshot(f.nextDoc), current)).json<Applied>();
  assert.equal((await f.legacy(f.oldDoc, "laptop-screen")).status, 200);
  const displaced = await f.post(f.nextDoc, { action: "rollback", assignment: retry.assignment });
  assert.equal(displaced.status, 200);
  assert.equal(displaced.json<Applied>().restored, null);
  assert.deepEqual([await f.linked(f.oldDoc), await f.linked(f.nextDoc)], ["laptop-screen", null], "other surface has its new link");

  assert.equal((await f.legacy(f.nextDoc, surfaceId)).status, 200);
  const active = { ...current, documentId: f.nextDoc };
  await f.change(active);
  const beforeStop = await f.snapshot(f.nextDoc);
  await f.change(null, f.transition("stop", "addressed-stop", active));
  assert.equal((await f.legacy(f.nextDoc, surfaceId)).status, 200);
  assert.equal((await f.unlink(f.nextDoc, beforeStop, "addressed-stop")).status, 409);
  assert.equal(await f.linked(f.nextDoc), surfaceId, "reassigning the same file is a new assignment");

  await f.change(active, f.transition("create", "from-legacy", active));
  const newStop = await f.snapshot(f.nextDoc);
  await f.change(null, f.transition("stop", "new-stop", active));
  assert.equal((await f.unlink(f.nextDoc, newStop, "new-stop")).status, 200);
  assert.equal(await f.linked(f.nextDoc), null);
});

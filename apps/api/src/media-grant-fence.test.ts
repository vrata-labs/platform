import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MediaBoundaryChanged } from "./identity/effect-write-guard.js";
import { MemoryStorage } from "./storage.js";

test("a managed room's epoch rotation before release refuses the prepared grant", async () => {
  const storage = new MemoryStorage();
  await storage.identityProtocol.raise(2);
  const boundary = (await storage.identityProtocol.mediaBoundary())!;
  const room = await storage.createManagedRoom({ roomId: randomUUID(), tenantId: "pt_01JBQ7Z8K3M4N5P6Q7R8S9T0VW", name: "Room", visibility: "private" }, {
    managedBy: "portal:stage", kind: "reference", accessUntil: new Date(Date.now() + 3_600_000).toISOString(), graceSeconds: 0, operationId: randomUUID() });
  const scope = { tenantId: room.tenantId, roomId: room.roomId }, before = room.managed!.accessEpoch;
  let released = 0;
  await storage.releaseMediaGrant(scope, { codec: 2, namespace: boundary.namespace, accessEpoch: before }, () => { released++; });
  assert.equal(released, 1);
  assert.ok(await storage.rotateManagedRoomEpoch(room.roomId, before, null));
  await assert.rejects(storage.releaseMediaGrant(scope, { codec: 2, namespace: boundary.namespace, accessEpoch: before }, () => { released++; }),
    MediaBoundaryChanged);
  await assert.rejects(storage.releaseMediaGrant(scope, { codec: 2, namespace: boundary.namespace }, () => { released++; }), MediaBoundaryChanged,
    "an unmanaged pin never releases into a managed room");
  assert.equal(released, 1);
});

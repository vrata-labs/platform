import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { MemoryStorage } from "../storage.js";
import { IdentityStorageError, type RoomIdentityMutationProof } from "./contracts.js";

const S0 = 1_800_000_000;
const deadlineSeconds = S0 + 30;

test("direct host mutations cannot fall back to an unbounded proof when its deadline is absent", async () => {
  const memory = new MemoryStorage(() => S0 * 1000);
  const room = await memory.createRoom({ name: "Required possession deadline" });
  const scope = { tenantId: room.tenantId, roomId: room.roomId }, ids = memory.roomIdentities;
  const host = await ids.create({ ...scope, displayName: "Host", baseRole: "member",
    provenance: { kind: "invite", inviteId: randomUUID(), role: "host" } });
  const target = await ids.create({ ...scope, displayName: "Target", baseRole: "member",
    provenance: { kind: "invite", inviteId: randomUUID(), role: "member" } });
  const denied = (error: unknown) => error instanceof IdentityStorageError && error.code === "identity_not_active";
  const missing = { ...host } as unknown as RoomIdentityMutationProof;
  const before = await ids.authority(scope);
  await assert.rejects(ids.claimHost(missing, 0), denied);
  assert.deepEqual(await ids.authority(scope), before);
  await ids.claimHost({ ...host, expiresAtSeconds: deadlineSeconds }, 0);
  const claimed = await ids.authority(scope);
  await assert.rejects(ids.transferHost(missing, target.identityId, 1), denied);
  assert.deepEqual(await ids.authority(scope), claimed);
  await ids.transferHost({ ...host, expiresAtSeconds: deadlineSeconds }, target.identityId, 1);
  assert.equal((await ids.authority(scope))?.hostIdentityId, target.identityId);
});

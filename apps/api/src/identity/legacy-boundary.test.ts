import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStorage } from "../storage.js";
import { createLegacyIdentityBoundary, IdentityBoundaryError } from "./legacy-boundary.js";

const denied = (status: number) => (error: unknown) => error instanceof IdentityBoundaryError && error.status === status;

test("legacy boundary protects bound rooms independently of the global protocol floor", async () => {
  const storage = new MemoryStorage();
  const boundary = createLegacyIdentityBoundary(Promise.resolve(storage));
  await boundary.assertCompatible("demo-room");
  await storage.roomIdentities.create({ tenantId: "demo-tenant", roomId: "demo-room", displayName: "New identity", baseRole: "guest", provenance: { kind: "guest" } });
  await assert.rejects(boundary.assertCompatible("demo-room"), denied(409));
  await boundary.assertCompatible("still-legacy");
  await storage.identityProtocol.raise(2);
  await assert.rejects(boundary.assertCompatible("still-legacy"), denied(409));
  await assert.rejects(boundary.assertCompatible(), denied(409));
  storage.identityProtocol.minimum = async () => { throw new Error("offline"); };
  await assert.rejects(boundary.assertCompatible(), denied(409), "a confirmed floor cannot be lowered by loss of storage");
});

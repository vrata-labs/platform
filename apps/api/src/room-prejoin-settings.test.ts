import assert from "node:assert/strict";
import test from "node:test";

import { createLegacyIdentityBoundary, IdentityBoundaryError } from "./identity/legacy-boundary.js";
import { readPrejoinSettings } from "./room-prejoin-settings.js";
import { resolveRoomTemplateCreate } from "./room-template-policy.js";
import type { RoomRecord } from "./storage.js";
import { MemoryStorage } from "./storage.js";

const upgradeRequired = (error: unknown) => error instanceof IdentityBoundaryError && error.status === 409 && error.reason === "identity_upgrade_required";

// Rooms on the reference catalog carry template settings; the legacy seed templates do not.
async function referenceStorage(floor: 1 | 2) {
  const storage = new MemoryStorage();
  await storage.transitionReferenceTemplateCatalog("active");
  if (floor === 2) await storage.identityProtocol.raise(2);
  const create = async (roomId: string, templateId: string, overrides: Partial<RoomRecord> = {}) => {
    const resolved = await resolveRoomTemplateCreate(storage, { templateId, tenantId: "demo-tenant", name: roomId });
    return storage.createRoom({ ...resolved.input, roomId, ...overrides });
  };
  return { storage, create, boundary: createLegacyIdentityBoundary(Promise.resolve(storage)) };
}

test("floor 2 keeps the identity refusal for private, closed and missing rooms", async () => {
  const { storage, create, boundary } = await referenceStorage(2);
  await create("private", "meeting-room-basic", { visibility: "private" });
  await create("members", "meeting-room-basic", { guestAllowed: false });
  await create("disabled", "meeting-room-basic", { disabledAt: new Date().toISOString() });
  for (const roomId of ["private", "members", "disabled", "missing"]) {
    await assert.rejects(readPrejoinSettings(storage, boundary, roomId), upgradeRequired, roomId);
  }
});

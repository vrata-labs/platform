import assert from "node:assert/strict";
import test from "node:test";

import type { RoomTemplateVersionContractV1 } from "@vrata/shared-types";
import { listProductRoomTemplateVersionContracts, resolveLockedRoomTemplateAssetUrl } from "@vrata/templates";
import {
  bindRoomTemplateMetadata,
  type RoomRecordWithoutTemplateMetadata
} from "./storage-room-records.js";

function room(overrides: Partial<RoomRecordWithoutTemplateMetadata> = {}): RoomRecordWithoutTemplateMetadata {
  return { roomId: "room", tenantId: "tenant", templateId: "template", name: "Room",
    features: { voice: false, spatialAudio: true, screenShare: false }, assetIds: ["asset"], ...overrides };
}

function referenceContract(templateId: string): RoomTemplateVersionContractV1 {
  return listProductRoomTemplateVersionContracts().find(contract => contract.templateId === templateId)!;
}
const personalReference = referenceContract("personal-room-basic");
const lockedScene = (contract: RoomTemplateVersionContractV1) =>
  resolveLockedRoomTemplateAssetUrl(contract.assetLock, contract.assetLock.sceneManifest.path);

function personalRoom(overrides: Partial<RoomRecordWithoutTemplateMetadata> = {}): RoomRecordWithoutTemplateMetadata {
  return room({ templateId: personalReference.templateId, roomType: "personal", visibility: "private", guestAllowed: false,
    sceneBundleUrl: lockedScene(personalReference), ...overrides });
}

test("personal reference binding rejects guest access, non-private exposure and a wrong room type for any owner", () => {
  const cases: Array<[Partial<RoomRecordWithoutTemplateMetadata>, string]> = [
    [{ visibility: "public" }, "invalid_reference_personal_configuration"],
    [{ visibility: "unlisted" }, "invalid_reference_personal_configuration"],
    [{ guestAllowed: true }, "invalid_reference_personal_configuration"],
    [{ roomType: "standard" }, "invalid_reference_room_configuration"],
    [{ sceneBundleUrl: "" }, "invalid_reference_room_configuration"]
  ];
  for (const ownerParticipantId of [null, "owner-123"]) {
    for (const [overrides, message] of cases) {
      assert.throws(() => bindRoomTemplateMetadata(personalRoom({ ownerParticipantId, ...overrides }), personalReference), { message });
    }
  }
  const meeting = referenceContract("meeting-room-basic");
  assert.throws(() => bindRoomTemplateMetadata(personalRoom({ templateId: meeting.templateId, ownerParticipantId: null,
    sceneBundleUrl: lockedScene(meeting) }), meeting), { message: "invalid_reference_room_configuration" });
});

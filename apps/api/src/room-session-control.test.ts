import assert from "node:assert/strict";
import test from "node:test";
import type { RoomRole } from "@vrata/shared-types";
import type { RoomRecord, RoomSessionControlState } from "./storage.js";

import {
  getSessionControlBlockReason} from "./room-session-control.js";

const roles: RoomRole[] = ["guest", "member", "presenter", "host", "admin"];

function room(sessionControl?: RoomSessionControlState, overrides: Partial<RoomRecord> = {}): RoomRecord {
  const features = { voice: true, spatialAudio: true, screenShare: true };
  const theme = { primaryColor: "#000000", accentColor: "#ffffff" };
  return {
    roomId: "room-1", tenantId: "tenant-1", templateId: "meeting-room-basic", templateVersion: "0.1.0",
    templateSnapshot: {
      schemaVersion: 1, templateId: "meeting-room-basic", version: "0.1.0", label: "Test", assetSlots: [],
      roomConfig: {
        roomType: "standard", visibility: "public", guestAllowed: true, sceneBundleUrl: null, features, theme,
        avatarConfig: { avatarsEnabled: true, avatarQualityProfile: "desktop-standard", avatarFallbackCapsulesEnabled: true }
      }
    },
    name: "Room", features, assetIds: [], sessionControl, ...overrides
  };
}

// Synchronous checks restore both variables, including previously absent values.
function withFlags(primary: string | undefined, fallback: string | undefined, check: () => void): void {
  const keys = ["HOST_CONTROLS_ENABLED", "FEATURE_HOST_CONTROLS"] as const;
  const previous = keys.map((key) => process.env[key]);
  try {
    for (const [index, key] of keys.entries()) {
      const value = [primary, fallback][index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    check();
  } finally {
    for (const [index, key] of keys.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("locked rooms admit existing sessions and only host or admin for new sessions", () => withFlags(undefined, undefined, () => {
  const record = room({ lockedAt: "locked", hostParticipantId: "assigned-host" });
  for (const role of roles) {
    assert.equal(getSessionControlBlockReason(record, "participant", role, true), null);
    assert.equal(getSessionControlBlockReason(record, "participant", role, false), role === "host" || role === "admin" ? null : "room_locked");
  }
  // This helper consumes the supplied role; the caller resolves assignments separately.
  assert.equal(getSessionControlBlockReason(record, "assigned-host", "guest", false), "room_locked");
}));

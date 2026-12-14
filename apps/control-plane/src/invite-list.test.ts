import assert from "node:assert/strict";
import test from "node:test";
import type { RoomInviteRecord } from "./index.js";
import { mergeKnownInviteLinks } from "./invite-list.js";

const NOW = Date.parse("2026-10-08T12:00:00.000Z");
const invite = (overrides: Partial<RoomInviteRecord> = {}): RoomInviteRecord => ({
  inviteId: "inv-a", roomId: "room-1", role: "member", waitingRoomEnabled: false,
  createdAt: "2026-10-08T11:00:00.000Z", expiresAt: "2026-10-08T13:00:00.000Z", revokedAt: null, ...overrides
});
const links = (records: RoomInviteRecord[]) => records.map(record => [record.inviteId, record.inviteLink ?? null]);

test("revocation, expiry, deleted or foreign invites never regain a link", () => {
  const previous = [invite({ inviteId: "revoked", inviteLink: "marker:r" }), invite({ inviteId: "expired", inviteLink: "marker:e" }),
    invite({ inviteId: "deleted", inviteLink: "marker:d" }), invite({ inviteId: "moved", roomId: "room-2", inviteLink: "marker:m" }), invite({ inviteId: "live", inviteLink: "marker:l" })];
  const fetched = [invite({ inviteId: "revoked", revokedAt: "2026-10-08T11:30:00.000Z" }), invite({ inviteId: "expired", expiresAt: new Date(NOW).toISOString() }),
    invite({ inviteId: "bad-expiry", expiresAt: "not-a-date", inviteLink: "marker:b" }), invite({ inviteId: "moved" }),
    invite({ inviteId: "foreign", roomId: "room-2", inviteLink: "marker:f" }), invite({ inviteId: "live" }), invite({ inviteId: "unknown" })];
  assert.deepEqual(links(mergeKnownInviteLinks(previous, fetched, "room-1", NOW)), [["revoked", null], ["expired", null], ["bad-expiry", null], ["moved", null], ["foreign", null], ["live", "marker:l"], ["unknown", null]]);
});
test("a room switch cannot carry a secret into a different room even with an equal invite ID", () => {
  assert.deepEqual(links(mergeKnownInviteLinks([invite({ inviteLink: "marker:room-1" })], [invite({ roomId: "room-2" })], "room-2", NOW)), [["inv-a", null]]);
});

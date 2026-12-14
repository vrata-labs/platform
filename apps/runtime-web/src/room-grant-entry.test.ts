import assert from "node:assert/strict";
import test from "node:test";
import { takeRoomGrant } from "./room-grant-entry.js";

const roomId = "3f2b8c1e-5a6d-4e7f-9a1b-2c3d4e5f6a7b";
const code = "Qm9iX3Byb2JlX2NvZGVfb25seV9mb3Jfc2NoZW1hX3Rlc3Rz";

function tab() {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); } };
}

test("the grant code leaves the address at once and survives a reload of the same tab until it is spent", () => {
  const storage = tab();
  const replaced: string[] = [];
  const history = { state: { kept: true }, replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { replaced.push(String(url)); } };
  const pending = takeRoomGrant({ hash: `#grant=${code}&view=1`, pathname: `/rooms/${roomId}`, search: "?lang=ru" }, history, storage, roomId);
  assert.deepEqual(replaced, [`/rooms/${roomId}?lang=ru#view=1`]);
  assert.equal(pending.code(), code);
  const reloaded = takeRoomGrant({ hash: "", pathname: `/rooms/${roomId}`, search: "" }, history, storage, roomId);
  assert.equal(reloaded.code(), code);
  assert.equal(takeRoomGrant({ hash: "", pathname: "/rooms/other", search: "" }, history, storage, "other").code(), null, "a code belongs to its room");
  reloaded.clear();
  assert.equal(takeRoomGrant({ hash: "", pathname: `/rooms/${roomId}`, search: "" }, history, storage, roomId).code(), null);
  assert.equal(replaced.length, 1);
  const broken = takeRoomGrant({ hash: "#grant=short", pathname: `/rooms/${roomId}`, search: "" }, history, storage, roomId);
  assert.deepEqual([broken.code(), replaced.at(-1)], [null, `/rooms/${roomId}`], "even an invalid code is removed from the address");
  assert(pending.retryable("rate_limited") && !pending.retryable("grant_invalid") && !pending.retryable("room_closed"));
});

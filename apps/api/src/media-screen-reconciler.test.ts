import assert from "node:assert/strict";
import test from "node:test";
import { ParticipantInfo, ParticipantPermission, Room, TrackInfo, TrackSource } from "livekit-server-sdk";
import { roomMediaGrantName } from "./identity/media-room.js";
import { createMediaScreenReconciler, type MediaScreenAuthority } from "./media-screen-reconciler.js";
import { createMediaSourceIdentity } from "./media-source-permissions.js";

const namespace = "a".repeat(32), prefix = "vrata-", roomId = "room", mediaRoom = roomMediaGrantName(roomId, prefix, namespace);
const incarnation = "1".repeat(32), v3Room = roomMediaGrantName(roomId, prefix, namespace, incarnation);
async function peer(participantId: string, scope: "m" | "s" | "ms", room = mediaRoom, epoch?: number, roomAdministratorScreenAssignment?: string) {
  const media = await createMediaSourceIdentity(room, { participantId, scope, epoch, roomAdministratorScreenAssignment });
  const sources = scope === "m" ? [TrackSource.MICROPHONE] : scope === "s" ? [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]
    : [TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO];
  return new ParticipantInfo({ ...media, sid: `sid-${participantId}-${scope}`, permission: new ParticipantPermission({
    canPublish: true, canSubscribe: true, canPublishData: true, canPublishSources: sources
  }), tracks: sources.map(source => new TrackInfo({ sid: `track-${participantId}-${source}`, source })) });
}

/** Selected IDs default to active epoch-1 identities unless the desired state lists their lineage. */
function withLineage(value: MediaScreenAuthority, participantIds?: readonly string[]): MediaScreenAuthority {
  if (!value.authority || !participantIds) return value;
  const explicit = value.authority.participants;
  return { ...value, authority: { ...value.authority, participants: Object.fromEntries(participantIds.flatMap(id =>
    explicit ? (Object.hasOwn(explicit, id) ? [[id, explicit[id]]] : []) : [[id, { epoch: 1, active: true }]])) } };
}

function harness(options: Partial<Parameters<typeof createMediaScreenReconciler>[0]> = {}, codec: 2 | 3 = 2) {
  let time = 1000, contextEnabled = true;
  let desired: MediaScreenAuthority = { tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["current"] } };
  const rooms = new Map<string, ParticipantInfo[]>(), updates: Array<{ room: string; identity: string; permission: object }> = [], events: string[] = [];
  const removals: Array<{ room: string; identity: string }> = [];
  let beforeUpdate: (() => void | Promise<void>) | undefined, beforeRemove: (() => void | Promise<void>) | undefined;
  let afterRead: (() => void) | undefined, onList: ((room: string) => void | Promise<void>) | undefined;
  let listingFailed = false, writeFailed = false, preserveTracks = false, lists = 0;
  let removalFailed = false, keepRemovedPeer = false, loseRemovalAck = false, deletionFailed = false;
  let retired: string[] = [], current = namespace;
  const deletions: string[] = [];
  const native = {
    async listRooms(names?: string[]) { lists++; if (listingFailed) throw new Error("secret-url-must-not-escape");
      return [...rooms.keys()].filter(name => !names?.length || names.includes(name)).map(name => new Room({ name })); },
    async listParticipants(room: string) { await onList?.(room); return (rooms.get(room) ?? []).map(value => value.clone()); },
    async updateParticipant(room: string, identity: string, input: { permission?: Partial<ParticipantPermission> }) {
      await beforeUpdate?.();
      if (writeFailed) throw new Error("secret-token-must-not-escape");
      const current = rooms.get(room)!.find(peer => peer.identity === identity)!;
      updates.push({ room, identity, permission: structuredClone(input.permission!) });
      current.permission = new ParticipantPermission(input.permission);
      if (!preserveTracks) current.tracks = current.tracks.filter(track => current.permission!.canPublish && current.permission!.canPublishSources.includes(track.source));
      return current.clone();
    },
    async removeParticipant(room: string, identity: string) {
      await beforeRemove?.();
      if (removalFailed) throw new Error("private-removal-failure");
      removals.push({ room, identity });
      if (!keepRemovedPeer) rooms.set(room, (rooms.get(room) ?? []).filter(peer => peer.identity !== identity));
      if (loseRemovalAck) { loseRemovalAck = false; throw new Error("private-removal-ack-loss"); }
    },
    async deleteRoom(room: string) {
      if (deletionFailed) throw new Error("private-deletion-failure");
      deletions.push(room); rooms.delete(room);
    }
  };
  const reconciler = createMediaScreenReconciler({
    now: () => time, context: async () => contextEnabled ? { namespace: current, codec, prefix, native, retired: [...retired] } : null,
    authority: async (_roomId, participantIds) => { const value = withLineage(desired, participantIds); afterRead?.(); return value; },
    event: event => events.push(event), ...options
  });
  return { reconciler, rooms, updates, removals, deletions, events, native,
    status: (boundary: { namespace: string; codec: 2 | 3; retired?: string[] } | null = { namespace: current, codec, retired }) =>
      reconciler.status(roomId, desired, boundary && { retired: [], ...boundary }),
    /** Replaces the current namespace; "retire" keeps the previous one owned. */
    rotate: (next: string, previous: "retire" | "disown") => { if (previous === "retire") retired.push(current); current = next; },
    failDeletion: (value: boolean) => { deletionFailed = value; },
    setDesired: (value: MediaScreenAuthority) => { desired = value; },
    disable: () => { contextEnabled = false; }, advance: (ms: number) => { time += ms; },
    beforeUpdate: (callback: typeof beforeUpdate) => { beforeUpdate = callback; },
    beforeRemove: (callback: typeof beforeRemove) => { beforeRemove = callback; },
    onList: (callback: typeof onList) => { onList = callback; },
    /** Runs once, after the decision read of the next pass returns. */
    afterDecisionRead: (callback: () => void) => { afterRead = () => { afterRead = undefined; callback(); }; },
    failListing: (value: boolean) => { listingFailed = value; }, failWrite: (value: boolean) => { writeFailed = value; },
    failRemoval: (value: boolean) => { removalFailed = value; }, keepRemovedPeer: (value: boolean) => { keepRemovedPeer = value; },
    loseRemovalAck: () => { loseRemovalAck = true; },
    preserveTracks: (value: boolean) => { preserveTracks = value; }, listCount: () => lists };
}

test("failed removal, new-SID presence and lost successful removal ACK cannot falsely acknowledge eviction", async () => {
  const h = harness(), target = await peer("removed", "m"); h.rooms.set(mediaRoom, [target]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 4, roomActive: true, publisherParticipantIds: [], removedParticipantIds: ["removed"] } });
  h.failRemoval(true); await h.reconciler.runOnce(); assert.equal(h.status().state, "pending");
  h.failRemoval(false); h.keepRemovedPeer(true); h.beforeRemove(() => { target.sid = "new-rejoin-sid"; });
  await h.reconciler.runOnce(); assert.equal(h.status().state, "pending", "any still-present removed identity blocks observation, including microphone-only replacements");
  h.beforeRemove(undefined); h.keepRemovedPeer(false); h.loseRemovalAck();
  await h.reconciler.runOnce(); assert.equal(h.rooms.get(mediaRoom)!.length, 0); assert.equal(h.status().state, "pending");
  const writes = h.removals.length; await h.reconciler.runOnce(); assert.equal(h.removals.length, writes); assert.equal(h.status().state, "observed");
});

test("after the codec-3 boundary every codec-2 room is retired and blocks the room's observation until it is empty", async () => {
  const h = harness({ maxRooms: 1 }, 3);
  h.rooms.set(mediaRoom, [await peer("current", "m"), await peer("current", "ms"), new ParticipantInfo({ identity: "remote-browser:executor:instance:1" })]);
  h.rooms.set(v3Room, [await peer("current", "ms", v3Room, 1)]);
  h.setDesired({ tenantId: "tenant", authority: { revision: 3, roomActive: true, publisherParticipantIds: ["current"], mediaIncarnation: incarnation } });
  // Rooms are visited in name order; the codec-3 room first, while the codec-2 sibling still has users.
  assert.ok(v3Room.localeCompare(mediaRoom) > 0);
  await h.reconciler.runOnce(); assert.equal(h.removals.length, 3, "both codec-2 grants and the executor of the retired room");
  assert.equal(h.status().state, "pending", "a retired generation is swept, not observed");
  await h.reconciler.runOnce(); assert.equal(h.status().state, "observed");
  assert.deepEqual(h.removals.map(value => value.room), [mediaRoom, mediaRoom, mediaRoom]);
  assert.ok(h.removals.some(value => value.identity === "remote-browser:executor:instance:1"));
  assert.equal(h.rooms.get(v3Room)!.length, 1);
});

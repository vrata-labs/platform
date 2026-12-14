import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { readFile } from "node:fs/promises";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

import { createRemoteAvatarRuntime, type RemoteAvatarDebugState } from "./remote-avatar-runtime.js";
import type { LoadedAvatarPreset } from "./avatar-types.js";
import type { PresenceState } from "../index.js";

function createDebugState(): RemoteAvatarDebugState {
  return {
    remoteAvatarCount: 0,
    remoteTargets: [] as Array<{ id: string; x: number; z: number }>,
    remoteParticipants: [] as Array<{
      participantId: string;
      mode: "desktop" | "mobile" | "vr";
      root: { x: number; y: number; z: number; yaw: number };
      body: { x: number; y: number; z: number; yaw: number };
      head: { x: number; y: number; z: number; yaw: number; pitch: number };
      lastSeq: number;
      staleMs: number;
      updateHz: number;
      interpolationDelayMs: number;
      maxObservedJumpM: number;
      audioJoined: boolean;
      muted: boolean;
      speaking: boolean;
      activeAudio: boolean;
      hasVisualEntity: boolean;
      hasAudioNode: boolean;
      appliedRootYaw: number;
      appliedHeadYaw: number;
      seatCushionY: number | null;
      renderedBody: { x: number; y: number; z: number; bottomY: number; topY: number; visible: boolean } | null;
    }>,
    remoteAvatarReliableCount: 0,
    remoteAvatarPoseCount: 0,
    remoteAvatarReliableStates: [] as Array<{ participantId: string; avatarId: string; inputMode: string; updatedAt: string }>,
    remoteAvatarPoseFrames: [] as Array<{ participantId: string; seq: number; locomotionMode: number; sentAtMs: number }>,
    remoteAvatarParticipants: []
  };
}

test("remote avatar discards superseded and departed GLB loads, including reliable state before presence", async () => {
  const bytes = await readFile(new URL("../../public/assets/avatars/models/north.v1.glb", import.meta.url));
  const source = (await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "")).scene;
  const scene = new THREE.Scene();
  const runtime = createRemoteAvatarRuntime({
    scene, bodyGeometry: new THREE.CapsuleGeometry(), headGeometry: new THREE.SphereGeometry(),
    localParticipantId: "local"
  });
  const debugState = createDebugState();
  const presence = {
    participantId: "peer", displayName: "Peer", mode: "desktop", muted: true,
    rootTransform: { x: 0, y: 0, z: 0 },
    updatedAt: new Date().toISOString(), activeMedia: { audio: false, screenShare: false }
  } satisfies PresenceState;
  const select = (avatarId: string) => runtime.ingestReliableState({
    participantId: "peer", avatarId, inputMode: "desktop", updatedAt: presence.updatedAt,
    audioActive: false, seated: false
  }, debugState);
  const settleLoad = () => new Promise<void>((resolve) => setImmediate(resolve));
  const loads: Array<{ resolve: (rig: THREE.Group) => void; reject: (error: Error) => void }> = [];
  const buildPreset = (avatarId: string, model: LoadedAvatarPreset["model"]): LoadedAvatarPreset => ({
    preset: { avatarId } as LoadedAvatarPreset["preset"],
    recipe: { palette: { primary: "#4488cc", skin: "#996644", accent: "#997733" } } as LoadedAvatarPreset["recipe"],
    model
  });
  runtime.setAssets({
    presets: [buildPreset("north", { url: "https://example.com/north.glb", packed: false }), buildPreset("fallback", undefined)],
    models: {
      load: () => new Promise((resolve, reject) => { loads.push({ resolve, reject }); }),
      dispose: () => assert.fail("the room owns the shared loader")
    }
  });

  select("north");
  runtime.applySnapshotParticipants([presence], debugState);
  assert.equal(loads.length, 1);
  select("fallback");
  loads[0]!.resolve(source);
  await settleLoad();
  runtime.update(1 / 60, debugState);
  assert.equal(scene.getObjectByName("rigged-avatar"), undefined);
  assert.equal(debugState.remoteParticipants[0]?.renderedBody?.visible, true);

  select("north");
  loads[1]!.reject(new Error("model unavailable"));
  await settleLoad();
  runtime.update(1 / 60, debugState);
  assert.equal(debugState.remoteAvatarParticipants[0]?.renderedModel, null);
  assert.equal(debugState.remoteParticipants[0]?.renderedBody?.visible, true);

  select("fallback");
  select("north");
  runtime.applySnapshotParticipants([], debugState);
  loads[2]!.resolve(source);
  await settleLoad();
  assert.equal(scene.children.length, 0);
  assert.equal(debugState.remoteAvatarParticipants.length, 0);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assertSelfContainedGlb, verifySceneBytes } from "./scene-integrity.js";

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
function glb(value: unknown): ArrayBuffer {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const bytes = new Uint8Array(20+Math.ceil(encoded.length/4)*4);
  const header = new DataView(bytes.buffer);
  header.setUint32(0, 0x46546c67, true); header.setUint32(4, 2, true); header.setUint32(8, bytes.length, true);
  header.setUint32(12, bytes.length-20, true); header.setUint32(16, 0x4e4f534a, true);
  bytes.fill(32, 20); bytes.set(encoded, 20);
  return bytes.buffer;
}

test("verified bytes reject corruption and self-contained GLBs reject remote resources", async () => {
  const bytes = new TextEncoder().encode("accepted");
  await verifySceneBytes(bytes.buffer, hash(bytes), "asset");
  await assert.rejects(() => verifySceneBytes(bytes.buffer, "0".repeat(64), "asset"), /scene_asset_checksum_mismatch/);
  await assert.rejects(() => verifySceneBytes(bytes.buffer, "bad", "manifest"), /invalid_scene_integrity/);
  assertSelfContainedGlb(glb({ asset: { version: "2.0" }, images: [{ uri: "data:image/png;base64,AA==" }] }));
  for (const uri of ["external.png", "https://outside.example/texture.png"]) assert.throws(() => assertSelfContainedGlb(glb({ images: [{ uri }] })), /verified_scene_external_resource/);
});

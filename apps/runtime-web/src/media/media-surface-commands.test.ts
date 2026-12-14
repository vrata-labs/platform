import assert from "node:assert/strict";
import test from "node:test";
import { MediaSurfaceCommandClient } from "./media-surface-commands.js";
import type { SurfaceCommandResult } from "../room-state-client.js";

test("disconnected commands reject asynchronously so remaining cleanup can continue", async () => {
  const commands = new MediaSurfaceCommandClient({ participantId: "self", getClient: () => null, isConnected: () => false,
    createConnectionError: () => new Error("disconnected") });
  let promise!: Promise<SurfaceCommandResult>;
  assert.doesNotThrow(() => { promise = commands.stopObject("owned", "main"); });
  await assert.rejects(promise, /disconnected/);
  const cleanup: string[] = [];
  await commands.patchScreenShareObject("owned", "main", 0, { type: "mark-failed", errorCode: "unknown" }).catch(() => { cleanup.push("failed"); });
  await commands.stopScreenShareObject("owned", "main").catch(() => { cleanup.push("stop"); });
  assert.deepEqual(cleanup, ["failed", "stop"]);
});

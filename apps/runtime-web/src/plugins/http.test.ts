import test from "node:test";
import assert from "node:assert/strict";
import { createRoomPluginHttp, RoomPluginHttpError } from "./http.js";
import { parseRoomPluginRuntimeSnapshot, roomPluginContentPath } from "./runtime-dto.js";

const roomId = "private/room", packageId = "22222222-2222-4222-8222-222222222222";
const data = { schemaVersion: 1, sdkApiVersion: 1, revision: 1, leaseExpiresAtMs: 1, bindings: [{ bindingId: "11111111-1111-4111-8111-111111111111",
  packageId, pluginId: "external.status", version: "1.0.0", artifactSha256: "a".repeat(64), enabled: true, generation: 1, bindingRevision: 1,
  approvedCapabilities: ["status.set"], config: {}, contentUrl: roomPluginContentPath(roomId, packageId) }] };
const binding = parseRoomPluginRuntimeSnapshot(JSON.stringify(data), roomId).bindings[0];
const proof = { token: "private-native-proof", deadlineMs: 900_000 };

test("old API, inactive identity, content rebind and real identity denials stay distinct without body echoes", async () => {
  for (const [status, error, expected] of [[404, "missing", "unsupported"], [409, "plugin_identity_not_active", "unsupported"],
    [409, "plugin_binding_changed", "changed"], [401, "identity_session_expired", "denied"]] as const) {
    const http = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId, fetch: async () => new Response(JSON.stringify({ error }), { status }) });
    await assert.rejects(http.snapshot(proof, new AbortController().signal), (cause: unknown) => cause instanceof RoomPluginHttpError && cause.disposition === expected);
  }
  const content = createRoomPluginHttp({ apiBaseUrl: "https://app.invalid", roomId, fetch: async () => new Response('{"error":"plugin_content_not_bound"}', { status: 403 }) });
  await assert.rejects(content.content(binding, proof, new AbortController().signal), (cause: unknown) => cause instanceof RoomPluginHttpError && cause.disposition === "changed");
});

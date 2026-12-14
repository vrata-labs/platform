import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getRoomPermissions } from "@vrata/shared-types";
import { WebSocket } from "ws";
import { startRoomStateService } from "./index.js";
import { surfaceGuardInternalPath } from "./document-surface-guard.js";

const token = "local-surface-guard-wire";
const roomId = "guarded-wire-room";
const surfaceId = "debug-main";
const sceneEffectVersionId = "guarded-wire-scene";

interface Mark {
  action: string;
  generation: string;
  ordinal: string;
  changes: Array<{ surfaceId: string; stamp: string; previousStamp: string;
    cleanupBinding?: string;
    transition?: { kind: "create" | "stop"; commandId: string; objectId: string; documentId: string | null };
    selection?: { assignment: string; documentId: string; checksum: string; actorId: string; objectId: string } }>;
}
interface Message {
  type: string;
  result?: { commandId: string; objectId: string; accepted: boolean; revision: number; blockedReason?: string };
  room?: {
    participants: Array<{ participantId: string }>;
    mediaObjects: { surfaces: Record<string, { activeObjectId: string | null }>; objects: Record<string, { state: { documentId?: string } }> };
    sceneEffectSwitches?: { switches: Array<{ enabled: boolean }> };
  };
}

async function waitFor<T>(read: () => T | undefined, description: string, maxWaitMs = 3000): Promise<T> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

async function origin(server: Server) {
  if (!server.listening) await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function fixture(t: TestContext, administratorAssignmentId?: string) {
  const marks: Mark[] = [];
  let current = "0";
  let instanceId: string | undefined;
  let hold: { seen?: Mark; release?: () => void } | undefined;
  let rejectSelect = false;
  let rejectedCleanupBinding: string | undefined;
  let failuresRemaining = 0;
  let loseDocumentReply = false;
  const authority = createServer((request, response) => {
    void (async () => {
      assert.equal(request.headers["x-vrata-internal-token"], token);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString()) as {
        action: string; observedGeneration?: string; instanceId?: string; participantId: string; sessionToken: string;
      } & Mark;
      const send = (status: number, value: unknown) =>
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (administratorAssignmentId && request.url === "/api/internal/identity-session/verify") {
        const { participantId, sessionToken } = input;
        send(200, {
          roomId, participantId, tenantId: "tenant", identityId: `identity-${participantId}`, sessionId: sessionToken,
          displayName: participantId, authEpoch: 1, expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
          authorityRevision: 0, role: "member", permissions: getRoomPermissions("member"), roomAdministratorRevision: 1,
          roomAdministratorAssignmentId: participantId === "delegate" ? administratorAssignmentId : undefined,
          sceneEffectVersionId, sceneEffectSwitches: { versionId: sceneEffectVersionId, switches: [{ id: "hearth", enabled: false }] }
        });
        return;
      }
      assert.equal(request.url, surfaceGuardInternalPath);
      if (input.action === "observe") { send(200, { generation: current }); return; }
      if (input.action === "activate") {
        if (instanceId !== input.instanceId && input.observedGeneration !== current) {
          send(409, { error: "surface_handler_replaced" });
          return;
        }
        if (instanceId !== input.instanceId) {
          current = String(Number(current) + 1);
          instanceId = input.instanceId;
        }
        send(200, { generation: current });
        return;
      }
      assert.equal(input.action, "delegatedEffect" in input ? "mark-administrator" : "mark");
      marks.push(input);
      if (hold) {
        const pending = hold;
        hold = undefined;
        pending.seen = input;
        await new Promise<void>(resolve => { pending.release = resolve; });
      }
      if (input.generation !== current) { send(409, { status: "stale" }); return; }
      if (rejectSelect && input.changes.some(change => change.selection)) { send(409, { status: "selection_changed" }); return; }
      if (rejectedCleanupBinding && input.changes.some(change => change.cleanupBinding === rejectedCleanupBinding)) {
        send(409, { status: "selection_changed" }); return;
      }
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        send(503, { error: "temporarily_unavailable" });
        return;
      }
      if (loseDocumentReply && input.changes.some(change => change.selection || (change.transition?.kind === "stop" && change.transition.documentId))) {
        loseDocumentReply = false;
        response.destroy();
        return;
      }
      send(200, { status: "marked" });
    })().catch(() => response.writeHead(500).end());
  }).listen(0, "127.0.0.1");

  const env = { API_INTERNAL_URL: await origin(authority), VRATA_INTERNAL_SERVICE_TOKEN: token, VRATA_DEV_ROLE_QUERY: "true" };
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const services: Server[] = [];
  const sockets: WebSocket[] = [];
  const holds: NonNullable<typeof hold>[] = [];
  t.after(async () => {
    for (const pending of holds) pending.release?.();
    for (const socket of sockets) socket.terminate();
    await Promise.all([...services, authority].map(service => new Promise<void>(resolve => service.close(() => resolve()))));
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
  async function service() {
    const server = startRoomStateService(0, { readIdentityPolicy: async () => ({
      minimumProtocolVersion: administratorAssignmentId ? 2 : 1, roomRequiresV2: !!administratorAssignmentId
    }) });
    services.push(server);
    return origin(server);
  }
  async function connect(base: string, participantId: string) {
    const access = administratorAssignmentId ? `accessToken=rs2.${participantId}` : "role=host";
    const socket = new WebSocket(`${base.replace("http:", "ws:")}?roomId=${roomId}&participantId=${participantId}&${access}`);
    sockets.push(socket);
    const messages: Message[] = [];
    socket.on("message", data => messages.push(JSON.parse(String(data))));
    await waitFor(() => messages.find(message => message.type === "room_state"), "room admission");
    const send = (commandId: string, command: object) => socket.send(JSON.stringify({ commandId, surfaceId, ...command }));
    const result = (commandId: string) => waitFor(() => messages.find(message => message.result?.commandId === commandId)?.result, commandId);
    const latestRoom = () => messages.filter(message => message.room).at(-1)?.room;
    const active = () => latestRoom()?.mediaObjects.surfaces[surfaceId].activeObjectId;
    return { socket, send, result, active, latestRoom };
  }
  const read = async (base: string) => {
    const response = await fetch(`${base}${surfaceGuardInternalPath}?roomId=${roomId}&surfaceId=${surfaceId}`,
      { headers: { "x-vrata-internal-token": token }, signal: AbortSignal.timeout(6000) });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ stamp: string; generation: string; object: { objectId: string; documentId: string | null } | null }>;
  };
  const pauseNextMark = () => {
    const pending: NonNullable<typeof hold> = {};
    hold = pending;
    holds.push(pending);
    return waitFor(() => pending.release && pending, "next mark is held");
  };
  return { marks, service, connect, read, pauseNextMark,
    rejectSelect: () => { rejectSelect = true; },
    rejectCleanup: (binding: string) => { rejectedCleanupBinding = binding; },
    failMarks(count: number) { failuresRemaining = count; },
    loseNextDocumentReply() { loseDocumentReply = true; }
  };
}

test("a delegated document stop publishes after disconnect and a lost receipt", async t => {
  const f = await fixture(t, randomUUID());
  const base = await f.service();
  const delegate = await f.connect(base, "delegate");
  const observer = await f.connect(base, "observer");
  delegate.send("create", { type: "surface_create_object", objectType: "pdf-presentation", probeOnly: false });
  const created = await delegate.result("create");
  const selectId = `vrata-bind:${randomUUID()}`;
  delegate.send(selectId, { type: "surface_patch_object_state", objectId: created.objectId, expectedRevision: created.revision,
    patch: { type: "select-document", documentId: "document-a", filename: "A.pdf", checksum: `sha256:${"a".repeat(64)}`,
      pageCount: 2, inputEventId: "select-input" } });
  const selected = await delegate.result(selectId);
  assert.equal(selected.accepted, true);

  const waiting = f.pauseNextMark();
  f.loseNextDocumentReply();
  delegate.send("stop", { type: "surface_stop_object", objectId: created.objectId, expectedRevision: selected.revision });
  const pending = await waiting;
  assert.equal(pending.seen!.changes[0]?.transition?.documentId, "document-a");
  const closing = once(delegate.socket, "close");
  delegate.socket.close();
  await closing;
  pending.release!();
  await waitFor(() => observer.active() === null || undefined, "observer sees the approved stop");
  assert.equal((await f.read(base)).stamp, pending.seen!.changes[0]?.stamp);
  assert.deepEqual(f.marks.filter(mark => mark.changes.some(change => change.transition?.kind === "stop")), [pending.seen, pending.seen]);
});

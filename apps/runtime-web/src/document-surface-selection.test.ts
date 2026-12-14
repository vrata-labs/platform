import assert from "node:assert/strict";
import test from "node:test";
import type { MediaObjectInstance } from "@vrata/shared-types";
import { type DocumentSurfaceGuard, type DocumentSurfaceWrite } from "./document-surface-guard.js";
import { createDocumentSurfaceTransaction } from "./document-surface-transaction.js";
import { surfaceObjectAddress } from "./meeting/meeting-surface-object.js";
import type { SurfaceCommandResult } from "./room-state-client.js";
import { accepted, makeDocument, makeObject, type DocumentKind } from "./testing/document-surface-actions-harness.js";

function fixture(kind: DocumentKind = "pdf", initial: MediaObjectInstance | null = null) {
  const document = makeDocument(kind);
  const state = { object: initial, token: "token", allowed: true, assignment: null as string | null, library: [document] };
  const calls: Array<[string, ...unknown[]]> = [];
  const bound = { ...document, linkedSurfaceId: "screen" };
  const hooks = {
    read: async (): Promise<DocumentSurfaceGuard> => {
      const object = state.object;
      const content = object?.state as { documentId?: string; checksum?: string } | undefined;
      return { version: 1, surfaceId: "screen", generation: "2", stamp: "original-stamp", binding: "original-binding",
        assignment: state.assignment, linkedSurfaceId: state.library[0].linkedSurfaceId ?? null,
        object: object ? { objectId: object.objectId, type: object.type, revision: object.revision,
          documentId: content?.documentId ?? null, checksum: content?.checksum ?? null } : null };
    },
    write: async (request: DocumentSurfaceWrite) => {
      if (request.action === "bind") {
        state.assignment = "bound-assignment";
        state.library = [bound];
      } else {
        state.assignment = "new-assignment";
        state.library = [document];
      }
      return { version: 1 as const, binding: "new-binding", assignment: state.assignment, document: state.library[0], restored: null };
    },
    select: async (address: Partial<SurfaceCommandResult>): Promise<SurfaceCommandResult> => {
      state.object = { ...state.object!, revision: state.object!.revision + 1, state: { documentId: document.documentId, checksum: document.checksum } };
      return accepted(address);
    },
    stop: async (_commandId?: string): Promise<boolean> => { state.object = null; return true; }
  };
  let stopId = 0;
  const actions = createDocumentSurfaceTransaction({
    current: () => state.object, participantId: () => "participant", token: () => state.token, inputEventId: kind => `event:${kind}`,
    refreshLibrary: async () => { calls.push(["refresh"]); return state.library; },
    guard: {
      read: async (...args) => { calls.push(["read", ...args]); return hooks.read(); },
      write: async (...args) => { calls.push(["write", ...args]); return hooks.write(args[3]); }
    },
    commands: {
      async createObjectOnSurface(surfaceId, objectType, reason) {
        calls.push(["create", surfaceId, objectType, reason]);
        state.object = { ...makeObject(kind, null), state: { documentId: null, checksum: null }, objectId: "created", surfaceId,
          ownerParticipantId: "participant", revision: 3 };
        return accepted({ commandId: "create-1", objectId: "created", objectType, surfaceId, revision: 3 });
      },
      async patchObjectState(objectId, surfaceId, revision, patch, reason, commandId) {
        calls.push(["select", objectId, surfaceId, revision, patch, reason, commandId]);
        return hooks.select({ objectId, surfaceId, revision: revision + 1, commandId });
      }
    },
    async stopObject(address, reason, commandId) {
      calls.push(commandId === undefined ? ["stop", address, reason] : ["stop", address, reason, commandId]);
      return accepted({ ...address, accepted: await hooks.stop(commandId), commandId: commandId ?? `stop-${++stopId}` });
    }
  });
  const assertActive = () => { if (!state.allowed) throw new Error("context-changed"); };
  const present = (previous = initial && surfaceObjectAddress(initial)) => actions.present({
    document, surfaceId: "screen", previous, assertActive, stopped: () => calls.push(["previous-stopped"])
  });
  return { document, bound, state, hooks, calls, actions, present, assertActive, names: () => calls.map(([name]) => name),
    writes: () => calls.filter(([name]) => name === "write").map(call => call[4] as DocumentSurfaceWrite) };
}

test("stale session during GET and revoked rights after bind send no further mutation", async () => {
  const h = fixture();
  const read = h.hooks.read;
  h.hooks.read = async () => { const next = await read(); h.state.allowed = false; return next; };
  await assert.rejects(h.present(), { message: "context-changed" });
  assert.deepEqual(h.names(), ["read"]);
  const revoked = fixture();
  const write = revoked.hooks.write;
  revoked.hooks.write = async input => { const result = await write(input); revoked.state.allowed = false; return result; };
  await assert.rejects(revoked.present(), { message: "outcome-unknown" });
  assert.deepEqual(revoked.names(), ["read", "create", "write"]);
});

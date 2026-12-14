import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PUBLIC_DEMO_SCENE_RELEASE,
  PUBLIC_DEMO_SCENE_COMMIT,
  PUBLIC_DEMO_SCENE_MANIFEST_SHA256,
  cleanupPublicDemo,
  publicDemoCleanupRecordPath,
  readPublicDemoState,
  seedPublicDemo,
  sha256} from "./public-demo.mjs";

const adminToken = "unit-admin-token-marker";
const fixedDate = new Date("2026-09-24T12:00:00.000Z");
const fixedNow = () => new Date(fixedDate);

function response(payload, status = 200) {
  return Response.json(payload, { status, headers: { "x-request-id": `request-${status}` } });
}

function exactHealth() {
  return {
    status: "ok",
    features: {
      voiceEnabled: true,
      spatialAudioEnabled: true,
      roomStateRealtimeEnabled: true,
      roomAccessPolicyEnabled: true,
      hostControlsEnabled: true,
      documentsEnabled: true,
      notesEnabled: true,
      postgresEnabled: true,
      controlPlaneAuthEnabled: true
    },
    dependencies: { postgres: true, livekit: true }
  };
}

function exactTemplate() {
  return {
    templateId: "meeting-room-basic",
    currentVersion: "2.0.0",
    status: "active",
    previewUrl: "https://demo.example/public-demo-preview.webp",
    defaults: {
      roomType: "standard",
      features: { voice: true, spatialAudio: true, screenShare: true },
      settings: {
        notes: { enabled: true, defaultScope: "shared" },
        presentation: { enabled: true, surfaceId: "debug-main" }
      }
    }
  };
}

function createFakeApi(options = {}) {
  const store = {
    tenant: null,
    room: null,
    note: null,
    documents: new Map(),
    packages: new Map(),
    bindings: new Map(),
    pluginRevision: 0,
    pluginDeleteFailures: options.pluginDeleteFailures ?? 0,
    invites: new Map(),
    calls: [],
    blobDeletes: [],
    deleting: false,
    mutationCount: 0,
    roomCreateResponseLost: options.roomCreateResponseLost === true,
    documentDeleteFailures: options.documentDeleteFailures ?? 0,
    cleanupReturns404: options.cleanupReturns404 === true,
    health: exactHealth(),
    template: exactTemplate()
  };
  const jsonBody = (request) => typeof request.body === "string" ? JSON.parse(request.body) : null;
  const fetcher = async (input, request = {}) => {
    const url = new URL(input);
    const path = url.pathname;
    const method = request.method ?? "GET";
    const body = request.body instanceof FormData ? { multipart: true } : jsonBody(request);
    store.calls.push({ method, path, body });
    if (method !== "GET") store.mutationCount += 1;

    if (method === "GET" && path === "/health") return response(store.health);
    if (method === "GET" && path === "/public-demo-preview.webp") return new Response("preview", { status: 200, headers: { "content-type": "image/webp" } });
    if (method === "GET" && path === "/api/control-plane/session") {
      return request.headers?.["x-vrata-admin-token"] === adminToken
        ? response({ actor: { actorType: "admin-token" } })
        : response({ error: "unauthorized", reason: "invalid_admin_token" }, 401);
    }
    if (method === "GET" && path === "/api/templates") return response({ items: [store.template] });
    if (method === "GET" && path === "/api/tenants") return response({ items: store.tenant ? [store.tenant] : [] });

    if (method === "POST" && path === "/api/tenants") {
      store.tenant = body;
      return response(store.tenant, 201);
    }
    if (method === "DELETE" && store.tenant && path === `/api/tenants/${store.tenant.tenantId}`) {
      store.tenant = null;
      return store.cleanupReturns404 ? response({ error: "tenant_has_dependencies_or_missing" }, 409) : response({ ok: true });
    }
    if (method === "DELETE" && path.startsWith("/api/tenants/")) return response({ error: "tenant_has_dependencies_or_missing" }, 409);

    if (method === "POST" && path === "/api/rooms") {
      store.room = {
        ...body,
        status: "active",
        templateSnapshot: {
          templateId: body.templateId, version: body.templateVersion,
          assetLock: {
            sceneReleaseId: PUBLIC_DEMO_SCENE_RELEASE,
            commitSha: PUBLIC_DEMO_SCENE_COMMIT,
            sceneManifest: { sha256: PUBLIC_DEMO_SCENE_MANIFEST_SHA256 }
          }
        },
        sessionControl: {}
      };
      if (store.roomCreateResponseLost) {
        store.roomCreateResponseLost = false;
        throw new Error("lost room response");
      }
      return response(store.room, 201);
    }
    if (method === "GET" && path.startsWith("/api/rooms/") && !path.slice("/api/rooms/".length).includes("/")) {
      return store.room && path === `/api/rooms/${store.room.roomId}` ? response(store.room) : response({ error: "room_not_found" }, 404);
    }
    if (method === "DELETE" && store.room && path === `/api/rooms/${store.room.roomId}`) {
      store.deleting = true;
      for (const key of store.packages.keys()) {
        if (store.pluginDeleteFailures-- > 0) return response({ error: "room_plugin_cleanup_unavailable" }, 503);
        store.packages.delete(key); store.blobDeletes.push("plugin");
      }
      if (store.documentDeleteFailures-- > 0) return response({ error: "room_document_cleanup_unavailable" }, 503);
      if (store.documents.size) store.blobDeletes.push("document");
      store.room = null;
      store.note = null;
      store.invites.clear();
      store.documents.clear();
      return store.cleanupReturns404 ? response({ error: "room_not_found" }, 404) : response({ ok: true });
    }
    if (method === "DELETE" && /^\/api\/rooms\/[^/]+$/.test(path)) return response({ error: "room_not_found" }, 404);

    const roomId = store.room?.roomId;
    if (method === "GET" && path === `/api/rooms/${roomId}/plugins/packages`) {
      if (store.deleting) return response({ error: "room_plugin_cleanup_pending" }, 503);
      return response({ packages: [...store.packages.values()], bindings: [...store.bindings.values()], revision: store.pluginRevision });
    }
    const pluginBinding = path.match(/^\/api\/rooms\/[^/]+\/plugins\/bindings\/([^/]+)$/);
    if (pluginBinding && ["PUT", "DELETE"].includes(method)) {
      if (body.expectedRevision !== store.pluginRevision) return response({ error: "plugin_revision_conflict" }, 409);
      if (method === "PUT") store.bindings.set(pluginBinding[1], { ...body, pluginId: pluginBinding[1] });
      else store.bindings.delete(pluginBinding[1]);
      return response({ revision: ++store.pluginRevision });
    }
    const pluginPackage = path.match(/^\/api\/rooms\/[^/]+\/plugins\/packages\/([^/]+)$/);
    if (pluginPackage && method === "DELETE") {
      if (store.pluginDeleteFailures-- > 0) return response({ error: "plugin_operation_pending" }, 503);
      store.packages.delete(pluginPackage[1]); store.blobDeletes.push("plugin"); return response({ deleted: true });
    }
    if (method === "PUT" && path === `/api/rooms/${roomId}/notes/shared`) {
      store.note = { noteId: `${roomId}:shared`, roomId, scope: "shared", content: body.content, updatedAt: fixedDate.toISOString(), deletedAt: null };
      return response({ note: store.note }, 201);
    }
    if (method === "GET" && path === `/api/rooms/${roomId}/notes/shared`) {
      return response({ note: store.note ?? { noteId: `${roomId}:shared`, roomId, scope: "shared", content: "", updatedAt: null, deletedAt: null } });
    }

    if (method === "POST" && path === `/api/rooms/${roomId}/documents`) {
      const file = request.body.get("document");
      const bytes = Buffer.from(await file.arrayBuffer());
      const document = {
        documentId: `document-${store.documents.size + 1}`,
        roomId,
        tenantId: store.room.tenantId,
        filename: file.name,
        contentType: file.type,
        checksum: `sha256:${sha256(bytes)}`,
        metadata: { kind: "pdf", pageCount: 3 },
        linkedSurfaceId: null
      };
      store.documents.set(document.documentId, document);
      return response({ document }, 201);
    }
    if (method === "GET" && path === `/api/rooms/${roomId}/documents`) return response({ items: [...store.documents.values()] });
    const documentSurface = path.match(/^\/api\/rooms\/([^/]+)\/documents\/([^/]+)\/surface$/);
    if (method === "POST" && documentSurface) {
      const document = store.documents.get(documentSurface[2]);
      document.linkedSurfaceId = body.surfaceId;
      return response({ document });
    }
    const documentDelete = path.match(/^\/api\/rooms\/([^/]+)\/documents\/([^/]+)$/);
    if (method === "DELETE" && documentDelete) {
      if (store.documentDeleteFailures > 0) {
        store.documentDeleteFailures -= 1;
        return response({ error: "document_object_delete_failed", details: adminToken }, 503);
      }
      const existed = store.documents.delete(documentDelete[2]);
      return existed && !store.cleanupReturns404 ? response({ document: { documentId: documentDelete[2] } }) : response({ error: "document_not_found" }, 404);
    }

    if (method === "POST" && path === `/api/rooms/${roomId}/invites`) {
      const index = store.invites.size + 1;
      const invite = {
        inviteId: `invite-${index}`,
        roomId,
        role: body.role,
        waitingRoomEnabled: body.waitingRoomEnabled,
        createdAt: fixedDate.toISOString(),
        expiresAt: body.expiresAt,
        revokedAt: null,
        inviteLink: `https://demo.example/rooms/${roomId}?invite=private-token-${index}`
      };
      store.invites.set(invite.inviteId, invite);
      return response(invite, 201);
    }
    if (method === "GET" && path === `/api/rooms/${roomId}/invites`) {
      return response({ items: [...store.invites.values()].map(({ inviteLink: _inviteLink, ...invite }) => invite) });
    }
    const revoke = path.match(/^\/api\/rooms\/([^/]+)\/invites\/([^/]+)\/revoke$/);
    if (method === "POST" && revoke) {
      const invite = store.invites.get(revoke[2]);
      if (!invite) return response({ error: "invite_not_found" }, 404);
      if (store.cleanupReturns404) {
        store.invites.delete(revoke[2]);
        return response({ error: "invite_not_found" }, 404);
      }
      invite.revokedAt = fixedDate.toISOString();
      const { inviteLink: _inviteLink, ...safeInvite } = invite;
      return response(safeInvite);
    }
    if (method === "POST" && path === `/api/rooms/${roomId}/session-control/end`) {
      if (!store.room) return response({ error: "room_not_found" }, 404);
      if (store.deleting) return response({ error: "room_plugin_cleanup_pending" }, 503);
      if (store.cleanupReturns404) return response({ error: "room_not_found" }, 404);
      store.room.sessionControl.endedAt = fixedDate.toISOString();
      return response({ state: store.room.sessionControl });
    }
    return response({ error: "not_found" }, 404);
  };
  return { store, fetcher };
}

async function tempStateFile(t) {
  const directory = await mkdtemp(join(tmpdir(), "vrata-public-demo-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "state.json");
}

async function seedFixture(t, fakeOptions = {}, seedOptions = {}) {
  const stateFile = await tempStateFile(t);
  const api = createFakeApi(fakeOptions);
  const result = await seedPublicDemo({
    baseUrl: "https://demo.example",
    stateFile,
    adminToken,
    fetcher: api.fetcher,
    now: fixedNow,
    sleep: async () => undefined,
    ...seedOptions
  });
  return { stateFile, api, result };
}

test("cleanup revokes invites, ends session, sweeps room, then tenant and retries from redacted record", async (t) => {
  const { stateFile, api } = await seedFixture(t);
  const cleanupStart = api.store.calls.length;
  const result = await cleanupPublicDemo({ stateFile, adminToken, fetcher: api.fetcher, now: fixedNow, sleep: async () => undefined });
  assert.equal(result.cleaned, true);
  await assert.rejects(readFile(stateFile, "utf8"), (error) => error.code === "ENOENT");
  const record = JSON.parse(await readFile(result.cleanupRecord, "utf8"));
  assert.equal(record.lifecycle.cleanup.phase, "completed");
  assert.equal(JSON.stringify(record).includes("inviteLink"), false);
  assert.equal(JSON.stringify(record).includes("private-token"), false);
  const mutations = api.store.calls.slice(cleanupStart).filter((call) => call.method !== "GET");
  assert.deepEqual(mutations.map((call) => `${call.method} ${call.path}`), [
    ...[1, 2, 3, 4].map((index) => `POST /api/rooms/${record.roomId}/invites/invite-${index}/revoke`),
    `POST /api/rooms/${record.roomId}/session-control/end`,
    `DELETE /api/rooms/${record.roomId}`,
    `DELETE /api/tenants/${record.tenantId}`
  ]);

  const mutationsBeforeRetry = api.store.mutationCount;
  const retried = await cleanupPublicDemo({ stateFile: result.cleanupRecord, adminToken, fetcher: api.fetcher, now: fixedNow, sleep: async () => undefined });
  assert.equal(retried.cleaned, true);
  assert.equal(api.store.mutationCount, mutationsBeforeRetry);
});

test("cleanup document failure retains room deletion intent and retryable private and redacted files", async (t) => {
  const { stateFile, api } = await seedFixture(t, { documentDeleteFailures: 1 });
  await assert.rejects(() => cleanupPublicDemo({ stateFile, adminToken, fetcher: api.fetcher, now: fixedNow, sleep: async () => undefined }), (error) => {
    assert.equal(error.code, "demo_cleanup_incomplete");
    assert.equal(error.step, "cleanup-delete-room");
    assert.equal(error.reason, "demo_request_failed");
    return true;
  });
  assert.equal(Boolean(api.store.room), true);
  assert.equal(Boolean(api.store.tenant), true);
  assert.equal(api.store.documents.size, 1);
  assert.equal(await readPublicDemoState(stateFile).then(() => true), true);
  const failedRecord = await readPublicDemoState(publicDemoCleanupRecordPath(stateFile), { allowCleanupRecord: true });
  assert.equal(failedRecord.lifecycle.cleanup.phase, "failed");
  assert.equal(JSON.stringify(failedRecord).includes(adminToken), false);
  const mutationPaths = api.store.calls.filter((call) => call.method === "DELETE").map((call) => call.path);
  assert.equal(mutationPaths.some((path) => path === `/api/rooms/${failedRecord.roomId}`), true);
  assert.equal(mutationPaths.some((path) => path === `/api/tenants/${failedRecord.tenantId}`), false);

  const retried = await cleanupPublicDemo({ stateFile, adminToken, fetcher: api.fetcher, now: fixedNow, sleep: async () => undefined });
  assert.equal(retried.cleaned, true);
  assert.equal(api.store.room, null);
  assert.equal(api.store.tenant, null);
});

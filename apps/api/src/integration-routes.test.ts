import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createIntegrationRoutes } from "./integration-routes.js";
import { MemoryStorage, type Storage } from "./storage.js";
import { createIntegrationTestKey, integrationKeysEnv, signIntegrationAssertion, type IntegrationTestKey } from "./testing/integration-assertions.js";

const stage = createIntegrationTestKey("portal-stage-1", "portal:stage");
const prod = createIntegrationTestKey("portal-prod-1", "portal:prod");
process.env.VRATA_PORTAL_MANAGED = "true";
process.env.VRATA_INTEGRATION_KEYS = integrationKeysEnv([stage, prod]);

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulid = () => Array.from({ length: 26 }, () => ULID_ALPHABET[randomInt(ULID_ALPHABET.length)]).join("");
const tenantId = () => `pt_${ulid()}`;
const key = () => `key_${randomUUID().replaceAll("-", "")}`;
const future = (seconds = 3600) => new Date(Date.now() + seconds * 1000).toISOString();

async function harness(options: { storage?: Storage; leaseSeconds?: number } = {}) {
  const memory = new MemoryStorage();
  await memory.transitionReferenceTemplateCatalog("active");
  const storage = options.storage ?? memory;
  const route = createIntegrationRoutes({ getRequestId: () => `req_${randomUUID()}`, logEvent: () => undefined, operationLeaseSeconds: options.leaseSeconds });
  const server = createServer((request, response) => {
    const pending = route(request, response, request.method ?? "GET", new URL(request.url ?? "/", "http://platform.internal"), storage);
    if (!pending) return void response.writeHead(418).end();
    pending.catch(error => { if (!response.headersSent) response.writeHead(500).end(String(error)); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function call(method: string, path: string, input: { body?: unknown; idempotencyKey?: string; as?: IntegrationTestKey | null; scope?: string[]; token?: string } = {}) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const signer = input.as === undefined ? stage : input.as;
    if (input.token) headers.authorization = `Bearer ${input.token}`;
    else if (signer) headers.authorization = `Bearer ${signIntegrationAssertion(signer, input.scope ? { scope: input.scope } : {})}`;
    if (input.idempotencyKey) headers["idempotency-key"] = input.idempotencyKey;
    const response = await fetch(`${baseUrl}${path}`, { method, headers, body: input.body === undefined ? undefined : JSON.stringify(input.body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as Record<string, any> : null };
  }
  async function managedTenant(as = stage) {
    const id = tenantId();
    const result = await call("PUT", `/integration/v1/tenants/${id}`, { body: { displayName: "Acme" }, idempotencyKey: key(), as });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return id;
  }
  const roomBody = (overrides: Record<string, unknown> = {}) => ({ kind: "reference", template: { templateId: "meeting-room-basic", version: "2.0.0" }, name: "Weekly sync", accessUntil: future(), ...overrides });
  return { storage, memory, call, managedTenant, roomBody, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

function failingOnce<T extends keyof Storage>(storage: Storage, method: T, armed = true): { storage: Storage; failed: () => boolean; arm: () => void } {
  let failed = !armed;
  let fired = false;
  const proxy = new Proxy(storage, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property !== method || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        if (!failed) { failed = true; fired = true; throw new Error("simulated_crash_after_commit"); }
        return value.apply(target, args);
      };
    }
  });
  return { storage: proxy, failed: () => fired, arm: () => { failed = false; fired = false; } };
}

test("a retry after a crash between commit and response returns the committed room and revision", async () => {
  const base = new MemoryStorage();
  await base.transitionReferenceTemplateCatalog("active");
  const crash = failingOnce(base, "completeIntegrationOperation");
  const h = await harness({ storage: crash.storage });
  try {
    const id = tenantId();
    await base.upsertIntegrationTenant({ tenantId: id, managedBy: "portal:stage", displayName: "Acme" });
    const path = `/integration/v1/tenants/${id}/rooms`;
    const body = h.roomBody();
    const idempotencyKey = key();
    const lost = await h.call("POST", path, { body, idempotencyKey });
    assert(crash.failed());
    assert.deepEqual([lost.status, lost.body?.error.code, lost.body?.error.retryable], [503, "dependency_unavailable", true]);
    const committed = (await base.listRooms()).filter(room => room.tenantId === id);
    assert.equal(committed.length, 1);
    const retried = await h.call("POST", path, { body, idempotencyKey });
    assert.equal(retried.status, 201);
    assert.equal(retried.body?.roomId, committed[0]!.roomId);
    assert.equal((await base.listRooms()).filter(room => room.tenantId === id).length, 1);
    assert.equal((await base.findIntegrationOperation("portal:stage", idempotencyKey))?.state, "succeeded");
  } finally { await h.close(); }

  const access = new MemoryStorage();
  await access.transitionReferenceTemplateCatalog("active");
  const accessCrash = failingOnce(access, "completeIntegrationOperation", false);
  const g = await harness({ storage: accessCrash.storage });
  try {
    const id = tenantId();
    await access.upsertIntegrationTenant({ tenantId: id, managedBy: "portal:stage", displayName: "Acme" });
    const room = await g.call("POST", `/integration/v1/tenants/${id}/rooms`, { body: g.roomBody(), idempotencyKey: key() });
    assert.equal(room.status, 201);
    const accessPath = `/integration/v1/tenants/${id}/rooms/${room.body!.roomId}/access`;
    const patch = { expectedRevision: 0, status: "paused", reason: "billing" };
    const idempotencyKey = key();
    accessCrash.arm();
    const lost = await g.call("PATCH", accessPath, { body: patch, idempotencyKey });
    assert(accessCrash.failed());
    assert.equal(lost.status, 503);
    assert.deepEqual([(await access.getRoom(room.body!.roomId))?.managed?.revision, (await access.getRoom(room.body!.roomId))?.managed?.status], [1, "paused"]);
    // Without the operation marker this retry would see revision 1 and answer revision_mismatch.
    const retried = await g.call("PATCH", accessPath, { body: patch, idempotencyKey });
    assert.deepEqual([retried.status, retried.body?.revision, retried.body?.status], [200, 1, "paused"]);
    const replayed = await g.call("PATCH", accessPath, { body: patch, idempotencyKey });
    assert.deepEqual(replayed.body, retried.body);
    assert.equal((await access.getRoom(room.body!.roomId))?.managed?.revision, 1);
  } finally { await g.close(); }
});

test("access updates use CAS, replay by key and stay inside the principal's tenant", async () => {
  const h = await harness();
  try {
    const id = await h.managedTenant();
    const created = await h.call("POST", `/integration/v1/tenants/${id}/rooms`, { body: h.roomBody(), idempotencyKey: key() });
    const roomId = created.body!.roomId as string;
    const accessPath = `/integration/v1/tenants/${id}/rooms/${roomId}/access`;
    const extendedUntil = future(7200);
    const extendKey = key();
    const extended = await h.call("PATCH", accessPath, { body: { expectedRevision: 0, accessUntil: extendedUntil, graceSeconds: 60 }, idempotencyKey: extendKey });
    assert.equal(extended.status, 200);
    assert.deepEqual([extended.body?.revision, extended.body?.accessUntil, extended.body?.graceSeconds], [1, new Date(extendedUntil).toISOString(), 60]);
    const stale = await h.call("PATCH", accessPath, { body: { expectedRevision: 0, status: "paused" }, idempotencyKey: key() });
    assert.deepEqual([stale.status, stale.body?.error.code, stale.body?.error.details.currentRevision], [409, "revision_mismatch", 1]);
    assert.equal((await h.storage.getRoom(roomId))?.managed?.status, "active");
    const paused = await h.call("PATCH", accessPath, { body: { expectedRevision: 1, status: "paused" }, idempotencyKey: key() });
    assert.deepEqual([paused.body?.status, paused.body?.revision], ["paused", 2]);
    const replay = await h.call("PATCH", accessPath, { body: { expectedRevision: 0, accessUntil: extendedUntil, graceSeconds: 60 }, idempotencyKey: extendKey });
    assert.deepEqual(replay.body, extended.body);
    assert.equal((await h.call("GET", `/integration/v1/tenants/${id}/rooms/${roomId}`)).body?.revision, 2);
    for (const body of [{ expectedRevision: 2 }, { expectedRevision: -1, status: "active" }, { expectedRevision: 2, status: "closed" }, { expectedRevision: 2, status: "active", extra: true }]) {
      assert.equal((await h.call("PATCH", accessPath, { body, idempotencyKey: key() })).status, 400, JSON.stringify(body));
    }

    const sibling = await h.managedTenant();
    assert.equal((await h.call("GET", `/integration/v1/tenants/${sibling}/rooms/${roomId}`)).body?.error.code, "room_not_found");
    assert.equal((await h.call("PATCH", `/integration/v1/tenants/${sibling}/rooms/${roomId}/access`, { body: { expectedRevision: 2, status: "active" }, idempotencyKey: key() })).status, 404);
    assert.equal((await h.call("GET", `/integration/v1/tenants/${id}/rooms/${roomId}`, { as: prod })).body?.error.code, "tenant_mismatch");
    assert.equal((await h.call("GET", `/integration/v1/tenants/${id}/rooms/demo-room`)).status, 400);
    assert.equal((await h.call("GET", `/integration/v1/tenants/${id}/rooms/${randomUUID()}`)).status, 404);
    assert.equal((await h.call("DELETE", `/integration/v1/tenants/${id}/rooms/${roomId}`)).status, 404);
  } finally { await h.close(); }
});

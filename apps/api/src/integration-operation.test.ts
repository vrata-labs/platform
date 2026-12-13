import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createIntegrationOperationExecutor, IntegrationRequestError, type OperationInput } from "./integration-operation.js";
import type { IntegrationOperationWriter } from "./storage-contracts.js";
import { MemoryStorage } from "./storage.js";

function operationInput(): OperationInput {
  return {
    principal: { principal: "portal:stage" },
    idempotencyKey: "operation-key-0001",
    kind: "room.administrator.entry",
    requestHash: "sha256:original",
    resourceType: "room",
    resourceId: randomUUID(),
    requestId: "request-1"
  };
}

test("durable operation replays stored metadata without the entry URL and rejects a changed request", async () => {
  const storage = new MemoryStorage();
  const executeOperation = createIntegrationOperationExecutor();
  const original = operationInput();
  const metadata = { grantId: "grant-1" };
  const firstBody = { ...metadata, entryUrl: "https://app.example.test/#grant=secret" };
  let calls = 0;
  const execute = async () => {
    calls += 1;
    return { status: 201, body: metadata, firstBody };
  };
  const first = await executeOperation(storage, original, execute);
  assert.deepEqual(first.body, firstBody);
  const replay = await executeOperation(storage, original, execute);
  assert.deepEqual(replay, { status: 201, replayed: true, body: metadata });
  await assert.rejects(executeOperation(storage, { ...original, requestHash: "sha256:changed" }, execute), (error: unknown) => {
    assert(error instanceof IntegrationRequestError);
    assert.equal(error.code, "idempotency_key_reused");
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal(calls, 1);
});

test("durable operation retries a failed result write with the original operation and resource ids", async () => {
  const storage = new MemoryStorage();
  let failCompletion = true;
  const writer: IntegrationOperationWriter = {
    beginIntegrationOperation: input => storage.beginIntegrationOperation(input),
    claimIntegrationOperation: (operationId, leaseSeconds) => storage.claimIntegrationOperation(operationId, leaseSeconds),
    completeIntegrationOperation: async (operationId, outcome) => {
      if (failCompletion) throw new Error("simulated_result_write_failure");
      return storage.completeIntegrationOperation(operationId, outcome);
    },
    releaseIntegrationOperation: operationId => storage.releaseIntegrationOperation(operationId)
  };
  const executeOperation = createIntegrationOperationExecutor();
  const original = operationInput();
  const seen: Array<{ operationId: string; resourceId: string | null }> = [];
  const execute = async ({ operationId, resourceId }: typeof seen[number]) => {
    seen.push({ operationId, resourceId });
    return { status: 201, body: { resourceId } };
  };
  await assert.rejects(executeOperation(writer, original, execute), /simulated_result_write_failure/);
  const pending = await storage.findIntegrationOperation(original.principal.principal, original.idempotencyKey);
  assert.equal(pending?.state, "running");
  assert.equal(pending.responseBody, null);
  failCompletion = false;
  const retried = await executeOperation(writer, { ...original, resourceId: randomUUID() }, execute);
  assert.deepEqual([retried.status, retried.body], [201, { resourceId: original.resourceId }]);
  assert.deepEqual(seen, [
    { operationId: pending.operationId, resourceId: original.resourceId },
    { operationId: pending.operationId, resourceId: original.resourceId }
  ]);
  assert.equal((await storage.findIntegrationOperation(original.principal.principal, original.idempotencyKey))?.state, "succeeded");
});

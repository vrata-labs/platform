import { randomUUID } from "node:crypto";
import type { IntegrationErrorObject, IntegrationOperationRecord, IntegrationOperationWriter } from "./storage-contracts.js";

// A crashed request releases its key after this lease, so a retry can finish the same operation.
const OPERATION_LEASE_SECONDS = 30;

const STATUS_BY_CODE = {
  invalid_request: 400,
  unauthenticated: 401,
  forbidden_scope: 403,
  tenant_mismatch: 403,
  room_not_found: 404,
  idempotency_key_reused: 409,
  idempotency_in_progress: 409,
  revision_mismatch: 409,
  template_not_allowed: 422,
  dependency_unavailable: 503,
  capacity_full: 503,
  room_closed: 410,
  access_expired: 410,
  room_paused: 423,
  grant_invalid: 404,
  bundle_version_conflict: 409,
  published_version_mismatch: 412,
  room_administrator_forbidden: 403,
  room_administrator_assignment_not_found: 404,
  guest_access_denied: 403,
  unsupported_extension: 400
};

type ErrorCode = keyof typeof STATUS_BY_CODE;

export class IntegrationRequestError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly status = STATUS_BY_CODE[code], readonly details?: Record<string, unknown>, readonly retryable = false) {
    super(message);
  }
}

export interface ExecutionResult {
  status: number;
  /** Stored with the operation and returned to every replay. */
  body: unknown;
  /** Sent to this caller only, instead of body: carries a one-time secret that is never stored. */
  firstBody?: unknown;
  revision?: number;
  error?: IntegrationErrorObject;
}

export interface OperationInput {
  principal: { principal: string };
  idempotencyKey: string;
  kind: string;
  requestHash: string;
  resourceType: string;
  resourceId: string;
  requestId: string;
}

export interface OperationReply {
  status: number;
  body: unknown;
  replayed?: boolean;
  event?: Record<string, unknown>;
}

export function errorObject(error: IntegrationRequestError, requestId: string): IntegrationErrorObject {
  return {
    code: error.code,
    message: error.message,
    requestId,
    retryable: error.retryable,
    ...(error.retryable ? { retryAfterSeconds: 1 } : {}),
    ...(error.details ? { details: error.details } : {})
  };
}

function failure(error: IntegrationRequestError, requestId: string): ExecutionResult {
  const object = errorObject(error, requestId);
  return { status: error.status, body: { error: object }, error: object };
}

// A replay returns the stored response; a retry after a crash reuses the pre-assigned resource id.
// For atomic effects, the caller runs the callback and its operation writer in the same transaction.
export function createIntegrationOperationExecutor(leaseSeconds = OPERATION_LEASE_SECONDS) {
  return async function executeOperation(
    storage: IntegrationOperationWriter,
    input: OperationInput,
    execute: (operation: IntegrationOperationRecord) => Promise<ExecutionResult>
  ): Promise<OperationReply> {
    const begun = await storage.beginIntegrationOperation({
      operationId: randomUUID(),
      principal: input.principal.principal,
      idempotencyKey: input.idempotencyKey,
      kind: input.kind,
      requestHash: input.requestHash,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      leaseSeconds
    });
    let operation = begun.operation;
    if (!begun.created) {
      if (operation.requestHash !== input.requestHash) throw new IntegrationRequestError("idempotency_key_reused", "Idempotency-Key was used with another request", 409, { operationId: operation.operationId });
      if (operation.state !== "running") {
        return { status: operation.responseStatus ?? 200, body: operation.responseBody, replayed: true };
      }
      const claimed = await storage.claimIntegrationOperation(operation.operationId, leaseSeconds);
      if (!claimed) throw new IntegrationRequestError("idempotency_in_progress", "Operation is in progress", 409, { operationId: operation.operationId }, true);
      operation = claimed;
    }
    let result: ExecutionResult;
    try {
      result = await execute(operation);
    } catch (error) {
      if (error instanceof IntegrationRequestError) {
        result = failure(error, input.requestId);
      } else {
        await storage.releaseIntegrationOperation(operation.operationId).catch(() => undefined);
        throw error;
      }
    }
    try {
      const completed = await storage.completeIntegrationOperation(operation.operationId, {
        state: result.error ? "failed" : "succeeded",
        resultRevision: result.revision ?? null,
        error: result.error ?? null,
        responseStatus: result.status,
        responseBody: result.body
      });
      if (!completed) throw new Error("integration_operation_completion_missing");
    } catch (error) {
      // Releasing enables an immediate retry outside a transaction; inside one, let the caller roll back the effect and receipt.
      await storage.releaseIntegrationOperation(operation.operationId).catch(() => undefined);
      throw error;
    }
    return {
      status: result.status, body: result.firstBody ?? result.body,
      event: { service: "api", event: "integration_operation", requestId: input.requestId,
        principal: input.principal.principal, kind: input.kind, operationId: operation.operationId,
        resourceId: input.resourceId, status: result.status, code: result.error?.code }
    };
  };
}

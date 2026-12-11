import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { RoomFenceUnavailable } from "./identity/fence-transaction.js";

const pollingRoomSession = new AsyncLocalStorage<true>();
const ROOM_SESSION_POLL_CHECKOUT_TIMEOUT_MS = 1_000;

export function withRoomSessionPollBudget<T>(read: () => T): T {
  return pollingRoomSession.run(true, read);
}

export function roomSessionPollCapacityError(pool: Pool): RoomFenceUnavailable | undefined {
  const { totalCount, idleCount, waitingCount, options: { max } } = pool;
  const available = max - totalCount + idleCount - waitingCount;
  // Count queued checkouts against idle capacity and leave the last connection to other work.
  const reservedIdle = idleCount > 0 && waitingCount >= idleCount;
  // With any idle client, pg-pool queues connect() until the next tick. If older
  // waiters need all idle clients, the poll could start an unbounded new connection then.
  if (reservedIdle || available <= (max > 1 ? 1 : 0)) {
    return new RoomFenceUnavailable(new Error("room_poll_pool_busy"));
  }
}

type ConnectCallback = (err: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/** Guard each checkout, including Pool.query(), without changing how other work uses the shared pool. */
export class ApiPostgresPool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (!pollingRoomSession.getStore()) return callback ? super.connect(callback) : super.connect();

    const unavailable = roomSessionPollCapacityError(this);
    if (unavailable) {
      if (!callback) return Promise.reject(unavailable);
      queueMicrotask(() => callback(unavailable, undefined, () => undefined));
      return;
    }

    // The admission check ensures pg-pool will either take an idle client or
    // start a new connection synchronously. In both cases it arms the timeout here.
    // Restore the shared setting before any other caller can use it.
    const previousTimeout = this.options.connectionTimeoutMillis;
    this.options.connectionTimeoutMillis = previousTimeout
      ? Math.min(previousTimeout, ROOM_SESSION_POLL_CHECKOUT_TIMEOUT_MS)
      : ROOM_SESSION_POLL_CHECKOUT_TIMEOUT_MS;
    try {
      if (callback) return super.connect((error, client, release) => {
        callback(error ? new RoomFenceUnavailable(error) : undefined, client, release);
      });
      return super.connect().catch(error => { throw new RoomFenceUnavailable(error); });
    } finally {
      this.options.connectionTimeoutMillis = previousTimeout;
    }
  }
}

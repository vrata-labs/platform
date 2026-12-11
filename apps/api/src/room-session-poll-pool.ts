import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { RoomFenceUnavailable } from "./identity/fence-transaction.js";

const pollingRoomSession = new AsyncLocalStorage<true>();

export function withRoomSessionPollBudget<T>(read: () => T): T {
  return pollingRoomSession.run(true, read);
}

export function roomSessionPollCapacityError(pool: Pool): RoomFenceUnavailable | undefined {
  const { totalCount, idleCount, waitingCount, options: { max } } = pool;
  const available = max - totalCount + idleCount - waitingCount;
  // Count queued checkouts against idle capacity and leave the last connection to other work.
  if (available <= (max > 1 ? 1 : 0)) return new RoomFenceUnavailable(new Error("room_poll_pool_busy"));
}

type ConnectCallback = (err: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/** Guard each checkout, including Pool.query(), without changing how other work uses the shared pool. */
export class ApiPostgresPool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    const unavailable = pollingRoomSession.getStore() && roomSessionPollCapacityError(this);
    if (unavailable) {
      if (!callback) return Promise.reject(unavailable);
      queueMicrotask(() => callback(unavailable, undefined, () => undefined));
      return;
    }
    return callback ? super.connect(callback) : super.connect();
  }
}

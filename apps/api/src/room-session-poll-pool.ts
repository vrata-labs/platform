import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";
import { RoomFenceUnavailable } from "./identity/fence-transaction.js";

const pollingRoomSession = new AsyncLocalStorage<true>();
const ROOM_SESSION_POLL_CHECKOUT_TIMEOUT_MS = 1_000;
// Polls can retry on the next tick of the one-second polling interval.
export const ROOM_SESSION_POLL_LOCK_TIMEOUT_MS = 150;

export function withRoomSessionPollBudget<T>(read: () => T): T {
  return pollingRoomSession.run(true, read);
}

export function isRoomSessionPoll(): boolean {
  return pollingRoomSession.getStore() === true;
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
  private readonly previousLockTimeouts = new WeakMap<PoolClient, string>();

  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    const polling = isRoomSessionPoll();
    if (callback) return this.checkout(polling, callback);
    if (!polling) return super.connect().then(client => this.prepareClient(client, false));
    return new Promise<PoolClient>((resolve, reject) => this.checkout(polling, (error, client) => {
      if (client) resolve(client);
      else reject(error);
    }));
  }

  private checkout(polling: boolean, done: ConnectCallback): void {
    const acquired: ConnectCallback = (error, client, release) => {
      if (error || !client) return done(polling ? new RoomFenceUnavailable(error) : error, undefined, release);
      const prepared = this.prepareClient(client, polling);
      if (!(prepared instanceof Promise)) return done(undefined, prepared, release);
      void prepared.then(
        preparedClient => done(undefined, preparedClient, release),
        (error: Error) => done(polling ? new RoomFenceUnavailable(error) : error, undefined, release)
      );
    };
    if (!polling) return super.connect(acquired);

    const unavailable = roomSessionPollCapacityError(this);
    if (unavailable) {
      queueMicrotask(() => done(unavailable, undefined, () => undefined));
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
      return super.connect(acquired);
    } finally {
      this.options.connectionTimeoutMillis = previousTimeout;
    }
  }

  private prepareClient(client: PoolClient, polling: boolean): PoolClient | Promise<PoolClient> {
    const previousTimeout = this.previousLockTimeouts.get(client);
    if (polling === (previousTimeout !== undefined)) return client;
    // Reconfigure only when a client switches between polls and other work.
    // The client is still checked out, so no other caller can see the wrong setting.
    const onError = () => { /* The in-flight query also rejects on connection loss. */ };
    client.on("error", onError);
    return this.switchLockTimeout(client, previousTimeout).then(() => {
      client.off("error", onError);
      return client;
    }, (error: Error) => {
      client.off("error", onError);
      client.release(error);
      throw error;
    });
  }

  private async switchLockTimeout(client: PoolClient, previousTimeout: string | undefined): Promise<void> {
    if (previousTimeout !== undefined) {
      await client.query("select set_config('lock_timeout',$1,false)", [previousTimeout]);
      this.previousLockTimeouts.delete(client);
      return;
    }

    // Set a server-side limit even for the ordinary SELECTs before the room fence.
    // pg_settings reports milliseconds; zero means unlimited.
    const { rows: [previous] } = await client.query<{ milliseconds: string }>(`
      with previous as materialized (select setting::int as milliseconds from pg_settings where name='lock_timeout')
      select milliseconds::text, set_config('lock_timeout',least(nullif(milliseconds,0),$1::int)::text,false)
      from previous`, [ROOM_SESSION_POLL_LOCK_TIMEOUT_MS]);
    this.previousLockTimeouts.set(client, previous.milliseconds);
  }
}

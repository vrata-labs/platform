import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { RoomFenceUnavailable } from "./identity/fence-transaction.js";

const pollingRoomSession = new AsyncLocalStorage<{ deadline?: number }>();
const ROOM_SESSION_POLL_CHECKOUT_TIMEOUT_MS = 1_000;
const ROOM_SESSION_POLL_HINT_TIMEOUT_MS = 150;
// Polls can retry on the next tick of the one-second polling interval.
export const ROOM_SESSION_POLL_LOCK_TIMEOUT_MS = 150;

export function withRoomSessionPollBudget<T>(read: () => T): T {
  return pollingRoomSession.run({}, read);
}

export function isRoomSessionPoll(): boolean {
  return pollingRoomSession.getStore() !== undefined;
}

function remainingMs(deadline: number): number {
  return Math.ceil(deadline - performance.now());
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

  constructor(config: PoolConfig) {
    super(config);
    // pg-pool has already discarded the idle client when it emits this error.
    this.on("error", error => console.warn(`postgres idle connection lost: ${error.message}`));
  }

  async queryPollHint(text: string, values: string[]) {
    if (!isRoomSessionPoll()) return this.query(text, values);

    // Unlike an HTTP timer, this budget also gives up the database slot before
    // the required authority read tries to check out its own connection.
    const deadline = performance.now() + ROOM_SESSION_POLL_HINT_TIMEOUT_MS;
    const client = await pollingRoomSession.run({ deadline }, () => this.connect());
    const onError = () => { /* The in-flight query also rejects on connection loss. */ };
    client.on("error", onError);
    let failed = true;
    try {
      const timeout = remainingMs(deadline);
      if (timeout <= 0) throw new Error("room_poll_hint_timeout");
      const query = { text, values, query_timeout: timeout };
      const result = await client.query(query);
      failed = false;
      return result;
    } finally {
      client.release(failed);
      client.off("error", onError);
    }
  }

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
    const previousTimeout = this.options.connectionTimeoutMillis;
    const deadline = polling ? Math.min(
      performance.now() + Math.min(previousTimeout || Infinity, ROOM_SESSION_POLL_CHECKOUT_TIMEOUT_MS),
      pollingRoomSession.getStore()?.deadline ?? Infinity
    ) : undefined;
    const acquired: ConnectCallback = (error, client, release) => {
      if (error || !client) return done(polling ? new RoomFenceUnavailable(error) : error, undefined, release);
      const prepared = this.prepareClient(client, polling, deadline);
      if (!(prepared instanceof Promise)) return done(undefined, prepared, release);
      void prepared.then(
        preparedClient => done(undefined, preparedClient, release),
        (error: Error) => done(polling ? new RoomFenceUnavailable(error) : error, undefined, release)
      );
    };
    if (deadline === undefined) return super.connect(acquired);

    const timeout = remainingMs(deadline);
    const unavailable = timeout <= 0
      ? new RoomFenceUnavailable(new Error("room_poll_checkout_timeout"))
      : roomSessionPollCapacityError(this);
    if (unavailable) {
      queueMicrotask(() => done(unavailable, undefined, () => undefined));
      return;
    }

    // pg-pool arms its idle-queue or connection timeout inside connect().
    // Restore the shared setting before any other caller can use it.
    this.options.connectionTimeoutMillis = timeout;
    try {
      return super.connect(acquired);
    } finally {
      this.options.connectionTimeoutMillis = previousTimeout;
    }
  }

  private prepareClient(client: PoolClient, polling: boolean,
    deadline = performance.now() + ROOM_SESSION_POLL_CHECKOUT_TIMEOUT_MS): PoolClient | Promise<PoolClient> {
    const timeout = remainingMs(deadline);
    if (timeout <= 0) {
      const error = new Error("room_poll_checkout_timeout");
      client.release(error);
      return Promise.reject(error);
    }
    const previousTimeout = this.previousLockTimeouts.get(client);
    if (polling === (previousTimeout !== undefined)) return client;
    // Reconfigure only when a client switches between polls and other work.
    // The client is still checked out, so no other caller can see the wrong setting.
    const onError = () => { /* The in-flight query also rejects on connection loss. */ };
    client.on("error", onError);
    return this.switchLockTimeout(client, previousTimeout, timeout).then(() => {
      client.off("error", onError);
      return client;
    }, (error: Error) => {
      client.off("error", onError);
      client.release(error);
      throw error;
    });
  }

  private async switchLockTimeout(client: PoolClient, previousTimeout: string | undefined, timeout: number): Promise<void> {
    if (previousTimeout !== undefined) {
      const query = { text: "select set_config('lock_timeout',$1,false)", values: [previousTimeout], query_timeout: timeout };
      await client.query(query);
      this.previousLockTimeouts.delete(client);
      return;
    }

    // Set a server-side limit even for the ordinary SELECTs before the room fence.
    // pg_settings reports milliseconds; zero means unlimited.
    const query = { text: `
      with previous as materialized (select setting::int as milliseconds from pg_settings where name='lock_timeout')
      select milliseconds::text, set_config('lock_timeout',least(nullif(milliseconds,0),$1::int)::text,false)
      from previous`, values: [ROOM_SESSION_POLL_LOCK_TIMEOUT_MS], query_timeout: timeout };
    const { rows: [previous] } = await client.query<{ milliseconds: string }>(query);
    this.previousLockTimeouts.set(client, previous.milliseconds);
  }
}

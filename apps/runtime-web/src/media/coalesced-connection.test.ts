import assert from "node:assert/strict";
import test from "node:test";

import { createCoalescedConnection } from "./coalesced-connection.js";

test("failed connection cleans its resource and permits a fresh retry", async () => {
  let created = 0;
  const cleaned: number[] = [];
  let rejectConnection!: (error: Error) => void;
  const connectionGate = new Promise<void>((_resolve, reject) => { rejectConnection = reject; });
  const connector = createCoalescedConnection({
    create: () => ({ id: ++created }),
    connect: async (resource) => {
      if (resource.id === 1) {
        await connectionGate;
      }
    },
    cleanupFailed: (resource) => { cleaned.push(resource.id); }
  });

  const first = connector.ensure();
  const concurrent = connector.ensure();
  assert.equal(first, concurrent);
  assert.equal(created, 1);

  rejectConnection(new Error("connect_failed"));
  await assert.rejects(Promise.all([first, concurrent]), /connect_failed/);
  assert.deepEqual(cleaned, [1]);
  assert.equal(connector.hasInFlight(), false);

  const retry = await connector.ensure();
  assert.equal(retry.id, 2);
  assert.equal(created, 2);
  assert.deepEqual(cleaned, [1]);
});

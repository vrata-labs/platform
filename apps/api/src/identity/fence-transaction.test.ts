import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { type Pool } from "pg";
import { IdentityBoundaryError } from "./legacy-boundary.js";
import { RoomFenceCommitUncertain, roomFenceTransaction, uncertainRoomCommit } from "./fence-transaction.js";

function fakePool(failure: Error, failCommit: boolean) {
  const commands: string[] = [];
  let discarded: Error | undefined;
  const client = Object.assign(new EventEmitter(), {
    async query(command: string) {
      commands.push(command);
      if (command === "commit" && failCommit) throw failure;
      return { rows: [], rowCount: 0 };
    },
    release(error?: Error) { discarded = error; }
  });
  return { pool: { connect: async () => client } as unknown as Pool, commands, client,
    discarded: () => discarded };
}

test("a lost COMMIT acknowledgement survives HTTP error mapping and forbids destructive compensation", async () => {
  const network = Object.assign(new Error("acknowledgement lost"), { code: "ECONNRESET" });
  const f = fakePool(network, true);
  let published = false;
  let caught: unknown;
  try { await roomFenceTransaction(f.pool, {}, async () => { published = true; return "document"; }); }
  catch (error) { caught = error; }
  assert.equal(published, true);
  assert.ok(caught instanceof RoomFenceCommitUncertain);
  assert.equal(uncertainRoomCommit(caught), true);
  assert.equal(uncertainRoomCommit(new IdentityBoundaryError(503, "identity_authority_unavailable", caught)), true);
  assert.equal(f.discarded(), network);
  assert.ok(f.commands.includes("rollback"), "best-effort rollback does not prove that a possibly committed publication was undone");
  assert.equal(f.client.listenerCount("error"), 0);
});

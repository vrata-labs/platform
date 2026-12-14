import assert from "node:assert/strict";
import test from "node:test";
import { createRoomNotesHarness, deferred } from "./testing/room-notes-harness.js";
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import { makeNotesExchange } from "./testing/room-notes-harness.js";
import { createRoomEffectFacade } from "./identity/effect-facade.js";

const root = "/api/rooms/demo-room/notes";

test("a role or epoch revoked while the notes body is pending prevents the guarded write", async (t) => {
  const h = createRoomNotesHarness(t); h.actor.identityProtocolVersion = 2;
  const entered = deferred<void>(), failure = new Error("identity_recovery_required"); let revoked = false;
  Object.defineProperty(h.actor, "permissions", { configurable: true,
    get() { entered.resolve(); return ["notes.view", "notes.edit"]; } });
  h.context.runGuardedRoomEffect = async (_storage, _actor, _room, _permission, effect) => {
    if (revoked) throw failure;
    return effect(createRoomEffectFacade(h.storage, { roomWrite: true, check: () => {} }));
  };
  const write = t.mock.method(h.storage, "upsertRoomNote");
  const body = Object.assign(new PassThrough(), { headers: {} }) as unknown as IncomingMessage;
  const exchange = makeNotesExchange("PUT", `${root}/shared`);
  const pending = h.route(body, exchange.response, "PUT", exchange.url, h.storage)!;
  await entered.promise; (body as unknown as PassThrough).write('{"content":'); revoked = true;
  (body as unknown as PassThrough).end('"stale"}');
  await assert.rejects(pending, error => error === failure);
  assert.equal(write.mock.callCount(), 0); assert.equal(exchange.output.writes, 0);
});

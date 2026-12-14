import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import type { WebSocket } from "ws";
import { guardLegacySocket, type IdentityProtocolPolicy } from "./identity-boundary.js";

const legacy = { minimumProtocolVersion: 1, roomRequiresV2: false };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
class Socket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  code?: number;
  reason?: string;
  close(code = 1000, reason = "") { this.code = code; this.reason = reason; this.readyState = 3; this.emit("close", code, reason); }
  incoming(type: string) { this.emit("message", Buffer.from(JSON.stringify({ type }))); }
}
const asSocket = (value: Socket) => value as unknown as WebSocket;

test("socket closes after activation before executing a privileged command", async () => {
  const socket = new Socket(); let minimumProtocolVersion = 1, admitted = 0;
  const executed: string[] = [];
  guardLegacySocket({ socket: asSocket(socket), roomId: "room", readPolicy: async () => ({ ...legacy, minimumProtocolVersion }),
    admit: () => { admitted++; }, dispatch: raw => executed.push(JSON.parse(String(raw)).type) });
  socket.incoming("participant_update");
  await tick();
  assert.equal(admitted, 1);
  assert.deepEqual(executed, ["participant_update"]);
  minimumProtocolVersion = 2;
  socket.incoming("surface_create_object");
  await tick();
  assert.equal(socket.code, 4406);
  assert.equal(socket.reason, "identity_upgrade_required");
  assert.deepEqual(executed, ["participant_update"]);
});

test("pending admission has a bounded queue and authority failures fail closed", async () => {
  const socket = new Socket(); const policy = deferred<IdentityProtocolPolicy>(); let admitted = 0;
  guardLegacySocket({ socket: asSocket(socket), roomId: "room", readPolicy: () => policy.promise, admit() { admitted++; }, dispatch() {} });
  for (let i = 0; i < 129; i++) socket.incoming("participant_update");
  assert.equal(socket.code, 1009);
  policy.resolve(legacy); await tick(); assert.equal(admitted, 0);
  const unavailable = new Socket();
  guardLegacySocket({ socket: asSocket(unavailable), roomId: "room", readPolicy: async () => { throw new Error("offline"); }, admit() { admitted++; }, dispatch() {} });
  await tick(); assert.equal(unavailable.code, 1013); assert.equal(admitted, 0);
});

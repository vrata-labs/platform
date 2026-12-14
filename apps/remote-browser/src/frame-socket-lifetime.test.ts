import assert from "node:assert/strict";
import test from "node:test";
import { attachFrameSocketLifetime, type FrameSocketPort } from "./frame-socket-lifetime.js";

// Stands in for an accepted ws socket: like an EventEmitter, an 'error' with no listener throws.
function fakeSocket() {
  const errorListeners: Array<() => void> = [];
  const closeListeners: Array<() => void> = [];
  const registered: string[] = [];
  const calls: string[] = [];
  let open = true;
  const port: FrameSocketPort = {
    isOpen: () => open,
    close: (code, reason) => { calls.push(`close:${code}:${reason}`); open = false; },
    terminate: () => { calls.push("terminate"); open = false; },
    onError: listener => { registered.push("error"); errorListeners.push(listener); },
    onClose: listener => { registered.push("close"); closeListeners.push(listener); }
  };
  return {
    port,
    calls,
    registered,
    emitError() {
      if (errorListeners.length === 0) throw new Error("unhandled socket error");
      for (const listener of errorListeners) listener();
    },
    emitClose() {
      open = false;
      for (const listener of closeListeners) listener();
    }
  };
}

// One socket whose lease ends at 10 s; every socket's peers close into the shared `closed` log.
function admit(closed: string[], clock: { now: number }, isCurrent: () => boolean = () => true) {
  const socket = fakeSocket();
  let detached = 0;
  let disconnects = 0;
  let timer: (() => void) | undefined;
  const lifetime = attachFrameSocketLifetime<string>({
    socket: socket.port,
    leaseExpiresAtSeconds: 10,
    isCurrent,
    closePeer: (frame, nonce) => { closed.push(`${frame}/${nonce}`); },
    detach: () => { detached += 1; },
    onDisconnect: () => { disconnects += 1; },
    now: () => clock.now,
    schedule: callback => { timer = callback; return () => { timer = undefined; }; }
  });
  return { socket, lifetime, detached: () => detached, disconnects: () => disconnects, fireTimer: () => timer?.() };
}

test("a replaced executor fails the send gate, and its stale negotiation cannot install or close after retirement", () => {
  const closed: string[] = [];
  let current = true;
  const viewer = admit(closed, { now: 9_000 }, () => current);
  const pending = viewer.lifetime!.peer.begin()!;
  assert.equal(pending.attach("frame-a"), true);
  current = false;
  assert.equal(viewer.lifetime!.isLive(), false);
  // The gate only decides sends; replacement closes the socket through stopSession, whose close event retires it.
  assert.deepEqual(closed, []);
  assert.deepEqual(viewer.socket.calls, []);
  viewer.socket.emitClose();
  assert.deepEqual(closed, [`frame-a/${pending.nonce}`]);
  assert.equal(viewer.detached(), 1);
  assert.equal(pending.isCurrent(), false);
  assert.equal(pending.complete("frame-a"), false);
  pending.discard("frame-a");
  assert.deepEqual(closed, [`frame-a/${pending.nonce}`]);
});

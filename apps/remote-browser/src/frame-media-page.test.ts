import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { remoteBrowserCloseMediaPeerInPage, remoteBrowserCreateMediaAnswerInPage, type RemoteBrowserPageMediaState } from "./frame-media-page.js";

// Node stand-ins for the page globals; real Chromium coverage follows separately.
class FakePeer {
  static created: FakePeer[] = [];
  static gates: Array<Promise<void> | undefined> = [];
  /** Runs inside the constructor, e.g. to let the clock pass a deadline while the peer is built. */
  static onConstruct: (() => void) | undefined;
  closed = false;
  iceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = null;
  private readonly gate = FakePeer.gates[FakePeer.created.length];
  constructor() {
    FakePeer.created.push(this);
    FakePeer.onConstruct?.();
  }
  addTrack(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
  async setRemoteDescription(offer: RTCSessionDescriptionInit): Promise<void> {
    await this.gate;
    if (offer.sdp === "reject") throw new Error("fake_invalid_offer");
  }
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "fake-answer" };
  }
  async setLocalDescription(answer: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = answer;
  }
  close(): void {
    this.closed = true;
  }
}

class FakeTrack {
  readyState = "live";
  constructor(readonly kind: string) {}
  stop(): void {
    this.readyState = "ended";
  }
}

class FakeStream {
  constructor(private readonly tracks: FakeTrack[]) {}
  getTracks(): FakeTrack[] {
    return this.tracks;
  }
}

const offer: RTCSessionDescriptionInit = { type: "offer", sdp: "fake-offer" };
const flush = () => new Promise((resolve) => setImmediate(resolve));
const trackStates = (stream: FakeStream | undefined) => stream?.getTracks().map((track) => track.readyState);
const answer = (nonce: string, expiresAtMs: number, sdp = "fake-offer") =>
  remoteBrowserCreateMediaAnswerInPage({ offer: { type: "offer", sdp }, iceServers: [], nonce, expiresAtMs });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Drives the page's window timers and Date.now, so deadlines and source polls run deterministically.
function fakeClock(t: TestContext) {
  let now = 1_000_000;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  t.mock.method(Date, "now", () => now);
  return {
    setTimeout: (callback: () => void, delay = 0) => {
      timers.set(++nextId, { at: now + delay, callback });
      return nextId;
    },
    clearTimeout: (id?: number) => {
      if (id !== undefined) timers.delete(id);
    },
    pending: () => timers.size,
    /** Moves the clock without running timers, as time passing inside one synchronous call would. */
    jump(ms: number) {
      now += ms;
    },
    async advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers].sort(([, left], [, right]) => left.at - right.at)) {
        if (timer.at > now || !timers.has(id)) continue;
        timers.delete(id);
        timer.callback();
        await flush();
      }
    }
  };
}

function installPage(clock: ReturnType<typeof fakeClock>, gates: Array<Promise<void> | undefined> = []) {
  FakePeer.created = [];
  FakePeer.gates = gates;
  FakePeer.onConstruct = undefined;
  const fakeWindow: Record<string, unknown> = { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, innerWidth: 1280, innerHeight: 720 };
  const captured: FakeStream[] = [];
  const video = {
    videoWidth: 640,
    videoHeight: 360,
    srcObject: null as FakeStream | null,
    // Each element capture is a fresh stream with its own tracks.
    captureStream: () => {
      const stream = new FakeStream([new FakeTrack("video"), new FakeTrack("audio")]);
      captured.push(stream);
      return stream;
    },
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 640, height: 360 })
  };
  let videoPresent = true;
  const globals: Record<string, unknown> = {
    window: fakeWindow,
    document: { querySelectorAll: (selector: string) => (selector === "video" && videoPresent ? [video] : []) },
    location: { href: "https://media.example.test/" },
    MediaStream: FakeStream,
    RTCPeerConnection: FakePeer
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const state = () => fakeWindow.__VRATA_REMOTE_BROWSER_MEDIA__ as RemoteBrowserPageMediaState | undefined;
  return {
    state,
    video,
    captured,
    showVideo: (present: boolean) => { videoPresent = present; },
    restore: () => {
      FakePeer.onConstruct = undefined;
      const nonce = state()?.peerNonce;
      if (nonce) remoteBrowserCloseMediaPeerInPage(nonce);
      for (const key of Object.keys(globals)) delete (globalThis as Record<string, unknown>)[key];
    }
  };
}

test("a negotiation displaced mid-await closes only its own peer and keeps the newer owner", async (t) => {
  const gate = deferred();
  const page = installPage(fakeClock(t), [gate.promise]);
  try {
    const expiresAtMs = Date.now() + 60_000;
    const first = remoteBrowserCreateMediaAnswerInPage({ offer, iceServers: [], nonce: "nonce-1", expiresAtMs });
    await flush();
    assert.equal(FakePeer.created.length, 1);
    assert.equal(page.state()?.peerNonce, "nonce-1");
    const second = await remoteBrowserCreateMediaAnswerInPage({ offer, iceServers: [], nonce: "nonce-2", expiresAtMs });
    assert.equal(second.ok, true);
    const [older, newer] = FakePeer.created;
    assert.equal(older.closed, true);
    gate.resolve();
    const stale = await first;
    assert.equal(stale.ok, false);
    assert.equal(stale.errorCode, "media_answer_failed");
    assert.equal(newer.closed, false);
    assert.equal(page.state()?.peerNonce, "nonce-2");
    assert.equal(remoteBrowserCloseMediaPeerInPage("nonce-1"), false);
    assert.equal(newer.closed, false);
    assert.equal(remoteBrowserCloseMediaPeerInPage("nonce-2"), true);
    assert.equal(newer.closed, true);
    assert.equal(page.state()?.pc, undefined);
  } finally {
    page.restore();
  }
});

test("cleanup stops only the tracks this peer captured, never a newer owner's", async (t) => {
  const page = installPage(fakeClock(t));
  try {
    const expiresAtMs = Date.now() + 60_000;
    assert.equal((await answer("nonce-1", expiresAtMs)).ok, true);
    assert.equal(remoteBrowserCloseMediaPeerInPage("nonce-1"), true);
    assert.deepEqual(trackStates(page.captured[0]), ["ended", "ended"]);
    assert.equal((await answer("nonce-2", expiresAtMs)).ok, true);
    assert.equal((await answer("nonce-3", expiresAtMs)).ok, true);
    // Displacement tears down the displaced peer with its own capture; stale cleanup leaves the newer one alone.
    assert.deepEqual(trackStates(page.captured[1]), ["ended", "ended"]);
    assert.equal(remoteBrowserCloseMediaPeerInPage("nonce-2"), false);
    assert.deepEqual(trackStates(page.captured[2]), ["live", "live"]);
    const failed = await answer("nonce-4", expiresAtMs, "reject");
    assert.equal(failed.errorCode, "media_answer_failed");
    assert.deepEqual(trackStates(page.captured[3]), ["ended", "ended"]);
  } finally {
    page.restore();
  }
});

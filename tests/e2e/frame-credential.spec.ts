import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  decodeRemoteBrowserFrameToken, isRemoteBrowserFrameBinding, type RemoteBrowserFrameBinding
} from "../../packages/shared-types/src/remote-browser-frame-token.js";
import { parseRoomSessionTokenPayload, type RoomSessionTokenPayload } from "../../packages/shared-types/src/session-token.js";

// Local only: real API -> room-state -> remote-browser frame transport without the runtime UI or WebGL. Credentials,
// URLs, SDP and message bodies stay in test memory; assertions compare scalars only. Never tagged for staging.
test.use({ trace: "off", screenshot: "off", video: "off" });

const { WebSocket: NodeWebSocket } = createRequire(resolve("apps/remote-browser/package.json"))("ws");
type NodeSocket = InstanceType<typeof NodeWebSocket>;

// The local services inherit these; the defaults are the non-production fallbacks both services use.
const frameTokenSecret = process.env.REMOTE_BROWSER_TOKEN_SECRET?.trim() || "dev-remote-browser-secret";

interface RemoteBrowserWireState { status?: unknown; executorSessionId?: unknown; executorInstanceId?: unknown; frameStreamId?: unknown }
interface WireObject { type?: unknown; revision?: unknown; state?: RemoteBrowserWireState }
interface CommandResult { accepted: boolean; objectId: string | null; blockedReason: string | null }
interface FrameCredential { status: number; token: string | null; expiresInSeconds: number | null; frameStreamUrl: string | null; error: string | null }
interface FrameProbe {
  opened: Promise<boolean>;
  closed: Promise<{ code: number; reason: string; atMs: number }>;
  frameCount: () => number;
  writeRaw: (bytes: Buffer) => boolean;
}
interface FrameSockets { connect: (url: string) => FrameProbe; dispose: () => void }
interface HostRoom {
  readonly roomId: string;
  readonly sessionToken: string;
  readonly proof: RoomSessionTokenPayload;
  readonly frames: FrameSockets;
  object: (objectId: string) => WireObject | undefined;
  command: (message: Record<string, unknown>) => Promise<CommandResult>;
  dispose: () => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, Math.max(0, ms)));
const demoUrl = (baseURL: string) => new URL("/remote-browser-demo.html", baseURL).toString();

async function settle<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>(done => { timer = setTimeout(() => done(null), Math.max(0, timeoutMs)); })]);
  } finally {
    clearTimeout(timer);
  }
}

function frameSockets(): FrameSockets {
  const owned = new Set<NodeSocket>();
  return {
    connect(url) {
      const socket: NodeSocket = new NodeWebSocket(url);
      owned.add(socket);
      let frames = 0;
      socket.on("message", (raw: Buffer) => {
        try {
          const message = JSON.parse(String(raw)) as { type?: unknown; dataUrl?: unknown };
          if (message.type === "frame" && typeof message.dataUrl === "string" && message.dataUrl.startsWith("data:image/")) frames += 1;
        } catch { /* only the frame count is kept */ }
      });
      // A refused upgrade surfaces as an error followed by close; only the outcome is kept.
      socket.on("error", () => undefined);
      const closed = new Promise<{ code: number; reason: string; atMs: number }>(done => {
        socket.once("close", (code: number, reason: Buffer) => { owned.delete(socket); done({ code, reason: reason.toString("utf8"), atMs: Date.now() }); });
      });
      const opened = new Promise<boolean>(done => { socket.once("open", () => done(true)); socket.once("close", () => done(false)); });
      // Writes onto this test-owned socket's transport, outside the client's own framing.
      const writeRaw = (bytes: Buffer): boolean => {
        const transport = socket._socket as { writable?: boolean; write: (chunk: Buffer) => boolean } | null | undefined;
        if (!transport?.writable) return false;
        transport.write(bytes);
        return true;
      };
      return { opened, closed, frameCount: () => frames, writeRaw };
    },
    dispose() {
      for (const socket of owned) socket.terminate();
      owned.clear();
    }
  };
}

function readProof(token: string): RoomSessionTokenPayload | null {
  try {
    return parseRoomSessionTokenPayload(JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

async function joinHostRoom(baseURL: string): Promise<HostRoom> {
  const roomId = `frame-credential-${randomUUID()}`;
  const participantId = `frame-host-${randomUUID()}`;
  const admitted = await fetch(new URL("/api/tokens/state", baseURL), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ roomId, participantId, displayName: "Frame credential host", requestedRole: "host" })
  });
  expect(admitted.status).toBe(200);
  const body = await admitted.json() as { token?: unknown; role?: unknown };
  expect(body.role).toBe("host");
  expect(typeof body.token).toBe("string");
  const sessionToken = body.token as string;
  const proof = readProof(sessionToken);
  expect(proof !== null && proof.roomId === roomId && proof.participantId === participantId && proof.role === "host").toBe(true);

  const address = new URL(process.env.E2E_ROOM_STATE_PUBLIC_URL!);
  address.searchParams.set("roomId", roomId);
  address.searchParams.set("participantId", participantId);
  address.searchParams.set("accessToken", sessionToken);
  const socket: NodeSocket = new NodeWebSocket(address);
  let objects: Record<string, WireObject> = {};
  let snapshots = 0;
  const results = new Map<string, CommandResult>();
  socket.on("message", (raw: Buffer) => {
    let message: {
      type?: unknown;
      room?: { mediaObjects?: { objects?: Record<string, WireObject> } } | null;
      result?: { accepted?: unknown; commandId?: unknown; objectId?: unknown; blockedReason?: unknown };
    };
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (message.type === "room_state" && message.room) {
      objects = message.room.mediaObjects?.objects ?? {};
      snapshots += 1;
    } else if ((message.type === "surface_command_result" || message.type === "access_denied") && typeof message.result?.commandId === "string") {
      results.set(message.result.commandId, {
        accepted: message.result.accepted === true,
        objectId: typeof message.result.objectId === "string" ? message.result.objectId : null,
        blockedReason: typeof message.result.blockedReason === "string" ? message.result.blockedReason : null
      });
    }
  });
  socket.on("error", () => undefined);
  await once(socket, "open");
  await expect.poll(() => snapshots > 0, { timeout: 10_000 }).toBe(true);

  const ownedObjects = new Set<string>();
  const frames = frameSockets();
  return {
    roomId,
    sessionToken,
    proof: proof!,
    frames,
    object: objectId => objects[objectId],
    async command(message) {
      const commandId = randomUUID();
      socket.send(JSON.stringify({ ...message, commandId }));
      await expect.poll(() => results.has(commandId), { timeout: 10_000 }).toBe(true);
      const result = results.get(commandId)!;
      if (message.type === "surface_create_object" && result.accepted && result.objectId) ownedObjects.add(result.objectId);
      return result;
    },
    async dispose() {
      frames.dispose();
      if (socket.readyState === NodeWebSocket.OPEN) {
        for (const objectId of ownedObjects) {
          const commandId = randomUUID();
          socket.send(JSON.stringify({ type: "surface_stop_object", surfaceId: "debug-main", objectId, commandId }));
          const deadline = Date.now() + 5_000;
          while (!results.has(commandId) && Date.now() < deadline) await sleep(100);
        }
      }
      if (socket.readyState !== NodeWebSocket.CLOSED) {
        const closed = once(socket, "close").catch(() => undefined);
        socket.close();
        await settle(closed, 5_000);
      }
    }
  };
}

async function createRemoteBrowser(host: HostRoom): Promise<string> {
  const created = await host.command({ type: "surface_create_object", probeOnly: false, objectType: "remote-browser", surfaceId: "debug-main" });
  expect(created.accepted).toBe(true);
  expect(typeof created.objectId).toBe("string");
  const objectId = created.objectId!;
  await expect.poll(() => host.object(objectId)?.type ?? null, { timeout: 10_000 }).toBe("remote-browser");
  return objectId;
}

// One logical open keeps its inputEventId across revision retries; a caller may pin it to reuse an earlier open's id.
async function openUrl(host: HostRoom, objectId: string, url: string, inputEventId = `frame-credential-open-${randomUUID()}`): Promise<void> {
  let accepted = false;
  for (let attempt = 0; attempt < 3 && !accepted; attempt += 1) {
    const revision = host.object(objectId)?.revision;
    expect(typeof revision).toBe("number");
    const result = await host.command({
      type: "surface_patch_object_state",
      surfaceId: "debug-main",
      objectId,
      expectedRevision: revision,
      patch: { type: "open-url", url, inputEventId }
    });
    accepted = result.accepted;
    // Executor callbacks may advance the revision between snapshot and command; only that refusal is retried.
    if (!accepted) expect(result.blockedReason).toBe("revision-mismatch");
  }
  expect(accepted).toBe(true);
}

async function waitForActiveBinding(host: HostRoom, objectId: string, replacing?: string): Promise<RemoteBrowserFrameBinding> {
  await expect.poll(() => {
    const state = host.object(objectId)?.state;
    return {
      active: state?.status === "active",
      current: typeof state?.executorInstanceId === "string" && state.executorInstanceId !== replacing
    };
  }, { timeout: 30_000, intervals: [250, 500, 1000] }).toEqual({ active: true, current: true });
  const state = host.object(objectId)!.state!;
  const executorSessionId = String(state.executorSessionId);
  // The wire snapshot is the only binding source. Room-state does not publish frameStreamId (keeping the runtime
  // frame fallback inactive); the shared codec admits exactly one stream id per executor session.
  const binding = {
    roomId: host.roomId,
    objectId,
    executorSessionId,
    executorInstanceId: String(state.executorInstanceId),
    frameStreamId: typeof state.frameStreamId === "string" ? state.frameStreamId : `${executorSessionId}:frames`
  };
  expect(isRemoteBrowserFrameBinding(binding)).toBe(true);
  return binding;
}

async function requestFrameCredential(baseURL: string, bearer: string, binding: RemoteBrowserFrameBinding): Promise<FrameCredential> {
  const response = await fetch(new URL("/api/tokens/remote-browser-frame", baseURL), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify(binding)
  });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  return {
    status: response.status,
    token: typeof body?.token === "string" ? body.token : null,
    expiresInSeconds: typeof body?.expiresInSeconds === "number" ? body.expiresInSeconds : null,
    frameStreamUrl: typeof body?.frameStreamUrl === "string" ? body.frameStreamUrl : null,
    error: typeof body?.error === "string" ? body.error : null
  };
}

async function startActiveExecutor(host: HostRoom, baseURL: string) {
  const objectId = await createRemoteBrowser(host);
  await openUrl(host, objectId, demoUrl(baseURL));
  return { objectId, binding: await waitForActiveBinding(host, objectId) };
}

async function expectStreaming(host: HostRoom, credential: FrameCredential): Promise<FrameProbe> {
  const viewer = host.frames.connect(credential.frameStreamUrl!);
  expect(await settle(viewer.opened, 10_000)).toBe(true);
  await expect.poll(() => viewer.frameCount() > 0, { timeout: 15_000 }).toBe(true);
  return viewer;
}

test("a replacement executor instance closes the old frame socket and refuses its unexpired credential", async ({ baseURL }) => {
  test.setTimeout(60_000);
  const host = await joinHostRoom(baseURL!);
  try {
    const { objectId, binding: first } = await startActiveExecutor(host, baseURL!);
    const firstIssued = await requestFrameCredential(baseURL!, host.sessionToken, first);
    expect(firstIssued.status).toBe(200);
    const firstViewer = await expectStreaming(host, firstIssued);

    await openUrl(host, objectId, demoUrl(baseURL!));
    const second = await waitForActiveBinding(host, objectId, first.executorInstanceId);
    expect({
      sameSession: second.executorSessionId === first.executorSessionId,
      newInstance: second.executorInstanceId !== first.executorInstanceId
    }).toEqual({ sameSession: true, newInstance: true });
    expect(await settle(firstViewer.closed, 15_000) !== null).toBe(true);

    // Still inside its own lifetime, so a refusal can only come from the consumer's instance pin.
    expect(decodeRemoteBrowserFrameToken(firstIssued.token, frameTokenSecret) !== null).toBe(true);
    const replay = host.frames.connect(firstIssued.frameStreamUrl!);
    expect(await settle(replay.opened, 10_000)).toBe(false);

    const secondIssued = await requestFrameCredential(baseURL!, host.sessionToken, second);
    expect(secondIssued.status).toBe(200);
    await expectStreaming(host, secondIssued);
  } finally {
    await host.dispose();
  }
});

// The frame holding the source video, its peer harness and the production slot; a Page means its top frame.

// The top page always owns the live canvas stream. With "iframe" the video, the peers and the production functions
// live in a same-origin srcdoc child: a separate JS realm whose own MediaStream never matches the parent's stream.

// The top page's original stream, whichever realm plays it.

// New presented frames distinguish a playing source from a live but frozen track.

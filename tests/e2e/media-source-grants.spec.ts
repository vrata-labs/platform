import { expect, test, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startLocalLiveKitFixture } from "./local-livekit-fixture.js";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";
import { openMeetingPanel } from "./meeting-tools-acceptance.js";

// Genuine self-hosted RTC and the built main runtime. Credentials/SDP/candidates remain in memory, never in artifacts.
test.use({ trace: "off", screenshot: "off", video: "off", launchOptions: { args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });
test.describe.configure({ mode: "serial" });
const { RoomServiceClient, TrackSource } = createRequire(resolve("apps/api/package.json"))("livekit-server-sdk");
const STATE_SECRET = "owned-source-grants-browser-state-secret-32-bytes";
let livekit: Awaited<ReturnType<typeof startLocalLiveKitFixture>>;
test.beforeAll(async () => { test.setTimeout(240_000); expect(!!process.env.VRATA_TEST_POSTGRES_URL).toBe(true); livekit = await startLocalLiveKitFixture(); });
test.afterAll(async () => { await livekit?.close(); });

async function captureSetup(page: Page) {
  await page.addInitScript(() => {
    const observations = { starts: 0, streams: [] as MediaStream[], hold: false, release: () => {} };
    (window as any).__sourceCapture = observations;
    (window as any).__sourceJoinClicks = 0;
    document.addEventListener("click", event => {
      if ((event.target as Element | null)?.closest("#join-audio")) (window as any).__sourceJoinClicks++;
    }, true);
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", { configurable: true, value: async () => {
      observations.starts++;
      const canvas = document.createElement("canvas"); canvas.width = 320; canvas.height = 180;
      const context = canvas.getContext("2d")!; let tick = 0;
      setInterval(() => { context.fillStyle = tick++ % 2 ? "#114477" : "#77aa33"; context.fillRect(0, 0, 320, 180); }, 50);
      const stream = canvas.captureStream(20);
      const audio = new AudioContext(), oscillator = audio.createOscillator(), gain = audio.createGain(), sink = audio.createMediaStreamDestination();
      gain.gain.value = 0.05; oscillator.connect(gain).connect(sink); oscillator.start(); void audio.resume();
      stream.addTrack(sink.stream.getAudioTracks()[0]); observations.streams.push(stream);
      if (observations.hold) await new Promise<void>(done => { observations.release = done; });
      return stream;
    } });
  });
}

async function observer(page: Page, origin: string, token: string) {
  await page.goto(`${origin}/health`);
  await page.addScriptTag({ path: resolve("apps/runtime-web/node_modules/livekit-client/dist/livekit-client.umd.js") });
  expect(await page.evaluate(async input => {
    const L = (window as any).LivekitClient, room = new L.Room(), audio = new AudioContext(); await audio.resume();
    const state = { room, frames: 0, screenPublicationsSeen: 0, samples: new Map<string, AnalyserNode>(), audioTracks: new Map<string, any>() };
    (window as any).__sourceObserver = state;
    room.on(L.RoomEvent.TrackPublished, (publication: any) => {
      if (publication.source === "screen_share" || publication.source === "screen_share_audio") state.screenPublicationsSeen++;
    });
    room.on(L.RoomEvent.TrackSubscribed, (track: any) => {
      const element = track.attach(); element.autoplay = true; document.body.append(element); void element.play().catch(() => undefined);
      if (track.kind === "video") {
        const next = () => { state.frames++; element.requestVideoFrameCallback(next); }; element.requestVideoFrameCallback(next);
      } else {
        const analyser = audio.createAnalyser(); analyser.fftSize = 256;
        audio.createMediaStreamSource(new MediaStream([track.mediaStreamTrack])).connect(analyser); state.samples.set(track.source, analyser);
        state.audioTracks.set(track.sid, track);
      }
    });
    room.on(L.RoomEvent.TrackUnsubscribed, (track: any) => state.audioTracks.delete(track.sid));
    try { await room.connect(input.url, input.token); return true; } catch { return false; }
  }, { url: livekit.url, token })).toBe(true);
}

async function signal(page: Page, source: string) {
  return page.evaluate(source => {
    const analyser = (window as any).__sourceObserver?.samples.get(source) as AnalyserNode | undefined;
    if (!analyser) return false;
    const samples = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(samples);
    return samples.some(sample => Math.abs(sample - 128) > 2);
  }, source);
}

async function roomFixture(request: any, extraEnv?: (origin: string) => Record<string, string>) {
  const fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
    livekitUrl: livekit.url, devRoleQuery: false, stateTokenSecret: STATE_SECRET, extraEnv
  });
  const response = await request.post(`${fixture.origin}/api/rooms`, { headers: { "x-vrata-admin-token": fixture.adminToken },
    data: { tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "Scoped media" } });
  if (response.status() !== 201) { await fixture.close(); throw new Error(`media_fixture_room_creation:${response.status()}`); }
  const roomId = (await response.json()).roomId as string;
  async function invite(role: "host" | "member" | "guest") {
    const response = await request.post(`${fixture.origin}/api/rooms/${roomId}/invites`, { headers: { "x-vrata-admin-token": fixture.adminToken }, data: { role, expiresInSeconds: 600 } });
    expect(response.status()).toBe(201);
    const invitation = await response.json(), inviteToken = new URL(invitation.inviteLink).searchParams.get("invite");
    expect(!!inviteToken).toBe(true); return { ...invitation, inviteToken };
  }
  async function admit(role: "host" | "member" | "guest", protocol: 1 | 2 = 1) {
    const invitation = await invite(role);
    const participantId = randomUUID();
    const response = await request.post(`${fixture.origin}/api/tokens/state`, { data: { roomId, participantId, identityProtocolVersion: protocol, inviteToken: invitation.inviteToken, displayName: "Media test" } });
    expect(response.status()).toBe(200); const issued = await response.json(), state = { ...issued, participantId: issued.participantId ?? participantId };
    expect(issued.access.role).toBe(role);
    const media = await request.post(`${fixture.origin}/api/tokens/media`, { headers: { authorization: `Bearer ${state.token}` },
      data: { roomId, participantId: state.participantId, canPublishAudio: true, canPublishVideo: role === "host" } });
    expect(media.status()).toBe(200); return { state, token: (await media.json()).token as string };
  }
  const service = new RoomServiceClient(livekit.httpUrl, "devkey", "secret");
  async function enableAudio(originalToken: string) {
    const { getRoomPermissions } = await import(pathToFileURL(resolve("packages/shared-types/dist/access.js")).href);
    const { parseRoomSessionTokenPayload, signRoomSessionToken } = await import(pathToFileURL(resolve("packages/shared-types/dist/session-token.js")).href);
    const { connectRoomState, sendSurfaceMediaAudioCommand } = await import(pathToFileURL(resolve("apps/runtime-web/dist/room-state-client.js")).href);
    const original = parseRoomSessionTokenPayload(JSON.parse(Buffer.from(originalToken.split(".")[0], "base64url").toString("utf8")));
    expect(!!original).toBe(true);
    // Only the isolated fixture issuer owns this key. An administrator MAC configures surface policy through the real socket.
    const participantId = randomUUID(), token = signRoomSessionToken({ ...original!, participantId, displayName: "Fixture administrator",
      role: "admin", roleSource: "trusted", permissions: getRoomPermissions("admin"), jti: randomUUID() }, STATE_SECRET);
    let client: ReturnType<typeof connectRoomState> | undefined, timer: ReturnType<typeof setTimeout>;
    try {
      await new Promise<void>((done, reject) => {
        timer = setTimeout(() => reject(new Error("fixture_surface_audio_timeout")), 10_000);
        client = connectRoomState(fixture.stateOrigin.replace("http:", "ws:"), roomId, participantId, {
          onOpen: () => sendSurfaceMediaAudioCommand(client!, { commandId: randomUUID(), surfaceId: "debug-main", enabled: true }),
          onRoomState: (snapshot: { mediaObjects: { surfaces: Record<string, { mediaAudioEnabled?: boolean }> } }) => { if (snapshot.mediaObjects.surfaces["debug-main"]?.mediaAudioEnabled) done(); },
          onError: () => reject(new Error("fixture_surface_audio_socket_failed")),
          onSurfaceCommandResult: (result: { accepted: boolean }) => { if (!result.accepted) reject(new Error("fixture_surface_audio_denied")); }
        }, token);
      });
    } finally { clearTimeout(timer!); client?.close(); }
  }
  async function activateV2() {
    expect(fixture.schema).toMatch(/^template_e2e_[0-9a-f]{32}$/);
    const { Pool } = createRequire(resolve("apps/api/package.json"))("pg");
    const pool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL, options: `-c search_path=${fixture.schema},public` });
    try {
      const namespace = await pool.query("select current_schema() as name, 'room_identity_protocol_policy'::regclass::oid as policy");
      expect(namespace.rows[0].name).toBe(fixture.schema);
      const owner = await pool.query("select n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid=$1", [namespace.rows[0].policy]);
      expect(owner.rows[0].nspname).toBe(fixture.schema);
      const { PostgresStorage } = await import(pathToFileURL(resolve("apps/api/dist/storage.js")).href);
      await new PostgresStorage(pool).identityProtocol.raise(2);
    } finally { await pool.end(); }
  }
  return { fixture, roomId, invite, admit, service, enableAudio, activateV2 };
}

test("v2 Presenter revoke retires the screen independently of UI polling, denies old sockets and preserves microphone", async ({ page, browser, request }) => {
  test.setTimeout(180_000); const h = await roomFixture(request), receiver = await browser.newPage(), runtimeViewer = await browser.newPage({ viewport: { width: 640, height: 400 } });
  const { WebSocket } = createRequire(resolve("apps/room-state/package.json"))("ws");
  const sockets: any[] = [];
  try {
    const legacy = await h.admit("member"); await h.enableAudio(legacy.state.token); await h.activateV2();
    const listening = await h.admit("member", 2);
    const mediaRoom = JSON.parse(Buffer.from(listening.token.split(".")[1], "base64url").toString("utf8")).video.room as string;
    await observer(receiver, h.fixture.origin, listening.token);
    await captureSetup(page); await page.setViewportSize({ width: 640, height: 400 });
    const actor = await h.invite("member");
    const admission = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.status() === 200);
    await page.goto(`${actor.inviteLink}&debug=1&audiomock=1&onboard=0`);
    const proof = await (await admission).json();
    expect(String(proof.token).startsWith("rs2.")).toBe(true);
    const viewerInvite = await h.invite("member");
    await runtimeViewer.goto(`${viewerInvite.inviteLink}&debug=1&audiomock=1&onboard=0`);
    await expect.poll(() => runtimeViewer.evaluate(() => (window as any).__VRATA_DEBUG__?.audioState), { timeout: 30_000 }).toBe("connected-passive");
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.audioState), { timeout: 30_000 }).toBe("connected-passive");
    await page.locator("#join-audio").click(); await expect(page.locator("#join-audio")).toHaveText("Turn off microphone", { timeout: 20_000 });
    await expect.poll(() => signal(receiver, "microphone"), { timeout: 20_000 }).toBe(true);
    expect((await request.post(`${h.fixture.origin}/api/rooms/${h.roomId}/presenters/${proof.participantId}/grant`,
      { headers: { "x-vrata-admin-token": h.fixture.adminToken } })).status()).toBe(200);
    // Establish a Presenter at admission. Live v2 role UI refresh belongs to T13;
    // this case tests revoke of an already publishing Presenter without UI assistance.
    await page.reload();
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.audioState), { timeout: 30_000 }).toBe("connected-passive");
    await page.locator("#join-audio").click(); await expect(page.locator("#join-audio")).toHaveText("Turn off microphone", { timeout: 20_000 });
    await openMeetingPanel(page, "present");
    await expect(page.locator("#start-share")).toBeEnabled({ timeout: 20_000 }); await page.locator("#start-share").click();
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.screenShare?.localPublishing), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => receiver.evaluate(() => (window as any).__sourceObserver.frames), { timeout: 20_000 }).toBeGreaterThan(2);
    await expect.poll(() => signal(receiver, "screen_share_audio"), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => runtimeViewer.evaluate(() => (window as any).__VRATA_DEBUG__?.screenShare?.remoteSubscribedTrackCount), { timeout: 20_000 }).toBe(1);
    await expect.poll(() => runtimeViewer.evaluate(target => {
      const debug = (window as any).__VRATA_DEBUG__;
      const source = debug?.spatialAudio?.remoteSources?.find((source: any) => source.participantId === target);
      return source?.hasAudioNode === true && source.audioLevel > 0;
    }, proof.participantId), { timeout: 20_000 }).toBe(true);
    const participants = await h.service.listParticipants(mediaRoom);
    const mediaIdentity = participants.find((participant: any) => {
      try { const binding = JSON.parse(participant.attributes.vrataMediaBinding); return binding.participantId === proof.participantId && binding.scope === "ms"; } catch { return false; }
    })?.identity;
    expect(typeof mediaIdentity).toBe("string");
    // Simulate a delayed native lowering while room authority still permits this Presenter to share.
    // The next user-initiated share must get a fresh credential, even without a role or page change.
    const first = await h.service.getParticipant(mediaRoom, mediaIdentity);
    await h.service.updateParticipant(mediaRoom, mediaIdentity, { permission: {
      canSubscribe: true, canPublish: true, canPublishData: true, canPublishSources: [TrackSource.MICROPHONE]
    } });
    await expect.poll(() => page.evaluate(() => {
      const capture = (window as any).__sourceCapture;
      return capture.streams[0]?.getTracks().every((track: MediaStreamTrack) => track.readyState === "ended");
    }), { timeout: 10_000 }).toBe(true);
    const lowered = await h.service.getParticipant(mediaRoom, mediaIdentity);
    expect(lowered.sid).toBe(first.sid);
    expect(lowered.tracks.find((track: any) => track.source === TrackSource.MICROPHONE)?.sid)
      .toBe(first.tracks.find((track: any) => track.source === TrackSource.MICROPHONE)?.sid);
    await expect.poll(() => runtimeViewer.evaluate(() => (window as any).__VRATA_DEBUG__?.screenShare?.remoteSubscribedTrackCount), { timeout: 20_000 }).toBe(0);
    const firstFrames = await receiver.evaluate(() => (window as any).__sourceObserver.frames);
    await expect(page.locator("#start-share")).toBeEnabled({ timeout: 20_000 });
    await page.locator("#start-share").click();
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.screenShare?.localPublishing), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => receiver.evaluate(() => (window as any).__sourceObserver.frames), { timeout: 20_000 }).toBeGreaterThan(firstFrames + 2);
    const before = await h.service.getParticipant(mediaRoom, mediaIdentity);
    expect(before.sid).not.toBe(first.sid);
    expect(before.tracks.some((track: any) => track.source === TrackSource.SCREEN_SHARE)).toBe(true);
    // A raw socket has no role UI or media cleanup. Keep the original RS2 across revoke and reconnect.
    async function rawSocket() {
      const url = new URL(h.fixture.stateOrigin.replace("http:", "ws:"));
      url.searchParams.set("roomId", h.roomId); url.searchParams.set("participantId", proof.participantId); url.searchParams.set("accessToken", proof.token);
      const socket = new WebSocket(url), messages: any[] = []; sockets.push(socket);
      socket.on("message", (raw: Buffer) => { messages.push(JSON.parse(String(raw))); });
      await once(socket, "open");
      await expect.poll(() => messages.some(message => message.type === "room_state"), { timeout: 10_000 }).toBe(true);
      return { socket, messages };
    }
    const stale = await rawSocket();
    const active = stale.messages.find(message => message.type === "room_state").room.mediaObjects.surfaces["debug-main"].activeObjectId;
    expect(!!active).toBe(true);
    await page.route("**/api/rooms/*/session-control", route => route.abort());
    expect((await request.post(`${h.fixture.origin}/api/rooms/${h.roomId}/presenters/${proof.participantId}/revoke`,
      { headers: { "x-vrata-admin-token": h.fixture.adminToken } })).status()).toBe(200);
    await expect.poll(() => stale.messages.some(message => message.type === "room_state"
      && message.room.participants.some((participant: any) => participant.participantId === proof.participantId && participant.role === "member")
      && message.room.mediaObjects.surfaces["debug-main"].activeObjectId === null), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.screenShareState), { timeout: 10_000 }).toBe("stopped");
    await expect.poll(() => page.evaluate(() => (window as any).__sourceCapture.streams.length > 0
      && (window as any).__sourceCapture.streams.every((stream: MediaStream) => stream.getTracks().every(track => track.readyState === "ended"))), { timeout: 10_000 }).toBe(true);
    await expect.poll(async () => (await h.service.getParticipant(mediaRoom, mediaIdentity)).tracks.some((track: any) => track.source === 3 || track.source === 4), { timeout: 10_000 }).toBe(false);
    const after = await h.service.getParticipant(mediaRoom, mediaIdentity);
    expect(after.sid === before.sid).toBe(true); expect(after.tracks.some((track: any) => track.source === 2 && !track.muted)).toBe(true);
    await expect.poll(() => signal(receiver, "microphone"), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => runtimeViewer.evaluate(() => (window as any).__VRATA_DEBUG__?.screenShare?.remoteSubscribedTrackCount), { timeout: 10_000 }).toBe(0);
    for (const connection of [stale, await rawSocket()]) {
      const commandId = randomUUID();
      connection.socket.send(JSON.stringify({ type: "surface_create_object", commandId, surfaceId: "debug-main", objectType: "screen-share", probeOnly: false }));
      await expect.poll(() => connection.messages.some(message => message.type === "access_denied" && message.result.commandId === commandId
        && !message.result.accepted && message.result.blockedReason === "missing-permission"), { timeout: 10_000 }).toBe(true);
      const patchId = randomUUID();
      connection.socket.send(JSON.stringify({ type: "surface_patch_object_state", commandId: patchId, surfaceId: "debug-main", objectId: active, expectedRevision: 1, patch: { type: "mark-active", mediaTrackSid: "stale" } }));
      await expect.poll(() => connection.messages.some(message => message.type === "access_denied" && message.result.commandId === patchId && !message.result.accepted), { timeout: 10_000 }).toBe(true);
    }
  } finally {
    for (const socket of sockets) socket.terminate();
    await Promise.allSettled([page.goto("about:blank"), receiver.close(), runtimeViewer.close()]); await h.fixture.close();
  }
});

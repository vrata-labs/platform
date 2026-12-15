import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

import { startLocalLiveKitFixture } from "./local-livekit-fixture.js";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("the public workspace admits one visitor and retires their room-state and LiveKit access on departure", async ({ browser, page, request }) => {
  test.setTimeout(240_000);
  const dsn = process.env.VRATA_TEST_POSTGRES_URL;
  expect(dsn).toBeTruthy();
  const requireApi = createRequire(resolve("apps/api/package.json"));
  const { Pool } = requireApi("pg");
  const { RoomServiceClient } = requireApi("livekit-server-sdk");
  const { PostgresStorage } = await import(pathToFileURL(resolve("apps/api/dist/storage.js")).href);
  const livekit = await startLocalLiveKitFixture("1.13.9", { autoCreate: false });
  let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>> | undefined;
  try {
    const catalogId = "personal-workspace";
    const roomId = `shared-demo-${catalogId}`;
    fixture = await startReferenceTemplateFixture(dsn!, {
      identityProtocol: 2, livekitUrl: livekit.url, devRoleQuery: false,
      extraEnv: () => ({
        VRATA_PORTAL_MANAGED: "true", VRATA_ADHOC_ROOMS: "false",
        VRATA_SHARED_DEMO_ROOMS: JSON.stringify([{ catalogId, templateId: "personal-room-basic", templateVersion: "2.0.0" }]),
        LIVEKIT_API_URL: livekit.httpUrl
      })
    });
    const pool = new Pool({ connectionString: dsn, options: `-c search_path=${fixture.schema},public` });
    try { await new PostgresStorage(pool).identityProtocol.raiseMediaCodec(3); }
    finally { await pool.end(); }
    const { origin, stateOrigin } = fixture;
    const status = async () => {
      const response = await request.get(`${origin}/api/v1/demo-rooms/${catalogId}`);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const enter = async (target: typeof page) => {
      await target.goto(`${origin}/rooms/${roomId}?debug=1&scenefit=0`);
      await target.locator("#guest-name-input").fill("Workspace visitor");
      await target.locator("#guest-enter-without-audio").click();
    };
    await enter(page);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneDebug?.state), { timeout: 60_000 }).toBe("loaded");
    await expect.poll(status).toEqual({ roomId, sceneReleaseId: "personal-workspace-v1@0.4.2", count: 1, capacity: 1, available: false });
    const rejected = await browser.newContext();
    try {
      const outsider = await rejected.newPage();
      await enter(outsider);
      await expect(outsider.locator("#room-access-ended-title")).toHaveText("This room is full");
    } finally { await rejected.close(); }

    const identityCredential = await page.evaluate(id => sessionStorage.getItem(`vrata.identity.v2.${id}`), roomId);
    const renewed = await request.post(`${origin}/api/tokens/state`, { data: { identityProtocolVersion: 2, roomId, identityCredential } });
    expect(renewed.status()).toBe(200);
    const { token, participantId } = await renewed.json();
    const socketUrl = new URL(stateOrigin.replace(/^http/, "ws"));
    socketUrl.search = new URLSearchParams({ roomId, participantId, accessToken: token }).toString();
    const socket = new WebSocket(socketUrl);
    try {
      let receivedState = false;
      socket.addEventListener("message", () => { receivedState = true; }, { once: true });
      await expect.poll(() => receivedState).toBe(true);

      const observer = await page.context().newPage();
      await observer.goto(`${origin}/health`);
      await observer.addScriptTag({ path: resolve("apps/runtime-web/node_modules/livekit-client/dist/livekit-client.umd.js") });

      const media = await request.post(`${origin}/api/tokens/media`, {
        data: { roomId, canPublishAudio: true, canPublishVideo: false }, headers: { authorization: `Bearer ${token}` }
      });
      expect(media.status()).toBe(200);
      const native = new RoomServiceClient(livekit.httpUrl, "devkey", "secret");
      const [mediaRoom] = (await native.listRooms()).filter((room: { name: string }) => room.name.split(":").includes(roomId));
      expect(mediaRoom.maxParticipants).toBe(1);
      await observer.evaluate(async ({ url, token }) => {
        const sdk = (window as any).LivekitClient;
        const room = new sdk.Room();
        (window as any).demoMediaDisconnected = false;
        room.on(sdk.RoomEvent.Disconnected, () => { (window as any).demoMediaDisconnected = true; });
        await room.connect(url, token);
      }, { url: livekit.url, token: (await media.json()).token });

      await page.close();
      await expect.poll(status, { timeout: 35_000 }).toMatchObject({ count: 0, available: true });
      await expect.poll(() => socket.readyState, { timeout: 35_000 }).toBe(WebSocket.CLOSED);
      await expect.poll(() => observer.evaluate(() => (window as any).demoMediaDisconnected), { timeout: 35_000 }).toBe(true);
      await observer.close();
    } finally { socket.close(); }
  } finally {
    try { await fixture?.close(); }
    finally { await livekit.close(); }
  }
});

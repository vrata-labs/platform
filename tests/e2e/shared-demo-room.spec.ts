import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

import { startLocalLiveKitFixture } from "./local-livekit-fixture.js";
import { startReferenceTemplateFixture } from "./reference-template-fixture.js";

test.use({ trace: "off", screenshot: "off", video: "off" });

for (const mediaCodec of [2, 3] as const) test(`the public workspace admits one visitor and retires their room-state and LiveKit access on departure (media codec ${mediaCodec})`, async ({ browser, page, request }) => {
  test.setTimeout(360_000);
  const dsn = process.env.VRATA_TEST_POSTGRES_URL;
  expect(dsn).toBeTruthy();
  const requireApi = createRequire(resolve("apps/api/package.json"));
  const { Pool } = requireApi("pg");
  const { RoomServiceClient } = requireApi("livekit-server-sdk");
  const { PostgresStorage } = await import(pathToFileURL(resolve("apps/api/dist/storage.js")).href);
  const livekit = await test.step("Start the pinned LiveKit server", () => startLocalLiveKitFixture("1.13.9", { autoCreate: false }));
  let fixture: Awaited<ReturnType<typeof startReferenceTemplateFixture>> | undefined;
  try {
    const catalogId = "personal-workspace";
    const roomId = `shared-demo-${catalogId}`;
    fixture = await test.step("Start the platform with the reference catalog", () => startReferenceTemplateFixture(dsn!, {
      identityProtocol: 2, livekitUrl: livekit.url, devRoleQuery: false,
      extraEnv: () => ({
        VRATA_PORTAL_MANAGED: "true", VRATA_ADHOC_ROOMS: "false",
        VRATA_SHARED_DEMO_ROOMS: JSON.stringify([{ catalogId, templateId: "personal-room-basic", templateVersion: "2.0.0", guestLimit: 1 }]),
        LIVEKIT_API_URL: livekit.httpUrl
      })
    }));
    const pool = new Pool({ connectionString: dsn, options: `-c search_path=${fixture.schema},public` });
    try {
      const protocol = new PostgresStorage(pool).identityProtocol;
      if (mediaCodec === 3) await protocol.raiseMediaCodec(mediaCodec);
      expect((await protocol.mediaBoundary())?.codec).toBe(mediaCodec);
    } finally { await pool.end(); }
    const { origin, stateOrigin } = fixture;
    const status = async () => {
      const response = await request.get(`${origin}/api/v1/demo-rooms/${catalogId}`);
      expect(response.status()).toBe(200);
      return response.json();
    };
    const entryUrl = `${origin}/rooms/${roomId}?lang=en&debug=1&scenefit=0`;
    let sceneManifestDelayed = false;
    await page.route(`${fixture.assetsOrigin}/**/scene.json`, async route => {
      sceneManifestDelayed = true;
      // Loading longer than the 15 s presence lease must not lose the place.
      await delay(17_000);
      await route.continue();
    });
    await test.step("Enter the workspace, load its scene and appear in the public count", async () => {
      await page.goto(entryUrl, { waitUntil: "domcontentloaded" });
      await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected), {
        timeout: 60_000, message: "workspace room-state connection"
      }).toBe(true);
      await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.sceneDebug?.state), {
        timeout: 60_000, message: "workspace scene loaded"
      }).toBe("loaded");
      expect(sceneManifestDelayed).toBe(true);
      await expect.poll(status).toEqual({ roomId, sceneReleaseId: "personal-workspace-v1@0.4.2", count: 1, capacity: 1, available: false });
    });
    const rejected = await browser.newContext();
    try {
      const outsider = await rejected.newPage();
      const [denial] = await Promise.all([
        outsider.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state"),
        outsider.goto(entryUrl, { waitUntil: "domcontentloaded" })
      ]);
      expect(denial.status()).toBe(429);
      expect(await denial.json()).toMatchObject({ reason: "capacity_full" });
      await expect(outsider.getByRole("heading", { name: "This room is full" })).toBeVisible();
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
      socket.addEventListener("message", event => {
        if (typeof event.data === "string" && JSON.parse(event.data).type === "room_state") receivedState = true;
      });
      await expect.poll(() => receivedState, { message: "verified workspace room-state" }).toBe(true);

      const observer = await page.context().newPage();
      await observer.goto(`${origin}/health`);
      await observer.addScriptTag({ path: resolve("apps/runtime-web/node_modules/livekit-client/dist/livekit-client.umd.js") });

      const media = await request.post(`${origin}/api/tokens/media`, {
        data: { roomId, canPublishAudio: true, canPublishVideo: false }, headers: { authorization: `Bearer ${token}` }
      });
      expect(media.status()).toBe(200);
      await observer.evaluate(async ({ url, token }) => {
        const sdk = (window as any).LivekitClient;
        const room = new sdk.Room();
        (window as any).demoMediaDisconnected = false;
        room.on(sdk.RoomEvent.Disconnected, () => { (window as any).demoMediaDisconnected = true; });
        await room.connect(url, token);
      }, { url: livekit.url, token: (await media.json()).token });

      const native = new RoomServiceClient(livekit.httpUrl, "devkey", "secret");
      const [mediaRoom] = (await native.listRooms()).filter((room: { name: string }) => room.name.split(":").includes(roomId));
      expect(mediaRoom?.maxParticipants).toBe(1);
      await page.close();
      await expect.poll(status, { timeout: 35_000 }).toMatchObject({ count: 0, available: true });
      await expect.poll(() => socket.readyState, { timeout: 35_000 }).toBe(WebSocket.CLOSED);
      await expect.poll(() => observer.evaluate(() => (window as any).demoMediaDisconnected), { timeout: 35_000 }).toBe(true);
      await observer.close();
      const next = await request.post(`${origin}/api/tokens/state`, { data: { identityProtocolVersion: 2, roomId } });
      expect(next.status()).toBe(200);
      expect((await next.json()).participantId).not.toBe(participantId);
    } finally { socket.close(); }
  } finally {
    try { await fixture?.close(); }
    finally { await livekit.close(); }
  }
});

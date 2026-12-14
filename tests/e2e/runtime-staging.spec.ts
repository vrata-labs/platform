import { expect, test } from "./scene-network-fixture";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { expectSceneRoomReady, type ExpectedBundleUrl } from "./scene-room-acceptance";
import { completeGuestEntry } from "./guest-entry";

const stagingRoomId = process.env.STAGING_ROOM_ID ?? "demo-room";
const stagingAdminToken = process.env.STAGING_ADMIN_TOKEN ?? "";
// Keep local test discovery side-effect free; the staging CLI requires BASE_URL.
const stagingBaseUrl = process.env.BASE_URL ?? "http://127.0.0.1:4000";
const stagingAssetBaseUrl = process.env.STAGING_ASSET_BASE_URL ?? `${new URL(stagingBaseUrl).protocol}//state.${new URL(stagingBaseUrl).host}`;
const stagingSceneBundleVersion = process.env.STAGING_SCENE_BUNDLE_VERSION;
const stagingAdmin = { "x-vrata-admin-token": stagingAdminToken };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function versionedSceneBundleUrl(sceneId: string): string {
  return stagingSceneBundleVersion
    ? `${stagingAssetBaseUrl}/assets/scenes/${sceneId}/${stagingSceneBundleVersion}/scene.json`
    : `${stagingAssetBaseUrl}/assets/scenes/${sceneId}/scene.json`;
}

function expectedVersionedOrLegacySceneBundleUrl(sceneId: string): ExpectedBundleUrl {
  if (stagingSceneBundleVersion) {
    return versionedSceneBundleUrl(sceneId);
  }
  return new RegExp(`^${escapeRegExp(`${stagingAssetBaseUrl}/assets/scenes/${sceneId}/`)}(?:[0-9a-fA-F]{40}/)?scene\\.json$`);
}

const stagingSceneRooms = [
  {
    name: "Hall",
    roomId: process.env.STAGING_HALL_ROOM_ID ?? "42db8225-f671-4e46-9c28-9381d66a948c",
    expectedBundleUrl: expectedVersionedOrLegacySceneBundleUrl("sense-hall2-v1"),
    timeoutMs: 45000,
    requireLoadedState: true
  },
  {
    name: "BlueOffice",
    roomId: process.env.STAGING_BLUEOFFICE_ROOM_ID ?? "0b537d34-7b92-4b51-854a-8c64cfb4c114",
    expectedBundleUrl: expectedVersionedOrLegacySceneBundleUrl("sense-blueoffice-glb-v4"),
    timeoutMs: 45000,
    requireLoadedState: true
  },
  {
    name: "ArtGallery",
    roomId: process.env.STAGING_ARTGALLERY_ROOM_ID ?? "c17bcb81-fcd2-4432-94be-688f16a61037",
    expectedBundleUrl: "/assets/scenes/sense-artgallery-glb-v2/scene.json",
    timeoutMs: 35000,
    requireLoadedState: true
  }
] as const;

test.describe("@staging room workspace and space selector", () => {
  // Public staging runs can hit transient scene or RTC startup misses on a cold VM.
  test.describe.configure({ retries: 1 });

  test("staging selector exposes canonical rooms with avatars enabled", async ({ request, baseURL }) => {
    // Floor 2 refuses anonymous room reads at its identity boundary; the administrator may read them.
    const spacesResponse = await request.get(`/api/rooms/${stagingRoomId}/spaces`, { headers: stagingAdmin });
    expect(spacesResponse.ok()).toBeTruthy();
    const payload = await spacesResponse.json() as {
      items: Array<{ roomId: string; name: string; roomLink: string }>;
    };

    expect(payload.items.every((item) => item.roomLink.startsWith(baseURL ?? ""))).toBeTruthy();

    const names = payload.items.map((item) => item.name);
    for (const expected of ["Demo Room", "Hall", "BlueOffice", "LectureHall", "Showroom", "MeetingSmall", "Cinema", "Anastasia", "NewGallery", "ArtGallery", "Standup", "OporaRussia", "SergOffice", "CinemaModeler"]) {
      expect(names).toContain(expected);
    }

    const manifestResponse = await request.get(`/api/rooms/${stagingRoomId}/manifest`, { headers: stagingAdmin });
    expect(manifestResponse.ok()).toBeTruthy();
    const manifest = await manifestResponse.json() as {
      avatars?: { avatarsEnabled?: boolean; avatarPoseBinaryEnabled?: boolean };
    };
    expect(manifest.avatars?.avatarsEnabled).toBe(true);
    expect(manifest.avatars?.avatarPoseBinaryEnabled).toBe(true);
  });

  test("selector survives chained scene transitions across canonical rooms", async ({ page, baseURL }) => {
    test.setTimeout(90000);
    await page.goto(`/rooms/${stagingRoomId}`);

    const targets = [stagingSceneRooms[0]!.roomId, stagingSceneRooms[1]!.roomId, stagingRoomId];
    for (const roomId of targets) {
      const roomPath = `/rooms/${roomId}`;
      const target = new URL(`${roomPath}/about`, baseURL).toString();
      await openMeetingPanel(page, "room");
      await expect(page.locator("#space-select")).toBeVisible();
      await page.selectOption("#space-select", { value: target });
      await page.waitForURL(target);
      await page.locator("#about-join").click();
      await completeGuestEntry(page, "Selector visitor");
      await expect.poll(async () => {
        const currentValue = await page.locator("#space-select").inputValue();
        const currentPath = new URL(page.url()).pathname;
        const roomName = await page.locator("#room-name").textContent();
        return {
          currentValue,
          currentPath,
          roomIdPresent: (roomName ?? "").includes(roomId)
        };
      }, {
        timeout: 30000,
        intervals: [1000, 2000, 3000]
      }).toEqual({
        currentValue: target,
        currentPath: roomPath,
        roomIdPresent: true
      });
    }
  });

  for (const sceneRoom of stagingSceneRooms) {
    test(`scene room loaded in current page: ${sceneRoom.name}`, async ({ page, request }) => {
      test.setTimeout(sceneRoom.timeoutMs + 45000);
      await expectSceneRoomReady(page, request, sceneRoom, stagingAdminToken);
    });
  }

});

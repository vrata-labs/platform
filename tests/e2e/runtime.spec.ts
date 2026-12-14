import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance.js";
import { completeGuestEntry } from "./guest-entry";

test.describe.configure({ mode: "serial" });

async function createAvatarRoom(request: APIRequestContext, name: string, sceneBundleUrl?: string): Promise<{ roomId: string; roomLink: string }> {
  const createRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "meeting-room-basic",
      name,
      sceneBundleUrl,
      avatarConfig: {
        avatarsEnabled: true,
        avatarCatalogUrl: "/assets/avatars/catalog.v1.json",
        avatarQualityProfile: "desktop-standard",
        avatarFallbackCapsulesEnabled: true,
        avatarSeatsEnabled: true
      }
    }
  });
  expect(createRoomResponse.ok()).toBeTruthy();
  return (await createRoomResponse.json()) as { roomId: string; roomLink: string };
}

async function createAvatarHallRoom(request: APIRequestContext, name: string): Promise<{ roomId: string; roomLink: string }> {
  return createAvatarRoom(request, name, "/assets/scenes/sense-hall2-v1/scene.json");
}

async function readInteractionDebug(page: Page) {
  return page.evaluate(() => (window as Window & {
    __VRATA_DEBUG__?: {
      participantId?: string;
      roomStateConnected?: boolean;
      sceneBundleState?: string;
      localPosition?: { x: number; z: number };
      currentSeatId?: string | null;
      pendingSeatId?: string | null;
      seatOccupancy?: Record<string, string>;
      interactionRay?: {
        targetKind?: "none" | "floor" | "seat";
        seatId?: string | null;
      };
      statusLine?: string;
    };
  }).__VRATA_DEBUG__);
}

async function waitForHallInteractionReady(page: Page) {
  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      roomStateConnected: debug?.roomStateConnected ?? false,
      sceneBundleState: debug?.sceneBundleState ?? null
    };
  }, {
    timeout: 20000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    roomStateConnected: true,
    sceneBundleState: "loaded"
  });
}

test("Room space selector saves the current private note before navigating", async ({ page, request }) => {
  const targetRoomResponse = await request.post("/api/rooms", {
    headers: {
      "x-vrata-admin-token": "test-admin-token"
    },
    data: {
      tenantId: "demo-tenant",
      templateId: "showroom-basic",
      name: "Switch Target Room",
      guestAllowed: true
    }
  });
  expect(targetRoomResponse.ok()).toBeTruthy();
  const targetRoom = (await targetRoomResponse.json()) as { roomId: string; aboutUrl: string };

  await page.goto("/rooms/demo-room");
  await openMeetingPanel(page, "notes");
  await expect(page.locator("#notes-scope-select")).toBeEnabled();
  await page.locator("#notes-scope-select").selectOption("private");
  await expect(page.locator("#notes-editor")).toBeEnabled();
  await openMeetingPanel(page, "room");
  await expect(page.locator("#space-select")).toBeEnabled({ timeout: 15_000 });
  const text = "Save to the original room before switching.";
  await page.locator("#space-select").evaluate((selector: HTMLSelectElement, { text, target }) => {
    const editor = document.querySelector<HTMLTextAreaElement>("#notes-editor")!;
    editor.value = text;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    selector.value = target;
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  }, { text, target: targetRoom.aboutUrl });
  await expect(page.locator("#meeting-departure")).toHaveAccessibleName("Switch rooms?");
  const write = page.waitForResponse(response => new URL(response.url()).pathname === "/api/rooms/demo-room/notes/private"
    && response.request().method() === "PUT");
  await page.locator("#meeting-departure-confirm").click();
  const saved = await write;
  expect(saved.ok()).toBe(true);
  expect((await saved.json()).note).toMatchObject({ roomId: "demo-room", scope: "private", content: text });
  await page.waitForURL(`**/rooms/${targetRoom.roomId}/about`);
  await page.locator("#about-join").click();
  await completeGuestEntry(page, "Switch visitor");
  await expect(page.locator("#room-name")).toContainText(`showroom-basic - ${targetRoom.roomId}`);
});

test("@private-assets avatar-enabled hall room supports interaction ray teleport, sit, switch and teleport exit", async ({ page, request }) => {
  const room = await createAvatarHallRoom(request, "Avatar Hall Interaction Room");

  await page.goto(`${room.roomLink}?debug=1`);
  await waitForHallInteractionReady(page);

  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { claimSeatById: (seatId: string) => boolean };
  }).__VRATA_TEST__?.claimSeatById("hall-seat-a") ?? false)).toBeTruthy();

  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      currentSeatId: debug?.currentSeatId ?? null,
      occupiedByLocal: (debug?.seatOccupancy?.["hall-seat-a"] ?? null) === debug?.participantId
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    currentSeatId: "hall-seat-a",
    occupiedByLocal: true
  });

  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { claimSeatById: (seatId: string) => boolean };
  }).__VRATA_TEST__?.claimSeatById("hall-seat-b") ?? false)).toBeTruthy();

  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      currentSeatId: debug?.currentSeatId ?? null,
      seatAOccupied: Boolean(debug?.seatOccupancy?.["hall-seat-a"]),
      seatBOccupiedByLocal: (debug?.seatOccupancy?.["hall-seat-b"] ?? null) === debug?.participantId
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    currentSeatId: "hall-seat-b",
    seatAOccupied: false,
    seatBOccupiedByLocal: true
  });

  expect(await page.evaluate(() => (window as Window & {
    __VRATA_TEST__?: { teleportToFloor: (x: number, z: number) => boolean };
  }).__VRATA_TEST__?.teleportToFloor(0, -4) ?? false)).toBeTruthy();

  await expect.poll(async () => {
    const debug = await readInteractionDebug(page);
    return {
      currentSeatId: debug?.currentSeatId ?? null,
      seatBOccupied: Boolean(debug?.seatOccupancy?.["hall-seat-b"]),
      localPositionZ: Number((debug?.localPosition?.z ?? 0).toFixed(1))
    };
  }, {
    timeout: 15000,
    intervals: [1000, 2000, 3000]
  }).toEqual({
    currentSeatId: null,
    seatBOccupied: false,
    localPositionZ: -4
  });
});

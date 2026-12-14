import { test } from "@playwright/test";
import { runPendingAutoSeatScenario } from "./room-plugin-auto-seat-scenarios";
import { startLightSceneRoomPluginFixture } from "./room-plugin-no-anchor-fixture";
import { withCleanup } from "./test-cleanup";

// Room invitations, RS2 and private config must never enter trace/video/snapshots.
test.use({ trace: "off", screenshot: "off", video: "off" });

test("isolated v2 auto-seat pending retirement suppresses intermediate late accept and leaves no ghosts", async ({ browser }) => {
  test.setTimeout(300_000);
  const value = await startLightSceneRoomPluginFixture();
  await withCleanup(() => runPendingAutoSeatScenario(browser, value), () => [() => value.close()]);
});

import { test } from "playwright/test";
import { buildClientExample } from "./plugin-author-scenarios";
import { enableLocalPlugins, startRoomPluginFixture } from "./room-plugin-fixture";
import { withCleanup } from "./test-cleanup";
import { runMachine } from "./plugin-apps-machine";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("machine: late viewer, speed change, pause and resume at different frame rates", { tag: "@plugin-machine" }, async ({ request, browser }) => {
  test.setTimeout(240_000);
  const artifact = await buildClientExample(request, "machine");
  const fixture = await startRoomPluginFixture(2);
  const cleanup: Array<() => Promise<unknown>> = [() => fixture.close()];
  await withCleanup(async () => {
    await enableLocalPlugins(fixture.schema);
    await runMachine(browser, fixture, artifact, cleanup);
  }, () => cleanup);
});

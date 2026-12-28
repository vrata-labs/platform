import { test } from "playwright/test";
import { buildClientExample } from "./plugin-author-scenarios";
import { enableLocalPlugins, startRoomPluginFixture } from "./room-plugin-fixture";
import { withCleanup } from "./test-cleanup";
import { startExternalOwner } from "./plugin-external-owner";
import { runExternal } from "./plugin-apps-external";

test.use({ trace: "off", screenshot: "off", video: "off", actionTimeout: 20_000 });

test("external: one motion subscription, permission, lost reply, recovery and replacement", { tag: "@plugin-external" }, async ({ request, browser }) => {
  test.setTimeout(240_000);
  const artifact = await buildClientExample(request, "vodohod");
  const cleanup: Array<() => Promise<unknown>> = [];
  await withCleanup(async () => {
    const owner = await startExternalOwner(artifact.bytes, artifact.ownerRules!, cleanup);
    const fixture = await startRoomPluginFixture(2);
    cleanup.unshift(() => fixture.close());
    await fixture.restartApi(owner.api);
    await enableLocalPlugins(fixture.schema);
    await runExternal(browser, fixture, artifact, cleanup, owner);
  }, () => cleanup);
});

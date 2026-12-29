import { expect, test } from "playwright/test";
import { prepareAssemblyRoom } from "./plugin-apps-scene";
import { buildClientExample } from "./plugin-author-scenarios";
import { enableLocalPlugins, startRoomPluginFixture } from "./room-plugin-fixture";
import { withCleanup } from "./test-cleanup";
import { runLocal } from "./plugin-apps-local";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("local trainer: two independent assemblies, reset and restart without application traffic", { tag: "@plugin-local" }, async ({ request, browser }) => {
  test.setTimeout(240_000);
  const artifact = await buildClientExample(request, "local-trainer");
  const fixture = await startRoomPluginFixture(2);
  await withCleanup(async () => {
    await enableLocalPlugins(fixture.schema);
    const attempts: Array<Array<() => Promise<unknown>>> = [[], []];
    await withCleanup(async () => {
      const results = await Promise.allSettled(attempts.map(cleanup => prepareAssemblyRoom(fixture, "assembly", cleanup)));
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(attempts[results.findIndex(result => result.status === "rejected")]).toHaveLength(0);
    }, () => attempts.flat());
    // A second gate on the same catalog must reuse the scene with a new host.
    for (let run = 0; run < 2; run++) {
      const cleanup: Array<() => Promise<unknown>> = [];
      await withCleanup(() => runLocal(browser, fixture, artifact, cleanup), () => cleanup);
    }
  }, () => [() => fixture.close()]);
});

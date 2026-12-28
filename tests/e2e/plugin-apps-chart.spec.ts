import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, test, type Page } from "playwright/test";
import { buildClientExample } from "./plugin-author-scenarios";
import { act, uploadThroughUi } from "./plugin-author-ui";
import { chartSource } from "./plugin-chart-source";
import { enableLocalPlugins, enterOwnedPluginRoom } from "./room-plugin-fixture";
import { startLightSceneRoomPluginFixture } from "./room-plugin-no-anchor-fixture";
import { withCleanup } from "./test-cleanup";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("public chart: consent, local selection, reader isolation, stale data and stop", async ({ request }) => {
  test.setTimeout(180_000);
  const artifact = await buildClientExample(request, "public-chart");
  const home = await mkdtemp(join(tmpdir(), "vrata-chart-"));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(home, { recursive: true, force: true })];
  await withCleanup(async () => {
    const source = await chartSource(home);
    cleanup.unshift(source.close);
    const { input, requests } = source;
    const fixture = await startLightSceneRoomPluginFixture();
    cleanup.unshift(() => fixture.close());
    source.setOrigin(fixture.origin);
    await fixture.restartApi({ ROOM_PLUGIN_PUBLIC_INPUTS: JSON.stringify([input]) });
    await enableLocalPlugins(fixture.schema);
    const browser = await chromium.launch({
      env: { HOME: home, TMPDIR: tmpdir(), PATH: process.env.PATH ?? "" },
      args: [source.resolver]
    });
    cleanup.unshift(() => browser.close());
    const actor = await enterOwnedPluginRoom(browser, fixture, async context => {
      // Capture the exact per-read deadline public-feed hands to its reader Worker at send time.
      await context.addInitScript((expectedUrl: string) => {
        if ((window as any).__publicReadPosts) return;
        const posts: Array<{ deadline: number; sentAt: number }> = [];
        (window as any).__publicReadPosts = posts;
        const original = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
          const data = message as { input?: { url?: unknown }; deadline?: unknown } | null;
          if (data && typeof data === "object" && data.input?.url === expectedUrl && typeof data.deadline === "number") {
            posts.push({ deadline: data.deadline, sentAt: performance.timeOrigin + performance.now() });
          }
          return Reflect.apply(original, this, [message, ...rest]);
        } as Worker["postMessage"];
      }, input.url);
    });
    cleanup.unshift(() => actor.close());
    const { page, context } = actor;
    let browserReads = 0;
    context.on("request", r => { if (r.url() === input.url && r.method() === "GET") browserReads++; });
    await context.addCookies([{ name: "test", value: "present", url: input.url, secure: true, sameSite: "None" }]);
    await uploadThroughUi(page, artifact);
    const entry = page.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
    await entry.locator('[data-read-role="host"]').check();
    await entry.locator('[data-resource="prices"]').selectOption({ index: 1 });
    await entry.locator('[data-role="approval"]').check();
    await act(page, entry, "enable", "Behavior enabled");

    const panel = page.locator("#room-plugin-panels");
    const consent = panel.getByRole("checkbox", { name: /IP-адреса/ });
    const chart = panel.getByRole("img");
    const quiet = async () => {
      const count = requests.length;
      await page.waitForTimeout(input.periodMs + 300);
      expect(requests).toHaveLength(count);
    };
    // Every request in an active polling window is a scheduled poll, never an extra fetch caused by local clicks.
    const expectScheduledPolling = (anchorIndex: number) => {
      const windowRequests = requests.slice(Math.max(0, anchorIndex - 1));
      const intervals = windowRequests.slice(1).map((r, i) => r.at - windowRequests[i].at);
      expect(intervals.length).toBeGreaterThanOrEqual(2);
      for (const intervalMs of intervals) {
        expect(intervalMs).toBeGreaterThanOrEqual(input.periodMs - 50);
        expect(intervalMs).toBeLessThan(input.periodMs + 1000);
      }
    };
    const defaultPrices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
    const summaryOf = (points: number[]) =>
      `точек: ${points.length}, минимум: ${Math.min(...points)}, максимум: ${Math.max(...points)}, последнее: ${points.at(-1)}`;
    const expectedView = (instrument: "gold" | "silver", zoom: boolean) => {
      const points = (instrument === "gold" ? defaultPrices.gold : defaultPrices.silver).slice(zoom ? -2 : 0);
      return {
        label: `${instrument}: ${zoom ? "last two" : "all prices"}`,
        summary: summaryOf(points),
        zoomLabel: zoom ? "Zoom out" : "Zoom in"
      };
    };
    const expectedIdle = (instrument: "gold" | "silver", zoom: boolean) => ({
      label: `${instrument}: ${zoom ? "last two" : "all prices"}`,
      summary: null,
      zoomLabel: zoom ? "Zoom out" : "Zoom in"
    });
    const readView = () => page.evaluate(() => {
      const root = document.querySelector("#room-plugin-panels");
      const label = Array.from(root?.querySelectorAll("div") ?? []).map(node => node.textContent ?? "")
        .find(text => /^(gold|silver): (all prices|last two)$/.test(text)) ?? null;
      const aria = root?.querySelector('[role="img"]')?.getAttribute("aria-label") ?? null;
      const zoomLabel = Array.from(root?.querySelectorAll("button") ?? []).map(node => node.textContent ?? "")
        .find(text => text === "Zoom in" || text === "Zoom out") ?? null;
      return { label, summary: aria ? aria.split(", ").slice(1).join(", ") : null, zoomLabel };
    });
    const expectView = (instrument: "gold" | "silver", zoom: boolean, timeout = 10_000) =>
      expect.poll(readView, { timeout }).toEqual(expectedView(instrument, zoom));
    const expectIdle = (instrument: "gold" | "silver", zoom: boolean, timeout = 5_000) =>
      expect.poll(readView, { timeout }).toEqual(expectedIdle(instrument, zoom));

    await expect(consent).toBeVisible({ timeout: 30_000 });
    await expect(panel).toContainText(input.url);
    await expect(consent).not.toBeChecked();
    await quiet();
    expect(requests).toHaveLength(0);
    // Before consent local selection updates the panel controls without drawing a series.
    await expectIdle("gold", false);
    await panel.getByRole("button", { name: "Silver" }).click();
    await expectIdle("silver", false);
    await panel.getByRole("button", { name: "Zoom in" }).click();
    await expectIdle("silver", true);
    expect(await chart.count()).toBe(0);
    expect(requests).toHaveLength(0);
    await consent.check();
    await expect(panel).toContainText("Данные получены");
    // The first snapshot renders the instrument and zoom chosen before consent.
    await expectView("silver", true);
    await panel.getByRole("button", { name: "Gold" }).click();
    await expectView("gold", true);
    await panel.getByRole("button", { name: "Zoom out" }).click();
    await expectView("gold", false);
    await expect(chart).toHaveAccessibleName(/точек: 4, минимум: 7, максимум: 12, последнее: 11/);
    const readers = () => page.workers().filter(worker => worker.url().includes("room-plugin-public-reader-"));
    expect(readers()).toHaveLength(1);
    // Both names point at the same trusted HTTPS listener. Require an actual CSP violation.
    expect(await readers()[0].evaluate(async url => {
      const violation = new Promise<boolean>(resolve => {
        addEventListener("securitypolicyviolation", (event: SecurityPolicyViolationEvent) =>
          resolve(event.effectiveDirective === "connect-src" && event.blockedURI.startsWith(new URL(url).origin)), { once: true });
        setTimeout(() => resolve(false), 3000);
      });
      return fetch(url).then(() => false, () => violation);
    }, source.otherUrl)).toBe(true);
    await page.evaluate(() => {
      const w = window as any;
      const expected: Record<string, string> = {
        "gold: all prices": "точек: 4, минимум: 7, максимум: 12, последнее: 11",
        "gold: last two": "точек: 2, минимум: 8, максимум: 11, последнее: 11",
        "silver: all prices": "точек: 4, минимум: 2, максимум: 6, последнее: 5",
        "silver: last two": "точек: 2, минимум: 3, максимум: 5, последнее: 5"
      };
      const root = document.querySelector("#room-plugin-panels")!;
      const mismatches: Array<{ label: string | null; summary: string | null }> = [];
      w.__chartMismatches = mismatches;
      const check = () => {
        const label = Array.from(root.querySelectorAll("div")).map(node => node.textContent ?? "")
          .find(text => /^(gold|silver): (all prices|last two)$/.test(text)) ?? null;
        const aria = root.querySelector('[role="img"]')?.getAttribute("aria-label") ?? null;
        const summary = aria ? aria.split(", ").slice(1).join(", ") : null;
        if (label === "silver: last two" && summary === "точек: 2, минимум: 3, максимум: 7, последнее: 7") return;
        if (label && summary !== null && expected[label] && summary !== expected[label]) mismatches.push({ label, summary });
      };
      const observer = new MutationObserver(check);
      observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-label"] });
      const timer = setInterval(check, 25);
      w.__chartSyncStop = () => { observer.disconnect(); clearInterval(timer); };
    });
    const chartMismatches = () => page.evaluate(() => (window as any).__chartMismatches as unknown[]);

    // Clear earlier local writes from the 1 s guest bridge budget window before timing a switch.
    await page.waitForTimeout(1_050);
    // A fast Silver -> Gold switch must never leave Gold label over Silver values, and the pending
    // Gold selection must flush together with its label without disturbing scheduled polling.
    const pollsBeforeSwitch = requests.length;
    await expect.poll(() => requests.length, { timeout: input.periodMs + 3_000 }).toBeGreaterThan(pollsBeforeSwitch);
    await page.waitForTimeout(200);
    const silverButton = panel.getByRole("button", { name: "Silver" });
    const goldButton = panel.getByRole("button", { name: "Gold" });
    await silverButton.scrollIntoViewIfNeeded();
    const switchSilverBox = await silverButton.boundingBox(), switchGoldBox = await goldButton.boundingBox();
    if (!switchSilverBox || !switchGoldBox) throw new Error("chart_buttons_not_visible");
    const switchSilverAt = [switchSilverBox.x + switchSilverBox.width / 2, switchSilverBox.y + switchSilverBox.height / 2] as const;
    const switchGoldAt = [switchGoldBox.x + switchGoldBox.width / 2, switchGoldBox.y + switchGoldBox.height / 2] as const;
    // Anchor on Silver's actual render via in-page polling so Gold arrives inside the 200 ms interval.
    await page.mouse.click(...switchSilverAt);
    await page.waitForFunction(() => {
      const root = document.querySelector("#room-plugin-panels");
      return root?.querySelector('[role="img"]')?.getAttribute("aria-label")?.includes("последнее: 5") === true;
    }, undefined, { polling: 10, timeout: 1_000 });
    await page.mouse.click(...switchGoldAt);
    expect(await readView()).toEqual(expectedView("silver", false));
    expect(await chartMismatches()).toEqual([]);
    await page.waitForTimeout(230);
    const goldSwitchAt = performance.now();
    await page.mouse.click(...switchGoldAt);
    await expectView("gold", false, 800);
    expect(performance.now() - goldSwitchAt).toBeLessThan(800);
    expect(await chartMismatches()).toEqual([]);
    // Scheduled poll intervals stay regular across the local switches (no extra or accelerated reads).
    await expect.poll(() => requests.length, { timeout: input.periodMs * 3 + 3_000 }).toBeGreaterThanOrEqual(pollsBeforeSwitch + 3);
    expectScheduledPolling(pollsBeforeSwitch);

    // Rapid local toggles coalesce in QuickJS within the bridge budget and never speed up or stop scheduled polling.
    const localClicksStart = requests.length;
    for (let i = 0; i < 13; i++) await (i % 2 === 0 ? silverButton : goldButton).click({ timeout: 5_000 });
    const pluginHealth = () => page.evaluate(() => {
      const plugins = (window as any).__VRATA_DEBUG__?.plugins;
      return plugins ? { state: plugins.state, failed: plugins.failed, lastFailure: plugins.lastFailure, lastInstanceFailure: plugins.lastInstanceFailure } : null;
    });
    await expect.poll(pluginHealth, { timeout: 15_000 }).toEqual({ state: "running", failed: 0, lastFailure: null, lastInstanceFailure: null });
    await expect(page.locator("#room-plugin-statuses")).toBeHidden();
    await expect(chart).toHaveAccessibleName(/точек: 4, минимум: 2, максимум: 6, последнее: 5/, { timeout: 15_000 });
    await expect(panel).toContainText("Данные получены");
    await page.waitForTimeout(3_000);
    await expect.poll(pluginHealth).toEqual({ state: "running", failed: 0, lastFailure: null, lastInstanceFailure: null });
    await expect(page.locator("#room-plugin-statuses")).toBeHidden();
    await expect(chart).toHaveAccessibleName(/точек: 4, минимум: 2, максимум: 6, последнее: 5/);
    await expect.poll(() => requests.length - localClicksStart).toBeGreaterThanOrEqual(3);
    expectScheduledPolling(localClicksStart);

    // Local selection and zoom stay in QuickJS across scheduled snapshots; clicks stay outside the pending lease deadline.
    await panel.getByRole("button", { name: "Silver" }).click();
    await expect(chart).toHaveAccessibleName(/точек: 4, минимум: 2, максимум: 6, последнее: 5/);
    await panel.getByRole("button", { name: "Zoom in" }).click();
    await expect(chart).toHaveAccessibleName(/точек: 2, минимум: 3, максимум: 5, последнее: 5/, { timeout: 10_000 });
    await panel.getByRole("button", { name: "Zoom out" }).click();
    await expect(chart).toHaveAccessibleName(/точек: 4, минимум: 2, максимум: 6, последнее: 5/, { timeout: 10_000 });
    await panel.getByRole("button", { name: "Zoom in" }).click();
    await expect(chart).toHaveAccessibleName(/точек: 2, минимум: 3, максимум: 5, последнее: 5/, { timeout: 10_000 });
    await page.waitForTimeout(input.periodMs + 500);
    await expect.poll(() => requests.length - localClicksStart).toBeGreaterThanOrEqual(5);
    await expect(chart).toHaveAccessibleName(/точек: 2, минимум: 3, максимум: 5, последнее: 5/);
    expectScheduledPolling(localClicksStart);

    // Repeat Zoom in on the still-visible Zoom in button before the next snapshot must not cancel deferred zoom.
    await panel.getByRole("button", { name: "Zoom out" }).click();
    await expectView("silver", false);
    await goldButton.click();
    await expectView("gold", false);
    await page.waitForTimeout(1_100);
    const pollsBeforeRepeat = requests.length;
    await expect.poll(() => requests.length, { timeout: input.periodMs + 3_000 }).toBeGreaterThan(pollsBeforeRepeat);
    await silverButton.scrollIntoViewIfNeeded();
    const silverRepeatBox = await silverButton.boundingBox();
    if (!silverRepeatBox) throw new Error("chart_buttons_not_visible");
    const silverRepeatAt = [silverRepeatBox.x + silverRepeatBox.width / 2, silverRepeatBox.y + silverRepeatBox.height / 2] as const;
    await page.mouse.click(...silverRepeatAt);
    await page.waitForFunction(() => {
      const root = document.querySelector("#room-plugin-panels");
      const label = Array.from(root?.querySelectorAll("div") ?? []).some(node => node.textContent === "silver: all prices");
      return label && root?.querySelector('[role="img"]')?.getAttribute("aria-label")?.includes("точек: 4, минимум: 2") === true;
    }, undefined, { polling: 5, timeout: 2_000 });
    const zoomRepeatBox = await panel.getByRole("button", { name: "Zoom in", exact: true }).boundingBox();
    if (!zoomRepeatBox) throw new Error("chart_buttons_not_visible");
    const zoomRepeatAt = [zoomRepeatBox.x + zoomRepeatBox.width / 2, zoomRepeatBox.y + zoomRepeatBox.height / 2] as const;
    await page.mouse.click(...zoomRepeatAt);
    await page.waitForTimeout(40);
    if ((await readView()).zoomLabel === "Zoom in") await page.mouse.click(...zoomRepeatAt);
    // Either click can cross the redraw boundary. Check the complete view in both cases.
    expect([expectedView("silver", false), expectedView("silver", true)]).toContainEqual(await readView());
    // A changed price proves the next snapshot was applied even if zoom already rendered.
    source.setPrices({ ...defaultPrices, silver: [2, 6, 3, 7] });
    await expect(chart).toHaveAccessibleName(/точек: 2, минимум: 3, максимум: 7, последнее: 7/);
    await expect(panel).toContainText("silver: last two");
    source.setPrices(defaultPrices);
    await expectView("silver", true);

    const silverChart = /точек: 4, минимум: 2, максимум: 6, последнее: 5/;
    const goldChart = /точек: 4, минимум: 7, максимум: 12, последнее: 11/;
    // Three Silver/Gold/Silver switches inside one second use up non-reserved calls; revocation still clears first.
    await panel.getByRole("button", { name: "Zoom out" }).click();
    await expect(chart).toHaveAccessibleName(silverChart);
    await goldButton.click();
    await expect(chart).toHaveAccessibleName(goldChart);
    await page.waitForTimeout(1_100);
    const silverBox = await silverButton.boundingBox(), goldBox = await goldButton.boundingBox();
    if (!silverBox || !goldBox) throw new Error("chart_buttons_not_visible");
    const silverAt = [silverBox.x + silverBox.width / 2, silverBox.y + silverBox.height / 2] as const;
    const goldAt = [goldBox.x + goldBox.width / 2, goldBox.y + goldBox.height / 2] as const;
    const burstStart = performance.now();
    const seriesShown = (needle: string) => page.waitForFunction(value =>
      document.querySelector('#room-plugin-panels [role="img"]')?.getAttribute("aria-label")?.includes(value), needle, { polling: 20 });
    // Trusted CDP mouse events plus timer-based in-page waits avoid locator and rAF polling delays.
    await page.mouse.click(...silverAt);
    await seriesShown("точек: 4, минимум: 2, максимум: 6, последнее: 5");
    await page.waitForTimeout(220);
    await page.mouse.click(...goldAt);
    await seriesShown("точек: 4, минимум: 7, максимум: 12, последнее: 11");
    await page.waitForTimeout(220);
    await page.mouse.click(...silverAt);
    expect(performance.now() - burstStart).toBeLessThan(850);
    await consent.uncheck();
    await expect(chart).toHaveCount(0, { timeout: 2_000 });
    await expect.poll(() => readers().length).toBe(0);
    await expect(panel).toContainText("Чтение остановлено");
    await quiet();
    await expect(chart).toHaveCount(0);
    // After revocation local selection and zoom update controls without drawing a series.
    await goldButton.click();
    await expectIdle("gold", false);
    await panel.getByRole("button", { name: "Zoom in" }).click();
    await expectIdle("gold", true);
    expect(await chart.count()).toBe(0);
    await consent.check();
    await expect(panel).toContainText("Данные получены");
    // The first answer after re-consent renders the choice made while revoked (Gold, last two).
    await expectView("gold", true);
    // Settle on Silver zoomed-in [3,5] so the pending-request checks below keep their baseline.
    await panel.getByRole("button", { name: "Silver" }).click();
    await expectView("silver", true);

    source.respond("pending");
    await expect.poll(() => requests.at(-1)?.mode).toBe("pending");
    const before = requests.length;
    await expect(chart).toHaveAccessibleName(/точек: 2, минимум: 3, максимум: 5, последнее: 5/);
    expect(requests).toHaveLength(before);
    // Pin one open pending request and prove its own socket closes after revocation, before its own fixed read deadline.
    const readSendDeadline = async (target: (typeof requests)[number]) => {
      const n0 = performance.now();
      const sample = await page.evaluate(() => ({
        posts: ((window as any).__publicReadPosts ?? []) as Array<{ deadline: number; sentAt: number }>,
        epochNow: performance.timeOrigin + performance.now()
      }));
      // Node lower bound for a page-epoch timestamp: n0 <= Node clock at the page sample instant.
      const toNodeLower = (epochMs: number) => n0 + (epochMs - sample.epochNow);
      const matches = sample.posts.filter(post => target.at - toNodeLower(post.sentAt) > -50 && target.at - toNodeLower(post.sentAt) < 500);
      const post = matches.at(-1);
      if (!post) throw new Error("chart_request_send_deadline_missing");
      return { naturalDeadlineLower: toNodeLower(post.deadline) - 100, sendLagMs: target.at - toNodeLower(post.sentAt) };
    };
    let pinned: { target: (typeof requests)[number]; naturalDeadlineLower: number } | undefined;
    for (let attempt = 0; attempt < 5 && !pinned; attempt++) {
      let candidate = requests.filter(r => r.mode === "pending" && r.closedAt === undefined).at(-1);
      if (!candidate) {
        const firstNew = requests.length;
        await expect.poll(() => requests.length > firstNew, { timeout: 10_000 }).toBe(true);
        candidate = requests[firstNew];
      }
      const current = candidate;
      const { naturalDeadlineLower, sendLagMs } = await readSendDeadline(current);
      if (current.mode === "pending" && current.closedAt === undefined && sendLagMs > -50 && sendLagMs < 500
        && naturalDeadlineLower - performance.now() > 2_000) {
        pinned = { target: current, naturalDeadlineLower };
      } else if (current.closedAt === undefined) {
        await expect.poll(() => current.closedAt !== undefined, { timeout: 7_000 }).toBe(true);
      }
    }
    if (!pinned) throw new Error("chart_pending_request_not_pinned");
    const { target, naturalDeadlineLower } = pinned;
    expect(requests).toHaveLength(requests.indexOf(target) + 1);
    expect(target.closedAt).toBeUndefined();
    expect(naturalDeadlineLower - performance.now()).toBeGreaterThan(1_900);
    const revokedAt = performance.now();
    await consent.uncheck();
    await expect.poll(() => target.closedAt !== undefined, { timeout: 1_500 }).toBe(true);
    const closedAt = target.closedAt ?? -1;
    expect(target.aborted).toBe(true);
    expect(closedAt).toBeGreaterThanOrEqual(revokedAt);
    expect(closedAt).toBeLessThan(naturalDeadlineLower);
    await expect.poll(() => readers().length).toBe(0);
    await expect(panel).toContainText("Чтение остановлено");
    await expect(chart).toHaveCount(0);
    await quiet();

    source.respond("ok");
    await consent.check();
    for (const mode of ["redirect", "cors", "invalid"] as const) {
      await expect(chart).toHaveAccessibleName(/точек: 2, минимум: 3, максимум: 5, последнее: 5/);
      source.respond(mode);
      await expect.poll(() => requests.at(-1)?.mode).toBe(mode);
      await expect(panel).toContainText("Данные устарели");
      await expect(chart).toHaveCount(0);
      source.respond("ok");
    }
    await expect(chart).toBeVisible();
    expect(await chartMismatches()).toEqual([]);
    await page.evaluate(() => (window as any).__chartSyncStop?.());

    // Changing prices across scheduled polls update the shown series without local clicks.
    const served: Array<{ gold: number[]; silver: number[] }> = [];
    let sequence = 0;
    source.setPrices(() => {
      sequence += 1;
      const value = { gold: [7, 12, 8, 10 + sequence], silver: [2, 6, 3, 20 + sequence] };
      served.push(value);
      return value;
    });
    await expect.poll(() => served.length, { timeout: input.periodMs + 3_000 }).toBeGreaterThanOrEqual(1);
    const firstServed = served[0];
    const firstSummary = summaryOf(firstServed.silver.slice(-2));
    await expect.poll(async () => (await readView()).summary, { timeout: input.periodMs }).toBe(firstSummary);
    await expect.poll(() => served.length, { timeout: input.periodMs + 3_000 }).toBeGreaterThanOrEqual(2);
    const secondSummary = summaryOf(served.at(-1)!.silver.slice(-2));
    expect(secondSummary).not.toBe(firstSummary);
    await expect.poll(async () => (await readView()).summary, { timeout: input.periodMs }).toBe(secondSummary);
    await expect(panel).toContainText("Данные получены");

    // Record transitions in the page so polling from Playwright cannot miss a transient price.
    source.setPrices(defaultPrices);
    await panel.getByRole("button", { name: "Zoom out" }).click();
    await expectView("silver", false);
    await goldButton.click();
    await expectView("gold", false);
    await page.waitForTimeout(1_100);
    await page.evaluate(() => {
      const log: Array<string | null> = [];
      (window as any).__quoteLog = log;
      const root = document.querySelector("#room-plugin-panels")!;
      const record = () => {
        const aria = root.querySelector('[role="img"]')?.getAttribute("aria-label") ?? null;
        const summary = aria ? aria.split(", ").slice(1).join(", ") : null;
        if (log.at(-1) !== summary) log.push(summary);
      };
      record();
      const observer = new MutationObserver(record);
      observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-label"] });
      (window as any).__quoteLogStop = () => observer.disconnect();
    });
    await silverButton.scrollIntoViewIfNeeded();
    const freshSilverBox = await silverButton.boundingBox();
    if (!freshSilverBox) throw new Error("chart_buttons_not_visible");
    const freshSilverAt = [freshSilverBox.x + freshSilverBox.width / 2, freshSilverBox.y + freshSilverBox.height / 2] as const;
    const silver5Summary = summaryOf([2, 6, 3, 5]);
    const silver23Summary = summaryOf([2, 6, 3, 23]);
    // Hold one real scheduled response until the local change is visible.
    // Browser layout and Worker startup need not fit a guessed pre-poll delay.
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    let spikeServed = 0;
    source.setPrices(async () => {
      source.setPrices(defaultPrices);
      spikeServed++;
      await ready;
      return { ...defaultPrices, silver: [2, 6, 3, 23] };
    });
    try {
      await expect.poll(() => spikeServed, { timeout: input.periodMs + 3_000, intervals: [25] }).toBe(1);
      await page.mouse.click(...freshSilverAt);
      await seriesShown(silver5Summary);
    } finally { release(); }
    await expect.poll(() => page.evaluate(() => (window as any).__quoteLog), {
      timeout: input.periodMs + 3_000
    }).toEqual([summaryOf(defaultPrices.gold), silver5Summary, silver23Summary, silver5Summary]);
    await page.evaluate(() => (window as any).__quoteLogStop());
    expect(spikeServed).toBe(1);

    await act(page, entry, "disable", "Behavior disabled");
    await expect(consent).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => readers().length).toBe(0);
    await expect(chart).toHaveCount(0);
    await quiet();
    expect(requests.every(r => r.exact && r.browser && !r.privateHeaders)).toBe(true);
    expect(browserReads).toBe(requests.length);
  }, () => cleanup);
});

async function readChartView(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector("#room-plugin-panels");
    const label = Array.from(root?.querySelectorAll("div") ?? []).map(node => node.textContent ?? "")
      .find(text => /^(gold|silver): (all prices|last two)$/.test(text)) ?? null;
    const aria = root?.querySelector('[role="img"]')?.getAttribute("aria-label") ?? null;
    const zoomLabel = Array.from(root?.querySelectorAll("button") ?? []).map(node => node.textContent ?? "")
      .find(text => text === "Zoom in" || text === "Zoom out") ?? null;
    return { label, summary: aria ? aria.split(", ").slice(1).join(", ") : null, zoomLabel };
  });
}

function summaryOfPoints(points: number[]) {
  return `точек: ${points.length}, минимум: ${Math.min(...points)}, максимум: ${Math.max(...points)}, последнее: ${points.at(-1)}`;
}

function pointsForPanelChoice(label: string | null, zoomLabel: string | null, prices: { gold: number[]; silver: number[] }) {
  expect(label).toMatch(/^(gold|silver): (all prices|last two)$/);
  expect(zoomLabel === "Zoom in" || zoomLabel === "Zoom out").toBe(true);
  const zoom = zoomLabel === "Zoom out";
  expect(label!.endsWith("last two")).toBe(zoom);
  const series = label!.startsWith("silver:") ? prices.silver : prices.gold;
  return zoom ? series.slice(-2) : [...series];
}

test("public chart: fast changing polls keep clear reserve and rapid choice matches panel", async ({ request }) => {
  test.setTimeout(240_000);
  const artifact = await buildClientExample(request, "public-chart");
  const home = await mkdtemp(join(tmpdir(), "vrata-chart-fast-"));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(home, { recursive: true, force: true })];
  await withCleanup(async () => {
    const source = await chartSource(home, { periodMs: 250 });
    cleanup.unshift(source.close);
    const { input, requests } = source;
    const fixture = await startLightSceneRoomPluginFixture();
    cleanup.unshift(() => fixture.close());
    source.setOrigin(fixture.origin);
    await fixture.restartApi({ ROOM_PLUGIN_PUBLIC_INPUTS: JSON.stringify([input]) });
    await enableLocalPlugins(fixture.schema);
    const browser = await chromium.launch({
      env: { HOME: home, TMPDIR: tmpdir(), PATH: process.env.PATH ?? "" },
      args: [source.resolver]
    });
    cleanup.unshift(() => browser.close());
    const actor = await enterOwnedPluginRoom(browser, fixture);
    cleanup.unshift(() => actor.close());
    const { page } = actor;
    await uploadThroughUi(page, artifact);
    const entry = page.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
    await entry.locator('[data-read-role="host"]').check();
    await entry.locator('[data-resource="prices"]').selectOption({ index: 1 });
    await entry.locator('[data-role="approval"]').check();
    await act(page, entry, "enable", "Behavior enabled");

    const panel = page.locator("#room-plugin-panels");
    const consent = panel.getByRole("checkbox", { name: /IP-адреса/ });
    const chart = panel.getByRole("img");
    const defaultPrices = { gold: [7, 12, 8, 11], silver: [2, 6, 3, 5] };
    await expect(consent).toBeVisible({ timeout: 30_000 });
    await expect(consent).not.toBeChecked();

    const readPanelChoice = async () => {
      const view = await readChartView(page);
      return { label: view.label, zoomLabel: view.zoomLabel };
    };
    // Once queued clicks are handled, a revoked/unconsented panel has no timers or snapshots to change again.
    const settledChoice = async () => {
      let prev = await readPanelChoice();
      for (let i = 0; i < 50; i++) {
        await page.waitForTimeout(100);
        const next = await readPanelChoice();
        if (next.label === prev.label && next.zoomLabel === prev.zoomLabel && i >= 4) return next;
        prev = next;
      }
      throw new Error("chart_choice_panel_did_not_settle");
    };
    const clickLogical = async (names: Array<"silver" | "gold" | "zoom">) => {
      for (const name of names) {
        const locator = name === "gold" ? panel.getByRole("button", { name: "Gold", exact: true })
          : name === "silver" ? panel.getByRole("button", { name: "Silver", exact: true })
          : panel.getByRole("button", { name: /^(Zoom in|Zoom out)$/ });
        await locator.scrollIntoViewIfNeeded();
        const box = await locator.boundingBox();
        if (!box) throw new Error("chart_button_not_visible");
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      }
    };
    const expectFirstDrawMatches = async (choice: { label: string | null; zoomLabel: string | null }, prices: { gold: number[]; silver: number[] }) => {
      const expectedSummary = summaryOfPoints(pointsForPanelChoice(choice.label, choice.zoomLabel, prices));
      await expect.poll(async () => (await readChartView(page)).summary, { timeout: 5_000, intervals: [25, 50, 100] }).toBe(expectedSummary);
      expect(await readPanelChoice()).toEqual(choice);
    };
    const quiet = async () => {
      const count = requests.length;
      await page.waitForTimeout(input.periodMs + 300);
      expect(requests).toHaveLength(count);
    };

    // 1. Before consent: a 5-click burst inside the local budget window, then idle 1.7 s with no events.
    const initialChoice = await settledChoice();
    expect(initialChoice).toEqual({ label: "gold: all prices", zoomLabel: "Zoom in" });
    await clickLogical(["silver", "gold", "silver", "gold", "zoom"]);
    const beforeFirstConsent = await settledChoice();
    await page.waitForTimeout(1_700);
    expect(await readPanelChoice()).toEqual(beforeFirstConsent);
    expect(await chart.count()).toBe(0);
    expect(requests).toHaveLength(0);
    await consent.check();
    await expect(panel).toContainText("Данные получены");
    await expectFirstDrawMatches(beforeFirstConsent, defaultPrices);

    // 2. At the minimum catalog period, revocation clears the last displayed quote.
    let choice = await readPanelChoice();
    if (!choice.label?.startsWith("silver:")) await clickLogical(["silver"]);
    choice = await readPanelChoice();
    if (choice.zoomLabel !== "Zoom in") await clickLogical(["zoom"]);
    await expect.poll(async () => (await readPanelChoice()).label, { timeout: 5_000 }).toBe("silver: all prices");
    await expect.poll(async () => (await readPanelChoice()).zoomLabel, { timeout: 5_000 }).toBe("Zoom in");
    await expect(chart).toHaveAccessibleName(/точек: 4,/, { timeout: 5_000 });

    // Poll starts are spaced; rendering has no one-second deadline. Keep each
    // quote until observed, including a deliberate gap across the budget window.
    for (const last of [21, 22, 23, 24]) {
      const silver = [2, 6, 3, last];
      source.setPrices({ gold: defaultPrices.gold, silver });
      await expect.poll(async () => (await readChartView(page)).summary,
        { intervals: [25, 50, 100], timeout: 5_000 }).toBe(summaryOfPoints(silver));
      if (last === 21) await page.waitForTimeout(1_100);
    }
    await consent.uncheck();
    await expect(chart).toHaveCount(0, { timeout: 1_500 });
    await expect.poll(() => page.workers().filter(worker => worker.url().includes("room-plugin-public-reader-")).length).toBe(0);
    await expect(panel).toContainText("Чтение остановлено");
    await quiet();
    await expect(chart).toHaveCount(0);

    // 3. After revocation: both the 5-click sequence and a saturating storm must match the next first snapshot.
    source.setPrices(defaultPrices);
    await clickLogical(["silver", "gold", "silver", "gold", "zoom"]);
    const revokedFive = await settledChoice();
    expect(await chart.count()).toBe(0);
    await consent.check();
    await expect(panel).toContainText("Данные получены");
    await expectFirstDrawMatches(revokedFive, defaultPrices);

    await consent.uncheck();
    await expect(chart).toHaveCount(0, { timeout: 1_500 });
    await quiet();
    await clickLogical(["silver", "gold", "silver", "gold", "zoom", "silver", "zoom", "gold", "silver", "zoom", "gold", "zoom"]);
    const revokedStorm = await settledChoice();
    expect(await chart.count()).toBe(0);
    await consent.check();
    await expect(panel).toContainText("Данные получены");
    await expectFirstDrawMatches(revokedStorm, defaultPrices);

    await act(page, entry, "disable", "Behavior disabled");
    await expect(consent).toHaveCount(0, { timeout: 30_000 });
    await expect(chart).toHaveCount(0);
    await quiet();
    expect(requests.every(r => r.exact && r.browser && !r.privateHeaders)).toBe(true);
  }, () => cleanup);
});

test("public chart: one-off fresh prices stay visible across timed Silver and Gold switches", async ({ request }) => {
  test.setTimeout(180_000);
  const artifact = await buildClientExample(request, "public-chart");
  const home = await mkdtemp(join(tmpdir(), "vrata-chart-switches-"));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(home, { recursive: true, force: true })];
  await withCleanup(async () => {
    const source = await chartSource(home, { periodMs: 295 });
    cleanup.unshift(source.close);
    const { input, requests } = source;
    const fixture = await startLightSceneRoomPluginFixture();
    cleanup.unshift(() => fixture.close());
    source.setOrigin(fixture.origin);
    await fixture.restartApi({ ROOM_PLUGIN_PUBLIC_INPUTS: JSON.stringify([input]) });
    await enableLocalPlugins(fixture.schema);
    const browser = await chromium.launch({
      env: { HOME: home, TMPDIR: tmpdir(), PATH: process.env.PATH ?? "" },
      args: [source.resolver]
    });
    cleanup.unshift(() => browser.close());
    const actor = await enterOwnedPluginRoom(browser, fixture);
    cleanup.unshift(() => actor.close());
    const { page } = actor;
    await uploadThroughUi(page, artifact);
    const entry = page.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
    await entry.locator('[data-read-role="host"]').check();
    await entry.locator('[data-resource="prices"]').selectOption({ index: 1 });
    await entry.locator('[data-role="approval"]').check();
    await act(page, entry, "enable", "Behavior enabled");

    const panel = page.locator("#room-plugin-panels");
    const consent = panel.getByRole("checkbox", { name: /IP-адреса/ });
    const chart = panel.getByRole("img");
    await expect(consent).toBeVisible({ timeout: 30_000 });
    await consent.check();
    await expect(chart).toHaveAccessibleName(/последнее: 11/);
    await panel.getByRole("button", { name: "Silver", exact: true }).scrollIntoViewIfNeeded();
    await page.waitForTimeout(1_400);

    await page.evaluate(() => {
      const root = document.querySelector("#room-plugin-panels")!;
      const log: Array<{ t: number; label: string | null; last: string | null }> = [];
      (window as any).__switchQuoteLog = log;
      const record = () => {
        const aria = root.querySelector('[role="img"]')?.getAttribute("aria-label") ?? null;
        const last = aria ? (aria.split(", ").at(-1) ?? null) : null;
        const label = Array.from(root.querySelectorAll("div")).map(node => node.textContent ?? "")
          .find(text => /^(gold|silver): (all prices|last two)$/.test(text)) ?? null;
        if (log.at(-1)?.last !== last || log.at(-1)?.label !== label) log.push({ t: performance.now(), label, last });
      };
      record();
      const observer = new MutationObserver(record);
      observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
      (window as any).__switchQuoteStop = () => observer.disconnect();
    });

    const buttonAt = async (name: "Silver" | "Gold") => {
      const box = await panel.getByRole("button", { name, exact: true }).boundingBox();
      if (!box) throw new Error("chart_buttons_not_visible");
      return [box.x + box.width / 2, box.y + box.height / 2] as const;
    };
    const silverAt = await buttonAt("Silver");
    const goldAt = await buttonAt("Gold");
    const served: Array<{ t: number; v: number }> = [];
    source.setPrices(() => {
      const v = [12, 13, 14, 23][served.length] ?? 14;
      served.push({ t: performance.now(), v });
      return { gold: [7, 12, 8, v], silver: [2, 6, 3, v - 6] };
    });
    const change = async (value: number, where: readonly [number, number]) => {
      await page.waitForFunction(v => (window as any).__switchQuoteLog.some((x: { last: string | null }) => x.last === `последнее: ${v}`), value, { polling: 5, timeout: 4_000 });
      const elapsed = await page.evaluate(v => {
        const log = (window as any).__switchQuoteLog as Array<{ t: number; last: string | null }>;
        return performance.now() - (log.find(x => x.last === `последнее: ${v}`)?.t ?? performance.now());
      }, value);
      await page.waitForTimeout(Math.max(0, 218 - elapsed));
      await page.mouse.click(...where);
    };
    const windowStart = requests.length;
    await change(12, silverAt);
    await change(7, goldAt);
    await expect.poll(() => served.length, { timeout: input.periodMs * 4 + 3_000 }).toBeGreaterThanOrEqual(5);
    await page.waitForTimeout(400);

    const history = await page.evaluate(() => {
      (window as any).__switchQuoteStop?.();
      return (window as any).__switchQuoteLog as Array<{ t: number; label: string | null; last: string | null }>;
    });
    expect(served.filter(s => s.v === 23)).toHaveLength(1);
    const shownLasts = history.map(entryItem => entryItem.last);
    const index23 = shownLasts.indexOf("последнее: 23");
    expect(index23, `price 23 must be drawn while fresh; history=${JSON.stringify(history)}`).toBeGreaterThan(0);
    expect(shownLasts.indexOf("последнее: 14", index23 + 1)).toBeGreaterThan(index23);

    await expect.poll(() => page.evaluate(() => {
      const plugins = (window as any).__VRATA_DEBUG__?.plugins;
      return plugins ? { state: plugins.state, failed: plugins.failed, lastFailure: plugins.lastFailure, lastInstanceFailure: plugins.lastInstanceFailure } : null;
    }), { timeout: 10_000 }).toEqual({ state: "running", failed: 0, lastFailure: null, lastInstanceFailure: null });
    await expect(page.locator("#room-plugin-statuses")).toBeHidden();
    const windowRequests = requests.slice(windowStart);
    const intervals = windowRequests.slice(1).map((r, i) => r.at - windowRequests[i].at);
    expect(intervals.length).toBeGreaterThanOrEqual(3);
    for (const interval of intervals) {
      expect(interval).toBeGreaterThanOrEqual(input.periodMs - 50);
      expect(interval).toBeLessThan(input.periodMs + 1_000);
    }
    expect(requests.every(r => r.exact && r.browser && !r.privateHeaders)).toBe(true);

    await consent.uncheck();
    await expect(chart).toHaveCount(0, { timeout: 2_000 });
    await expect(panel).toContainText("Чтение остановлено");
    await act(page, entry, "disable", "Behavior disabled");
    await expect(consent).toHaveCount(0, { timeout: 30_000 });
  }, () => cleanup);
});

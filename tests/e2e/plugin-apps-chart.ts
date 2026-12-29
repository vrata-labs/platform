import { expect, type Page } from "playwright/test";
import type { ExternalArtifact } from "./plugin-author-scenarios";
import { act, uploadThroughUi } from "./plugin-author-ui";

export async function runChart(page: Page, artifact: Pick<ExternalArtifact, "pluginId" | "version" | "bytes">,
  input: { url: string; periodMs: number }, reads: () => number) {
  await uploadThroughUi(page, artifact);
  const entry = page.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
  await entry.locator('[data-read-role="host"]').check();
  const prices = entry.locator('[data-resource="prices"]');
  const option = prices.locator("option").filter({ hasText: /^metals · / });
  await expect(option).toHaveCount(1);
  await prices.selectOption({ label: await option.innerText() });
  await entry.locator('[data-role="approval"]').check();
  await act(page, entry, "enable", "Behavior enabled");

  const panel = page.locator("#room-plugin-panels");
  const consent = panel.getByRole("checkbox", { name: /IP-адреса/ });
  const chart = panel.getByRole("img");
  const quiet = async () => {
    const count = reads();
    await page.waitForTimeout(input.periodMs + 300);
    expect(reads()).toBe(count);
  };
  // Every request in an active polling window is a scheduled poll, never an extra fetch caused by local clicks.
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
  expect(reads()).toBe(0);
  // Before consent local selection updates the panel controls without drawing a series.
  await expectIdle("gold", false);
  await panel.getByRole("button", { name: "Silver" }).click();
  await expectIdle("silver", false);
  await panel.getByRole("button", { name: "Zoom in" }).click();
  await expectIdle("silver", true);
  expect(await chart.count()).toBe(0);
  expect(reads()).toBe(0);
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
  return { entry, panel, consent, chart, quiet, defaultPrices, summaryOf, expectedView, readView, expectView, expectIdle, readers };
}

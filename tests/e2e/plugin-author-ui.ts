import { expect, type Locator, type Page } from "@playwright/test";
import type { ExternalArtifact } from "./plugin-author-scenarios";
import { openMeetingPanel } from "./meeting-tools-acceptance";

export async function uploadThroughUi(page: Page, artifact: Pick<ExternalArtifact, "pluginId" | "version" | "bytes">) {
  if (!new URL(page.url()).pathname.endsWith("/admin")) await openMeetingPanel(page, "room");
  const file = page.locator(".room-plugin-upload-input");
  await expect(file).toBeEnabled();
  await file.setInputFiles({ name: `${artifact.pluginId}-${artifact.version}.vrata-plugin.json`,
    mimeType: "application/json", buffer: artifact.bytes });
  await page.locator(".room-plugin-upload-button").click();
  await expect(page.locator(".room-plugin-author-message")).toContainText("Package uploaded", { timeout: 20_000 });
  // Success precedes the library refresh. The previous handler still clears the file afterwards.
  await expect(file).toHaveValue("");
  await expect(file).toBeEnabled();
}
export async function chooseVersion(entry: Locator, version: string) {
  const option = entry.locator('[data-role="version"] option', { hasText: version });
  await entry.locator('[data-role="version"]').selectOption(await option.getAttribute("value") ?? "");
}
export async function act(page: Page, entry: Locator, action: string, expected: string) {
  await entry.locator(`[data-action="${action}"]`).click();
  await expect(page.locator(".room-plugin-author-message")).toContainText(expected, { timeout: 20_000 });
}

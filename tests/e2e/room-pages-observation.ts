import { expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

export async function observeSceneBytes(page: Page, url: string, model: Buffer) {
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  let observed: { status: number; hash: string } | undefined;
  await page.route(url, async route => {
    // Capture the real response before Chromium can evict it from the inspector buffer.
    const response = await route.fetch({ maxRedirects: 0 });
    observed = { status: response.status(), hash: hash(await response.body()) };
    await route.fulfill({ response });
  });
  return () => expect.poll(() => observed, { timeout: 30_000 }).toEqual({ status: 200, hash: hash(model) });
}

export function observeRoomEntry(page: Page) {
  const requests: string[] = [];
  const recordRequest = (request: { url(): string }) => {
    const path = new URL(request.url()).pathname;
    if (/\.(?:glb|gltf)$/i.test(path) || /\/(?:manifest|prejoin-settings)$|\/scene-files\//.test(path)
      || path.startsWith("/api/tokens/") || path === "/api/room-grants/exchange") requests.push(path);
  };
  page.on("request", recordRequest);
  page.on("websocket", socket => {
    const url = new URL(socket.url());
    requests.push(`${url.origin}${url.pathname}`);
  });
  return requests;
}

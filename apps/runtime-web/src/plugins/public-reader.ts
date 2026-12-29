import { readPublicInput } from "./public-fetch.js";
import type { PublicInput } from "./runtime-dto.js";

// One dedicated port per source. Only the host holds the Worker handle.
let active: AbortController | undefined;
self.onmessage = async ({ data }: MessageEvent<{ input: PublicInput; deadline: number } | null>) => {
  if (!data) { active?.abort(); return; }
  if (active) return;
  const remaining = data.deadline - performance.timeOrigin - performance.now();
  if (!(remaining > 0)) { self.postMessage({ stale: true }); return; }
  const abort = active = new AbortController();
  const timer = setTimeout(() => abort.abort(), remaining);
  try {
    const reading = readPublicInput(data.input, abort.signal);
    self.postMessage({ started: true });
    const value = await reading;
    self.postMessage({ stale: false, value });
  } catch {
    self.postMessage({ stale: true });
  } finally {
    clearTimeout(timer);
    active = undefined;
  }
};

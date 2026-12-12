export type RoomSceneFileFetch = (url: string, signal?: AbortSignal) => Promise<Response>;

/** The API answers 503 with Retry-After: 1 while all of its scene file slots are busy. */
const BUSY_RETRIES = 12;

/** Grow the wait up to 5 s with jitter, so a burst of joins spreads out; 12 retries cover about a minute. */
export function roomSceneBusyDelayMs(retry: number, random: () => number = Math.random): number {
  const base = Math.min(1000 * (retry + 1), 5000);
  return Math.round(base * (0.75 + random() * 0.5));
}

/** Put the room session only on files under the binding selected at boot. */
export function roomSceneSource(manifestUrl: string, session: () => string,
  busyDelayMs: (retry: number) => number = roomSceneBusyDelayMs): RoomSceneFileFetch {
  const base = new URL("./", manifestUrl).href;
  return async (url, signal) => {
    const target = new URL(url, base);
    if (!target.href.startsWith(base) || target.search || target.hash) throw new Error("invalid_room_scene_request");
    for (let retry = 0; ; retry++) {
      signal?.throwIfAborted();
      const token = session();
      if (!token) throw new Error("invalid_room_scene_request");
      const response = await fetch(target, {
        signal, headers: { authorization: `Bearer ${token}` },
        redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer"
      });
      const retryAfter = response.headers.get("retry-after");
      if (response.status !== 503 || retryAfter !== "1" || retry === BUSY_RETRIES) return response;
      await response.body?.cancel();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, busyDelayMs(retry));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  };
}

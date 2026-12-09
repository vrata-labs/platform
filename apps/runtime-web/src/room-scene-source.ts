export type RoomSceneFileFetch = (url: string, signal?: AbortSignal) => Promise<Response>;

/** Put the room session only on files under the binding selected at boot. */
export function roomSceneSource(manifestUrl: string, session: () => string): RoomSceneFileFetch {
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
      if (response.status !== 503 || retryAfter !== "1" || retry === 2) return response;
      await response.body?.cancel();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, 1000);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  };
}

export type RoomSceneFileFetch = (url: string, signal?: AbortSignal) => Promise<Response>;

/** Put the room session only on files under the binding selected at boot. */
export function roomSceneSource(manifestUrl: string, session: () => string): RoomSceneFileFetch {
  const base = new URL("./", manifestUrl).href;
  return (url, signal) => {
    const target = new URL(url, base);
    const token = session();
    if (!token || !target.href.startsWith(base) || target.search || target.hash) {
      return Promise.reject(new Error("invalid_room_scene_request"));
    }
    return fetch(target, {
      signal, headers: { authorization: `Bearer ${token}` },
      redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer"
    });
  };
}

type Target = "about" | "admin";
interface LoginTab {
  location: Pick<Location, "hash" | "pathname" | "search">;
  history: Pick<History, "state" | "replaceState">;
  sessionStorage: Pick<Storage, "getItem" | "removeItem">;
}

const CODE_PATTERN = /^pc1\.[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const sessionPath = (roomId: string) => `/api/v1/rooms/${encodeURIComponent(roomId)}`;
const verifierKey = (roomId: string, target: Target) => `vrata.page-verifier.${encodeURIComponent(roomId)}.${target}`;

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Call on explicit login, then navigate to the returned same-origin path. */
export async function beginPortalPageLogin(roomId: string, returnTarget: Target, storage: Pick<Storage, "setItem"> = sessionStorage): Promise<string> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  storage.setItem(verifierKey(roomId, returnTarget), verifier);
  return `${sessionPath(roomId)}/page-login?${new URLSearchParams({ returnTarget, challenge })}`;
}

/** Run at page startup, before other requests. The callback secret never goes into tab storage. */
export function exchangePortalPageReturn(roomId: string, returnTarget: Target, tab: LoginTab = window,
  fetchImpl: typeof fetch = fetch): Promise<Response> | null {
  const { location, history } = tab;
  const fragment = new URLSearchParams(location.hash.slice(1));
  const code = fragment.get("pageCode");
  if (code === null) return null;
  fragment.delete("pageCode");
  const rest = fragment.toString();
  history.replaceState(history.state, "", `${location.pathname}${location.search}${rest ? `#${rest}` : ""}`);
  if (!CODE_PATTERN.test(code)) return null;

  const key = verifierKey(roomId, returnTarget);
  let verifier: string | null;
  try {
    verifier = tab.sessionStorage.getItem(key);
    if (!verifier || !VERIFIER_PATTERN.test(verifier)) return null;
    tab.sessionStorage.removeItem(key);
  } catch {
    return null;
  }
  return fetchImpl(`${sessionPath(roomId)}/page-session`, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, verifier, returnTarget })
  });
}

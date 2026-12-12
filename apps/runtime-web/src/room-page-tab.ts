import { createRoomIdentityTab } from "./identity-session-tab.js";
import { exchangePortalPageReturn } from "./portal-page-session.js";

type PageSession = { token: string; expiresAt: string };

function validSession(value: PageSession | null): value is PageSession {
  return Boolean(value && /^rp1p?\.[A-Za-z0-9_-]{43}$/.test(value.token) && Date.parse(value.expiresAt) > Date.now());
}

export function tabValue(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

export function roomIdFromPagePath(): string {
  try { return decodeURIComponent(location.pathname.split("/")[2] ?? ""); } catch { return ""; }
}

export function createRoomPageTab(roomId: string) {
  const api = `/api/v1/rooms/${encodeURIComponent(roomId)}`;
  const key = `vrata.room-page-session.${encodeURIComponent(roomId)}`;
  const identity = createRoomIdentityTab({
    getItem: key => sessionStorage.getItem(key),
    setItem: (key, value) => sessionStorage.setItem(key, value),
    removeItem: key => sessionStorage.removeItem(key)
  }, roomId);
  let session: PageSession | null = null;

  function remember(value: PageSession | null): void {
    session = value;
    try {
      if (value) sessionStorage.setItem(key, JSON.stringify(value));
      else sessionStorage.removeItem(key);
    } catch { /* The current page can use its in-memory session. */ }
  }

  function request(path: string, method = "GET", data?: BodyInit | object,
    initialHeaders?: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    const headers = new Headers(initialHeaders);
    if (validSession(session)) headers.set("authorization", `Bearer ${session.token}`);
    else if (session) remember(null);
    const raw = data instanceof Blob || typeof data === "string" || data instanceof ArrayBuffer || ArrayBuffer.isView(data);
    const body = (raw ? data : data ? JSON.stringify(data) : undefined) as BodyInit | undefined;
    if (!raw && typeof body === "string" && !headers.has("content-type")) headers.set("content-type", "application/json");
    return fetch(path, { method, headers, body, credentials: "omit",
      cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal: signal ?? AbortSignal.timeout(body instanceof Blob ? 25_000 : 10_000) });
  }

  async function exchange(response: Response): Promise<void> {
    if (response.status === 404) remember(null);
    if (!response.ok) throw new Error("page_session_exchange_failed");
    const { token, expiresAt } = await response.json();
    const value = { token, expiresAt };
    if (!validSession(value)) throw new Error("invalid_page_session");
    remember(value);
  }

  async function signIn(): Promise<void> {
    const identityCredential = identity.identityCredential();
    if (!identityCredential) throw new Error("page_identity_unavailable");
    await exchange(await request(`${api}/page-session`, "POST", { identityCredential }));
  }

  return {
    api, request, signIn,
    session: () => validSession(session) ? session : null,
    hasIdentity: () => Boolean(identity.identityCredential()),
    forget: () => remember(null),
    async signOut(): Promise<void> {
      const current = session;
      if (validSession(current) && !(await request(`${api}/page-session`, "DELETE")).ok) {
        throw new Error("page_session_revoke_failed");
      }
      if (session === current) remember(null);
    },
    async recover(recoveryCredential: string): Promise<void> {
      const response = await request(`${api}/page-session`, "POST", { recoveryCredential });
      if (!response.ok) throw new Error("identity_recovery_denied");
      const { identityCredential } = await response.json();
      identity.rememberIdentity(identityCredential);
      await signIn();
    },
    async restore(target: "about" | "admin"): Promise<void> {
      const returning = exchangePortalPageReturn(roomId, target);
      if (returning) await exchange(await returning);
      else {
        const saved = JSON.parse(tabValue(key) ?? "null") as PageSession | null;
        if (validSession(saved)) session = saved;
      }
    }
  };
}

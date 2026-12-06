import { createHash, randomBytes } from "node:crypto";

export const ROOM_PAGES_EXTENSION = "room-pages-v1";
export const PAGE_VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PORTAL_PAGE_CODE_PATTERN = /^pc1\.[A-Za-z0-9_-]{43}$/;

export type PageReturnTarget = "about" | "admin" | "embedded";

export function isPageReturnTarget(value: unknown): value is PageReturnTarget {
  return value === "about" || value === "admin" || value === "embedded";
}

export function pageVerifierChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function pageSecret(prefix: "pc1" | "rp1p" | "rp1" | "rk1"): string {
  return `${prefix}.${randomBytes(32).toString("base64url")}`;
}

export function pageSecretHash(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function httpsUrl(raw: string | undefined): URL | null {
  if (!raw?.trim()) return null;
  const url = URL.canParse(raw) ? new URL(raw) : null;
  return url && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url : null;
}

export function portalPageRuntimeOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  return httpsUrl(env.RUNTIME_BASE_URL)?.origin ?? null;
}

export function portalPageLoginConfig(env: NodeJS.ProcessEnv = process.env): { login: URL; origin: string } | null {
  if (!env.VRATA_PORTAL_PAGE_LOGIN_URL?.trim()) return null;
  const login = httpsUrl(env.VRATA_PORTAL_PAGE_LOGIN_URL);
  if (!login) throw new Error("invalid_portal_page_login_config:VRATA_PORTAL_PAGE_LOGIN_URL");
  const origin = portalPageRuntimeOrigin(env);
  if (!origin) throw new Error("invalid_portal_page_login_config:RUNTIME_BASE_URL");
  return { login, origin };
}

export function portalPageEntryUrl(env: NodeJS.ProcessEnv = process.env): URL | null {
  if (!env.VRATA_PORTAL_PAGE_ENTRY_URL?.trim()) return null;
  const entry = httpsUrl(env.VRATA_PORTAL_PAGE_ENTRY_URL);
  if (!entry) throw new Error("invalid_portal_page_entry_config:VRATA_PORTAL_PAGE_ENTRY_URL");
  return entry;
}

export function roomPageReturnUrl(origin: string, roomId: string, target: Exclude<PageReturnTarget, "embedded">): URL {
  return new URL(`/rooms/${encodeURIComponent(roomId)}/${target}`, origin);
}

import { bindLanguageSwitch, translateStaticText } from "./i18n/dom.js";
import { currentLocale, LOCALE_STORAGE_KEY, onLocaleChange, resolveRuntimeLocale, setLocale, t, type MessageKey } from "./i18n/i18n.js";
import { beginPortalPageLogin } from "./portal-page-session.js";
import { createRoomPageTab, roomIdFromPagePath, tabValue } from "./room-page-tab.js";

type EntryStatus = "ready" | "restricted" | "unavailable" | "ended";
type Presence = { state: "unknown"; pollAfterMs: number }
  | { state: "fresh"; measuredAt: string; freshForMs: number; pollAfterMs: number; count?: number; names?: string[] };
type RoomCard = {
  name: string;
  description?: string;
  status?: EntryStatus;
  joinUrl: string | null;
  portalEntryAvailable?: true;
  images?: { url: string; alt: string }[];
  presence?: Presence;
};

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const title = element("about-title");
const status = element("about-status");
const description = element("about-description");
const presenceSection = element("about-presence");
const presenceStatus = element("about-presence-status");
const presenceNames = element("about-presence-names");
const join = element<HTMLAnchorElement>("about-join");
const admin = element<HTMLAnchorElement>("about-admin");
const portalEntry = element<HTMLButtonElement>("about-portal-entry");
const entryNote = element("about-entry-note");
const portalLogin = element<HTMLButtonElement>("about-portal-login");
const localLogin = element<HTMLButtonElement>("about-local-login");
const signOut = element<HTMLButtonElement>("about-sign-out");
const recovery = element<HTMLFormElement>("about-recovery");
const recoveryCode = element<HTMLInputElement>("about-recovery-code");
const recoveryButton = recovery.querySelector("button")!;
const actionStatus = element("about-action-status");
const gallery = element("about-gallery");
const images = element("about-images");
const galleryEmpty = gallery.querySelector("p")!;
const pageStatusKeys = {
  ready: "about.ready", restricted: "about.restricted", unavailable: "about.unavailable", ended: "about.ended"
} satisfies Record<EntryStatus, MessageKey>;

const roomId = roomIdFromPagePath();
const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
const tab = createRoomPageTab(roomId);
const { api, request } = tab;

let card: RoomCard | null = null;
let canManage = false;
let login: string | null = null;
let pageMessage: MessageKey | null = "about.loading";
let actionMessage: MessageKey | null = null;
type GalleryImage = { figure: HTMLElement; image: HTMLImageElement; caption: HTMLElement; src?: string };
const galleryImages = new Map<string, GalleryImage>();
let loadGeneration = 0;
let loading = false;
let presenceDeadline = 0;
let presenceExpiry: number | undefined;
let nextCheck: number | undefined;

function renderPresence(): void {
  const sample = card?.presence;
  const fresh = sample?.state === "fresh" && performance.now() < presenceDeadline ? sample : null;
  const names = fresh?.names ?? [];
  presenceSection.hidden = !sample;
  presenceStatus.textContent = !fresh ? t("about.presenceUnknown")
    : fresh.count !== undefined ? t("about.presenceCount", { count: fresh.count })
    : names.length === 0 ? t("about.presenceNoNames") : "";
  presenceStatus.hidden = !presenceStatus.textContent;
  presenceNames.replaceChildren(...names.map(name => {
    const item = document.createElement("li");
    item.textContent = name;
    return item;
  }));
  presenceNames.hidden = names.length === 0;
}

function render(): void {
  translateStaticText(document);
  title.textContent = card?.name ?? t("about.title");
  document.title = `${title.textContent} · Vrata`;
  status.textContent = pageMessage ? t(pageMessage) : "";
  status.hidden = !pageMessage;
  description.textContent = card?.description ?? "";
  description.hidden = !card?.description;
  renderPresence();
  gallery.hidden = !card?.images;
  galleryEmpty.hidden = galleryImages.size > 0;
  // Only the canonical prejoin path is accepted here; never carry over the
  // card's query, invitation or fragment to the runtime. A hidden card does not
  // close entry: outside the portal the neutral form offers the same prejoin link
  // for hidden and missing rooms, and the runtime applies the admission rules.
  join.hidden = card ? card.joinUrl !== roomPath : pageMessage !== "about.hidden" || login !== "local";
  join.href = `${roomPath}?${new URLSearchParams({ onboard: "1", lang: currentLocale() })}`;
  portalEntry.hidden = !card?.portalEntryAvailable;
  // The card itself explains a missing entry route; it is not the outcome of a visitor's action.
  // A local room always offers the prejoin link while it can be entered, so a readable card
  // without both routes and without a final status belongs to a portal-managed room.
  entryNote.hidden = !card || card.joinUrl !== null || Boolean(card.portalEntryAvailable)
    || card.status === "ended" || card.status === "unavailable";
  // A readable card must still offer a manager in a fresh tab a way to sign in
  // and reach administration; once a page session exists, only a hidden card
  // keeps the login controls (for example to switch accounts).
  const signedIn = Boolean(tab.session());
  portalLogin.hidden = login !== "portal" || (Boolean(card) && signedIn);
  localLogin.hidden = login !== "local" || signedIn || !tab.hasIdentity();
  signOut.hidden = !signedIn;
  recovery.hidden = login !== "local" || canManage || (Boolean(card) && (signedIn || tab.hasIdentity()));
  admin.hidden = !canManage;
  admin.href = `${roomPath}/admin`;
  if (!card?.portalEntryAvailable && actionMessage === "about.portalEntryUnavailable") actionMessage = null;
  actionStatus.textContent = actionMessage ? t(actionMessage) : "";
}

function showImages(items: RoomCard["images"]): void {
  const wanted = new Set((items ?? []).map(item => item.url));
  for (const [url, entry] of galleryImages) {
    if (wanted.has(url)) continue;
    if (entry.src) URL.revokeObjectURL(entry.src);
    entry.figure.remove();
    galleryImages.delete(url);
  }
  const imagePath = `${api}/page/images/`;
  for (const item of items ?? []) {
    if (typeof item.url !== "string" || !item.url.startsWith(imagePath)
      || !/^[A-Za-z0-9_-]+$/.test(item.url.slice(imagePath.length))) continue;
    let entry = galleryImages.get(item.url);
    if (!entry) {
      entry = { figure: document.createElement("figure"), image: document.createElement("img"),
        caption: document.createElement("figcaption") };
      entry.figure.hidden = true;
      entry.figure.append(entry.image, entry.caption);
      galleryImages.set(item.url, entry);
      void loadImage(item.url, entry);
    }
    entry.image.alt = entry.caption.textContent = item.alt;
    entry.caption.hidden = !item.alt;
    images.append(entry.figure);
  }
}

async function loadImage(url: string, entry: GalleryImage): Promise<void> {
  const blob = await request(url).then(response => response.ok ? response.blob() : null).catch(() => null);
  if (galleryImages.get(url) !== entry) return;
  if (blob?.type === "image/webp") {
    entry.src = URL.createObjectURL(blob);
    entry.image.src = entry.src;
    entry.figure.hidden = false;
  } else {
    entry.figure.remove();
    galleryImages.delete(url);
    render();
  }
}

async function loadCard(): Promise<void> {
  const generation = ++loadGeneration;
  const startedAt = performance.now();
  loading = true;
  try {
    const response = await request(`${api}/page`);
    const current = response.ok ? await response.json() as RoomCard : null;
    if (generation !== loadGeneration) return;
    login = response.headers.get("x-vrata-page-login");
    card = current;
    if (!tab.session()) canManage = false;
    window.clearTimeout(presenceExpiry);
    if (card?.presence?.state === "fresh") {
      presenceDeadline = startedAt + card.presence.freshForMs;
      presenceExpiry = window.setTimeout(renderPresence, Math.max(0, Math.ceil(presenceDeadline - performance.now())));
    }
    showImages(card?.images);
    if (card) pageMessage = card.status ? pageStatusKeys[card.status] : null;
    else {
      canManage = false;
      pageMessage = response.status === 404 ? "about.hidden" : "about.error";
      if (response.status !== 404) login = null;
    }
    render();
    if (tab.session()) {
      const access = await request(`${api}/admin`, "HEAD").catch(() => null);
      if (generation !== loadGeneration) return;
      canManage = access?.ok ?? false;
      if (response.status === 404 && access?.status === 404) tab.forget();
      render();
    }
  } catch {
    if (generation !== loadGeneration) return;
    card = null;
    canManage = false;
    pageMessage = "about.error";
    showImages(undefined);
    render();
  } finally {
    if (generation === loadGeneration) {
      loading = false;
      window.clearTimeout(nextCheck);
      nextCheck = window.setTimeout(recheck, card?.presence?.pollAfterMs ?? 10_000);
    }
  }
}

async function runAction(button: HTMLButtonElement, onError: MessageKey, action: () => Promise<void>): Promise<void> {
  button.disabled = true;
  actionMessage = null;
  render();
  try { await action(); } catch { actionMessage = onError; }
  finally {
    button.disabled = false;
    render();
  }
}

portalLogin.addEventListener("click", () => void runAction(portalLogin, "about.error", async () => {
  location.assign(await beginPortalPageLogin(roomId, "about"));
}));
localLogin.addEventListener("click", () => void runAction(localLogin, "about.hidden", async () => {
  await tab.signIn();
  await loadCard();
}));
signOut.addEventListener("click", () => void runAction(signOut, "about.signOutError", async () => {
  await tab.signOut();
  card = null;
  canManage = false;
  showImages(undefined);
  pageMessage = "about.loading";
  render();
  await loadCard();
}));
portalEntry.addEventListener("click", () => void runAction(portalEntry, "about.portalEntryUnavailable", async () => {
  const response = await request(`${api}/page-entry?lang=${currentLocale()}`, "POST");
  if (!response.ok) throw new Error("portal_entry_unavailable");
  const { entryUrl } = await response.json();
  const destination = new URL(entryUrl);
  if (destination.protocol !== "https:" || destination.username || destination.password) throw new Error("invalid_portal_entry_url");
  location.assign(destination.href);
}));
recovery.addEventListener("submit", event => {
  event.preventDefault();
  const recoveryCredential = recoveryCode.value.trim();
  recoveryCode.value = "";
  void runAction(recoveryButton, "people.recoveryFailed", async () => {
    await tab.recover(recoveryCredential);
    await loadCard();
  });
});

async function start(): Promise<void> {
  // The return code is removed before the page requests any room data.
  try {
    await tab.restore("about");
  } catch {
    // A failed exchange must not prevent a public page from loading.
    actionMessage = "about.error";
  }
  if (roomId) await loadCard();
  else {
    pageMessage = "about.hidden";
    render();
  }
}

setLocale(resolveRuntimeLocale({ stored: tabValue(LOCALE_STORAGE_KEY), query: new URLSearchParams(location.search).get("lang"),
  cookie: document.cookie, languages: navigator.languages }));
bindLanguageSwitch(element<HTMLSelectElement>("about-language"), () => sessionStorage);
onLocaleChange(render);
render();
void start();

function recheck(): void {
  renderPresence();
  if (roomId && !loading && !document.hidden) void loadCard();
}
document.addEventListener("visibilitychange", recheck);
window.addEventListener("pagehide", () => {
  loadGeneration++;
  loading = false;
  card = null;
  canManage = false;
  showImages(undefined);
  render();
  window.clearTimeout(presenceExpiry);
  window.clearTimeout(nextCheck);
});
window.addEventListener("pageshow", event => { if (event.persisted) recheck(); });

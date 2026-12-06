import { bindLanguageSwitch, translateStaticText } from "./i18n/dom.js";
import { currentLocale, LOCALE_STORAGE_KEY, onLocaleChange, resolveRuntimeLocale, setLocale, t, type MessageKey } from "./i18n/i18n.js";
import { beginPortalPageLogin } from "./portal-page-session.js";
import { createRoomPageTab, roomIdFromPagePath, tabValue } from "./room-page-tab.js";

type EntryStatus = "ready" | "restricted" | "unavailable" | "ended";
type RoomCard = {
  name: string;
  description?: string;
  status?: EntryStatus;
  joinUrl: string | null;
  portalEntryAvailable?: true;
  images?: { url: string; alt: string }[];
};

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const title = element("about-title");
const status = element("about-status");
const description = element("about-description");
const join = element<HTMLAnchorElement>("about-join");
const admin = element<HTMLAnchorElement>("about-admin");
const portalEntry = element<HTMLButtonElement>("about-portal-entry");
const portalLogin = element<HTMLButtonElement>("about-portal-login");
const localLogin = element<HTMLButtonElement>("about-local-login");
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
let imageObjects: string[] = [];

function render(): void {
  translateStaticText(document);
  title.textContent = card?.name ?? t("about.title");
  document.title = `${title.textContent} · Vrata`;
  status.textContent = pageMessage ? t(pageMessage) : "";
  status.hidden = !pageMessage;
  description.textContent = card?.description ?? "";
  description.hidden = !card?.description;
  gallery.hidden = !card?.images;
  galleryEmpty.hidden = images.childElementCount > 0;
  // Only the canonical prejoin path is accepted here; never carry over the
  // card's query, invitation or fragment to the runtime.
  join.hidden = card?.joinUrl !== roomPath;
  join.href = `${roomPath}?${new URLSearchParams({ onboard: "1", lang: currentLocale() })}`;
  portalEntry.hidden = !card?.portalEntryAvailable;
  portalLogin.hidden = Boolean(card) || login !== "portal";
  localLogin.hidden = login !== "local" || Boolean(tab.session()) || !tab.hasIdentity();
  recovery.hidden = Boolean(card) || login !== "local" || canManage;
  admin.hidden = !canManage;
  admin.href = `${roomPath}/admin`;
  actionStatus.textContent = actionMessage ? t(actionMessage) : "";
}

async function showImages(items: RoomCard["images"]): Promise<void> {
  for (const url of imageObjects) URL.revokeObjectURL(url);
  imageObjects = [];
  images.replaceChildren();
  const imagePath = `${api}/page/images/`;
  for (const item of items ?? []) {
    if (typeof item.url !== "string" || !item.url.startsWith(imagePath)
      || !/^[A-Za-z0-9_-]+$/.test(item.url.slice(imagePath.length))) continue;
    const response = await request(item.url).catch(() => null);
    if (!response?.ok || !/^image\/(?:jpeg|png|webp)$/.test(response.headers.get("content-type") ?? "")) continue;
    const src = URL.createObjectURL(await response.blob());
    imageObjects.push(src);
    const image = document.createElement("img");
    image.src = src;
    image.alt = typeof item.alt === "string" ? item.alt : "";
    images.append(image);
  }
}

async function loadCard(): Promise<void> {
  const response = await request(`${api}/page`);
  login = response.headers.get("x-vrata-page-login");
  card = response.ok ? await response.json() as RoomCard : null;
  canManage = false;
  if (tab.session()) {
    const access = await request(`${api}/admin`).catch(() => null);
    canManage = access?.ok ?? false;
    if (response.status === 404 && access?.status === 404) tab.forget();
  }
  if (card) {
    pageMessage = card.status ? pageStatusKeys[card.status] : null;
    if (tab.session()?.token.startsWith("rp1p.") && !card.joinUrl && !card.portalEntryAvailable
      && card.status !== "ended" && card.status !== "unavailable") {
      actionMessage = "about.portalEntryUnavailable";
    }
  } else {
    pageMessage = response.status === 404 ? "about.hidden" : "about.error";
    if (!canManage && response.status !== 404) login = null;
  }
  await showImages(card?.images);
  render();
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
void start().catch(() => { pageMessage = "about.error"; render(); });

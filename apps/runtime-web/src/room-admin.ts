import { bindLanguageSwitch, translateStaticText } from "./i18n/dom.js";
import { currentLocale, LOCALE_STORAGE_KEY, onLocaleChange, resolveRuntimeLocale, setLocale, t, type MessageKey } from "./i18n/i18n.js";
import { beginPortalPageLogin } from "./portal-page-session.js";
import { mountRoomPageAdmin } from "./room-page-admin.js";
import { createRoomPageAdminClient, type RoomPageAdminTransportRequest } from "./room-page-admin-client.js";
import { createRoomPageTab, roomIdFromPagePath, tabValue } from "./room-page-tab.js";
import { RoomSceneError } from "./room-page-scene-library.js";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const roomId = roomIdFromPagePath();
const tab = createRoomPageTab(roomId);
const language = element<HTMLSelectElement>("admin-language");
const back = element<HTMLAnchorElement>("admin-back");
const portalLogin = element<HTMLButtonElement>("admin-portal-login");
const localLogin = element<HTMLButtonElement>("admin-local-login");
const signOut = element<HTMLButtonElement>("admin-sign-out");
const recovery = element<HTMLFormElement>("admin-recovery");
const recoveryCode = element<HTMLInputElement>("admin-recovery-code");
const recoveryButton = recovery.querySelector("button")!;
const loginStatus = element("admin-login-status");
let login: string | null = null;
let needsLogin = false;
let busy = false;
let loginMessage: MessageKey | null = null;

function renderLogin(): void {
  back.href = `/rooms/${encodeURIComponent(roomId)}/about?${new URLSearchParams({ lang: currentLocale() })}`;
  back.hidden = !roomId;
  portalLogin.hidden = !needsLogin || login !== "portal";
  localLogin.hidden = !needsLogin || login !== "local" || !tab.hasIdentity();
  recovery.hidden = !needsLogin || login !== "local";
  signOut.hidden = !tab.session();
  portalLogin.disabled = localLogin.disabled = recoveryButton.disabled = signOut.disabled = busy;
  loginStatus.textContent = loginMessage ? t(loginMessage) : "";
}

setLocale(resolveRuntimeLocale({ stored: tabValue(LOCALE_STORAGE_KEY), query: new URLSearchParams(location.search).get("lang"),
  cookie: document.cookie, languages: navigator.languages }));
bindLanguageSwitch(language, () => sessionStorage);

function uploadWithProgress(path: string, init: RoomPageAdminTransportRequest): Promise<Response> {
  return new Promise((resolve, reject) => {
    const session = tab.session();
    if (!session) return reject(new RoomSceneError(404));
    const signal = init.signal;
    if (signal?.aborted) return reject(signal.reason);
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    signal?.addEventListener("abort", abort, { once: true });
    request.addEventListener("loadend", () => signal?.removeEventListener("abort", abort));
    request.open(init.method ?? "POST", path);
    request.responseType = "json";
    request.timeout = 110_000;
    request.setRequestHeader("authorization", `Bearer ${session.token}`);
    for (const [key, value] of Object.entries(init.headers ?? {})) request.setRequestHeader(key, value);
    request.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) init.onUploadProgress?.(event.loaded / event.total);
    };
    request.upload.onload = () => init.onUploadProgress?.(1);
    request.onload = () => {
      const body = request.response === null || request.response === undefined ? null : JSON.stringify(request.response);
      resolve(new Response(body, { status: request.status, headers: { "content-type": "application/json" } }));
    };
    request.onerror = request.ontimeout = () => reject(new RoomSceneError(0));
    request.onabort = () => reject(signal?.reason);
    request.send(init.body as XMLHttpRequestBodyInit);
  });
}

const client = createRoomPageAdminClient({
  request(path, init = {}) {
    const fullPath = `${tab.api}${path}`;
    return init.onUploadProgress ? uploadWithProgress(fullPath, init)
      : tab.request(fullPath, init.method, init.body, init.headers, init.signal);
  }
}, {
  meeting: { href: managed => managed ? back.href : `/rooms/${encodeURIComponent(roomId)}?${new URLSearchParams({ lang: currentLocale() })}` },
  onReadResponse(response) { login = response.headers.get("x-vrata-page-login"); }
});

const panel = mountRoomPageAdmin(element("room-page-admin"), client, {
  locale: currentLocale(),
  onAccessChange(allowed) {
    needsLogin = !allowed;
    renderLogin();
  }
});

function renderLanguage(): void {
  translateStaticText(document);
  document.title = `${t("about.admin")} · Vrata`;
  panel.setLocale(currentLocale());
  renderLogin();
}

async function signIn(action: () => Promise<void>, error: MessageKey): Promise<void> {
  busy = true;
  loginMessage = null;
  renderLogin();
  try { await action(); }
  catch { loginMessage = error; }
  finally {
    busy = false;
    renderLogin();
  }
}

portalLogin.addEventListener("click", () => void signIn(async () => {
  location.assign(await beginPortalPageLogin(roomId, "admin"));
}, "pageAdmin.loadError"));
localLogin.addEventListener("click", () => void signIn(async () => {
  await tab.signIn();
  await panel.load();
}, "pageAdmin.denied"));
signOut.addEventListener("click", () => void signIn(async () => {
  await tab.signOut();
  panel.clear();
  await panel.load();
}, "about.signOutError"));
recovery.addEventListener("submit", event => {
  event.preventDefault();
  const code = recoveryCode.value.trim();
  recoveryCode.value = "";
  void signIn(async () => {
    await tab.recover(code);
    await panel.load();
  }, "people.recoveryFailed");
});

onLocaleChange(renderLanguage);
renderLanguage();
const restored = tab.restore("admin").catch(() => { loginMessage = "pageAdmin.denied"; renderLogin(); });
void restored.finally(() => panel.load());

function recheck(): void { if (!document.hidden) void panel.load(true); }
const check = window.setInterval(recheck, 10_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void panel.load(true, true); });
window.addEventListener("pagehide", event => {
  if (event.persisted) panel.clear();
  else {
    window.clearInterval(check);
    panel.unmount();
  }
});
window.addEventListener("pageshow", event => { if (event.persisted) void panel.load(); });

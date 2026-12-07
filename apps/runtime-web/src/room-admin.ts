import { bindLanguageSwitch, translateStaticText } from "./i18n/dom.js";
import { currentLocale, LOCALE_STORAGE_KEY, onLocaleChange, resolveRuntimeLocale, setLocale, t, type MessageKey } from "./i18n/i18n.js";
import { beginPortalPageLogin } from "./portal-page-session.js";
import { createRoomPluginAuthorHttp } from "./plugins/author-http.js";
import { mountRoomPageAdmin, RoomPageAdminError } from "./room-page-admin.js";
import { createRoomPageTab, roomIdFromPagePath, tabValue } from "./room-page-tab.js";
import { RoomSceneError, type RoomSceneLibraryClient } from "./room-page-scene-library.js";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const roomId = roomIdFromPagePath();
const tab = createRoomPageTab(roomId);
const language = element<HTMLSelectElement>("admin-language");
const back = element<HTMLAnchorElement>("admin-back");
const portalLogin = element<HTMLButtonElement>("admin-portal-login");
const localLogin = element<HTMLButtonElement>("admin-local-login");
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
  portalLogin.disabled = localLogin.disabled = recoveryButton.disabled = busy;
  loginStatus.textContent = loginMessage ? t(loginMessage) : "";
}

setLocale(resolveRuntimeLocale({ stored: tabValue(LOCALE_STORAGE_KEY), query: new URLSearchParams(location.search).get("lang"),
  cookie: document.cookie, languages: navigator.languages }));
bindLanguageSwitch(language, () => sessionStorage);

const uploadScene: RoomSceneLibraryClient["uploadScene"] = (file, version, progress, signal) =>
  new Promise((resolve, reject) => {
    const session = tab.session();
    if (!session) return reject(new RoomSceneError(404));
    if (signal.aborted) return reject(signal.reason);
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    signal.addEventListener("abort", abort, { once: true });
    request.addEventListener("loadend", () => signal.removeEventListener("abort", abort));
    request.open("POST", `${tab.api}/admin/scene-versions?${new URLSearchParams({ version })}`);
    request.responseType = "json";
    request.timeout = 110_000;
    request.setRequestHeader("authorization", `Bearer ${session.token}`);
    request.setRequestHeader("content-type", "application/zip");
    request.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) progress(event.loaded / event.total);
    };
    request.upload.onload = () => progress(1);
    request.onload = () => {
      if ((request.status === 200 || request.status === 201) && request.response) resolve(request.response);
      else reject(new RoomSceneError(request.status, request.response?.error, request.response?.issues));
    };
    request.onerror = request.ontimeout = () => reject(new RoomSceneError(0));
    request.onabort = () => reject(signal.reason);
    request.send(file);
  });

const pluginHttp = createRoomPluginAuthorHttp({
  apiBaseUrl: location.origin,
  roomId,
  basePath: `${tab.api}/admin/plugins/`,
  token: () => tab.session()?.token ?? null
});

const panel = mountRoomPageAdmin(element("room-page-admin"), {
  plugins: pluginHttp,
  async read() {
    await restored;
    if (!roomId) throw new RoomPageAdminError(404);
    const response = await tab.request(`${tab.api}/admin`);
    login = response.headers.get("x-vrata-page-login");
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.json();
  },
  async save(patch) {
    const response = await tab.request(`${tab.api}/admin/page`, "PATCH", patch);
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.json();
  },
  async upload(file, expectedRevision) {
    const response = await tab.request(`${tab.api}/admin/page/images?expectedRevision=${expectedRevision}`, "POST", file);
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.json();
  },
  async readImage(id) {
    const response = await tab.request(`${tab.api}/page/images/${encodeURIComponent(id)}`);
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.blob();
  },
  async readScenes() {
    const response = await tab.request(`${tab.api}/admin/scene-versions`);
    if (!response.ok) throw new RoomSceneError(response.status);
    return response.json();
  },
  async bindScene(change) {
    const response = await tab.request(`${tab.api}/admin/scene-binding`, "PATCH", change);
    if (!response.ok) throw new RoomSceneError(response.status, (await response.json()).error);
    return response.json();
  },
  uploadScene,
  async runControl(command) {
    const response = await tab.request(`${tab.api}/admin/controls`, "POST", command);
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.status === 204 ? null : response.json();
  },
  meetingUrl(managed) {
    return managed ? back.href : `/rooms/${encodeURIComponent(roomId)}?${new URLSearchParams({ lang: currentLocale() })}`;
  },
  async readMonitor() {
    const response = await tab.request(`${tab.api}/monitor`);
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.json();
  },
  async listReadKeys() {
    const response = await tab.request(`${tab.api}/admin/read-keys`);
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.json();
  },
  async issueReadKey(scopes, expiresInSeconds) {
    const response = await tab.request(`${tab.api}/admin/read-keys`, "POST", { scopes, expiresInSeconds });
    if (!response.ok) throw new RoomPageAdminError(response.status);
    return response.json();
  },
  async revokeReadKey(id) {
    const response = await tab.request(`${tab.api}/admin/read-keys/${encodeURIComponent(id)}`, "DELETE");
    if (!response.ok) throw new RoomPageAdminError(response.status);
  }
}, {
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
void panel.load();

function recheck(): void { if (!document.hidden) void panel.load(true); }
const check = window.setInterval(recheck, 10_000);
document.addEventListener("visibilitychange", recheck);
window.addEventListener("pagehide", event => {
  if (event.persisted) panel.clear();
  else {
    window.clearInterval(check);
    panel.unmount();
  }
});
window.addEventListener("pageshow", event => { if (event.persisted) void panel.load(); });

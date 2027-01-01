import type { RoomPageControls } from "@vrata/shared-types";
import { t, type MessageKey, type RuntimeLocale } from "./i18n/i18n.js";
import { mountRoomPageControls, type RoomPageControlsClient } from "./room-page-controls.js";
import { createPageGallery, type PageImage } from "./room-page-gallery.js";
import { mountRoomPageMonitor, type RoomPageMonitorClient } from "./room-page-monitor.js";
import { mountRoomPagePlugins } from "./room-page-plugins.js";
import { mountRoomSceneLibrary, type RoomSceneLibraryClient } from "./room-page-scene-library.js";
import type { RoomPluginAuthorHttpClient } from "./plugins/author-http.js";
import "./room-page-admin.css";

type Visibility = "public" | "authenticated";
type PageSettings = { description: string; visibility: Visibility; showCount: boolean; showNames: boolean; revision: number; images: PageImage[] };
type RoomAdmin = { name: string; capabilities: string[]; page: (PageSettings & { allowedVisibilities: Visibility[] }) | null; roomControls?: RoomPageControls };
export interface RoomPageAdminClient extends RoomPageMonitorClient, RoomPageControlsClient, RoomSceneLibraryClient {
  read(): Promise<RoomAdmin>;
  save(settings: Omit<PageSettings, "revision"> & { expectedRevision: number }): Promise<PageSettings>;
  upload(file: File, expectedRevision: number): Promise<PageSettings>;
  readImage(id: string): Promise<Blob>;
  plugins: RoomPluginAuthorHttpClient;
}

export class RoomPageAdminError extends Error {
  constructor(readonly status: number) { super(`room_page_admin_${status}`); }
}

export function mountRoomPageAdmin(container: HTMLElement, client: RoomPageAdminClient,
  options: { locale: RuntimeLocale; onAccessChange?: (allowed: boolean) => void }) {
  const root = container.ownerDocument.createElement("section");
  root.className = "room-page-admin";
  root.innerHTML = `
    <h1></h1>
    <nav hidden>
      <button type="button" data-label="pageAdmin.card"></button>
      <button type="button" data-label="roomControls.title"></button>
      <button type="button" data-label="roomScenes.title"></button>
      <button type="button" data-label="room.behaviors"></button>
      <button type="button" data-label="pageMonitor.title"></button>
    </nav>
    <form method="post" hidden>
      <fieldset>
        <legend data-label="pageAdmin.card"></legend>
        <label><span data-label="pageAdmin.description"></span><textarea rows="4" maxlength="1000"></textarea></label>
        <label><span data-label="pageAdmin.visibility"></span>
          <select>
            <option value="public" data-label="pageAdmin.public"></option>
            <option value="authenticated" data-label="pageAdmin.authenticated"></option>
          </select>
        </label>
        <p data-label="pageAdmin.privatePolicy" hidden></p>
        <label><input type="checkbox" name="showCount" /> <span data-label="pageAdmin.showCount"></span></label>
        <label><input type="checkbox" name="showNames" /> <span data-label="pageAdmin.showNames"></span></label>
        <section>
          <h2 data-label="about.gallery"></h2>
          <ol class="room-page-gallery"></ol>
          <p data-label="pageAdmin.imageLimits"></p>
          <label><span data-label="pageAdmin.imageFile"></span>
            <input type="file" accept="image/jpeg,image/png,image/webp" />
          </label>
          <button type="button" data-label="pageAdmin.imageUpload" disabled></button>
        </section>
      </fieldset>
      <button class="primary" type="submit" data-label="pageAdmin.save"></button>
    </form>
    <p role="status"></p>
    <button type="button" data-label="pageAdmin.reload"></button>
    <section hidden class="room-page-controls"></section>
    <section hidden class="room-page-scene-library"></section>
    <section hidden class="room-page-plugins"></section>
    <section hidden class="room-page-monitor"></section>`;
  container.replaceChildren(root);
  const find = <E extends Element>(selector: string) => root.querySelector<E>(selector)!;
  const title = find<HTMLHeadingElement>("h1");
  const menu = find<HTMLElement>("nav");
  const cardLink = find<HTMLButtonElement>('nav [data-label="pageAdmin.card"]');
  const controlsLink = find<HTMLButtonElement>('nav [data-label="roomControls.title"]');
  const monitorLink = find<HTMLButtonElement>('nav [data-label="pageMonitor.title"]');
  const sceneLink = find<HTMLButtonElement>('nav [data-label="roomScenes.title"]');
  const pluginLink = find<HTMLButtonElement>('nav [data-label="room.behaviors"]');
  const fields = find<HTMLFieldSetElement>("fieldset");
  const form = find<HTMLFormElement>("form");
  const description = find<HTMLTextAreaElement>("textarea");
  const visibility = find<HTMLSelectElement>("select");
  const publicOption = find<HTMLOptionElement>('option[value="public"]');
  const privatePolicy = find<HTMLParagraphElement>('[data-label="pageAdmin.privatePolicy"]');
  const showCount = find<HTMLInputElement>('[name="showCount"]');
  const showNames = find<HTMLInputElement>('[name="showNames"]');
  const file = find<HTMLInputElement>('input[type="file"]');
  const add = find<HTMLButtonElement>('[data-label="pageAdmin.imageUpload"]');
  const save = find<HTMLButtonElement>('[type="submit"]');
  const reload = find<HTMLButtonElement>('[data-label="pageAdmin.reload"]');
  const status = find<HTMLParagraphElement>('[role="status"]');

  let room: RoomAdmin | null = null;
  let locale = options.locale;
  let message: MessageKey | null = "pageAdmin.loading";
  let busy = false;
  let conflict = false;
  let checking = false;
  let focusReload = false;
  let generation = 0;
  let mounted = true;
  const gallery = createPageGallery(find(".room-page-gallery"), file, id => client.readImage(id), () => locale);
  const monitorRoot = find<HTMLElement>(".room-page-monitor");
  const controlsRoot = find<HTMLElement>(".room-page-controls");
  const sceneRoot = find<HTMLElement>(".room-page-scene-library");
  const pluginRoot = find<HTMLElement>(".room-page-plugins");
  const controls = mountRoomPageControls(controlsRoot, client, () => locale, () => load(true, true),
    error => error instanceof RoomPageAdminError ? error.status : null);
  const monitor = mountRoomPageMonitor(monitorRoot, client, () => locale, error => {
    if (error instanceof RoomPageAdminError && (error.status === 401 || error.status === 404)) {
      protectedAccessDenied();
    }
  });
  const plugins = mountRoomPagePlugins(pluginRoot, client.plugins, {
    onAccessDenied: protectedAccessDenied,
    changed: () => { void monitor.load(); }
  });
  const scenes = mountRoomSceneLibrary(sceneRoot, client, () => locale, protectedAccessDenied, plugins.refresh);

  function editablePage(admin: RoomAdmin | null) {
    return admin?.capabilities.includes("page:write") ? admin.page : null;
  }

  function render(): void {
    const page = editablePage(room);
    title.textContent = room?.name ?? t("about.admin", {}, locale);
    form.hidden = cardLink.hidden = !page;
    monitorLink.hidden = !room?.capabilities.includes("monitor:read");
    controlsLink.hidden = !room?.roomControls;
    sceneLink.hidden = !room;
    pluginLink.hidden = !room?.capabilities.includes("plugins:write");
    menu.hidden = cardLink.hidden && monitorLink.hidden && controlsLink.hidden && sceneLink.hidden && pluginLink.hidden;
    fields.disabled = reload.disabled = busy;
    save.disabled = busy || conflict;
    add.disabled = busy || conflict || !file.files?.length;
    visibility.disabled = publicOption.disabled = !page?.allowedVisibilities.includes("public");
    privatePolicy.hidden = !visibility.disabled;
    status.textContent = message ? t(message, {}, locale) : "";
    if (focusReload && !busy) {
      reload.focus();
      focusReload = false;
    }
  }

  function setRoom(admin: RoomAdmin | null): void {
    room = admin;
    conflict = false;
    const page = editablePage(admin);
    description.value = page?.description ?? "";
    visibility.value = page?.visibility ?? "authenticated";
    showCount.checked = page?.showCount ?? false;
    showNames.checked = page?.showNames ?? false;
    file.value = "";
    gallery.setImages(page?.images ?? []);
    controls.setView(admin?.roomControls ?? null);
    scenes.setAccess(Boolean(admin));
    plugins.setAccess(Boolean(admin?.capabilities.includes("plugins:write")));
    setMonitorAccess();
  }

  function setMonitorAccess(): void {
    monitor.setAccess(Boolean(room?.capabilities.includes("monitor:read")), Boolean(room?.capabilities.includes("read-keys:write")));
  }

  function accessDenied(): void {
    const lost = Boolean(room);
    const active = root.ownerDocument.activeElement;
    focusReload = lost && (form.contains(active) || monitorRoot.contains(active) || controlsRoot.contains(active)
      || sceneRoot.contains(active) || pluginRoot.contains(active));
    setRoom(null);
    message = lost ? "pageAdmin.accessLost" : "pageAdmin.denied";
    options.onAccessChange?.(false);
  }

  function protectedAccessDenied(): void {
    generation++;
    busy = checking = false;
    accessDenied();
    render();
  }

  async function load(silent = false, force = false): Promise<void> {
    if (!mounted || busy || (silent && (!room || checking && !force))) return;
    const attempt = ++generation;
    if (silent) checking = true;
    else {
      busy = true;
      message = "pageAdmin.loading";
      render();
    }
    try {
      const current = await client.read();
      if (attempt !== generation) return;
      options.onAccessChange?.(true);
      if (silent && room && Boolean(editablePage(room)) === Boolean(editablePage(current))) {
        room = { ...room, capabilities: current.capabilities, roomControls: current.roomControls };
        controls.setView(current.roomControls ?? null);
        plugins.setAccess(current.capabilities.includes("plugins:write"));
        plugins.refresh();
        setMonitorAccess();
        void monitor.load();
        return;
      }
      setRoom(current);
      void scenes.load();
      void monitor.load();
      message = editablePage(current) ? null : "pageAdmin.readOnly";
    } catch (error) {
      if (attempt !== generation) return;
      if (error instanceof RoomPageAdminError && (error.status === 401 || error.status === 404)) accessDenied();
      else if (!silent) message = "pageAdmin.loadError";
    } finally {
      if (attempt === generation) {
        checking = false;
        if (!silent) busy = false;
        render();
      }
    }
  }

  async function submit(upload?: File): Promise<void> {
    const page = editablePage(room);
    if (!room || !page || busy || conflict) return;
    const attempt = ++generation;
    const draft = { description: description.value, visibility: visibility.value as Visibility,
      showCount: showCount.checked, showNames: showNames.checked, expectedRevision: page.revision, images: gallery.draft() };
    busy = true;
    checking = false;
    message = "pageAdmin.saving";
    render();
    try {
      const settings = await (upload ? client.upload(upload, page.revision) : client.save(draft));
      if (attempt !== generation) return;
      if (upload) {
        room = { ...room, page: { ...page, ...settings } };
        gallery.append(settings.images.filter(image => !page.images.some(previous => previous.id === image.id)));
        file.value = "";
      } else {
        setRoom({ ...room, page: { ...page, ...settings } });
      }
      message = upload ? "pageAdmin.imageAdded" : "pageAdmin.saved";
      void monitor.load();
    } catch (error) {
      if (attempt !== generation) return;
      const code = error instanceof RoomPageAdminError ? error.status : null;
      // 401: the page or cabinet session ended during the write; 404: management access is gone.
      if (code === 401 || code === 404) accessDenied();
      else if (code === 409 || code === 403) {
        conflict = true;
        message = code === 409 ? "pageAdmin.conflict" : "pageAdmin.policyChanged";
      } else if (upload && (code === 413 || code === 415 || code === 422)) {
        message = "pageAdmin.imageRejected";
      } else message = "pageAdmin.saveError";
    } finally {
      if (attempt === generation) {
        busy = false;
        render();
      }
    }
  }

  cardLink.addEventListener("click", () => description.focus());
  controlsLink.addEventListener("click", () => controls.heading.focus());
  sceneLink.addEventListener("click", () => scenes.heading.focus());
  pluginLink.addEventListener("click", () => plugins.heading.focus());
  monitorLink.addEventListener("click", () => monitor.heading.focus());
  reload.addEventListener("click", () => void load());
  file.addEventListener("change", render);
  add.addEventListener("click", () => {
    const selected = file.files?.[0];
    if (selected) void submit(selected);
  });
  form.addEventListener("submit", event => { event.preventDefault(); void submit(); });

  function setLocale(next: RuntimeLocale): void {
    locale = next;
    for (const element of Array.from(root.querySelectorAll<HTMLElement>("[data-label]"))) {
      element.textContent = t(element.dataset.label as MessageKey, {}, locale);
    }
    menu.setAttribute("aria-label", t("about.admin", {}, locale));
    gallery.refresh();
    monitor.translate();
    controls.translate();
    scenes.translate();
    render();
  }
  function clear(): void {
    generation++;
    setRoom(null);
    busy = false;
    checking = false;
    focusReload = false;
    message = "pageAdmin.loading";
    render();
  }

  /** Whether the loaded room is delivered by the portal; null before a successful read or after access loss. */
  function managed(): boolean | null {
    return room?.roomControls ? room.roomControls.settings.managed !== null : null;
  }

  setLocale(locale);
  return {
    load, setLocale, clear, managed,
    unmount() {
      clear();
      mounted = false;
      plugins.unmount();
      monitor.unmount();
      scenes.setAccess(false);
      root.remove();
    }
  };
}

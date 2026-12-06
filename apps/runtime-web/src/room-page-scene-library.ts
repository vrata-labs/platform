import { MAX_ROOM_SCENE_ZIP_BYTES, ROOM_SCENE_VERSION_PATTERN, type RoomSceneLibrary, type RoomSceneVersion } from "@vrata/shared-types";

import { t, type MessageKey, type RuntimeLocale } from "./i18n/i18n.js";

export interface RoomSceneLibraryClient {
  readScenes(): Promise<RoomSceneLibrary>;
  uploadScene(file: File, version: string, progress: (fraction: number) => void, signal: AbortSignal): Promise<RoomSceneVersion>;
}

export class RoomSceneError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly issues: string[] = []) { super(code); }
}

export function mountRoomSceneLibrary(root: HTMLElement, client: RoomSceneLibraryClient, locale: () => RuntimeLocale, onDenied: () => void) {
  root.innerHTML = `
    <h2 tabindex="-1" data-label="roomScenes.title"></h2>
    <p data-label="roomScenes.policy" hidden></p>
    <ul></ul>
    <p data-label="roomScenes.empty" hidden></p>
    <form method="post" hidden>
      <fieldset>
        <p data-label="roomScenes.limits"></p>
        <label><span data-label="roomScenes.version"></span> <input type="text" name="version" value="v1" maxlength="64" required /></label>
        <label><span data-label="roomScenes.file"></span> <input type="file" accept=".zip,application/zip,application/x-zip-compressed" required /></label>
        <button type="submit" data-label="roomScenes.upload"></button>
      </fieldset>
    </form>
    <progress max="1" hidden></progress>
    <p role="status"></p>`;
  const find = <E extends Element>(selector: string) => root.querySelector<E>(selector)!;
  const heading = find<HTMLHeadingElement>("h2");
  const form = find<HTMLFormElement>("form");
  const fields = find<HTMLFieldSetElement>("fieldset");
  const version = find<HTMLInputElement>('input[name="version"]');
  const file = find<HTMLInputElement>('input[type="file"]');
  const progress = find<HTMLProgressElement>("progress");
  const upload = find<HTMLButtonElement>("button");
  const list = find<HTMLUListElement>("ul");
  const empty = find<HTMLElement>('[data-label="roomScenes.empty"]');
  const policy = find<HTMLElement>('[data-label="roomScenes.policy"]');
  const status = find<HTMLElement>('[role="status"]');
  let library: RoomSceneLibrary | null = null;
  let notice: MessageKey | null = null;
  let codes: string[] = [];
  let active: AbortController | null = null;
  let generation = 0;
  let loading = false;

  function render(): void {
    form.hidden = !library?.uploadAllowed;
    policy.hidden = library?.uploadAllowed !== false;
    empty.hidden = library?.items.length !== 0;
    fields.disabled = active !== null;
    upload.disabled = loading || !file.files?.length || !ROOM_SCENE_VERSION_PATTERN.test(version.value);
    progress.hidden = active === null;
    progress.setAttribute("aria-label", t("roomScenes.progress", {}, locale()));
    status.textContent = notice ? t(notice, {}, locale()) + (codes.length ? ` (${codes.join(", ")})` : "") : "";
  }

  function renderList(): void {
    const format = new Intl.NumberFormat(locale(), { style: "unit", unit: "byte" });
    list.replaceChildren(...(library?.items ?? []).map(item => {
      const row = root.ownerDocument.createElement("li");
      const checksum = root.ownerDocument.createElement("code");
      checksum.textContent = item.archiveSha256;
      const state = t(item.status === "validated" ? "roomScenes.validated" : "roomScenes.pending", {}, locale());
      const warnings = item.warnings.length ? ` (${item.warnings.join(", ")})` : "";
      row.append(`${item.version} — ${state}${warnings}, ${format.format(item.sizeBytes)}`, root.ownerDocument.createElement("br"), checksum);
      return row;
    }));
    render();
  }

  function failed(error: unknown, fallback: MessageKey): void {
    const status = error instanceof RoomSceneError ? error.status : null;
    if (status === 401 || status === 404) return onDenied();
    if (status === 413) notice = "roomScenes.tooLarge";
    else if (status === 415 || status === 422) notice = "roomScenes.invalid";
    else if (error instanceof RoomSceneError && error.code === "room_scene_library_full") notice = "roomScenes.full";
    else if (status === 409) notice = "roomScenes.conflict";
    else if (status === 403) notice = "roomScenes.policy";
    else notice = fallback;
    codes = error instanceof RoomSceneError ? error.issues : [];
  }

  async function load(): Promise<void> {
    if (root.hidden || loading || active) return;
    const attempt = ++generation;
    loading = true;
    notice = "roomScenes.loading";
    codes = [];
    render();
    try {
      const result = await client.readScenes();
      if (attempt !== generation) return;
      library = result;
      notice = null;
    } catch (error) {
      if (attempt === generation) failed(error, "roomScenes.loadError");
    } finally {
      if (attempt === generation) {
        loading = false;
        renderList();
      }
    }
  }

  async function send(): Promise<void> {
    const selected = file.files?.[0];
    if (active || loading || !library?.uploadAllowed || !selected || !ROOM_SCENE_VERSION_PATTERN.test(version.value)) return;
    codes = [];
    if (!selected.name.toLowerCase().endsWith(".zip") || !selected.size || selected.size > MAX_ROOM_SCENE_ZIP_BYTES) {
      notice = selected.size > MAX_ROOM_SCENE_ZIP_BYTES ? "roomScenes.tooLarge" : "roomScenes.invalid";
      render();
      return;
    }
    const controller = active = new AbortController();
    notice = "roomScenes.uploading";
    progress.value = 0;
    render();
    try {
      const item = await client.uploadScene(selected, version.value, fraction => {
        if (active !== controller) return;
        if (fraction < 1) progress.value = fraction;
        else {
          progress.removeAttribute("value");
          notice = "roomScenes.validating";
          render();
        }
      }, controller.signal);
      if (active !== controller) return;
      if (!library.items.some(existing => existing.version === item.version)) library.items.unshift(item);
      notice = item.status === "pending-approval" ? "roomScenes.pending" : "roomScenes.saved";
      file.value = "";
    } catch (error) {
      if (active === controller) failed(error, "roomScenes.uploadError");
    } finally {
      if (active === controller) {
        active = null;
        renderList();
      }
    }
  }

  form.addEventListener("submit", event => { event.preventDefault(); void send(); });
  version.addEventListener("input", render);
  file.addEventListener("change", render);
  return {
    heading, load, translate: renderList,
    setAccess(allowed: boolean) {
      if (allowed === !root.hidden) return;
      root.hidden = !allowed;
      if (allowed) return;
      generation++;
      active?.abort();
      active = null;
      loading = false;
      library = null;
      notice = null;
      codes = [];
      form.reset();
      renderList();
    }
  };
}

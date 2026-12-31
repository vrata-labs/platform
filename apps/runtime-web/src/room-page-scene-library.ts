import {
  MAX_ROOM_SCENE_ZIP_BYTES, ROOM_SCENE_VERSION_PATTERN, type ChangeRoomScene,
  type RoomSceneBinding, type RoomSceneBindingTarget, type RoomSceneLibrary, type RoomSceneVersion
} from "@vrata/shared-types";

import { t, type MessageKey, type RuntimeLocale } from "./i18n/i18n.js";

export interface RoomSceneLibraryClient {
  readScenes(): Promise<RoomSceneLibrary>;
  deleteScene(archiveSha256: string, expectedRevision: string): Promise<void>;
  bindScene(change: ChangeRoomScene): Promise<RoomSceneBinding>;
  uploadScene(file: File, version: string, progress: (fraction: number) => void, signal: AbortSignal): Promise<RoomSceneVersion>;
}

export class RoomSceneError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly issues: string[] = []) { super(code); }
}

export function mountRoomSceneLibrary(root: HTMLElement, client: RoomSceneLibraryClient, locale: () => RuntimeLocale,
  onDenied: () => void, onSceneChanged: () => void) {
  root.innerHTML = `
    <h2 tabindex="-1" data-label="roomScenes.title"></h2>
    <p data-label="roomScenes.policy" hidden></p>
    <p class="room-scene-active"></p>
    <p class="room-scene-restriction" hidden></p>
    <div class="room-scene-select" hidden>
      <label><span data-label="roomScenes.select"></span> <select></select></label>
      <button type="button" class="room-scene-apply" data-label="roomScenes.apply"></button>
    </div>
    <button type="button" class="room-scene-refresh" data-label="roomScenes.refresh"></button>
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
  const upload = find<HTMLButtonElement>('button[type="submit"]');
  const list = find<HTMLUListElement>("ul");
  const currentLabel = find<HTMLElement>(".room-scene-active");
  const restriction = find<HTMLElement>(".room-scene-restriction");
  const chooser = find<HTMLElement>(".room-scene-select");
  const select = find<HTMLSelectElement>("select");
  const bind = find<HTMLButtonElement>(".room-scene-apply");
  const refresh = find<HTMLButtonElement>(".room-scene-refresh");
  const empty = find<HTMLElement>('[data-label="roomScenes.empty"]');
  const policy = find<HTMLElement>('[data-label="roomScenes.policy"]');
  const status = find<HTMLElement>('[role="status"]');
  let library: RoomSceneLibrary | null = null;
  let notice: MessageKey | null = null;
  let codes: string[] = [];
  let active: AbortController | null = null;
  let generation = 0;
  let loading = false;
  let binding = false;
  let staleBinding = false;

  function render(): void {
    form.hidden = !library?.uploadAllowed;
    policy.hidden = library?.uploadAllowed !== false;
    const current = library?.binding.active;
    const currentName = current?.source === "library"
      ? library?.items.find(item => item.archiveSha256 === current.archiveSha256)?.version ?? current.archiveSha256
      : current?.source === "catalog" ? `${current.bundleId} / ${current.version}`
      : t(current ? "roomScenes.legacy" : "roomScenes.none", {}, locale());
    currentLabel.hidden = !library;
    currentLabel.textContent = t("roomScenes.active", { version: currentName }, locale());
    const reason = library?.binding.restriction;
    restriction.hidden = !reason;
    restriction.textContent = reason ? t(reason === "reference-template" ? "roomScenes.reference"
      : reason === "managed" ? "roomScenes.managed" : "roomScenes.unavailable", {}, locale()) : "";
    chooser.hidden = !library || !!reason || select.options.length <= 1;
    select.disabled = binding || loading || staleBinding;
    bind.disabled = select.disabled || !select.value || active !== null;
    refresh.disabled = loading || binding || active !== null;
    list.querySelectorAll<HTMLButtonElement>("button").forEach(button => { button.disabled = refresh.disabled || staleBinding; });
    empty.hidden = library?.items.length !== 0;
    fields.disabled = active !== null || binding;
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
      const state = t(sceneStatusLabels[item.status], {}, locale());
      const warnings = item.warnings.length ? ` (${item.warnings.join(", ")})` : "";
      row.append(`${item.version} — ${state}${warnings}, ${format.format(item.sizeBytes)}`, root.ownerDocument.createElement("br"), checksum);
      const selected = library?.binding.active;
      if (library?.canDeleteUnused && item.archiveSha256 !== library.binding.originalArchiveSha256
        && !(selected?.source === "library" && selected.archiveSha256 === item.archiveSha256)) {
        const remove = root.ownerDocument.createElement("button");
        remove.type = "button";
        remove.textContent = t("roomScenes.deleteVersion", { version: item.version }, locale());
        remove.addEventListener("click", () => void removeVersion(item));
        row.append(" ", remove);
      }
      return row;
    }));
    const previous = select.value;
    const option = (label: string, value: string) => {
      const element = root.ownerDocument.createElement("option");
      element.textContent = label;
      element.value = value;
      return element;
    };
    const activeVersion = JSON.stringify(library?.binding.active);
    const candidate = (label: string, value: RoomSceneBindingTarget) => option(label, JSON.stringify(value));
    select.replaceChildren(option(t("roomScenes.selectPrompt", {}, locale()), ""),
      ...(library?.items.filter(item => item.status === "validated" || item.status === "approved").map(item =>
        candidate(t("roomScenes.roomVersion", { version: item.version }, locale()), { source: "library", archiveSha256: item.archiveSha256 })) ?? []),
      ...(library?.catalog.map(item => candidate(`${item.bundleId} / ${item.version}`, item)) ?? []),
      ...(library?.binding.canRestoreOriginal ? [candidate(t("roomScenes.original", {}, locale()), { source: "original" })] : []));
    const options = Array.from(select.options);
    for (const entry of options) if (entry.value === activeVersion) entry.disabled = true;
    const keep = options.some(entry => entry.value === previous && !entry.disabled);
    select.value = keep ? previous : "";
    render();
  }

  function failed(error: unknown, fallback: MessageKey): void {
    const status = error instanceof RoomSceneError ? error.status : null;
    if (status === 401 || status === 404) return onDenied();
    if (error instanceof RoomSceneError && error.code === "room_scene_approval_required") notice = "roomScenes.approvalRequired";
    else if (status === 413) notice = "roomScenes.tooLarge";
    else if (status === 415 || status === 422) notice = "roomScenes.invalid";
    else if (error instanceof RoomSceneError && error.code === "room_scene_library_full") notice = "roomScenes.full";
    else if (status === 409) notice = "roomScenes.conflict";
    else if (status === 403) notice = "roomScenes.policy";
    else notice = fallback;
    codes = error instanceof RoomSceneError ? error.issues : [];
  }

  async function load(): Promise<void> {
    if (root.hidden || loading || active || binding) return;
    const attempt = ++generation;
    loading = true;
    notice = "roomScenes.loading";
    codes = [];
    render();
    try {
      const result = await client.readScenes();
      if (attempt !== generation) return;
      library = result;
      staleBinding = false;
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
    if (active || binding || loading || !library?.uploadAllowed || !selected || !ROOM_SCENE_VERSION_PATTERN.test(version.value)) return;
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
      const index = library.items.findIndex(existing => existing.version === item.version);
      if (index < 0) library.items.unshift(item);
      else library.items[index] = item;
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

  async function apply(): Promise<void> {
    if (!library || bind.disabled) return;
    const attempt = generation;
    binding = true;
    notice = "roomScenes.applying";
    codes = [];
    render();
    try {
      const updated = await client.bindScene({
        expectedRevision: library.binding.revision, expectedActive: library.binding.active,
        target: JSON.parse(select.value) as RoomSceneBindingTarget
      });
      if (attempt !== generation) return;
      library.binding = updated;
      if (updated.active?.source === "library") {
        const hash = updated.active.archiveSha256;
        for (const item of library.items) {
          if (item.status === "approved" && item.archiveSha256 === hash) item.status = "connected";
          else if (item.status === "connected" && item.archiveSha256 !== hash) item.status = "pending-approval";
        }
      }
      notice = "roomScenes.applied";
      onSceneChanged();
    } catch (error) {
      if (attempt !== generation) return;
      if (error instanceof RoomSceneError && error.status === 409) {
        staleBinding = true;
        notice = "roomScenes.bindingConflict";
      } else {
        if (error instanceof RoomSceneError && error.code === "room_scene_approval_required") staleBinding = true;
        failed(error, "roomScenes.bindingError");
      }
    } finally {
      if (attempt === generation) {
        binding = false;
        renderList();
      }
    }
  }

  async function removeVersion(item: RoomSceneVersion): Promise<void> {
    if (!library || refresh.disabled || staleBinding
      || !root.ownerDocument.defaultView?.confirm(t("roomScenes.confirmDelete", { version: item.version }, locale()))) return;
    const attempt = generation;
    binding = true;
    notice = null;
    codes = [];
    render();
    try {
      await client.deleteScene(item.archiveSha256, library.binding.revision);
      const latest = await client.readScenes();
      if (attempt !== generation) return;
      library = latest;
      notice = "roomScenes.deleted";
    } catch (error) {
      if (attempt !== generation) return;
      staleBinding = true;
      if (error instanceof RoomSceneError && error.status === 409) notice = "roomScenes.bindingConflict";
      else failed(error, "roomScenes.deleteError");
    } finally {
      if (attempt === generation) {
        binding = false;
        renderList();
      }
    }
  }

  form.addEventListener("submit", event => { event.preventDefault(); void send(); });
  select.addEventListener("change", render);
  bind.addEventListener("click", () => void apply());
  refresh.addEventListener("click", () => void load());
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
      binding = false;
      staleBinding = false;
      library = null;
      notice = null;
      codes = [];
      form.reset();
      renderList();
    }
  };
}

const sceneStatusLabels: Record<RoomSceneVersion["status"], MessageKey> = {
  validated: "roomScenes.validated",
  "pending-approval": "roomScenes.pending",
  approved: "roomScenes.approved",
  connected: "roomScenes.connected"
};

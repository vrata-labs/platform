import { ROOM_READ_SCOPES, type IssuedRoomReadKey, type RoomMonitor, type RoomReadKey, type RoomReadScope } from "@vrata/shared-types";

import { t, type MessageKey, type RuntimeLocale } from "./i18n/i18n.js";

export interface RoomPageMonitorClient {
  readMonitor(): Promise<RoomMonitor>;
  listReadKeys(): Promise<{ items: RoomReadKey[] }>;
  issueReadKey(scopes: RoomReadScope[], expiresInSeconds: number): Promise<IssuedRoomReadKey>;
  revokeReadKey(id: string): Promise<void>;
}

export function mountRoomPageMonitor(root: HTMLElement, client: RoomPageMonitorClient, locale: () => RuntimeLocale,
  onMonitorError: (error: unknown) => void) {
  root.innerHTML = `
    <h2 tabindex="-1" data-monitor-label="pageMonitor.title"></h2>
    <dl></dl>
    <p role="status" data-monitor-status></p>
    <button type="button" data-monitor-label="pageMonitor.refresh"></button>
    <section hidden data-read-keys>
      <h3 data-monitor-label="pageMonitor.keys"></h3>
      <p data-monitor-label="pageMonitor.keyPolicy"></p>
      <ul></ul>
      <form method="post">
        <fieldset>
          <legend data-monitor-label="pageMonitor.scopes"></legend>
          ${ROOM_READ_SCOPES.map(scope => `<label><input type="checkbox" value="${scope}" /> <span>${scope}</span></label>`).join("")}
          <label><span data-monitor-label="pageMonitor.days"></span> <input type="number" min="1" max="30" value="7" required /></label>
          <button type="submit" data-monitor-label="pageMonitor.issue"></button>
        </fieldset>
      </form>
      <p role="status" data-key-status></p>
      <div hidden data-issued-key>
        <label><span data-monitor-label="pageMonitor.secret"></span>
          <input type="text" readonly autocomplete="off" spellcheck="false" />
        </label>
        <button type="button" data-monitor-label="pageMonitor.dismiss"></button>
      </div>
    </section>`;
  const find = <E extends Element>(selector: string) => root.querySelector<E>(selector)!;
  const heading = find<HTMLHeadingElement>("h2");
  const entries = find<HTMLDListElement>("dl");
  const monitorStatus = find<HTMLElement>("[data-monitor-status]");
  const refresh = find<HTMLButtonElement>('[data-monitor-label="pageMonitor.refresh"]');
  const keysPanel = find<HTMLElement>("[data-read-keys]");
  const keyList = find<HTMLUListElement>("ul");
  const keyStatus = find<HTMLElement>("[data-key-status]");
  const issueForm = find<HTMLFormElement>("form");
  const fields = find<HTMLFieldSetElement>("fieldset");
  const days = find<HTMLInputElement>('input[type="number"]');
  const issued = find<HTMLElement>("[data-issued-key]");
  const secret = find<HTMLInputElement>('input[readonly]');
  const dismiss = find<HTMLButtonElement>('[data-monitor-label="pageMonitor.dismiss"]');

  let canMonitor = false;
  let canManageKeys = false;
  let monitorGeneration = 0;
  let keyGeneration = 0;
  let reading = false;
  let keysBusy = false;
  let snapshot: RoomMonitor | null = null;
  let snapshotRequestedAt = 0;
  let freshnessTimer: ReturnType<typeof setTimeout> | undefined;
  let keys: RoomReadKey[] = [];
  let monitorMessage: MessageKey | null = null;
  let keysMessage: MessageKey | null = null;

  const text = (key: MessageKey, params: Record<string, string | number> = {}) => t(key, params, locale());
  const time = (value: string) => new Date(value).toLocaleString(locale());
  function expiresIn(observation: { measuredAt: string; freshForMs: number }): number {
    return Date.parse(observation.measuredAt) + observation.freshForMs - Date.parse(snapshot!.checkedAt)
      - (Date.now() - snapshotRequestedAt);
  }
  function scheduleFreshness(): void {
    clearTimeout(freshnessTimer);
    if (!snapshot) return;
    const samples = [snapshot.presence, ...Object.values(snapshot.dependencies ?? {})];
    const nextExpiry = Math.min(...samples.flatMap(sample => "measuredAt" in sample && expiresIn(sample) > 0 ? [expiresIn(sample)] : []));
    if (Number.isFinite(nextExpiry)) freshnessTimer = setTimeout(() => { render(); scheduleFreshness(); }, Math.ceil(nextExpiry));
  }
  function render(): void {
    root.hidden = !canMonitor;
    keysPanel.hidden = !canManageKeys;
    refresh.disabled = reading;
    fields.disabled = keysBusy;
    monitorStatus.textContent = monitorMessage ? text(monitorMessage) : "";
    keyStatus.textContent = keysMessage ? text(keysMessage) : "";
    entries.replaceChildren();
    if (!snapshot) return;
    const add = (label: MessageKey, value: string) => {
      const term = root.ownerDocument.createElement("dt");
      const detail = root.ownerDocument.createElement("dd");
      term.textContent = text(label);
      detail.textContent = value;
      entries.append(term, detail);
    };
    const missing = text("pageMonitor.unknown");
    const { presence, lastChange } = snapshot;
    add("pageMonitor.checked", time(snapshot.checkedAt));
    add("pageMonitor.admission", text(`about.${snapshot.admission.status}`));
    for (const name of ["roomState", "media"] as const) {
      const sample = snapshot.dependencies?.[name];
      add(`pageMonitor.${name}`, sample?.state === "disabled" ? text("pageMonitor.disabled")
        : sample && "measuredAt" in sample && expiresIn(sample) > 0
          ? `${text(`pageMonitor.${sample.state}`)} · ${time(sample.measuredAt)}` : missing);
    }
    add("pageMonitor.scene", snapshot.configuration.sceneVersion ?? missing);
    add("pageMonitor.plugins", snapshot.configuration.enabledPluginCount?.toString() ?? missing);
    add("pageMonitor.presence", presence.state === "fresh" && expiresIn(presence) > 0
      ? text("pageMonitor.count", { count: presence.count, at: time(presence.measuredAt) })
      : text("about.presenceUnknown"));
    add("pageMonitor.lastChange", lastChange
      ? `${text(`pageMonitor.${lastChange.operation}`)}: ${text(`pageMonitor.${lastChange.result}`)} · ${time(lastChange.at)}`
      : missing);
  }

  function renderKeys(): void {
    keyList.replaceChildren(...keys.map(key => {
      const item = root.ownerDocument.createElement("li");
      const label = root.ownerDocument.createElement("span");
      label.textContent = `${key.scopes.join(", ")} · ${time(key.expiresAt)} `;
      const button = root.ownerDocument.createElement("button");
      button.type = "button";
      button.disabled = keysBusy;
      button.textContent = text("pageMonitor.revoke");
      button.setAttribute("aria-label", text("pageMonitor.revokeKey", { id: key.id }));
      button.addEventListener("click", () => {
        if (root.ownerDocument.defaultView?.confirm(text("pageMonitor.confirmRevoke"))) {
          void changeKeys(() => client.revokeReadKey(key.id));
        }
      });
      item.append(label, button);
      return item;
    }));
  }

  async function load(): Promise<void> {
    if (!canMonitor || reading) return;
    const attempt = monitorGeneration;
    const started = Date.now();
    reading = true;
    render();
    try {
      const current = await client.readMonitor();
      if (attempt !== monitorGeneration) return;
      snapshot = current;
      snapshotRequestedAt = started;
      monitorMessage = null;
      scheduleFreshness();
    } catch (error) {
      if (attempt !== monitorGeneration) return;
      snapshot = null;
      monitorMessage = "pageMonitor.loadError";
      onMonitorError(error);
    } finally {
      if (attempt === monitorGeneration) {
        reading = false;
        render();
      }
    }
  }

  function clearSecret(): void {
    secret.value = "";
    issued.hidden = true;
  }

  async function changeKeys(change?: () => Promise<void>): Promise<void> {
    if (!canManageKeys || keysBusy) return;
    const attempt = keyGeneration;
    keysBusy = true;
    keysMessage = null;
    render();
    renderKeys();
    try {
      await change?.();
      if (attempt !== keyGeneration) return;
      const current = await client.listReadKeys();
      if (attempt === keyGeneration) keys = current.items;
    } catch {
      if (attempt === keyGeneration) keysMessage = "pageMonitor.keyError";
    } finally {
      if (attempt === keyGeneration) {
        keysBusy = false;
        renderKeys();
        render();
      }
    }
  }

  refresh.addEventListener("click", () => { void load(); void changeKeys(); });
  dismiss.addEventListener("click", clearSecret);
  issueForm.addEventListener("submit", event => {
    event.preventDefault();
    const scopes = Array.from(issueForm.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked'),
      input => input.value as RoomReadScope);
    if (!scopes.length) {
      keysMessage = "pageMonitor.pickScope";
      render();
      return;
    }
    const attempt = keyGeneration;
    clearSecret();
    void changeKeys(async () => {
      const key = await client.issueReadKey(scopes, days.valueAsNumber * 86_400);
      if (attempt !== keyGeneration) return;
      secret.value = key.token;
      issued.hidden = false;
      secret.select();
    });
  });

  return {
    heading, load,
    setAccess(monitor: boolean, manageKeys: boolean) {
      if (canManageKeys && !manageKeys) {
        keyGeneration++;
        keysBusy = false;
        keys = [];
        keysMessage = null;
        clearSecret();
        issueForm.reset();
        renderKeys();
      }
      const loadKeys = !canManageKeys && manageKeys;
      if (canMonitor && !monitor) {
        monitorGeneration++;
        reading = false;
        snapshot = null;
        monitorMessage = null;
        clearTimeout(freshnessTimer);
      }
      canMonitor = monitor;
      canManageKeys = manageKeys;
      render();
      if (loadKeys) void changeKeys();
    },
    translate() {
      root.querySelectorAll<HTMLElement>("[data-monitor-label]").forEach(element => {
        element.textContent = text(element.dataset.monitorLabel as MessageKey);
      });
      renderKeys();
      render();
    },
    unmount() {
      monitorGeneration++;
      keyGeneration++;
      reading = keysBusy = false;
      clearTimeout(freshnessTimer);
      clearSecret();
      root.replaceChildren();
    }
  };
}

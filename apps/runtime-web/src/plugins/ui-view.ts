import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import type { UiAction, UiControl } from "./ui-protocol.js";

type Field = HTMLButtonElement | HTMLSelectElement | HTMLInputElement;
interface Row {
  node: HTMLElement; field?: Field; spec: UiControl;
  editState?: "editing" | "deferred";
  admitEdit?: () => boolean;
  pendingToken?: string;
}

function canReuseRow(a: UiControl, b: UiControl): boolean {
  if (a.name !== b.name || a.label !== b.label || a.kind !== b.kind) return false;
  if ("input" in a && (!("input" in b) || a.input !== b.input)) return false;
  if (a.kind === "number" && b.kind === "number") return a.min === b.min && a.max === b.max;
  if (a.kind === "select" && b.kind === "select") return a.options.length === b.options.length
    && a.options.every((option, index) => option === b.options[index]);
  if ("value" in a && (!("value" in b) || a.value !== b.value)) return false;
  return true;
}

/** One private set of nodes per launch. Guest names never become DOM ids, selectors or markup. */
export function createPluginUiView(root: HTMLElement, title: string, signal: AbortSignal, send: (action: UiAction) => Promise<boolean>) {
  const document = root.ownerDocument;
  const charts = new Map<string, HTMLCanvasElement>();
  const sources: HTMLElement[] = [];
  const panels = new Map<string, { node: HTMLFieldSetElement; rows: Map<string, Row> }>();
  let active = false;
  let buttonsPaused = false;
  // Preserve focus for ui.focus while the controller waits for the Worker.
  function updateButton(field: Field) {
    if (buttonsPaused) field.setAttribute("aria-disabled", "true");
    else field.removeAttribute("aria-disabled");
    field.style.cursor = buttonsPaused ? "wait" : "";
    field.style.opacity = buttonsPaused ? "0.6" : "";
  }
  let beginEdit: (() => () => boolean) | undefined;
  let gesture: { token: string; panel: string; source: Field; time: number } | undefined;
  signal.addEventListener("abort", () => {
    gesture = undefined;
    for (const panel of panels.values()) panel.node.remove();
    panels.clear();
    for (const chart of charts.values()) chart.remove();
    charts.clear();
    for (const source of sources) source.remove();
  }, { once: true });

  function makeRow(panel: string, spec: UiControl): Row {
    const node = document.createElement("div");
    if (spec.kind === "text" || spec.kind === "metric") {
      node.textContent = spec.kind === "text" ? spec.label : `${spec.label}: ${spec.value}`;
      return { node, spec };
    }
    let field: Field;
    if (spec.kind === "button") {
      const button = document.createElement("button");
      button.type = "button"; button.textContent = spec.label;
      if (buttonsPaused) updateButton(button);
      field = button; node.append(button);
    } else {
      const label = document.createElement("label");
      label.textContent = spec.label;
      if (spec.kind === "select") {
        const select = document.createElement("select");
        for (const value of spec.options) {
          const option = document.createElement("option");
          option.value = value; option.textContent = value; select.append(option);
        }
        field = select;
      } else {
        const input = document.createElement("input");
        input.type = "number"; input.step = "any"; input.required = true;
        input.min = String(spec.min); input.max = String(spec.max);
        field = input;
      }
      field.value = String(spec.value);
      label.append(field); node.append(label);
    }
    const row: Row = { node, field, spec };
    if (spec.kind === "number") field.addEventListener("input", () => {
      if (!row.editState) row.admitEdit = beginEdit?.();
      row.editState ??= "editing";
      // A late focus change would commit this new edit on blur.
      if (gesture?.source === field) gesture = undefined;
    });
    field.addEventListener(spec.kind === "button" ? "click" : "change", async event => {
      const current = panels.get(panel);
      if (!event.isTrusted || event.target !== field || signal.aborted || current?.rows.get(spec.name) !== row) return;
      const admitEdit = row.admitEdit;
      row.admitEdit = undefined;
      row.editState = undefined;
      const restore = () => {
        if (!("value" in row.spec)) return;
        // A draft delays rollback until blur; only a new change supersedes it.
        if (row.editState) row.editState = "deferred";
        else field.value = String(row.spec.value);
      };
      if (!active || document.hidden || !field.isConnected || !field.getClientRects().length
        || !current.node.contains(field)) return restore();
      let value: UiAction["value"] = null;
      if (spec.kind === "select") {
        if (!spec.options.includes(field.value)) return restore();
        value = field.value;
      } else if (spec.kind === "number") {
        value = (field as HTMLInputElement).valueAsNumber;
        if (!Number.isFinite(value) || value < spec.min || value > spec.max) return restore();
      }
      if (admitEdit && !admitEdit()) return restore();
      const token = crypto.randomUUID();
      const action: UiAction = { sdkApiVersion: 2, type: "ui.action", panel, name: spec.name, input: spec.input, value, token };
      // The controller reports stale snapshots before rejecting paused input.
      // Keep the original gesture and its focus permission intact.
      if (spec.kind === "button" && buttonsPaused) {
        await send(action);
        return;
      }
      gesture = { token, panel, source: field, time: event.timeStamp };
      row.pendingToken = token;
      try {
        const delivered = await send(action);
        if (!delivered && row.pendingToken === token) restore();
      } finally {
        if (row.pendingToken === token) row.pendingToken = undefined;
      }
    });
    field.addEventListener("blur", () => {
      // Returning to the last committed number can blur without another change.
      if (row.editState === "deferred" && row.spec.kind === "number") field.value = String(row.spec.value);
      row.admitEdit = undefined;
      row.editState = undefined;
      if (gesture?.source === field) gesture = undefined;
    });
    return row;
  }

  return {
    setButtonsPaused(paused: boolean) {
      buttonsPaused = paused;
      for (const panel of panels.values()) {
        for (const row of panel.rows.values()) {
          if (row.spec.kind === "button" && row.field) updateButton(row.field);
        }
      }
    },
    publicSource(name: string, url: string) {
      const label = document.createElement("label"), box = document.createElement("input");
      const status = document.createElement("span");
      label.className = "attributions-panel";
      box.type = "checkbox"; box.checked = false; box.autocomplete = "off";
      label.append(box, ` Разрешить передачу моего IP-адреса источнику ${url} для плагина «${title}» (${name}). `, status);
      root.prepend(label);
      sources.push(label);
      return {
        onConsent(change: (enabled: boolean) => void) {
          box.addEventListener("change", event => {
            if (!event.isTrusted || signal.aborted) return;
            status.textContent = box.checked ? "Загрузка…" : "Чтение остановлено. Данные устарели.";
            change(box.checked);
          }, { signal });
        },
        update(stale: boolean) {
          if (box.checked) status.textContent = stale ? "Данные устарели" : "Данные получены";
        }
      };
    },
    series(name: string, points: number[]) {
      if (signal.aborted) return;
      let chart = charts.get(name);
      if (!points.length) { chart?.remove(); charts.delete(name); return; }
      if (!chart) {
        chart = document.createElement("canvas");
        chart.className = "attributions-panel";
        chart.setAttribute("role", "img");
        root.append(chart);
        charts.set(name, chart);
      }
      const ctx = chart.getContext("2d");
      if (!ctx) throw new Error("canvas-unavailable");
      const min = Math.min(...points), max = Math.max(...points), { width, height } = chart;
      chart.setAttribute("aria-label", `${title}: ${name}, точек: ${points.length}, минимум: ${min}, максимум: ${max}, последнее: ${points.at(-1)}`);
      ctx.fillStyle = "#102235"; ctx.fillRect(0, 0, width, height);
      ctx.strokeStyle = ctx.fillStyle = "#6bedd9"; ctx.lineWidth = 2;
      ctx.beginPath();
      points.forEach((value, i) => {
        const x = points.length === 1 ? width / 2 : 4 + (width - 8) * i / (points.length - 1);
        const y = min === max ? height / 2 : 4 + (height - 8) * (max - value) / (max - min);
        ctx.lineTo(x, y);
        if (i === points.length - 1) ctx.fillRect(x - 2, y - 2, 4, 4);
      });
      ctx.stroke();
    },
    activate(capture?: () => () => boolean) {
      beginEdit = capture;
      active = true;
      for (const panel of panels.values()) panel.node.disabled = false;
    },
    set(panel: string, controls: UiControl[], actionToken?: string) {
      if (signal.aborted) return;
      let current = panels.get(panel);
      if (gesture?.panel === panel) gesture = undefined;
      if (!controls.length) { panels.delete(panel); current?.node.remove(); return; }
      if (!current) {
        const node = document.createElement("fieldset"), legend = document.createElement("legend");
        legend.textContent = `Плагин «${title}»: ${panel}`;
        node.className = "attributions-panel"; node.disabled = !active;
        node.append(legend); root.append(node);
        current = { node, rows: new Map() }; panels.set(panel, current);
      }
      // Keep unchanged controls mounted, including focus and unfinished numeric edits.
      for (const [name, row] of current.rows) {
        if (!controls.some(control => control.name === name)) { current.rows.delete(name); row.node.remove(); }
      }
      for (const [index, spec] of controls.entries()) {
        let row = current.rows.get(spec.name);
        const focused = row?.field === document.activeElement && row.spec.kind === spec.kind
          && "input" in row.spec && "input" in spec && row.spec.input === spec.input;
        if (!row || !canReuseRow(row.spec, spec)) {
          const replacement = makeRow(panel, spec);
          // Detaching a focused number can synchronously fire a trusted change.
          current.rows.set(spec.name, replacement);
          row?.node.replaceWith(replacement.node);
          row = replacement;
        } else if (row.field && (spec.kind === "select" || spec.kind === "number")) {
          // Keep the latest fallback even when a newer edit owns the DOM value.
          row.spec = spec;
          // Worker actions run in FIFO order. Only the latest submission may
          // reconcile its field while that action is still outstanding.
          if (!row.pendingToken || row.pendingToken === actionToken) {
            if (row.editState) row.editState = "deferred";
            else if (row.field.value !== String(spec.value)) row.field.value = String(spec.value);
          }
        }
        const next = current.node.children.item(index + 1);
        if (next !== row.node && row.field === document.activeElement) {
          // Move only unplaced siblings so the browser retains the actual edit buffer.
          const children = Array.from(current.node.children);
          current.node.append(...children.slice(index + 1, children.indexOf(row.node)));
        } else if (next !== row.node) current.node.insertBefore(row.node, next);
        if (focused && document.activeElement !== row.field) row.field?.focus({ preventScroll: true });
      }
    },
    focus(panel: string, name: string, token: string) {
      const action = gesture;
      if (!action || action.token !== token || action.panel !== panel) return false;
      gesture = undefined;
      const age = performance.now() - action.time;
      const field = panels.get(panel)?.rows.get(name)?.field;
      if (!field || signal.aborted || document.hidden || !document.hasFocus() || document.activeElement !== action.source
        || !(age >= 0 && age < ROOM_PLUGIN_LIMITS.workerResponseDeadlineMs)) return false;
      field.focus({ preventScroll: true });
      if (document.activeElement !== field) return false;
      field.scrollIntoView({ block: "nearest", inline: "nearest" });
      return true;
    }
  };
}

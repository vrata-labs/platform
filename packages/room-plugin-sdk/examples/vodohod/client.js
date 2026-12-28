/*! SPDX-License-Identifier: Apache-2.0 */
let shown, feedback, pending = false;
const calls = [];
const waiting = "Ожидается результат команды";
const unknown = "Исход команды неизвестен. Управление заблокировано";
const limited = "Команда не отправлена: слишком частые нажатия";
const conflict = "Команда не отправлена";

// Reserve a snapshot, a repeat-click notice and the outcome after sending.
function canSend(sdk) {
  const now = sdk.shared.turnTimeMs();
  while (calls.length && now - calls[0] >= 1000) calls.shift();
  return calls.length + 4 <= sdk.shared.requestsPerSecond;
}

async function render(sdk, message) {
  feedback = message;
  const { speed, depth, marks } = shown.view;
  const panel = [
    { kind: "text", name: "speed", label: `Скорость: ${speed} м/с` },
    { kind: "text", name: "depth", label: `Глубина: ${depth} м` },
    { kind: "text", name: "marks", label: `Отметок: ${marks}` }
  ];
  if (message) panel.push({ kind: "text", name: "result", label: message });
  if (sdk.shared.send && message !== waiting && message !== unknown) {
    panel.push({ kind: "button", name: "mark", label: "Отметить позицию", input: "controls" });
  }
  await sdk.ui.set("instruments", panel);
  calls.push(sdk.shared.turnTimeMs());
  if (calls.length > sdk.shared.requestsPerSecond) calls.shift();
}

export function init({ sdk }) {
  sdk.shared.onSnapshot("voyage", snapshot => {
    if (!shown && snapshot.recovering) {
      pending = true;
      feedback = unknown;
    }
    shown = snapshot;
    return render(sdk, feedback);
  });
}

export async function onEvent(event, { sdk }) {
  if (event.type === "shared.outcome") {
    // A local refusal of another click cannot resolve the original command.
    if (feedback === unknown && (event.status === "busy" || event.status === "failed")) return;
    pending = event.status === "unknown";
    const message = pending ? unknown : event.status === "accepted" ? undefined : "Команда отклонена";
    if (!shown) feedback = message;
    else if (feedback !== message) return render(sdk, message);
    return;
  }
  if (!shown) return;
  const mark = event.type === "ui.action" && event.name === "mark" && sdk.shared.send;
  if (pending) {
    if ((mark || event.type === "shared.conflict") && feedback !== waiting && feedback !== unknown) {
      return render(sdk, waiting);
    }
    return;
  }
  if (event.type === "shared.conflict") {
    if (feedback !== conflict) return render(sdk, conflict);
    return;
  }
  if (!mark) return;
  if (!canSend(sdk)) {
    // Keep the generic refusal if alternating notices would exhaust the window.
    if (feedback === conflict && calls.length + 2 > sdk.shared.requestsPerSecond) return;
    if (feedback !== limited) return render(sdk, limited);
    return;
  }
  const pose = event.motion?.find(ref => ref.channel === "voyage");
  if (!pose) {
    if (feedback !== "Ожидается позиция") return render(sdk, "Ожидается позиция");
    return;
  }
  pending = true;
  if (feedback) await render(sdk, waiting);
  await sdk.shared.send("voyage", "mark", pose.timeMs, shown.version);
  calls.push(sdk.shared.turnTimeMs());
}

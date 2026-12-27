/*! SPDX-License-Identifier: Apache-2.0 */
let shown;
let applied;
let pending = false;
let deferredNotice = false;
let uncertain = false;
let message = "";
let lastNotice = -Infinity;
let lastFailure = -Infinity;
const requests = [];
const pairReserve = 2; // Competing speed change and stop.

function trim(shared) {
  const now = shared.turnTimeMs();
  while (requests.length && now >= requests[0] + 1000) requests.shift();
  return now;
}

async function render(sdk) {
  const controls = [{ kind: "text", name: "speed", label: `Drive: ${shown.view.speed}x` }];
  if (message) controls.push({ kind: "text", name: "feedback", label: message });
  if (sdk.shared.send && !uncertain) {
    for (const [speed, name, label] of [[0, "pause", "Pause"], [1, "run", "Run"], [2, "fast", "Fast"]]) {
      if (speed !== shown.view.speed) controls.push({ kind: "button", name, label, input: "controls" });
    }
  }
  if (!sdk.shared.redrawPanel?.("panel", controls)) await sdk.ui.set("panel", controls);
  deferredNotice = false;
  if (sdk.shared.send) requests.push(trim(sdk.shared));
}

function clipsApplied(version) {
  return applied?.epoch === version.epoch && applied.revision === version.revision;
}

function notify(sdk) {
  if (!shown) return;
  trim(sdk.shared);
  // When the clips are ahead of the panel, its scheduled redraw will
  // include the latest message. Keep the last slot for a competing stop.
  if (!clipsApplied(shown.version) && requests.length + 1 >= sdk.shared.requestsPerSecond) return;
  return render(sdk);
}

export function init({ sdk }) {
  sdk.shared.onSnapshot("machine", async snapshot => {
    const { view, version } = snapshot;
    if (!clipsApplied(version)) {
      // The machine GLB rests at sample zero on both tracks. Only a fresh
      // binding at the initial stop can use it; a reset must undo prior motion.
      const atRest = !applied && version.revision === 0 && view.speed === 0 && view.positionMs === 0;
      if (!atRest) {
        await sdk.scene.setClipPair("shaft", view, "bearing", {
          ...view, positionMs: view.positionMs / 2, speed: view.speed / 2
        });
        if (sdk.shared.send) requests.push(trim(sdk.shared));
      }
      applied = version;
      if (sdk.shared.deferPanel?.()) return;
    }
    shown = snapshot;
    await render(sdk);
  });
}

export async function onEvent(event, { sdk }) {
  if (!sdk.shared.send || uncertain) return;
  if (event.type === "shared.outcome") {
    pending = false;
    if (event.status === "accepted") {
      // The accepted revision may already be visible when its reply arrives.
      if (deferredNotice) await notify(sdk);
      return;
    }
    uncertain = event.status === "unknown";
    message = uncertain ? "Command outcome unknown. Controls locked."
      : `Command ${event.status}. Wait one second before retrying.`;
    // A reconnect can deliver the outcome before the first snapshot.
    // Even a refused Pause can be followed by another operator's speed
    // change and stop. Queue feedback if it would spend either clip slot.
    trim(sdk.shared);
    if (!shown || !clipsApplied(shown.version) || requests.length + 1 + pairReserve <= sdk.shared.requestsPerSecond
      || !sdk.shared.deferPanel?.()) await notify(sdk);
    lastFailure = sdk.shared.turnTimeMs();
    return;
  }
  const conflict = event.type === "shared.conflict";
  if (!shown || (!conflict && (event.type !== "ui.action" || event.input !== "controls"))) return;
  // Repeated clicks during the cooldown leave the existing instruction visible.
  const now = trim(sdk.shared);
  if (now < lastNotice + 1000 || now < lastFailure + 1000) return;
  // A failed stop can share feedback with the next panel redraw.
  const reserve = pairReserve + 1;
  const required = 1 + (event.name === "pause" ? pairReserve : reserve);
  if (conflict || pending || requests.length + required > sdk.shared.requestsPerSecond) {
    message = "Command not sent. Wait one second before retrying.";
    // Even a newer panel can precede a refusal. Share one notification
    // with the outcome, leaving both a speed change and a stop available.
    deferredNotice = pending && clipsApplied(shown.version) && requests.length + reserve >= sdk.shared.requestsPerSecond;
    if (!deferredNotice) await notify(sdk);
    lastNotice = sdk.shared.turnTimeMs();
    return;
  }
  pending = true;
  message = "";
  try { await sdk.shared.send("machine", "mode", event.name, shown.version); }
  finally { requests.push(sdk.shared.turnTimeMs()); }
}

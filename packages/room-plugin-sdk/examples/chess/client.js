/*! SPDX-License-Identifier: Apache-2.0 */
let shown;
const moves = [], feedback = [];

// Reserve a draw for each position (start, White, Black). Count sends and
// replies separately: delayed rejections can arrive together in a later window.
async function limited(sdk, calls, action) {
  const now = sdk.shared.turnTimeMs();
  while (calls.length && now - calls[0] >= 1000) calls.shift();
  if (calls.length >= Math.floor((sdk.shared.requestsPerSecond - 3) / 2)) return;
  try { await action(); }
  finally { calls.push(sdk.shared.turnTimeMs()); }
}

function render(sdk, message) {
  const controls = [
    { kind: "text", name: "position", label: shown.view },
    { kind: "text", name: "feedback", label: message }
  ];
  if (sdk.shared.send) {
    for (const name of ["g2g4", "g2g5", "d8h4"]) {
      controls.push({ kind: "button", name, label: name, input: "moves" });
    }
  }
  return sdk.ui.set("boardView", controls);
}

export function init({ sdk }) {
  sdk.shared.onSnapshot("board", snapshot => {
    shown = snapshot;
    return render(sdk, snapshot.reset ? "New game" : `Revision ${snapshot.version.revision}`);
  });
}

export function onEvent(event, { sdk }) {
  if (!shown) return;
  if (event.type === "ui.action" && event.input === "moves") {
    return limited(sdk, moves, () => sdk.shared.send("board", "move", event.name, shown.version));
  }
  if (event.type === "shared.outcome" && event.status !== "accepted") {
    return limited(sdk, feedback, () => render(sdk, event.reason ?? event.status));
  }
}

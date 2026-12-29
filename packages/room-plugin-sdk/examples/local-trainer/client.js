/*! SPDX-License-Identifier: Apache-2.0 */
// Positions in metres relative to the assembly jig. Each VM owns its own progress.
const parts = [
  { input: "bearing", output: "moveBearing", start: [-1.4, 0, 0], hint: "Fit the bearing on the left." },
  { input: "shaft", output: "moveShaft", start: [1.4, 0, 0], hint: "Insert the shaft on the right." }
];
let step = 0;

function show(sdk, message) {
  return sdk.ui.set("guide", [
    { kind: "text", name: "progress", label: `Installed: ${step}/${parts.length}` },
    { kind: "text", name: "feedback", label: message },
    { kind: "button", name: "hint", label: "Hint", input: "controls" },
    { kind: "button", name: "reset", label: "Reset assembly", input: "controls" }
  ]);
}

export async function init({ sdk }) {
  for (const part of parts) await sdk.scene.set(part.output, "position", part.start);
  step = 0;
  return show(sdk, "Select a part to install.");
}

export async function onEvent(event, context) {
  const { sdk } = context;
  if (event.type === "ui.action" && event.input === "controls") {
    if (event.name === "reset") return init(context);
    if (event.name === "hint") return show(sdk, parts[step]?.hint ?? "Assembly complete.");
  }
  if (event.type !== "scene.pick" || step === parts.length) return;
  const next = parts[step];
  if (event.input !== next.input) return show(sdk, "Wrong order. Try another part.");
  await sdk.scene.set(next.output, "position", [0, 0, 0]);
  step++;
  return show(sdk, step === parts.length ? "Assembly complete." : "Select the next part.");
}

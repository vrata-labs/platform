/*! SPDX-License-Identifier: Apache-2.0 */
// The v2 guest has no limits API. Mirror ROOM_PLUGIN_LIMITS for this example;
// vm.test.ts checks the schedule against the SDK and the actual QuickJS bridge.
const REQUESTS_PER_SECOND = 10;
const MIN_POLL_MS = 250;
const LOCAL_REDRAW_MS = 200;
// One request can already be in flight when the window opens. Only starts are spaced.
const FEED_RESERVE = 1 + Math.ceil(1000 / MIN_POLL_MS);
const OPTIONAL_LIMIT = REQUESTS_PER_SECOND - FEED_RESERVE - 1; // always leave a clear

let snapshot = null;
let shown = { instrument: "gold", zoom: false };
let desired = shown;
let pointsKey = "";
let lastDraw = -Infinity;
let lastQuote = -Infinity;
let catchingUp = false;
let calls = [];

function controls(sdk, { instrument, zoom }) {
  return sdk.ui.set("guide", [
    { kind: "text", name: "selection", label: `${instrument}: ${zoom ? "last two" : "all prices"}` },
    { kind: "button", name: "gold", label: "Gold", input: "controls" },
    { kind: "button", name: "silver", label: "Silver", input: "controls" },
    { kind: "button", name: zoom ? "zoomOut" : "zoomIn", label: zoom ? "Zoom out" : "Zoom in", input: "controls" }
  ]);
}

function valuesFor({ instrument, zoom }) {
  const prices = snapshot?.[instrument] ?? [];
  return zoom ? prices.slice(-2) : prices;
}

// Handlers are serialized. Expire each batch from acknowledgement, after both
// host limiters have observed it, even when the Worker round trip was delayed.
async function write(sdk, points, panel, kind) {
  const sent = sdk.view.turnTimeMs();
  const writes = [];
  if (points) writes.push(sdk.view.series("chart", points));
  if (panel) writes.push(controls(sdk, panel));
  await Promise.all(writes);
  const at = sdk.view.turnTimeMs();
  if (kind === "feed" && at > sent) catchingUp = true;
  if (points) {
    calls.push({ at, kind });
    pointsKey = points.join(",");
    if (points.length) lastDraw = at;
  }
  if (panel) {
    calls.push({ at, kind: "optional", idle: kind === "idle" });
    shown = panel;
  }
}

async function render(sdk, local) {
  const now = sdk.view.turnTimeMs();
  calls = calls.filter(call => now - call.at < 1000);
  if (!snapshot && !local) {
    desired = shown;
    if (pointsKey) await write(sdk, [], null, "clear");
    return;
  }

  const changed = desired.instrument !== shown.instrument || desired.zoom !== shown.zoom;
  if (local && !changed) return;
  // Past clears also consume discretionary space. While blank the most recent
  // clear occupies the clear slot itself; another clear needs a draw first.
  const clears = calls.filter(call => call.kind === "clear").length;
  // The guest cannot time the queue before onEvent. Allow for both an
  // acknowledged draw and a queued answer in addition to the in-flight poll.
  // If a local write was acknowledged first, only the queued answer and
  // in-flight poll can predate it. Recompute as each older write expires.
  // Neither a long read nor identical prices prove that polling is slow.
  // Only release the queued slot if fewer starts can fit in a second.
  const starts = Math.ceil(1000 / (sdk.view.minPublicPeriodMs || MIN_POLL_MS));
  const active = starts + 1 >= FEED_RESERVE || calls.some(call => call.kind === "feed");
  // Consent becomes available only after init. Later idle clicks can already
  // have a price queued behind them, even before the first data event.
  const overlap = snapshot && active && calls.length ? (calls[0].kind === "feed" ? 2 : 1)
    : calls[0]?.idle ? 1 : 0;
  const optional = OPTIONAL_LIMIT - calls.filter(call => call.kind === "optional").length
    - overlap - Math.max(0, clears - (pointsKey ? 0 : 1));
  const available = REQUESTS_PER_SECOND - calls.length;
  if (!snapshot) {
    // No poll is guaranteed while idle. Never commit an invisible choice.
    if (optional > 0 && available > 2) await write(sdk, null, desired, "idle");
    else desired = shown;
    return;
  }

  // Under repeated withdrawal a new draw is safe only if it can also be erased.
  // The latest snapshot is retained even when there is no room to reopen yet.
  if (available < 2) {
    // The last slot cannot publish another price safely. Never represent
    // the previous quote as current while waiting for the next poll.
    if (!local && pointsKey && valuesFor(shown).join(",") !== pointsKey) {
      await write(sdk, [], null, "clear");
    }
    return;
  }
  let panel = null;
  let points = valuesFor(desired);
  if (local) {
    const redraw = points.join(",") !== pointsKey;
    // When replies overlap, give the next poll one interval to combine the
    // selection and its prices. An isolated quote must not block local input.
    const interval = overlap === 2 && catchingUp ? MIN_POLL_MS : LOCAL_REDRAW_MS;
    if (redraw && now - lastDraw < interval) return;
    const cost = redraw ? 2 : 1;
    if (optional < cost || available <= cost) return;
    return write(sdk, redraw ? points : null, desired, "optional");
  }

  // Restore the visible choice first after a clear. On continuous reads, fold
  // the latest pending choice into the same batch as the new prices when possible.
  if (changed && pointsKey && optional > 0 && available > 2) panel = desired;
  else points = valuesFor(shown);
  const redraw = points.join(",") !== pointsKey;
  if (redraw || panel) await write(sdk, redraw ? points : null, panel, "feed");
}

export async function init({ sdk }) {
  if (typeof fetch !== "undefined" || typeof XMLHttpRequest !== "undefined" ||
      typeof WebSocket !== "undefined" || typeof EventSource !== "undefined" || sdk.view.refresh) {
    throw new Error("Unexpected network access");
  }
  await write(sdk, null, shown);
}

export async function onEvent(event, { sdk }) {
  if (event.type === "data.public" && event.input === "prices") {
    const now = sdk.view.turnTimeMs();
    catchingUp = !event.stale && now - lastQuote < 1000;
    lastQuote = event.stale ? -Infinity : now;
    snapshot = event.stale ? null : event.value;
    await render(sdk, false);
  } else if (event.type === "ui.action" && event.input === "controls") {
    if (event.name === "zoomIn" || event.name === "zoomOut") desired = { ...desired, zoom: event.name === "zoomIn" };
    else if (event.name === "gold" || event.name === "silver") desired = { ...desired, instrument: event.name };
    else return;
    await render(sdk, true);
  }
}

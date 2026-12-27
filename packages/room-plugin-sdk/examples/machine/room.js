/*! SPDX-License-Identifier: Apache-2.0 */
// Two changes cost six calls (send, clip pair and panel each). A late
// join and a stop can each require another pair and panel.
const changesPerSecond = 2;

function anchor(anchorServerTimeMs, positionMs, speed, changes) {
  const publicView = { anchorServerTimeMs, positionMs, speed };
  return { status: "accepted", state: { ...publicView, changes }, publicView };
}

export function init({ hostTimeMs }) {
  return anchor(hostTimeMs, 0, 0, []);
}

export function decide(state, command, { hostTimeMs }) {
  const speed = { run: 1, fast: 2, pause: 0 }[command.payload];
  if (speed === state.speed) return { status: "rejected", reason: "unchanged" };
  // Count across operators. Always allow stopping, but charge the stop
  // against the next start. A rejected change leaves the anchor untouched.
  const changes = state.changes.filter(time => hostTimeMs < time + 1000);
  if (speed && changes.length >= changesPerSecond) return { status: "rejected", reason: "rateLimited" };
  changes.push(hostTimeMs);
  // Keep the unwrapped drive position: the bearing can be mid-turn at a shaft boundary.
  const elapsed = Math.max(0, hostTimeMs - state.anchorServerTimeMs);
  return anchor(hostTimeMs, state.positionMs + elapsed * state.speed, speed, changes);
}

/*! SPDX-License-Identifier: Apache-2.0 */
// A two-ply exercise starting after 1. f3 e5. The first legal move claims White.
export function init() {
  return { status: "accepted", state: { white: null, black: null }, publicView: "1. f3 e5 · White to move" };
}

export function decide(state, command, { actor }) {
  if (state.black) return { status: "rejected", reason: "finished" };
  if (!state.white) {
    if (command.payload !== "g2g4") return { status: "rejected", reason: "illegal" };
    return { status: "accepted", state: { white: actor, black: null }, publicView: "1. f3 e5 2. g4 · Black to move" };
  }
  if (actor === state.white) return { status: "rejected", reason: "wrongSide" };
  if (command.payload !== "d8h4") return { status: "rejected", reason: "illegal" };
  return { status: "accepted", state: { ...state, black: actor }, publicView: "1. f3 e5 2. g4 Qh4# · Black wins" };
}

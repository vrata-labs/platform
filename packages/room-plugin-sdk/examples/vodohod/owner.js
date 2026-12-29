/*! SPDX-License-Identifier: Apache-2.0 */
// Test owner: the model runs independently of the number and timing of reads.
const referenceTimeMs = Date.now();
const speed = 0.02;
const seriesId = "outbound";
let sample, seq = 0;
setInterval(() => {
  const sampleTimeMs = Date.now();
  const seconds = (sampleTimeMs - referenceTimeMs) / 1000;
  const halfYaw = seconds * Math.PI / 360;
  sample = { seq: ++seq, seriesId, sampleTimeMs, payload: {
    position: [seconds * speed, 0, 0], orientation: [0, Math.sin(halfYaw), 0, Math.cos(halfYaw)]
  } };
}, 50).unref();

export function motion() {
  return { seriesId, referenceTimeMs, seqBoundary: 0, sample };
}

export function init() {
  return { state: [], publicView: { speed, depth: 12, marks: 0 } };
}

export function decide(state, command) {
  if (command.name !== "mark" || command.payload < referenceTimeMs || command.payload > Date.now() || state.length >= 100) {
    return { status: "rejected" };
  }
  const next = [...state, command.payload];
  return { status: "accepted", state: next, publicView: { speed, depth: 12, marks: next.length } };
}

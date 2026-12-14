import assert from "node:assert/strict";
import { test } from "node:test";
import { type UiObservation } from "./probe-report.js";
import { type ResourceObservation, type ResourceTurn, type ResourceWorkload } from "./resource-probe-contract.js";
import { buildResourceProbeReport, serializeResourceProbeReport, type ResourceProbeReport } from "./resource-probe-report.js";

const MiB = 1024 * 1024;
function turn(wallMs = 5, executionMs = 1, wasmLinearBytes = 16 * MiB): ResourceTurn {
  return { wallMs, executionMs, jobs: 0, wasmLinearBytes };
}
function ui(): UiObservation {
  return { framesDuringSuite: 5000, frameSamples: 5000, maxFrameGapMs: 35, invalidFrameSamples: 0,
    startedVisible: true, endedVisible: true, hiddenTransitions: 0, trustedClicks: 1, duringClicks: 1,
    afterClicks: 0, visibleDuringClicks: 1, maxInputDelayMs: 10, invalidInputTimestamps: 0, clickPhase: "during-suite" };
}
function input(): ResourceObservation {
  const sustained: ResourceWorkload = { phase: "complete", failure: null, state: "disposed", elapsedMs: 60_010,
    init: turn(), turns: Array.from({ length: 240 }, (_, i) => ({ endedOffsetMs: (i + 1) * 250, turn: turn() })), dispose: turn(3), activeAfter: 1 };
  const secondBudget: ResourceWorkload = { phase: "event", failure: "execution_budget_second", state: "failed", elapsedMs: 800,
    init: turn(50, 40), turns: [300, 550].map((endedOffsetMs) => ({ endedOffsetMs, turn: turn(30, 30) })), dispose: null, activeAfter: 1 };
  const minuteBudget: ResourceWorkload = { phase: "event", failure: "execution_budget_minute", state: "failed", elapsedMs: 39_750,
    init: turn(10), turns: Array.from({ length: 79 }, (_, i) => ({ endedOffsetMs: (i + 1) * 500, turn: turn(25, 25) })), dispose: null, activeAfter: 1 };
  return {
    runId: "resource-100-test", device: { category: "quest", userAgent: "Quest Browser", language: "ru", viewport: { width: 900, height: 600, pixelRatio: 1 } },
    startedAt: "2026-10-06T10:00:00.000Z", completedAt: "2026-10-06T10:02:00.000Z", elapsedMs: 120_000,
    wasmLoadWallMs: 10, abort: null, failure: null, companionFailure: null, companionInit: turn(), companionDispose: turn(3),
    companionPings: [
      ...Array.from({ length: 5 }, (_, i) => ({ phase: "cycles" as const, sentOffsetMs: 250 + i * 250, latencyMs: 10, failure: null })),
      ...Array.from({ length: 241 }, (_, i) => ({ phase: "sustained" as const, sentOffsetMs: 2000 + i * 250, latencyMs: 10, failure: null })),
      ...Array.from({ length: 4 }, (_, i) => ({ phase: "budget-second" as const, sentOffsetMs: 63_000 + i * 250, latencyMs: 10, failure: null })),
      ...Array.from({ length: 159 }, (_, i) => ({ phase: "budget-minute" as const, sentOffsetMs: 65_000 + i * 250, latencyMs: 10, failure: null }))
    ],
    cycles: Array.from({ length: 100 }, (_, i) => ({ index: i + 1, phase: "complete", failure: null, state: "disposed",
      init: turn(), event: turn(4), dispose: turn(3), activeDuring: 2, activeAfter: 1,
      overlappingLinear: { primaryBytes: 16 * MiB, companionBytes: 16 * MiB } })),
    sustained, secondBudget, minuteBudget, instancesCreated: 104, instancesClosed: 104, activeAfterCleanup: 0,
    browserMemory: { method: "measureUserAgentSpecificMemory", crossOriginIsolated: true,
      samples: ["baseline", "two-instances", "after-cleanup"].map((phase) => ({ phase: phase as "baseline" | "two-instances" | "after-cleanup", status: "UNAVAILABLE", bytes: null })) },
    ui: ui()
  };
}
function reportWith(change: (observation: ResourceObservation) => void): ResourceProbeReport {
  const observation = input(); change(observation); return buildResourceProbeReport(observation);
}

test("companion stop interrupts a healthy sustained workload without inventing its own failure", () => {
  const report = reportWith((raw) => {
    raw.failure = raw.companionFailure = "worker_protocol";
    raw.elapsedMs = 3000; raw.completedAt = "2026-10-06T10:00:03.000Z";
    raw.sustained = { ...raw.sustained!, phase: "event", state: "failed", failure: null,
      elapsedMs: 1000, turns: raw.sustained!.turns.slice(0, 2), dispose: null, activeAfter: 0 };
    raw.secondBudget = raw.minuteBudget = null; raw.instancesCreated = raw.instancesClosed = 102;
    raw.companionDispose = null; raw.companionPings = raw.companionPings.filter((ping) => ping.sentOffsetMs <= 2250);
  });
  assert.equal(report.verdict, "FAIL"); assert.equal(report.companionFailure, "worker_protocol");
  assert.equal(report.checks.companion.verdict, "FAIL"); assert.equal(report.checks.sustained.verdict, "INCOMPLETE");
  assert.ok(!report.checks.sustained.reasons.includes("unexpected-failure"));
  assert.equal(report.observations.sustained!.failure, null);
  assert.deepEqual(JSON.parse(serializeResourceProbeReport(report)), report);
  const both = reportWith((raw) => { raw.companionFailure = "worker_protocol";
    raw.cycles[0] = { ...raw.cycles[0], phase: "event", state: "failed", failure: "guest_exception", dispose: null }; });
  assert.equal(both.checks.companion.verdict, "FAIL"); assert.equal(both.checks.lifecycle.verdict, "FAIL");
  assert.equal(both.observations.cycles[0].failure, "guest_exception");
});

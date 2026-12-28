import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assignShards, listSpecs, readWeights } from "./e2e-shard.mjs";

// Playwright JSON stores tags without '@'. Pin both the tag and its local spec:
// a staging run or a different example cannot supply a missing assertion.
export const required = {
  "plugin-author.spec.ts": ["plugin-v1", "plugin-coexistence"],
  "plugin-apps-local.spec.ts": ["plugin-local"],
  "plugin-apps-chart.spec.ts": ["plugin-chart", "plugin-chart-fast", "plugin-chart-switch"],
  "plugin-apps-chess.spec.ts": ["plugin-chess", "plugin-owner-switch"],
  "plugin-apps-machine.spec.ts": ["plugin-machine"],
  "plugin-apps-external.spec.ts": ["plugin-external"]
};

export function checkCoverage(report, files = Object.keys(required)) {
  if (!Array.isArray(report.errors) || report.errors.length || report.stats.unexpected !== 0 ||
      report.stats.flaky !== 0 || !Number.isFinite(report.stats.duration) || report.stats.duration <= 0) {
    throw Error("plugin_report_failed");
  }
  const pending = new Map(files.flatMap(file => required[file].map(tag => [tag, file])));
  const count = pending.size;
  const ids = new Set();
  function visit(suite) {
    for (const spec of suite.specs) {
      const tags = spec.tags.filter(tag => tag.startsWith("plugin-"));
      if (!tags.length) continue;
      const [tag] = tags;
      if (tags.length !== 1 || !pending.has(tag) || pending.get(tag) !== spec.file || !spec.id || ids.has(spec.id)) {
        throw Error("unexpected_or_duplicate_plugin_scenario");
      }
      if (spec.ok !== true || !spec.tests.length || !spec.tests.every(test =>
        test.expectedStatus === "passed" && test.status === "expected" &&
        test.results.length === 1 && test.results[0].status === "passed" && test.results[0].retry === 0)) {
        throw Error(`plugin_scenario_not_passed: ${tag}`);
      }
      ids.add(spec.id);
      pending.delete(tag);
    }
    for (const child of suite.suites ?? []) visit(child);
  }
  for (const suite of report.suites) visit(suite);
  if (pending.size) throw Error(`missing_plugin_scenarios: ${[...pending.keys()].join(", ")}`);
  return count;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [path, index, total] = process.argv.slice(2);
  let files = Object.keys(required);
  if (index !== undefined) {
    const shard = assignShards(listSpecs(), readWeights(), Number(total))[Number(index) - 1];
    files = files.filter(file => shard.specs.includes(`tests/e2e/${file}`));
  }
  console.log(`Plugin scenarios passed: ${checkCoverage(JSON.parse(readFileSync(path, "utf8")), files)}`);
}

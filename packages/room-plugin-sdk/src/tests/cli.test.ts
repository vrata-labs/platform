import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOM_PLUGIN_LIMITS } from "../contracts.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "dist/cli.js");
const manifest = {
  schemaVersion: 1, sdkApiVersion: 1, id: "cli-fixture", version: "1.0.0", displayName: "CLI fixture",
  requestedCapabilities: ["status.set"], configSchema: {}
};
function call(cwd: string, args: string[], expected = 0): Record<string, any> {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  assert.equal(result.stderr, "", "source/paths/diagnostics must not escape through stderr");
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  const output = JSON.parse(lines[0]!);
  assert.equal(output.ok, expected === 0);
  return output;
}
function temporary(action: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "vrata-sdk-cli-"));
  try { action(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}
function author(directory: string): void {
  mkdirSync(join(directory, "node_modules/tiny-local"), { recursive: true });
  writeFileSync(join(directory, "node_modules/tiny-local/package.json"), JSON.stringify({
    name: "tiny-local", version: "1.0.0", main: "index.cjs",
    scripts: { prepare: "node -e 'process.exit(99)'", install: "node -e 'process.exit(98)'" }
  }));
  writeFileSync(join(directory, "node_modules/tiny-local/index.cjs"), "module.exports = { greeting: 'Привет' };\n");
  writeFileSync(join(directory, "entry.ts"), "import type { RoomPluginContext } from '@vrata/room-plugin-sdk';\nimport value from 'tiny-local';\nexport function init(context: RoomPluginContext) { return context.sdk.status.set(value.greeting); }\n");
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
}

test("onLoad containment rejects a local package main that resolves outside the chosen project", () => temporary(directory => {
  const project = join(directory, "project");
  mkdirSync(project);
  author(project);
  const secret = join(directory, "private.json");
  writeFileSync(secret, '{"greeting":"PACKAGE_MAIN_SECRET"}');
  const packageDirectory = join(project, "node_modules/tiny-local");
  writeFileSync(join(packageDirectory, "package.json"), JSON.stringify({ name: "tiny-local", main: relative(packageDirectory, secret) }));
  assert.deepEqual(call(project, ["bundle", "--entry", "entry.ts", "--out", "out.mjs"], 3).error, { code: "source_outside_root" });
}));

test("aggregate graph quota rejects the next source before reading it, including concurrent onLoad callbacks", () => temporary(directory => {
  let entry = "";
  for (let i = 0; i < 8; i++) {
    const suffix = `*/export const value = ${i};\n`;
    writeFileSync(join(directory, `large-${i}.js`), "/*" + "x".repeat(ROOM_PLUGIN_LIMITS.artifactBytes - 2 - suffix.length) + suffix);
    entry += `export { value as v${i} } from './large-${i}.js';\n`;
  }
  writeFileSync(join(directory, "entry.js"), entry);
  const marker = join(directory, "large-source-read-count");
  writeFileSync(join(directory, "read-monitor.cjs"), `
const fs = require('node:fs'); const fsp = require('node:fs/promises'); const {basename} = require('node:path');
const originalOpen = fsp.open; let count = 0;
fsp.open = async function(path, ...args) {
  const handle = await originalOpen(path, ...args);
  if (/^large-\\d+\\.js$/.test(basename(String(path)))) {
    const originalRead = handle.read.bind(handle); let counted = false;
    handle.read = async function(...args) {
      if (!counted) { counted = true; fs.writeFileSync(${JSON.stringify(marker)}, String(++count)); }
      return originalRead(...args);
    };
  }
  return handle;
}; require('node:module').syncBuiltinESMExports();
`);
  const result = spawnSync(process.execPath, ["--require", join(directory, "read-monitor.cjs"), cli, "bundle", "--entry", "entry.js", "--out", "out.mjs"], { cwd: directory, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).error, { code: "source_graph_too_large" });
  assert.equal(readFileSync(marker, "utf8"), "7", "the 8th MiB source does not fit after entry bytes and must not be materialized");
}));

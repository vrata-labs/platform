import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

function boardChannel(owner: "room" | "external" = "room"): Record<string, unknown> {
  return {
    name: "board",
    owner,
    ...(owner === "external" ? { connection: "chess-engine", protocolVersion: 1 } : {}),
    stateVersion: 1,
    commands: [
      {
        name: "move",
        schemaVersion: 1,
        payloadSchema: {
          type: "object",
          properties: {
            from: { type: "string", minBytes: 2, maxBytes: 2, plainText: true },
            to: { type: "string", minBytes: 2, maxBytes: 2, plainText: true }
          },
          required: ["from", "to"]
        },
        outcomeSchema: {
          type: "object",
          properties: { check: { type: "boolean" } },
          required: ["check"]
        }
      }
    ],
    publicSnapshot: {
      schemaVersion: 1,
      visibility: "public",
      schema: {
        type: "object",
        properties: {
          turn: { type: "enum", values: ["white", "black"] },
          plies: { type: "number", minimum: 0, maximum: 500, integer: true }
        },
        required: ["turn", "plies"]
      }
    }
  };
}

function writeTwoPartProject(directory: string, serverMarker: string): void {
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "dist"), { recursive: true });
  writeFileSync(join(directory, "src/shared.ts"), "export const BOARD_CHANNEL = 'board';\nexport function formatMove(from: string, to: string): string { return `${from}-${to}`; }\n");
  writeFileSync(join(directory, "src/server-rules.ts"), `export const SERVER_ONLY_MARKER = ${JSON.stringify(serverMarker)};\nexport function evaluateMove(move: string): boolean { return move.length === 5 && SERVER_ONLY_MARKER.length > 0; }\n`);
  writeFileSync(join(directory, "src/client.ts"), "import { BOARD_CHANNEL, formatMove } from './shared.js';\nexport function init() { return { channel: BOARD_CHANNEL, sample: formatMove('e2', 'e4') }; }\n");
  writeFileSync(join(directory, "src/room.ts"), "import { BOARD_CHANNEL, formatMove } from './shared.js';\nimport { evaluateMove, SERVER_ONLY_MARKER } from './server-rules.js';\nexport function decide(state: { plies: number }, command: { from: string; to: string }) { const move = formatMove(command.from, command.to); if (!evaluateMove(move)) return { ok: false, tag: SERVER_ONLY_MARKER }; return { ok: true, channel: BOARD_CHANNEL, state: { plies: state.plies + 1 }, publicView: { turn: 'black', plies: state.plies + 1 } }; }\n");
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "external-chess",
    version: "1.0.0",
    displayName: "Внешние шахматы",
    configSchema: {
      rated: { type: "boolean", required: false }
    },
    channels: [boardChannel("room")]
  }));
}

test("CLI packs two-part v2 package outside workspace and extracts verifiable client part without server marker", () => temporary(directory => {
  const serverMarker = "VRATA_ROOM_ONLY_MARKER_9481_NEVER_IN_CLIENT";
  writeTwoPartProject(directory, serverMarker);

  const bundled = call(directory, [
    "bundle",
    "--client", "src/client.ts",
    "--client-out", "dist/client.mjs",
    "--room", "src/room.ts",
    "--room-out", "dist/room.mjs"
  ]);
  const clientBundle = readFileSync(join(directory, "dist/client.mjs"), "utf8");
  const roomBundle = readFileSync(join(directory, "dist/room.mjs"), "utf8");
  assert.equal(bundled.clientSha256, sha(clientBundle));
  assert.equal(bundled.roomSha256, sha(roomBundle));
  assert.equal(bundled.clientBytes, Buffer.byteLength(clientBundle, "utf8"));
  assert.equal(bundled.roomBytes, Buffer.byteLength(roomBundle, "utf8"));
  assert.equal(roomBundle.includes(serverMarker), true, "room bundle must keep server logic");
  assert.equal(clientBundle.includes(serverMarker), false, "client bundle must not include room-only marker");

  const packed = call(directory, [
    "pack",
    "--manifest", "manifest.json",
    "--client", "dist/client.mjs",
    "--room", "dist/room.mjs",
    "--out", "dist/chess.vrata-plugin.json"
  ]);
  const artifactRaw = readFileSync(join(directory, "dist/chess.vrata-plugin.json"), "utf8");
  assert.equal(packed.schemaVersion, 2);
  assert.equal(packed.artifactSha256, sha(artifactRaw));
  assert.equal(packed.clientSha256, bundled.clientSha256);
  assert.equal(packed.roomSha256, bundled.roomSha256);
  assert.equal(packed.clientBytes, bundled.clientBytes);
  assert.equal(packed.roomBytes, bundled.roomBytes);
  assert.equal(artifactRaw.includes(serverMarker), true);

  const validated = call(directory, ["validate", "dist/chess.vrata-plugin.json"]);
  assert.equal(validated.schemaVersion, 2);
  assert.equal(validated.artifactSha256, packed.artifactSha256);
  assert.equal(validated.clientSha256, packed.clientSha256);
  assert.equal(validated.roomSha256, packed.roomSha256);

  const extracted = call(directory, [
    "extract-client",
    "--artifact", "dist/chess.vrata-plugin.json",
    "--out", "dist/chess.client.vrata-plugin.json"
  ]);
  const clientPartRaw = readFileSync(join(directory, "dist/chess.client.vrata-plugin.json"), "utf8");
  assert.equal(extracted.schemaVersion, 2);
  assert.equal(extracted.sourceArtifactSha256, packed.artifactSha256);
  assert.equal(extracted.clientSha256, packed.clientSha256);
  assert.equal(extracted.clientPartSha256, sha(clientPartRaw));
  assert.equal(clientPartRaw.includes(serverMarker), false, "extracted client delivery artifact must not contain server marker");
  assert.equal(Object.hasOwn(JSON.parse(clientPartRaw), "room"), false);

  const validatedClientPart = call(directory, [
    "validate",
    "--client-part", "dist/chess.client.vrata-plugin.json",
    "--expected-source-sha256", packed.artifactSha256,
    "--expected-client-sha256", packed.clientSha256,
    "--expected-part-sha256", extracted.clientPartSha256
  ]);
  assert.equal(validatedClientPart.clientPartSha256, extracted.clientPartSha256);
  assert.equal(validatedClientPart.sourceArtifactSha256, packed.artifactSha256);
  assert.equal(validatedClientPart.clientSha256, packed.clientSha256);
}));

test("CLI packs client-only v2 packages (local and external-owned) outside workspace while preserving v1", () => temporary(directory => {
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "dist"), { recursive: true });
  writeFileSync(join(directory, "src/trainer.ts"), "export function init() { return { step: 0, hint: 'Установите вал' }; }\n");
  writeFileSync(join(directory, "trainer.manifest.json"), JSON.stringify({
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "local-trainer",
    version: "1.0.0",
    displayName: "Личный тренажёр",
    configSchema: {}
  }));

  const bundled = call(directory, ["bundle", "--client", "src/trainer.ts", "--client-out", "dist/trainer.mjs"]);
  assert.equal(bundled.roomSha256, null);
  assert.equal(bundled.roomBytes, null);

  const packed = call(directory, [
    "pack",
    "--manifest", "trainer.manifest.json",
    "--client", "dist/trainer.mjs",
    "--out", "dist/trainer.vrata-plugin.json"
  ]);
  assert.equal(packed.schemaVersion, 2);
  assert.equal(packed.clientSha256, bundled.clientSha256);
  assert.equal(packed.roomSha256, null);
  assert.equal(packed.roomBytes, null);

  const validated = call(directory, ["validate", "dist/trainer.vrata-plugin.json"]);
  assert.equal(validated.artifactSha256, packed.artifactSha256);
  assert.equal(validated.roomSha256, null);

  const extracted = call(directory, [
    "extract-client",
    "--artifact", "dist/trainer.vrata-plugin.json",
    "--out", "dist/trainer.client.vrata-plugin.json"
  ]);
  assert.equal(extracted.sourceArtifactSha256, packed.artifactSha256);
  call(directory, [
    "validate",
    "--client-part", "dist/trainer.client.vrata-plugin.json",
    "--expected-source-sha256", packed.artifactSha256
  ]);

  // Client-only v2 package with an external channel owner.
  writeFileSync(join(directory, "external.manifest.json"), JSON.stringify({
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "external-model",
    version: "1.0.0",
    displayName: "Внешний симулятор",
    configSchema: {},
    channels: [boardChannel("external")]
  }));
  const externalPacked = call(directory, [
    "pack",
    "--manifest", "external.manifest.json",
    "--client", "dist/trainer.mjs",
    "--out", "dist/external.vrata-plugin.json"
  ]);
  assert.equal(externalPacked.schemaVersion, 2);
  assert.equal(externalPacked.roomSha256, null);
  call(directory, ["validate", "dist/external.vrata-plugin.json"]);

  // v1 CLI workflow remains intact.
  const v1Dir = join(directory, "v1");
  mkdirSync(v1Dir);
  author(v1Dir);
  const v1Bundled = call(v1Dir, ["bundle", "--entry", "entry.ts", "--out", "entry.bundle.mjs"]);
  const v1Packed = call(v1Dir, ["pack", "--manifest", "manifest.json", "--entry", "entry.bundle.mjs", "--out", "v1.vrata-plugin.json"]);
  assert.equal(v1Packed.entrySha256, v1Bundled.entrySha256);
  const v1Validated = call(v1Dir, ["validate", "v1.vrata-plugin.json"]);
  assert.equal(v1Validated.artifactSha256, v1Packed.artifactSha256);
  assert.equal(v1Validated.entrySha256, v1Packed.entrySha256);
  assert.equal(Object.hasOwn(v1Validated, "schemaVersion"), false);
}));

test("CLI rejects channel owner conflicts, client importing room and single-module tampering", () => temporary(directory => {
  const serverMarker = "VRATA_ROOM_ONLY_MARKER_CONFLICT_TEST";
  writeTwoPartProject(directory, serverMarker);

  call(directory, [
    "bundle",
    "--client", "src/client.ts",
    "--client-out", "dist/client.mjs",
    "--room", "src/room.ts",
    "--room-out", "dist/room.mjs"
  ]);

  // Competing owners for the same channel -> owner_conflict.
  writeFileSync(join(directory, "conflict.manifest.json"), JSON.stringify({
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "conflict-chess",
    version: "1.0.0",
    displayName: "Конфликт владельцев",
    configSchema: {},
    channels: [boardChannel("room"), boardChannel("external")]
  }));
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "conflict.manifest.json",
      "--client", "dist/client.mjs",
      "--room", "dist/room.mjs",
      "--out", "dist/conflict.vrata-plugin.json"
    ], 3).error,
    { code: "owner_conflict" }
  );
  assert.equal(existsSync(join(directory, "dist/conflict.vrata-plugin.json")), false);

  // Array of multiple owners -> owner_conflict.
  writeFileSync(join(directory, "multi-owner.manifest.json"), JSON.stringify({
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "multi-owner",
    version: "1.0.0",
    displayName: "Два владельца",
    configSchema: {},
    channels: [{ ...boardChannel("room"), owner: ["room", "external"] }]
  }));
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "multi-owner.manifest.json",
      "--client", "dist/client.mjs",
      "--room", "dist/room.mjs",
      "--out", "dist/multi-owner.vrata-plugin.json"
    ], 3).error,
    { code: "owner_conflict" }
  );

  // Room-owned channel without --room -> missing_field.
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "manifest.json",
      "--client", "dist/client.mjs",
      "--out", "dist/missing-room.vrata-plugin.json"
    ], 3).error,
    { code: "missing_field" }
  );

  // Client importing room module directly is rejected before emitting bundles.
  writeFileSync(join(directory, "src/leaky-client.ts"), "import { decide } from './room.js';\nexport function init() { return decide; }\n");
  assert.deepEqual(
    call(directory, [
      "bundle",
      "--client", "src/leaky-client.ts",
      "--client-out", "dist/leaky-client.mjs",
      "--room", "src/room.ts",
      "--room-out", "dist/leaky-room.mjs"
    ], 3).error,
    { code: "module_import_forbidden" }
  );
  assert.equal(existsSync(join(directory, "dist/leaky-client.mjs")), false);
  assert.equal(existsSync(join(directory, "dist/leaky-room.mjs")), false);

  // Pack a valid two-part artifact, then tamper with one module at a time.
  const packed = call(directory, [
    "pack",
    "--manifest", "manifest.json",
    "--client", "dist/client.mjs",
    "--room", "dist/room.mjs",
    "--out", "dist/valid.vrata-plugin.json"
  ]);
  const validObj = JSON.parse(readFileSync(join(directory, "dist/valid.vrata-plugin.json"), "utf8"));

  // Tamper only room module -> room_checksum_mismatch on validate and extract-client.
  writeFileSync(join(directory, "dist/tampered-room.vrata-plugin.json"), JSON.stringify({ ...validObj, room: validObj.room + " " }) + "\n");
  assert.deepEqual(call(directory, ["validate", "dist/tampered-room.vrata-plugin.json"], 3).error, { code: "room_checksum_mismatch" });
  assert.deepEqual(
    call(directory, ["extract-client", "--artifact", "dist/tampered-room.vrata-plugin.json", "--out", "dist/should-not-exist.json"], 3).error,
    { code: "room_checksum_mismatch" }
  );
  assert.equal(existsSync(join(directory, "dist/should-not-exist.json")), false);

  // Tamper only client module -> entry_checksum_mismatch on validate and extract-client.
  writeFileSync(join(directory, "dist/tampered-client.vrata-plugin.json"), JSON.stringify({ ...validObj, client: validObj.client + " " }) + "\n");
  assert.deepEqual(call(directory, ["validate", "dist/tampered-client.vrata-plugin.json"], 3).error, { code: "entry_checksum_mismatch" });
  assert.deepEqual(
    call(directory, ["extract-client", "--artifact", "dist/tampered-client.vrata-plugin.json", "--out", "dist/should-not-exist.json"], 3).error,
    { code: "entry_checksum_mismatch" }
  );

  // Extract valid client part, then tamper with client inside client part.
  const extracted = call(directory, [
    "extract-client",
    "--artifact", "dist/valid.vrata-plugin.json",
    "--out", "dist/valid.client.vrata-plugin.json"
  ]);
  const clientPartObj = JSON.parse(readFileSync(join(directory, "dist/valid.client.vrata-plugin.json"), "utf8"));
  writeFileSync(join(directory, "dist/tampered-client-part.json"), JSON.stringify({ ...clientPartObj, client: clientPartObj.client + " " }) + "\n");
  assert.deepEqual(call(directory, ["validate", "--client-part", "dist/tampered-client-part.json"], 3).error, { code: "entry_checksum_mismatch" });

  // Re-hashing tampered client inside client part is caught by trusted expectations.
  const swappedClient = clientPartObj.client + "/*swapped*/";
  writeFileSync(
    join(directory, "dist/rehashed-client-part.json"),
    JSON.stringify({ ...clientPartObj, client: swappedClient, manifest: { ...clientPartObj.manifest, clientSha256: sha(swappedClient) } }) + "\n"
  );
  assert.deepEqual(
    call(directory, ["validate", "--client-part", "dist/rehashed-client-part.json", "--expected-client-sha256", packed.clientSha256], 3).error,
    { code: "entry_checksum_mismatch" }
  );
  assert.deepEqual(
    call(directory, ["validate", "--client-part", "dist/rehashed-client-part.json", "--expected-part-sha256", extracted.clientPartSha256], 3).error,
    { code: "artifact_checksum_mismatch" }
  );

  // Injecting room into extracted client part is rejected.
  writeFileSync(join(directory, "dist/injected-room-part.json"), JSON.stringify({ ...clientPartObj, room: validObj.room }) + "\n");
  assert.deepEqual(call(directory, ["validate", "--client-part", "dist/injected-room-part.json"], 3).error, { code: "unknown_field" });
}));

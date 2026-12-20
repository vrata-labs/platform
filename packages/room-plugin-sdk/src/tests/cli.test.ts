import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOM_PLUGIN_LIMITS, ROOM_PLUGIN_V2_LIMITS } from "../contracts.js";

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

function makeCliV2ManifestWithBytes(targetBytes: number): Record<string, unknown> {
  const fullValues = Array.from({ length: 32 }, (_, k) => `v${String(k).padStart(2, "0")}_${"a".repeat(240)}`);
  const commands: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 16; i++) {
    commands.push({
      name: `c${String(i).padStart(2, "0")}`,
      schemaVersion: 1,
      payloadSchema: { type: "enum", values: fullValues }
    });
  }
  const tailValues = Array.from({ length: 14 }, (_, k) => `t${String(k).padStart(2, "0")}_${"a".repeat(200)}`);
  const padIndex = tailValues.length;
  tailValues.push("p_");
  commands.push({
    name: "c16",
    schemaVersion: 1,
    payloadSchema: { type: "enum", values: tailValues }
  });
  const candidate: Record<string, unknown> = {
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "cli-manifest-limit",
    version: "1.0.0",
    displayName: "CLI manifest limit",
    configSchema: {},
    channels: [
      {
        name: "model",
        owner: "external",
        connection: "sim",
        stateVersion: 1,
        commands,
        publicSnapshot: {
          schemaVersion: 1,
          schema: { type: "boolean" }
        }
      }
    ]
  };
  const baseBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
  const delta = targetBytes - baseBytes;
  assert.ok(delta >= 0 && delta <= 250, `unexpected CLI manifest padding delta ${delta} (base=${baseBytes}, target=${targetBytes})`);
  tailValues[padIndex] = `p_${"a".repeat(delta)}`;
  assert.equal(Buffer.byteLength(JSON.stringify(candidate), "utf8"), targetBytes);
  return candidate;
}

test("CLI rejects identical client and room modules in bundle and pack", () => temporary(directory => {
  writeTwoPartProject(directory, "VRATA_SAME_MODULE_MARKER");

  // Same source path passed to --client and --room -> rejected before emitting bundles.
  assert.deepEqual(
    call(directory, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "dist/same-c.mjs",
      "--room", "src/client.ts",
      "--room-out", "dist/same-r.mjs"
    ], 3).error,
    { code: "module_import_forbidden" }
  );
  assert.equal(existsSync(join(directory, "dist/same-c.mjs")), false);
  assert.equal(existsSync(join(directory, "dist/same-r.mjs")), false);

  const client = join(directory, "src/client.ts");
  const room = join(directory, "src/room.ts");
  linkSync(client, join(directory, "src/alias-c.ts"));
  linkSync(room, join(directory, "src/alias-r.ts"));
  function rejectAliases(clientPath: string, roomPath: string): void {
    const result = call(directory, [
      "bundle",
      "--client", clientPath,
      "--client-out", "dist/alias-c.mjs",
      "--room", roomPath,
      "--room-out", "dist/alias-r.mjs"
    ], 3);
    assert.deepEqual(result.error, { code: "module_import_forbidden" });
    assert.equal(JSON.stringify(result).includes("VRATA_SAME_MODULE_MARKER"), false);
    assert.equal(existsSync(join(directory, "dist/alias-c.mjs")), false);
    assert.equal(existsSync(join(directory, "dist/alias-r.mjs")), false);
  }
  rejectAliases("src/client.ts", "src/alias-c.ts");
  rejectAliases("src/alias-r.ts", "src/room.ts");

  // Keep the entries distinct and import the opposite entry through its hard link.
  for (const [entry, imported] of [[client, "alias-r"], [room, "alias-c"]] as const) {
    const original = readFileSync(entry, "utf8");
    writeFileSync(entry, `import * as opposite from './${imported}.js';\nexport { opposite };\n${original}`);
    rejectAliases("src/client.ts", "src/room.ts");
    writeFileSync(entry, original);
  }

  // Each entry may use its own alias and both may import shared.ts.
  call(directory, [
    "bundle",
    "--client", "src/alias-c.ts",
    "--client-out", "dist/client.mjs",
    "--room", "src/alias-r.ts",
    "--room-out", "dist/room.mjs"
  ]);
  assert.equal(readFileSync(join(directory, "dist/client.mjs"), "utf8").includes("VRATA_SAME_MODULE_MARKER"), false);
  assert.equal(readFileSync(join(directory, "dist/room.mjs"), "utf8").includes("VRATA_SAME_MODULE_MARKER"), true);

  // Distinct source files compiling to identical bundled JS -> rejected before emitting bundles.
  writeFileSync(join(directory, "src/dup-client.ts"), "export { BOARD_CHANNEL, formatMove } from './shared.js';\n");
  writeFileSync(join(directory, "src/dup-room.ts"), "export { BOARD_CHANNEL, formatMove } from './shared.js';\n");
  assert.deepEqual(
    call(directory, [
      "bundle",
      "--client", "src/dup-client.ts",
      "--client-out", "dist/dup-c.mjs",
      "--room", "src/dup-room.ts",
      "--room-out", "dist/dup-r.mjs"
    ], 3).error,
    { code: "invalid_module" }
  );
  assert.equal(existsSync(join(directory, "dist/dup-c.mjs")), false);
  assert.equal(existsSync(join(directory, "dist/dup-r.mjs")), false);

  // Packing the same bundled module for both client and room is rejected without writing output.
  call(directory, ["bundle", "--client", "src/client.ts", "--client-out", "dist/client.mjs"]);
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "manifest.json",
      "--client", "dist/client.mjs",
      "--room", "dist/client.mjs",
      "--out", "dist/same-pack.vrata-plugin.json"
    ], 3).error,
    { code: "invalid_module" }
  );
  assert.equal(existsSync(join(directory, "dist/same-pack.vrata-plugin.json")), false);

  writeFileSync(join(directory, "dist/room-copy.mjs"), readFileSync(join(directory, "dist/client.mjs")));
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "manifest.json",
      "--client", "dist/client.mjs",
      "--room", "dist/room-copy.mjs",
      "--out", "dist/copy-pack.vrata-plugin.json"
    ], 3).error,
    { code: "invalid_module" }
  );
  assert.equal(existsSync(join(directory, "dist/copy-pack.vrata-plugin.json")), false);
}));

test("CLI enforces unified v2 manifest limit and delivers a maximum permissible client package", () => temporary(directory => {
  mkdirSync(join(directory, "dist"), { recursive: true });
  const smallClient = "export const ok = 1;\n";
  writeFileSync(join(directory, "dist/small.mjs"), smallClient);

  // Manifest file > manifestBytes -> manifest_too_large.
  const overFileManifest = makeCliV2ManifestWithBytes(ROOM_PLUGIN_V2_LIMITS.manifestBytes + 1);
  writeFileSync(join(directory, "over-file.manifest.json"), JSON.stringify(overFileManifest));
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "over-file.manifest.json",
      "--client", "dist/small.mjs",
      "--out", "dist/over-file.vrata-plugin.json"
    ], 3).error,
    { code: "manifest_too_large" }
  );
  assert.equal(existsSync(join(directory, "dist/over-file.vrata-plugin.json")), false);

  // Manifest input <= manifestBytes whose complete manifest with clientSha256 exceeds manifestBytes -> artifact_too_large.
  const clientHashOverhead = `,"clientSha256":"${"0".repeat(64)}"`.length;
  const overAfterHashInput = makeCliV2ManifestWithBytes(ROOM_PLUGIN_V2_LIMITS.manifestBytes - clientHashOverhead + 1);
  writeFileSync(join(directory, "over-hash.manifest.json"), JSON.stringify(overAfterHashInput));
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "over-hash.manifest.json",
      "--client", "dist/small.mjs",
      "--out", "dist/over-hash.vrata-plugin.json"
    ], 3).error,
    { code: "artifact_too_large" }
  );
  assert.equal(existsSync(join(directory, "dist/over-hash.vrata-plugin.json")), false);

  // Artifact with embedded > manifestBytes manifest is rejected by validate and extract-client.
  const overEmbeddedArtifact = JSON.stringify({
    manifest: { ...overAfterHashInput, clientSha256: sha(smallClient) },
    client: smallClient
  });
  writeFileSync(join(directory, "dist/over-manifest-artifact.vrata-plugin.json"), overEmbeddedArtifact);
  assert.deepEqual(call(directory, ["validate", "dist/over-manifest-artifact.vrata-plugin.json"], 3).error, { code: "artifact_too_large" });
  assert.deepEqual(
    call(directory, [
      "extract-client",
      "--artifact", "dist/over-manifest-artifact.vrata-plugin.json",
      "--out", "dist/over-manifest-client.json"
    ], 3).error,
    { code: "artifact_too_large" }
  );
  assert.equal(existsSync(join(directory, "dist/over-manifest-client.json")), false);

  // Maximum permissible client-only v2 package (1 MiB) round-trips through pack, validate, extract-client and validate --client-part.
  const maxClientManifest = {
    schemaVersion: 2,
    sdkApiVersion: 2,
    id: "max-client-cli",
    version: "1.0.0",
    displayName: "Max client CLI",
    configSchema: {}
  };
  writeFileSync(join(directory, "max.manifest.json"), JSON.stringify(maxClientManifest));
  writeFileSync(join(directory, "dist/probe.mjs"), "/**/export const ok = 1;");
  const probe = call(directory, [
    "pack",
    "--manifest", "max.manifest.json",
    "--client", "dist/probe.mjs",
    "--out", "dist/probe.vrata-plugin.json"
  ]);
  const maxPad = ROOM_PLUGIN_LIMITS.artifactBytes - probe.bytes;
  const maxClientSource = `/*${"a".repeat(maxPad)}*/export const ok = 1;`;
  writeFileSync(join(directory, "dist/max-client.mjs"), maxClientSource);

  const packed = call(directory, [
    "pack",
    "--manifest", "max.manifest.json",
    "--client", "dist/max-client.mjs",
    "--out", "dist/max.vrata-plugin.json"
  ]);
  assert.equal(packed.bytes, ROOM_PLUGIN_LIMITS.artifactBytes);

  const validated = call(directory, ["validate", "dist/max.vrata-plugin.json"]);
  assert.equal(validated.artifactSha256, packed.artifactSha256);
  assert.equal(validated.bytes, ROOM_PLUGIN_LIMITS.artifactBytes);

  const extracted = call(directory, [
    "extract-client",
    "--artifact", "dist/max.vrata-plugin.json",
    "--out", "dist/max.client.vrata-plugin.json"
  ]);
  assert.ok(extracted.bytes > ROOM_PLUGIN_LIMITS.artifactBytes);
  assert.equal(extracted.bytes, ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes - 1);

  const validatedClientPart = call(directory, [
    "validate",
    "--client-part", "dist/max.client.vrata-plugin.json",
    "--expected-source-sha256", packed.artifactSha256,
    "--expected-client-sha256", packed.clientSha256,
    "--expected-part-sha256", extracted.clientPartSha256
  ]);
  assert.equal(validatedClientPart.bytes, extracted.bytes);
  assert.equal(validatedClientPart.clientSha256, packed.clientSha256);

  // Over-limit client-only artifact (+1 byte) is rejected by pack.
  writeFileSync(join(directory, "dist/over-client.mjs"), `/*${"a".repeat(maxPad + 1)}*/export const ok = 1;`);
  assert.deepEqual(
    call(directory, [
      "pack",
      "--manifest", "max.manifest.json",
      "--client", "dist/over-client.mjs",
      "--out", "dist/over.vrata-plugin.json"
    ], 3).error,
    { code: "artifact_too_large" }
  );
  assert.equal(existsSync(join(directory, "dist/over.vrata-plugin.json")), false);

  // Maximal 1 MiB artifact without trailing LF extracts to exact clientEnvelopeBytes and passes CLI client-part validation.
  const maxNoNlClient = `/*${"a".repeat(maxPad + 1)}*/export const ok = 1;`;
  const maxNoNlArtifact = JSON.stringify({
    manifest: { ...maxClientManifest, clientSha256: sha(maxNoNlClient) },
    client: maxNoNlClient
  });
  assert.equal(Buffer.byteLength(maxNoNlArtifact, "utf8"), ROOM_PLUGIN_LIMITS.artifactBytes);
  writeFileSync(join(directory, "dist/max-nonl.vrata-plugin.json"), maxNoNlArtifact);
  const validatedNoNl = call(directory, ["validate", "dist/max-nonl.vrata-plugin.json"]);
  assert.equal(validatedNoNl.bytes, ROOM_PLUGIN_LIMITS.artifactBytes);
  const extractedExactMax = call(directory, [
    "extract-client",
    "--artifact", "dist/max-nonl.vrata-plugin.json",
    "--out", "dist/max-nonl.client.vrata-plugin.json"
  ]);
  assert.equal(extractedExactMax.bytes, ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes);
  const validatedExactMax = call(directory, [
    "validate",
    "--client-part", "dist/max-nonl.client.vrata-plugin.json",
    "--expected-source-sha256", validatedNoNl.artifactSha256,
    "--expected-client-sha256", validatedNoNl.clientSha256,
    "--expected-part-sha256", extractedExactMax.clientPartSha256
  ]);
  assert.equal(validatedExactMax.bytes, ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes);

  // Client part exceeding clientEnvelopeBytes by 1 byte is rejected by CLI.
  const exactMaxBytes = readFileSync(join(directory, "dist/max-nonl.client.vrata-plugin.json"));
  writeFileSync(join(directory, "dist/over-client-part.vrata-plugin.json"), Buffer.concat([exactMaxBytes, Buffer.from(" ")]));
  assert.deepEqual(
    call(directory, ["validate", "--client-part", "dist/over-client-part.vrata-plugin.json"], 3).error,
    { code: "artifact_too_large" }
  );
}));

test("CLI refuses to write to coinciding destination paths and preserves original files", () => temporary(directory => {
  const serverMarker = "VRATA_PRESERVE_ORIGINAL_SERVER_MARKER";
  writeTwoPartProject(directory, serverMarker);
  symlinkSync(join(directory, "dist"), join(directory, "dist-link"));
  symlinkSync(join(directory, "src"), join(directory, "src-link"));

  const existingPath = join(directory, "dist/existing.mjs");
  const existingContent = "export const original = 'KEEP_ME';\n";
  writeFileSync(existingPath, existingContent);
  linkSync(existingPath, join(directory, "dist/existing-hl.mjs"));
  symlinkSync(existingPath, join(directory, "dist/existing-sym.mjs"));

  const originalClientSrc = readFileSync(join(directory, "src/client.ts"), "utf8");
  const originalRoomSrc = readFileSync(join(directory, "src/room.ts"), "utf8");
  const originalSharedSrc = readFileSync(join(directory, "src/shared.ts"), "utf8");
  const originalManifest = readFileSync(join(directory, "manifest.json"), "utf8");

  // Coinciding --client-out and --room-out (lexical, symlinked parent dir, hard link) preserve existing file.
  for (const [clientOut, roomOut] of [
    ["dist/existing.mjs", "./dist/existing.mjs"],
    ["dist/existing.mjs", "dist-link/existing.mjs"],
    ["dist/existing.mjs", "dist/existing-hl.mjs"]
  ] as const) {
    assert.deepEqual(
      call(directory, [
        "bundle",
        "--client", "src/client.ts",
        "--client-out", clientOut,
        "--room", "src/room.ts",
        "--room-out", roomOut
      ], 2).error,
      { code: "cli_usage" }
    );
    assert.equal(readFileSync(existingPath, "utf8"), existingContent);
  }

  // Symlink as --room-out fails before touching --client-out, preserving the existing file.
  assert.deepEqual(
    call(directory, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "dist/existing.mjs",
      "--room", "src/room.ts",
      "--room-out", "dist/existing-sym.mjs"
    ], 4).error,
    { code: "output_not_regular" }
  );
  assert.equal(readFileSync(existingPath, "utf8"), existingContent);

  // Bundle outputs coinciding with source entry or imported dependency preserve all original files.
  assert.deepEqual(
    call(directory, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "src-link/client.ts"
    ], 2).error,
    { code: "cli_usage" }
  );
  assert.equal(readFileSync(join(directory, "src/client.ts"), "utf8"), originalClientSrc);

  assert.deepEqual(
    call(directory, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "dist/existing.mjs",
      "--room", "src/room.ts",
      "--room-out", "src-link/shared.ts"
    ], 2).error,
    { code: "cli_usage" }
  );
  assert.equal(readFileSync(join(directory, "src/shared.ts"), "utf8"), originalSharedSrc);
  assert.equal(readFileSync(existingPath, "utf8"), existingContent);
  assert.equal(readFileSync(join(directory, "src/room.ts"), "utf8"), originalRoomSrc);

  // Produce valid bundles and verify pack refuses outputs coinciding with manifest, client or room.
  call(directory, [
    "bundle",
    "--client", "src/client.ts",
    "--client-out", "dist/client.mjs",
    "--room", "src/room.ts",
    "--room-out", "dist/room.mjs"
  ]);
  const clientBundle = readFileSync(join(directory, "dist/client.mjs"), "utf8");
  const roomBundle = readFileSync(join(directory, "dist/room.mjs"), "utf8");

  for (const outPath of ["./manifest.json", "dist-link/client.mjs", "dist-link/room.mjs"]) {
    assert.deepEqual(
      call(directory, [
        "pack",
        "--manifest", "manifest.json",
        "--client", "dist/client.mjs",
        "--room", "dist/room.mjs",
        "--out", outPath
      ], 2).error,
      { code: "cli_usage" }
    );
  }
  assert.equal(readFileSync(join(directory, "manifest.json"), "utf8"), originalManifest);
  assert.equal(readFileSync(join(directory, "dist/client.mjs"), "utf8"), clientBundle);
  assert.equal(readFileSync(join(directory, "dist/room.mjs"), "utf8"), roomBundle);

  // extract-client refuses to overwrite its source artifact (directly or through a symlinked directory).
  call(directory, [
    "pack",
    "--manifest", "manifest.json",
    "--client", "dist/client.mjs",
    "--room", "dist/room.mjs",
    "--out", "dist/valid.vrata-plugin.json"
  ]);
  const originalArtifact = readFileSync(join(directory, "dist/valid.vrata-plugin.json"), "utf8");
  assert.equal(originalArtifact.includes(serverMarker), true);
  for (const outPath of ["dist/valid.vrata-plugin.json", "dist-link/valid.vrata-plugin.json"]) {
    assert.deepEqual(
      call(directory, [
        "extract-client",
        "--artifact", "dist/valid.vrata-plugin.json",
        "--out", outPath
      ], 2).error,
      { code: "cli_usage" }
    );
    assert.equal(readFileSync(join(directory, "dist/valid.vrata-plugin.json"), "utf8"), originalArtifact);
  }

  // v1 bundle and pack also refuse overwriting their input files through symlinked directories.
  const v1Dir = join(directory, "v1");
  mkdirSync(v1Dir);
  author(v1Dir);
  symlinkSync(v1Dir, join(directory, "v1-link"));
  const v1Entry = readFileSync(join(v1Dir, "entry.ts"), "utf8");
  const v1Manifest = readFileSync(join(v1Dir, "manifest.json"), "utf8");
  assert.deepEqual(
    call(directory, ["bundle", "--entry", "v1/entry.ts", "--out", "v1-link/entry.ts", "--root", "v1"], 2).error,
    { code: "cli_usage" }
  );
  assert.equal(readFileSync(join(v1Dir, "entry.ts"), "utf8"), v1Entry);
  call(directory, ["bundle", "--entry", "v1/entry.ts", "--out", "v1/entry.bundle.mjs", "--root", "v1"]);
  const v1Bundled = readFileSync(join(v1Dir, "entry.bundle.mjs"), "utf8");
  for (const outPath of ["v1-link/manifest.json", "v1-link/entry.bundle.mjs"]) {
    assert.deepEqual(
      call(directory, ["pack", "--manifest", "v1/manifest.json", "--entry", "v1/entry.bundle.mjs", "--out", outPath], 2).error,
      { code: "cli_usage" }
    );
  }
  assert.equal(readFileSync(join(v1Dir, "manifest.json"), "utf8"), v1Manifest);
  assert.equal(readFileSync(join(v1Dir, "entry.bundle.mjs"), "utf8"), v1Bundled);
}));

function callWithPreload(cwd: string, preload: string, args: string[], expected = 0): Record<string, any> {
  const result = spawnSync(process.execPath, ["--require", preload, cli, ...args], { cwd, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  assert.equal(result.stderr, "", "source/paths/diagnostics must not escape through stderr");
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  const output = JSON.parse(lines[0]!);
  assert.equal(output.ok, expected === 0);
  return output;
}

function isDirectoryCaseSensitive(directory: string): boolean {
  const lower = join(directory, ".vrata-case-probe-a");
  const upper = join(directory, ".vrata-case-probe-A");
  writeFileSync(lower, "probe");
  try {
    return !existsSync(upper);
  } finally {
    rmSync(lower, { force: true });
  }
}

type ProbeMutationEntry = { op: "open" | "unlink"; rel: string };
type MutationLogEntry =
  | ProbeMutationEntry
  | { op: "rename"; src: string | null; dst: string | null };

function readMutationLog(logPath: string): MutationLogEntry[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line) as MutationLogEntry);
}

function assertOnlyProbeTempMutations(logPath: string): ProbeMutationEntry[] {
  const entries = readMutationLog(logPath);
  const result: ProbeMutationEntry[] = [];
  for (const entry of entries) {
    if (entry.op === "rename") {
      assert.fail(`refusal must not rename into target directory: ${JSON.stringify(entry)}`);
    }
    assert.equal(
      basename(entry.rel).startsWith(".vrata-plugin-check-"),
      true,
      `refusal must only touch temporary probe names, got: ${entry.rel}`
    );
    result.push(entry);
  }
  return result;
}

function writeFsRulesSimulator(
  scriptPath: string,
  options: {
    targetRoot: string;
    mode: "case-sensitive" | "case-insensitive" | "nfd";
    renameLogPath: string;
    mutationLogPath?: string;
    preserveRealpathCase?: boolean;
    maxNameBytes?: number;
    failOpenCode?: string;
    sameProbeFileId?: boolean;
    failUnlinkCalls?: number[];
  }
): void {
  writeFileSync(scriptPath, `
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const targetRoot = ${JSON.stringify(options.targetRoot)};
const mode = ${JSON.stringify(options.mode)};
const renameLogPath = ${JSON.stringify(options.renameLogPath)};
const mutationLogPath = ${JSON.stringify(options.mutationLogPath ?? null)};
const preserveRealpathCase = ${JSON.stringify(Boolean(options.preserveRealpathCase))};
const maxNameBytes = ${JSON.stringify(options.maxNameBytes ?? null)};
const failOpenCode = ${JSON.stringify(options.failOpenCode ?? null)};
const sameProbeFileId = ${JSON.stringify(options.sameProbeFileId ?? false)};
const failUnlinkCalls = new Set(${JSON.stringify(options.failUnlinkCalls ?? [])});
let unlinkCount = 0;

function foldSegment(segment) {
  if (mode === "case-insensitive") return segment.toLowerCase();
  if (mode === "nfd") return segment.normalize("NFD");
  return segment;
}

function getRelativeInsideTarget(raw) {
  if (typeof raw !== "string") return null;
  const abs = path.resolve(raw);
  const rel = path.relative(targetRoot, abs);
  if (rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) {
    return rel;
  }
  return null;
}

function resolveRelativeInsideTarget(raw) {
  const direct = getRelativeInsideTarget(raw);
  if (direct !== null) return direct;
  if (typeof raw !== "string") return null;
  try {
    const realParent = fs.realpathSync(path.dirname(path.resolve(raw)));
    return getRelativeInsideTarget(path.join(realParent, path.basename(raw)));
  } catch {
    return null;
  }
}

function mapPath(raw) {
  const rel = getRelativeInsideTarget(raw);
  if (rel === null) return raw;
  if (rel === "") return targetRoot;
  const segments = rel.split(path.sep).map(foldSegment);
  return path.join(targetRoot, ...segments);
}

function checkNameLength(raw) {
  if (maxNameBytes === null || typeof raw !== "string") return;
  const rel = resolveRelativeInsideTarget(raw);
  if (rel === null || rel === "") return;
  const name = path.basename(raw);
  if (Buffer.byteLength(name, "utf8") > maxNameBytes) {
    const err = new Error("ENAMETOOLONG");
    err.code = "ENAMETOOLONG";
    throw err;
  }
}

const origOpen = fsp.open;
const origLstat = fsp.lstat;
const origStat = fsp.stat;
const origRealpath = fsp.realpath;
const origRename = fsp.rename;
const origUnlink = fsp.unlink;

fsp.open = async function(p, ...args) {
  const rel = resolveRelativeInsideTarget(p);
  if (mutationLogPath !== null && rel !== null) {
    fs.appendFileSync(mutationLogPath, JSON.stringify({ op: "open", rel }) + "\\n");
  }
  checkNameLength(p);
  if (failOpenCode !== null && rel !== null) {
    const err = new Error(failOpenCode);
    err.code = failOpenCode;
    throw err;
  }
  const handle = await origOpen(mapPath(p), ...args);
  if (sameProbeFileId && rel !== null && path.basename(rel).startsWith(".vrata-plugin-check-")) {
    const stat = handle.stat.bind(handle);
    handle.stat = async (...options) => Object.assign(await stat(...options), { dev: 1n, ino: 1n });
  }
  return handle;
};
fsp.lstat = async function(p, ...args) {
  checkNameLength(p);
  return origLstat(mapPath(p), ...args);
};
fsp.stat = async function(p, ...args) {
  checkNameLength(p);
  return origStat(mapPath(p), ...args);
};
fsp.realpath = async function(p, ...args) {
  const rel = getRelativeInsideTarget(p);
  const real = await origRealpath(mapPath(p), ...args);
  if (preserveRealpathCase && rel !== null) {
    return path.resolve(p);
  }
  return real;
};
fsp.rename = async function(src, dst, ...args) {
  if (mutationLogPath !== null) {
    const srcRel = resolveRelativeInsideTarget(src);
    const dstRel = resolveRelativeInsideTarget(dst);
    if (srcRel !== null || dstRel !== null) {
      fs.appendFileSync(mutationLogPath, JSON.stringify({ op: "rename", src: srcRel, dst: dstRel }) + "\\n");
    }
  }
  checkNameLength(src);
  checkNameLength(dst);
  fs.appendFileSync(renameLogPath, String(dst) + "\\n");
  return origRename(mapPath(src), mapPath(dst), ...args);
};
fsp.unlink = async function(p, ...args) {
  const rel = resolveRelativeInsideTarget(p);
  if (mutationLogPath !== null && rel !== null) {
    fs.appendFileSync(mutationLogPath, JSON.stringify({ op: "unlink", rel }) + "\\n");
  }
  if (rel !== null) {
    unlinkCount += 1;
    if (failUnlinkCalls.has(unlinkCount)) {
      const err = new Error("EACCES");
      err.code = "EACCES";
      throw err;
    }
  }
  return origUnlink(mapPath(p), ...args);
};
require("node:module").syncBuiltinESMExports();
`);
}

test("CLI preserves distinct case-differing output names on case-sensitive filesystems", () => temporary(directory => {
  const realDir = realpathSync(directory);
  const serverMarker = "VRATA_CASE_SENSITIVE_SERVER_MARKER";
  writeTwoPartProject(realDir, serverMarker);

  if (isDirectoryCaseSensitive(realDir)) {
    const bundled = call(realDir, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "dist/Bundle.mjs",
      "--room", "src/room.ts",
      "--room-out", "dist/bundle.mjs"
    ]);
    assert.deepEqual(readdirSync(join(realDir, "dist")).sort(), ["Bundle.mjs", "bundle.mjs"]);
    const clientBundle = readFileSync(join(realDir, "dist/Bundle.mjs"), "utf8");
    const roomBundle = readFileSync(join(realDir, "dist/bundle.mjs"), "utf8");
    assert.equal(bundled.clientSha256, sha(clientBundle));
    assert.equal(bundled.roomSha256, sha(roomBundle));
    assert.equal(clientBundle.includes(serverMarker), false);
    assert.equal(roomBundle.includes(serverMarker), true);
    assert.notEqual(clientBundle, roomBundle);

    const packed = call(realDir, [
      "pack",
      "--manifest", "manifest.json",
      "--client", "dist/Bundle.mjs",
      "--room", "dist/bundle.mjs",
      "--out", "dist/case-sensitive.vrata-plugin.json"
    ]);
    assert.equal(packed.clientSha256, bundled.clientSha256);
    assert.equal(packed.roomSha256, bundled.roomSha256);
    call(realDir, ["validate", "dist/case-sensitive.vrata-plugin.json"]);

    // Distinct case-differing directories on a case-sensitive filesystem also keep identical basenames separate.
    mkdirSync(join(realDir, "dist/Out"));
    mkdirSync(join(realDir, "dist/out"));
    const splitDirBundled = call(realDir, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "dist/Out/module.mjs",
      "--room", "src/room.ts",
      "--room-out", "dist/out/module.mjs"
    ]);
    assert.deepEqual(readdirSync(join(realDir, "dist/Out")), ["module.mjs"]);
    assert.deepEqual(readdirSync(join(realDir, "dist/out")), ["module.mjs"]);
    const upperDirClient = readFileSync(join(realDir, "dist/Out/module.mjs"), "utf8");
    const lowerDirRoom = readFileSync(join(realDir, "dist/out/module.mjs"), "utf8");
    assert.equal(splitDirBundled.clientSha256, sha(upperDirClient));
    assert.equal(splitDirBundled.roomSha256, sha(lowerDirRoom));
    assert.equal(upperDirClient.includes(serverMarker), false);
    assert.equal(lowerDirRoom.includes(serverMarker), true);
  } else {
    assert.deepEqual(
      call(realDir, [
        "bundle",
        "--client", "src/client.ts",
        "--client-out", "dist/Bundle.mjs",
        "--room", "src/room.ts",
        "--room-out", "dist/bundle.mjs"
      ], 2).error,
      { code: "cli_usage" }
    );
    assert.deepEqual(readdirSync(join(realDir, "dist")), []);
  }
}));

test("CLI detects colliding new output names under target filesystem rules before writing", () => temporary(directory => {
  const realDir = realpathSync(directory);
  const serverMarker = "VRATA_FS_COLLISION_SERVER_MARKER";
  writeTwoPartProject(realDir, serverMarker);

  // Case-insensitive target filesystem (including realpath preserving requested directory case).
  const ciRoot = join(realDir, "ci-root");
  mkdirSync(join(ciRoot, "sub"), { recursive: true });
  writeFileSync(join(ciRoot, "keep.txt"), "KEEP_UNTOUCHED");
  symlinkSync(ciRoot, join(realDir, "ci-link"));
  const ciRenameLog = join(realDir, "ci-renames.log");
  const ciMutationLog = join(realDir, "ci-mutations.log");
  const ciPreload = join(realDir, "ci-fs.cjs");
  writeFsRulesSimulator(ciPreload, {
    targetRoot: ciRoot,
    mode: "case-insensitive",
    renameLogPath: ciRenameLog,
    mutationLogPath: ciMutationLog,
    preserveRealpathCase: true
  });

  for (const [clientOut, roomOut] of [
    ["ci-root/Bundle.mjs", "ci-root/bundle.mjs"],
    ["ci-root/Bundle.mjs", "ci-link/bundle.mjs"],
    ["ci-root/Sub/out.mjs", "ci-root/sub/out.mjs"],
    ["ci-root/Sub/Out.mjs", "ci-root/sub/out.mjs"]
  ] as const) {
    rmSync(ciMutationLog, { force: true });
    assert.deepEqual(
      callWithPreload(realDir, ciPreload, [
        "bundle",
        "--client", "src/client.ts",
        "--client-out", clientOut,
        "--room", "src/room.ts",
        "--room-out", roomOut
      ], 2).error,
      { code: "cli_usage" }
    );
    assert.equal(existsSync(ciRenameLog), false, `must reject colliding pair (${clientOut}, ${roomOut}) before writing`);
    assertOnlyProbeTempMutations(ciMutationLog);
  }
  assert.deepEqual(readdirSync(ciRoot).sort(), ["keep.txt", "sub"]);
  assert.deepEqual(readdirSync(join(ciRoot, "sub")), []);
  assert.equal(readFileSync(join(ciRoot, "keep.txt"), "utf8"), "KEEP_UNTOUCHED");

  // Positive: distinct new names on the same case-insensitive filesystem succeed and leave no probe files behind.
  const ciBundled = callWithPreload(realDir, ciPreload, [
    "bundle",
    "--client", "src/client.ts",
    "--client-out", "ci-root/Client.mjs",
    "--room", "src/room.ts",
    "--room-out", "ci-root/Room.mjs"
  ]);
  assert.deepEqual(readdirSync(ciRoot).sort(), ["client.mjs", "keep.txt", "room.mjs", "sub"]);
  const ciClient = readFileSync(join(ciRoot, "client.mjs"), "utf8");
  const ciRoom = readFileSync(join(ciRoot, "room.mjs"), "utf8");
  assert.equal(ciBundled.clientSha256, sha(ciClient));
  assert.equal(ciBundled.roomSha256, sha(ciRoom));
  assert.equal(ciClient.includes(serverMarker), false);
  assert.equal(ciRoom.includes(serverMarker), true);
  assert.equal(readFileSync(join(ciRoot, "keep.txt"), "utf8"), "KEEP_UNTOUCHED");

  // Unicode-normalizing target filesystem (NFC vs NFD, as on HFS+/APFS).
  const nfdRoot = join(realDir, "nfd-root");
  mkdirSync(nfdRoot);
  const nfdRenameLog = join(realDir, "nfd-renames.log");
  const nfdMutationLog = join(realDir, "nfd-mutations.log");
  const nfdPreload = join(realDir, "nfd-fs.cjs");
  writeFsRulesSimulator(nfdPreload, {
    targetRoot: nfdRoot,
    mode: "nfd",
    renameLogPath: nfdRenameLog,
    mutationLogPath: nfdMutationLog
  });

  assert.deepEqual(
    callWithPreload(realDir, nfdPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "nfd-root/caf\u00e9.mjs",
      "--room", "src/room.ts",
      "--room-out", "nfd-root/cafe\u0301.mjs"
    ], 2).error,
    { code: "cli_usage" }
  );
  assert.equal(existsSync(nfdRenameLog), false);
  const nfdEntries = assertOnlyProbeTempMutations(nfdMutationLog);
  assert.equal(nfdEntries.filter(entry => entry.op === "open").length, 2);
  assert.equal(nfdEntries.filter(entry => entry.op === "unlink").length, 1);
  assert.deepEqual(readdirSync(nfdRoot), []);

  const nfdBundled = callWithPreload(realDir, nfdPreload, [
    "bundle",
    "--client", "src/client.ts",
    "--client-out", "nfd-root/caf\u00e9-client.mjs",
    "--room", "src/room.ts",
    "--room-out", "nfd-root/caf\u00e9-room.mjs"
  ]);
  assert.deepEqual(readdirSync(nfdRoot).sort(), ["cafe\u0301-client.mjs", "cafe\u0301-room.mjs"]);
  const nfdClient = readFileSync(join(nfdRoot, "cafe\u0301-client.mjs"), "utf8");
  const nfdRoom = readFileSync(join(nfdRoot, "cafe\u0301-room.mjs"), "utf8");
  assert.equal(nfdBundled.clientSha256, sha(nfdClient));
  assert.equal(nfdBundled.roomSha256, sha(nfdRoom));
  assert.equal(nfdClient.includes(serverMarker), false);
  assert.equal(nfdRoom.includes(serverMarker), true);
}));

test("CLI probes two outputs using only temporary names and aborts without touching final paths on matching IDs, name limits or cleanup errors", () => temporary(directory => {
  const realDir = realpathSync(directory);
  const serverMarker = "VRATA_TEMP_PROBE_ONLY_SERVER_MARKER";
  writeTwoPartProject(realDir, serverMarker);

  // Both exclusive opens succeed, so both paths need cleanup even when stat reports the same identity.
  const sameIdRoot = join(realDir, "same-id-root");
  mkdirSync(sameIdRoot);
  const sameIdPreload = join(realDir, "same-id-fs.cjs");
  const sameIdMutationLog = join(realDir, "same-id-mutations.log");
  const sameIdRenameLog = join(realDir, "same-id-renames.log");
  writeFsRulesSimulator(sameIdPreload, {
    targetRoot: sameIdRoot,
    mode: "case-sensitive",
    renameLogPath: sameIdRenameLog,
    mutationLogPath: sameIdMutationLog,
    sameProbeFileId: true
  });
  assert.deepEqual(
    callWithPreload(realDir, sameIdPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "same-id-root/client.mjs",
      "--room", "src/room.ts",
      "--room-out", "same-id-root/room.mjs"
    ], 2).error,
    { code: "cli_usage" }
  );
  assert.equal(existsSync(sameIdRenameLog), false);
  const sameIdEntries = assertOnlyProbeTempMutations(sameIdMutationLog);
  const opened = sameIdEntries.filter(entry => entry.op === "open").map(entry => entry.rel);
  const removed = sameIdEntries.filter(entry => entry.op === "unlink").map(entry => entry.rel);
  assert.equal(opened.length, 2);
  assert.notEqual(opened[0], opened[1]);
  assert.deepEqual(removed.sort(), opened.sort());
  assert.deepEqual(readdirSync(sameIdRoot), []);

  // Name length limit: temporary probe exceeds NAME_MAX -> fail safely without touching final destination paths.
  const longRoot = join(realDir, "long-root");
  mkdirSync(longRoot);
  writeFileSync(join(longRoot, "keep.txt"), "KEEP_LONG");
  const longRenameLog = join(realDir, "long-renames.log");
  const longMutationLog = join(realDir, "long-mutations.log");
  const longPreload = join(realDir, "long-ci-fs.cjs");
  writeFsRulesSimulator(longPreload, {
    targetRoot: longRoot,
    mode: "case-insensitive",
    renameLogPath: longRenameLog,
    mutationLogPath: longMutationLog,
    maxNameBytes: 64
  });

  const longCollidingA = `${"a".repeat(40)}.mjs`;
  const longCollidingB = `${"A".repeat(40)}.mjs`;
  assert.deepEqual(
    callWithPreload(realDir, longPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", `long-root/${longCollidingA}`,
      "--room", "src/room.ts",
      "--room-out", `long-root/${longCollidingB}`
    ], 4).error,
    { code: "io_error" }
  );
  assert.equal(existsSync(longRenameLog), false);
  const longCollidingEntries = assertOnlyProbeTempMutations(longMutationLog);
  assert.equal(longCollidingEntries.filter(entry => entry.op === "open").length, 1);
  assert.equal(longCollidingEntries.filter(entry => entry.op === "unlink").length, 0);
  assert.deepEqual(readdirSync(longRoot), ["keep.txt"]);

  const longClientName = `${"c".repeat(40)}.mjs`;
  const longRoomName = `${"r".repeat(40)}.mjs`;
  rmSync(longMutationLog, { force: true });
  assert.deepEqual(
    callWithPreload(realDir, longPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", `long-root/${longClientName}`,
      "--room", "src/room.ts",
      "--room-out", `long-root/${longRoomName}`
    ], 4).error,
    { code: "io_error" }
  );
  assert.equal(existsSync(longRenameLog), false);
  const longDistinctEntries = assertOnlyProbeTempMutations(longMutationLog);
  assert.equal(longDistinctEntries.filter(entry => entry.op === "open").length, 1);
  assert.equal(longDistinctEntries.filter(entry => entry.op === "unlink").length, 0);
  assert.deepEqual(readdirSync(longRoot), ["keep.txt"]);

  // Asymmetric lengths: first temporary probe succeeds, second hits ENAMETOOLONG -> first temp is cleaned up, final paths stay untouched.
  rmSync(longMutationLog, { force: true });
  assert.deepEqual(
    callWithPreload(realDir, longPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "long-root/client.mjs",
      "--room", "src/room.ts",
      "--room-out", `long-root/${longRoomName}`
    ], 4).error,
    { code: "io_error" }
  );
  assert.equal(existsSync(longRenameLog), false);
  const asymEntries = assertOnlyProbeTempMutations(longMutationLog);
  const asymOpens = asymEntries.filter(entry => entry.op === "open");
  const asymUnlinks = asymEntries.filter(entry => entry.op === "unlink");
  assert.equal(asymOpens.length, 2);
  assert.deepEqual(asymUnlinks.map(entry => entry.rel), [asymOpens[0]!.rel]);
  assert.deepEqual(readdirSync(longRoot), ["keep.txt"]);

  // Positive: short distinct names whose temporary probes fit within NAME_MAX succeed on the same directory.
  const shortBundled = callWithPreload(realDir, longPreload, [
    "bundle",
    "--client", "src/client.ts",
    "--client-out", "long-root/c.mjs",
    "--room", "src/room.ts",
    "--room-out", "long-root/r.mjs"
  ]);
  assert.deepEqual(readdirSync(longRoot).sort(), ["c.mjs", "keep.txt", "r.mjs"]);
  const shortClient = readFileSync(join(longRoot, "c.mjs"), "utf8");
  const shortRoom = readFileSync(join(longRoot, "r.mjs"), "utf8");
  assert.equal(shortBundled.clientSha256, sha(shortClient));
  assert.equal(shortBundled.roomSha256, sha(shortRoom));
  assert.equal(shortClient.includes(serverMarker), false);
  assert.equal(shortRoom.includes(serverMarker), true);
  assert.equal(readFileSync(join(longRoot, "keep.txt"), "utf8"), "KEEP_LONG");

  // Cleanup error on the 1st of 2 created temporary files: still removes the 2nd temp file, reports io_error and aborts packaging without touching final paths.
  const cleanupFirstRoot = join(realDir, "cleanup-first-root");
  mkdirSync(cleanupFirstRoot);
  writeFileSync(join(cleanupFirstRoot, "keep.txt"), "KEEP_CLEANUP_1");
  const cleanupFirstRenameLog = join(realDir, "cleanup-first-renames.log");
  const cleanupFirstMutationLog = join(realDir, "cleanup-first-mutations.log");
  const cleanupFirstPreload = join(realDir, "cleanup-first-fs.cjs");
  writeFsRulesSimulator(cleanupFirstPreload, {
    targetRoot: cleanupFirstRoot,
    mode: "case-sensitive",
    renameLogPath: cleanupFirstRenameLog,
    mutationLogPath: cleanupFirstMutationLog,
    failUnlinkCalls: [1]
  });

  assert.deepEqual(
    callWithPreload(realDir, cleanupFirstPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "cleanup-first-root/Client.mjs",
      "--room", "src/room.ts",
      "--room-out", "cleanup-first-root/Room.mjs"
    ], 4).error,
    { code: "io_error" }
  );
  assert.equal(existsSync(cleanupFirstRenameLog), false);
  const cleanupFirstEntries = assertOnlyProbeTempMutations(cleanupFirstMutationLog);
  const cleanupFirstOpens = cleanupFirstEntries.filter(entry => entry.op === "open");
  const cleanupFirstUnlinks = cleanupFirstEntries.filter(entry => entry.op === "unlink");
  assert.equal(cleanupFirstOpens.length, 2);
  assert.deepEqual(cleanupFirstUnlinks.map(entry => entry.rel), cleanupFirstOpens.map(entry => entry.rel));
  assert.deepEqual(readdirSync(cleanupFirstRoot).filter(name => name !== "keep.txt"), [cleanupFirstOpens[0]!.rel]);
  assert.equal(readFileSync(join(cleanupFirstRoot, "keep.txt"), "utf8"), "KEEP_CLEANUP_1");

  // Cleanup error on the 2nd of 2 created temporary files: 1st temp file is removed, io_error is reported, final paths untouched.
  const cleanupSecondRoot = join(realDir, "cleanup-second-root");
  mkdirSync(cleanupSecondRoot);
  writeFileSync(join(cleanupSecondRoot, "keep.txt"), "KEEP_CLEANUP_2");
  const cleanupSecondRenameLog = join(realDir, "cleanup-second-renames.log");
  const cleanupSecondMutationLog = join(realDir, "cleanup-second-mutations.log");
  const cleanupSecondPreload = join(realDir, "cleanup-second-fs.cjs");
  writeFsRulesSimulator(cleanupSecondPreload, {
    targetRoot: cleanupSecondRoot,
    mode: "case-sensitive",
    renameLogPath: cleanupSecondRenameLog,
    mutationLogPath: cleanupSecondMutationLog,
    failUnlinkCalls: [2]
  });

  assert.deepEqual(
    callWithPreload(realDir, cleanupSecondPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "cleanup-second-root/Client.mjs",
      "--room", "src/room.ts",
      "--room-out", "cleanup-second-root/Room.mjs"
    ], 4).error,
    { code: "io_error" }
  );
  assert.equal(existsSync(cleanupSecondRenameLog), false);
  const cleanupSecondEntries = assertOnlyProbeTempMutations(cleanupSecondMutationLog);
  const cleanupSecondOpens = cleanupSecondEntries.filter(entry => entry.op === "open");
  const cleanupSecondUnlinks = cleanupSecondEntries.filter(entry => entry.op === "unlink");
  assert.equal(cleanupSecondOpens.length, 2);
  assert.deepEqual(cleanupSecondUnlinks.map(entry => entry.rel), cleanupSecondOpens.map(entry => entry.rel));
  assert.deepEqual(readdirSync(cleanupSecondRoot).filter(name => name !== "keep.txt"), [cleanupSecondOpens[1]!.rel]);
  assert.equal(readFileSync(join(cleanupSecondRoot, "keep.txt"), "utf8"), "KEEP_CLEANUP_2");

  // Cleanup error during a colliding-names refusal reports the cleanup failure without touching final paths.
  const cleanupCollisionRoot = join(realDir, "cleanup-collision-root");
  mkdirSync(cleanupCollisionRoot);
  writeFileSync(join(cleanupCollisionRoot, "keep.txt"), "KEEP_CLEANUP_COLLISION");
  const cleanupCollisionRenameLog = join(realDir, "cleanup-collision-renames.log");
  const cleanupCollisionMutationLog = join(realDir, "cleanup-collision-mutations.log");
  const cleanupCollisionPreload = join(realDir, "cleanup-collision-fs.cjs");
  writeFsRulesSimulator(cleanupCollisionPreload, {
    targetRoot: cleanupCollisionRoot,
    mode: "case-insensitive",
    renameLogPath: cleanupCollisionRenameLog,
    mutationLogPath: cleanupCollisionMutationLog,
    failUnlinkCalls: [1]
  });

  assert.deepEqual(
    callWithPreload(realDir, cleanupCollisionPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "cleanup-collision-root/Bundle.mjs",
      "--room", "src/room.ts",
      "--room-out", "cleanup-collision-root/bundle.mjs"
    ], 4).error,
    { code: "io_error" }
  );
  assert.equal(existsSync(cleanupCollisionRenameLog), false);
  const cleanupCollisionEntries = assertOnlyProbeTempMutations(cleanupCollisionMutationLog);
  const cleanupCollisionOpens = cleanupCollisionEntries.filter(entry => entry.op === "open");
  const cleanupCollisionUnlinks = cleanupCollisionEntries.filter(entry => entry.op === "unlink");
  assert.equal(cleanupCollisionOpens.length, 2);
  assert.deepEqual(cleanupCollisionUnlinks.map(entry => entry.rel), [cleanupCollisionOpens[0]!.rel]);
  assert.deepEqual(readdirSync(cleanupCollisionRoot).filter(name => name !== "keep.txt"), [cleanupCollisionOpens[0]!.rel.toLowerCase()]);
  assert.equal(readFileSync(join(cleanupCollisionRoot, "keep.txt"), "utf8"), "KEEP_CLEANUP_COLLISION");

  // Combined name-length limit and cleanup error on the 1st created temporary file leaves final paths untouched.
  const longCleanupRoot = join(realDir, "long-cleanup-root");
  mkdirSync(longCleanupRoot);
  writeFileSync(join(longCleanupRoot, "keep.txt"), "KEEP_LONG_CLEANUP");
  const longCleanupRenameLog = join(realDir, "long-cleanup-renames.log");
  const longCleanupMutationLog = join(realDir, "long-cleanup-mutations.log");
  const longCleanupPreload = join(realDir, "long-cleanup-fs.cjs");
  writeFsRulesSimulator(longCleanupPreload, {
    targetRoot: longCleanupRoot,
    mode: "case-insensitive",
    renameLogPath: longCleanupRenameLog,
    mutationLogPath: longCleanupMutationLog,
    maxNameBytes: 64,
    failUnlinkCalls: [1]
  });

  assert.deepEqual(
    callWithPreload(realDir, longCleanupPreload, [
      "bundle",
      "--client", "src/client.ts",
      "--client-out", "long-cleanup-root/client.mjs",
      "--room", "src/room.ts",
      "--room-out", `long-cleanup-root/${longRoomName}`
    ], 4).error,
    { code: "io_error" }
  );
  assert.equal(existsSync(longCleanupRenameLog), false);
  const longCleanupEntries = assertOnlyProbeTempMutations(longCleanupMutationLog);
  const longCleanupOpens = longCleanupEntries.filter(entry => entry.op === "open");
  const longCleanupUnlinks = longCleanupEntries.filter(entry => entry.op === "unlink");
  assert.equal(longCleanupOpens.length, 2);
  assert.deepEqual(longCleanupUnlinks.map(entry => entry.rel), [longCleanupOpens[0]!.rel]);
  assert.deepEqual(readdirSync(longCleanupRoot).filter(name => name !== "keep.txt"), [longCleanupOpens[0]!.rel]);
  assert.equal(readFileSync(join(longCleanupRoot, "keep.txt"), "utf8"), "KEEP_LONG_CLEANUP");

  // Unable to open temporary probe safely (EACCES or pre-existing temp EEXIST) returns io_error without touching final paths.
  for (const failOpenCode of ["EACCES", "EEXIST"] as const) {
    const blockedRoot = join(realDir, `blocked-${failOpenCode.toLowerCase()}-root`);
    mkdirSync(blockedRoot);
    writeFileSync(join(blockedRoot, "keep.txt"), `KEEP_${failOpenCode}`);
    const blockedRenameLog = join(realDir, `blocked-${failOpenCode.toLowerCase()}-renames.log`);
    const blockedMutationLog = join(realDir, `blocked-${failOpenCode.toLowerCase()}-mutations.log`);
    const blockedPreload = join(realDir, `blocked-${failOpenCode.toLowerCase()}-fs.cjs`);
    writeFsRulesSimulator(blockedPreload, {
      targetRoot: blockedRoot,
      mode: "case-sensitive",
      renameLogPath: blockedRenameLog,
      mutationLogPath: blockedMutationLog,
      failOpenCode
    });

    assert.deepEqual(
      callWithPreload(realDir, blockedPreload, [
        "bundle",
        "--client", "src/client.ts",
        "--client-out", `blocked-${failOpenCode.toLowerCase()}-root/Client.mjs`,
        "--room", "src/room.ts",
        "--room-out", `blocked-${failOpenCode.toLowerCase()}-root/Room.mjs`
      ], 4).error,
      { code: "io_error" }
    );
    assert.equal(existsSync(blockedRenameLog), false);
    const blockedEntries = assertOnlyProbeTempMutations(blockedMutationLog);
    assert.equal(blockedEntries.filter(entry => entry.op === "open").length, 1);
    assert.equal(blockedEntries.filter(entry => entry.op === "unlink").length, 0);
    assert.deepEqual(readdirSync(blockedRoot), ["keep.txt"]);
    assert.equal(readFileSync(join(blockedRoot, "keep.txt"), "utf8"), `KEEP_${failOpenCode}`);
  }
}));

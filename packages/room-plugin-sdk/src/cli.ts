#!/usr/bin/env node
import {
  createRoomPluginArtifact,
  createRoomPluginV2Artifact,
  extractRoomPluginV2ClientArtifact,
  roomPluginSha256,
  validateAnyRoomPluginArtifact,
  validateRoomPluginV2ClientArtifact,
  type ValidatedRoomPluginArtifact,
  type ValidatedRoomPluginV2Artifact,
  type ValidatedRoomPluginV2ClientArtifact
} from "./artifact.js";
import {
  ROOM_PLUGIN_LIMITS,
  ROOM_PLUGIN_V2_LIMITS,
  type RoomPluginManifest,
  type RoomPluginV2ManifestInput
} from "./contracts.js";
import { parseRoomPluginJson } from "./data.js";
import { RoomPluginValidationError } from "./errors.js";
import { checkDistinctRoomPluginPaths, decodeRoomPluginFile, readRoomPluginFile, RoomPluginCliError, writeRoomPluginFile } from "./cli-io.js";

type Command = "bundle" | "pack" | "validate" | "extract-client" | "help";
const args = process.argv.slice(2);
const command: Command | undefined = args[0] === "--help"
  ? "help"
  : ["bundle", "pack", "validate", "extract-client"].includes(args[0] ?? "")
    ? args[0] as Command
    : undefined;

function flagKeys(): string[] {
  return args.filter((_, index) => index % 2 === 1);
}

function options(required: readonly string[], optional: readonly string[] = []): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!key || !required.includes(key) && !optional.includes(key) || Object.hasOwn(result, key) || !value || value.startsWith("--")) throw new RoomPluginCliError("cli_usage", 2);
    result[key] = value;
  }
  if (required.some(key => !Object.hasOwn(result, key))) throw new RoomPluginCliError("cli_usage", 2);
  return result;
}

function v1Summary(value: ValidatedRoomPluginArtifact): object {
  return { artifactSha256: value.artifactSha256, entrySha256: value.entrySha256, bytes: value.byteLength, entryBytes: value.entryByteLength };
}

function v2Summary(value: ValidatedRoomPluginV2Artifact): object {
  return {
    schemaVersion: value.schemaVersion,
    artifactSha256: value.artifactSha256,
    clientSha256: value.clientSha256,
    roomSha256: value.roomSha256,
    bytes: value.byteLength,
    clientBytes: value.clientByteLength,
    roomBytes: value.roomByteLength
  };
}

function clientPartSummary(value: ValidatedRoomPluginV2ClientArtifact): object {
  return {
    schemaVersion: value.schemaVersion,
    clientPartSha256: value.clientPartSha256,
    sourceArtifactSha256: value.sourceArtifactSha256,
    clientSha256: value.clientSha256,
    bytes: value.byteLength,
    clientBytes: value.clientByteLength
  };
}

async function run(): Promise<object> {
  switch (command) {
    case "help":
      if (args.length !== 1) throw new RoomPluginCliError("cli_usage", 2);
      return {
        commands: [
          "bundle --entry <file> --out <module.js> [--root <project-directory>]",
          "bundle --client <file> --client-out <client.js> [--room <file> --room-out <room.js>] [--root <project-directory>]",
          "pack --manifest <file> --entry <bundled.js> --out <artifact.vrata-plugin.json>",
          "pack --manifest <file> --client <bundled-client.js> [--room <bundled-room.js>] --out <artifact.vrata-plugin.json>",
          "validate <artifact.vrata-plugin.json>",
          "validate --client-part <client-part.vrata-plugin.json> [--expected-source-sha256 <hex>] [--expected-client-sha256 <hex>] [--expected-part-sha256 <hex>]",
          "extract-client --artifact <artifact.vrata-plugin.json> --out <client-part.vrata-plugin.json>"
        ]
      };
    case "bundle": {
      const flags = flagKeys();
      const hasEntry = flags.includes("--entry");
      const hasClient = flags.includes("--client");
      if (hasEntry && !hasClient) {
        const value = options(["--entry", "--out"], ["--root"]);
        const inputs = [value["--entry"]!];
        const outputs = [value["--out"]!];
        await checkDistinctRoomPluginPaths(outputs, inputs, false);
        // Compiler loading is exclusive to this explicit author-local command, never the API validator.
        const { bundleRoomPluginFile } = await import("./cli-bundle.js");
        const loadedSources = new Set<string>();
        const bytes = await bundleRoomPluginFile(value["--entry"]!, value["--root"], { loadedSources });
        await checkDistinctRoomPluginPaths(outputs, [...inputs, ...loadedSources], true);
        await writeRoomPluginFile(value["--out"]!, bytes);
        return { entrySha256: roomPluginSha256(bytes), bytes: bytes.byteLength };
      }
      if (hasClient && !hasEntry) {
        const value = options(["--client", "--client-out"], ["--room", "--room-out", "--root"]);
        const hasRoom = Object.hasOwn(value, "--room");
        const hasRoomOut = Object.hasOwn(value, "--room-out");
        if (hasRoom !== hasRoomOut) throw new RoomPluginCliError("cli_usage", 2);
        const inputs = hasRoom ? [value["--client"]!, value["--room"]!] : [value["--client"]!];
        const outputs = hasRoom ? [value["--client-out"]!, value["--room-out"]!] : [value["--client-out"]!];
        await checkDistinctRoomPluginPaths(outputs, inputs, false);
        // Compiler loading is exclusive to this explicit author-local command, never the API validator.
        const { bundleRoomPluginModules } = await import("./cli-bundle.js");
        const loadedSources = new Set<string>();
        const bundled = await bundleRoomPluginModules({
          client: value["--client"]!,
          room: value["--room"],
          root: value["--root"],
          loadedSources
        });
        await checkDistinctRoomPluginPaths(outputs, [...inputs, ...loadedSources], true);
        await writeRoomPluginFile(value["--client-out"]!, bundled.client);
        if (bundled.room !== null) {
          await writeRoomPluginFile(value["--room-out"]!, bundled.room);
        }
        return {
          clientSha256: roomPluginSha256(bundled.client),
          clientBytes: bundled.client.byteLength,
          roomSha256: bundled.room === null ? null : roomPluginSha256(bundled.room),
          roomBytes: bundled.room === null ? null : bundled.room.byteLength
        };
      }
      throw new RoomPluginCliError("cli_usage", 2);
    }
    case "pack": {
      const flags = flagKeys();
      const hasEntry = flags.includes("--entry");
      const hasClient = flags.includes("--client");
      if (hasEntry && !hasClient) {
        const value = options(["--manifest", "--entry", "--out"]);
        const inputs = [value["--manifest"]!, value["--entry"]!];
        const outputs = [value["--out"]!];
        await checkDistinctRoomPluginPaths(outputs, inputs, false);
        const manifest = parseRoomPluginJson(await readRoomPluginFile(value["--manifest"]!, 32 * 1024, "manifest_too_large"), { maxBytes: 32 * 1024 });
        const entry = decodeRoomPluginFile(await readRoomPluginFile(value["--entry"]!, ROOM_PLUGIN_LIMITS.artifactBytes, "entry_too_large"));
        const artifact = createRoomPluginArtifact(manifest as unknown as Omit<RoomPluginManifest, "entrySha256">, entry);
        await checkDistinctRoomPluginPaths(outputs, inputs, true);
        await writeRoomPluginFile(value["--out"]!, artifact.bytes);
        return v1Summary(artifact);
      }
      if (hasClient && !hasEntry) {
        const value = options(["--manifest", "--client", "--out"], ["--room"]);
        const inputs = Object.hasOwn(value, "--room")
          ? [value["--manifest"]!, value["--client"]!, value["--room"]!]
          : [value["--manifest"]!, value["--client"]!];
        const outputs = [value["--out"]!];
        await checkDistinctRoomPluginPaths(outputs, inputs, false);
        const manifest = parseRoomPluginJson(
          await readRoomPluginFile(value["--manifest"]!, ROOM_PLUGIN_V2_LIMITS.manifestBytes, "manifest_too_large"),
          { maxBytes: ROOM_PLUGIN_V2_LIMITS.manifestBytes, maxDepth: ROOM_PLUGIN_V2_LIMITS.artifactDepth, sizeError: "artifact_too_large" }
        );
        const client = decodeRoomPluginFile(await readRoomPluginFile(value["--client"]!, ROOM_PLUGIN_LIMITS.artifactBytes, "entry_too_large"));
        const room = Object.hasOwn(value, "--room")
          ? decodeRoomPluginFile(await readRoomPluginFile(value["--room"]!, ROOM_PLUGIN_LIMITS.artifactBytes, "entry_too_large"))
          : undefined;
        const artifact = createRoomPluginV2Artifact(manifest as unknown as RoomPluginV2ManifestInput, client, room);
        await checkDistinctRoomPluginPaths(outputs, inputs, true);
        await writeRoomPluginFile(value["--out"]!, artifact.bytes);
        return v2Summary(artifact);
      }
      throw new RoomPluginCliError("cli_usage", 2);
    }
    case "validate": {
      if (args.length === 2 && !args[1]!.startsWith("--")) {
        const validated = validateAnyRoomPluginArtifact(await readRoomPluginFile(args[1]!, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large"));
        return validated.schemaVersion === 1 ? v1Summary(validated) : v2Summary(validated);
      }
      if (flagKeys().includes("--client-part")) {
        const value = options(["--client-part"], ["--expected-source-sha256", "--expected-client-sha256", "--expected-part-sha256"]);
        const validated = validateRoomPluginV2ClientArtifact(
          await readRoomPluginFile(value["--client-part"]!, ROOM_PLUGIN_V2_LIMITS.clientEnvelopeBytes, "artifact_too_large"),
          {
            expectedSourceArtifactSha256: value["--expected-source-sha256"],
            expectedClientSha256: value["--expected-client-sha256"],
            expectedClientPartSha256: value["--expected-part-sha256"]
          }
        );
        return clientPartSummary(validated);
      }
      throw new RoomPluginCliError("cli_usage", 2);
    }
    case "extract-client": {
      const value = options(["--artifact", "--out"]);
      const inputs = [value["--artifact"]!];
      const outputs = [value["--out"]!];
      await checkDistinctRoomPluginPaths(outputs, inputs, false);
      const extracted = extractRoomPluginV2ClientArtifact(
        await readRoomPluginFile(value["--artifact"]!, ROOM_PLUGIN_LIMITS.artifactBytes, "artifact_too_large")
      );
      await checkDistinctRoomPluginPaths(outputs, inputs, true);
      await writeRoomPluginFile(value["--out"]!, extracted.bytes);
      return clientPartSummary(extracted);
    }
    default: throw new RoomPluginCliError("cli_usage", 2);
  }
}

// Only stable codes/hashes/counts leave the CLI, never exception text, source, config, paths or props.
process.stdout.on("error", () => { process.exitCode = 4; });
try {
  const result = await run();
  process.stdout.write(JSON.stringify({ ok: true, command, ...result }) + "\n");
} catch (error) {
  const code = error instanceof RoomPluginCliError || error instanceof RoomPluginValidationError ? error.code : "internal_error";
  process.exitCode = error instanceof RoomPluginValidationError ? 3 : error instanceof RoomPluginCliError ? error.exitCode : 5;
  process.stdout.write(JSON.stringify({ ok: false, command: command ?? null, error: { code } }) + "\n");
}

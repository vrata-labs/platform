import { createHash, createHmac, randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import {
  ROOM_PLUGIN_LIMITS as limits, parseRoomPluginJson, validateRoomPluginConfig,
  validateRoomPluginData, validateRoomPluginV2Manifest,
  validateRoomPluginV2Message, type RoomPluginJson, type RoomPluginV2CommandMessage,
  type RoomPluginV2Manifest, type RoomPluginV2MessageContract, type RoomPluginV2SnapshotDefinition
} from "@vrata/room-plugin-sdk";
import type { ServerBinding } from "./configuration.js";

// Host-only inputs. A process restart also loses the in-memory room state.
const aliasKey = randomBytes(32);
export interface TransitionHost {
  /** Origin of a transferred state; authorization always uses binding.generation. */
  actorGeneration?: number;
  tenantId: string;
  roomInstance: string;
  binding: Pick<ServerBinding, "bindingId" | "generation" | "config" | "roomSha256">;
  manifest: RoomPluginV2Manifest;
  module: Uint8Array;
}

type Transition = { channel: string; participantId: string; hostTimeMs: number } & (
  | { kind: "init" }
  | { kind: "decide"; state: RoomPluginJson; command: RoomPluginV2CommandMessage }
);
export type TransitionResult =
  | { status: "accepted"; state: RoomPluginJson; publicView: RoomPluginJson; response?: RoomPluginJson }
  | { status: "rejected"; reason: string; response?: RoomPluginJson };

function execute(source: string, input: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./transition-worker.js", import.meta.url), {
      env: {}, execArgv: [], stdout: true, stderr: true
    });
    let finished = false;
    let started: number | undefined;
    const boot = performance.now();
    let timer = setTimeout(() => finish("worker_timeout"), limits.workerResponseDeadlineMs);
    const abort = () => finish("transition_aborted");
    function finish(error?: string, value?: string) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.terminate().then(() => {
        if (error || signal?.aborted) reject(new Error(error ?? "transition_aborted"));
        else resolve(value!);
      }, () => reject(new Error("worker_error")));
    }
    worker.once("error", () => finish("worker_error"));
    worker.once("exit", () => finish("worker_exit"));
    worker.on("message", message => {
      if (finished) return;
      if (started === undefined) {
        if (performance.now() - boot > limits.workerResponseDeadlineMs) return finish("worker_timeout");
        if (message !== "ready") return finish("worker_error");
        clearTimeout(timer);
        started = performance.now();
        timer = setTimeout(() => finish("worker_timeout"), limits.workerResponseDeadlineMs);
        worker.postMessage({ source, input });
        return;
      }
      if (performance.now() - started > limits.workerResponseDeadlineMs) return finish("worker_timeout");
      if (message?.timeout === true) return finish("execution_timeout");
      if (typeof message !== "string") return finish("guest_failure");
      finish(undefined, message);
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** One proposal only. The caller owns authorization, revision checks and commit. */
export async function runTransition(host: TransitionHost, request: Transition, signal?: AbortSignal): Promise<TransitionResult> {
  const { tenantId, roomInstance, binding, module } = host;
  const { bindingId, generation } = binding;
  const { channel, participantId, hostTimeMs, kind } = request;
  const manifest = validateRoomPluginV2Manifest(host.manifest);
  const definition = manifest.channels?.find(item => item.name === channel);
  const scope = [tenantId, roomInstance, bindingId, host.actorGeneration ?? generation, participantId];
  if (definition?.owner !== "room" || !Number.isSafeInteger(generation) || generation <= 0
    || !Number.isSafeInteger(hostTimeMs) || hostTimeMs < 0 || (kind !== "init" && kind !== "decide")
    || ![tenantId, roomInstance, bindingId, participantId].every(id => typeof id === "string" && id.trim())
    || !(module instanceof Uint8Array) || module.byteLength > limits.artifactBytes
    || manifest.roomSha256 !== binding.roomSha256 || createHash("sha256").update(module).digest("hex") !== binding.roomSha256) {
    throw new Error("invalid_transition");
  }
  const source = new TextDecoder("utf-8", { fatal: true }).decode(module);
  const context = {
    channel, hostTimeMs, actor: createHmac("sha256", aliasKey).update(JSON.stringify(scope)).digest("hex"),
    config: validateRoomPluginConfig(manifest.configSchema, binding.config)
  };
  const snapshot = { ...definition.publicSnapshot, channel };
  // The SDK counts snapshots and commands together in a message contract.
  const name = kind === "decide" ? Object.getOwnPropertyDescriptor(request.command, "name")?.value : undefined;
  const selected = definition.commands.find(cmd => cmd.name === name);
  const contract = {
    sdkApiVersion: manifest.sdkApiVersion,
    commands: selected ? [{ ...selected, channel }] : [],
    snapshots: [snapshot]
  };
  const command = kind === "decide" ? validateRoomPluginV2Message(contract, request.command, { expectedDirection: "host->room" }) : null;
  if (command && command.kind !== "command") throw new Error("invalid_command");
  const state = kind === "decide" ? validateRoomPluginData(request.state) : null;
  const raw = await execute(source, JSON.stringify({ kind, state, command, context }), signal);
  return validateResult(raw, snapshot, contract, command);
}

function validateResult(raw: string, snapshot: RoomPluginV2SnapshotDefinition, contract: RoomPluginV2MessageContract,
  command: RoomPluginV2CommandMessage | null): TransitionResult {
  const parsed = parseRoomPluginJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_result");
  const result = parsed as Record<string, RoomPluginJson>;
  const { status, response } = result;
  const accepted = status === "accepted";
  const keys = accepted ? ["status", "state", "publicView"] : ["status", "reason"];
  if (command) keys.push("response");
  if (Object.keys(result).some(key => !keys.includes(key))) throw new Error("invalid_result");
  // The owner assigns versions at commit. Reserve their full wire size before accepting a proposal.
  const versions = { epoch: Number.MAX_SAFE_INTEGER, revision: Number.MAX_SAFE_INTEGER };
  if (command) {
    const { channel, name, schemaVersion, commandId } = command;
    validateRoomPluginV2Message(contract, {
      sdkApiVersion: contract.sdkApiVersion, kind: "commandOutcome", direction: "host->client", ...versions,
      channel, name, schemaVersion, commandId, status,
      ...(accepted ? {} : { reason: result.reason }), ...(response === undefined ? {} : { payload: response })
    });
  }
  if (accepted) {
    validateRoomPluginData(result.state);
    validateRoomPluginV2Message(contract, {
      sdkApiVersion: contract.sdkApiVersion, kind: "snapshot", direction: "host->client", ...versions,
      channel: snapshot.channel, schemaVersion: snapshot.schemaVersion, payload: result.publicView
    });
  } else if (!command || status !== "rejected") throw new Error("invalid_result");
  return result as TransitionResult;
}

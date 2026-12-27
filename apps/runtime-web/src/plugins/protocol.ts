import type { RoomPluginCapability } from "@vrata/room-plugin-sdk";
import type { GuestExceptionHint, SandboxFailure } from "./limits.js";

export type WorkerCommand =
  | { version: 1; id: number; type: "prepare"; wasm: WebAssembly.Module; approvedCapabilities: readonly RoomPluginCapability[] }
  | { version: 1; id: number; type: "init"; sdkApiVersion: 1 | 2; ui?: boolean; scene?: import("./ui-protocol.js").LocalAccess; startDeadlineMs?: number; startPort?: MessagePort; source: string; configJson: string }
  | { version: 1; id: number; type: "event"; eventJson: string; keep?: number; panelReadyMs?: number; panelReplay?: boolean }
  | { version: 1; id: number; type: "respond"; responsesJson: string }
  | { version: 1; id: number; type: "dispose" };

export type WorkerReply =
  | { version: 1; type: "hello"; moduleAgeMs?: number }
  | { version: 1; type: "prepared"; id: number; wasmMemoryBytes: number; prepareMs?: number }
  | { version: 1; type: "start-confirmed"; id: number }
  | { version: 1; type: "result"; id: number; ok: true; turnJson: string }
  | { version: 1; type: "result"; id: number; ok: false; failure: SandboxFailure; exceptionHint?: GuestExceptionHint };

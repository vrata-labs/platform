import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import type { PublicInput } from "./runtime-dto.js";
import { validateSandboxEvent, type PublicEvent } from "./ui-protocol.js";

type Reader = Pick<Worker, "onmessage" | "onerror" | "postMessage" | "terminate">;
function createReader(): Reader {
  return new Worker(new URL("./public-reader.ts", import.meta.url), { type: "module", name: "room-plugin-public-reader" });
}

/** A launch owns consent, timers and the reader. No request or refresh API crosses the VM boundary. */
export function publicFeed(input: PublicInput, signal: AbortSignal, remainingMs: () => number,
  publish: (event: PublicEvent, current: () => boolean) => void,
  create = createReader, now = () => performance.now()) {
  let reader: Reader | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let enabled = false, generation = 0, next = 0, awaitingStart = false;
  function close() {
    clearTimeout(timer);
    if (reader) {
      reader.postMessage(null);
      reader.terminate();
      reader = undefined;
      // Fetch may have started immediately before termination, with its acknowledgement still queued.
      if (awaitingStart) next = now() + input.periodMs;
      awaitingStart = false;
    }
  }
  function live() { return enabled && !signal.aborted && remainingMs() > 0; }
  function notify(stale: boolean, value: unknown = null, withdrawal = false) {
    const epoch = ++generation;
    const event = validateSandboxEvent({ sdkApiVersion: 2, type: "data.public", input: input.logicalName, stale, value });
    // A withdrawal separates two grants even if the next one is already active.
    if (event.type === "data.public") publish(event,
      () => withdrawal ? !signal.aborted : epoch === generation && (stale || live()));
  }
  function schedule() {
    if (!enabled || signal.aborted) return;
    timer = setTimeout(read, Math.ceil(Math.max(0, next - now())));
  }
  function fail() {
    close();
    if (!enabled || signal.aborted) return;
    notify(true);
    schedule();
  }
  function read() {
    if (!enabled || signal.aborted) return;
    if (now() < next) return schedule();
    next = now() + input.periodMs;
    // A token rotation may temporarily suspend access without replacing this launch.
    // Wait a full interval before checking again; no Worker survives the gap.
    const remaining = remainingMs();
    if (!(remaining > 0)) return fail();
    const deadline = now() + Math.min(remaining, ROOM_PLUGIN_LIMITS.bindingLeaseMs);
    try {
      const current = reader ??= create();
      current.onerror = () => { if (reader === current) fail(); };
      current.onmessage = ({ data }) => {
        if (reader !== current) return;
        if (!live() || now() >= deadline) return fail();
        if (data.started) {
          awaitingStart = false;
          // Account for a delayed Worker startup; never catch up by sending a burst.
          next = now() + input.periodMs;
          return;
        }
        clearTimeout(timer);
        current.onmessage = null;
        try { notify(data.stale, data.value); }
        catch { notify(true); } // The complete event must fit the bridge budget too.
        schedule();
      };
      timer = setTimeout(fail, Math.ceil(deadline - now()));
      awaitingStart = true;
      current.postMessage({ input, deadline: performance.timeOrigin + deadline });
    } catch { fail(); }
  }
  signal.addEventListener("abort", () => { generation++; close(); }, { once: true });
  return (consent: boolean) => {
    if (signal.aborted || consent === enabled) return;
    enabled = consent;
    generation++;
    if (enabled) schedule();
    else { close(); notify(true, null, true); }
  };
}

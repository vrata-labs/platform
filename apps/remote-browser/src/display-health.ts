import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RemoteBrowserServicePolicy } from "./service-policy.js";

const execFileAsync = promisify(execFile);

export type RemoteBrowserDisplayFailureReason = "display_unavailable" | "display_check_timeout";

export type RemoteBrowserDisplayCheckResult =
  | { required: false; mode: "disabled" | "headless" | "wayland"; ready: true }
  | { required: true; mode: "x11"; ready: true }
  | { required: true; mode: "x11"; ready: false; reason: RemoteBrowserDisplayFailureReason };

export type RemoteBrowserDisplayProbe = (
  display: string,
  timeoutMs: number
) => Promise<{ ready: true } | { ready: false; reason: RemoteBrowserDisplayFailureReason }>;

export type RemoteBrowserDisplayHealthChecker = (
  env: NodeJS.ProcessEnv,
  policy: Pick<RemoteBrowserServicePolicy, "enabled">
) => Promise<RemoteBrowserDisplayCheckResult>;

export function resolveRemoteBrowserHeadless(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REMOTE_BROWSER_HEADLESS === "true" || (!env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim());
}

export async function probeX11Display(
  display: string,
  timeoutMs = 1000
): Promise<{ ready: true } | { ready: false; reason: RemoteBrowserDisplayFailureReason }> {
  try {
    await execFileAsync("xdpyinfo", ["-display", display], {
      timeout: timeoutMs,
      windowsHide: true
    });
    return { ready: true };
  } catch (error) {
    const details = error as { killed?: unknown; signal?: unknown } | null;
    if (details?.killed === true || details?.signal === "SIGTERM") {
      return { ready: false, reason: "display_check_timeout" };
    }
    return { ready: false, reason: "display_unavailable" };
  }
}

export function createRemoteBrowserDisplayHealthChecker(
  probe: RemoteBrowserDisplayProbe = probeX11Display,
  timeoutMs = 1000
): RemoteBrowserDisplayHealthChecker {
  const inFlight = new Map<string, Promise<RemoteBrowserDisplayCheckResult>>();

  return async function checkDisplayHealth(
    env: NodeJS.ProcessEnv,
    policy: Pick<RemoteBrowserServicePolicy, "enabled">
  ): Promise<RemoteBrowserDisplayCheckResult> {
    if (!policy.enabled) {
      return { required: false, mode: "disabled", ready: true };
    }
    if (env.REMOTE_BROWSER_HEADLESS === "true") {
      return { required: false, mode: "headless", ready: true };
    }
    const display = env.DISPLAY?.trim();
    if (!display) {
      return {
        required: false,
        mode: env.WAYLAND_DISPLAY?.trim() ? "wayland" : "headless",
        ready: true
      };
    }
    const existing = inFlight.get(display);
    if (existing) {
      return existing;
    }
    const pending = probe(display, timeoutMs)
      .then<RemoteBrowserDisplayCheckResult>((result) =>
        result.ready
          ? { required: true, mode: "x11", ready: true }
          : { required: true, mode: "x11", ready: false, reason: result.reason }
      )
      .catch<RemoteBrowserDisplayCheckResult>(() => ({
        required: true,
        mode: "x11",
        ready: false,
        reason: "display_unavailable"
      }))
      .finally(() => {
        inFlight.delete(display);
      });
    inFlight.set(display, pending);
    return pending;
  };
}

import type { VideoPlayerState } from "@vrata/shared-types";

export interface PlaybackAnchor {
  anchorServerTimeMs: number;
  positionMs: number;
  speed: number;
  loop?: boolean;
}

export function resolvePlaybackSeconds(anchor: PlaybackAnchor, durationMs: number, serverNowMs: number): number {
  if (durationMs <= 0) return 0;
  const elapsed = Math.max(0, serverNowMs - anchor.anchorServerTimeMs);
  const position = anchor.positionMs + elapsed * anchor.speed;
  if (anchor.loop === false) return Math.max(0, Math.min(position, durationMs)) / 1000;
  const phase = position % durationMs;
  return (phase < 0 ? phase + durationMs : phase) / 1000;
}

export function resolveVideoTargetSeconds(state: VideoPlayerState, serverNowMs: number): number {
  return resolvePlaybackSeconds({
    anchorServerTimeMs: state.anchorServerTimeMs ?? serverNowMs,
    positionMs: state.positionMs, loop: state.loop,
    speed: state.playbackState === "playing" ? 1 : 0
  }, state.durationMs, serverNowMs);
}

export function planVideoPlaybackCorrection(actualSeconds: number, targetSeconds: number, paused: boolean): { mode: "none" | "rate" | "seek"; playbackRate: number; seekToSeconds: number | null; driftMs: number } {
  const driftMs = (targetSeconds - actualSeconds) * 1000;
  const absolute = Math.abs(driftMs);
  if ((paused && absolute > 50) || absolute > 750) return { mode: "seek", playbackRate: 1, seekToSeconds: targetSeconds, driftMs };
  if (!paused && absolute > 80) return { mode: "rate", playbackRate: Math.max(0.95, Math.min(1.05, 1 + driftMs / 10_000)), seekToSeconds: null, driftMs };
  return { mode: "none", playbackRate: 1, seekToSeconds: null, driftMs };
}

import type { XrAxesSample } from "../movement.js";
import type { InputIntents } from "./input-intents.js";
import type { XrFrameLike } from "../avatar/avatar-xr-hands.js";

const poseReaders = new WeakMap<RuntimeFrameContext, XrFrameLike>();

// Hands prefer the grip, but aiming needs the original target-ray orientation.
// Share raw poses (including tracking loss) before applying the player transform.
export function frameXrPoses(context: RuntimeFrameContext): XrFrameLike | undefined {
  const frame = context.xr?.frame;
  if (!frame) return;
  const cached = poseReaders.get(context);
  if (cached) return cached;
  const poses = new Map<unknown, ReturnType<XrFrameLike["getPose"]>>();
  const reader = {
    getPose(space: unknown, referenceSpace: unknown) {
      if (!poses.has(space)) poses.set(space, frame.getPose(space, referenceSpace));
      return poses.get(space);
    }
  };
  poseReaders.set(context, reader);
  return reader;
}

export type RuntimeFrameSource = "desktop" | "xr" | "touch";

export interface RuntimeFrameContext {
  deltaSeconds: number;
  nowMs: number;
  source: RuntimeFrameSource;
  intents: InputIntents;
  xr?: {
    frame?: XrFrameLike;
    session?: XRSession;
    referenceSpace: XRReferenceSpace | null;
    viewerTransform?: XRRigidTransform | null;
    inputSources: XRInputSource[];
    profile: string;
    sanitizedAxes: XrAxesSample;
    rawAxes: XrAxesSample;
    triggerPressed: boolean;
    /** Squeeze is distinct from the ray trigger; use the frame's sample for scene props. */
    gripPressed?: { left: boolean; right: boolean };
    /** B or Y on either controller: opens and closes the XR menu. */
    menuPressed?: boolean;
    rayVisibleLatched: boolean;
  };
}

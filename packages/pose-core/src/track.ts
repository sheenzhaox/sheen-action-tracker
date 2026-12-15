import type { FrameSize } from "./geometry.ts";
import type { JointName } from "./skeleton.ts";

/** Per-keypoint provenance after post-processing (02 §7). */
export type KpState = "observed" | "interpolated" | "missing" | "rejected";

export interface TrackedKeypoint {
  /** Normalised [0, 1] image coordinates; convert with toPixels before measuring. */
  readonly x: number;
  readonly y: number;
  /** Gating only; never shown as measurement precision. */
  readonly visibility: number;
  readonly state: KpState;
}

export interface PoseFrame {
  /** Real time in ms, or playback time for locating samples when timeMap is untrusted. */
  readonly tMs: number;
  /** Segment id; post-processing never interpolates or filters across segments. */
  readonly segment: number;
  readonly keypoints: Readonly<Partial<Record<JointName, TrackedKeypoint>>>;
}

/** A replay of the analysis only needs the original sampling times and joint validity. */
export interface ObservationFrame {
  readonly tMs: number;
  readonly segment: number;
  readonly keypoints: Readonly<Partial<Record<JointName, Pick<TrackedKeypoint, "state">>>>;
}

/** Post-processed track consumed by analysis packs. */
export interface ProcessedPoseTrack {
  readonly frameSize: FrameSize;
  /** Uniform resampled rate within each segment, or zero for playback-only samples. */
  readonly sampleRateHz: number;
  readonly frames: readonly PoseFrame[];
  /** Gated raw samples before filling or filtering. If omitted, frames are original samples. */
  readonly observations?: readonly ObservationFrame[];
}

/** A measurement needs all its joints together, not the average of their separate coverages. */
export function observationCoverage(
  track: ProcessedPoseTrack,
  joints: readonly JointName[],
  startMs: number,
  endMs: number,
  keyMs: number,
): { observedRatio: number; maxGapMs: number; keyWindowInterpolated: boolean } {
  const source = track.observations ?? track.frames;
  const observed = (frame: ObservationFrame) =>
    joints.length > 0 && joints.every((name) => frame.keypoints[name]?.state === "observed");
  // Equivalent grid and source times may differ by floating-point roundoff.
  const epsilon = 1e-6;
  let total = 0;
  let valid = 0;
  let previous = startMs;
  let maxGapMs = 0;
  for (const frame of source) {
    if (frame.tMs < startMs - epsilon) continue;
    if (frame.tMs > endMs + epsilon) break;
    total++;
    if (!observed(frame)) continue;
    valid++;
    maxGapMs = Math.max(maxGapMs, frame.tMs - previous);
    previous = frame.tMs;
  }

  // An exact source sample needs no second bracket. Between samples both must be real.
  const supported = (t: number) => {
    const i = source.findIndex((f) => f.tMs >= t - epsilon);
    const right = source[i];
    if (!right || !observed(right)) return false;
    if (Math.abs(right.tMs - t) <= epsilon) return true;
    const left = source[i - 1];
    return !!left && left.segment === right.segment && observed(left);
  };
  // Only a peak on the processing grid depends on the central-difference stencil.
  const i = track.frames.findIndex((f) => Math.abs(f.tMs - keyMs) <= epsilon);
  const peak = track.frames[i];
  let keyWindowInterpolated = !supported(keyMs);
  if (peak) {
    keyWindowInterpolated ||= !observed(peak);
    if (track.sampleRateHz > 0) {
      for (const f of [track.frames[i - 1], track.frames[i + 1]]) {
        if (f?.segment === peak.segment && (!observed(f) || !supported(f.tMs))) keyWindowInterpolated = true;
      }
    }
  }
  return {
    observedRatio: total ? valid / total : 0,
    maxGapMs: Math.max(maxGapMs, endMs - previous),
    keyWindowInterpolated,
  };
}

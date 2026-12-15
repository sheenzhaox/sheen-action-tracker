import {
  experimentalMetric,
  gateByTime,
  observationFailure,
  unavailableMetric,
  type AnalysisContext,
  type AnalysisPack,
  type Metric,
  type MetricInit,
  type ReasonCode,
} from "@action-tracker/analysis-core";
import {
  jointAngleFromNormalized,
  observationCoverage,
  sided,
  type JointName,
  type PoseFrame,
  type ProcessedPoseTrack,
  type Side,
} from "@action-tracker/pose-core";
import { detectStrokes, motionJoints, type Stroke } from "./strokes.ts";

export interface GroundstrokeConfig {
  /** Candidate threshold on racket-wrist speed, torso lengths per second. */
  readonly peakThresholdTorsoPerS: number;
  readonly minDriveTorso: number;
  readonly minPeakSeparationMs: number;
  readonly windowBeforeMs: number;
  readonly windowAfterMs: number;
}

const observation = { maxGapMs: 40, minObservedRatio: 0.8 };

function angle(track: ProcessedPoseTrack, frame: PoseFrame, joints: readonly [JointName, JointName, JointName]) {
  const [a, b, c] = joints.map(j => frame.keypoints[j]);
  if (!a || !b || !c || [a, b, c].some(p => p.state === "missing" || p.state === "rejected")) return null;
  return jointAngleFromNormalized(a, b, c, track.frameSize);
}

function measurements(track: ProcessedPoseTrack, ctx: AnalysisContext, hand: Side | null, stroke: Stroke): Metric[] {
  const { event, peak, motion, coverage, load } = stroke;
  const { id: eventId, startMs, endMs, keyMs } = event;
  const wrist = { eventId, side: hand ?? undefined, coverage };
  // Playback gaps in slow motion do not invalidate a directly observed image-space angle.
  const limits = ctx.timeTrusted ? observation : { ...observation, maxGapMs: Infinity };
  function report(init: MetricInit, value: number | null, missing: ReasonCode = "keypoint_occluded") {
    return gateByTime(init, ctx.timeTrusted, () => {
      if (value === null || !Number.isFinite(value)) return unavailableMetric(init, missing);
      const failure = init.coverage && observationFailure(init.coverage, limits);
      return failure ? unavailableMetric(init, failure) : experimentalMetric(init, value, "unvalidated");
    });
  }
  const metrics: Metric[] = [
    report({ ...wrist, key: "tennis.wrist_speed_peak", unit: "torso/s", space: "image" },
      hand ? motion : null, "insufficient_observation"),
  ];
  for (const name of ["backswing", "forward_swing"]) {
    const phase = event.phases.find(p => p.name === name);
    const key = name === "backswing" ? "tennis.tempo_backswing_ms" : "tennis.tempo_forward_ms";
    const interpolated = coverage.keyWindowInterpolated || !!(phase && hand &&
      [phase.startMs, phase.endMs].some(t => observationCoverage(track, motionJoints(hand), t, t, t).keyWindowInterpolated));
    metrics.push(report({
      ...wrist, key, unit: "ms", space: "time", coverage: { ...coverage, keyWindowInterpolated: interpolated },
    }, phase && hand ? phase.endMs - phase.startMs : null, hand ? "phase_unavailable" : "insufficient_observation"));
  }

  const elbow = { eventId, key: "tennis.elbow_angle", unit: "deg", space: "image" } as const;
  if (hand) {
    const joints = [sided(hand, "shoulder"), sided(hand, "elbow"), sided(hand, "wrist")] as const;
    metrics.push(report({
      ...elbow, side: hand, coverage: observationCoverage(track, joints, startMs, endMs, keyMs),
    }, angle(track, peak, joints)));
  } else metrics.push(unavailableMetric(elbow, "insufficient_observation"));

  const knee = { eventId, key: "tennis.knee_flexion_load", unit: "deg", space: "image" } as const;
  if (ctx.view !== "side-left" && ctx.view !== "side-right") {
    metrics.push(unavailableMetric(knee, "needs_side_view"));
  } else if (!load.length) {
    metrics.push(unavailableMetric(knee, "phase_unavailable"));
  } else {
    const side = ctx.view === "side-left" ? "left" : "right";
    const joints = [sided(side, "hip"), sided(side, "knee"), sided(side, "ankle")] as const;
    let max: number | null = null;
    let at = load[0]!.tMs;
    for (const frame of load) {
      const a = angle(track, frame, joints);
      if (a !== null && (max === null || 180 - a > max)) {
        max = 180 - a;
        at = frame.tMs;
      }
    }
    metrics.push(report({
      ...knee, side, coverage: observationCoverage(track, joints, load[0]!.tMs, load.at(-1)!.tMs, at),
    }, max));
  }

  if (ctx.racquet) {
    const samples = ctx.racquet.filter(r => r.tMs >= startMs - 1e-6 && r.tMs <= endMs + 1e-6);
    // This is detection coverage, not the path. The renderer suppresses paths below 50%.
    metrics.push(report({ eventId, key: "tennis.racquet_detection_ratio", unit: "ratio", space: "image" },
      samples.length ? samples.filter(r => r.observed).length / samples.length : null, "insufficient_observation"));
  }
  return metrics;
}

export const groundstrokePack: AnalysisPack<GroundstrokeConfig> = {
  id: "tennis.groundstroke",
  version: "0.1.0",
  sport: "tennis",
  title: "Tennis groundstrokes",
  capture: {
    views: ["side-left", "side-right", "back"],
    guidanceKey: "capture.tennis.groundstroke",
  },
  requirements: {
    keypoints: [
      "left_shoulder",
      "right_shoulder",
      "left_elbow",
      "right_elbow",
      "left_wrist",
      "right_wrist",
      "left_hip",
      "right_hip",
      "left_knee",
      "right_knee",
      "left_ankle",
      "right_ankle",
    ],
    observation,
    views: ["side-left", "side-right", "back"],
    maxPersons: 1,
  },
  defaultConfig: {
    peakThresholdTorsoPerS: 6,
    minDriveTorso: 0.6,
    minPeakSeparationMs: 800,
    windowBeforeMs: 1000,
    windowAfterMs: 600,
  },
  analyze(track, ctx, config) {
    const { strokes, side, inferred, usable } = detectStrokes(track, ctx, config, observation.minObservedRatio);
    const events = strokes.map(s => s.event);
    const forehands = events.filter(e => e.label === "forehand").length;
    const backhands = events.filter(e => e.label === "backhand").length;
    function count(key: string, value: number) {
      const init = { key, unit: "count", space: "image" } as const;
      return usable ? experimentalMetric(init, value, "unvalidated") : unavailableMetric(init, "insufficient_observation");
    }
    return {
      packId: groundstrokePack.id,
      packVersion: groundstrokePack.version,
      events,
      metrics: [
        count("tennis.stroke_count", forehands + backhands),
        count("tennis.forehand_count", forehands),
        count("tennis.backhand_count", backhands),
        ...strokes.flatMap(s => measurements(track, ctx, side, s)),
      ],
      notes: [],
      series: [],
      quality: {
        timeTrusted: ctx.timeTrusted, frameCount: track.frames.length,
        ...(side ? { hittingSide: side, inferred } : {}),
      },
    };
  },
};

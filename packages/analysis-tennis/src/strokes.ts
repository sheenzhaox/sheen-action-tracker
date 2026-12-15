import {
  makeEventId,
  type AnalysisContext,
  type AnalysisEvent,
  type MetricCoverage,
  type Phase,
} from "@action-tracker/analysis-core";
import {
  observationCoverage,
  otherSide,
  sided,
  toPixels,
  type FrameSize,
  type JointName,
  type Point2,
  type PoseFrame,
  type ProcessedPoseTrack,
  type Side,
} from "@action-tracker/pose-core";
import type { GroundstrokeConfig } from "./groundstroke.ts";
import { resolveHittingSide } from "./hitting-side.ts";

const torsoJoints = ["left_shoulder", "right_shoulder", "left_hip", "right_hip"] as const;

export const motionJoints = (side: Side) => [...torsoJoints, sided(side, "wrist")];

interface Sample extends Point2 {
  frame: PoseFrame;
  wrist: Point2;
  torso: number;
  shoulders: number;
  together: boolean;
  raised: boolean;
  toss: boolean;
  motion: number;
}

interface Candidate {
  run: Sample[];
  start: number;
  key: number;
  end: number;
}

export interface Stroke {
  event: AnalysisEvent;
  peak: PoseFrame;
  motion: number;
  coverage: MetricCoverage;
  load: PoseFrame[];
}

function sample(frame: PoseFrame, size: FrameSize, hand: Side): Sample | null {
  function point(joint: JointName) {
    const p = frame.keypoints[joint];
    return p && (p.state === "observed" || p.state === "interpolated") ? toPixels(p, size) : null;
  }
  const ls = point("left_shoulder");
  const rs = point("right_shoulder");
  const lh = point("left_hip");
  const rh = point("right_hip");
  const wrist = point(sided(hand, "wrist"));
  if (!ls || !rs || !lh || !rh || !wrist) return null;
  const hx = (lh.x + rh.x) / 2;
  const hy = (lh.y + rh.y) / 2;
  const dx = (ls.x + rs.x) / 2 - hx;
  const dy = (ls.y + rs.y) / 2 - hy;
  const torso = Math.hypot(dx, dy);
  if (!(torso > 1)) return null;
  // Body-relative coordinates, not a gravity or camera-roll estimate.
  const along = (p: Point2) => ((p.x - hx) * dx + (p.y - hy) * dy) / (torso * torso);
  const across = (p: Point2) => ((p.y - hy) * dx - (p.x - hx) * dy) / (torso * torso);
  const other = point(sided(otherSide(hand), "wrist"));
  const nose = point("nose");
  const head = nose ? Math.max(1.2, along(nose)) : 1.4;
  return {
    frame, wrist, torso, x: across(wrist), y: along(wrist),
    shoulders: across(rs) - across(ls),
    together: !!other && Math.hypot(wrist.x - other.x, wrist.y - other.y) < 0.4 * torso,
    raised: along(wrist) > head,
    toss: !!other && along(other) > head,
    motion: 0,
  };
}

/** Look for a low or a reversal on the same continuous wrist trace. */
function boundary(run: Sample[], key: number, limit: number, step: -1 | 1): number | undefined {
  if (key === limit) return;
  const dx = run[key + 1]!.x - run[key - 1]!.x;
  const dy = run[key + 1]!.y - run[key - 1]!.y;
  for (let i = key + step; i !== limit; i += step) {
    const prev = run[i - 1]!;
    const next = run[i + 1]!;
    const m = run[i]!.motion;
    if (m <= run[key]!.motion * 0.2 && m <= run[i + step]!.motion) return i;
    if ((next.x - prev.x) * dx + (next.y - prev.y) * dy < 0) return i;
  }
}

function driveSpan({ run, start, key, end }: Candidate, hand: Side, trusted: boolean, minTravel: number) {
  const peak = run[key]!;
  if (peak.y < -0.25 || peak.raised || run[key - 1]!.raised || run[key + 1]!.raised) return 0;
  let toss = false;
  for (let i = start; i <= key; i++) {
    if (trusted && peak.frame.tMs - run[i]!.frame.tMs > 800) continue;
    if (toss && run[i]!.raised) return 0;
    toss ||= run[i]!.toss;
  }
  const first = boundary(run, key, start, -1) ?? start;
  const last = boundary(run, key, end, 1) ?? end;
  const before = run[first]!;
  const after = run[last]!;
  const travel = after.x - before.x;
  const turn = (after.shoulders - before.shoulders) * (hand === "right" ? 0.5 : -0.5);
  // A translation of the whole player, a turn alone or a vertical reach is not a swing.
  if (Math.abs(travel) < minTravel || Math.abs(travel - turn) < 0.25) return 0;
  if (before.raised && before.y - after.y > Math.abs(travel)) return 0;
  return last - first;
}

function candidates(
  frames: readonly PoseFrame[], size: FrameSize, hand: Side, trusted: boolean, config: GroundstrokeConfig,
) {
  const peaks: Candidate[] = [];
  let run: Sample[] = [];
  function finish() {
    if (run.length < 3) return;
    for (let i = 1; i + 1 < run.length; i++) {
      const a = run[i - 1]!;
      const b = run[i + 1]!;
      const p = run[i]!;
      p.motion = trusted
        ? (1000 * Math.hypot(b.wrist.x - a.wrist.x, b.wrist.y - a.wrist.y)) / ((b.frame.tMs - a.frame.tMs) * p.torso)
        : Math.hypot(b.x - a.x, b.y - a.y) / 2;
    }
    // Without real time both the suppression radius and replay bounds use frame order only.
    const distance = (a: number, b: number) => trusted ? run[b]!.frame.tMs - run[a]!.frame.tMs : b - a;
    const maxima: number[] = [];
    for (let i = 1; i + 1 < run.length; i++) {
      const m = run[i]!.motion;
      if (m >= (trusted ? config.peakThresholdTorsoPerS : 0.015) && m > run[i - 1]!.motion && m >= run[i + 1]!.motion) {
        maxima.push(i);
      }
    }
    const accepted: (Candidate & { separation: number })[] = [];
    for (const key of maxima.sort((a, b) => run[b]!.motion - run[a]!.motion)) {
      if (accepted.some(p => Math.abs(distance(p.key, key)) < p.separation - 1e-6)) continue;
      let start = key;
      let end = key;
      while (start > 0 && distance(start - 1, key) <= (trusted ? config.windowBeforeMs + 1e-6 : 90)) start--;
      while (end + 1 < run.length && distance(key, end + 1) <= (trusted ? config.windowAfterMs + 1e-6 : 60)) end++;
      if (start === key || end === key) continue;
      const candidate = { run, start, key, end };
      const span = driveSpan(candidate, hand, trusted, config.minDriveTorso);
      if (span) accepted.push({ ...candidate, separation: trusted ? config.minPeakSeparationMs : 2 * span });
    }
    accepted.sort((a, b) => a.key - b.key);
    for (let i = 1; i < accepted.length; i++) {
      const a = accepted[i - 1]!;
      const b = accepted[i]!;
      const mid = Math.floor((a.key + b.key) / 2);
      a.end = Math.min(a.end, mid);
      b.start = Math.max(b.start, mid + 1);
    }
    peaks.push(...accepted);
  }
  for (const frame of frames) {
    const p = sample(frame, size, hand);
    const prev = run.at(-1)?.frame;
    if (prev && (!p || frame.segment !== prev.segment || frame.tMs <= prev.tMs || (trusted && frame.tMs - prev.tMs > 100))) {
      finish();
      run = [];
    }
    if (p) run.push(p);
  }
  finish();
  return peaks;
}

function classify(c: Candidate, forward: number, hand: Side, ctx: AnalysisContext) {
  const { run, key } = c;
  const peak = run[key]!;
  const load = run[forward]!;
  const drive = run.slice(forward, key + 1);
  const paired = drive.length >= 3 && drive.filter(p => p.together).length >= 0.7 * drive.length;
  if (paired && ctx.athlete?.backhandType !== "one_handed") return "backhand";

  const sign = hand === "right" ? 1 : -1;
  if (ctx.view === "side-left" || ctx.view === "side-right") {
    // Seen side-on, a trailing hitting shoulder during loading indicates a forehand.
    const direction = ctx.view === "side-right" ? 1 : -1;
    const turn = -direction * sign * load.shoulders;
    if (Math.abs(turn) >= 0.15) return turn > 0 ? "forehand" : "backhand";
  }
  // Near a cross-body finish the peak may already be on the midline. Use the approach too.
  const orientation = ctx.view === "back" ? 1 : ctx.view === "front" ? -1 : Math.sign(peak.shoulders);
  if (Math.abs(peak.shoulders) < 0.12 && ctx.view !== "back" && ctx.view !== "front") return "unknown";
  if (peak.shoulders * orientation < -0.2) return "unknown";
  const x = Math.abs(peak.x) > 0.12 ? peak.x : drive[Math.floor(drive.length / 2)]!.x;
  if (Math.abs(x) < 0.12) return "unknown";
  return x * sign * orientation > 0 ? "forehand" : "backhand";
}

function segment(
  c: Candidate, index: number, track: ProcessedPoseTrack, ctx: AnalysisContext,
  hand: Side, resolved: boolean, minRatio: number,
): Stroke {
  const { start, key, end, run } = c;
  const time = (i: number) => run[i]!.frame.tMs;
  const coverage = observationCoverage(track, motionJoints(hand), time(start), time(end), time(key));
  const forward = boundary(run, key, start, -1);
  const follow = boundary(run, key, end, 1);
  const phases: Phase[] = [];
  const phase = (name: string, a: number, b: number) => phases.push({ name, startMs: time(a), endMs: time(b) });
  let load: PoseFrame[] = [];
  if (forward !== undefined) {
    const turn = run[forward]!;
    let moved = false;
    for (let i = forward - 1; i > start; i--) {
      const p = run[i]!;
      moved ||= Math.hypot(p.x - turn.x, p.y - turn.y) >= 0.2 || Math.abs(p.shoulders - turn.shoulders) >= 0.15;
      if (moved && p.motion < run[key]!.motion * 0.08 && p.motion <= run[i - 1]!.motion) {
        phase("ready", start, i);
        phase("backswing", i, forward);
        load = run.slice(i, forward + 1).map(s => s.frame);
        break;
      }
    }
    phase("forward_swing", forward, key);
  }
  if (resolved && ctx.timeTrusted && !coverage.keyWindowInterpolated) phase("swing_peak", key, key);
  if (follow !== undefined) {
    phase("follow_through", key, follow);
    const finish = run[follow]!;
    if (Math.abs(run[end]!.x - finish.x) > 0.15 || Math.abs(run[end]!.shoulders - finish.shoulders) > 0.15) {
      phase("recovery", follow, end);
    }
  }
  const partial = forward === undefined || follow === undefined;
  const label = partial ? "partial" : !resolved || coverage.observedRatio < minRatio
    ? "unknown" : classify(c, forward, hand, ctx);
  const confidence = (partial ? 0.3 : label === "unknown" ? 0.45 : 0.85) * coverage.observedRatio;
  return {
    event: {
      id: makeEventId("stroke", index), kind: "stroke", label, confidence,
      startMs: time(start), keyMs: time(key), endMs: time(end), phases,
    },
    peak: run[key]!.frame, motion: run[key]!.motion, coverage, load,
  };
}

export function detectStrokes(
  track: ProcessedPoseTrack, ctx: AnalysisContext, config: GroundstrokeConfig, minRatio: number,
) {
  const raw = track.observations ?? track.frames;
  // Untrusted tracks keep gated playback samples on their original grid.
  const frames = track.frames;
  const profile = ctx.athlete?.dominantHand;
  function inspect(side: Side) {
    const peaks = candidates(frames, track.frameSize, side, ctx.timeTrusted, config);
    const joints = motionJoints(side);
    let count = 0;
    let previousSegment: number | undefined;
    for (const f of raw) {
      if (previousSegment !== f.segment) count = 0;
      previousSegment = f.segment;
      if (joints.every(j => f.keypoints[j]?.state === "observed")) count++;
      else count = 0;
      if (count >= 3) break;
    }
    let strength = 0;
    if (!profile || profile === "unknown") {
      for (const { run, start, key, end } of peaks) {
        const t = (i: number) => run[i]!.frame.tMs;
        const c = observationCoverage(track, [...joints, sided(otherSide(side), "wrist")], t(start), t(end), t(key));
        if (c.observedRatio >= minRatio && !c.keyWindowInterpolated) strength = Math.max(strength, run[key]!.motion);
      }
    }
    return { peaks, strength, usable: frames.length >= 3 && count >= 3 && frames.some(f => sample(f, track.frameSize, side)) };
  }
  const left = profile === "right" ? undefined : inspect("left");
  const right = profile === "left" ? undefined : inspect("right");
  const l = left?.strength ?? 0;
  const r = right?.strength ?? 0;
  const reliable = left?.usable && right?.usable && Math.max(l, r) > 1.15 * Math.min(l, r);
  const { side, inferred } = resolveHittingSide(ctx.athlete, { left: reliable ? l : null, right: reliable ? r : null });
  const hand = side ?? (l > r || !right?.peaks.length ? "left" : "right");
  const signal = (hand === "left" ? left : right)!;
  const strokes = signal.peaks.map((p, i) => segment(p, i, track, ctx, hand, side !== null, minRatio));
  return { strokes, side, inferred, usable: side ? signal.usable : !!(left?.usable && right?.usable) };
}

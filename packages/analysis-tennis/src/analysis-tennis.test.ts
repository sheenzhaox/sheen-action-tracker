import type { AnalysisContext, AnalysisResult } from "@action-tracker/analysis-core";
import { otherSide, sided, type PoseFrame, type ProcessedPoseTrack, type Side, type TrackedKeypoint } from "@action-tracker/pose-core";
import { describe, expect, it } from "vitest";
import { groundstrokePack } from "./groundstroke.ts";
import { resolveHittingSide } from "./hitting-side.ts";

describe("resolveHittingSide", () => {
  const speeds = { left: 4.1, right: 9.3 };

  it("uses the athlete profile when it is known", () => {
    expect(resolveHittingSide({ dominantHand: "left", backhandType: "two_handed" }, speeds)).toEqual({
      side: "left",
      inferred: false,
    });
  });

  it("infers from the faster wrist when the profile is unknown", () => {
    expect(resolveHittingSide({ dominantHand: "unknown", backhandType: "unknown" }, speeds)).toEqual({
      side: "right",
      inferred: true,
    });
    expect(resolveHittingSide(undefined, { left: 8, right: null })).toEqual({ side: "left", inferred: true });
  });

  it("gives up when there is no usable or no distinguishing peak", () => {
    expect(resolveHittingSide(undefined, { left: null, right: null }).side).toBeNull();
    expect(resolveHittingSide(undefined, { left: 5, right: 5 }).side).toBeNull();
  });
});

const frameSize = { width: 600, height: 1200 };
const ctx: AnalysisContext = {
  timeTrusted: true, view: "back", athlete: { dominantHand: "right", backhandType: "two_handed" },
};
const { analyze, defaultConfig } = groundstrokePack;
const point = (x: number, y: number): TrackedKeypoint => ({
  x: (300 + 200 * x) / frameSize.width, y: (620 - 200 * y) / frameSize.height,
  visibility: 1, state: "observed",
});

// Pixel-space torso units. A 1.5-torso drive in 16 frames peaks exactly at frame 60.
function swing(sign = 1, hand: Side = "right", paired = false): PoseFrame[] {
  return Array.from({ length: 120 }, (_, i) => {
    const move = (a: number, b: number) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, (i - a) / (b - a))))) / 2;
    const x = sign * (0.15 + 0.8 * move(22, 52) - 1.5 * move(52, 68) + 0.7 * move(68, 104));
    return {
      tMs: i * 1000 / 60, segment: 0,
      keypoints: {
        left_hip: point(-0.12, 0), right_hip: point(0.12, 0),
        left_shoulder: point(-0.3, 1), right_shoulder: point(0.3, 1),
        left_knee: point(-0.32, -0.4), left_ankle: point(0.08, -0.6),
        right_knee: point(0.12, -0.4), right_ankle: point(0.12, -0.8),
        right_elbow: point(-0.05, 0.75),
        [sided(hand, "wrist")]: point(x, 0.4),
        [sided(otherSide(hand), "wrist")]: paired ? point(x, 0.48) : point(0, 0.9),
      },
    };
  });
}

function track(frames: readonly PoseFrame[], observations?: readonly PoseFrame[]): ProcessedPoseTrack {
  return { frameSize, sampleRateHz: 60, frames, observations };
}

function metric(result: AnalysisResult, key: string) {
  const found = result.metrics.find(m => m.key === `tennis.${key}`);
  expect(found, key).toBeDefined();
  return found!;
}

describe("groundstrokePack", () => {
  it("distinguishes absent observations from an observed zero, including a non-hitting wrist gesture", () => {
    const empty = analyze(track([]), ctx, defaultConfig);
    expect(empty.events).toEqual([]);
    expect(metric(empty, "stroke_count")).toMatchObject({ status: "unavailable", reasonCode: "insufficient_observation" });
    expect(metric(empty, "stroke_count")).not.toHaveProperty("value");
    const gesture = analyze(track(swing(-1, "left")), ctx, defaultConfig);
    expect(gesture.events).toEqual([]);
    expect(metric(gesture, "stroke_count")).toMatchObject({ status: "experimental", reasonCode: "unvalidated", value: 0 });
  });

  it("orders and separates repeated strokes, with deterministic IDs, mixed counts and isolated windows", () => {
    const frames = [swing(), swing(), swing(-1, "right", true)]
      .flatMap(s => s.slice(15, 100)).map((p, i) => ({ ...p, tMs: i * 1000 / 60 }));
    const a = analyze(track(frames), ctx, defaultConfig);
    expect(JSON.stringify(analyze(track(frames), ctx, defaultConfig))).toBe(JSON.stringify(a));
    expect(a.events.map(e => [e.id, e.label])).toEqual([
      ["stroke-0", "forehand"], ["stroke-1", "forehand"], ["stroke-2", "backhand"],
    ]);
    expect(a.events[0]!.endMs).toBeLessThan(a.events[1]!.startMs);
    expect(metric(a, "stroke_count")).toMatchObject({ value: 3 });
    expect(metric(a, "forehand_count")).toMatchObject({ value: 2 });
    expect(metric(a, "backhand_count")).toMatchObject({ value: 1 });
    expect(analyze(track(frames), ctx, { ...defaultConfig, peakThresholdTorsoPerS: 12 }).events).toEqual([]);
  });

  it("mirrors the hitting side, distinguishes one-handed backhands and does not infer a tied grip", () => {
    const left = analyze(track(swing(-1, "left")), { timeTrusted: true, view: "back" }, defaultConfig);
    expect(left.quality).toMatchObject({ hittingSide: "left", inferred: true });
    expect(left.events[0]?.label).toBe("forehand");
    const backhand = analyze(track(swing(1, "left")), {
      ...ctx, athlete: { dominantHand: "left", backhandType: "one_handed" },
    }, defaultConfig);
    expect(backhand.events[0]?.label).toBe("backhand");
    const tied = analyze(track(swing(-1, "right", true)), { timeTrusted: true, view: "back" }, defaultConfig);
    expect(tied.quality.hittingSide).toBeUndefined();
    expect(tied.events[0]?.label).toBe("unknown");
    expect(metric(tied, "stroke_count")).toMatchObject({ value: 0 });
  });

  it("uses the turning shoulder and sustained pairing, not screen x alone, in a side view", () => {
    const side = { ...ctx, view: "side-left" } as const;
    const paired = analyze(track(swing(1, "right", true)), side, defaultConfig);
    expect(paired.events[0]?.label).toBe("backhand");
    const right = analyze(track(swing()), { ...ctx, view: "side-right" }, defaultConfig);
    expect(right.events[0]?.label).toBe("backhand");
    expect(metric(right, "knee_flexion_load")).toMatchObject({ value: 0, side: "right" });
  });

  it("derives ordered phases, true pixel angles, peak speed and tempo from the signal", () => {
    const a = analyze(track(swing()), { ...ctx, view: "side-left" }, defaultConfig);
    const event = a.events[0]!;
    expect(event.keyMs).toBe(1000);
    expect(event.phases.map(p => p.name)).toEqual([
      "ready", "backswing", "forward_swing", "swing_peak", "follow_through", "recovery",
    ]);
    expect(event.phases[3]).toMatchObject({ startMs: 1000, endMs: 1000 });
    for (const [i, p] of event.phases.entries()) {
      expect(p.startMs).toBeGreaterThanOrEqual(event.phases[i - 1]?.endMs ?? event.startMs);
      expect(p.endMs).toBeLessThanOrEqual(event.endMs);
    }
    expect(metric(a, "elbow_angle")).toMatchObject({
      status: "experimental", unit: "deg", space: "image", side: "right", value: expect.closeTo(90),
    });
    expect(metric(a, "knee_flexion_load")).toMatchObject({ side: "left", unit: "deg", value: expect.closeTo(90) });
    expect(metric(a, "wrist_speed_peak")).toMatchObject({
      value: expect.closeTo(45 * Math.sin(Math.PI / 16)), unit: "torso/s", space: "image",
    });
    expect(metric(a, "tempo_backswing_ms")).toMatchObject({ value: expect.closeTo(500), unit: "ms", space: "time" });
    const forward = metric(a, "tempo_forward_ms");
    expect(forward).toMatchObject({ status: "experimental", unit: "ms" });
    if (forward.status === "experimental") expect(Math.abs(forward.value - 8000 / 60)).toBeLessThan(17);
  });

  it("localizes slow playback by frame order only, without a speed peak, speed or tempo", () => {
    const slow = swing().map(f => ({ ...f, tMs: 8 * f.tMs }));
    const a = analyze(track(slow), { ...ctx, timeTrusted: false }, { ...defaultConfig, peakThresholdTorsoPerS: 100 });
    expect(a.events).toHaveLength(1);
    expect(a.events[0]).toMatchObject({ label: "forehand", keyMs: 8000 });
    expect(a.events[0]!.phases.some(p => p.name === "swing_peak")).toBe(false);
    for (const key of ["wrist_speed_peak", "tempo_backswing_ms", "tempo_forward_ms"]) {
      expect(metric(a, key)).toMatchObject({ status: "unavailable", reasonCode: "time_untrusted" });
      expect(metric(a, key)).not.toHaveProperty("value");
    }
    expect(metric(a, "elbow_angle")).toMatchObject({ status: "experimental" });
    expect(metric(a, "knee_flexion_load")).toMatchObject({ reasonCode: "needs_side_view" });
  });

  it("rejects interpolation at a critical peak, but gates an unrelated angle independently", () => {
    const frames = swing();
    const raw = frames.map((f, i) => i !== 60 ? f : { ...f, keypoints: { ...f.keypoints, right_wrist: undefined } });
    const a = analyze(track(frames, raw), { ...ctx, view: "side-left" }, defaultConfig);
    expect(metric(a, "wrist_speed_peak")).toMatchObject({
      status: "unavailable", reasonCode: "depends_on_interpolation", coverage: { keyWindowInterpolated: true },
    });
    expect(metric(a, "tempo_forward_ms")).not.toHaveProperty("value");
    expect(metric(a, "elbow_angle")).not.toHaveProperty("value");
    expect(metric(a, "knee_flexion_load")).toMatchObject({ status: "experimental" });
    const inferred = analyze(track(frames, raw), { timeTrusted: true, view: "back" }, defaultConfig);
    expect(inferred.quality.hittingSide).toBeUndefined();
    expect(inferred.events[0]?.label).toBe("unknown");
    const sparse = analyze(track(frames, frames.filter((_, i) => i % 2 === 0 && i !== 20)), ctx, defaultConfig);
    expect(metric(sparse, "wrist_speed_peak")).toMatchObject({
      status: "unavailable", reasonCode: "insufficient_observation", coverage: { maxGapMs: expect.closeTo(2000 / 30) },
    });
  });

  it("uses the load maximum, not the peak frame, and gates an interpolated knee separately", () => {
    const frames = swing().map((f, i) => i !== 40 ? f : {
      ...f, keypoints: { ...f.keypoints, left_ankle: point(0.08, -0.4) },
    });
    const side = { ...ctx, view: "side-left" } as const;
    expect(metric(analyze(track(frames), side, defaultConfig), "knee_flexion_load"))
      .toMatchObject({ value: expect.closeTo(116.565) });
    const raw = frames.map((f, i) => i !== 40 ? f : { ...f, keypoints: { ...f.keypoints, left_ankle: undefined } });
    const a = analyze(track(frames, raw), side, defaultConfig);
    expect(metric(a, "knee_flexion_load")).toMatchObject({ reasonCode: "depends_on_interpolation" });
    expect(metric(a, "wrist_speed_peak").status).toBe("experimental");
  });

  it("suppresses nearby peaks and excludes a serve preceded by a toss", () => {
    const first = swing().slice(40, 80);
    const pair = [...first, ...first.toReversed()].map((f, i) => ({
      ...f, tMs: i * 1000 / 60,
    }));
    expect(analyze(track(pair), ctx, defaultConfig).events).toHaveLength(1);
    expect(analyze(track(pair), ctx, { ...defaultConfig, minPeakSeparationMs: 600 }).events).toHaveLength(2);
    const serve = swing().map((f, i) => ({
      ...f, keypoints: {
        ...f.keypoints,
        left_wrist: i < 35 ? point(0, 1.7) : f.keypoints.left_wrist,
        right_wrist: i >= 35 && i < 45 ? point(0.7, 1.7) : f.keypoints.right_wrist,
      },
    }));
    expect(analyze(track(serve), ctx, defaultConfig).events).toEqual([]);
  });

  it("clips at a hard cut and preserves a truncated drive without counting or inventing phases", () => {
    const frames = swing().map((f, i) => ({ ...f, segment: i < 58 ? 0 : 1 }));
    const a = analyze(track(frames), ctx, defaultConfig);
    expect(a.events.at(-1)).toMatchObject({ label: "partial", startMs: frames[58]!.tMs });
    expect(metric(a, "stroke_count")).toMatchObject({ value: 0 });
    expect(a.events.every(e => e.endMs < frames[58]!.tMs || e.startMs >= frames[58]!.tMs)).toBe(true);
    expect(metric(a, "tempo_backswing_ms")).toMatchObject({ reasonCode: "phase_unavailable" });
  });

  it("rejects overheads, body translation and rigid turns; missing tracking cannot yield a count", () => {
    for (const kind of ["overhead", "walking", "turn", "occluded"]) {
      const frames = swing().map(f => {
        const k = f.keypoints;
        const wrist = k.right_wrist!;
        const x = (wrist.x - 0.5) * 3;
        const keypoints = kind === "walking" ? {
          ...k, left_hip: point(x - 0.12, 0), right_hip: point(x + 0.12, 0),
          left_shoulder: point(x - 0.3, 1), right_shoulder: point(x + 0.3, 1),
        } : kind === "turn" ? {
          ...k, left_shoulder: point(-x, 1), right_shoulder: point(x, 1),
        } : { ...k, right_wrist: kind === "overhead" ? point(x, 1.6) : undefined };
        return { ...f, keypoints };
      });
      const a = analyze(track(frames), ctx, defaultConfig);
      expect(a.events, kind).toEqual([]);
      if (kind === "occluded") expect(metric(a, "stroke_count").status).toBe("unavailable");
    }
  });

  it("uses all raw racquet samples in the window without changing detection", () => {
    const frames = swing();
    const off = analyze(track(frames), ctx, defaultConfig);
    const racquet = frames.map(({ tMs }, i) => ({ tMs, observed: i < 20 || i > 96 }));
    const on = analyze(track(frames), { ...ctx, racquet }, defaultConfig);
    expect(on.events).toEqual(off.events);
    expect(on.metrics.slice(0, -1)).toEqual(off.metrics);
    expect(metric(on, "racquet_detection_ratio")).toMatchObject({
      value: expect.closeTo(20 / 97), status: "experimental", unit: "ratio",
    });
  });
});

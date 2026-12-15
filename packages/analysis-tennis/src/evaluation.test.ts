import { describe, expect, it } from "vitest";
import type { AnalysisEvent } from "@action-tracker/analysis-core";
import { evaluateSwings, type SwingLabel } from "./evaluation.ts";

const labels: SwingLabel[] = [
  { label: "forehand", startMs: 0, endMs: 800, peakMs: 500 },
  { label: "backhand", startMs: 1200, endMs: 1800 },
];
const prediction = (label: AnalysisEvent["label"], keyMs: number): AnalysisEvent => ({
  label, keyMs, kind: "stroke", id: String(keyMs), confidence: 0.8,
  startMs: keyMs - 200, endMs: keyMs + 200,
  phases: [{ name: "swing_peak", startMs: keyMs, endMs: keyMs }],
});

describe("independent swing evaluation", () => {
  it("selects the closest duplicate even when its type is wrong, and counts a missed label", () => {
    const events = [prediction("forehand", 430), prediction("backhand", 510), prediction("partial", 1500)];
    expect(evaluateSwings(labels, events, true)).toMatchObject({
      matched: 1, missed: 1, extra: 1, partial: 1, precision: 0.5, recall: 0.5,
      classificationAccuracy: 0, timed: 1, peakMaeMs: 10,
    });
  });

  it("uses overlap for unmarked peaks, without manufacturing a timing error", () => {
    const events = [prediction("unknown", 500), prediction("backhand", 1850)];
    expect(evaluateSwings(labels, events, true)).toMatchObject({
      matched: 1, missed: 1, unknown: 1, precision: 1, classificationAccuracy: 1, timed: 0, peakMaeMs: null,
    });
    expect(evaluateSwings(labels, [prediction("forehand", 500)], false).peakMaeMs).toBeNull();
  });

  it("reports false detections in a negative clip and never scores empty samples as perfect", () => {
    expect(evaluateSwings([], [prediction("forehand", 100)], true)).toMatchObject({ extra: 1, precision: 0, recall: null });
    expect(evaluateSwings([], [], true)).toMatchObject({ precision: null, classificationAccuracy: null });
    expect(() => evaluateSwings(labels.toReversed(), [], true)).toThrow(/ordered/);
  });
});

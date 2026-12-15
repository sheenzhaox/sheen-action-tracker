import type { AnalysisEvent } from "@action-tracker/analysis-core";

export interface SwingLabel {
  readonly label: "forehand" | "backhand";
  readonly startMs: number;
  readonly endMs: number;
  /** Omit when the wrist peak cannot be localized by the annotator. */
  readonly peakMs?: number;
  readonly uncertaintyMs?: number;
}

/** Evaluation only: match by time, never by predicted type. Null means no denominator. */
export function evaluateSwings(labels: readonly SwingLabel[], events: readonly AnalysisEvent[], timeTrusted: boolean) {
  const remaining = events.filter(e => e.label === "forehand" || e.label === "backhand");
  const predictions = remaining.length;
  let previousEnd = -Infinity;
  let correct = 0;
  let absoluteError = 0;
  let timed = 0;
  for (const { label, startMs, endMs, peakMs, uncertaintyMs = 0 } of labels) {
    if (![startMs, endMs, uncertaintyMs].every(Number.isFinite) || startMs < previousEnd || endMs <= startMs ||
      uncertaintyMs < 0 || (peakMs !== undefined && !(startMs <= peakMs && peakMs <= endMs))) {
      throw new Error("Expected ordered, non-overlapping swing labels with in-window peaks");
    }
    previousEnd = endMs;
    let bestIndex = -1;
    let score = -Infinity;
    for (const [index, event] of remaining.entries()) {
      const overlap = Math.min(event.endMs, endMs) - Math.max(event.startMs, startMs);
      if (peakMs === undefined ? overlap <= 0 : event.keyMs < startMs || event.keyMs > endMs) continue;
      const rank = peakMs === undefined ? overlap : -Math.abs(event.keyMs - peakMs);
      if (rank > score) {
        bestIndex = index;
        score = rank;
      }
    }
    if (bestIndex < 0) continue;
    const best = remaining.splice(bestIndex, 1)[0]!;
    if (best.label === label) correct++;
    if (timeTrusted && peakMs !== undefined && best.phases.some(p => p.name === "swing_peak")) {
      timed++;
      absoluteError += Math.abs(best.keyMs - peakMs);
    }
  }
  const matched = predictions - remaining.length;
  return {
    matched, missed: labels.length - matched, extra: remaining.length,
    unknown: events.filter(e => e.label === "unknown").length,
    partial: events.filter(e => e.label === "partial").length,
    recall: labels.length ? matched / labels.length : null,
    precision: predictions ? matched / predictions : null,
    classificationAccuracy: matched ? correct / matched : null,
    timed, peakMaeMs: timed ? absoluteError / timed : null,
  };
}

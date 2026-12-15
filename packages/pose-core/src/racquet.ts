/**
 * Racquet detection helpers (designs/02-pose-pipeline.md §14, ADR-017). Platform-free and pure,
 * so the pipeline worker and the player share one definition of the ROI, gating and derived points.
 */

import type { Point2 } from "./geometry.ts";

/** Axis-aligned box [x0, y0, x1, y1] in pixels. */
export type Box = readonly [number, number, number, number];

export interface RacquetCandidate {
  readonly box: Box;
  readonly score: number;
}

/** Object-detector abstraction, parallel to PoseProvider; runs inside the pipeline worker. */
export interface RacquetProvider<TImage = unknown> {
  readonly id: string;
  readonly delegate: "GPU" | "CPU";
  readonly modelSha256: string;
  /** Square model input size the ROI is drawn at. */
  readonly inputSize: number;
  /** Candidates in the input image's pixel coordinates. */
  detect(image: TImage): RacquetCandidate[];
  dispose(): void;
}

export const RACQUET_STATE = { observed: 0, interpolated: 1, missing: 2, rejected: 3 } as const;

export interface RacquetRoiConfig {
  /** Square side as a multiple of the torso length. */
  readonly sideTorso: number;
  readonly minPx: number;
}

export interface RacquetGating {
  readonly minWristVisibility: number;
  readonly scoreMin: number;
  readonly maxWristDistTorso: number;
  readonly maxRoiAreaRatio: number;
  /** Centre speed above which an isolated detection is treated as a spike. */
  readonly maxSpeedTorsoPerS: number;
}

export const DEFAULT_RACQUET_ROI: RacquetRoiConfig = { sideTorso: 3, minPx: 160 };
export const DEFAULT_RACQUET_GATING: RacquetGating = {
  minWristVisibility: 0.5,
  scoreMin: 0.3,
  maxWristDistTorso: 1.5,
  maxRoiAreaRatio: 0.9,
  maxSpeedTorsoPerS: 60,
};

const finite = (...v: number[]) => v.every(Number.isFinite);

/** Square crop around the wrist, shifted (not shrunk) to stay inside the image so it keeps its aspect. */
export function racquetRoi(
  wrist: Point2,
  torsoPx: number,
  width: number,
  height: number,
  cfg: RacquetRoiConfig = DEFAULT_RACQUET_ROI,
): Box | null {
  if (!finite(wrist.x, wrist.y, torsoPx) || torsoPx <= 0 || width <= 0 || height <= 0) return null;
  const side = Math.min(Math.max(cfg.sideTorso * torsoPx, cfg.minPx), width, height);
  const x0 = Math.min(Math.max(wrist.x - side / 2, 0), width - side);
  const y0 = Math.min(Math.max(wrist.y - side / 2, 0), height - side);
  return [x0, y0, x0 + side, y0 + side];
}

/** Maps a box from the square model input (size × size) back to the image the ROI was cut from. */
export function roiToImage(box: Box, roi: Box, inputSize: number): Box {
  const k = (roi[2] - roi[0]) / inputSize;
  return [roi[0] + box[0] * k, roi[1] + box[1] * k, roi[0] + box[2] * k, roi[1] + box[3] * k];
}

export const boxCenter = (b: Box): Point2 => ({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 });
const boxArea = (b: Box) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

/**
 * Keeps the candidate nearest the racquet-hand wrist that passes gating. `null` = nothing detected,
 * "rejected" = detections exist but none can be the athlete's racquet.
 */
export function selectRacquet(
  candidates: readonly RacquetCandidate[],
  wrist: Point2,
  torsoPx: number,
  roi: Box,
  g: RacquetGating = DEFAULT_RACQUET_GATING,
): { candidate: RacquetCandidate; distTorso: number } | "rejected" | null {
  if (candidates.length === 0) return null;
  let best: { candidate: RacquetCandidate; distTorso: number } | null = null;
  const roiArea = boxArea(roi);
  for (const c of candidates) {
    if (c.score < g.scoreMin || !finite(...c.box) || c.box[2] <= c.box[0] || c.box[3] <= c.box[1]) continue;
    if (roiArea > 0 && boxArea(c.box) > g.maxRoiAreaRatio * roiArea) continue;
    const ctr = boxCenter(c.box);
    const distTorso = Math.hypot(ctr.x - wrist.x, ctr.y - wrist.y) / torsoPx;
    if (distTorso > g.maxWristDistTorso) continue;
    if (!best || distTorso < best.distTorso) best = { candidate: c, distTorso };
  }
  return best ?? "rejected";
}

/**
 * Estimated head tip: the box corner farthest from the wrist, i.e. the far end of the box diagonal
 * from the grip. A proxy only; worst when the racquet is near horizontal or vertical.
 */
export function headEstimate(box: Box, wrist: Point2): Point2 {
  const corners: Point2[] = [
    { x: box[0], y: box[1] },
    { x: box[2], y: box[1] },
    { x: box[0], y: box[3] },
    { x: box[2], y: box[3] },
  ];
  let best = corners[0] as Point2;
  let bestD = -1;
  for (const c of corners) {
    const d = Math.hypot(c.x - wrist.x, c.y - wrist.y);
    if (d > bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

/**
 * Rejects isolated jumps (02 §14.3): an observed centre is a spike when it is too far, for the
 * elapsed time, from both observed neighbours. Mutates `state`; returns the number rejected.
 */
export function rejectSpikes(
  timestampsMs: ArrayLike<number>,
  centers: ReadonlyArray<Point2 | null>,
  torsoPx: ArrayLike<number>,
  state: Uint8Array,
  maxSpeedTorsoPerS: number = DEFAULT_RACQUET_GATING.maxSpeedTorsoPerS,
): number {
  const n = state.length;
  const spikes: number[] = [];
  const tooFar = (i: number, j: number) => {
    const a = centers[i];
    const b = centers[j];
    const torso = torsoPx[i] as number;
    if (!a || !b || !(torso > 0)) return false;
    const dt = Math.abs((timestampsMs[i] as number) - (timestampsMs[j] as number)) / 1000;
    return Math.hypot(a.x - b.x, a.y - b.y) > maxSpeedTorsoPerS * torso * dt;
  };
  for (let i = 1; i < n - 1; i++) {
    if (state[i] !== RACQUET_STATE.observed) continue;
    if (state[i - 1] !== RACQUET_STATE.observed || state[i + 1] !== RACQUET_STATE.observed) continue;
    if (tooFar(i, i - 1) && tooFar(i, i + 1)) spikes.push(i);
  }
  for (const i of spikes) state[i] = RACQUET_STATE.rejected;
  return spikes.length;
}

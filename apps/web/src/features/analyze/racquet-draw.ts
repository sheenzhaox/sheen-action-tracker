import { RACQUET_STATE, boxCenter, headEstimate, type Box, type Point2 } from "@action-tracker/pose-core";
import { KP_STATE, PTRK_MISSING, type OtrkTrack, type PtrkTrack } from "@action-tracker/pose-core/io";

/** Racquet overlay (08 §6.5, MASTER §3.3): box, fading 600 ms path, hollow estimated-head diamond. */
export const RACQUET_TRAIL_MS = 600;
export type RacquetPath = "off" | "center" | "head";

export interface RacquetFrame {
  box: Box;
  center: Point2;
  /** Box corner farthest from the racquet-hand wrist; null without an observed wrist. */
  head: Point2 | null;
}

/** Per-frame racquet geometry in display px; null where the racquet is not observed. */
export function racquetFrames(racquet: OtrkTrack, pose: PtrkTrack): Array<RacquetFrame | null> {
  const k = pose.header.keypoints.length;
  const wristIndex = {
    left: pose.header.keypoints.indexOf("left_wrist"),
    right: pose.header.keypoints.indexOf("right_wrist"),
  };
  const wristAt = (i: number, side: "left" | "right"): Point2 | null => {
    const j = wristIndex[side];
    if (j < 0 || pose.kpState[i * k + j] !== KP_STATE.observed) return null;
    const x = pose.image[(i * k + j) * 4] as number;
    const y = pose.image[(i * k + j) * 4 + 1] as number;
    return x === PTRK_MISSING || y === PTRK_MISSING ? null : { x: x / 4, y: y / 4 };
  };
  const hand = racquet.header.dominantHand;
  const out: Array<RacquetFrame | null> = [];
  for (let i = 0; i < racquet.timestamps.length; i++) {
    if (racquet.state[i] !== RACQUET_STATE.observed) {
      out.push(null);
      continue;
    }
    const q = racquet.box.subarray(i * 4, i * 4 + 4);
    const box: Box = [(q[0] as number) / 4, (q[1] as number) / 4, (q[2] as number) / 4, (q[3] as number) / 4];
    const center = boxCenter(box);
    const wrists = (hand === "unknown" ? (["right", "left"] as const) : [hand])
      .map((s) => wristAt(i, s))
      .filter((w): w is Point2 => w !== null)
      .sort((a, b) => Math.hypot(a.x - center.x, a.y - center.y) - Math.hypot(b.x - center.x, b.y - center.y));
    out.push({ box, center, head: wrists[0] ? headEstimate(box, wrists[0]) : null });
  }
  return out;
}

/** Path segments ending at frame i: adjacent observed frames only, so gaps are never bridged. */
export function trailSegments(
  timestamps: Float64Array,
  frames: ReadonlyArray<RacquetFrame | null>,
  i: number,
  windowMs: number = RACQUET_TRAIL_MS,
): Array<{ from: number; to: number; ageMs: number }> {
  const segs: Array<{ from: number; to: number; ageMs: number }> = [];
  const now = timestamps[i] as number;
  for (let j = i; j > 0; j--) {
    const ageMs = now - (timestamps[j - 1] as number);
    if (ageMs > windowMs) break;
    if (frames[j] && frames[j - 1]) segs.push({ from: j - 1, to: j, ageMs });
  }
  return segs;
}

export function makeRacquetDrawer(
  racquet: OtrkTrack,
  pose: PtrkTrack,
  hidden: readonly { startMs: number; endMs: number }[] = [],
) {
  const frames = racquetFrames(racquet, pose);
  const suppressed = new Set<number>();
  if (hidden.length) {
    racquet.timestamps.forEach((t, i) => {
      if (hidden.some(window => t >= window.startMs && t <= window.endMs)) {
        suppressed.add(i);
        frames[i] = null;
      }
    });
  }
  /** Draws onto an already-painted overlay; returns whether frame i has an observed racquet. */
  return (
    ctx: CanvasRenderingContext2D,
    i: number,
    sx: number,
    sy: number,
    dpr: number,
    colors: { racquet: string; halo: string },
    path: RacquetPath,
  ): boolean => {
    if (suppressed.has(i)) return false;
    const cur = frames[i] ?? null;
    if (path === "off" || i < 0 || i >= frames.length) return cur !== null;
    const px = (p: Point2) => ({ x: p.x * sx, y: p.y * sy });
    const ref = cur ?? frames.slice(Math.max(0, i - 40), i).findLast((f) => f !== null) ?? null;
    const diagCss = ref ? Math.hypot((ref.box[2] - ref.box[0]) * sx, (ref.box[3] - ref.box[1]) * sy) / dpr : 120;
    const s = Math.min(1, Math.max(0.5, diagCss / 120));
    const pick = (f: RacquetFrame) => (path === "head" ? f.head : f.center);

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.setLineDash([]);
    const line = (a: Point2, b: Point2, width: number, color: string, alpha: number) => {
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    };
    const segs = trailSegments(racquet.timestamps, frames, i);
    for (const pass of ["halo", "line"] as const) {
      for (const seg of segs) {
        const a = pick(frames[seg.from] as RacquetFrame);
        const b = pick(frames[seg.to] as RacquetFrame);
        if (!a || !b) continue;
        const alpha = 1 - 0.7 * Math.min(1, seg.ageMs / RACQUET_TRAIL_MS);
        const w = 2.5 * s * dpr;
        if (pass === "halo") line(px(a), px(b), w + 2 * dpr, colors.halo, alpha);
        else line(px(a), px(b), w, colors.racquet, alpha);
      }
    }
    ctx.globalAlpha = 1;
    if (cur) {
      const a = px({ x: cur.box[0], y: cur.box[1] });
      const b = px({ x: cur.box[2], y: cur.box[3] });
      const w = 1.5 * s * dpr;
      for (const [color, width] of [
        [colors.halo, w + 2 * dpr],
        [colors.racquet, w],
      ] as const) {
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      }
      if (cur.head) {
        const h = px(cur.head);
        const r = 4 * s * dpr;
        for (const [color, width] of [
          [colors.halo, 2 * s * dpr + 2 * dpr],
          [colors.racquet, 2 * s * dpr],
        ] as const) {
          ctx.strokeStyle = color;
          ctx.lineWidth = width;
          ctx.beginPath();
          ctx.moveTo(h.x, h.y - r);
          ctx.lineTo(h.x + r, h.y);
          ctx.lineTo(h.x, h.y + r);
          ctx.lineTo(h.x - r, h.y);
          ctx.closePath();
          ctx.stroke();
        }
      }
    }
    ctx.restore();
    return cur !== null;
  };
}

import {
  FRAME_FLAG, KP_STATE, PTRK_LIMITS, PTRK_MISSING, PtrkError,
  dequantPx, dequantUnit, quantPx, quantUnit, type PtrkTrack,
} from "./ptrk.ts";
import { isJointName, type JointName } from "./skeleton.ts";
import type { ObservationFrame, PoseFrame, ProcessedPoseTrack, TrackedKeypoint } from "./track.ts";

export const POSTPROCESS_CONFIG = {
  version: "1.0.0",
  minVisibility: 0.5,
  maxJumpTorso: 1.5,
  maxGapMs: 100,
  gapFill: "cubic-hermite",
  resample: "linear",
  resampleHz: 120,
  filter: "butterworth2-filtfilt",
  padSamples: 9,
  bodyCutoffHz: 8,
  armCutoffHz: 12,
  maxNyquistFraction: 0.4,
} as const;

const cfg = POSTPROCESS_CONFIG;
const stepMs = 1000 / cfg.resampleHz;
const epsilon = 1e-6;
const minVisibility = quantUnit(cfg.minVisibility);
const trusted = ({ header }: PtrkTrack) => header.timeMap.trusted && header.timeMap.source === "identity";

/** Re-run only these gates on reload: PTRK v1 stores no raw provenance on its uniform grid. */
function gate(raw: PtrkTrack): PtrkTrack {
  const { header, timestamps, image } = raw;
  const { displayWidth, displayHeight } = header.video;
  if (header.processing.stage !== "raw" || ![displayWidth, displayHeight].every((n) => Number.isFinite(n) && n > 0)) {
    throw new PtrkError("expected raw pose with display dimensions");
  }
  const cuts = header.inferenceSegments.map((s) => s.fromMs);
  for (const revision of header.target.revisions) {
    const r = revision as { fromMs?: number; toMs?: number; atMs?: number } | null;
    const start = r?.fromMs ?? r?.atMs;
    if (start === undefined) throw new PtrkError("unknown target revision");
    cuts.push(start);
    if (r?.toMs !== undefined) cuts.push(r.toMs);
  }
  if (!cuts.every(Number.isFinite)) throw new PtrkError("invalid pose boundary");
  cuts.sort((a, b) => a - b);
  const flags = raw.flags.slice();
  const kpState = raw.kpState.slice();
  const k = header.keypoints.length;
  const torso = ["left_shoulder", "right_shoulder", "left_hip", "right_hip"].map((n) => header.keypoints.indexOf(n));
  let cut = 0;
  let jumpLimit = 0;
  for (let i = 0; i < timestamps.length; i++) {
    const t = timestamps[i]!;
    const prev = timestamps[i - 1];
    if (!Number.isFinite(t) || (prev !== undefined && t <= prev)) throw new PtrkError("invalid pose timestamp");
    let flag = flags[i]!;
    const changed = flag ^ (flags[i - 1] ?? flag);
    const atCut = cut < cuts.length && t >= cuts[cut]!;
    if (prev !== undefined && (atCut || (changed & (FRAME_FLAG.multiPerson | FRAME_FLAG.cpuFallback))
      || (trusted(raw) && t - prev > cfg.maxGapMs + epsilon))) {
      flag |= FRAME_FLAG.segmentBoundary;
    }
    while (cut < cuts.length && t >= cuts[cut]!) cut++;
    flags[i] = flag;
    if (flag & FRAME_FLAG.segmentBoundary) jumpLimit = 0;
    const base = i * k;
    const detected = (flag & FRAME_FLAG.detected) && !(flag & FRAME_FLAG.multiPerson);
    for (let p = base; p < base + k; p++) {
      const x = image[p * 4]!;
      const y = image[p * 4 + 1]!;
      if (!detected || x === PTRK_MISSING || y === PTRK_MISSING || image[p * 4 + 3]! < minVisibility) {
        kpState[p] = KP_STATE.missing;
      } else if (jumpLimit > 0 && kpState[p] === KP_STATE.observed && kpState[p - k] === KP_STATE.observed) {
        const q = (p - k) * 4;
        if (Math.hypot(x - image[q]!, y - image[q + 1]!) > jumpLimit) kpState[p] = KP_STATE.rejected;
      }
    }
    // Both axes use quarter-pixels, even in portrait.
    const coord = (n: number, axis: number) => image[(base + torso[n]!) * 4 + axis]!;
    const axisLength = (axis: number) => (coord(0, axis) + coord(1, axis) - coord(2, axis) - coord(3, axis)) / 2;
    jumpLimit = torso.every((j) => j >= 0 && kpState[base + j] === KP_STATE.observed)
      ? cfg.maxJumpTorso * Math.hypot(axisLength(0), axisLength(1)) : 0;
  }
  return { ...raw, flags, kpState };
}

/** Second-order Butterworth, odd reflection at each end and steady-state initial conditions. */
function lowPass(samples: Float64Array, hz: number) {
  const pad = cfg.padSamples;
  if (samples.length <= pad) return;
  const k = Math.tan(Math.PI * hz / cfg.resampleHz);
  const norm = 1 / (1 + Math.SQRT2 * k + k * k);
  const b = k * k * norm;
  const a1 = 2 * (k * k - 1) * norm;
  const a2 = (1 - Math.SQRT2 * k + k * k) * norm;
  const data = new Float64Array(samples.length + pad * 2);
  data.set(samples, pad);
  for (let i = 1; i <= pad; i++) {
    data[pad - i] = 2 * samples[0]! - samples[i]!;
    data[pad + samples.length - 1 + i] = 2 * samples.at(-1)! - samples.at(-1 - i)!;
  }
  for (let pass = 0; pass < 2; pass++) {
    let x1 = data[0]!, x2 = x1, y1 = x1, y2 = x1;
    for (let i = 0; i < data.length; i++) {
      const x = data[i]!;
      const y = b * (x + 2 * x1 + x2) - a1 * y1 - a2 * y2;
      data[i] = y;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
    }
    data.reverse();
  }
  samples.set(data.subarray(pad, pad + samples.length));
}

/** One joint, one continuous run. All interpolation and filter support stays inside it. */
function resampleJoint(
  raw: PtrkTrack, out: PtrkTrack, joint: number, indices: number[], offset: number, cutoff: number,
) {
  const t = raw.timestamps;
  const k = raw.header.keypoints.length;
  const origin = out.timestamps[offset]!;
  const first = offset + Math.ceil((t[indices[0]!]! - origin - epsilon) / stepMs);
  const last = offset + Math.floor((t[indices.at(-1)!]! - origin + epsilon) / stepMs);
  if (last < first) return;
  const x = new Float64Array(last - first + 1);
  const y = new Float64Array(x.length);
  const image = (i: number, axis: number) => raw.image[(i * k + joint) * 4 + axis]!;
  let right = 0;
  for (let i = first; i <= last; i++) {
    const time = out.timestamps[i]!;
    while (t[indices[right]!]! < time - epsilon) right++;
    const b = indices[right]!;
    const a = Math.abs(t[b]! - time) <= epsilon ? b : indices[right - 1]!;
    const gap = b - a > 1;
    const dt = t[b]! - t[a]!;
    const u = a === b ? 0 : (time - t[a]!) / dt;
    const sample = (axis: number) => {
      const start = image(a, axis), end = image(b, axis);
      const linear = start + u * (end - start);
      if (!gap) return linear;
      const before = indices[right - 2] ?? a, after = indices[right + 1] ?? b;
      const m0 = dt * (end - image(before, axis)) / (t[b]! - t[before]!);
      const m1 = dt * (image(after, axis) - start) / (t[after]! - t[a]!);
      return linear + u * (1 - u) * ((1 - u) * (m0 - end + start) - u * (m1 - end + start));
    };
    x[i - first] = sample(0) / 4;
    y[i - first] = sample(1) / 4;
    const p = i * k + joint;
    out.kpState[p] = gap ? KP_STATE.interpolated : KP_STATE.observed;
    out.image[p * 4 + 3] = Math.min(image(a, 3), image(b, 3));
    if (gap) out.flags[i] = out.flags[i]! | FRAME_FLAG.interpolated;
  }
  if (indices.length > 1) {
    const sourceHz = 1000 * (indices.length - 1) / (t[indices.at(-1)!]! - t[indices[0]!]!);
    const hz = Math.min(cutoff, cfg.maxNyquistFraction * sourceHz / 2);
    lowPass(x, hz);
    lowPass(y, hz);
  }
  for (let i = first; i <= last; i++) {
    const p = (i * k + joint) * 4;
    out.image[p] = quantPx(x[i - first]!);
    out.image[p + 1] = quantPx(y[i - first]!);
  }
}

interface Cutoffs {
  readonly armCutoffHz: number;
  readonly bodyCutoffHz: number;
}

function resample(raw: PtrkTrack, cutoffs: Cutoffs): PtrkTrack {
  if (![cutoffs.armCutoffHz, cutoffs.bodyCutoffHz].every(hz => Number.isFinite(hz) && hz > 0)) {
    throw new PtrkError("invalid low-pass frequency");
  }
  const { header, timestamps, flags } = raw;
  const k = header.keypoints.length;
  const segments = [];
  let frames = 0;
  for (let from = 0; from < timestamps.length;) {
    let to = from + 1;
    while (to < timestamps.length && !(flags[to]! & FRAME_FLAG.segmentBoundary)) to++;
    const duration = timestamps[to - 1]! - timestamps[from]!;
    const count = Math.floor((duration + epsilon) / stepMs) + 1;
    segments.push({ from, to, count, offset: frames });
    frames += count;
    from = to;
  }
  if (frames > PTRK_LIMITS.maxFrames) throw new PtrkError("resampled pose exceeds frame limit");
  // Only image-plane measurements are supported. Keep depth, world and presence in the raw file.
  const out: PtrkTrack = {
    header: {
      ...header, frames, hasPresence: false, hasWorld: false,
      processing: { ...header.processing, stage: "processed", resampleHz: cfg.resampleHz, filters: [cfg.filter] },
    },
    timestamps: new Float64Array(frames),
    flags: new Uint8Array(frames),
    kpState: new Uint8Array(frames * k).fill(KP_STATE.missing),
    image: new Int16Array(frames * k * 4).fill(PTRK_MISSING),
  };
  const nominal = header.video.fps / header.processing.frameStride;
  const maxHz = cfg.maxNyquistFraction * Math.min(cfg.resampleHz, nominal > 0 ? nominal : cfg.resampleHz) / 2;
  for (const { from, to, count, offset } of segments) {
    let source = from;
    for (let i = 0; i < count; i++) {
      const t = timestamps[from]! + i * stepMs;
      out.timestamps[offset + i] = t;
      while (source + 1 < to && timestamps[source + 1]! <= t + epsilon) source++;
      out.flags[offset + i] = flags[source]! & ~(FRAME_FLAG.interpolated | (i ? FRAME_FLAG.segmentBoundary : 0));
    }
    for (let j = 0; j < k; j++) {
      const arm = /^(left|right)_(elbow|wrist|index|pinky|thumb)$/.test(header.keypoints[j]!);
      const cutoff = Math.min(arm ? cutoffs.armCutoffHz : cutoffs.bodyCutoffHz, maxHz);
      const run: number[] = [];
      for (let i = from; i < to; i++) {
        if (raw.kpState[i * k + j] !== KP_STATE.observed) continue;
        if (run.length && timestamps[i]! - timestamps[run.at(-1)!]! > cfg.maxGapMs + epsilon) {
          resampleJoint(raw, out, j, run, offset, cutoff);
          run.length = 0;
        }
        run.push(i);
      }
      if (run.length) resampleJoint(raw, out, j, run, offset, cutoff);
    }
  }
  return out;
}

function toFrames({ header, timestamps, flags, kpState, image }: PtrkTrack): PoseFrame[] {
  const { displayWidth, displayHeight } = header.video;
  const states = ["observed", "interpolated", "missing", "rejected"] as const;
  let segment = 0;
  return Array.from(timestamps, (tMs, i) => {
    if (i > 0 && (flags[i]! & FRAME_FLAG.segmentBoundary)) segment++;
    const keypoints: Partial<Record<JointName, TrackedKeypoint>> = {};
    header.keypoints.forEach((name, j) => {
      if (!isJointName(name)) return;
      const p = i * header.keypoints.length + j;
      keypoints[name] = {
        x: dequantPx(image[p * 4]!) / displayWidth || 0,
        y: dequantPx(image[p * 4 + 1]!) / displayHeight || 0,
        visibility: dequantUnit(image[p * 4 + 3]!) || 0,
        state: states[kpState[p]!]!,
      };
    });
    return { tMs, segment, keypoints };
  });
}

export function materializePose<T extends ObservationFrame>(processed: PtrkTrack, observations: readonly T[]) {
  const { video, processing } = processed.header;
  if (processing.stage !== "processed") throw new PtrkError("expected a processed pose");
  return {
    frameSize: { width: video.displayWidth, height: video.displayHeight },
    sampleRateHz: processing.resampleHz ?? 0,
    frames: toFrames(processed),
    observations,
  };
}

export function postprocessPose(raw: PtrkTrack, cutoffs: Cutoffs = POSTPROCESS_CONFIG) {
  const gated = gate(raw);
  const processed: PtrkTrack = trusted(raw) ? resample(gated, cutoffs) : {
    ...gated,
    header: {
      ...raw.header, hasWorld: false, hasPresence: false,
      processing: { ...raw.header.processing, stage: "processed", resampleHz: undefined, filters: [] },
    },
    timestamps: raw.timestamps.slice(),
    image: raw.image.slice(),
    world: undefined,
    presence: undefined,
  };
  return { processed, track: materializePose(processed, toFrames(gated)) };
}

export function restoreProcessedPose(processed: PtrkTrack, raw: PtrkTrack): ProcessedPoseTrack {
  const { processing, video, target } = processed.header;
  const input = raw.header;
  if (processing.stage !== "processed" || trusted(processed) !== trusted(raw)
    || video.sha256 !== input.video.sha256 || target.personTrackId !== input.target.personTrackId
    || video.displayWidth !== input.video.displayWidth || video.displayHeight !== input.video.displayHeight
    || processing.resampleHz !== (trusted(raw) ? cfg.resampleHz : undefined)) {
    throw new PtrkError("processed pose does not match raw pose");
  }
  return materializePose(processed, toFrames(gate(raw)));
}

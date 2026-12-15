import { describe, expect, it } from "vitest";
import { observationCoverage } from "./index.ts";
import {
  FRAME_FLAG, KP_STATE, PTRK_MISSING, PtrkError, decodePtrk, encodePtrk,
  postprocessPose, quantPx, quantUnit, restoreProcessedPose, type PtrkTrack,
} from "./io.ts";

// Deliberately not MediaPipe order. Portrait image with a 100 px torso.
const names = ["right_wrist", "left_hip", "right_hip", "left_shoulder", "right_shoulder"];
const k = names.length;
const wrist = ["right_wrist"] as const;
const grid = (n: number, fps = 60) => Array.from({ length: n }, (_, i) => i * 1000 / fps);

function makeRaw(times: number[], wristX = (_i: number) => 100): PtrkTrack {
  const frames = times.length;
  const image = new Int16Array(frames * k * 4);
  for (let i = 0; i < frames; i++) {
    for (let j = 0; j < k; j++) {
      image.set([quantPx(j ? 180 : wristX(i)), quantPx(j >= 3 ? 220 : 320), 0, quantUnit(0.9)], (i * k + j) * 4);
    }
  }
  return {
    header: {
      schema: "ptrk/1", skeleton: "test", canonicalMap: "canonical/1", keypoints: names, frames,
      video: {
        sha256: "0".repeat(64), durationMs: times.at(-1) ?? 0, fps: 60, displayWidth: 360, displayHeight: 640,
        rotation: 90, codec: "hvc1", hdr: "none",
      },
      provider: { id: "test", modelSha256: "1".repeat(64), delegate: "GPU" },
      hasWorld: false, hasPresence: false, timeMap: { source: "identity", trusted: true },
      inferenceSegments: [], processing: { stage: "raw", inferenceLongEdge: 1280, frameStride: 1 },
      target: { personTrackId: 0, selection: "auto-single", revisions: [] }, createdAt: "2026-12-15",
    },
    timestamps: Float64Array.from(times),
    flags: new Uint8Array(frames).fill(FRAME_FLAG.detected),
    kpState: new Uint8Array(frames * k),
    image,
  };
}

describe("tennis pose postprocessing", () => {
  it("preserves gated observations and pixel geometry across a PTRK round trip", () => {
    const raw = makeRaw([10, 25, 44, 60, 76, 91, 110], (i) => [100, 200, 200, 20, 200, 200, 200][i]!);
    raw.image[k * 4 * 5 + 3] = quantUnit(0.49);
    const original = encodePtrk(raw);
    const { track, processed } = postprocessPose(raw);
    expect(encodePtrk(raw)).toEqual(original);
    expect(track.observations!.map((f) => f.tMs)).toEqual([...raw.timestamps]);
    expect(track.observations!.map((f) => f.keypoints.right_wrist!.state)).toEqual([
      "observed", "observed", "observed", "rejected", "observed", "missing", "observed",
    ]);
    expect(track.observations![1]!.keypoints.right_wrist).toMatchObject({ x: 200 / 360, y: 0.5 });
    expect(track.frames).toHaveLength(13);
    track.frames.forEach((f, i) => expect(f.tMs).toBeCloseTo(10 + i * 1000 / 120));
    expect(track.frames[6]!.keypoints.right_wrist!.state).toBe("interpolated");
    expect(processed.flags[6]! & FRAME_FLAG.interpolated).toBeTruthy();
    expect(observationCoverage(track, wrist, 10, 110, 44).keyWindowInterpolated).toBe(false);
    expect(restoreProcessedPose(decodePtrk(encodePtrk(processed)), decodePtrk(original))).toEqual(track);
  });

  it("does not upgrade missing raw samples at 30 fps on a 120 Hz grid", () => {
    const raw = makeRaw(grid(10, 30));
    raw.flags[3] = 0;
    raw.kpState[7 * k + 1] = KP_STATE.missing;
    const { track } = postprocessPose(raw);
    expect(track.frames[12]!.keypoints.right_wrist!.state).toBe("interpolated");
    expect(track.frames[16]!.keypoints.right_wrist!.state).toBe("observed");
    expect(observationCoverage(track, wrist, 0, 300, 100)).toEqual({
      observedRatio: 0.9, maxGapMs: 400 / 3 - 200 / 3, keyWindowInterpolated: true,
    });
    expect(observationCoverage(track, ["right_wrist", "left_hip"], 0, 300, 175)).toMatchObject({
      observedRatio: 0.8, keyWindowInterpolated: false,
    });
    expect(observationCoverage(track, wrist, -80, 350, 200).maxGapMs).toBe(80);
    expect(observationCoverage(track, wrist, 175, 400, 200).maxGapMs).toBe(100);
  });

  it("includes the derivative stencil at a peak despite sufficient raw coverage", () => {
    const raw = makeRaw(grid(13));
    raw.image[7 * k * 4] = PTRK_MISSING;
    const { track } = postprocessPose(raw);
    const coverage = observationCoverage(track, wrist, 0, 200, 100);
    expect(coverage.observedRatio).toBe(12 / 13);
    expect(coverage.maxGapMs).toBeCloseTo(1000 / 30);
    expect(coverage.keyWindowInterpolated).toBe(true);
    expect(observationCoverage(track, wrist, 0, 200, 50).keyWindowInterpolated).toBe(false);
    expect(observationCoverage({ ...track, observations: undefined, frames: track.observations! }, wrist, 0, 200, 50)
      .observedRatio).toBe(12 / 13);
  });

  it("fills a short gap with cubic support without flagging the two observed endpoints", () => {
    const raw = makeRaw(grid(5), (i) => [100, 100, 0, 120, 160][i]!);
    raw.flags[2] = 0;
    const { track } = postprocessPose(raw);
    const points = track.frames.map((f) => f.keypoints.right_wrist!);
    expect(points[2]!.state).toBe("observed");
    expect(points[6]!.state).toBe("observed");
    expect(points[4]!.state).toBe("interpolated");
    expect(points[4]!.x * 360).toBeCloseTo(106.75);
  });

  it("leaves long joint gaps empty and never filters or fills across hard cuts", () => {
    const raw = makeRaw(grid(45), (i) => i < 12 ? 50 : i < 24 ? 300 : 75);
    for (let i = 5; i < 12; i++) raw.kpState[i * k] = KP_STATE.missing;
    raw.flags[24] = FRAME_FLAG.detected | FRAME_FLAG.segmentBoundary;
    raw.header.inferenceSegments = [{ fromMs: 500, toMs: 600, delegate: "CPU" }];
    raw.header.target.revisions = [{ fromMs: 600, toMs: 700 }];
    const { track } = postprocessPose(raw);
    expect(track.frames[16]!.keypoints.right_wrist!.state).toBe("missing");
    expect(track.frames[8]!.keypoints.right_wrist!.x).toBe(50 / 360);
    expect(track.frames[46]!.keypoints.right_wrist!.x).toBe(300 / 360);
    expect(track.frames[47]!.keypoints.right_wrist!.x).toBe(75 / 360);
    expect(track.frames.filter((f, i) => f.segment !== track.frames[i - 1]?.segment).map((f) => f.tMs))
      .toEqual([0, 400, 500, 600, 700]);
    const edge = makeRaw([0, 16, 32, 48]);
    edge.flags[2] = FRAME_FLAG.detected | FRAME_FLAG.segmentBoundary;
    edge.flags[1] = 0;
    expect(postprocessPose(edge).track.frames[1]!.keypoints.right_wrist!.state).toBe("missing");
  });

  it("limits the zero-phase low-pass by actual source cadence, not metadata or the grid", () => {
    const raw = makeRaw(grid(61, 30), (i) => 150 + 40 * Math.cos(2 * Math.PI * 10 * i / 30));
    const { track } = postprocessPose(raw);
    const px = (i: number) => track.frames[i]!.keypoints.right_wrist!.x * 360;
    // At 30 fps the cutoff is 6 Hz: the 10 Hz component is strongly attenuated but not delayed.
    expect(px(120)).toBeGreaterThan(151);
    expect(px(120)).toBeLessThan(156);
    expect(px(119)).toBeLessThan(px(120));
    expect(px(121)).toBe(px(119));
  });

  it("keeps playback times and unsmoothed positions only when time is untrusted", () => {
    const raw = makeRaw([0, 35, 87, 98, 210], (i) => i === 1 ? 230 : 100);
    raw.header.timeMap = { source: "unknown", trusted: false };
    raw.image[k * 4 * 2 + 3] = quantUnit(0.1);
    const { track, processed } = postprocessPose(raw);
    expect(track.frames).toEqual(track.observations);
    expect(track.sampleRateHz).toBe(0);
    expect(processed.header.processing.resampleHz).toBeUndefined();
    expect(processed.timestamps).toEqual(raw.timestamps);
    expect(processed.image).toEqual(raw.image);
    expect(track.frames[2]!.keypoints.right_wrist!.state).toBe("missing");
    expect(restoreProcessedPose(decodePtrk(encodePtrk(processed)), raw)).toEqual(track);
  });

  it("handles empty, one-frame and discontinuous inputs without inventing samples", () => {
    const empty = postprocessPose(makeRaw([])).track;
    expect(observationCoverage(empty, wrist, 0, 100, 50)).toEqual({
      observedRatio: 0, maxGapMs: 100, keyWindowInterpolated: true,
    });
    const raw = makeRaw([12, 1e9]);
    const { track, processed } = postprocessPose(raw);
    expect(track.frames).toEqual(track.observations);
    raw.header.video = { ...raw.header.video, sha256: "2".repeat(64) };
    expect(() => restoreProcessedPose(processed, raw)).toThrow(PtrkError);
  });
});

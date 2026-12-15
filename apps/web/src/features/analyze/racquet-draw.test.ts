import { describe, expect, it } from "vitest";
import { DEFAULT_RACQUET_GATING, DEFAULT_RACQUET_ROI, RACQUET_STATE } from "@action-tracker/pose-core";
import { KP_STATE, MEDIAPIPE_POSE_33, PTRK_MISSING, type OtrkTrack, type PtrkTrack } from "@action-tracker/pose-core/io";
import { racquetFrames, trailSegments } from "./racquet-draw";

const K = MEDIAPIPE_POSE_33.length;
const RIGHT_WRIST = MEDIAPIPE_POSE_33.indexOf("right_wrist");
const LEFT_WRIST = MEDIAPIPE_POSE_33.indexOf("left_wrist");

function pose(frames: number): PtrkTrack {
  const image = new Int16Array(frames * K * 4).fill(PTRK_MISSING);
  const kpState = new Uint8Array(frames * K).fill(KP_STATE.missing);
  const setWrist = (i: number, j: number, x: number, y: number) => {
    kpState[i * K + j] = KP_STATE.observed;
    image.set([x * 4, y * 4, 0, 9000], (i * K + j) * 4);
  };
  for (let i = 0; i < frames; i++) {
    setWrist(i, RIGHT_WRIST, 100, 300);
    setWrist(i, LEFT_WRIST, 900, 300);
  }
  return {
    header: { keypoints: [...MEDIAPIPE_POSE_33] } as PtrkTrack["header"],
    timestamps: Float64Array.from({ length: frames }, (_, i) => i * 100),
    flags: new Uint8Array(frames),
    kpState,
    image,
  };
}

function racquet(states: number[], hand: "left" | "right" | "unknown"): OtrkTrack {
  const f = states.length;
  const box = new Int16Array(f * 4).fill(PTRK_MISSING);
  states.forEach((s, i) => {
    if (s === RACQUET_STATE.observed) box.set([120 * 4, 100 * 4, 300 * 4, 280 * 4], i * 4);
  });
  return {
    header: {
      schema: "otrk/1",
      object: "tennis_racket",
      frames: f,
      video: { sha256: "", displayWidth: 1000, displayHeight: 600 },
      provider: { id: "t", modelSha256: "", delegate: "GPU", inputSize: 320 },
      dominantHand: hand,
      roi: { anchor: "racquet_wrist", ...DEFAULT_RACQUET_ROI },
      gating: DEFAULT_RACQUET_GATING,
      createdAt: "",
    },
    timestamps: Float64Array.from({ length: f }, (_, i) => i * 100),
    state: Uint8Array.from(states),
    box,
    score: new Int16Array(f).fill(PTRK_MISSING),
    roi: new Int16Array(f * 4).fill(PTRK_MISSING),
  };
}

describe("racquetFrames", () => {
  it("derives the centre and the head corner away from the racquet-hand wrist", () => {
    const [f] = racquetFrames(racquet([RACQUET_STATE.observed], "right"), pose(1));
    expect(f?.center).toEqual({ x: 210, y: 190 });
    // Right wrist at (100, 300): farthest corner is top-right.
    expect(f?.head).toEqual({ x: 300, y: 100 });
  });

  it("uses the nearer wrist when the racquet hand is unknown", () => {
    const [f] = racquetFrames(racquet([RACQUET_STATE.observed], "unknown"), pose(1));
    expect(f?.head).toEqual({ x: 300, y: 100 });
  });

  it("returns null for frames that are not observed", () => {
    const frames = racquetFrames(racquet([RACQUET_STATE.rejected, RACQUET_STATE.missing], "right"), pose(2));
    expect(frames).toEqual([null, null]);
  });
});

describe("trailSegments", () => {
  it("connects only adjacent observed frames inside the window", () => {
    const o = RACQUET_STATE.observed;
    const m = RACQUET_STATE.missing;
    const r = racquet([o, o, m, o, o, o, o, o, o, o], "right");
    const frames = racquetFrames(r, pose(10));
    // Window 600 ms at 100 ms/frame from frame 9: frames 3..9; the gap at 2 is never bridged.
    const segs = trailSegments(r.timestamps, frames, 9);
    expect(segs.map((s) => [s.from, s.to])).toEqual([
      [8, 9],
      [7, 8],
      [6, 7],
      [5, 6],
      [4, 5],
      [3, 4],
    ]);
    // From frame 3 the older piece 0→1 is still drawn, but never joined across the gap to 3.
    expect(trailSegments(r.timestamps, frames, 3).map((s) => [s.from, s.to])).toEqual([[0, 1]]);
  });
});

import { describe, expect, it } from "vitest";
import {
  RACQUET_STATE,
  boxCenter,
  headEstimate,
  racquetRoi,
  rejectSpikes,
  roiToImage,
  selectRacquet,
  type Box,
} from "./racquet.ts";

describe("racquetRoi", () => {
  it("centres a square of sideTorso × torso on the wrist", () => {
    expect(racquetRoi({ x: 500, y: 400 }, 100, 1280, 720)).toEqual([350, 250, 650, 550]);
  });

  it("shifts instead of shrinking at the image edge, keeping it square", () => {
    const roi = racquetRoi({ x: 20, y: 700 }, 100, 1280, 720) as Box;
    expect(roi).toEqual([0, 420, 300, 720]);
    expect(roi[2] - roi[0]).toBe(roi[3] - roi[1]);
  });

  it("applies the minimum side for a small figure and caps at the image size", () => {
    expect(racquetRoi({ x: 640, y: 360 }, 20, 1280, 720)).toEqual([560, 280, 720, 440]);
    expect(racquetRoi({ x: 640, y: 360 }, 1000, 1280, 720)).toEqual([280, 0, 1000, 720]);
  });

  it("returns null without a usable wrist or torso", () => {
    expect(racquetRoi({ x: Number.NaN, y: 1 }, 100, 1280, 720)).toBeNull();
    expect(racquetRoi({ x: 1, y: 1 }, 0, 1280, 720)).toBeNull();
  });
});

describe("roiToImage", () => {
  it("maps model-input pixels back to the source image", () => {
    expect(roiToImage([0, 160, 320, 320], [100, 200, 400, 500], 320)).toEqual([100, 350, 400, 500]);
  });
});

describe("selectRacquet", () => {
  const roi: Box = [0, 0, 600, 600];
  const wrist = { x: 300, y: 300 };

  it("returns null when nothing was detected", () => {
    expect(selectRacquet([], wrist, 100, roi)).toBeNull();
  });

  it("keeps the passing candidate nearest the wrist", () => {
    const near = { box: [300, 280, 420, 340] as Box, score: 0.4 };
    const far = { box: [380, 200, 440, 300] as Box, score: 0.9 };
    const r = selectRacquet([far, near], wrist, 100, roi);
    expect(r).not.toBe("rejected");
    expect(r && r !== "rejected" && r.candidate).toBe(near);
  });

  it("rejects low scores, distant boxes and boxes filling the crop", () => {
    const low = { box: [300, 300, 340, 340] as Box, score: 0.1 };
    const distant = { box: [500, 500, 560, 560] as Box, score: 0.9 };
    const huge = { box: [0, 0, 590, 590] as Box, score: 0.9 };
    expect(selectRacquet([low, distant, huge], wrist, 100, roi)).toBe("rejected");
  });
});

describe("headEstimate", () => {
  it("is the box corner farthest from the wrist", () => {
    const box: Box = [100, 100, 200, 300];
    expect(headEstimate(box, { x: 110, y: 290 })).toEqual({ x: 200, y: 100 });
    expect(boxCenter(box)).toEqual({ x: 150, y: 200 });
  });
});

describe("rejectSpikes", () => {
  const ts = [0, 16.7, 33.3, 50, 66.7];
  const torso = [100, 100, 100, 100, 100];

  it("rejects an isolated jump but keeps a fast, consistent swing", () => {
    // 60 torso/s × 100 px × 16.7 ms ≈ 100 px per frame allowed.
    const centers = [
      { x: 0, y: 0 },
      { x: 80, y: 0 },
      { x: 900, y: 0 },
      { x: 240, y: 0 },
      { x: 320, y: 0 },
    ];
    const state = new Uint8Array(5).fill(RACQUET_STATE.observed);
    expect(rejectSpikes(ts, centers, torso, state)).toBe(1);
    expect([...state]).toEqual([0, 0, RACQUET_STATE.rejected, 0, 0]);
  });

  it("does not judge a frame without two observed neighbours", () => {
    const centers = [{ x: 0, y: 0 }, { x: 900, y: 0 }, null, { x: 0, y: 0 }, { x: 0, y: 0 }];
    const state = Uint8Array.from([0, 0, RACQUET_STATE.missing, 0, 0]);
    expect(rejectSpikes(ts, centers, torso, state)).toBe(0);
  });
});

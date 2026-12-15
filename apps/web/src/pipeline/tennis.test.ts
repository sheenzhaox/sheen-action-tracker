import { describe, expect, it } from "vitest";
import { evaluateSwings, type SwingLabel } from "@action-tracker/analysis-tennis";
import {
  FRAME_FLAG, KP_STATE, postprocessPose, quantPx, readPtrkFile, recipeHash, writePtrkFile, type PtrkTrack,
} from "@action-tracker/pose-core/io";
import fixture from "../../../../fixtures/tennis/synthetic.labels.json";
import { analyzeTennis, replayTennis, tennisRecipe } from "./tennis";
import type { PipelineOptions } from "./protocol";

const settings: PipelineOptions = {
  model: "full", delegate: "GPU", inferenceLongEdge: 1280, analysisType: "tennis",
  dominantHand: "right", backhandType: "two_handed", view: "back", racquet: null,
};

// Independent 60 fps source: a smooth wrist drive, then its mirror with the second hand alongside.
function clip(): PtrkTrack {
  const frames = 240;
  const keypoints = ["left_shoulder", "right_shoulder", "left_hip", "right_hip", "right_wrist", "left_wrist", "right_elbow"];
  const image = new Int16Array(frames * keypoints.length * 4);
  for (let i = 0; i < frames; i++) {
    const u = i % 120;
    const wrist = 640 + (i < 120 ? 1 : -1) * (45 - 140 * Math.tanh((u - 60) / 4));
    const points = [[580, 200], [700, 200], [610, 400], [670, 400], [wrist, 320], [i < 120 ? 500 : wrist, 300], [730, 270]];
    points.forEach(([x, y], j) => image.set([quantPx(x!), quantPx(y!), 0, 9000], (i * keypoints.length + j) * 4));
  }
  return {
    header: {
      schema: "ptrk/1", skeleton: fixture.source, canonicalMap: "canonical/1", keypoints, frames,
      video: { sha256: "0".repeat(64), durationMs: 4000, fps: 60, displayWidth: 1280, displayHeight: 720,
        codec: "synthetic", rotation: 0, hdr: "none" },
      provider: { id: "test", modelSha256: "1".repeat(64), delegate: "CPU" },
      hasWorld: false, hasPresence: false, timeMap: { source: "identity", trusted: true },
      inferenceSegments: [], processing: { stage: "raw", inferenceLongEdge: 1280, frameStride: 1 },
      target: { personTrackId: 0, selection: "auto-single", revisions: [] }, createdAt: "2026-12-15",
    },
    timestamps: Float64Array.from({ length: frames }, (_, i) => i * 1000 / 60),
    flags: new Uint8Array(frames).fill(FRAME_FLAG.detected),
    kpState: new Uint8Array(frames * keypoints.length).fill(KP_STATE.observed), image,
  };
}

describe("tennis pipeline from raw pose to stored results", () => {
  it("matches both labelled swings without racquet detection and replays from processed PTRK + manifest alone", async () => {
    const { track, processed } = postprocessPose(await readPtrkFile(await writePtrkFile(clip())));
    const recipe = tennisRecipe(track, settings);
    const report = analyzeTennis(track, recipe);
    const labels = fixture.swings.map(({ label, ...times }): SwingLabel => {
      if (label !== "forehand" && label !== "backhand") throw new Error("Invalid fixture label");
      return { label, ...times };
    });
    const score = evaluateSwings(labels, report.events, report.quality.timeTrusted);
    // The short 0.45-torso grip change between drives is not a third swing.
    expect(report.events.map(e => e.label)).toEqual(["forehand", "backhand"]);
    expect(score).toMatchObject({ matched: 2, extra: 0, missed: 0, timed: 2, classificationAccuracy: 1 });
    expect(score.peakMaeMs).toBeLessThanOrEqual(1000 / 60);
    const reloaded = await readPtrkFile(await writePtrkFile(processed));
    expect(JSON.stringify(replayTennis(reloaded, JSON.parse(JSON.stringify(recipe))))).toBe(JSON.stringify(report));
    const changed = { ...recipe, config: { ...recipe.config, peakThresholdTorsoPerS: 30 } };
    expect(await recipeHash(changed)).not.toBe(await recipeHash(recipe));
    expect(replayTennis(reloaded, changed).events).toHaveLength(0);
  });

  it("preserves missing source evidence through resampling, compression and reanalysis", async () => {
    const raw = clip();
    raw.flags[60] = 0;
    const { track, processed } = postprocessPose(raw);
    const report = replayTennis(await readPtrkFile(await writePtrkFile(processed)), tennisRecipe(track, settings));
    const peaks = report.metrics.filter(m => m.key === "tennis.wrist_speed_peak");
    expect(peaks[0]).toMatchObject({ status: "unavailable", reasonCode: "depends_on_interpolation" });
    expect(peaks[1]).toMatchObject({ status: "experimental" });
  });

  it("can refilter the same saved raw PTRK without altering the sampling evidence", async () => {
    const raw = await readPtrkFile(await writePtrkFile(clip()));
    const baseline = postprocessPose(raw);
    const filtered = postprocessPose(raw, { armCutoffHz: 3, bodyCutoffHz: 6 });
    expect(filtered.processed.image).not.toEqual(baseline.processed.image);
    expect(tennisRecipe(filtered.track, settings).samples).toEqual(tennisRecipe(baseline.track, settings).samples);
  });
});

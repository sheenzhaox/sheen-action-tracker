import type { AnalysisContext, AnalysisResult } from "@action-tracker/analysis-core";
import { groundstrokePack } from "@action-tracker/analysis-tennis";
import { CANONICAL_JOINTS, RACQUET_STATE, type ObservationFrame, type ProcessedPoseTrack } from "@action-tracker/pose-core";
import { materializePose, type OtrkTrack, type PtrkTrack } from "@action-tracker/pose-core/io";
import type { PipelineOptions } from "./protocol.ts";

// The processed grid cannot tell us which joints were actually observed at source times.
// Keep that evidence with the recipe, not as a change to the PTRK v1 wire format.
type Sample = [tMs: number, segment: number, observed: string, racquet?: boolean];

export function tennisRecipe(track: ProcessedPoseTrack, options: PipelineOptions, racquet?: OtrkTrack) {
  const source = track.observations;
  if (!source || (racquet && racquet.timestamps.length !== source.length)) {
    throw new Error("Missing or mismatched original tennis observations");
  }
  const samples: Sample[] = source.map(({ tMs, segment, keypoints }, i) => {
    const mask = CANONICAL_JOINTS.map(j => keypoints[j]?.state === "observed" ? "1" : "0").join("");
    if (!racquet) return [tMs, segment, mask];
    if (racquet.timestamps[i] !== tMs) throw new Error("Racquet timestamps do not match the original pose");
    return [tMs, segment, mask, racquet.state[i] === RACQUET_STATE.observed];
  });
  return {
    packId: groundstrokePack.id,
    packVersion: groundstrokePack.version,
    config: groundstrokePack.defaultConfig,
    observation: groundstrokePack.requirements.observation,
    samples,
    athlete: { dominantHand: options.dominantHand ?? "unknown", backhandType: options.backhandType ?? "unknown" },
    view: options.view,
  };
}

type TennisRecipe = ReturnType<typeof tennisRecipe>;

export function analyzeTennis(track: ProcessedPoseTrack, recipe: TennisRecipe): AnalysisResult {
  if (recipe.packId !== groundstrokePack.id || recipe.packVersion !== groundstrokePack.version) {
    throw new Error("Incompatible tennis analysis version");
  }
  const ctx: AnalysisContext = {
    timeTrusted: track.sampleRateHz > 0,
    athlete: recipe.athlete,
    view: recipe.view,
    racquet: recipe.samples[0]?.[3] === undefined ? undefined :
      recipe.samples.map(([tMs, , , seen]) => ({ tMs, observed: seen === true })),
  };
  return groundstrokePack.analyze(track, ctx, recipe.config);
}

/** Re-evaluate rule settings with processed PTRK and the original manifest, without the video. */
export function replayTennis(processed: PtrkTrack, recipe: TennisRecipe) {
  const observations = recipe.samples.map(([tMs, segment, mask], i): ObservationFrame => {
    if (!Number.isFinite(tMs) || (i && tMs <= recipe.samples[i - 1]![0]) || !Number.isInteger(segment)
      || mask.length !== CANONICAL_JOINTS.length || /[^01]/.test(mask)) {
      throw new Error("Invalid tennis observation evidence");
    }
    const keypoints: Partial<Record<string, { state: "observed" }>> = {};
    CANONICAL_JOINTS.forEach((name, j) => {
      if (mask[j] === "1") keypoints[name] = { state: "observed" };
    });
    return { tMs, segment, keypoints };
  });
  return analyzeTennis(materializePose(processed, observations), recipe);
}

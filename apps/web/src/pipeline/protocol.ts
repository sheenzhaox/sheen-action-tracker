import type { OtrkTrack, PtrkTrack } from "@action-tracker/pose-core/io";
import type { AnalysisResult, AthleteSnapshot, CameraView } from "@action-tracker/analysis-core";

export type ModelVariant = "full" | "lite";
export type RacquetModelVariant = "lite0" | "lite2";
export type AnalysisType = "skeleton" | "tennis";
export type DominantHand = "right" | "left" | "unknown";

export interface PipelineOptions {
  model: ModelVariant;
  delegate: "GPU" | "CPU";
  inferenceLongEdge: number;
  /** Absent on runs saved before tennis existed (treated as "skeleton"). */
  analysisType?: AnalysisType;
  /** Per-analysis snapshot until athlete profiles exist (ADR-015). */
  dominantHand?: DominantHand;
  backhandType?: AthleteSnapshot["backhandType"];
  view?: Exclude<CameraView, "front">;
  /** Tennis only; null = racquet detection off. */
  racquet?: RacquetModelVariant | null;
}

export interface ProbeInfo {
  codec: string;
  codedWidth: number;
  codedHeight: number;
  /** Upright (rotated) display size. */
  displayWidth: number;
  displayHeight: number;
  rotation: number;
  /** 2×2 orientation matrix [a, b, c, d] from tkhd, normalised to ±1/0. */
  orientation: [number, number, number, number];
  durationMs: number;
  fps: number;
  frameCount: number;
  hdr: "none" | "hlg" | "pq" | "unknown";
  timeTrusted: boolean;
  timeNote?: string;
}

export type Stage = "loadModel" | "probe" | "analyze" | "postprocess" | "swings" | "save";

export interface Timings {
  modelLoadMs: number;
  modelInitMs: number;
  readMs: number;
  decodeWaitMs: number;
  prepMs: number;
  inferMs: number;
  inferP50Ms: number;
  inferP95Ms: number;
  postprocessMs?: number;
  swingsMs?: number;
  encodeMs: number;
  saveMs: number;
  totalMs: number;
}

export interface RacquetSummary {
  model: RacquetModelVariant;
  providerId: string;
  delegate: "GPU" | "CPU";
  gpuError?: string;
  modelSha256: string;
  dominantHand: DominantHand;
  /** Frames where a usable wrist and torso allowed a search. */
  framesSearched: number;
  framesObserved: number;
  framesRejected: number;
  framesSpikes: number;
  otrkBytes: number;
  timings: { loadMs: number; initMs: number; cropMs: number; detectMs: number; detectP50Ms: number; detectP95Ms: number };
}

export interface RunSummary {
  analysisId: string;
  options: PipelineOptions;
  videoSha256: string;
  probe: ProbeInfo;
  /** Upright image size actually fed to the model. */
  inferenceSize: { width: number; height: number };
  providerId: string;
  delegate: "GPU" | "CPU";
  gpuError?: string;
  modelSha256: string;
  firstFrame?: { format: string | null; colorSpace: string };
  framesDecoded: number;
  framesWithPose: number;
  ptrkBytes: number;
  recipeHash: string;
  opfsPath: string;
  timings: Timings;
  racquet?: RacquetSummary;
  tennis?: { processedSha256: string; reportSha256: string };
}

export type ErrorCode =
  | "noVideoTrack"
  | "codecUnsupported"
  | "decodeFailed"
  | "modelLoadFailed"
  | "analysisFailed"
  | "saveFailed"
  | "cancelled"
  | "unknown";

export type ToWorker =
  | { type: "start"; file: File; options: PipelineOptions }
  | { type: "videoHash"; sha256: string }
  | { type: "pause" | "resume" }
  | { type: "cancel" };

export type FromWorker =
  | { type: "stage"; stage: Stage }
  | { type: "probe"; probe: ProbeInfo }
  | { type: "progress"; done: number; total: number }
  | { type: "done"; summary: RunSummary; track: PtrkTrack; racquet?: OtrkTrack; report?: AnalysisResult }
  | { type: "error"; code: ErrorCode; detail: string };

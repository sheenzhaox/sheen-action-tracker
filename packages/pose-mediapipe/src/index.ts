import {
  FilesetResolver,
  ObjectDetector,
  PoseLandmarker,
  type Landmark,
  type NormalizedLandmark,
} from "@mediapipe/tasks-vision";
import type { PoseProvider, RacquetCandidate, RacquetProvider, RawPose, RawPoseFrame } from "@action-tracker/pose-core";
import { MEDIAPIPE_POSE_33 } from "@action-tracker/pose-core/io";

export const TASKS_VISION_VERSION = "1.2.0";

export interface MediaPipeModel {
  /** "lite" | "full" | "heavy" */
  readonly variant: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export interface MediaPipeOptions {
  /** Directory serving vision_wasm_module_internal.{js,wasm}, self-hosted (no CDN). */
  readonly wasmBase: string;
  readonly model: MediaPipeModel;
  readonly delegate: "GPU" | "CPU";
  readonly numPoses?: number;
}

function toArray(points: ReadonlyArray<NormalizedLandmark | Landmark>, k: number) {
  const out = new Float32Array(k * 4);
  let presence: Float32Array | undefined;
  for (let i = 0; i < k; i++) {
    const p = points[i];
    if (!p) {
      out.fill(Number.NaN, i * 4, i * 4 + 4);
      continue;
    }
    out[i * 4] = p.x;
    out[i * 4 + 1] = p.y;
    out[i * 4 + 2] = p.z;
    out[i * 4 + 3] = p.visibility;
    if (p.presence !== undefined) {
      presence ??= new Float32Array(k).fill(Number.NaN);
      presence[i] = p.presence;
    }
  }
  return { out, presence };
}

let loaderInstance = 0;

/**
 * tasks-vision clears self.ModuleFactory after each task loads, and a repeated import() of the same
 * loader URL is served from the module cache without re-running; a unique query re-runs it.
 */
async function freshFileset(wasmBase: string) {
  const fileset = await FilesetResolver.forVisionTasks(wasmBase, true);
  const sep = fileset.wasmLoaderPath.includes("?") ? "&" : "?";
  return { ...fileset, wasmLoaderPath: `${fileset.wasmLoaderPath}${sep}instance=${++loaderInstance}` };
}

/**
 * Creates a PoseLandmarker in VIDEO mode. Always passes an explicit OffscreenCanvas: tasks-vision's
 * own OffscreenCanvas detection keys off the Safari UA and wrongly falls back to `document` in a
 * worker on iOS Chrome/Edge (UA without "Version/x").
 */
export async function createMediaPipePoseProvider(
  opts: MediaPipeOptions,
): Promise<PoseProvider<TexImageSource>> {
  const fileset = await freshFileset(opts.wasmBase);
  const landmarker = await PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetBuffer: opts.model.bytes, delegate: opts.delegate },
    canvas: new OffscreenCanvas(1, 1),
    runningMode: "VIDEO",
    numPoses: opts.numPoses ?? 1,
    outputSegmentationMasks: false,
  });
  const k = MEDIAPIPE_POSE_33.length;

  return {
    id: `mediapipe.pose_landmarker_${opts.model.variant}@tasks-vision-${TASKS_VISION_VERSION}`,
    keypoints: MEDIAPIPE_POSE_33,
    delegate: opts.delegate,
    modelSha256: opts.model.sha256,
    detect(frame: TexImageSource, timestampMs: number): RawPoseFrame {
      const result = landmarker.detectForVideo(frame, timestampMs);
      const poses: RawPose[] = result.landmarks.map((lm, i) => {
        const { out: image, presence } = toArray(lm, k);
        const worldLm = result.worldLandmarks[i];
        return {
          image,
          ...(presence && { presence }),
          ...(worldLm && { world: toArray(worldLm, k).out }),
        };
      });
      result.close();
      return { timestampMs, poses };
    },
    dispose() {
      landmarker.close();
    },
  };
}

/** GPU first; on any init failure fall back to CPU and report why (02 §5). */
export async function createWithFallback(
  opts: Omit<MediaPipeOptions, "delegate">,
  prefer: "GPU" | "CPU" = "GPU",
): Promise<{ provider: PoseProvider<TexImageSource>; gpuError?: string }> {
  if (prefer === "CPU") return { provider: await createMediaPipePoseProvider({ ...opts, delegate: "CPU" }) };
  try {
    return { provider: await createMediaPipePoseProvider({ ...opts, delegate: "GPU" }) };
  } catch (e) {
    return {
      provider: await createMediaPipePoseProvider({ ...opts, delegate: "CPU" }),
      gpuError: e instanceof Error ? e.message : String(e),
    };
  }
}

export interface RacquetModel {
  /** "lite0" | "lite2" */
  readonly variant: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly inputSize: number;
}

export interface RacquetOptions {
  readonly wasmBase: string;
  readonly model: RacquetModel;
  readonly delegate: "GPU" | "CPU";
  readonly scoreThreshold: number;
  readonly maxResults: number;
}

/**
 * COCO "tennis racket" detector (ADR-017). IMAGE mode, because with an unknown racquet hand the
 * same frame is searched twice (one crop per wrist), which VIDEO mode's timestamps would forbid.
 */
export async function createMediaPipeRacquetProvider(
  opts: RacquetOptions,
): Promise<RacquetProvider<TexImageSource>> {
  const fileset = await freshFileset(opts.wasmBase);
  const detector = await ObjectDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetBuffer: opts.model.bytes, delegate: opts.delegate },
    canvas: new OffscreenCanvas(1, 1),
    runningMode: "IMAGE",
    categoryAllowlist: ["tennis racket"],
    scoreThreshold: opts.scoreThreshold,
    maxResults: opts.maxResults,
  });
  return {
    id: `mediapipe.efficientdet_${opts.model.variant}@tasks-vision-${TASKS_VISION_VERSION}`,
    delegate: opts.delegate,
    modelSha256: opts.model.sha256,
    inputSize: opts.model.inputSize,
    detect(image: TexImageSource): RacquetCandidate[] {
      const out: RacquetCandidate[] = [];
      for (const d of detector.detect(image).detections) {
        const b = d.boundingBox;
        const score = d.categories[0]?.score;
        if (!b || score === undefined) continue;
        out.push({ box: [b.originX, b.originY, b.originX + b.width, b.originY + b.height], score });
      }
      return out;
    },
    dispose() {
      detector.close();
    },
  };
}

export async function createRacquetWithFallback(
  opts: Omit<RacquetOptions, "delegate">,
  prefer: "GPU" | "CPU" = "GPU",
): Promise<{ provider: RacquetProvider<TexImageSource>; gpuError?: string }> {
  if (prefer === "CPU") return { provider: await createMediaPipeRacquetProvider({ ...opts, delegate: "CPU" }) };
  try {
    return { provider: await createMediaPipeRacquetProvider({ ...opts, delegate: "GPU" }) };
  } catch (e) {
    return {
      provider: await createMediaPipeRacquetProvider({ ...opts, delegate: "CPU" }),
      gpuError: e instanceof Error ? e.message : String(e),
    };
  }
}

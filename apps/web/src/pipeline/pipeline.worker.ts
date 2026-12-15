/// <reference lib="webworker" />
import { createRacquetWithFallback, createWithFallback } from "@action-tracker/pose-mediapipe";
import {
  DEFAULT_RACQUET_GATING,
  DEFAULT_RACQUET_ROI,
  RACQUET_STATE,
  boxCenter,
  racquetRoi,
  rejectSpikes,
  roiToImage,
  selectRacquet,
  type Box,
  type Point2,
  type PoseProvider,
  type RacquetProvider,
  type RawPoseFrame,
} from "@action-tracker/pose-core";
import {
  FRAME_FLAG,
  KP_STATE,
  MEDIAPIPE_POSE_33,
  POSTPROCESS_CONFIG,
  PTRK_MISSING,
  gzipBytes,
  postprocessPose,
  quantMm,
  quantPx,
  quantUnit,
  recipeHash,
  sha256Hex,
  writeOtrkFile,
  writePtrkFile,
  type OtrkTrack,
  type PtrkHeader,
  type PtrkTrack,
} from "@action-tracker/pose-core/io";
import { MODELS, RACQUET_MODELS, WASM_BASE } from "./assets.ts";
import { PipelineError, demux, type DemuxedVideo } from "./demux.ts";
import { inferenceScale, nextDetectTimestamp, percentile, uprightTransform } from "./frame-math.ts";
import { writeOpfsFile } from "./opfs.ts";
import { analyzeTennis, tennisRecipe } from "./tennis.ts";
import type {
  DominantHand,
  ErrorCode,
  FromWorker,
  PipelineOptions,
  RacquetSummary,
  RunSummary,
  Timings,
  ToWorker,
} from "./protocol.ts";
import {
  MANIFEST_FILE,
  PROCESSED_FILE,
  PTRK_FILE,
  RACQUET_FILE,
  REPORT_FILE,
  commitAnalysis,
  lockName,
  recordsFromTrack,
  removeAnalysisDir,
} from "../storage/analyses.ts";

const post = (msg: FromWorker, transfer: Transferable[] = []) => self.postMessage(msg, transfer);

let cancelled = false;
let paused = false;
let resume: (() => void) | undefined;
let pauseStarted = 0;
let pausedMs = 0;

async function checkpoint() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  while (paused && !cancelled) await new Promise<void>((resolve) => { resume = resolve; });
  if (cancelled) throw new PipelineError("cancelled", "cancelled");
}

let resolveHash: ((sha: string) => void) | undefined;
const videoHash = new Promise<string>((resolve) => {
  resolveHash = resolve;
});

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const msg = e.data;
  if (msg.type === "start") {
    const analysisId = crypto.randomUUID();
    // The lock marks the OPFS folder as in use so startup clean-up in another tab skips it.
    const work = () => run(analysisId, msg.file, msg.options);
    void (navigator.locks ? navigator.locks.request(lockName(analysisId), work) : work());
  } else if (msg.type === "videoHash") resolveHash?.(msg.sha256);
  else if (msg.type === "pause" && !paused) {
    paused = true;
    pauseStarted = performance.now();
  } else if (msg.type === "resume" || msg.type === "cancel") {
    if (msg.type === "cancel") cancelled = true;
    if (paused) pausedMs += performance.now() - pauseStarted;
    paused = false;
    resume?.();
    resume = undefined;
  }
};

interface FrameRacquet {
  state: number;
  /** Display px. */
  box?: Box;
  score?: number;
  roi?: Box;
  /** Torso length in display px; NaN when unknown. */
  torso: number;
  searched: boolean;
}

interface FrameResult {
  tMs: number;
  pose: RawPoseFrame["poses"][number] | undefined;
  racquet?: FrameRacquet;
}

async function fetchVerified(url: string, sha256: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`model HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = await sha256Hex(bytes);
  if (got !== sha256) throw new Error(`model sha256 mismatch: ${got}`);
  return bytes;
}

async function loadModel(variant: PipelineOptions["model"]) {
  const m = MODELS[variant];
  return { variant: m.variant, bytes: await fetchVerified(m.url, m.sha256), sha256: m.sha256 };
}

const joint = (name: string) => MEDIAPIPE_POSE_33.indexOf(name);
const WRIST = { left: joint("left_wrist"), right: joint("right_wrist") } as const;
const TORSO_SIDES = [
  [joint("left_shoulder"), joint("left_hip")],
  [joint("right_shoulder"), joint("right_hip")],
] as const;

async function run(analysisId: string, file: File, options: PipelineOptions) {
  const t: Timings = {
    modelLoadMs: 0,
    modelInitMs: 0,
    readMs: 0,
    decodeWaitMs: 0,
    prepMs: 0,
    inferMs: 0,
    inferP50Ms: 0,
    inferP95Ms: 0,
    encodeMs: 0,
    saveMs: 0,
    totalMs: 0,
  };
  const tStart = performance.now();
  let provider: PoseProvider<TexImageSource> | undefined;
  let racquetProvider: RacquetProvider<TexImageSource> | undefined;
  let decoder: VideoDecoder | undefined;
  const queue: VideoFrame[] = [];
  const racquetVariant = options.analysisType === "tennis" ? (options.racquet ?? null) : null;
  const hand: DominantHand = options.dominantHand ?? "unknown";
  const rt = { loadMs: 0, initMs: 0, cropMs: 0, detectMs: 0 };
  let racquetGpuError: string | undefined;
  let failure: ErrorCode = "unknown";
  try {
    post({ type: "stage", stage: "loadModel" });
    // Absolute URL: Vite dev rewrites relative dynamic imports (adds ?import), which breaks /public files.
    const wasmBase = new URL(WASM_BASE, self.location.href).href;
    let t0 = performance.now();
    let model;
    try {
      model = await loadModel(options.model);
    } catch (err) {
      throw Object.assign(new Error(String(err)), { code: "modelLoadFailed" as ErrorCode });
    }
    t.modelLoadMs = performance.now() - t0;
    t0 = performance.now();
    let created;
    try {
      created = await createWithFallback({ wasmBase, model, numPoses: 1 }, options.delegate);
    } catch (err) {
      throw Object.assign(new Error(String(err)), { code: "modelLoadFailed" as ErrorCode });
    }
    provider = created.provider;
    t.modelInitMs = performance.now() - t0;

    if (racquetVariant) {
      const m = RACQUET_MODELS[racquetVariant];
      try {
        t0 = performance.now();
        const bytes = await fetchVerified(m.url, m.sha256);
        rt.loadMs = performance.now() - t0;
        t0 = performance.now();
        const rc = await createRacquetWithFallback(
          {
            wasmBase,
            model: { variant: m.variant, bytes, sha256: m.sha256, inputSize: m.inputSize },
            scoreThreshold: DEFAULT_RACQUET_GATING.scoreMin,
            maxResults: 3,
          },
          options.delegate,
        );
        racquetProvider = rc.provider;
        racquetGpuError = rc.gpuError;
        rt.initMs = performance.now() - t0;
      } catch (err) {
        throw Object.assign(new Error(String(err)), { code: "modelLoadFailed" as ErrorCode });
      }
    }
    const roiSize = racquetProvider?.inputSize ?? 1;
    const roiCanvas = new OffscreenCanvas(roiSize, roiSize);
    const roiCtx = racquetProvider ? roiCanvas.getContext("2d", { alpha: false }) : null;
    const detectTimes: number[] = [];
    const searchHands: Array<"left" | "right"> = hand === "unknown" ? ["right", "left"] : [hand];

    post({ type: "stage", stage: "probe" });
    let video: DemuxedVideo | undefined;
    let canvas: OffscreenCanvas | undefined;
    let ctx: OffscreenCanvasRenderingContext2D | null = null;
    let prepKey = "";
    let lastDetectTs = -1;
    let firstFrame: RunSummary["firstFrame"];
    let decodeError: string | undefined;
    let wake: (() => void) | undefined;
    const results: FrameResult[] = [];
    const inferTimes: number[] = [];
    let lastProgress = 0;

    /** Searches a wrist-centred crop of the inference image (02 §14.1); returns display-px results. */
    const findRacquet = (pose: FrameResult["pose"], src: OffscreenCanvas): FrameRacquet => {
      const p = video!.probe;
      const kx = p.displayWidth / src.width;
      const ky = p.displayHeight / src.height;
      const g = DEFAULT_RACQUET_GATING;
      const miss: FrameRacquet = { state: RACQUET_STATE.missing, torso: Number.NaN, searched: false };
      if (!pose) return miss;
      const pt = (j: number) => {
        const x = pose.image[j * 4] as number;
        const y = pose.image[j * 4 + 1] as number;
        const v = pose.image[j * 4 + 3] as number;
        return Number.isFinite(x) && Number.isFinite(y) && v >= g.minWristVisibility
          ? { x: x * src.width, y: y * src.height }
          : null;
      };
      const lengths = TORSO_SIDES.map(([s, h]) => [pt(s), pt(h)] as const)
        .filter((ab): ab is readonly [Point2, Point2] => !!ab[0] && !!ab[1])
        .map(([a, b]) => Math.hypot(a.x - b.x, a.y - b.y));
      if (!lengths.length) return miss;
      const torso = lengths.reduce((a, b) => a + b, 0) / lengths.length;
      const out: FrameRacquet = { ...miss, torso: torso * kx };
      let best: { box: Box; score: number; dist: number; roi: Box } | undefined;
      let rejected = false;
      let spent = 0;
      for (const side of searchHands) {
        const wrist = pt(WRIST[side]);
        if (!wrist) continue;
        const roi = racquetRoi(wrist, torso, src.width, src.height, DEFAULT_RACQUET_ROI);
        if (!roi) continue;
        let tp = performance.now();
        roiCtx!.drawImage(src, roi[0], roi[1], roi[2] - roi[0], roi[3] - roi[1], 0, 0, roiSize, roiSize);
        rt.cropMs += performance.now() - tp;
        tp = performance.now();
        const candidates = racquetProvider!
          .detect(roiCanvas)
          .map((c) => ({ box: roiToImage(c.box, roi, roiSize), score: c.score }));
        spent += performance.now() - tp;
        out.searched = true;
        out.roi ??= roi;
        const sel = selectRacquet(candidates, wrist, torso, roi, g);
        if (sel === "rejected") rejected = true;
        else if (sel && (!best || sel.distTorso < best.dist)) {
          best = { box: sel.candidate.box, score: sel.candidate.score, dist: sel.distTorso, roi };
        }
      }
      if (out.searched) {
        rt.detectMs += spent;
        detectTimes.push(spent);
      }
      const toDisplay = (b: Box): Box => [b[0] * kx, b[1] * ky, b[2] * kx, b[3] * ky];
      if (out.roi) out.roi = toDisplay(out.roi);
      if (best) return { ...out, state: RACQUET_STATE.observed, box: toDisplay(best.box), score: best.score, roi: toDisplay(best.roi) };
      return { ...out, state: rejected ? RACQUET_STATE.rejected : RACQUET_STATE.missing };
    };

    const processFrame = (frame: VideoFrame) => {
      const p = video!.probe;
      const tMs = frame.timestamp / 1000;
      firstFrame ??= { format: frame.format, colorSpace: JSON.stringify(frame.colorSpace.toJSON()) };
      let tp = performance.now();
      const key = `${frame.displayWidth}x${frame.displayHeight}`;
      if (key !== prepKey) {
        const scale = inferenceScale(p.displayWidth, p.displayHeight, options.inferenceLongEdge);
        const up = uprightTransform(p.orientation, frame.displayWidth, frame.displayHeight, scale);
        canvas = new OffscreenCanvas(up.width, up.height);
        ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx) throw new PipelineError("decodeFailed", "2D OffscreenCanvas unavailable");
        ctx.setTransform(...up.transform);
        prepKey = key;
      }
      ctx!.drawImage(frame, 0, 0, frame.displayWidth, frame.displayHeight);
      frame.close();
      t.prepMs += performance.now() - tp;

      lastDetectTs = nextDetectTimestamp(tMs, lastDetectTs);
      tp = performance.now();
      const out = provider!.detect(canvas!, lastDetectTs);
      const dt = performance.now() - tp;
      t.inferMs += dt;
      inferTimes.push(dt);
      const racquet = racquetProvider ? findRacquet(out.poses[0], canvas!) : undefined;
      results.push({ tMs, pose: out.poses[0], ...(racquet && { racquet }) });

      const now = performance.now();
      if (now - lastProgress > 100) {
        lastProgress = now;
        post({ type: "progress", done: results.length, total: p.frameCount });
      }
    };

    const drain = async (maxDecodeQueue: number) => {
      while (queue.length) processFrame(queue.shift()!);
      let stalledSince = performance.now();
      while (decoder && decoder.decodeQueueSize > maxDecodeQueue) {
        if (decodeError) throw new PipelineError("decodeFailed", decodeError);
        if (performance.now() - stalledSince > 10_000) throw new PipelineError("decodeFailed", "decoder stalled");
        const tw = performance.now();
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 20);
        });
        t.decodeWaitMs += performance.now() - tw;
        if (queue.length) stalledSince = performance.now();
        while (queue.length) processFrame(queue.shift()!);
      }
      await checkpoint();
    };

    await demux(file, {
      isCancelled: () => cancelled,
      addReadTime: (ms) => {
        t.readMs += ms;
      },
      onReady: async (v) => {
        video = v;
        post({ type: "probe", probe: v.probe });
        const support = await VideoDecoder.isConfigSupported(v.config).catch(() => ({ supported: false }));
        if (!support.supported) throw new PipelineError("codecUnsupported", v.config.codec);
        decoder = new VideoDecoder({
          output: (frame) => {
            queue.push(frame);
            wake?.();
          },
          error: (err) => {
            decodeError = err.message;
            wake?.();
          },
        });
        decoder.configure(v.config);
        post({ type: "stage", stage: "analyze" });
      },
      onChunks: async (chunks) => {
        for (const chunk of chunks) {
          if (cancelled) throw new PipelineError("cancelled", "cancelled");
          if (decodeError) throw new PipelineError("decodeFailed", decodeError);
          decoder!.decode(chunk);
          if (decoder!.decodeQueueSize > 6 || queue.length > 2) await drain(3);
        }
        await drain(6);
      },
    });
    if (!video || !decoder) throw new PipelineError("noVideoTrack", "no video");
    // Keep closing frames while flushing: the decoder's output pool is small and flush() never
    // resolves while all its frames sit unprocessed in our queue.
    let flushed = false;
    let flushError: unknown;
    decoder.flush().then(
      () => {
        flushed = true;
        wake?.();
      },
      (err: unknown) => {
        flushError = err;
        flushed = true;
        wake?.();
      },
    );
    let stalledSince = performance.now();
    while (!flushed || queue.length) {
      if (cancelled) throw new PipelineError("cancelled", "cancelled");
      if (decodeError) throw new PipelineError("decodeFailed", decodeError);
      if (queue.length) {
        while (queue.length) processFrame(queue.shift()!);
        await checkpoint();
        stalledSince = performance.now();
        continue;
      }
      if (performance.now() - stalledSince > 10_000) throw new PipelineError("decodeFailed", "decoder flush stalled");
      const tw = performance.now();
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 20);
      });
      t.decodeWaitMs += performance.now() - tw;
    }
    if (flushError) throw new PipelineError("decodeFailed", String(flushError));
    if (decodeError) throw new PipelineError("decodeFailed", decodeError);
    if (results.length === 0) throw new PipelineError("decodeFailed", "decoder produced no frames");
    post({ type: "progress", done: results.length, total: results.length });

    await checkpoint();
    results.sort((a, b) => a.tMs - b.tMs);
    // PTRK requires strictly increasing timestamps; drop exact duplicates the container may produce.
    const unique = results.filter((r, i) => i === 0 || r.tMs > (results[i - 1] as FrameResult).tMs);
    const track = buildRawTrack(unique, video, provider, await videoHash, options);
    let racquetTrack: OtrkTrack | undefined;
    let spikes = 0;
    if (racquetProvider) {
      ({ track: racquetTrack, spikes } = buildRacquetTrack(unique, track.header, racquetProvider, hand));
    }
    let processed: PtrkTrack | undefined;
    let analysis: ReturnType<typeof tennisRecipe> | null = null;
    let report: ReturnType<typeof analyzeTennis> | undefined;
    if (options.analysisType === "tennis") {
      failure = "analysisFailed";
      post({ type: "stage", stage: "postprocess" });
      const before = performance.now();
      const pose = postprocessPose(track);
      processed = pose.processed;
      t.postprocessMs = performance.now() - before;
      await checkpoint();
      post({ type: "stage", stage: "swings" });
      const analyzeStart = performance.now();
      analysis = tennisRecipe(pose.track, options, racquetTrack);
      report = analyzeTennis(pose.track, analysis);
      t.swingsMs = performance.now() - analyzeStart;
      await checkpoint();
    }
    failure = "saveFailed";
    post({ type: "stage", stage: "save" });
    let te = performance.now();
    const ptrkGz = await writePtrkFile(track);
    const rawPtrkSha256 = await sha256Hex(ptrkGz);
    const otrkGz = racquetTrack && await writeOtrkFile(racquetTrack);
    const processedGz = processed && await writePtrkFile(processed);
    const reportGz = report && await gzipBytes(new TextEncoder().encode(JSON.stringify(report)));
    const tennis = processedGz && reportGz && {
      processedSha256: await sha256Hex(processedGz),
      reportSha256: await sha256Hex(reportGz),
    };
    const racquetRecipe = racquetProvider && {
      providerId: racquetProvider.id,
      modelSha256: racquetProvider.modelSha256,
      delegate: racquetProvider.delegate,
      inputSize: racquetProvider.inputSize,
      detectorScoreThreshold: DEFAULT_RACQUET_GATING.scoreMin,
      maxResults: 3,
      roi: { anchor: "racquet_wrist", ...DEFAULT_RACQUET_ROI },
      gating: DEFAULT_RACQUET_GATING,
      otrkSha256: await sha256Hex(otrkGz!),
    };
    const recipe = {
      schema: "recipe/1",
      input: {
        videoSha256: track.header.video.sha256, rawPtrkSha256,
        ...(tennis && { processedPtrkSha256: tennis.processedSha256 }),
      },
      inference: {
        providerId: provider.id,
        modelSha256: provider.modelSha256,
        delegate: provider.delegate,
        segments: track.header.inferenceSegments,
        inferenceLongEdge: options.inferenceLongEdge,
        frameStride: 1,
        numPoses: 1,
        roi: null,
      },
      coordinates: {
        rotation: video.probe.rotation,
        orientation: video.probe.orientation,
        displayWidth: video.probe.displayWidth,
        displayHeight: video.probe.displayHeight,
      },
      timeMap: track.header.timeMap,
      target: track.header.target,
      // Only tennis runs add these keys, so skeleton recipes (and their hashes) are unchanged.
      ...(analysis && {
        analysisType: "tennis",
        athlete: analysis.athlete,
        racquet: racquetRecipe ?? null,
      }),
      postprocess: analysis ? POSTPROCESS_CONFIG : null,
      analysis,
    };
    const hash = await recipeHash(recipe);
    t.encodeMs = performance.now() - te;

    te = performance.now();
    const ptrkPath = await writeOpfsFile(analysisId, PTRK_FILE, ptrkGz);
    if (otrkGz) await writeOpfsFile(analysisId, RACQUET_FILE, otrkGz);
    if (processedGz) await writeOpfsFile(analysisId, PROCESSED_FILE, processedGz);
    if (reportGz) await writeOpfsFile(analysisId, REPORT_FILE, reportGz);
    t.saveMs = performance.now() - te;
    await checkpoint();

    const sorted = [...inferTimes].sort((a, b) => a - b);
    t.inferP50Ms = percentile(sorted, 50);
    t.inferP95Ms = percentile(sorted, 95);
    t.totalMs = performance.now() - tStart - pausedMs;

    let racquetSummary: RacquetSummary | undefined;
    if (racquetProvider && racquetTrack && racquetVariant) {
      const st = racquetTrack.state;
      const count = (s: number) => st.reduce((n, v) => n + (v === s ? 1 : 0), 0);
      const dSorted = [...detectTimes].sort((a, b) => a - b);
      racquetSummary = {
        model: racquetVariant,
        providerId: racquetProvider.id,
        delegate: racquetProvider.delegate,
        ...(racquetGpuError && { gpuError: racquetGpuError }),
        modelSha256: racquetProvider.modelSha256,
        dominantHand: hand,
        framesSearched: unique.filter((r) => r.racquet?.searched).length,
        framesObserved: count(RACQUET_STATE.observed),
        framesRejected: count(RACQUET_STATE.rejected),
        framesSpikes: spikes,
        otrkBytes: otrkGz?.length ?? 0,
        timings: {
          ...rt,
          detectP50Ms: percentile(dSorted, 50),
          detectP95Ms: percentile(dSorted, 95),
        },
      };
    }

    const summary: RunSummary = {
      analysisId,
      options,
      videoSha256: track.header.video.sha256,
      probe: video.probe,
      inferenceSize: { width: canvas?.width ?? 0, height: canvas?.height ?? 0 },
      providerId: provider.id,
      delegate: provider.delegate,
      ...(created.gpuError && { gpuError: created.gpuError }),
      modelSha256: provider.modelSha256,
      ...(firstFrame && { firstFrame }),
      framesDecoded: results.length,
      framesWithPose: unique.filter((r) => r.pose).length,
      ptrkBytes: ptrkGz.length,
      recipeHash: hash,
      opfsPath: ptrkPath,
      timings: { ...t },
      ...(racquetSummary && { racquet: racquetSummary }),
      ...(tennis && { tennis }),
    };
    const manifest = {
      schema: "manifest/1",
      analysisId,
      createdAt: track.header.createdAt,
      app: { build: import.meta.env.MODE },
      // Outside the recipe, so the file name and timings never change recipeHash.
      source: { fileName: file.name },
      recipe,
      recipeHash: hash,
      run: summary,
    };
    await writeOpfsFile(analysisId, MANIFEST_FILE, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
    if (cancelled) throw new PipelineError("cancelled", "cancelled");
    // The IndexedDB record is the commit marker (02 §12); recovery can rebuild it from the files above.
    const records = recordsFromTrack({
      id: analysisId,
      header: track.header,
      flags: track.flags,
      createdAt: track.header.createdAt,
      recipeHash: hash,
      ptrkBytes: ptrkGz.length,
      fileName: file.name,
      kind: options.analysisType === "tennis" ? "tennis" : "skeleton",
      summary,
    });
    await commitAnalysis(records.analysis, records.recording);

    const transfer = [track.timestamps.buffer, track.flags.buffer, track.kpState.buffer, track.image.buffer];
    if (track.world) transfer.push(track.world.buffer);
    if (track.presence) transfer.push(track.presence.buffer);
    if (racquetTrack) {
      const r = racquetTrack;
      transfer.push(r.timestamps.buffer, r.state.buffer, r.box.buffer, r.score.buffer, r.roi.buffer);
    }
    post({ type: "done", summary, track, report, ...(racquetTrack && { racquet: racquetTrack }) }, transfer);
  } catch (err) {
    for (const f of queue) f.close();
    await removeAnalysisDir(analysisId).catch(() => undefined);
    const code: ErrorCode =
      err instanceof PipelineError ? err.code : (err instanceof Error && "code" in err && err.code === "modelLoadFailed" ? "modelLoadFailed" : failure);
    post({ type: "error", code, detail: err instanceof Error ? err.message : String(err) });
  } finally {
    if (decoder && decoder.state !== "closed") decoder.close();
    provider?.dispose();
    racquetProvider?.dispose();
  }
}

function buildRacquetTrack(
  results: FrameResult[],
  pose: PtrkHeader,
  provider: RacquetProvider<TexImageSource>,
  hand: DominantHand,
): { track: OtrkTrack; spikes: number } {
  const f = results.length;
  const timestamps = Float64Array.from(results, (r) => r.tMs);
  const state = new Uint8Array(f).fill(RACQUET_STATE.missing);
  const box = new Int16Array(f * 4).fill(PTRK_MISSING);
  const score = new Int16Array(f).fill(PTRK_MISSING);
  const roi = new Int16Array(f * 4).fill(PTRK_MISSING);
  const centers: Array<Point2 | null> = [];
  const torso = new Float64Array(f);
  results.forEach((r, i) => {
    const rq = r.racquet;
    torso[i] = rq?.torso ?? Number.NaN;
    centers.push(rq?.box ? boxCenter(rq.box) : null);
    if (!rq) return;
    state[i] = rq.state;
    if (rq.box) box.set(rq.box.map(quantPx), i * 4);
    if (rq.score !== undefined) score[i] = quantUnit(rq.score);
    if (rq.roi) roi.set(rq.roi.map(quantPx), i * 4);
  });
  const spikes = rejectSpikes(timestamps, centers, torso, state, DEFAULT_RACQUET_GATING.maxSpeedTorsoPerS);
  return {
    spikes,
    track: {
      header: {
        schema: "otrk/1",
        object: "tennis_racket",
        frames: f,
        video: { sha256: pose.video.sha256, displayWidth: pose.video.displayWidth, displayHeight: pose.video.displayHeight },
        provider: { id: provider.id, modelSha256: provider.modelSha256, delegate: provider.delegate, inputSize: provider.inputSize },
        dominantHand: hand,
        roi: { anchor: "racquet_wrist", ...DEFAULT_RACQUET_ROI },
        gating: DEFAULT_RACQUET_GATING,
        createdAt: pose.createdAt,
      },
      timestamps,
      state,
      box,
      score,
      roi,
    },
  };
}

function buildRawTrack(
  results: FrameResult[],
  video: DemuxedVideo,
  provider: PoseProvider<TexImageSource>,
  videoSha256: string,
  options: PipelineOptions,
): PtrkTrack {
  const k = MEDIAPIPE_POSE_33.length;
  const f = results.length;
  const { displayWidth: W, displayHeight: H } = video.probe;
  const timestamps = new Float64Array(f);
  const flags = new Uint8Array(f);
  const kpState = new Uint8Array(f * k).fill(KP_STATE.missing);
  const image = new Int16Array(f * k * 4).fill(PTRK_MISSING);
  const world = new Int16Array(f * k * 4).fill(PTRK_MISSING);
  const hasPresence = results.some((r) => r.pose?.presence);
  const presence = hasPresence ? new Int16Array(f * k).fill(PTRK_MISSING) : undefined;
  const cpu = provider.delegate === "CPU" ? FRAME_FLAG.cpuFallback : 0;

  results.forEach((r, i) => {
    timestamps[i] = r.tMs;
    flags[i] = cpu;
    const pose = r.pose;
    if (!pose) return;
    flags[i] |= FRAME_FLAG.detected;
    for (let j = 0; j < k; j++) {
      const o = (i * k + j) * 4;
      const x = pose.image[j * 4] as number;
      if (!Number.isFinite(x)) continue;
      // Raw stage: every point the model returned is "observed"; visibility gating happens in post-processing.
      kpState[i * k + j] = KP_STATE.observed;
      image[o] = quantPx(x * W);
      image[o + 1] = quantPx((pose.image[j * 4 + 1] as number) * H);
      image[o + 2] = quantPx((pose.image[j * 4 + 2] as number) * W);
      image[o + 3] = quantUnit(pose.image[j * 4 + 3] as number);
      if (pose.world) {
        world[o] = quantMm(pose.world[j * 4] as number);
        world[o + 1] = quantMm(pose.world[j * 4 + 1] as number);
        world[o + 2] = quantMm(pose.world[j * 4 + 2] as number);
        world[o + 3] = quantUnit(pose.world[j * 4 + 3] as number);
      }
      if (presence && pose.presence) presence[i * k + j] = quantUnit(pose.presence[j] as number);
    }
  });

  const first = timestamps[0] ?? 0;
  const last = timestamps[f - 1] ?? 0;
  const header: PtrkHeader = {
    schema: "ptrk/1",
    skeleton: "mediapipe-pose/33",
    canonicalMap: "canonical/1",
    keypoints: [...MEDIAPIPE_POSE_33],
    frames: f,
    video: {
      sha256: videoSha256,
      durationMs: video.probe.durationMs,
      fps: video.probe.fps,
      displayWidth: W,
      displayHeight: H,
      rotation: video.probe.rotation,
      codec: video.probe.codec,
      hdr: video.probe.hdr,
    },
    provider: { id: provider.id, modelSha256: provider.modelSha256, delegate: provider.delegate },
    hasWorld: true,
    hasPresence,
    timeMap: { source: video.probe.timeTrusted ? "identity" : "unknown", trusted: video.probe.timeTrusted },
    inferenceSegments: [{ fromMs: first, toMs: last, delegate: provider.delegate }],
    processing: { stage: "raw", inferenceLongEdge: options.inferenceLongEdge, frameStride: 1 },
    target: { personTrackId: 0, selection: "auto-single", revisions: [] },
    createdAt: new Date().toISOString(),
  };
  return { header, timestamps, flags, kpState, image, world, ...(presence && { presence }) };
}

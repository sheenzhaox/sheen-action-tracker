import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CaretLeft, CaretRight, Pause, Play } from "@phosphor-icons/react";
import type { OtrkTrack, PtrkTrack } from "@action-tracker/pose-core/io";
import type { AnalysisResult } from "@action-tracker/analysis-core";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { t } from "@/messages";
import { makeRacquetDrawer, type RacquetPath } from "./racquet-draw";
import { frameAt, makeSkeletonDrawer, readSkeletonColors } from "./skeleton-draw";
import { suppressPath, TennisReport } from "./TennisReport";

const SPEEDS = [0.25, 0.5, 1] as const;

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number }) => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

/**
 * Skeleton overlay player. With `file` the skeleton is drawn over the video, synced per frame;
 * without it (video not on this device, 08 §5.1) the skeleton plays alone on the stage from its own clock.
 * Remount (change `key`) when switching between the two modes.
 */
export function SkeletonPlayer({
  file,
  track,
  racquet,
  report,
  notice,
}: {
  file: File | null;
  track: PtrkTrack;
  racquet?: OtrkTrack | null;
  report?: AnalysisResult;
  notice?: ReactNode;
}) {
  const videoRef = useRef<VideoWithRvfc>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(0.5);
  const [frame, setFrame] = useState(0);
  const [visibleJoints, setVisibleJoints] = useState(0);
  const [racquetPath, setRacquetPath] = useState<RacquetPath>("center");
  const [racquetSeen, setRacquetSeen] = useState(true);
  // Frame requested by the step buttons while the video seek is still in flight.
  const pending = useRef<number | null>(null);
  // Playback position (ms) in skeleton-only mode.
  const clock = useRef(0);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!file) return;
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  const { displayWidth: W, displayHeight: H } = track.header.video;
  const ts = track.timestamps;
  const n = ts.length;
  const startMs = ts[0] ?? 0;
  const endMs = ts[n - 1] ?? 0;
  const hand = report?.quality.hittingSide;
  const draw = useMemo(() => makeSkeletonDrawer(track, hand), [track, hand]);
  const active = report?.events.find(e => frameAt(ts, e.startMs) <= frame && frameAt(ts, e.endMs) >= frame);
  const drawRacquet = useMemo(() => {
    if (!racquet) return null;
    const hidden = report?.events.filter(e => suppressPath(report, e)) ?? [];
    return makeRacquetDrawer(racquet, track, hidden);
  }, [racquet, track, report]);
  const colors = useMemo(() => readSkeletonColors(), []);
  const currentMs = useCallback(
    () => (file ? (videoRef.current?.currentTime ?? 0) * 1000 : clock.current),
    [file],
  );

  const render = useCallback(
    (timeMs: number) => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;
      const i = frameAt(ts, timeMs);
      if (pending.current !== null && videoRef.current?.seeking) return;
      const dpr = window.devicePixelRatio || 1;
      setFrame(i);
      const sx = canvas.width / W;
      const sy = canvas.height / H;
      setVisibleJoints(draw(ctx, i, sx, sy, dpr, colors));
      if (drawRacquet) setRacquetSeen(drawRacquet(ctx, i, sx, sy, dpr, colors, racquetPath));
    },
    [colors, draw, drawRacquet, racquetPath, ts, W, H],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(canvas.clientWidth * dpr);
      canvas.height = Math.round(canvas.clientHeight * dpr);
      render(currentMs());
    });
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [render, currentMs]);

  // Video mode: draw on every presented frame.
  useEffect(() => {
    const video = videoRef.current;
    if (!file || !video) return;
    let id = 0;
    let raf = 0;
    const onFrame = (_now: number, meta: { mediaTime: number }) => {
      render(meta.mediaTime * 1000);
      id = video.requestVideoFrameCallback!(onFrame);
    };
    const onRaf = () => {
      render(video.currentTime * 1000);
      raf = requestAnimationFrame(onRaf);
    };
    if (video.requestVideoFrameCallback) id = video.requestVideoFrameCallback(onFrame);
    else raf = requestAnimationFrame(onRaf);
    const onSeeked = () => {
      pending.current = null;
      render(video.currentTime * 1000);
    };
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("loadeddata", onSeeked);
    return () => {
      if (id) video.cancelVideoFrameCallback?.(id);
      cancelAnimationFrame(raf);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("loadeddata", onSeeked);
    };
  }, [file, render]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = speed;
  }, [speed]);

  // Skeleton-only mode: advance our own clock at the selected speed.
  useEffect(() => {
    if (file || !playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      clock.current = Math.min(endMs, clock.current + (now - last) * speed);
      last = now;
      render(clock.current);
      if (clock.current >= endMs) setPlaying(false);
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [file, playing, speed, endMs, render]);

  const toggle = () => {
    if (!file) {
      if (!playing && clock.current >= endMs) clock.current = startMs;
      setPlaying((p) => !p);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  };

  const seekFrame = (i: number) => {
    if (n === 0) return;
    const clamped = Math.max(0, Math.min(n - 1, i));
    if (!file) {
      setPlaying(false);
      clock.current = ts[clamped] as number;
      render(clock.current);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    pending.current = clamped;
    // Land just inside the frame so the decoder shows it, not its predecessor.
    const start = ts[clamped]!;
    const inset = Math.min(1, ((ts[clamped + 1] ?? start + 2) - start) / 2);
    v.currentTime = (start + inset) / 1000;
    setFrame(clamped);
  };
  const step = (delta: number) => seekFrame((pending.current ?? frame) + delta);

  return (
    <section aria-labelledby="player-title" className="rounded-xl bg-card p-4 text-card-foreground">
      <h2 id="player-title" className="font-display text-xl font-semibold">
        {t("player.title")}
      </h2>
      {notice}
      <div
        className="relative mx-auto mt-3 w-full overflow-hidden rounded-xl bg-stage"
        style={{ aspectRatio: `${W} / ${H}`, maxHeight: "70dvh", maxWidth: `calc(70dvh * ${W / H})` }}
      >
        {file && (
          <video
            ref={videoRef}
            src={url}
            className="absolute inset-0 h-full w-full object-contain"
            playsInline
            muted
            preload="auto"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
          />
        )}
        <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true" />
        {visibleJoints === 0 && (
          <p className="absolute inset-x-0 bottom-2 mx-auto w-fit rounded-sm bg-black/60 px-2 py-1 text-sm text-white">
            {t("player.noPose")}
          </p>
        )}
        {drawRacquet && racquetPath !== "off" && !racquetSeen && !(report && active && suppressPath(report, active)) && (
          <p className="absolute top-2 left-2 w-fit rounded-sm bg-black/60 px-2 py-1 text-sm text-white">
            {t("player.noRacquet")}
          </p>
        )}
      </div>

      <div className="mt-3 flex items-center justify-between gap-2">
        <Button variant="ghost" size="icon" aria-label={t("player.prevFrame")} onClick={() => step(-1)}>
          <CaretLeft size={24} aria-hidden="true" />
        </Button>
        <Button onClick={toggle} className="min-w-28">
          {playing ? <Pause size={20} weight="fill" aria-hidden="true" /> : <Play size={20} weight="fill" aria-hidden="true" />}
          {playing ? t("player.pause") : t("player.play")}
        </Button>
        <Button variant="ghost" size="icon" aria-label={t("player.nextFrame")} onClick={() => step(1)}>
          <CaretRight size={24} aria-hidden="true" />
        </Button>
      </div>

      <label className="mt-2 block">
        <span className="sr-only">{t("player.position")}</span>
        <input
          type="range"
          min={0}
          max={Math.max(0, n - 1)}
          value={frame}
          onChange={(e) => seekFrame(Number(e.target.value))}
          className="h-11 w-full accent-[var(--primary)]"
        />
      </label>
      {report && report.events.length > 0 && (
        <div className="relative mx-2 h-4 text-primary-text" aria-hidden="true">
          {report.events.map(e => (
            <span key={e.id} className="absolute -translate-x-1/2 text-xs"
              style={{ left: `${100 * frameAt(ts, e.keyMs) / Math.max(1, n - 1)}%` }}>▲</span>
          ))}
        </div>
      )}
      <p className="text-sm tabular-nums text-muted-foreground">
        {t("player.frame")} {frame + 1} / {n} · {((ts[frame] ?? 0) / 1000).toFixed(2)} s
      </p>

      <div className="mt-3">
        <Segmented
          label={t("player.speed")}
          options={SPEEDS.map((s) => ({ value: s, label: `${s}×` }))}
          value={speed}
          onChange={setSpeed}
        />
      </div>

      {report && <TennisReport report={report} active={active} frame={frame} timestamps={ts} seek={seekFrame} />}

      {drawRacquet && (
        <div className="mt-3 flex flex-col gap-1">
          <span className="text-sm text-muted-foreground">{t("player.racquetPath")}</span>
          <Segmented
            label={t("player.racquetPath")}
            options={[
              { value: "off", label: t("player.racquetPath.off") },
              { value: "center", label: t("player.racquetPath.center") },
              { value: "head", label: t("player.racquetPath.head") },
            ]}
            value={racquetPath}
            onChange={setRacquetPath}
          />
        </div>
      )}

      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
        {hand && <li>{t("tennis.wrist")} · {t(`settings.hand.${hand}`)}</li>}
        <li className="inline-flex items-center gap-2">
          <span aria-hidden="true" className="size-3 rounded-full bg-[var(--skel-left)] ring-2 ring-black/75" />
          {t("legend.left")}
        </li>
        <li className="inline-flex items-center gap-2">
          <span aria-hidden="true" className="size-3 rounded-full bg-[var(--skel-right)] ring-2 ring-black/75" />
          {t("legend.right")}
        </li>
        <li className="inline-flex items-center gap-2">
          <span aria-hidden="true" className="size-3 rounded-full border-2 border-foreground" />
          {t("legend.low")}
        </li>
        {drawRacquet && (
          <>
            <li className="inline-flex items-center gap-2">
              <span aria-hidden="true" className="h-1 w-4 rounded-full bg-[var(--racquet)] ring-2 ring-black/75" />
              {t("legend.racquet")}
            </li>
            <li className="inline-flex items-center gap-2">
              <span aria-hidden="true" className="size-2.5 rotate-45 border-2 border-[var(--racquet)]" />
              {t("legend.racquetHead")}
            </li>
          </>
        )}
      </ul>
    </section>
  );
}

import { useRef, useState } from "react";
import { FilmStrip, Warning } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { t, type MessageKey } from "@/messages";
import { INFERENCE_LONG_EDGES } from "@/pipeline/assets";
import type { AnalysisType, DominantHand, PipelineOptions, RacquetModelVariant } from "@/pipeline/protocol";
import { RunReport } from "./RunReport";
import { SkeletonPlayer } from "./SkeletonPlayer";
import { DEFAULT_OPTIONS, usePipeline } from "./usePipeline";

export function AnalyzePanel() {
  const { state, start, cancel, reset, paused, setPaused } = usePipeline();
  const input = useRef<HTMLInputElement>(null);
  const [options, setOptions] = useState<PipelineOptions>(DEFAULT_OPTIONS);
  const running = state.status === "running";

  const pick = () => input.current?.click();
  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) start(file, options);
  };

  return (
    <div className="analyze-page">
      <section aria-labelledby="analyze-title" className="analyze-panel">
        <div className="page-intro">
          <div>
            <p className="page-eyebrow">{t("analyze.eyebrow")}</p>
            <h1 id="analyze-title" className="page-title">
              {t("analyze.title")}
            </h1>
            <p className="page-description">{t("analyze.description")}</p>
          </div>
        </div>

        <div className="section-label analyze-section-label">
          <span>{t("analyze.source")}</span>
          <span>{t("analyze.formats")}</span>
        </div>

        <div className="analyze-layout">
          <div className="analyze-source">
            <span className="analyze-plus" aria-hidden="true">+</span>
            <h2>{t("analyze.sourceTitle")}</h2>
            <p>{t("analyze.sourceDescription")}</p>
            <input
              ref={input}
              type="file"
              accept="video/*,.mov,.mp4"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={onFile}
            />
            {state.status === "running" ? (
              <div className="analyze-progress" aria-live="polite">
                <p className="font-medium">{paused ? t("stage.paused") : t(`stage.${state.stage}`)}</p>
                <progress
                  className="mt-2 h-2 w-full overflow-hidden rounded-full accent-[var(--primary)]"
                  max={Math.max(1, state.total)}
                  value={state.stage === "analyze" ? state.done : undefined}
                />
                {state.total > 0 && (
                  <p className="mt-1 text-sm tabular-nums text-muted-foreground">
                    {state.done} / {state.total} {t("analyze.frames")}
                  </p>
                )}
                <p className="mt-1 text-sm text-muted-foreground">{t("analyze.keepOpen")}</p>
                <div className="mt-4 flex w-fit flex-wrap gap-2 rounded-md bg-card p-2">
                  <Button variant="secondary" onClick={() => setPaused(!paused)}>
                    {paused ? t("analyze.resume") : t("analyze.pause")}
                  </Button>
                  <Button variant="secondary" onClick={cancel}>{t("analyze.cancel")}</Button>
                </div>
              </div>
            ) : (
              <Button className="analyze-choose" onClick={state.status === "idle" ? pick : () => (reset(), pick())}>
                <FilmStrip size={20} aria-hidden="true" />
                {state.status === "idle" ? t("analyze.pick") : t("analyze.again")}
              </Button>
            )}
          </div>

          <fieldset className="analyze-settings" disabled={running}>
            <legend>{t("analyze.settingsTitle")}</legend>
            <div className="analyze-setting">
              <span className="analyze-setting-label">{t("settings.analysisType")}</span>
              <Segmented<AnalysisType>
                label={t("settings.analysisType")}
                options={[
                  { value: "skeleton", label: t("settings.analysisType.skeleton") },
                  { value: "tennis", label: t("settings.analysisType.tennis") },
                ]}
                value={options.analysisType ?? "skeleton"}
                onChange={(analysisType) => setOptions((o) => ({ ...o, analysisType }))}
                disabled={running}
              />
            </div>
            {options.analysisType === "tennis" && (
              <>
                <div className="analyze-setting">
                  <span className="analyze-setting-label">{t("settings.hand")}</span>
                  <Segmented<DominantHand>
                    label={t("settings.hand")}
                    options={[
                      { value: "right", label: t("settings.hand.right") },
                      { value: "left", label: t("settings.hand.left") },
                      { value: "unknown", label: t("settings.hand.unknown") },
                    ]}
                    value={options.dominantHand ?? "unknown"}
                    onChange={(dominantHand) => setOptions((o) => ({ ...o, dominantHand }))}
                    disabled={running}
                  />
                </div>
                <div className="analyze-setting">
                  <span className="analyze-setting-label">{t("settings.backhand")}</span>
                  <Segmented
                    label={t("settings.backhand")}
                    options={[
                      { value: "two_handed", label: t("settings.twoHanded") },
                      { value: "one_handed", label: t("settings.oneHanded") },
                      { value: "unknown", label: t("settings.hand.unknown") },
                    ]}
                    value={options.backhandType ?? "unknown"}
                    onChange={(backhandType) => setOptions((o) => ({ ...o, backhandType }))}
                    disabled={running}
                  />
                </div>
                <div className="analyze-setting">
                  <span className="analyze-setting-label">{t("settings.view")}</span>
                  <Segmented
                    label={t("settings.view")}
                    options={[
                      { value: "back", label: t("settings.back") },
                      { value: "side-left", label: t("settings.side-left") },
                      { value: "side-right", label: t("settings.side-right") },
                    ]}
                    value={options.view ?? "back"}
                    onChange={(view) => setOptions((o) => ({ ...o, view }))}
                    disabled={running}
                  />
                  <p className="analyze-hint">{t("settings.tennisHint")}</p>
                </div>
                <div className="analyze-setting">
                  <span className="analyze-setting-label">{t("settings.racquet")}</span>
                  <Segmented<RacquetModelVariant | "off">
                    label={t("settings.racquet")}
                    options={[
                      { value: "off", label: t("settings.racquet.off") },
                      { value: "lite0", label: t("settings.racquet.lite0") },
                      { value: "lite2", label: t("settings.racquet.lite2") },
                    ]}
                    value={options.racquet ?? "off"}
                    onChange={(v) => setOptions((o) => ({ ...o, racquet: v === "off" ? null : v }))}
                    disabled={running}
                  />
                  <p className="analyze-hint">{t("settings.racquetHint")}</p>
                </div>
              </>
            )}
            <div className="analyze-setting">
              <span className="analyze-setting-label">{t("settings.model")}</span>
              <Segmented
                label={t("settings.model")}
                options={[
                  { value: "full", label: t("settings.model.full") },
                  { value: "lite", label: t("settings.model.lite") },
                ]}
                value={options.model}
                onChange={(model) => setOptions((o) => ({ ...o, model }))}
                disabled={running}
              />
            </div>
            <div className="analyze-setting">
              <span className="analyze-setting-label">{t("settings.size")}</span>
              <Segmented
                label={t("settings.size")}
                options={INFERENCE_LONG_EDGES.map((v) => ({ value: v, label: `${v} px` }))}
                value={options.inferenceLongEdge as (typeof INFERENCE_LONG_EDGES)[number]}
                onChange={(inferenceLongEdge) => setOptions((o) => ({ ...o, inferenceLongEdge }))}
                disabled={running}
              />
            </div>
            <p className="analyze-hint">{t("settings.hint")}</p>
          </fieldset>
        </div>

        {state.status === "error" && (
          <div role="alert" className="mt-4 rounded-md border border-warning p-3 text-sm">
            <p className="inline-flex items-center gap-2 font-semibold text-warning">
              <Warning size={20} aria-hidden="true" />
              {t("error.title")}
            </p>
            <p className="mt-1">{t(`error.${state.code}` as MessageKey)}</p>
            <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{state.detail}</p>
          </div>
        )}
      </section>

      {state.status === "done" && (
        <>
          <SkeletonPlayer file={state.file} track={state.track} racquet={state.racquet ?? null} report={state.report} />
          <RunReport summary={state.summary} comparison={state.comparison} />
        </>
      )}
    </div>
  );
}

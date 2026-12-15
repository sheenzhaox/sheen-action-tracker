import { useState } from "react";
import { Copy } from "@phosphor-icons/react";
import type { RunSummary } from "@/pipeline/protocol";
import { Button } from "@/components/ui/button";
import { t, type MessageKey } from "@/messages";
import type { Comparison } from "./usePipeline";

const ms = (v: number) => `${Math.round(v)} ms`;

function comparisonText(c: Comparison): string {
  switch (c.status) {
    case "pending":
      return t("report.compare.pending");
    case "self":
      return t("report.compare.self");
    case "none":
      return t("report.compare.none");
    case "done":
      if (!c.diff) return t("report.compare.empty");
      return `mean ${c.diff.meanPx.toFixed(1)} px (${c.diff.meanPct.toFixed(2)}%) · P95 ${c.diff.p95Px.toFixed(1)} px · ${c.diff.framesCompared} frames`;
  }
}

export function reportRows(s: RunSummary, comparison: Comparison): Array<[MessageKey, string]> {
  const p = s.probe;
  const tm = s.timings;
  const ratio = p.durationMs > 0 ? tm.totalMs / p.durationMs : 0;
  const rq = s.racquet;
  const tennis = s.options.analysisType === "tennis";
  const analysisRows: Array<[MessageKey, string]> = [];
  if (s.options.view && s.options.backhandType && tennis) {
    const backhand = s.options.backhandType;
    analysisRows.push(["settings.view", t(`settings.${s.options.view}`)],
      ["settings.backhand", t(backhand === "one_handed" ? "settings.oneHanded" :
        backhand === "two_handed" ? "settings.twoHanded" : "settings.hand.unknown")]);
  }
  if (tm.postprocessMs !== undefined) analysisRows.push(["report.postprocess", ms(tm.postprocessMs)]);
  if (tm.swingsMs !== undefined) analysisRows.push(["report.swings", ms(tm.swingsMs)]);
  const racquetRows: Array<[MessageKey, string]> = rq
    ? [
        ["report.racquet", `${rq.providerId} · ${rq.delegate}${rq.gpuError ? ` · ${t("report.gpuFallback")}: ${rq.gpuError}` : ""}`],
        [
          "report.racquetFrames",
          `${rq.framesObserved} detected / ${rq.framesSearched} searched / ${s.framesDecoded} frames · ${rq.framesRejected} rejected (${rq.framesSpikes} spikes)`,
        ],
        [
          "report.racquetDetect",
          `load ${ms(rq.timings.loadMs)} · init ${ms(rq.timings.initMs)} · crop ${ms(rq.timings.cropMs)} · detect ${ms(rq.timings.detectMs)}`,
        ],
        ["report.racquetPerFrame", `${rq.timings.detectP50Ms.toFixed(1)} / ${rq.timings.detectP95Ms.toFixed(1)} ms`],
      ]
    : [];
  return [
    [
      "report.analysisType",
      tennis ? `${t("records.kind.tennis")} · ${t("settings.hand")}: ${s.options.dominantHand ?? "unknown"}` : t("records.kind.skeleton"),
    ],
    [
      "report.setting",
      `${s.options.model} · ${s.options.inferenceLongEdge} px → ${s.inferenceSize.width}×${s.inferenceSize.height}`,
    ],
    ["report.compare", comparisonText(comparison)],
    [
      "report.video",
      `${p.codec} · ${p.displayWidth}×${p.displayHeight} · rot ${p.rotation}° · ${p.fps.toFixed(2)} fps · ${p.frameCount} frames · ${(p.durationMs / 1000).toFixed(2)} s · HDR ${p.hdr}`,
    ],
    ["report.timeMap", p.timeTrusted ? t("report.timeTrusted") : `${t("report.timeUntrusted")} (${p.timeNote ?? ""})`],
    ["report.decoder", s.firstFrame ? `${s.firstFrame.format ?? "opaque"} · ${s.firstFrame.colorSpace}` : "—"],
    [
      "report.inference",
      `${s.providerId} · ${s.delegate}${s.gpuError ? ` · ${t("report.gpuFallback")}: ${s.gpuError}` : ""}`,
    ],
    ["report.frames", `${s.framesWithPose} / ${s.framesDecoded}`],
    ...analysisRows,
    ...racquetRows,
    ["report.modelLoad", ms(tm.modelLoadMs)],
    ["report.modelInit", ms(tm.modelInitMs)],
    ["report.read", ms(tm.readMs)],
    ["report.decodeWait", ms(tm.decodeWaitMs)],
    ["report.prep", ms(tm.prepMs)],
    ["report.infer", ms(tm.inferMs)],
    ["report.inferPerFrame", `${tm.inferP50Ms.toFixed(1)} / ${tm.inferP95Ms.toFixed(1)} ms`],
    ["report.encode", ms(tm.encodeMs)],
    ["report.save", ms(tm.saveMs)],
    ["report.total", ms(tm.totalMs)],
    ["report.speed", `${ratio.toFixed(2)}×`],
    ["report.saved", `${s.opfsPath} · ${(s.ptrkBytes / 1024).toFixed(0)} KB`],
    ["report.recipe", s.recipeHash.slice(0, 16)],
  ];
}

export function RunReport({ summary, comparison }: { summary: RunSummary; comparison: Comparison }) {
  const [copied, setCopied] = useState(false);
  const rows = reportRows(summary, comparison);
  const copy = async () => {
    const text = [
      `run ${summary.analysisId}`,
      ...rows.map(([k, v]) => `${t(k)}: ${v}`),
      `ua: ${navigator.userAgent}`,
    ].join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
  };
  return (
    <section aria-labelledby="report-title" className="rounded-xl bg-card p-4 text-card-foreground">
      <h2 id="report-title" className="font-display text-xl font-semibold">
        {t("report.title")}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">{t("report.description")}</p>
      <dl className="mt-3 divide-y divide-border">
        {rows.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-3 py-2 text-sm">
            <dt className="text-muted-foreground">{t(k)}</dt>
            <dd className="tabular-nums [overflow-wrap:anywhere]">{v}</dd>
          </div>
        ))}
      </dl>
      <Button variant="secondary" className="mt-3" onClick={() => void copy()}>
        <Copy size={20} aria-hidden="true" />
        {copied ? t("report.copied") : t("report.copy")}
      </Button>
    </section>
  );
}

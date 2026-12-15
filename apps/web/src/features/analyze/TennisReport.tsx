import { CaretLeft, CaretRight, CheckCircle, Flask, Prohibit } from "@phosphor-icons/react";
import type { AnalysisEvent, AnalysisResult, Metric, MetricStatus } from "@action-tracker/analysis-core";
import { Button } from "@/components/ui/button";
import { messages, t, type MessageKey } from "@/messages";
import { frameAt } from "./skeleton-draw";

const statuses = {
  experimental: { Icon: Flask, color: "text-experimental" },
  valid: { Icon: CheckCircle, color: "text-valid" },
  unavailable: { Icon: Prohibit, color: "text-muted-foreground" },
};

function Status({ status }: { status: MetricStatus }) {
  const { Icon, color } = statuses[status];
  return (
    <span className={color}>
      <Icon className="mr-1 inline" size={16} aria-hidden="true" />
      {t(`tennis.${status}`)}
    </span>
  );
}

const nameOf = (key: string) => Object.hasOwn(messages, key) ? t(key as MessageKey) : t("tennis.unknown");

function measurement(m: Metric) {
  if (m.status === "unavailable") return "—";
  const value = m.unit === "ratio" ? m.value * 100 : m.value;
  const decimals = m.unit === "deg" || m.unit === "torso/s" ? 1 : 0;
  return `${value.toFixed(decimals)} ${t(`tennis.unit.${m.unit}`)}`.trim();
}

export function suppressPath(report: AnalysisResult, event: AnalysisEvent) {
  const m = report.metrics.find(m => m.eventId === event.id && m.key === "tennis.racquet_detection_ratio");
  return !!m && (m.status === "unavailable" || m.value < 0.5);
}

export function TennisReport({ report, active, frame, timestamps, seek }: {
  report: AnalysisResult;
  active: AnalysisEvent | undefined;
  frame: number;
  timestamps: Float64Array;
  seek: (i: number) => void;
}) {
  const { events, metrics, quality } = report;
  const counts = metrics.filter(m => !m.eventId);
  const previous = events.findLast(e => frameAt(timestamps, e.endMs) < frame);
  const next = events.find(e => frameAt(timestamps, e.startMs) > frame);
  const at = (ms: number) => frameAt(timestamps, ms);
  const rows = active ? metrics.filter(m => m.eventId === active.id) : [];
  const peak = active?.phases.find(p => p.name === "swing_peak" && at(p.startMs) === frame);
  const phase = peak ?? active?.phases.find(p => at(p.startMs) <= frame && frame < at(p.endMs));
  const gaps = rows.flatMap(m => m.status === "unavailable" && m.reasonCode === "insufficient_observation" && m.coverage
    ? [m.coverage.maxGapMs] : []);
  return (
    <section className="mt-4 flex min-w-0 flex-col gap-4 border-t border-border pt-4 text-sm" aria-label={t("tennis.title")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xl font-semibold">{t("tennis.title")}</h3>
        {quality.inferred && quality.hittingSide && (
          <span>{t("tennis.handInferred")}: {t(`settings.hand.${quality.hittingSide}`)}</span>
        )}
      </div>
      <dl className="grid gap-2 sm:grid-cols-3">
        {counts.map(m => (
          <div key={m.key} className="flex flex-wrap items-baseline justify-between gap-2 rounded-md bg-muted p-2">
            <dt>{nameOf(m.key)}</dt>
            <dd className="flex flex-wrap items-baseline gap-2">
              <strong className="text-xl tabular-nums">{measurement(m)}</strong>
              <Status status={m.status} />
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground">{t("tennis.note")}</p>
      {!quality.timeTrusted && <p className="text-warning">{t("tennis.time_untrusted")}</p>}
      {counts.some(m => m.status === "unavailable") ? <p>{t("tennis.noObservation")}</p> :
        events.length === 0 && <p>{t("tennis.noEvents")}</p>}
      {events.length > 0 && (
        <>
          <div className="flex flex-wrap justify-between gap-2">
            <Button variant="secondary" size="sm" disabled={!previous} onClick={() => previous && seek(at(previous.keyMs))}>
              <CaretLeft data-icon="inline-start" aria-hidden="true" />{t("tennis.previous")}
            </Button>
            <Button variant="secondary" size="sm" disabled={!next} onClick={() => next && seek(at(next.keyMs))}>
              {t("tennis.next")}<CaretRight data-icon="inline-end" aria-hidden="true" />
            </Button>
          </div>
          <ol className="flex flex-wrap gap-2" aria-label={t("tennis.events")}>
            {events.map((e, i) => (
              <li key={e.id}>
                <Button variant={e === active ? "default" : "secondary"} size="sm" aria-current={e === active ? "true" : undefined}
                  onClick={() => seek(at(e.keyMs))}>
                  {i + 1} · {nameOf(`tennis.${e.label}`)} · {(e.keyMs / 1000).toFixed(2)} {t("tennis.seconds")}
                </Button>
              </li>
            ))}
          </ol>
          {events.some(e => e.label === "partial" || e.label === "unknown") && <p>{t("tennis.uncounted")}</p>}
          {!active && <p>{t("tennis.choose")}</p>}
        </>
      )}
      {active && (
        <>
          <div>
            <h4 className="font-semibold">{nameOf(`tennis.${active.label}`)} · {t("tennis.measurements")}</h4>
            <p className="text-muted-foreground">
              {active.phases.some(p => p.name === "swing_peak") ? t("tennis.peak") : t("tennis.locator")} · {(active.keyMs / 1000).toFixed(2)} {t("tennis.seconds")}
            </p>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label={t("tennis.phases")}>
            {active.phases.map(p => (
              <Button key={p.name} size="sm" variant={p === phase ? "default" : "secondary"}
                aria-current={p === phase ? "step" : undefined}
                onClick={() => seek(p.name === "follow_through" ? Math.min(at(p.startMs) + 1, at(p.endMs)) : at(p.startMs))}>
                {nameOf(`tennis.${p.name}`)}
              </Button>
            ))}
          </div>
          {quality.timeTrusted && gaps.length > 0 && (
            <p className="text-muted-foreground">{t("tennis.gap")} {Math.max(...gaps).toFixed(1)} {t("tennis.unit.ms")}</p>
          )}
          <dl>
            {rows.map(m => (
              <div key={m.key} className="flex flex-wrap justify-between gap-2 border-t border-border py-2">
                <dt>
                  {nameOf(m.key)}
                  <span className="block text-muted-foreground">
                    {t(`tennis.${m.space}`)}{m.side && ` · ${t(`settings.hand.${m.side}`)}`}
                  </span>
                </dt>
                <dd className="flex flex-col sm:items-end">
                  <strong className="text-base tabular-nums">{measurement(m)}</strong>
                  <Status status={m.status} />
                  {m.status === "unavailable" && <span className="text-muted-foreground">{t(`tennis.${m.reasonCode}`)}</span>}
                </dd>
              </div>
            ))}
          </dl>
          {suppressPath(report, active) && <p><Status status="unavailable" /> · {t("tennis.racquetUnavailable")}</p>}
        </>
      )}
    </section>
  );
}

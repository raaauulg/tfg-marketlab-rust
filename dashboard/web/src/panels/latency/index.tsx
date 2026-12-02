import { useMemo, useRef, useState, type ReactElement } from "react";
import type { LatencyWindow } from "../../core/agents";
import type { FeedStore } from "../../core/store";
import { useI18n } from "../../i18n";
import { Choice } from "../../ui";
import { FamilyMark, formatDuration, usePoll } from "../flow-by-agent/common";
import { useFeedStore } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { DIRECTION_ENTRY, DIRECTION_EXIT, latencyRow, scalePosition, type LatencyRow } from "./latencyData";
import "./latency.css";

/** Ticks of the scale: one per decade from 10 µs to 1 s; the minor ones give way in a narrow panel. */
const TICKS: ReadonlyArray<{ ns: number; minor: boolean }> = [
  { ns: 1e4, minor: false },
  { ns: 1e5, minor: true },
  { ns: 1e6, minor: false },
  { ns: 1e7, minor: true },
  { ns: 1e8, minor: true },
  { ns: 1e9, minor: false },
];

const pct = (share: number): string => `${(share * 100).toFixed(2)}%`;

function Histogram({ row }: { row: LatencyRow }): ReactElement {
  const median = row.count > 0 ? scalePosition(row.medianNs) : -1;
  const p99 = row.count > 0 ? scalePosition(row.p99Ns) : -1;
  return (
    <span className="ml-ag-lat__track" aria-hidden>
      {TICKS.map((tick) => (
        <span key={tick.ns} className="ml-ag-lat__grid" style={{ left: pct(scalePosition(tick.ns)) }} />
      ))}
      {row.bars.map((bar, i) => (
        <span key={i} className="ml-ag-lat__bin" style={{ left: pct(bar.from), width: pct(bar.to - bar.from), height: pct(bar.height) }} />
      ))}
      {median >= 0 && (
        <>
          <span className="ml-ag-lat__tail" style={{ left: pct(median), width: pct(Math.max(0, p99 - median)) }} />
          <span className="ml-ag-lat__p99" style={{ left: pct(p99) }} />
          <span className="ml-ag-lat__median" style={{ left: pct(median) }} />
        </>
      )}
    </span>
  );
}

function readRows(store: FeedStore, direction: number, window: LatencyWindow): Array<{ g: number; row: LatencyRow }> {
  const agents = store.agents;
  if (!agents) return [];
  return agents.groups.map((group) => ({ g: group.g, row: latencyRow(agents.latency.histogram(group.g, direction, window)) }));
}

function LatencyPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [direction, setDirection] = useState<number>(DIRECTION_ENTRY);
  const [span, setSpan] = useState<LatencyWindow>("all");
  const version = usePoll(() => store.agents?.slowVersion ?? -1, 500);
  const rows = useMemo(() => readRows(store, direction, span), [store, direction, span, version]);
  const groups = store.agents?.groups ?? [];
  const empty = rows.every((entry) => entry.row.count === 0);
  const scaleLabel = (ns: number) => formatDuration(ns, fmt, t);

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={bodyRef}
      requires={["groups"]}
      status={
        // The notes read the rows: without any (a source without agents, or none sampled yet) they are left out.
        empty ? undefined : (
          <span className="ml-ag-lat__footer" data-multiline>
            {t("agents.latency.footer")}
          </span>
        )
      }
      toolbar={
        <>
          <Choice<number>
            label={t("agents.latency.direction")}
            value={direction}
            options={[
              { value: DIRECTION_ENTRY, label: t("agents.latency.entry") },
              { value: DIRECTION_EXIT, label: t("agents.latency.exit") },
            ]}
            onChange={setDirection}
            testId="latency-direction"
          />
          <Choice<LatencyWindow>
            label={t("agents.window")}
            value={span}
            options={[
              { value: "all", label: t("agents.latency.window.all") },
              { value: "recent", label: t("agents.latency.window.recent") },
            ]}
            onChange={setSpan}
          />
        </>
      }
    >
      <div className="ml-ag-lat" role="table" aria-label={t("agents.latency.title")}>
        <div className="ml-ag-lat__row ml-ag-lat__row--head" role="row">
          <span role="columnheader">{t("agents.pnl.col.group")}</span>
          <span className="ml-ag-lat__scale" role="columnheader" aria-label={t("agents.latency.scale")}>
            {TICKS.map((tick, i) => (
              <span
                key={tick.ns}
                className={`ml-ag-lat__tick${tick.minor ? " ml-ag-lat__tick--minor" : ""}${i === 0 ? " ml-ag-lat__tick--first" : i === TICKS.length - 1 ? " ml-ag-lat__tick--last" : ""}`}
                style={{ left: pct(scalePosition(tick.ns)) }}
              >
                {scaleLabel(tick.ns)}
              </span>
            ))}
          </span>
          <span className="ml-ag-num" role="columnheader">
            {t("agents.latency.median")}
          </span>
          <span className="ml-ag-num" role="columnheader">
            {t("agents.latency.p99")}
          </span>
        </div>
        {empty ? (
          <p className="ml-ag-message">{t("agents.latency.waiting")}</p>
        ) : (
          <div className="ml-ag-lat__rows">
            {rows.map(({ g, row }) => {
              const group = groups.find((candidate) => candidate.g === g);
              const family = group?.family ?? "other";
              return (
                <div
                  key={g}
                  className={`ml-ag-lat__row ml-ag-lat__row--${family}`}
                  role="row"
                  title={t(row.count === 1 ? "agents.latency.samples.one" : "agents.latency.samples.other", { n: fmt.integer(row.count) })}
                  data-testid={`latency-row-${group?.name ?? g}`}
                >
                  <span className="ml-ag-lat__name" role="rowheader">
                    <FamilyMark owner={family} />
                    <span className="ml-ag-ellipsis">{group?.name ?? g}</span>
                  </span>
                  <span role="cell">
                    <Histogram row={row} />
                  </span>
                  <span className="ml-ag-num" role="cell">
                    {formatDuration(row.medianNs, fmt, t)}
                  </span>
                  <span className="ml-ag-num ml-ag-muted" role="cell">
                    {formatDuration(row.p99Ns, fmt, t)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "latency",
  title: "agents.latency.title",
  Component: LatencyPanel,
};

export default plugin;

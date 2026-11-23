import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { FAMILIES, FLOW_KIND_COUNT } from "../../core/agents";
import type { FeedStore } from "../../core/store";
import { useI18n, type MessageKey } from "../../i18n";
import { Field, Segmented, Select } from "../../ui";
import { useFeedStore } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { FamilyMark, ownerKey, usePoll, type OwnerKind } from "./common";
import { familyMatrix, MATRIX_COLUMNS, messageRates, OWN_FAMILY, SEEDED_COLUMN, type FlowMeasure } from "./flowData";
import { FlowChartRenderer } from "./renderer";

const WINDOWS_S = [60, 120, 300, 900] as const;
/** Span of the taker × maker matrix and of the message table, in seconds. */
const MATRIX_S = 60;
const KIND_KEYS: readonly MessageKey[] = ["agents.flow.kind.submit", "agents.flow.kind.cancel", "agents.flow.kind.amend", "agents.flow.kind.reject"];
const KIND_SHORT: readonly MessageKey[] = ["agents.flow.kindShort.submit", "agents.flow.kindShort.cancel", "agents.flow.kindShort.amend", "agents.flow.kindShort.reject"];

/** Families the matrix and the table show: the four of the population, and the desk when it has traded. */
function shownFamilies(withDesk: boolean): number[] {
  const out = [0, 1, 2, 3];
  if (withDesk) out.push(OWN_FAMILY);
  return out;
}

/** Background of a cell: the primary ink, more opaque the larger the value (text stays in ink). */
function tone(value: number, max: number): string | undefined {
  if (!(value > 0) || !(max > 0)) return undefined;
  const pct = Math.round(4 + (value / max) * 30);
  return `color-mix(in srgb, var(--ink-1) ${pct}%, transparent)`;
}

interface MatrixView {
  pct: Float64Array;
  total: number;
  withDesk: boolean;
}

function readMatrix(store: FeedStore): MatrixView | null {
  const agents = store.agents;
  if (!agents) return null;
  const toNs = store.timeNs;
  const matrix = familyMatrix(agents, store.trades, toNs - MATRIX_S * 1e9, toNs);
  const pct = new Float64Array(matrix.lots.length);
  if (matrix.total > 0) for (let i = 0; i < pct.length; i++) pct[i] = (100 * matrix.lots[i]) / matrix.total;
  let desk = 0;
  for (let c = 0; c < MATRIX_COLUMNS; c++) desk += matrix.lots[OWN_FAMILY * MATRIX_COLUMNS + c];
  for (let r = 0; r < FAMILIES.length; r++) desk += matrix.lots[r * MATRIX_COLUMNS + OWN_FAMILY];
  return { pct, total: matrix.total * store.feed.lot_size, withDesk: desk > 0 };
}

function TakerMakerMatrix({ store }: { store: FeedStore }): ReactElement {
  const { t, fmt } = useI18n();
  const view = usePoll(() => readMatrix(store), 1000);
  const rows = shownFamilies(view?.withDesk ?? false);
  const columns: Array<{ index: number; owner: OwnerKind }> = [
    ...rows.map((f) => ({ index: f, owner: FAMILIES[f] as OwnerKind })),
    { index: SEEDED_COLUMN, owner: "seeded" as const },
  ];
  let max = 0;
  if (view) for (const value of view.pct) max = Math.max(max, value);
  return (
    <div className="ml-ag-side" data-testid="flow-matrix">
      <p className="ml-ag-side__title" title={`${t("agents.flow.matrix.sub", { s: MATRIX_S })}. ${t("agents.flow.matrix.note")}`}>
        <span className="ml-ag-side__name">{t("agents.flow.matrix.title")}</span>
        <span className="ml-ag-side__sub">{t("agents.flow.matrix.sub", { s: MATRIX_S })}</span>
      </p>
      <div className="ml-ag-grid" style={{ gridTemplateColumns: `auto repeat(${columns.length}, minmax(0, 1fr))` }} role="table" aria-label={t("agents.flow.matrix.title")}>
        <span role="columnheader" />
        {columns.map((column) => (
          <span key={column.owner} className="ml-ag-grid__head" role="columnheader" aria-label={t(ownerKey(column.owner))}>
            <FamilyMark owner={column.owner} shape="square" title={t(ownerKey(column.owner))} />
          </span>
        ))}
        {rows.map((row) => (
          <RowCells
            key={row}
            label={t(ownerKey(FAMILIES[row]))}
            owner={FAMILIES[row]}
            cells={columns.map((column) => {
              const value = view ? view.pct[row * MATRIX_COLUMNS + column.index] : 0;
              return { key: column.owner, text: value > 0 ? fmt.fixed(value, value >= 9.95 ? 0 : 1) : "·", background: tone(value, max) };
            })}
          />
        ))}
      </div>
      <p className="ml-ag-side__note">{t("agents.flow.matrix.note")}</p>
    </div>
  );
}

function RowCells({ label, owner, cells }: { label: string; owner: OwnerKind; cells: Array<{ key: string; text: string; background?: string }> }): ReactElement {
  return (
    <>
      <span className="ml-ag-grid__row" role="rowheader">
        <FamilyMark owner={owner} shape="square" />
        <span className="ml-ag-ellipsis">{label}</span>
      </span>
      {cells.map((cell) => (
        <span key={cell.key} className="ml-ag-grid__cell" role="cell" style={cell.background ? { background: cell.background } : undefined}>
          {cell.text}
        </span>
      ))}
    </>
  );
}

function readRates(store: FeedStore): Float64Array | null {
  const agents = store.agents;
  if (!agents) return null;
  const quanta = Math.round((MATRIX_S * 1e9) / store.quantumNs);
  return messageRates(agents, agents.flow.total - quanta, agents.flow.total, store.quantumNs);
}

function MessageTable({ store }: { store: FeedStore }): ReactElement {
  const { t, fmt } = useI18n();
  const rates = usePoll(() => readRates(store), 1000);
  const ownRate = rates ? rates.subarray(OWN_FAMILY * FLOW_KIND_COUNT, (OWN_FAMILY + 1) * FLOW_KIND_COUNT).reduce((a, b) => a + b, 0) : 0;
  const rows = shownFamilies(ownRate > 0);
  let max = 0;
  if (rates) for (const value of rates) max = Math.max(max, value);
  return (
    <div className="ml-ag-side" data-testid="flow-messages">
      <p className="ml-ag-side__title">
        <span className="ml-ag-side__name">{t("agents.flow.messages.title")}</span>
        <span className="ml-ag-side__sub">{t("agents.flow.messages.sub", { s: MATRIX_S })}</span>
      </p>
      <div className="ml-ag-grid" style={{ gridTemplateColumns: `auto repeat(${FLOW_KIND_COUNT}, minmax(0, 1fr))` }} role="table" aria-label={t("agents.flow.messages.title")}>
        <span role="columnheader" />
        {KIND_SHORT.map((key, kind) => (
          <span key={key} className="ml-ag-grid__head ml-ag-grid__head--text" role="columnheader" title={t(KIND_KEYS[kind])}>
            {t(key)}
          </span>
        ))}
        {rows.map((row) => (
          <RowCells
            key={row}
            label={t(ownerKey(FAMILIES[row]))}
            owner={FAMILIES[row]}
            cells={Array.from({ length: FLOW_KIND_COUNT }, (_, kind) => {
              const value = rates ? rates[row * FLOW_KIND_COUNT + kind] : 0;
              return { key: String(kind), text: value > 0 ? fmt.compact(value, 2) : "·", background: tone(value, max) };
            })}
          />
        ))}
      </div>
      <p className="ml-ag-side__note">{t("agents.flow.messages.note")}</p>
    </div>
  );
}

function FlowPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [measure, setMeasure] = useState<FlowMeasure>("volume");
  const [windowS, setWindowS] = useState<number>(120);
  const [kind, setKind] = useState<number>(-1);
  const { containerRef, renderer } = useRenderer((container) => new FlowChartRenderer(container, store, t, fmt), [store]);
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setView(windowS, measure, measure === "messages" ? kind : -1), [renderer, windowS, measure, kind]);
  const summary = usePoll(() => renderer?.summary ?? null, 500);

  const orderCounts = store.feed.caps?.order_counts === true;
  const families = FAMILIES.filter((family, f) => family !== "own" || (summary?.shares[f] ?? 0) > 0);
  const legend = families.map((family) => {
    const f = FAMILIES.indexOf(family);
    const share = summary ? summary.shares[f] * 100 : 0;
    return { family, text: t("agents.flow.legendShare", { name: t(ownerKey(family)), pct: fmt.fixed(share, 0) }) };
  });
  const kindOptions = useMemo(
    () => [{ value: -1, label: t("agents.flow.kind.all") }, ...KIND_KEYS.map((key, i) => ({ value: i, label: t(key) }))],
    [t],
  );
  const status =
    summary && summary.buckets > 0
      ? measure === "volume"
        ? t("agents.flow.status.volume", { qty: fmt.fixed(summary.total, 3), window: t("time.minutes", { n: windowS / 60 }) })
        : t("agents.flow.status.messages", { rate: fmt.compact(summary.total, 3), window: t("time.minutes", { n: windowS / 60 }) })
      : t("agents.waiting");

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={bodyRef}
      requires={["groups"]}
      status={status}
      toolbar={
        <>
          <Segmented<FlowMeasure>
            label={t("agents.flow.measure")}
            value={measure}
            options={[
              { value: "volume", label: t("agents.flow.measure.volume") },
              { value: "messages", label: t("agents.flow.measure.messages") },
            ]}
            onChange={setMeasure}
            testId="flow-measure"
          />
          {measure === "messages" && (
            <Field label={t("agents.flow.kind")}>
              <Select<number> label={t("agents.flow.kind")} value={kind} options={kindOptions} onChange={setKind} />
            </Field>
          )}
          <Field label={t("agents.window")}>
            <Select<number>
              label={t("agents.window")}
              value={windowS}
              options={WINDOWS_S.map((seconds) => ({ value: seconds, label: t("time.minutes", { n: seconds / 60 }) }))}
              onChange={setWindowS}
            />
          </Field>
        </>
      }
    >
      <div className="ml-ag-flow">
        <div className="ml-ag-flow__main">
          <div className="ml-ag-legend" data-testid="flow-legend">
            {legend.map((item) => (
              <span key={item.family} className="ml-ag-legend__item">
                <FamilyMark owner={item.family} shape="square" />
                {item.text}
              </span>
            ))}
          </div>
          <div className="ml-ag-flow__chart" ref={containerRef} />
        </div>
        {measure === "messages" && !orderCounts ? (
          <p className="ml-ag-side ml-ag-side__note">{t("agents.flow.noOrderCounts")}</p>
        ) : measure === "volume" ? (
          <TakerMakerMatrix store={store} />
        ) : (
          <MessageTable store={store} />
        )}
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "flow-by-agent",
  title: "agents.flow.title",
  Component: FlowPanel,
};

export default plugin;

import { Fragment, useMemo, useRef, useState, type ReactElement } from "react";
import { FEE_SCHEDULE_IDS, FEE_SCHEDULES, type FeeScheduleId } from "../../core/agents";
import { useApp } from "../../app/appState";
import type { FeedStore } from "../../core/store";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { Field, Select } from "../../ui";
import { FamilyMark, ownerKey, signed, usePoll } from "../flow-by-agent/common";
import { useFeedStore } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { feeKey, useFeeChoice } from "./feeChoice";
import { agentRows, extent, pnlTable, type PnlRow, type PnlTable } from "./pnl";
import { trackerOf } from "./tracker";
import "./inventory.css";

// Follow every store from its first quantum, so the baseline of each agent and the initial liquidity are
// known even if this panel is opened later.
const follow = (store: FeedStore | null): void => {
  if (store?.agents) trackerOf(store);
};
follow(useApp.getState().store);
useApp.subscribe((state) => follow(state.store));

/** A bar that grows left (negative) or right (positive) from a zero line in the middle of its cell. */
/**
 * Whether the books close: with every account followed from the start, the inventories add up to zero and the
 * P&L to minus the fees (what one side gains the other loses). Rounding of the account blocks is allowed for.
 */
function booksClose(table: { inventory: number; pnl: number; fees: number }): boolean {
  const tolerance = 1e-6 * Math.max(1, Math.abs(table.fees));
  return Math.abs(table.inventory) < 1e-6 && Math.abs(table.pnl + table.fees) <= tolerance;
}

function DivergentBar({ value, max }: { value: number; max: number }): ReactElement {
  const share = Number.isFinite(value) && max > 0 ? Math.min(1, Math.abs(value) / max) : 0;
  const half = share * 50;
  return (
    <span className="ml-ag-bar" aria-hidden>
      {half > 0 && <span className="ml-ag-bar__fill" style={{ left: `${value < 0 ? 50 - half : 50}%`, width: `${half}%` }} />}
    </span>
  );
}

/** What the table depends on: the account blocks and the tracker. */
function versionOf(store: FeedStore): string {
  const agents = store.agents;
  return agents ? `${agents.slowVersion}:${trackerOf(store).version}` : "none";
}

function readTable(store: FeedStore, schedule: FeeScheduleId): PnlTable | null {
  const agents = store.agents;
  return agents ? pnlTable(agents, trackerOf(store), FEE_SCHEDULES[schedule]) : null;
}

function Row({
  row,
  label,
  shortLabel,
  family,
  maxInventory,
  maxPnl,
  store,
  fmt,
  expandable,
  expanded,
  onToggle,
}: {
  row: PnlRow;
  label: string;
  /** Shorter name for a narrow panel (rows whose name is a phrase: the desk, the initial liquidity). */
  shortLabel?: string;
  family: string;
  maxInventory: number;
  maxPnl: number;
  store: FeedStore;
  fmt: Formatters;
  expandable?: boolean;
  expanded?: boolean;
  onToggle?(): void;
}): ReactElement {
  const wide = row.kind === "desk" || row.kind === "seeded";
  const name = (
    <>
      <FamilyMark owner={row.owner} />
      {shortLabel ? (
        <>
          <span className="ml-ag-pnl__label--full">{label}</span>
          <span className="ml-ag-pnl__label--short">{shortLabel}</span>
        </>
      ) : (
        <span className="ml-ag-ellipsis">{label}</span>
      )}
    </>
  );
  return (
    <div className={`ml-ag-pnl__row ml-ag-pnl__row--${row.kind}`} role="row" data-testid={`pnl-row-${row.key}`}>
      {expandable ? (
        <button type="button" className="ml-ag-pnl__name ml-ag-pnl__toggle" aria-expanded={expanded} onClick={onToggle} role="rowheader">
          <span className={`ml-ag-pnl__chevron${expanded ? " ml-ag-pnl__chevron--open" : ""}`} aria-hidden />
          {name}
        </button>
      ) : (
        <span className={wide ? "ml-ag-pnl__name ml-ag-pnl__name--wide" : "ml-ag-pnl__name"} role="rowheader">
          {name}
        </span>
      )}
      {!wide && (
        <>
          <span className="ml-ag-pnl__family ml-ag-muted ml-ag-ellipsis" role="cell">
            {family}
          </span>
          <span className="ml-ag-pnl__count ml-ag-num ml-ag-muted" role="cell">
            {row.kind === "group" ? fmt.integer(row.count) : ""}
          </span>
        </>
      )}
      <span className="ml-ag-pnl__barcell" role="cell">
        <DivergentBar value={row.inventory} max={maxInventory} />
      </span>
      <span className="ml-ag-num" role="cell">
        {signed(fmt, store.qtyOf(row.inventory), 3)}
      </span>
      <span className="ml-ag-pnl__barcell" role="cell">
        <DivergentBar value={row.pnl} max={maxPnl} />
      </span>
      <span className="ml-ag-num" role="cell">
        {signed(fmt, store.quoteOf(row.pnl), 2)}
      </span>
    </div>
  );
}

function AgentList({ store, group, t, fmt }: { store: FeedStore; group: string; t: Translate; fmt: Formatters }): ReactElement {
  const schedule = useFeeChoice((state) => state.schedule);
  const rows = usePoll(() => {
    const agents = store.agents;
    const found = agents?.group(group);
    return agents && found ? agentRows(agents, trackerOf(store), found, FEE_SCHEDULES[schedule]) : [];
  }, 1000);
  if (rows.length === 0) return <p className="ml-ag-pnl__agents-note">{t("agents.pnl.agentsWaiting")}</p>;
  const maxInventory = extent(rows, "inventory");
  const maxPnl = extent(rows, "pnl");
  return (
    <div className="ml-ag-pnl__agents" data-testid={`pnl-agents-${group}`}>
      <p className="ml-ag-pnl__agents-note">{t("agents.pnl.agentsScale", { group, n: fmt.integer(rows.length) })}</p>
      {rows.map((row) => (
        <Row
          key={row.key}
          row={row}
          label={t("agents.pnl.agent", { id: row.name })}
          family=""
          maxInventory={maxInventory}
          maxPnl={maxPnl}
          store={store}
          fmt={fmt}
        />
      ))}
    </div>
  );
}

function InventoryPnlPanel(): ReactElement {
  const store = useFeedStore();
  const { t, fmt } = useI18n();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const schedule = useFeeChoice((state) => state.schedule);
  const setSchedule = useFeeChoice((state) => state.setSchedule);
  const [open, setOpen] = useState<string | null>(null);
  // A new schedule recomputes the table at once; new data is looked for twice a second.
  const version = usePoll(() => versionOf(store), 500);
  const table = useMemo(() => readTable(store, schedule), [store, schedule, version]);

  const rows = table?.rows ?? [];
  const main = rows.filter((row) => row.kind !== "seeded");
  const seeded = rows.find((row) => row.kind === "seeded");
  const maxInventory = extent(rows, "inventory");
  const maxPnl = extent(rows, "pnl");
  const label = (row: PnlRow): string => (row.kind === "group" ? row.name : t(ownerKey(row.owner)));
  const family = (row: PnlRow): string => (row.kind === "group" ? t(ownerKey(row.owner)) : "");

  let status: string;
  let short: string | null = null;
  if (!table || rows.length === 0) status = t("agents.waiting");
  else {
    const sums = {
      inventory: signed(fmt, store.qtyOf(table.inventory), 3),
      pnl: signed(fmt, store.quoteOf(table.pnl), 2),
      fees: fmt.fixed(store.quoteOf(table.fees), 2),
    };
    if (!table.seededKnown) {
      status = t("agents.pnl.footerPartial", sums);
      short = t("agents.pnl.footerPartialShort", sums);
    } else if (booksClose(table)) {
      status = t("agents.pnl.footer", sums);
      short = t("agents.pnl.footerShort", sums);
    } else {
      status = t("agents.pnl.footerOpen", sums);
      short = t("agents.pnl.footerOpenShort", sums);
    }
  }

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={bodyRef}
      requires={["accounts"]}
      status={
        <span className="ml-ag-pnl__status ml-ag-ellipsis" title={status}>
          <span className={short ? "ml-ag-pnl__status-full" : undefined}>{status}</span>
          {short && <span className="ml-ag-pnl__status-short">{short}</span>}
        </span>
      }
      toolbar={
        <Field label={t("agents.fee")}>
          <Select<FeeScheduleId>
            label={t("agents.fee")}
            value={schedule}
            options={FEE_SCHEDULE_IDS.map((id) => ({ value: id, label: t(feeKey(id)) }))}
            onChange={setSchedule}
            testId="pnl-fee"
          />
        </Field>
      }
    >
      <div className="ml-ag-pnl" role="table" aria-label={t("agents.pnl.title")}>
        <div className="ml-ag-pnl__row ml-ag-pnl__row--head" role="row">
          <span role="columnheader">{t("agents.pnl.col.group")}</span>
          <span className="ml-ag-pnl__family" role="columnheader">
            {t("agents.pnl.col.family")}
          </span>
          <span className="ml-ag-pnl__count ml-ag-num" role="columnheader">
            {t("agents.pnl.col.count")}
          </span>
          <span className="ml-ag-pnl__barhead" role="columnheader">
            {t("agents.pnl.col.inventory")}
          </span>
          <span className="ml-ag-num" role="columnheader">
            {t("unit.base")}
          </span>
          <span className="ml-ag-pnl__barhead" role="columnheader">
            {t("agents.pnl.col.pnl")}
          </span>
          <span className="ml-ag-num" role="columnheader">
            {t("unit.quote")}
          </span>
        </div>
        <div className="ml-ag-pnl__rows">
          {main.map((row) => (
            <Fragment key={row.key}>
              <Row
                row={row}
                label={label(row)}
                shortLabel={row.kind === "desk" ? t("agents.pnl.deskShort") : undefined}
                family={family(row)}
                maxInventory={maxInventory}
                maxPnl={maxPnl}
                store={store}
                fmt={fmt}
                expandable={row.kind === "group"}
                expanded={open === row.key}
                onToggle={() => setOpen((current) => (current === row.key ? null : row.key))}
              />
              {open === row.key && <AgentList store={store} group={row.name} t={t} fmt={fmt} />}
            </Fragment>
          ))}
          {seeded && (
            <>
              <div className="ml-ag-pnl__divider" role="presentation" />
              <Row row={seeded} label={t("family.seeded")} shortLabel={t("agents.pnl.seededShort")} family="" maxInventory={maxInventory} maxPnl={maxPnl} store={store} fmt={fmt} />
            </>
          )}
        </div>
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "inventory-pnl",
  title: "agents.pnl.title",
  Component: InventoryPnlPanel,
};

export default plugin;

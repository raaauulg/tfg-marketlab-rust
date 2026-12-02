// Studies of A and of B side by side: VPIN, book imbalance and resilience, each with the value of A, of B and
// their difference. A uses the studies of the application (those the alerts run on); B gets its own engine,
// fed from the store of the twin while the panel is open, with no alerts.

import { useEffect, useState, type ReactElement } from "react";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { useLabSession } from "../../screens/lab/hooks";
import "../../screens/lab/lab.css";
import type { FeedStore } from "../../core/store";
import { StoreStudyAdapter, studySourceOf } from "../../studies/adapter";
import { StudyEngine } from "../../studies/engine";
import { attachLive, useLive } from "../../studies/live";
import { STUDIES } from "../../studies/registry";
import type { StudyRun } from "../../studies/run";
import { presetParams } from "../../studies/types";
import { valueText } from "../../studies/ui/format";
import { useTick } from "../../studies/ui/hooks";
import { HelpButton } from "../../ui";
import { PanelFrame, usePanelHelpContent, useHelpToggle } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";

export const LAB_STUDIES = ["vpin", "book-imbalance", "resilience"] as const;
const NAMES = { vpin: "lab.studies.vpin", "book-imbalance": "lab.studies.imbalance", resilience: "lab.studies.resilience" } as const;

/** An engine of studies on a store, with the runs of the panel. */
function useEngine(store: FeedStore | null, own: boolean): StudyEngine | null {
  const live = useLive((state) => state.live);
  const [engine, setEngine] = useState<StudyEngine | null>(null);
  useEffect(() => {
    if (!store) {
      setEngine(null);
      return;
    }
    if (!own) {
      setEngine((live && live.store === store ? live : attachLive(store)).engine);
      return;
    }
    const created = new StudyEngine(studySourceOf(store.feed, store.quantumNs), STUDIES, { capacity: store.options.historyQuanta });
    const adapter = new StoreStudyAdapter(store, created);
    setEngine(created);
    return () => {
      adapter.dispose();
      setEngine(null);
    };
  }, [store, own, own ? null : live]);
  return engine;
}

function useRuns(engine: StudyEngine | null): StudyRun[] {
  const [runs, setRuns] = useState<StudyRun[]>([]);
  useEffect(() => {
    if (!engine) {
      setRuns([]);
      return;
    }
    const acquired = LAB_STUDIES.flatMap((id) => {
      const def = engine.definition(id);
      return def ? [engine.acquire(id, presetParams(def, undefined))] : [];
    });
    setRuns(acquired);
    return () => {
      for (const run of acquired) engine.release(run);
      setRuns([]);
    };
  }, [engine]);
  return runs;
}

function readout(run: StudyRun | undefined, fmt: Formatters, t: Translate): { text: string; value: number; warming: number | null } {
  if (!run) return { text: "–", value: Number.NaN, warming: null };
  const def = STUDIES.get(run.def.id)!;
  const i = run.primaryIndex();
  const state = run.state(i);
  if (state.state === "unavailable") return { text: t(state.reason), value: Number.NaN, warming: null };
  if (state.state === "warming") return { text: "–", value: Number.NaN, warming: state.progress };
  const value = run.value(i);
  return { text: valueText(fmt, def.outputs[i], value), value, warming: null };
}

function StudiesPanel(): ReactElement {
  const { t, fmt } = useI18n();
  useTick(500);
  const { twin, storeA, storeB } = useLabSession();
  const runsA = useRuns(useEngine(storeA, false));
  const runsB = useRuns(useEngine(twin ? storeB : null, true));
  const help = usePanelHelpContent(plugin.id, t(plugin.title));
  const [helpOpen, setHelpOpen] = useHelpToggle(plugin.id);
  const warmups: Array<{ short: string; full: string }> = [];
  const cells = LAB_STUDIES.map((id) => {
    const def = STUDIES.get(id);
    const a = readout(runsA.find((run) => run.def.id === id), fmt, t);
    const b = readout(runsB.find((run) => run.def.id === id), fmt, t);
    if (a.warming !== null && def) {
      const params = { study: t(def.short), pct: fmt.integer(Math.floor(a.warming * 100)) };
      warmups.push({ short: t("lab.studies.warmingShort", params), full: t("lab.studies.warming", params) });
    }
    const delta = twin && Number.isFinite(a.value) && Number.isFinite(b.value) ? `Δ ${fmt.signed(a.value - b.value, 2)}` : null;
    return { id, name: t(NAMES[id]), a: a.text, b: twin ? b.text : "–", delta };
  });
  return (
    <PanelFrame panelId={plugin.id} title={plugin.title} bare>
      <div className="ml-lab-studies" data-testid="lab-studies">
        <span className="ml-lab-studies__title">{t(plugin.title)}</span>
        {cells.map((cell) => (
          <span key={cell.id} className="ml-lab-studies__cell" data-testid={`lab-study-${cell.id}`}>
            <span className="ml-lab-studies__name">{cell.name}</span>
            <span className="ml-lab-strong" title="A">
              {cell.a}
            </span>
            <span className="ml-lab-muted">·</span>
            <span title="B">{cell.b}</span>
            {cell.delta && (
              <span className="ml-lab-muted" title={t("lab.studies.delta")}>
                {cell.delta}
              </span>
            )}
          </span>
        ))}
        <span className="ml-lab-grow" />
        {warmups.length > 0 ? (
          <span className="ml-lab-studies__note" title={warmups[0].full}>
            {warmups[0].short}
          </span>
        ) : !twin ? <span className="ml-lab-studies__note">{t("lab.studies.noTwin")}</span> : null}
        <HelpButton label={t("panel.helpOf", { panel: t(plugin.title) })} content={help} open={helpOpen} onOpenChange={setHelpOpen} />
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "lab-studies",
  title: "lab.studies.title",
  Component: StudiesPanel,
};

export default plugin;

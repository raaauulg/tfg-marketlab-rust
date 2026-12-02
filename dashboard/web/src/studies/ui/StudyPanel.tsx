// The panel of one study: a chart of one of its views, its preset, the window, and a footer that says
// whether the study is defined, warming up or unavailable on this source.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { useI18n } from "../../i18n";
import { PanelFrame } from "../../panels/shared/PanelFrame";
import { useRenderer } from "../../panels/shared/useRenderer";
import type { PanelPlugin } from "../../panels/types";
import { Field, Segmented, Select } from "../../ui";
import { STUDIES, studyPanelId } from "../registry";
import type { StudyRun } from "../run";
import { StudyChartRenderer } from "./chart";
import { startFollowing, useLiveStudies, useRun, useTick } from "./hooks";
import type { LiveStudies } from "../live";
import "./studies.css";

const WINDOWS_S = [60, 300, 1800];

function Chart({ live, run, view, windowS }: { live: LiveStudies; run: StudyRun; view: readonly string[]; windowS: number }): ReactElement {
  const { t, fmt } = useI18n();
  const { containerRef, renderer } = useRenderer(
    (container) => new StudyChartRenderer(container, run, live.alerts, view, t, fmt, windowS),
    [run, view.join(",")],
  );
  useEffect(() => renderer?.setI18n(t, fmt), [renderer, t, fmt]);
  useEffect(() => renderer?.setWindowSeconds(windowS), [renderer, windowS]);
  return <div className="ml-study-chart" ref={containerRef} />;
}

/** One sentence on the state of the outputs of a view. */
function StateLine({ run, view }: { run: StudyRun; view: readonly string[] }): ReactElement {
  const { t, fmt } = useI18n();
  useTick(500);
  const indices = view.map((id) => run.index(id)).filter((i) => i >= 0);
  const states = indices.map((i) => run.state(i));
  const unavailable = states.find((state) => state.state === "unavailable");
  const warming = states.filter((state) => state.state === "warming");
  let text: string;
  if (unavailable && unavailable.state === "unavailable" && states.every((state) => state.state === "unavailable")) {
    text = t(unavailable.reason);
  } else if (warming.length > 0) {
    const progress = Math.min(...warming.map((state) => (state.state === "warming" ? state.progress : 1)));
    text = t("study.state.warming", { pct: fmt.fixed(progress * 100, 0) });
  } else {
    text = t("study.state.defined");
  }
  const notes = run.notes().map((key) => t(key));
  return (
    <span className="ml-study-state" data-testid="study-state">
      {[text, ...notes].join(" · ")}
    </span>
  );
}

function StudyPanel({ studyId }: { studyId: string }): ReactElement {
  const def = STUDIES.get(studyId)!;
  const { t } = useI18n();
  const live = useLiveStudies();
  const [preset, setPreset] = useState(def.presets[0]?.id);
  const [viewId, setViewId] = useState(def.views[0]?.id);
  const [windowS, setWindowS] = useState(300);
  const run = useRun(live, studyId, preset);
  const view = def.views.find((candidate) => candidate.id === viewId) ?? def.views[0];

  const toolbar = (
    <>
      {def.presets.length > 1 && (
        <Field label={t("study.panel.preset")}>
          <Select<string>
            label={t("study.panel.preset")}
            value={preset ?? ""}
            options={def.presets.map((option) => ({ value: option.id, label: t(option.label) }))}
            onChange={setPreset}
            testId="study-preset"
          />
        </Field>
      )}
      {def.views.length > 1 && (
        <Field label={t("study.panel.view")}>
          <Select<string>
            label={t("study.panel.view")}
            value={view.id}
            options={def.views.map((option) => ({ value: option.id, label: t(option.label) }))}
            onChange={setViewId}
            testId="study-view"
          />
        </Field>
      )}
      <Field label={t("study.panel.window")}>
        <Segmented<number>
          label={t("study.panel.window")}
          value={windowS}
          options={WINDOWS_S.map((seconds) => ({ value: seconds, label: t("time.minutes", { n: seconds / 60 }) }))}
          onChange={setWindowS}
        />
      </Field>
    </>
  );

  // The chart measures its own container inside the body.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  return (
    <PanelFrame
      panelId={studyPanelId(studyId)}
      title={def.title}
      bodyRef={bodyRef}
      toolbar={toolbar}
      status={run ? <StateLine run={run} view={view.outputs} /> : undefined}
    >
      {live && run && <Chart key={`${run.key}|${view.id}`} live={live} run={run} view={view.outputs} windowS={windowS} />}
    </PanelFrame>
  );
}

/** The panel plugin of a study. */
export function studyPanel(studyId: string): PanelPlugin {
  startFollowing();
  const def = STUDIES.get(studyId);
  if (!def) throw new Error(`unknown study "${studyId}"`);
  const Component = (): ReactElement => <StudyPanel studyId={studyId} />;
  Component.displayName = `StudyPanel(${studyId})`;
  return { id: studyPanelId(studyId), title: def.title, Component };
}

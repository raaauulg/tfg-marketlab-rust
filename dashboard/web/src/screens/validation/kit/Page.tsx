// The frame of a results screen: an optional bar of choices that stays in view, the page that scrolls (header and
// grid of blocks), and a foot with the documents the screen draws on. The results load once per language; until
// then the page says so, and if they cannot be loaded it says that and offers to try again.

import type { ReactElement, ReactNode } from "react";
import { useI18n } from "../../../i18n";
import { Button } from "../../../ui";
import { ResultsContext, useResultsData, type ResultsData } from "./data";
import "./results.css";

export interface ResultsScreenProps {
  /** `data-testid="screen-<id>"`, the identifier of the screen in the navigation. */
  id: string;
  /** A bar of choices above the page (fee table, set of strategies); it does not scroll. */
  bar?: (data: ResultsData) => ReactNode;
  /** The page: header and blocks. */
  children: (data: ResultsData) => ReactNode;
  /** The documents of the foot. */
  documents: readonly string[];
}

export function ResultsScreen({ id, bar, children, documents }: ResultsScreenProps): ReactElement {
  const { t } = useI18n();
  const { data, failed, retry } = useResultsData();
  if (!data) {
    return (
      <main className="ml-res-screen ml-res-screen--waiting" data-testid={`screen-${id}`}>
        {failed ? (
          <div className="ml-res-screen__message" role="alert">
            <p>{t("res.loadFailed")}</p>
            <Button label={t("res.retry")} size="bar" onClick={retry}>
              {t("res.retry")}
            </Button>
          </div>
        ) : (
          <p className="ml-res-screen__message">{t("res.loading")}</p>
        )}
      </main>
    );
  }
  return (
    <ResultsContext.Provider value={data}>
      <ResultsPage id={id} bar={bar?.(data)} documents={documents}>
        {children(data)}
      </ResultsPage>
    </ResultsContext.Provider>
  );
}

/** The page itself, for a caller that already has the results (the tests render it without loading anything). */
export function ResultsPage({ id, bar, documents, children }: { id: string; bar?: ReactNode; documents: readonly string[]; children: ReactNode }): ReactElement {
  const { t } = useI18n();
  return (
    <main className="ml-res-screen" data-testid={`screen-${id}`}>
      {bar}
      <div className="ml-res-screen__scroll" data-testid="res-scroll">
        {children}
      </div>
      <footer className="ml-res-screen__foot">
        <p>
          <span className="ml-res-screen__foot-key">{t("res.documents")}</span> {documents.join(" · ")}
        </p>
        <p className="ml-res-screen__foot-note">{t("res.dataNote")}</p>
      </footer>
    </main>
  );
}

/** The header of a page: title, subtitle and, on the right, what the screen puts there (states, key figures). */
export function PageHeader({ title, subtitle, children, below }: { title: string; subtitle: ReactNode; children?: ReactNode; below?: ReactNode }): ReactElement {
  return (
    <div className="ml-res-head">
      <div className="ml-res-head__row">
        <div className="ml-res-head__title">
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </div>
        {children}
      </div>
      {below !== undefined && <div className="ml-res-head__below">{below}</div>}
    </div>
  );
}

/** The grid of blocks of a page: twelve columns, blocks separated by a hairline. */
export function BlockGrid({ children }: { children: ReactNode }): ReactElement {
  return <div className="ml-res-grid">{children}</div>;
}

/** A labelled group of the bar of choices. */
export function BarGroup({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <div className="ml-res-bar__group">
      <span className="ml-res-bar__label">{label}</span>
      {children}
    </div>
  );
}

export function ChoiceBar({ children, testId }: { children: ReactNode; testId?: string }): ReactElement {
  return (
    <div className="ml-res-bar" data-testid={testId}>
      {children}
    </div>
  );
}

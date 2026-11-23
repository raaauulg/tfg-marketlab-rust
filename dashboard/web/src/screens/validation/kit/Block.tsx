// A block of a results screen: a header (title in small capitals, muted subtitle, its controls and the «?» help),
// the body, and a foot that says where every figure of the block comes from. The foot is a button: it opens the full
// provenance (file and line, section, header row of the table, key of the JSON file, note). Every figure of the block
// also carries that provenance in its tooltip (`useFigureSource`).

import { Popover } from "radix-ui";
import { createContext, useContext, type CSSProperties, type ReactElement, type ReactNode } from "react";
import type { SourceRef } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { usePanelHelpContent } from "../../../panels/shared/PanelFrame";
import { CloseIcon, HelpButton, readTheme } from "../../../ui";
import { sourceLabel, sourceLineKey, textSourceLabel, useResults } from "./data";

const BlockSources = createContext<readonly SourceRef[]>([]);

/** The provenance of a figure of the current block, for its tooltip: «file:line · §section». */
export function useFigureSource(): string {
  const data = useResults();
  const sources = useContext(BlockSources);
  return [...new Set(sources.map((ref) => sourceLabel(data, ref)))].join("\n");
}

/** The provenance of a text of the results content, for its tooltip. */
export function useTextSource(): (key: string) => string | undefined {
  const data = useResults();
  return (key) => textSourceLabel(data, key);
}

/** The file part of a source, shortened for the foot: `docs/MODEL-CARD.md:214`. */
function shortLabel(lines: Record<string, number>, ref: SourceRef): string {
  const line = lines[sourceLineKey(ref.file, ref.heading, ref.table)];
  return line === undefined || line === 1 ? ref.file : `${ref.file}:${line}`;
}

/** The foot of a block: its sources in short, and a popover with each one in full. */
export function SourceFoot({ sources, testId }: { sources: readonly SourceRef[]; testId?: string }): ReactElement {
  const { t } = useI18n();
  const data = useResults();
  const short = [...new Set(sources.map((ref) => shortLabel(data.lines, ref)))];
  const theme = readTheme();
  return (
    <footer className="ml-res-block__foot">
      <p className="ml-res-block__foot-line">
      <Popover.Root>
        <Popover.Trigger asChild>
          <button type="button" className="ml-res-source" aria-label={t("res.source.open")} title={t("res.source.open")} data-testid={testId ?? "res-source"}>
            <span className="ml-res-source__key">{t("res.source")}</span>
            <span className="ml-res-source__files">{short.join(" · ")}</span>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content className="ml-res-source-pop" side="top" align="start" sideOffset={theme.space2} collisionPadding={theme.space4} data-testid="res-source-popover">
            <div className="ml-res-source-pop__head">
              <h3>{t("res.source.title")}</h3>
              <Popover.Close className="ml-res-source-pop__close" aria-label={t("help.close")}>
                <CloseIcon size={12} />
              </Popover.Close>
            </div>
            <ul className="ml-res-source-pop__list">
              {sources.map((ref, i) => {
                const line = data.lines[sourceLineKey(ref.file, ref.heading, ref.table)];
                return (
                  <li key={i}>
                    <code>{line === undefined ? ref.file : `${ref.file}:${line}`}</code>
                    {ref.heading && <span>{t("res.source.section", { heading: ref.heading })}</span>}
                    {ref.table && <span>{t("res.source.table", { header: ref.table })}</span>}
                    {ref.jsonPath && <span>{t("res.source.json", { path: ref.jsonPath })}</span>}
                    {ref.note && <span className="ml-res-source-pop__note">{ref.note}</span>}
                  </li>
                );
              })}
            </ul>
            <p className="ml-res-source-pop__hint">{t("res.source.hint")}</p>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      </p>
    </footer>
  );
}

export interface BlockProps {
  /** Identifier: `data-testid="res-<id>"` and the key of its help (`res-<id>` in the panel help). */
  id: string;
  title: string;
  subtitle?: ReactNode;
  /** Controls on the right of the header. */
  toolbar?: ReactNode;
  sources: readonly SourceRef[];
  /** Placement in the grid of the screen (`grid-column`). */
  span?: string;
  /** A number in a circle before the title (the numbered blocks of the filtering screen). */
  step?: number;
  children: ReactNode;
  style?: CSSProperties;
}

export function Block({ id, title, subtitle, toolbar, sources, span, step, children, style }: BlockProps): ReactElement {
  const { t } = useI18n();
  const help = usePanelHelpContent(`res-${id}`, title);
  return (
    <section className="ml-res-block" aria-label={title} data-testid={`res-${id}`} style={{ gridColumn: span, ...style }}>
      <header className="ml-res-block__header">
        {step !== undefined && (
          <span className="ml-res-block__step" aria-hidden="true">
            {step}
          </span>
        )}
        <h2 className="ml-res-block__title">{title}</h2>
        {subtitle !== undefined && <span className="ml-res-block__subtitle">{subtitle}</span>}
        <span className="ml-res-block__spacer" />
        {toolbar}
        <HelpButton label={t("panel.helpOf", { panel: title })} content={help} />
      </header>
      <BlockSources.Provider value={sources}>
        <div className="ml-res-block__body">{children}</div>
      </BlockSources.Provider>
      <SourceFoot sources={sources} />
    </section>
  );
}

/** A paragraph of the results content, with its source in the tooltip. */
export function Prose({ textKey, className, children }: { textKey: string; className?: string; children?: ReactNode }): ReactElement {
  const data = useResults();
  return (
    <p className={className ?? "ml-res-prose"} title={textSourceLabel(data, textKey)} data-text-key={textKey}>
      {children ?? data.texts[textKey] ?? textKey}
    </p>
  );
}

/** A figure: its text with the provenance of its block in the tooltip. */
export function Fig({ children, className, strong }: { children: ReactNode; className?: string; strong?: boolean }): ReactElement {
  const source = useFigureSource();
  return (
    <span className={`ml-res-fig${strong ? " ml-res-fig--strong" : ""}${className ? ` ${className}` : ""}`} title={source}>
      {children}
    </span>
  );
}

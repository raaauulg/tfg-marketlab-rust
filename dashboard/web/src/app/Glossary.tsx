// The glossary (design: «Capa · Glosario»): a sheet on the right with a search, the categories and the terms.
// The `g` key and the «Glosario» button open and close it; Esc closes it; the arrows move through the terms and
// Enter opens one. The texts are content (`src/content/glossary.<lang>.json`).

import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { loadGlossary, type GlossaryCategory, type GlossaryFile, type GlossaryTerm } from "../content";
import { useI18n } from "../i18n";
import { BookIcon, ChevronIcon, ChevronRightIcon, ChevronUpIcon, CloseIcon, Kbd, SearchIcon } from "../ui";
import { useUi } from "./uiState";
import "./glossary.css";

/** Lower case without accents, so that «cola» finds «Cola» and «volatil» finds «volátil». */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

/** The text with the parts that match the query marked. */
function highlight(text: string, query: string): ReactNode {
  if (!query) return text;
  const folded = fold(text);
  const out: ReactNode[] = [];
  let from = 0;
  for (let at = folded.indexOf(query); at >= 0; at = folded.indexOf(query, at + query.length)) {
    if (at > from) out.push(text.slice(from, at));
    out.push(<mark key={at}>{text.slice(at, at + query.length)}</mark>);
    from = at + query.length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out.map((part, i) => <Fragment key={i}>{part}</Fragment>);
}

type Filter = GlossaryCategory | "all";

export function Glossary(): ReactElement | null {
  const { t, lang, fmt } = useI18n();
  const open = useUi((state) => state.glossaryOpen);
  const setOpen = useUi((state) => state.setGlossaryOpen);
  const [file, setFile] = useState<GlossaryFile | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    let current = true;
    void loadGlossary(lang).then((value) => {
      if (current) setFile(value);
    });
    searchRef.current?.focus();
    return () => {
      current = false;
    };
  }, [open, lang]);

  const folded = fold(query.trim());
  const matches = useMemo(() => {
    if (!file) return [];
    return file.terms
      .map((term) => ({ term, inTerm: !folded || fold(term.term).includes(folded), inDefinition: !!folded && fold(term.definition).includes(folded) }))
      .filter((match) => match.inTerm || match.inDefinition)
      .sort((a, b) => Number(b.inTerm) - Number(a.inTerm));
  }, [file, folded]);
  const counts = useMemo(() => {
    const out = new Map<Filter, number>([["all", matches.length]]);
    for (const match of matches) out.set(match.term.category, (out.get(match.term.category) ?? 0) + 1);
    return out;
  }, [matches]);
  const shown = filter === "all" ? matches : matches.filter((match) => match.term.category === filter);
  const byId = useMemo(() => new Map((file?.terms ?? []).map((term) => [term.id, term])), [file]);

  useEffect(() => setCursor(0), [folded, filter]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${cursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const goTo = (term: GlossaryTerm): void => {
    setQuery("");
    setFilter("all");
    setExpanded(term.id);
    requestAnimationFrame(() => listRef.current?.querySelector(`[data-term="${term.id}"]`)?.scrollIntoView({ block: "start" }));
  };
  // A help asked for one term: show it, open, once the terms are loaded.
  const requested = useUi((state) => state.glossaryTerm);
  useEffect(() => {
    if (!open || !requested || !file) return;
    const term = byId.get(requested);
    useUi.getState().clearGlossaryTerm();
    if (term) goTo(term);
    // `goTo` only sets state.
  }, [open, requested, file, byId]);

  if (!open) return null;

  const close = (): void => setOpen(false);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setCursor((at) => Math.max(0, Math.min(shown.length - 1, at + (event.key === "ArrowDown" ? 1 : -1))));
    } else if (event.key === "Enter" && shown[cursor]) {
      event.preventDefault();
      const id = shown[cursor].term.id;
      setExpanded((current) => (current === id ? null : id));
    }
    // The shortcuts of the terminal do not apply while the glossary has the focus.
    event.stopPropagation();
  };

  const categories: Filter[] = ["all", ...((file ? Object.keys(file.categories) : []) as GlossaryCategory[])];
  return (
    <>
      <div className="ml-glossary__backdrop" onClick={close} />
      <aside className="ml-glossary" role="dialog" aria-modal="false" aria-labelledby="ml-glossary-title" onKeyDown={onKeyDown} data-testid="glossary">
        <header className="ml-glossary__head">
          <BookIcon size={16} />
          <h2 id="ml-glossary-title" className="ml-glossary__title">
            {t("glossary.title")}
          </h2>
          <span className="ml-muted">{t((file?.terms.length ?? 0) === 1 ? "glossary.count.one" : "glossary.count.other", { n: fmt.integer(file?.terms.length ?? 0) })}</span>
          <span className="ml-help__spacer" />
          <button type="button" className="ml-glossary__close" aria-label={t("glossary.close")} title={t("glossary.close")} onClick={close}>
            <CloseIcon size={14} />
          </button>
        </header>
        <div className="ml-glossary__search">
          <label className="ml-glossary__field">
            <SearchIcon size={14} className="ml-muted" />
            <input
              ref={searchRef}
              className="ml-glossary__input"
              type="search"
              value={query}
              placeholder={t("glossary.search")}
              aria-label={t("glossary.search")}
              onChange={(event) => setQuery(event.target.value)}
              data-testid="glossary-search"
            />
            {folded && <span className="ml-muted">{t(matches.length === 1 ? "glossary.results.one" : "glossary.results.other", { n: fmt.integer(matches.length) })}</span>}
            {query && (
              <button type="button" className="ml-glossary__clear" aria-label={t("glossary.clear")} title={t("glossary.clear")} onClick={() => setQuery("")}>
                <CloseIcon size={12} />
              </button>
            )}
          </label>
          <div role="tablist" aria-label={t("glossary.categories")} className="ml-glossary__cats">
            {categories.map((category) => (
              <button
                key={category}
                type="button"
                role="tab"
                aria-selected={filter === category}
                className="ml-glossary__cat"
                onClick={() => setFilter(category)}
              >
                {category === "all" ? t("glossary.all") : file?.categories[category]}
                <span className="ml-muted">{fmt.integer(counts.get(category) ?? 0)}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="ml-glossary__list" ref={listRef}>
          {shown.map(({ term, inTerm }, index) => {
            const isOpen = expanded === term.id;
            return (
              <article key={term.id} className={`ml-glossary__term${isOpen ? " ml-glossary__term--open" : ""}${index === cursor ? " ml-glossary__term--cursor" : ""}`} data-term={term.id} data-index={index}>
                <button type="button" className="ml-glossary__row" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : term.id)}>
                  {isOpen ? <ChevronIcon size={12} className="ml-muted" /> : <ChevronRightIcon size={12} className="ml-muted" />}
                  <span className="ml-glossary__name">
                    <span className="ml-glossary__term-text">{highlight(term.term, folded)}</span>
                    {folded && <span className="ml-glossary__where">{inTerm ? t("glossary.inTerm") : t("glossary.inDefinition")}</span>}
                  </span>
                  <span className="ml-glossary__badge">{file?.categories[term.category]}</span>
                </button>
                {isOpen && (
                  <div className="ml-glossary__body">
                    <p className="ml-glossary__definition" data-multiline="">
                      {highlight(term.definition, folded)}
                    </p>
                    {term.see.length > 0 && (
                      <div className="ml-glossary__see">
                        <span className="ml-caps">{t("glossary.see")}</span>
                        {term.see.map((id) => {
                          const other = byId.get(id);
                          return other ? (
                            <button key={id} type="button" className="ml-glossary__chip" onClick={() => goTo(other)}>
                              {other.term}
                            </button>
                          ) : null;
                        })}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
          {file && shown.length === 0 && <p className="ml-glossary__empty">{t("glossary.none")}</p>}
        </div>
        <footer className="ml-glossary__foot">
          <Kbd>
            <span className="ml-glossary__arrows" aria-label={t("glossary.keyArrows")}>
              <ChevronUpIcon size={9} />
              <ChevronIcon size={9} />
            </span>
          </Kbd>
          {t("glossary.keyMove")}
          <Kbd>{t("glossary.keyEnter")}</Kbd>
          {t("glossary.keyOpen")}
          <Kbd>Esc</Kbd>
          {t("glossary.keyClose")}
        </footer>
      </aside>
    </>
  );
}

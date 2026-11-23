// The three conclusions of the crossover study, as cards across the page.

import type { ReactElement } from "react";
import type { XoverBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, Prose } from "../../validation/kit/Block";

export function ConclusionsBlock({ x }: { x: XoverBlock }): ReactElement {
  const { t } = useI18n();
  return (
    <Block id="crossover-conclusions" title={t("res.x.concl.title")} sources={x.conclusions.source} span="1 / 13">
      <div className="ml-x-concl" data-testid="xover-conclusions">
        {x.conclusions.items.map((item) => (
          <article key={item.id} className="ml-x-concl__card">
            <p className="ml-x-concl__kicker">
              <span className="ml-x-concl__n">{item.id}</span>
              {t("res.x.concl.label")}
            </p>
            <Prose textKey={item.titleKey} className="ml-x-concl__title" />
            <ul className="ml-x-concl__points">
              {item.pointKeys.map((key) => (
                <li key={key}>
                  <Prose textKey={key} className="ml-x-concl__point" />
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </Block>
  );
}

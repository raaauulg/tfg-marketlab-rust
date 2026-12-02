// What the model is for, and what it is not for (model card §4), in two blocks side by side.

import type { ReactElement } from "react";
import type { ValidationBlock } from "../../../data/results";
import { useI18n } from "../../../i18n";
import { Block, useCiteText } from "../kit/Block";
import { typeset } from "../kit/typeset";
import { textSourceLabel, useResults } from "../kit/data";
import { FailsMark, HoldsMark } from "../kit/icons";

function Items({ items, split }: { items: ValidationBlock["use"]["useFor"]; split?: boolean }): ReactElement {
  const data = useResults();
  const cite = useCiteText();
  for (const item of items) cite(item.textKey);
  return (
    <ul className={`ml-val-use${split ? " ml-val-use--split" : ""}`}>
      {items.map((item) => (
        <li key={item.id} title={textSourceLabel(data, item.textKey)} data-text-key={item.textKey}>
          {typeset(data.texts[item.textKey] ?? item.textKey)}
        </li>
      ))}
    </ul>
  );
}

export function UseBlocks({ v }: { v: ValidationBlock }): ReactElement {
  const { t } = useI18n();
  return (
    <>
      <Block id="validation-use-for" title={t("res.val.use.for")} subtitle={<HoldsMark className="ml-res-mark--holds" />} sources={v.use.source} span="1 / 6">
        <Items items={v.use.useFor} />
      </Block>
      <Block id="validation-not-for" title={t("res.val.use.notFor")} subtitle={<FailsMark className="ml-res-mark--fails" />} sources={v.use.source} span="6 / 13">
        <Items items={v.use.doNotUseFor} split />
      </Block>
    </>
  );
}

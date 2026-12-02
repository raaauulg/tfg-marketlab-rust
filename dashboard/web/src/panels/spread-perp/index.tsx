// «Spread y perp» (design: a tab of «Libro protagonista»): the spread and perp − spot side by side in one tab,
// each with its own header (title, help) and the same time axis; the pop-out stays with the tab.

import type { ReactElement } from "react";
import { DockContext } from "../../workspace/dock";
import { PANELS } from "../index";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import "./spread-perp.css";

const PARTS = ["spread", "perp-spot"] as const;

function SpreadPerpPanel(): ReactElement {
  const parts = PARTS.map((id) => PANELS.get(id)).filter((part): part is PanelPlugin => part !== undefined);
  return (
    <PanelFrame panelId={plugin.id} title={plugin.title} bare>
      <div className="ml-spread-perp" data-count={parts.length}>
        {/* Without a dock handle each part is a free panel: its title shows and it has no pop-out of its own. */}
        <DockContext.Provider value={null}>
          {parts.map((part) => (
            <div className="ml-spread-perp__part" key={part.id}>
              <part.Component />
            </div>
          ))}
        </DockContext.Provider>
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "spread-perp",
  title: "panel.spreadPerp.title",
  Component: SpreadPerpPanel,
};

export default plugin;

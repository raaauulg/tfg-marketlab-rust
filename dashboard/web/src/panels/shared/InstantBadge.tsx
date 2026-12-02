// What a panel that follows the fixed instant says about it: a chip in its header («en 00:14:27,3») and, when the
// store no longer retains that instant, a sentence over its body instead of the present.

import type { ReactElement } from "react";
import type { FeedStore } from "../../core/store";
import { useI18n } from "../../i18n";
import { PinIcon } from "../../ui";
import { usePolled } from "./context";
import { instantView, useInstant } from "./instant";

/**
 * Whether the instant `tNs` can still be shown from `store`: read when the instant changes and a few times a
 * second (an instant of a running session can fall out of memory).
 */
export function useInstantRetained(store: FeedStore | null, tNs: number | null): boolean {
  const read = (): boolean => (store === null || tNs === null ? true : instantView(store, tNs).kind === "at");
  usePolled(read, 500);
  return read();
}

/** The chip of the header: the instant shown, or that it is no longer in memory. */
export function InstantBadge({ store }: { store: FeedStore | null }): ReactElement | null {
  const { t, fmt } = useI18n();
  const tNs = useInstant((state) => state.tNs);
  const retained = useInstantRetained(store, tNs);
  if (tNs === null) return null;
  const clock = fmt.clock(tNs, 1);
  return (
    <span className="ml-panel__frozen ml-panel__instant" data-collapse="0" title={t("instant.badgeTitle", { clock })} data-testid="panel-instant">
      <PinIcon size={10} />
      {retained ? t("instant.at", { clock }) : t("instant.outsideShort")}
    </span>
  );
}

/**
 * The same chip in a corner of the body, for a header too narrow to keep it: it shows only while the fit of the
 * header has hidden the chip there (`panel.css`), so a panel never shows the instant without saying so.
 */
export function InstantCorner({ store }: { store: FeedStore | null }): ReactElement | null {
  const { t, fmt } = useI18n();
  const tNs = useInstant((state) => state.tNs);
  const retained = useInstantRetained(store, tNs);
  if (tNs === null) return null;
  const clock = fmt.clock(tNs, 1);
  return (
    <span className="ml-panel__frozen ml-panel__instant-corner" title={t("instant.badgeTitle", { clock })} data-testid="panel-instant-corner">
      <PinIcon size={10} />
      {retained ? t("instant.at", { clock }) : t("instant.outsideShort")}
    </span>
  );
}

/** The sentence over the body of a panel whose store no longer retains the fixed instant. */
export function InstantOutside({ store }: { store: FeedStore }): ReactElement | null {
  const { t, fmt } = useI18n();
  const tNs = useInstant((state) => state.tNs);
  const read = (): string => {
    if (tNs === null) return "";
    const view = instantView(store, tNs);
    if (view.kind !== "outside") return "";
    const clock = fmt.clock(tNs, 1);
    return view.span
      ? t("instant.outside", { clock, from: fmt.clock(view.span.fromNs, 1), to: fmt.clock(view.span.toNs, 1) })
      : t("instant.outsideEmpty", { clock });
  };
  usePolled(read, 500);
  const text = read();
  if (text === "") return null;
  return (
    <p className="ml-panel__message" data-testid="panel-instant-outside">
      {text}
    </p>
  );
}

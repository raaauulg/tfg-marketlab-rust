// Layouts. Where the panels sit is data: a layout is a tree of rows, columns and groups of panels, with a
// relative weight or a size in pixels for each part. `buildLayout` turns it into the serialised state of the
// dockable workspace for the size the workspace has when the layout is applied; the market screen has three,
// one per design variant (`market.ts`).

import type { SerializedDockview } from "dockview-react";
import type { MessageKey } from "../../i18n";

/** How much of its parent a part takes: a weight among its siblings, or a size in pixels. */
interface Sized {
  /** Share among the siblings that have no `px` (default 1). */
  weight?: number;
  /** Size in pixels along the parent's direction. */
  px?: number;
  /** The `px` size holds when the window is resized (a bar: the strip of studies, the rewinder). */
  fixed?: boolean;
}

export interface GroupNode extends Sized {
  /** Panels of the group, as tabs when there are several; the first is the one in view. */
  panels: readonly string[];
}

export interface RowNode extends Sized {
  /** Parts side by side, left to right. */
  row: readonly LayoutNode[];
}

export interface ColumnNode extends Sized {
  /** Parts one above the other, top to bottom. */
  column: readonly LayoutNode[];
}

export type LayoutNode = GroupNode | RowNode | ColumnNode;

export interface LayoutSpec {
  id: string;
  /** Version of the layout format, to migrate saved layouts when it changes. */
  version: number;
  root: RowNode | ColumnNode;
  /** Parts drawn as separate cards with a gap between them («Libro protagonista»), not joined by a hairline. */
  cards?: boolean;
}

/** A group whose size must hold: the workspace pins it with equal minimum and maximum. */
export interface FixedGroup {
  groupId: string;
  axis: "width" | "height";
  px: number;
}

export interface BuiltLayout {
  dockview: SerializedDockview;
  fixed: FixedGroup[];
  /** Panels the layout places (after leaving out those this build does not have). */
  panels: string[];
}

function isGroup(node: LayoutNode): node is GroupNode {
  return "panels" in node;
}

function childrenOf(node: RowNode | ColumnNode): readonly LayoutNode[] {
  return "row" in node ? node.row : node.column;
}

function sizedOf(node: LayoutNode): Sized {
  return { weight: node.weight, px: node.px, fixed: node.fixed };
}

/**
 * Leaves out the panels that `has` does not know (a panel another milestone brings), then the groups and the
 * splits that become empty; a split left with one part is replaced by that part, which keeps the split's size.
 */
export function prune(node: LayoutNode, has: (panelId: string) => boolean): LayoutNode | null {
  if (isGroup(node)) {
    const panels = node.panels.filter(has);
    return panels.length > 0 ? { ...sizedOf(node), panels } : null;
  }
  const kept = childrenOf(node)
    .map((child) => prune(child, has))
    .filter((child): child is LayoutNode => child !== null);
  if (kept.length === 0) return null;
  if (kept.length === 1) return { ...kept[0], ...sizedOf(node) };
  return "row" in node ? { ...sizedOf(node), row: kept } : { ...sizedOf(node), column: kept };
}

/** Sizes of the parts of a split along its direction: pixels first, the rest shared by weight. */
export function splitSizes(children: readonly LayoutNode[], total: number, gap: number): number[] {
  const free = Math.max(0, total - gap * (children.length - 1));
  const pinned = children.reduce((sum, child) => sum + (child.px ?? 0), 0);
  const weights = children.reduce((sum, child) => sum + (child.px === undefined ? (child.weight ?? 1) : 0), 0);
  const rest = Math.max(0, free - pinned);
  const sizes = children.map((child) => (child.px !== undefined ? child.px : weights > 0 ? (rest * (child.weight ?? 1)) / weights : 0));
  // Rounded so that the parts add up to the space exactly.
  const rounded = sizes.map(Math.floor);
  let left = Math.round(free) - rounded.reduce((sum, size) => sum + size, 0);
  for (let i = rounded.length - 1; i >= 0 && left > 0; i--) {
    if (children[i].px === undefined) {
      rounded[i] += left;
      left = 0;
    }
  }
  return rounded;
}

interface SerialNode {
  type: "leaf" | "branch";
  data: unknown;
  size: number;
}

/** The serialised state of the workspace for a layout, at a given size of the workspace. */
export function buildLayout(spec: LayoutSpec, width: number, height: number, has: (panelId: string) => boolean, gap = 1): BuiltLayout {
  const root = prune(spec.root, has);
  const panels: Record<string, { id: string; contentComponent: string }> = {};
  const fixed: FixedGroup[] = [];
  const placed: string[] = [];
  let groups = 0;
  let firstGroup: string | null = null;

  /** A node laid out along `axis` (the direction of its parent) with `size` there and `cross` across. */
  const serialise = (node: LayoutNode, size: number, cross: number, axis: "width" | "height"): SerialNode => {
    if (isGroup(node)) {
      const id = `g${++groups}-${node.panels[0]}`;
      firstGroup ??= id;
      for (const panelId of node.panels) {
        panels[panelId] = { id: panelId, contentComponent: panelId };
        placed.push(panelId);
      }
      if (node.fixed && node.px !== undefined) fixed.push({ groupId: id, axis, px: node.px });
      return {
        type: "leaf",
        data: { views: [...node.panels], activeView: node.panels[0], id, hideHeader: node.panels.length === 1 },
        size,
      };
    }
    const children = childrenOf(node);
    // A row lays its parts out across the width; a column down the height.
    const along = "row" in node ? "width" : "height";
    const length = along === axis ? size : cross;
    const breadth = along === axis ? cross : size;
    const sizes = splitSizes(children, length, gap);
    return {
      type: "branch",
      data: children.map((child, i) => serialise(child, sizes[i], breadth, along)),
      size: along === axis ? cross : size,
    };
  };

  if (!root) {
    return { dockview: { grid: { root: { type: "branch", data: [], size: width }, width, height, orientation: "VERTICAL" }, panels: {} } as unknown as SerializedDockview, fixed, panels: [] };
  }
  const vertical = isGroup(root) || "column" in root;
  // The root branch is laid out along its own direction; its size is the cross dimension.
  const top = isGroup(root)
    ? { type: "branch" as const, data: [serialise(root, height, width, "height")], size: width }
    : serialise(root, vertical ? width : height, vertical ? height : width, vertical ? "width" : "height");
  const dockview = {
    grid: { root: { ...top, size: vertical ? width : height }, width, height, orientation: vertical ? "VERTICAL" : "HORIZONTAL" },
    panels,
    ...(firstGroup ? { activeGroup: firstGroup } : {}),
  };
  return { dockview: dockview as unknown as SerializedDockview, fixed, panels: placed };
}

export interface LayoutEntry {
  spec: LayoutSpec;
  /** Dictionary key of its name in the layout picker. */
  label: MessageKey;
}

export const MARKET_LAYOUT_IDS = ["terminal-denso", "libro-protagonista", "linea-de-tiempo"] as const;
export type MarketLayoutId = (typeof MARKET_LAYOUT_IDS)[number];
export const DEFAULT_MARKET_LAYOUT: MarketLayoutId = "linea-de-tiempo";

export function isMarketLayoutId(value: unknown): value is MarketLayoutId {
  return typeof value === "string" && (MARKET_LAYOUT_IDS as readonly string[]).includes(value);
}

export { MARKET_LAYOUTS } from "./market";

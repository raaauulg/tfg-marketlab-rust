// Text overflow checker: every piece of text on the page must fit. `shot.mjs` runs it on every capture.
//
//   import { auditOverflow, formatOverflow } from "./overflow.mjs";
//   const warnings = await auditOverflow(page, { allow });   // [] when everything fits
//
// The logic follows the checker the approved design was drawn with,
// with the selector of every element and its measurements in the report. What counts as a warning (always on
// visible text nodes; what an ancestor hides completely, like the rows of a list beyond its end, does not count):
//   clipped   the text shows only in part through an ancestor that clips (overflow other than visible), or the
//             element itself clips and its content is larger (scrollWidth > clientWidth + 1, or in height), or
//             it has an ellipsis that is in effect. What a scrolling container (overflow auto or scroll) hides
//             can be scrolled into view and does not count, but inside one every row (tr, li, role=row,
//             data-row) and every block of text must fit in the height the container shows below what sticks to
//             its top (a sticky table header): one taller than that can never be read whole.
//   wrapped   the text takes more than one line in an element that is not meant for several. Several lines are
//             fine inside p, li, dd, dt, figcaption, blockquote, with text-wrap pretty or balance, or under an
//             ancestor with the attribute data-multiline.
//   word      a line break falls inside a word (a letter or a digit on both sides).
//   overlap   two text boxes overlap (more than 1 px across and 2 px down) and the one on top (the page says which,
//             at the middle of the overlap) does not sit on an opaque positioned layer that covers the other (a
//             popover, a dialog, a tooltip). A floating notice (data-cover, the notice of an alert) covers nothing
//             on purpose: it must find a place without text below it, and never over the header of a panel.
//   outside   the text leaves the viewport (to the left, the right or below).
//   hscroll   the page, or a container without the attribute data-scrolls, scrolls horizontally.
//   header-wrap  the header of a panel takes two lines (its items wrapped onto a second row because they did not
//             fit even after the parts marked data-collapse gave way): every header must fit on one line.
// Text painted on canvases takes part in the overlap check when the page registers it (`window.__mlCanvasLabels`,
// on with `?labels=1`; see src/panels/shared/canvasLabels.ts). A canvas label covered by text of the page (a
// legend over the plot) is a warning; only a popover, a dialog or a tooltip may cover it, and among canvas labels
// only one registered with `cover` (painted on its own opaque plate, as the cursor flags). A canvas label must stay
// in its canvas, or in the part of it it was registered for (the plot area, for the labels of the marks).
// An element with data-overflow-ok="reason" (or inside one) is left out; so is whatever matches an entry of the
// allow list. The report counts these exemptions and their reasons.

/**
 * The explicit allow list: cases that are justified, with the reason. `selector` is matched with `closest`, so
 * an entry covers the element and everything inside it; `kind` limits the entry to one kind of warning.
 * @type {Array<{ selector: string, kind?: string, text?: string, reason: string }>}
 */
export const ALLOW = [
  {
    selector: ".dv-live-region",
    reason: "the announcements of the dock for screen readers live in a visually hidden box of 1 px",
  },
  {
    selector: ".dv-tabs-container",
    kind: "clipped",
    reason: "tabs that do not fit in the strip of a group are listed in its overflow menu",
  },
  {
    // The same hidden tabs, when the strip ends at the right edge of the window: they sit past it.
    selector: ".dv-tabs-container",
    kind: "outside",
    reason: "tabs that do not fit in the strip of a group are listed in its overflow menu",
  },
  {
    selector: ".dv-tabs-and-actions-container",
    kind: "hscroll",
    reason: "the tab strip of a group of panels scrolls by design when its tabs do not fit",
  },
];

export const KINDS = ["clipped", "wrapped", "word", "overlap", "outside", "hscroll", "header-wrap"];

/** Runs inside the page. Returns the warnings, each with its kind, selector, text and measurements. */
function audit({ width: VW, height: VH, allow }) {
  const warnings = [];
  const exempt = {};
  const SKIP = new Set(["SCRIPT", "STYLE", "HEAD", "TITLE", "LINK", "META", "NOSCRIPT", "TEMPLATE"]);
  const r0 = (x) => Math.round(x);
  const short = (s) => s.replace(/\s+/g, " ").trim().slice(0, 70);
  const selectorOf = (el) => {
    const parts = [];
    for (let p = el; p && p !== document.body && parts.length < 4; p = p.parentElement) {
      if (p.dataset?.testid) {
        parts.unshift(`[data-testid="${p.dataset.testid}"]`);
        break;
      }
      const classes = [...p.classList].filter((c) => !/^(dv-|dockview-)/.test(c) || parts.length === 0).slice(0, 2);
      parts.unshift(p.tagName.toLowerCase() + (p.id ? `#${p.id}` : "") + classes.map((c) => `.${c}`).join(""));
    }
    return parts.join(" > ");
  };
  const allowed = (el, kind, text) => {
    const marked = el.closest("[data-overflow-ok]");
    if (marked) return marked.getAttribute("data-overflow-ok") || "no reason given";
    for (const entry of allow) {
      if (entry.kind && entry.kind !== kind) continue;
      if (entry.text && !text.includes(entry.text)) continue;
      if (el.closest(entry.selector)) return entry.reason;
    }
    return null;
  };
  const push = (kind, el, text, detail) => {
    const why = allowed(el, kind, text);
    if (why) {
      exempt[why] = (exempt[why] || 0) + 1;
      return;
    }
    warnings.push({ kind, selector: selectorOf(el), text, detail });
  };
  const alpha = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return c === "transparent" ? 0 : 1;
    const p = m[1].split(/[ ,/]+/).filter(Boolean);
    return p.length > 3 ? parseFloat(p[3]) : 1;
  };
  const opaque = (el) => {
    const s = getComputedStyle(el);
    return alpha(s.backgroundColor) > 0.5 || s.backgroundImage !== "none";
  };
  const clips = (s) => s.overflowX !== "visible" || s.overflowY !== "visible";
  // A scrolling container whose content is taller than it by at most this many px «only just» overflows.
  const NEAR_FIT = 64;
  // A box cut at the foot of a scrolling container that only just overflows reads as a whole panel with its last
  // line cut, not as something that scrolls. A box hidden there under what sticks to the foot is not cut. Says
  // how, or null.
  const cutAtFoot = (el, box, scroller) => {
    const over = scroller.scrollHeight - scroller.clientHeight;
    if (over <= 1 || over > NEAR_FIT) return null;
    const sr = scroller.getBoundingClientRect();
    const foot = sr.top + scroller.clientTop + scroller.clientHeight;
    if (!(box.top < foot - 1 && box.bottom > foot + 1)) return null;
    const x = (Math.max(box.left, sr.left) + Math.min(box.right, sr.right)) / 2;
    const shown = document.elementFromPoint(x, (Math.max(box.top, sr.top) + foot) / 2);
    if (shown && shown !== el && !el.contains(shown) && !shown.contains(el)) return null;
    return `cut at the foot of ${selectorOf(scroller)}, which overflows by ${r0(over)} px only (${r0(box.top)}–${r0(box.bottom)}, foot at ${r0(foot)})`;
  };
  const scrolls = (s) => /auto|scroll/.test(s.overflowX) || /auto|scroll/.test(s.overflowY);
  const clipAncestors = (el) => {
    const o = [];
    for (let p = el.parentElement; p; p = p.parentElement) if (clips(getComputedStyle(p))) o.push(p);
    return o;
  };
  const multilineOk = (el) => {
    if (el.closest("p,li,dd,dt,figcaption,blockquote,[data-multiline]")) return true;
    const s = getComputedStyle(el);
    return /pretty|balance/.test(s.textWrapStyle || s.textWrap || "");
  };
  // How much wider the text of an element is than its content box, in px (an ellipsis may hide a single pixel,
  // which the integer scrollWidth does not show).
  const textOverWidth = (el, cs) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect().width;
    const box = el.getBoundingClientRect().width;
    const edges = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((sum, key) => sum + (parseFloat(cs[key]) || 0), 0);
    return Math.max(0, text - (box - edges));
  };
  const lineCount = (rects) => {
    const tops = [];
    for (const q of rects) if (!tops.some((t) => Math.abs(t - q.top) < 3)) tops.push(q.top);
    return tops.length;
  };
  const at = (bb) => `at ${r0(bb.left)},${r0(bb.top)} ${r0(bb.width)}×${r0(bb.height)}`;

  // Horizontal scrolling.
  const root = document.documentElement;
  if (root.scrollWidth > window.innerWidth + 1) {
    warnings.push({ kind: "hscroll", selector: "html", text: "", detail: `page width ${root.scrollWidth} > ${window.innerWidth}` });
  }
  for (const el of document.body.querySelectorAll("*")) {
    const s = getComputedStyle(el);
    if (/auto|scroll/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 1 && !el.closest("[data-scrolls]")) {
      push("hscroll", el, "", `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth} ${at(el.getBoundingClientRect())}`);
    }
  }

  // Headers of panels on more than one line.
  for (const header of document.querySelectorAll(".ml-panel__header")) {
    const box = header.getBoundingClientRect();
    if (box.width === 0 || box.height === 0 || getComputedStyle(header).visibility === "hidden") continue;
    const tops = [];
    for (const child of header.children) {
      const c = child.getBoundingClientRect();
      if (c.width === 0 || c.height === 0) continue;
      const mid = c.top + c.height / 2;
      if (!tops.some((t) => Math.abs(t - mid) < c.height / 2)) tops.push(mid);
    }
    if (header.hasAttribute("data-wrap") || tops.length > 1) {
      const title = header.querySelector(".ml-panel__title")?.textContent?.trim() ?? "";
      push("header-wrap", header, title, `${Math.max(tops.length, 2)} rows ${at(box)}`);
    }
  }

  // The height a scrolling container shows, below what sticks to its top.
  const shownCache = new Map();
  const shownHeight = (scroller) => {
    let shown = shownCache.get(scroller);
    if (shown !== undefined) return shown;
    let sticky = 0;
    for (const el of scroller.querySelectorAll("thead, th, [data-sticky]")) {
      const es = getComputedStyle(el);
      if (es.position !== "sticky" || es.top === "auto") continue;
      sticky = Math.max(sticky, el.getBoundingClientRect().height);
    }
    shown = scroller.clientHeight - Math.min(sticky, scroller.clientHeight);
    shownCache.set(scroller, shown);
    return shown;
  };
  const scrollerOf = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(p).overflowY) && p.clientHeight > 0) return p;
    }
    return null;
  };
  // A floating notice over the header of a panel, even where the header has no text.
  for (const notice of document.querySelectorAll("[data-cover]")) {
    if (notice.checkVisibility && !notice.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const nb = notice.getBoundingClientRect();
    if (nb.width === 0 || nb.height === 0) continue;
    for (const header of document.querySelectorAll(".ml-panel__header")) {
      const hb = header.getBoundingClientRect();
      if (hb.width === 0 || hb.height === 0) continue;
      const ox = Math.min(nb.right, hb.right) - Math.max(nb.left, hb.left);
      const oy = Math.min(nb.bottom, hb.bottom) - Math.max(nb.top, hb.top);
      if (ox > 1 && oy > 1) {
        const title = header.querySelector(".ml-panel__title")?.textContent?.trim() ?? "";
        push("overlap", notice, short(notice.textContent ?? ""), `covers the header of «${title}» (${r0(ox)}×${r0(oy)} at ${r0(Math.max(nb.left, hb.left))},${r0(Math.max(nb.top, hb.top))})`);
      }
    }
  }

  // Rows taller than the height their scrolling container shows.
  for (const row of document.body.querySelectorAll("tr, li, [role=row], [data-row]")) {
    if (row.closest("thead")) continue;
    const scroller = scrollerOf(row);
    if (!scroller) continue;
    if (row.checkVisibility && !row.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const rb = row.getBoundingClientRect();
    if (rb.width === 0 || rb.height === 0) continue;
    const shown = shownHeight(scroller);
    if (rb.height > shown + 1) {
      push("clipped", row, short(row.textContent ?? ""), `a row ${r0(rb.height)} px tall in ${selectorOf(scroller)}, which shows ${r0(shown)} px below what sticks to its top`);
    }
    const cut = cutAtFoot(row, rb, scroller);
    if (cut) push("clipped", row, short(row.textContent ?? ""), `a row ${cut}`);
  }

  const leaves = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent;
    if (!text || !text.trim()) continue;
    const el = node.parentElement;
    if (!el || SKIP.has(el.tagName) || el.closest("svg")) continue;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((q) => q.width > 0.5 && q.height > 0.5);
    if (!rects.length) continue;
    const bb = range.getBoundingClientRect();
    const t = short(text);
    // What is left visible after the clipping of the ancestors.
    let vl = bb.left;
    let vr = bb.right;
    let vt = bb.top;
    let vb = bb.bottom;
    const ancestors = clipAncestors(el);
    for (const p of ancestors) {
      const pr = p.getBoundingClientRect();
      vl = Math.max(vl, pr.left);
      vr = Math.min(vr, pr.right);
      vt = Math.max(vt, pr.top);
      vb = Math.min(vb, pr.bottom);
    }
    if (vr - vl < 1 || vb - vt < 1) continue; // hidden completely: not seen, not counted
    // Clipped by an ancestor.
    for (const p of ancestors) {
      const ps = getComputedStyle(p);
      if (scrolls(ps)) break;
      const pr = p.getBoundingClientRect();
      const dx = Math.max(pr.left - bb.left, bb.right - pr.right);
      const dy = Math.max(pr.top - bb.top, bb.bottom - pr.bottom);
      if (dx > 1 || dy > 2) {
        push("clipped", el, t, `by ${selectorOf(p)}: text ${at(bb)}, box ${at(pr)}, dx ${r0(dx)} dy ${r0(dy)}`);
        break;
      }
    }
    // A block of text taller than what its scrolling container shows.
    const scroller = ancestors.find((p) => scrolls(getComputedStyle(p)));
    if (scroller && bb.height > shownHeight(scroller) + 1) {
      push("clipped", el, t, `text ${r0(bb.height)} px tall in ${selectorOf(scroller)}, which shows ${r0(shownHeight(scroller))} px`);
    }
    if (scroller) {
      const cut = cutAtFoot(el, bb, scroller);
      if (cut) push("clipped", el, t, `text ${cut}`);
    }
    // Clipped by the element itself.
    const cs = getComputedStyle(el);
    const overText = cs.textOverflow === "ellipsis" ? textOverWidth(el, cs) : 0;
    if (cs.textOverflow === "ellipsis" && (el.scrollWidth > el.clientWidth + 1 || overText > 0.5)) {
      push("clipped", el, t, `ellipsis: scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}, text ${overText.toFixed(1)} px wider than its box`);
    } else if (clips(cs) && !scrolls(cs)) {
      if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== "visible") push("clipped", el, t, `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}`);
      else if (el.scrollHeight > el.clientHeight + 1 && cs.overflowY !== "visible") push("clipped", el, t, `scrollHeight ${el.scrollHeight} > clientHeight ${el.clientHeight}`);
    }
    // Lines.
    const lines = lineCount(rects);
    if (lines > 1) {
      if (!multilineOk(el)) push("wrapped", el, t, `${lines} lines ${at(bb)}`);
      if (text.length <= 800) {
        let prevTop = null;
        let prevCh = "";
        for (let i = 0; i < text.length; i++) {
          const ch = text[i];
          if (/\s/.test(ch)) {
            prevCh = ch;
            continue;
          }
          const cr = document.createRange();
          cr.setStart(node, i);
          cr.setEnd(node, i + 1);
          const q = cr.getClientRects()[0];
          if (!q) continue;
          if (prevTop !== null && Math.abs(q.top - prevTop) >= 3 && /[\p{L}\p{N}]/u.test(prevCh) && /[\p{L}\p{N}]/u.test(ch)) {
            push("word", el, short(text.slice(Math.max(0, i - 12), i + 12)), `break inside a word ${at(bb)}`);
            break;
          }
          prevTop = q.top;
          prevCh = ch;
        }
      }
    }
    // Outside the viewport.
    if (bb.right > VW + 0.5 || bb.left < -0.5 || bb.bottom > VH + 0.5) push("outside", el, t, `${at(bb)} in a viewport of ${VW}×${VH}`);
    leaves.push({
      el,
      t,
      rects: rects
        .map((q) => ({ l: Math.max(q.left, vl), r: Math.min(q.right, vr), tp: Math.max(q.top, vt), b: Math.min(q.bottom, vb) }))
        .filter((q) => q.r - q.l > 0.5 && q.b - q.tp > 0.5),
    });
  }

  // Text painted on canvases.
  const painted = typeof window.__mlCanvasLabels === "function" ? window.__mlCanvasLabels() : [];
  for (const label of painted) {
    const el = (label.panel && document.querySelector(`[data-testid="${label.panel}"]`)) || document.body;
    const c = label.clip;
    if (c && (label.left < c.left - 1 || label.top < c.top - 1 || label.left + label.width > c.right + 1 || label.top + label.height > c.bottom + 1)) {
      push("clipped", el, `${label.text} [canvas ${label.source}]`, `text at ${Math.round(label.left)},${Math.round(label.top)} ${Math.round(label.width)}×${Math.round(label.height)} leaves its canvas ${Math.round(c.left)},${Math.round(c.top)}–${Math.round(c.right)},${Math.round(c.bottom)}`);
    }
    const r = { l: Math.max(0, label.left), r: Math.min(VW, label.left + label.width), tp: Math.max(0, label.top), b: Math.min(VH, label.top + label.height) };
    if (r.r - r.l <= 0.5 || r.b - r.tp <= 0.5) continue;
    leaves.push({ el, t: `${label.text} [canvas ${label.source}]`, canvas: true, cover: Boolean(label.cover), rects: [r] });
  }

  // A floating notice covers no text with its box, its own text or not (that of the page or of a canvas).
  for (const notice of document.querySelectorAll("[data-cover]")) {
    if (notice.checkVisibility && !notice.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const nb = notice.getBoundingClientRect();
    if (nb.width === 0 || nb.height === 0) continue;
    for (const leaf of leaves) {
      if (!leaf.canvas && notice.contains(leaf.el)) continue;
      const q = leaf.rects.find((r) => Math.min(r.r, nb.right) - Math.max(r.l, nb.left) > 1 && Math.min(r.b, nb.bottom) - Math.max(r.tp, nb.top) > 2);
      if (q) push("overlap", notice, `${short(notice.textContent ?? "")} ~ ${leaf.t}`, `the notice ${at(nb)} covers text at ${r0(q.l)},${r0(q.tp)} of ${selectorOf(leaf.el)}`);
    }
  }

  // An opaque positioned layer between one text and another (a popover, a dialog): the one below is covered on
  // purpose. Over a canvas label only a popover, a dialog or a tooltip counts. A floating notice (data-cover)
  // never covers on purpose.
  const COVER = "[data-radix-popper-content-wrapper],[role=dialog],[role=tooltip],[role=menu],[role=listbox]";
  const plateOver = (a, b) => {
    // A canvas label painted on its own opaque plate (the flag of the cursor on an axis) hides what is below it.
    if (a.canvas && a.cover && b.canvas) return true;
    if (b.canvas) return Boolean(a.el.closest?.(COVER));
    if (a.canvas) return false;
    if (a.el.closest("[data-cover]")) return false;
    for (let p = a.el; p && p !== document.body; p = p.parentElement) {
      if (p.contains(b.el)) return false;
      const s = getComputedStyle(p);
      if (opaque(p) && (s.position !== "static" || Number(s.zIndex) > 0)) return true;
    }
    return false;
  };
  // Which of two elements of text the page paints on top at a point: the first, from the top, of the elements
  // there that hold one and not the other (itself or an ancestor, since a text without pointer events is not
  // listed). Null when the page does not tell.
  const onTop = (a, b, x, y) => {
    for (const e of document.elementsFromPoint(x, y)) {
      const holdsA = e === a || e.contains(a);
      const holdsB = e === b || e.contains(b);
      if (holdsA && !holdsB) return a;
      if (holdsB && !holdsA) return b;
    }
    return null;
  };
  for (let i = 0; i < leaves.length; i++) {
    for (let j = i + 1; j < leaves.length; j++) {
      const A = leaves[i];
      const B = leaves[j];
      let hit = null;
      for (const qa of A.rects) {
        for (const qb of B.rects) {
          const ox = Math.min(qa.r, qb.r) - Math.max(qa.l, qb.l);
          const oy = Math.min(qa.b, qb.b) - Math.max(qa.tp, qb.tp);
          if (ox > 1 && oy > 2) {
            hit = { ox, oy, x: Math.max(qa.l, qb.l), y: Math.max(qa.tp, qb.tp) };
            break;
          }
        }
        if (hit) break;
      }
      if (!hit) continue;
      const top = A.canvas || B.canvas ? null : onTop(A.el, B.el, hit.x + hit.ox / 2, hit.y + hit.oy / 2);
      const covered = top === A.el ? plateOver(A, B) : top === B.el ? plateOver(B, A) : plateOver(A, B) || plateOver(B, A);
      if (covered) continue;
      push("overlap", A.el, `${A.t} ~ ${B.t}`, `${r0(hit.ox)}×${r0(hit.oy)} at ${r0(hit.x)},${r0(hit.y)} with ${selectorOf(B.el)}`);
    }
  }
  return { warnings, exempt };
}

/**
 * Audits the page as it stands. `allow` replaces the default allow list (`ALLOW`); entries are
 * `{ selector, kind?, text?, reason }`.
 */
export async function auditOverflow(page, { allow = ALLOW } = {}) {
  const viewport = page.viewportSize() ?? (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
  return page.evaluate(audit, { width: viewport.width, height: viewport.height, allow });
}

/** A readable report: one block per kind, one line per warning (selector, text, measurements). */
export function formatOverflow({ warnings, exempt }, label = "") {
  const lines = [`${warnings.length === 0 ? "OK     " : "WARNING"} ${label}: ${warnings.length} overflow warning(s)`];
  const reasons = Object.entries(exempt);
  if (reasons.length) lines.push(`  exempt: ${reasons.map(([why, n]) => `${n} (${why})`).join("; ")}`);
  for (const kind of KINDS) {
    const of = warnings.filter((w) => w.kind === kind);
    if (!of.length) continue;
    lines.push(`  ${kind} (${of.length})`);
    for (const w of of.slice(0, 40)) lines.push(`    ${w.selector}${w.text ? ` «${w.text}»` : ""} — ${w.detail}`);
    if (of.length > 40) lines.push(`    … and ${of.length - 40} more`);
  }
  return lines.join("\n");
}

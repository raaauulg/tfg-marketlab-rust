// Letters with a combining circumflex (θ̂, the formal calibration) drawn so that the mark sits on its letter: the
// interface typeface has no anchor for the combining mark on Greek letters, so the circumflex lands behind the θ and
// over the next character. The letter is kept as text and the mark is drawn above it; the reading of the whole
// sequence stays available to assistive technology.

import type { ReactNode } from "react";

const MARKED = /(\p{L}̂)/u;

/** A text with each letter + U+0302 replaced by the letter with its circumflex drawn on top. */
export function typeset(text: string): ReactNode {
  const parts = text.split(MARKED);
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <span key={i} className="ml-res-hat" role="img" aria-label={part}>
        <span aria-hidden="true">{part.slice(0, -1)}</span>
      </span>
    ) : (
      part
    ),
  );
}

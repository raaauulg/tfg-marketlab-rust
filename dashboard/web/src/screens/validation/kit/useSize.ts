// The size of a chart's box, so that the charts draw in CSS pixels (their text keeps its size whatever the width).

import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface Size {
  width: number;
  height: number;
}

/** The width and height of an element's box (the fallback until it is measured). */
export function useSize<T extends HTMLElement>(fallback: Size): [RefObject<T | null>, Size] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = (): void => {
      const width = Math.floor(el.clientWidth);
      const height = Math.floor(el.clientHeight);
      if (width > 0) setSize((old) => (old.width === width && old.height === height ? old : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

export function useWidth<T extends HTMLElement>(fallback = 600): [RefObject<T | null>, number] {
  const [ref, size] = useSize<T>({ width: fallback, height: 0 });
  return [ref, size.width];
}

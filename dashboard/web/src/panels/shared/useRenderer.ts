import { useEffect, useRef, useState, type RefObject } from "react";
import { scheduler } from "../../core/render/scheduler";
import { onThemeChange } from "../../ui";
import type { PanelRenderer } from "./renderer";

/**
 * Creates a renderer inside a container element, keeps it sized and registered in the animation loop, and
 * disposes of it when the panel goes away or `deps` change.
 */
export function useRenderer<R extends PanelRenderer>(
  create: (container: HTMLDivElement) => R,
  deps: readonly unknown[],
): { containerRef: RefObject<HTMLDivElement | null>; renderer: R | null } {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [renderer, setRenderer] = useState<R | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const instance = create(container);
    const fit = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) instance.resize(rect.width, rect.height, window.devicePixelRatio || 1);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(container);
    fit();
    const unregister = scheduler.add(instance);
    const stopTheme = onThemeChange((theme) => instance.setTheme?.(theme));
    setRenderer(instance);
    return () => {
      stopTheme();
      unregister();
      observer.disconnect();
      instance.dispose();
      setRenderer(null);
    };
    // The factory closes over values listed in `deps` by the caller.
  }, deps);

  return { containerRef, renderer };
}

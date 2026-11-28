"use client";

import { useEffect, useState } from "react";

/**
 * True when the viewport is at/below `breakpoint` px. Used to switch inline
 * style objects (which CSS media queries can't override) to a stacked, phone-
 * friendly layout. SSR-safe: starts false, corrects on mount.
 */
export function useIsMobile(breakpoint = 640): boolean {
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${breakpoint}px)`);
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [breakpoint]);

  return isMobile;
}

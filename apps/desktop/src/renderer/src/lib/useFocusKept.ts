import { useEffect, type RefObject } from "react";

/**
 * When a step ends, the button that held focus can go with it, and focus falls
 * to the page behind the dialog. This puts it on the dialog instead. Focus that
 * is still somewhere stays there.
 */
export function useFocusKept(surfaceRef: RefObject<HTMLElement | null>, step: unknown): void {
  useEffect(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) surfaceRef.current?.focus({ preventScroll: true });
  }, [surfaceRef, step]);
}

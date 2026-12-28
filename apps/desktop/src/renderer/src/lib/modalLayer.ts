import { useLayoutEffect, useRef, type RefObject } from "react";
import { coveringSurfaces, registerModal } from "./openModals";
import { dismissPopups } from "./useDismissable";
import { dismissHoverTooltips } from "./useViewportTooltip";

/** The element that carries a surface's z-index: its scrim, when it has one. */
const PAINTED = ".overlay-backdrop, .image-lightbox, .onboarding-wizard-overlay";
const painted = (surface: HTMLElement): HTMLElement =>
  surface.closest<HTMLElement>(PAINTED) ?? surface;
const zOf = (surface: HTMLElement): number =>
  Number.parseInt(getComputedStyle(painted(surface)).zIndex, 10) || 0;

/**
 * Registers an open modal surface. `useModal` calls this; a surface with its
 * own keyboard handling calls it directly. Every `aria-modal="true"` needs one
 * or the other (`modalLayer.inventory.test.ts`).
 *
 * `covers: false` is for a click-away popover that is modal to the keyboard
 * but has no scrim. Commands stand down for it, but it keeps its own stacking
 * and leaves the popup it may be anchored in alone.
 */
export function useModalLayer(
  surfaceRef: RefObject<HTMLElement | null>,
  { open = true, covers = true }: { open?: boolean; covers?: boolean } = {}
): void {
  /** The z-index this surface was raised to, or null where the CSS will do. */
  const raisedTo = useRef<string | null>(null);

  // Layout phase: the surface must never paint once in the wrong place.
  useLayoutEffect(() => {
    if (!open) return;
    const surface = surfaceRef.current;
    if (covers && surface !== null) {
      // One mounted inside another is above it already.
      const below = coveringSurfaces().filter((other) => !other.contains(surface));
      const under = Math.max(...below.map(zOf));
      if (below.length > 0 && zOf(surface) <= under) {
        raisedTo.current = String(under + 1);
        painted(surface).style.zIndex = raisedTo.current;
      }
      // Menus, pinned cards and hover cards float above every dialog so they
      // can open from one. Left up, one that was already open would cover this.
      dismissPopups(surface);
      dismissHoverTooltips(surface);
      closeNativePopovers(surface);
    }
    const unregister = registerModal({ surfaceRef, covers });
    return () => {
      if (raisedTo.current !== null && surface !== null) {
        painted(surface).style.removeProperty("z-index");
      }
      raisedTo.current = null;
      unregister();
    };
  }, [covers, open, surfaceRef]);

  // One open dialog can swap its element: a queued choice after a confirm, SSH
  // recovery in place of Reset. The new one takes the same place.
  useLayoutEffect(() => {
    if (raisedTo.current === null || surfaceRef.current === null) return;
    painted(surfaceRef.current).style.zIndex = raisedTo.current;
  });
}

/** The browser's top layer paints over any z-index. */
function closeNativePopovers(surface: HTMLElement): void {
  for (const popover of document.querySelectorAll<HTMLElement>("[popover]")) {
    // jsdom has neither the method nor the pseudo-class.
    if (typeof popover.hidePopover !== "function" || popover.contains(surface)) continue;
    if (popover.matches(":popover-open")) popover.hidePopover();
  }
}

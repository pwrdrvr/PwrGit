/**
 * Whether the focus event being dispatched right now is the one Chromium
 * hands back as the window becomes active.
 *
 * When a window is activated, Chromium fires `focus` on the window and then,
 * in the same task, `focus` and `focusin` again on whatever element held
 * focus when the window was deactivated (FocusController's
 * DispatchEventsOnWindowAndFocusedElement). That is the page waking up, not
 * the user moving focus. A card or popover opened from it appears on a
 * trigger that neither the pointer nor the keyboard just reached, and any
 * work its `show` does on the way (a forge refresh, a timer armed for later)
 * runs for nobody.
 *
 * So every focus path that opens a hover card asks this first and does
 * nothing while it holds: `hoverTooltip`, `hoverIntentHandlers` and the
 * remote-activity popover, with `useViewportTooltip`'s `show` refusing as the
 * backstop. It holds only during that one `focusin`'s dispatch, so a pointer
 * event in the same moment (the click that activated the window) still opens
 * its card.
 */
let activating = false;
/** The element the window will hand focus back to, until it has. */
let restoring: EventTarget | null = null;
let watching = false;

export function isWindowActivating(): boolean {
  return activating;
}

/**
 * Start listening for activation. `useViewportTooltip` calls this on render,
 * so it is in place before any card can exist, and the listeners cost the
 * renderer's top-level bundle function nothing (it is held to a bytecode
 * budget by `check:renderer-bytecode`).
 */
export function watchWindowActivation(): void {
  // Server rendering (`renderToStaticMarkup`) has no window and no focus.
  if (watching || typeof window === "undefined") return;
  watching = true;
  // `focus` does not bubble, so a listener here hears only the window's own;
  // the Node test is the belt to that. (Under jsdom the event's target is not
  // `=== window`, so that comparison cannot be the test.)
  window.addEventListener("focus", (event) => {
    if (event.target instanceof Node) return;
    restoring = document.activeElement;
    // The hand-back happens in this task or not at all. A handler that stops
    // the `focusin` before it bubbles to the window must not leave the flag
    // set either.
    window.setTimeout(() => {
      restoring = null;
      activating = false;
    }, 0);
  });
  // The window's capture listener runs before React's root listener and its
  // bubble listener after it, so the flag spans exactly the hand-back's own
  // `onFocus` handlers.
  window.addEventListener(
    "focusin",
    (event) => {
      activating = restoring !== null && event.target === restoring;
    },
    true
  );
  window.addEventListener("focusin", () => {
    activating = false;
    restoring = null;
  });
}

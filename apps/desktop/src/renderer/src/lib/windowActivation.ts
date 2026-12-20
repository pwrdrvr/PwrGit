/**
 * Whether the current task is the one in which this window became active.
 *
 * When a window is activated, Chromium fires `focus` on the window and then,
 * in the same task, `focus` again on whatever element held focus when the
 * window was deactivated (FocusController's
 * DispatchEventsOnWindowAndFocusedElement). That second event is the page
 * waking up, not the user moving focus. A card or popover opened from it
 * appears on a trigger that neither the pointer nor the keyboard just
 * reached, and any work its `show` does on the way (a forge refresh, a timer
 * armed for later) runs for nobody.
 *
 * So every focus path that opens a hover card asks this first and does
 * nothing while it holds: `hoverTooltip`, `hoverIntentHandlers` and the
 * remote-activity popover, with `useViewportTooltip`'s `show` refusing as the
 * backstop. It clears on the next task, so a real focus after that opens its
 * card as usual.
 */
let activating = false;
let watching = false;

export function isWindowActivating(): boolean {
  return activating;
}

/**
 * Start listening for activation. `useViewportTooltip` calls this on render,
 * so it is in place before any card can exist, and the listener costs the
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
    activating = true;
    window.setTimeout(() => {
      activating = false;
    }, 0);
  });
}

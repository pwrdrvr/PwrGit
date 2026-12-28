import { useEffect, useRef, type RefObject } from "react";
import { isCoveredModal } from "./openModals";

type Layer = {
  id: symbol;
  triggerRef: RefObject<HTMLElement | null>;
  surfaceRef?: RefObject<HTMLElement | null>;
  /** Read at dismiss time so a re-rendered callback is never stale. */
  onDismiss: RefObject<() => void>;
  /** A dialog, not a menu or card: opening another dialog leaves it open. */
  modal: boolean;
};

/** Every overlay currently open, in the order they opened. */
const openOverlays: Layer[] = [];

function depth(el: HTMLElement): number {
  let n = 0;
  for (let node = el.parentElement; node !== null; node = node.parentElement) n++;
  return n;
}

/**
 * Which open overlay owns Escape.
 *
 * **The one holding focus wins**, and open order only breaks ties. Three
 * cheaper rules were tried and are each wrong:
 *
 * - *Listener order.* Every overlay listens on `window`, so `stopPropagation`
 *   has nothing to stop, and `stopImmediatePropagation` only reaches listeners
 *   registered after this one — the wrong way round for a menu opened inside an
 *   already-open dialog.
 * - *Open order alone.* React runs child effects before parent effects, so two
 *   overlays mounting in one commit register innermost-FIRST; a nested pair
 *   open on first paint would hand Escape to the outer one.
 * - *The last layer that contains focus.* Nested overlays BOTH contain it — the
 *   outer wraps the inner — so containment alone picks whichever registered
 *   last. Depth is what distinguishes them.
 *
 * Focus also survives portals, which containment and depth do not on their own:
 * `WorktreeMenu` renders into `document.body`, far from its logical parent, but
 * it is still the surface holding focus.
 */
function escapeOwner(): Layer | undefined {
  const active = document.activeElement;
  if (active !== null) {
    let best: Layer | undefined;
    let bestDepth = -1;
    for (const layer of openOverlays) {
      const surface = layer.surfaceRef?.current;
      const trigger = layer.triggerRef.current;
      // The trigger belongs to its overlay as much as the surface does. A menu
      // whose items are all disabled never takes focus off the button that
      // opened it, and that must still count as "the user is in this menu" —
      // otherwise the only surface that can be Escaped is one that managed to
      // move focus into itself.
      const holder =
        surface?.contains(active) === true
          ? surface
          : trigger?.contains(active) === true
            ? trigger
            : null;
      if (holder === null) continue;
      const d = depth(holder);
      // >= so a later-opened sibling at equal depth still wins.
      if (d >= bestDepth) {
        best = layer;
        bestDepth = d;
      }
    }
    if (best !== undefined) return best;
  }
  // Focus sits in something that is not a registered overlay. It may still be
  // an overlay — not everything that floats uses this hook (the ⌘F repo
  // switcher, for one) — so claiming the key here would close a dialog while
  // the user was dismissing the thing on top of it. Only "nowhere in
  // particular" falls through to the newest overlay, which is what lets Escape
  // keep working after some other surface closed and dropped focus to <body>.
  const nowhere =
    active === null || active === document.body || !active.isConnected;
  if (!nowhere) return undefined;
  const newest = openOverlays[openOverlays.length - 1];
  // A dialog that answers its own keys (DialogHost's confirm) may be on top of
  // it, and that is the one being dismissed.
  return newest?.modal === true && isCoveredModal(newest.surfaceRef?.current ?? null)
    ? undefined
    : newest;
}

/**
 * Close every open menu and pinned card, newest first. A dialog does this as it
 * opens: they paint above dialogs, so one left up would cover it. One that
 * holds `opening` stays, or the dialog would go with it.
 */
export function dismissPopups(opening: HTMLElement | null = null): void {
  for (const layer of openOverlays.filter((l) => !l.modal).reverse()) {
    if (opening !== null && layer.surfaceRef?.current?.contains(opening) === true) continue;
    restoreFocus(layer.triggerRef, layer.surfaceRef);
    layer.onDismiss.current();
  }
}

/**
 * One listener for every overlay, rather than one per hook instance.
 *
 * Per-instance listeners cannot work here: they all fire for the same keypress,
 * and dismissing the owner moves focus, so a listener running afterwards
 * recomputes a *different* owner and dismisses that too — one Escape closing a
 * menu and the dialog behind it. Resolving the owner once per event is the
 * whole point.
 */
function onGlobalKeyDown(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  // Someone already spent this keystroke. `useViewportTooltip`'s hover cards —
  // the remote-activity popover, the SHA chips — claim Escape while they are
  // showing, and both listen on `window`, so without this a card open over a
  // menu meant one press dismissed both. features/diff/AGENTS.md states the
  // rule for the pane underneath; it applies just as much between overlays.
  if (e.defaultPrevented) return;
  const owner = escapeOwner();
  if (owner === undefined) return;
  e.preventDefault();
  restoreFocus(owner.triggerRef, owner.surfaceRef);
  owner.onDismiss.current();
}

/**
 * Capture phase, deliberately.
 *
 * `useViewportTooltip`'s hover cards also claim Escape, from a bubble-phase
 * `window` listener, and both sides defer to `defaultPrevented`. Two bubble
 * listeners would settle it by registration order — and this one is removed
 * and re-added every time the overlay stack empties and refills, so its place
 * in that list moves during a session. The same gesture would close the menu
 * sometimes and hide the card other times.
 *
 * Capture runs before every bubble listener regardless of when it was added, so
 * a click-opened overlay wins deterministically. That is the right way round:
 * a menu or dialog is something the user opened on purpose, while a hover card
 * appeared because their pointer came to rest. And it does not steal the case
 * that belongs to the card — when focus is inside one, `escapeOwner` finds no
 * registered surface holding it and claims nothing, leaving the card's own
 * handler to run.
 */
function register(layer: Layer): void {
  if (openOverlays.length === 0) {
    window.addEventListener("keydown", onGlobalKeyDown, true);
  }
  openOverlays.push(layer);
}

function unregister(layer: Layer): void {
  const at = openOverlays.indexOf(layer);
  if (at !== -1) openOverlays.splice(at, 1);
  if (openOverlays.length === 0) {
    window.removeEventListener("keydown", onGlobalKeyDown, true);
  }
}

/**
 * Escape-dismisses an open overlay and hands focus back to the control that
 * opened it.
 *
 * Every click-opened surface in the app owes this (WCAG 2.1 SC 2.1.1: anything
 * operable by pointer must be operable by keyboard), and before this hook each
 * one either hand-rolled it or silently skipped it — `.branch-pop` and the
 * sidebar options menu could not be closed from the keyboard at all.
 * `useViewportTooltip` is the hover-opened equivalent and predates this; the
 * focus rule below is deliberately the same one it already applies.
 *
 * **Focus is returned only when it was inside the overlay** (or still on the
 * trigger). An overlay can be dismissed while the user is typing somewhere
 * else entirely — a background refresh closing it, say — and yanking the caret
 * out of their text field would be worse than the problem this fixes.
 */
export function useDismissable({
  open,
  onDismiss,
  triggerRef,
  surfaceRef,
  modal = false
}: {
  open: boolean;
  onDismiss: () => void;
  /** The control that opened the overlay; focus returns here. */
  triggerRef: RefObject<HTMLElement | null>;
  /** The overlay itself. Focus is only restored if it currently sits inside. */
  surfaceRef?: RefObject<HTMLElement | null>;
  /** Set by `useModal`. Everything else here is a popup. */
  modal?: boolean;
}): void {
  // Held in a ref so re-registering is never needed just because the caller
  // passed a fresh closure — re-registering would reorder the stack.
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!open) return;
    const layer: Layer = {
      id: Symbol("overlay"),
      triggerRef,
      onDismiss: onDismissRef,
      modal,
      ...(surfaceRef === undefined ? {} : { surfaceRef })
    };
    register(layer);
    return () => unregister(layer);
  }, [open, triggerRef, surfaceRef, modal]);
}

/**
 * Hand focus back to the trigger, but only if the overlay currently owns it.
 * Exported because dismissal paths other than Escape (an item activating, a
 * backdrop click) need the same rule.
 */
export function restoreFocus(
  triggerRef: RefObject<HTMLElement | null>,
  surfaceRef?: RefObject<HTMLElement | null>
): void {
  const active = document.activeElement;
  const trigger = triggerRef.current;
  if (trigger === null) return;
  const inside =
    active === trigger ||
    (active !== null && surfaceRef?.current?.contains(active) === true);
  if (inside) trigger.focus();
}

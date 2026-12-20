import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useDismissable } from "./useDismissable";
import { isWindowActivating, watchWindowActivation } from "./windowActivation";

const VIEWPORT_PADDING = 12;
const TOOLTIP_GAP = 8;
const INTERACTIVE_DISMISS_DELAY_MS = 400;
/** When a pointer is near a graph edge, spill the card into its adjacent pane
 * instead of covering the commit list. */
const EDGE_SPILL_ZONE = 160;

/**
 * Marks the window's title strip (`TitleBar`, `AuxiliaryTitleBar`). The OS
 * draws its own window controls over that strip, on top of the page: macOS
 * the stoplights, Windows the caption buttons. A card placed there slides
 * under them, so a card for a trigger below the strip stays below it.
 */
export const WINDOW_STRIP_ATTR = "data-window-strip";

export type TooltipAnchor = { x: number; y: number };
export type TooltipRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

/**
 * The transparent strip that joins an interactive card to its trigger.
 *
 * A card placed `TOOLTIP_GAP` away from its trigger leaves a gap the pointer
 * has to cross to reach the card's controls, and in that gap it is on neither.
 * The strip is part of the card, so the pointer never leaves one for nothing.
 * PwrAgnt's `.messaging-status-popover` does the same with padding.
 * `left`/`right` are insets from the card's edges (negative to reach a trigger
 * the clamp pushed past them).
 */
type TooltipBridge =
  | {
      side: "above" | "below";
      height: number;
      left: number;
      right: number;
    }
  | {
      side: "left" | "right";
      width: number;
      top: number;
      bottom: number;
    };

type TooltipState = {
  content: ReactNode;
  targetRect: TooltipRect;
  anchorRect?: TooltipRect;
  anchor?: TooltipAnchor;
  left?: number;
  top?: number;
  bridge?: TooltipBridge;
};

/**
 * Where an interactive card's bridge goes, or nothing when the card touches
 * or overlaps its trigger (or its placement region for beside cards).
 *
 * The strip ends exactly at the trigger's/region's edge and never overlaps it.
 * An overlap would cover the trigger, so a click there would land on the card.
 * A trigger that hides its card on `mouseleave` at once would also flicker: a
 * pointer resting on the overlap is on the card, so the trigger hides it,
 * which uncovers the trigger, which opens it again. The strip is positioned
 * from the card's padding edge, so `border` (the card's own border on that
 * side) is added back to reach the trigger.
 */
function bridgeBetween(
  card: TooltipRect,
  target: TooltipRect,
  border: { top: number; bottom: number; left: number; right: number },
  region: TooltipRect = target
): TooltipBridge | undefined {
  if (card.bottom <= target.top) {
    const gap = target.top - card.bottom;
    if (gap <= 0) return undefined;
    const left = Math.min(0, target.left - card.left);
    const right = Math.min(0, card.right - target.right);
    return { side: "below", height: gap + border.bottom, left, right };
  }
  if (card.top >= target.bottom) {
    const gap = card.top - target.bottom;
    if (gap <= 0) return undefined;
    const left = Math.min(0, target.left - card.left);
    const right = Math.min(0, card.right - target.right);
    return { side: "above", height: gap + border.top, left, right };
  }
  if (card.left >= region.right) {
    const gap = card.left - region.right;
    if (gap <= 0) return undefined;
    const top = Math.min(0, target.top - card.top) - border.top;
    const bottom = Math.min(0, card.bottom - target.bottom) - border.bottom;
    return { side: "left", width: gap + border.left, top, bottom };
  }
  if (card.right <= region.left) {
    const gap = region.left - card.right;
    if (gap <= 0) return undefined;
    const top = Math.min(0, target.top - card.top) - border.top;
    const bottom = Math.min(0, card.bottom - target.bottom) - border.bottom;
    return { side: "right", width: gap + border.right, top, bottom };
  }
  return undefined;
}

/** What `hoverTooltip` and its variants need from a tooltip. */
export type TooltipHandle = Pick<
  ViewportTooltip,
  "show" | "hide" | "hideFrom" | "blurFrom"
>;

export type ViewportTooltip = {
  /**
   * Open a card on `target`. Returns whether one opened: it refuses a trigger
   * that has left the document, and a caller that tracks its own session (the
   * pinned remote card) has to know, or it believes in a card that is not there.
   */
  show: (
    target: HTMLElement,
    content: ReactNode,
    anchor?: TooltipAnchor
  ) => boolean;
  /** Replace an open tooltip's content without making it blink. */
  update: (content: ReactNode) => void;
  hide: () => void;
  /**
   * Leave a trigger, restoring the enclosing trigger's card when the pointer
   * has only moved out to it. Hover targets nest — a file row carries one card
   * and the path inside it carries another — and React fires no `mouseenter`
   * on an ancestor you never left, so a plain `hide()` there leaves the
   * pointer sitting on a trigger with nothing shown. A native `title` put the
   * ancestor's back.
   */
  hideFrom: (event: {
    currentTarget?: EventTarget | null;
    relatedTarget: EventTarget | null;
  }) => void;
  /**
   * Focus left a trigger. Hides, unless focus went into the card — pressing a
   * control in an interactive card focuses it, and Chromium does that on
   * mousedown, so hiding here unmounted the control before its click landed.
   */
  blurFrom: (event: { relatedTarget: EventTarget | null }) => void;
  /**
   * Open `content` on `target` and hold it there: a click asking for the card.
   * Unlike `setSticky`, which leaves dismissal to its caller, a pinned card
   * also closes on a press anywhere outside it and its trigger, and hovering
   * another trigger of this tooltip does not replace it.
   */
  pin: (target: HTMLElement, content: ReactNode) => boolean;
  /** Delay dismissal long enough to cross from a hover target into a card. */
  scheduleHide: () => void;
  /**
   * Hold this card open regardless of the pointer.
   *
   * A hover card belongs to the pointer: leaving it, or scrolling the surface
   * it described, is the dismissal. A card the user *clicked* open belongs to
   * them until they say otherwise, so while sticky both of those become
   * no-ops and only an explicit exit — Escape, a control inside it, the
   * caller's own dismissal — takes it away. `hide()` always wins, and clears
   * the flag with it.
   */
  setSticky: (sticky: boolean) => void;
  /**
   * Move keyboard focus into an open tooltip's first control — or, where the
   * content marks one `data-focus-first`, into that one instead.
   *
   * The marker exists because "first in the DOM" and "what the user came for"
   * diverged the moment a card grew a dismiss ✕ in its header: Tab landed on
   * "get rid of this" rather than on Cancel, which is the control a wedged
   * fetch is being tabbed into for. Reordering the DOM to fix it would put the
   * focus order out of step with the visual one (SC 2.4.3); saying which
   * control matters does not.
   */
  focusFirst: () => boolean;
  /** The rendered tooltip element while visible, or null. */
  getElement: () => HTMLDivElement | null;
  visible: boolean;
  tooltipNode: ReactNode;
};

/** Close transient tooltips when a click opens a foreground surface. */
export function dismissHoverTooltips(inside?: HTMLElement): void {
  window.dispatchEvent(new CustomEvent("pwrgit:dismiss-hover-tooltips", { detail: inside }));
}

/**
 * The handlers that make any element open a card on hover AND on focus.
 *
 * One spelling, in one place, because the two halves are not optional
 * separately: a mark that opens on hover but not on focus is a mark a keyboard
 * user never sees, and every copy of this that drifts loses one of them. This
 * is also the whole replacement for a native `title`, which was pointer-only —
 * so the focus half is the entire point of routing through a helper rather
 * than writing four props at each call site.
 *
 * ```tsx
 * const tip = useViewportTooltip();
 * <button {...hoverTooltip(tip, "Fetch all remotes")}>…</button>
 * {tip.tooltipNode}
 * ```
 *
 * Pass the tooltip a component already owns; this adds no state of its own.
 * One hook and one `tooltipNode` per component, however many triggers it has —
 * a list shares one card the way `LineageGraph` shares one `HoverIntent`.
 *
 * `content` may be `undefined`, which is what call sites pass when there is
 * conditionally nothing to say (`title={x ? y : undefined}` was the shape).
 * The handlers then do nothing rather than opening an empty card.
 *
 * Not for a trigger that should be gated on dwell — see `hoverIntentHandlers`
 * and "Which hover popups are gated" in this directory's AGENTS.md.
 */
export function hoverTooltip(
  tip: TooltipHandle,
  content: ReactNode
): {
  onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => void;
  onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => void;
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur: (event: ReactFocusEvent<HTMLElement>) => void;
} {
  // `null` and `false` are legitimate ReactNodes that render nothing, so they
  // count as empty alongside `undefined` and "". A node that renders nothing
  // would otherwise open a bordered, padded, empty box.
  const empty =
    content === undefined ||
    content === null ||
    content === false ||
    content === "";
  // Read `currentTarget` synchronously into the call: React nulls it once the
  // handler returns, and `show` stores that element to return focus to.
  const open = (
    event: ReactMouseEvent<HTMLElement> | ReactFocusEvent<HTMLElement>
  ): void => {
    if (empty) return;
    // The window handing focus back as it activates is not a request for a
    // card. See `windowActivation.ts`.
    if (isWindowActivating()) return;
    tip.show(event.currentTarget, content);
  };
  return {
    onMouseEnter: open,
    // Not `tip.hide`: leaving an inner trigger for the row around it has to
    // put the row's own card back. See `hideFrom`.
    onMouseLeave: tip.hideFrom,
    onFocus: open,
    onBlur: tip.blurFrom
  };
}

/**
 * `hoverTooltip` for an interactive card the user may want to keep: hover
 * opens it, and a click pins it until Escape or a press outside it (`pin`).
 * Enter or Space pins it too, and moves focus into the card, since a keyboard
 * user who asked for its controls has no other way to reach them.
 *
 * The click is the trigger's whole action, so this owns `onClick`; spread it
 * on an element that does nothing else when pressed.
 */
export function pinnableTooltip(
  tip: TooltipHandle & Pick<ViewportTooltip, "pin" | "focusFirst">,
  content: ReactNode
): ReturnType<typeof hoverTooltip> & {
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
} {
  return {
    ...hoverTooltip(tip, content),
    onClick: (event) => {
      const target = event.currentTarget;
      // Committed before `focusFirst` reads the card: the pin may open it, or
      // swap another trigger's card for this one, and focusing the card still
      // on screen would land on a control about to be replaced.
      let pinned = false;
      flushSync(() => {
        pinned = tip.pin(target, content);
      });
      if (!pinned) return;
      // A click from Enter or Space carries no pointer, so `detail` is 0.
      if (event.detail === 0) tip.focusFirst();
    }
  };
}

/**
 * `hoverTooltip` for an ellipsised label whose card would only repeat it.
 *
 * A name that fits is already fully on screen, and a card echoing it back is
 * noise. One that has been cut short has no other way to be read (SC 1.4.4's
 * intent — no loss of content when text is enlarged), so the card opens only
 * then. Measured on every enter rather than observed, because the answer moves
 * with the pane width and the text-size notch and is only ever asked here.
 */
export function isCutShort(el: HTMLElement): boolean {
  if (el.scrollWidth > el.clientWidth) return true;
  // Both of those are whole pixels, but the ellipsis is decided at subpixel
  // precision: text 0.3px too wide is cut short while both read 120. The text
  // range's own rect is fractional, so it catches what they round away.
  const range = document.createRange();
  range.selectNodeContents(el);
  // jsdom implements Range without layout.
  if (typeof range.getBoundingClientRect !== "function") return false;
  const style = getComputedStyle(el);
  const content =
    el.getBoundingClientRect().width -
    parseFloat(style.paddingLeft || "0") -
    parseFloat(style.paddingRight || "0") -
    parseFloat(style.borderLeftWidth || "0") -
    parseFloat(style.borderRightWidth || "0");
  return range.getBoundingClientRect().width > content + 0.01;
}

/**
 * Whether a line-clamped message was cut: its first child is the clamped box
 * (`-webkit-line-clamp`), which reports the hidden lines in `scrollHeight`.
 */
export function isClamped(el: HTMLElement): boolean {
  const clamp = el.firstElementChild;
  return clamp instanceof HTMLElement && clamp.scrollHeight > clamp.clientHeight + 1;
}

/** `hoverTooltip` for a line-clamped message, opened only when the clamp cut
 *  it: a card repeating text already on screen is noise. */
export function clampedTooltip(
  tip: TooltipHandle,
  text: string
): ReturnType<typeof hoverTooltip> {
  return gatedTooltip(tip, text, isClamped);
}

export function truncatedTooltip(
  tip: TooltipHandle,
  text: string
): ReturnType<typeof hoverTooltip> {
  return gatedTooltip(tip, text, isCutShort);
}

/**
 * `hoverTooltip` that opens only while `when(trigger)` holds, asked on each
 * enter and focus. Leaving and blurring always close.
 */
export function gatedTooltip(
  tip: TooltipHandle,
  content: ReactNode,
  when: (trigger: HTMLElement) => boolean
): ReturnType<typeof hoverTooltip> {
  const handlers = hoverTooltip(tip, content);
  const gated =
    <E extends ReactMouseEvent<HTMLElement> | ReactFocusEvent<HTMLElement>>(
      open: (event: E) => void
    ) =>
    (event: E): void => {
      if (when(event.currentTarget)) open(event);
    };
  return {
    ...handlers,
    onMouseEnter: gated(handlers.onMouseEnter),
    onFocus: gated(handlers.onFocus)
  };
}

type ViewportTooltipOptions = {
  /** Interactive cards remain open while the pointer moves from their target. */
  interactive?: boolean;
  /**
   * Subscribe the calling component to open/close transitions so reactive
   * effects or render logic reading `tip.visible` re-run on visibility flips.
   * Callers that only render `tip.tooltipNode` omit this so hovering triggers
   * never re-renders the owner tree.
   */
  trackVisibility?: boolean;
  /**
   * Accessible name for an interactive card. Every consumer names the thing it
   * is actually showing: this hook serves the commit card and the PR/MR card,
   * so a hard-coded name would mis-announce one of them.
   */
  label?: string;
  /**
   * The pointer entered or left an interactive card.
   *
   * Reported by the hook rather than by handlers on the caller's own content
   * because the card's padding belongs to the surface, not to the content
   * inside it: a pointer resting in that ring is on the card by every reading
   * a user would give it, and handlers on the content alone would say it had
   * left. The remote-activity popover pauses its countdown on this.
   */
  onPointerWithin?: (within: boolean) => void;
  /**
   * `"beside"` opens the card beside `getAnchorRect(target)` (or `target`),
   * vertically level with `target.top`, clamping vertically without flipping
   * above the trigger, re-clamping on height growth, and bridging the
   * horizontal gap.
   */
  placement?: "default" | "beside";
  /** Region box to place beside when `placement === "beside"`. */
  getAnchorRect?: (target: HTMLElement) => TooltipRect;
  /**
   * Leave dismissal is owned by the caller (e.g. a `HoverCardBridge`), so
   * leaving the card reports `onPointerWithin(false)` without starting the
   * hook's own dismiss timer.
   */
  manualLeave?: boolean;
  /** Called synchronously when a visible tooltip transitions to hidden. */
  onHide?: () => void;
};

type TooltipPlacement = {
  target: TooltipRect;
  tooltip: { width: number; height: number };
  viewport: { width: number; height: number };
  anchor?: TooltipAnchor;
  /**
   * Bottom edge of the window's title strip (`WINDOW_STRIP_ATTR`). A card
   * whose trigger reaches below the strip never reaches into it. A trigger
   * wholly in the strip has its card placed below the strip in any case.
   */
  stripBottom?: number;
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

/**
 * Place a card beside its anchor region, vertically level with `targetTop`.
 * Unlike pointer-anchored placement, this never flips above `targetTop` near
 * the viewport bottom — it clamps `top` inside the viewport so the card stays
 * horizontally reachable beside its trigger.
 */
export function placeBesideTooltip({
  anchor,
  targetTop,
  tooltip,
  viewport,
  stripBottom = 0
}: {
  anchor: TooltipRect;
  targetTop: number;
  tooltip: { width: number; height: number };
  viewport: { width: number; height: number };
  stripBottom?: number;
}): { left: number; top: number; fitsBeside: boolean } {
  const minLeft = VIEWPORT_PADDING;
  const maxLeft = Math.max(
    minLeft,
    viewport.width - tooltip.width - VIEWPORT_PADDING
  );
  const minTop =
    stripBottom > 0
      ? Math.max(VIEWPORT_PADDING, stripBottom + TOOLTIP_GAP)
      : VIEWPORT_PADDING;
  const maxTop = Math.max(
    minTop,
    viewport.height - tooltip.height - VIEWPORT_PADDING
  );
  const top = clamp(targetTop, minTop, maxTop);
  const rightLeft = anchor.right + TOOLTIP_GAP;
  if (rightLeft <= maxLeft) {
    return { left: rightLeft, top, fitsBeside: true };
  }
  const leftSide = anchor.left - TOOLTIP_GAP - tooltip.width;
  if (leftSide >= minLeft) {
    return { left: leftSide, top, fitsBeside: true };
  }
  return { left: clamp(rightLeft, minLeft, maxLeft), top, fitsBeside: false };
}

/** Calculate a portalled tooltip's viewport-relative position. Pointer-anchored
 * cards stay close to the cursor, but spill into a sidebar when the cursor is
 * close to the graph's left or right edge. */
export function placeViewportTooltip({
  target,
  tooltip,
  viewport,
  anchor,
  stripBottom = 0
}: TooltipPlacement): { left: number; top: number } {
  // Only a trigger wholly inside the strip may have its card start above
  // the strip's edge; one reaching below it, even partly scrolled up past
  // it, keeps the card out.
  const minTop =
    target.bottom > stripBottom
      ? Math.max(VIEWPORT_PADDING, stripBottom + TOOLTIP_GAP)
      : VIEWPORT_PADDING;
  const maxLeft = Math.max(
    VIEWPORT_PADDING,
    viewport.width - tooltip.width - VIEWPORT_PADDING
  );
  const maxTop = Math.max(
    minTop,
    viewport.height - tooltip.height - VIEWPORT_PADDING
  );
  const clampLeft = (left: number): number =>
    clamp(left, VIEWPORT_PADDING, maxLeft);
  const clampTop = (top: number): number => clamp(top, minTop, maxTop);

  // Generic tooltips retain the original target-centred behavior.
  if (anchor === undefined) {
    const left = clampLeft(
      (target.left + target.right) / 2 - tooltip.width / 2
    );
    const top =
      target.top - tooltip.height - TOOLTIP_GAP >= minTop
        ? target.top - tooltip.height - TOOLTIP_GAP
        : target.bottom + TOOLTIP_GAP;
    return { left, top: clampTop(top) };
  }

  const leftDistance = anchor.x - target.left;
  const rightDistance = target.right - anchor.x;
  const nearerEdge = leftDistance <= rightDistance ? "left" : "right";
  const edgeDistance =
    nearerEdge === "left" ? leftDistance : rightDistance;
  let left: number;

  if (edgeDistance <= EDGE_SPILL_ZONE) {
    // A graph row lives only in the centre pane. Place a nearby card outside
    // it, over the left/right pane, so it does not hide neighbouring commits.
    left =
      nearerEdge === "left"
        ? target.left - tooltip.width - TOOLTIP_GAP
        : target.right + TOOLTIP_GAP;
  } else {
    // Away from the edges, sit immediately beside the pointer and choose the
    // side with enough room. This minimizes eye/mouse travel in the list.
    const toRight = anchor.x + TOOLTIP_GAP;
    const toLeft = anchor.x - tooltip.width - TOOLTIP_GAP;
    const rightFits = toRight + tooltip.width <= viewport.width - VIEWPORT_PADDING;
    const leftFits = toLeft >= VIEWPORT_PADDING;
    left = rightFits || !leftFits ? toRight : toLeft;
  }

  const below = anchor.y + TOOLTIP_GAP;
  const above = anchor.y - tooltip.height - TOOLTIP_GAP;
  const top =
    below + tooltip.height <= viewport.height - VIEWPORT_PADDING || above < minTop
      ? below
      : above;
  return { left: clampLeft(left), top: clampTop(top) };
}

const rectOf = (rect: DOMRect): TooltipRect => ({
  left: rect.left,
  right: rect.right,
  top: rect.top,
  bottom: rect.bottom
});

type TooltipSnapshot = {
  state: TooltipState | undefined;
  pinned: boolean;
};

const EMPTY_SNAPSHOT: TooltipSnapshot = { state: undefined, pinned: false };

type TooltipStore = {
  interactive: boolean;
  placement: "default" | "beside";
  getAnchorRect: ((target: HTMLElement) => TooltipRect) | undefined;
  manualLeave: boolean;
  onHide: (() => void) | undefined;
  onPointerWithin: ((within: boolean) => void) | undefined;
  tooltipRef: { current: HTMLDivElement | null };
  targetRef: { current: HTMLElement | null };
  dismissedTargetRef: { current: HTMLElement | null };
  pinnedTargetRef: { current: HTMLElement | null };
  pointerInInteractiveTooltipRef: { current: boolean };
  stickyRef: { current: boolean };
  getSnapshot: () => TooltipSnapshot;
  isVisible: () => boolean;
  subscribe: (listener: () => void) => () => void;
  subscribeVisibility: (listener: () => void) => () => void;
  setPlaced: (next: TooltipState) => void;
  cancelScheduledHide: () => void;
  enterInteractiveTooltip: () => void;
  leaveInteractiveTooltip: () => void;
  show: (
    target: HTMLElement,
    content: ReactNode,
    anchor?: TooltipAnchor
  ) => boolean;
  update: (content: ReactNode) => void;
  hide: () => void;
  hideFrom: (event: {
    currentTarget?: EventTarget | null;
    relatedTarget: EventTarget | null;
  }) => void;
  blurFrom: (event: { relatedTarget: EventTarget | null }) => void;
  pin: (target: HTMLElement, content: ReactNode) => boolean;
  scheduleHide: () => void;
  setSticky: (sticky: boolean) => void;
  focusFirst: () => boolean;
  getElement: () => HTMLDivElement | null;
};

function createTooltipStore(
  interactive: boolean,
  onPointerWithin: ((within: boolean) => void) | undefined,
  placement: "default" | "beside",
  getAnchorRect: ((target: HTMLElement) => TooltipRect) | undefined,
  manualLeave: boolean,
  onHide: (() => void) | undefined
): TooltipStore {
  let snapshot: TooltipSnapshot = EMPTY_SNAPSHOT;
  let dismissTimer: number | undefined;
  const contentByTarget = new WeakMap<
    HTMLElement,
    { content: ReactNode; anchor?: TooltipAnchor }
  >();
  const listeners = new Set<() => void>();
  const visibilityListeners = new Set<() => void>();

  const tooltipRef: { current: HTMLDivElement | null } = { current: null };
  const targetRef: { current: HTMLElement | null } = { current: null };
  const dismissedTargetRef: { current: HTMLElement | null } = { current: null };
  const pinnedTargetRef: { current: HTMLElement | null } = { current: null };
  const pointerInInteractiveTooltipRef = { current: false };
  const stickyRef = { current: false };

  const emit = (nextState: TooltipState | undefined, nextPinned: boolean): void => {
    const prev = snapshot;
    if (prev.state === nextState && prev.pinned === nextPinned) return;
    const wasVisible = prev.state !== undefined;
    const nowVisible = nextState !== undefined;
    snapshot =
      nextState === undefined && !nextPinned
        ? EMPTY_SNAPSHOT
        : { state: nextState, pinned: nextPinned };
    for (const listener of listeners) listener();
    if (wasVisible !== nowVisible) {
      for (const listener of visibilityListeners) listener();
    }
  };

  const cancelScheduledHide = (): void => {
    if (dismissTimer === undefined) return;
    window.clearTimeout(dismissTimer);
    dismissTimer = undefined;
  };

  const hide = (): void => {
    const wasVisible = snapshot.state !== undefined;
    cancelScheduledHide();
    pointerInInteractiveTooltipRef.current = false;
    stickyRef.current = false;
    pinnedTargetRef.current = null;
    // The card is going, so the pointer is not in it by any reading a user
    // would give — and `leaveInteractiveTooltip` cannot say so once the node
    // is gone. Whichever channel reports pointer state has to be the one that
    // resets it, or a caller pausing on it stays paused with the pointer
    // nowhere near.
    store.onPointerWithin?.(false);
    emit(undefined, false);
    if (wasVisible) store.onHide?.();
  };

  const setSticky = (sticky: boolean): void => {
    stickyRef.current = sticky;
    if (!sticky) return;
    // Pinning while a dismissal is already counting down has to call it off,
    // or the card the user just clicked open would leave 400ms later.
    cancelScheduledHide();
    // And it clears the Escape latch. That flag exists to stop a *focus
    // restore* reopening a hover card the user just dismissed; a click or
    // Enter on the trigger is neither, and it is the same trigger, so left
    // set it would make `show` refuse the card the user just asked for while
    // the caller went on believing it had one.
    dismissedTargetRef.current = null;
  };

  const scheduleHide = (): void => {
    if (stickyRef.current) return;
    if (!store.interactive) {
      hide();
      return;
    }
    cancelScheduledHide();
    dismissTimer = window.setTimeout(() => {
      dismissTimer = undefined;
      const wasVisible = snapshot.state !== undefined;
      emit(undefined, snapshot.pinned);
      if (wasVisible) store.onHide?.();
    }, INTERACTIVE_DISMISS_DELAY_MS);
  };

  const show = (
    target: HTMLElement,
    content: ReactNode,
    anchor?: TooltipAnchor
  ): boolean => {
    // The window is waking up and handing focus back to the element that had
    // it. Nobody asked for a card. The focus helpers already stop there; this
    // catches any other caller that opens from a focus handler.
    if (isWindowActivating()) return false;
    // Escape dismissed this exact trigger and the user has not left it yet.
    // Returning focus to the trigger re-fires its focus handler, which would
    // otherwise reopen what they just dismissed.
    if (dismissedTargetRef.current === target) return false;
    // A gated open (`hoverIntent`) captures its trigger and shows it a dwell
    // later, by which time a graph row can have unmounted. A detached
    // element's rect is all zeros, which would place the card at the viewport
    // origin beside nothing — and, with no trigger left to fire `mouseleave`,
    // leave it there. There is nothing to anchor to, so there is nothing to show.
    if (!target.isConnected) return false;
    // A pinned card is the user's. Hovering another trigger of the same
    // tooltip on the way to it must not swap it out.
    const pinnedOn = pinnedTargetRef.current;
    if (pinnedOn !== null && pinnedOn !== target && pinnedOn.isConnected) {
      return false;
    }
    cancelScheduledHide();
    pointerInInteractiveTooltipRef.current = false;
    targetRef.current = target;
    contentByTarget.set(
      target,
      anchor === undefined ? { content } : { content, anchor }
    );
    const targetRect = rectOf(target.getBoundingClientRect());
    const anchorRect =
      store.placement === "beside"
        ? (store.getAnchorRect?.(target) ?? targetRect)
        : undefined;
    emit(
      {
        content,
        targetRect,
        ...(anchorRect === undefined ? {} : { anchorRect }),
        ...(anchor === undefined ? {} : { anchor })
      },
      snapshot.pinned
    );
    return true;
  };

  const hideFrom = (event: {
    currentTarget?: EventTarget | null;
    relatedTarget: EventTarget | null;
  }): void => {
    // Where the pointer went. If it moved from a nested child trigger back out
    // to an enclosing ancestor trigger whose card was shown before — the row
    // this tag or path sits in — restore that ancestor's card, because React
    // fires no `mouseenter` on an ancestor the pointer never left.
    // Never restore a sibling trigger (its own `mouseenter` fires) and never
    // resurrect a card when no tooltip is currently visible.
    const to = event.relatedTarget;
    // A pinned card stays where the user put it.
    if (stickyRef.current) return;
    // Straight onto the card (its bridge, usually): the card's own
    // `mouseleave` decides from here.
    if (
      store.interactive &&
      to instanceof Node &&
      tooltipRef.current?.contains(to) === true
    ) {
      return;
    }
    const from =
      event.currentTarget instanceof Node
        ? event.currentTarget
        : targetRef.current;
    if (
      snapshot.state !== undefined &&
      from instanceof Node &&
      to instanceof HTMLElement
    ) {
      for (let el: HTMLElement | null = to; el !== null; el = el.parentElement) {
        if (el === from || !el.contains(from)) continue;
        const remembered = contentByTarget.get(el);
        if (remembered !== undefined) {
          show(el, remembered.content, remembered.anchor);
          return;
        }
      }
    }
    // An interactive card gets the grace period it promises: the pointer may
    // be on its way there. A plain tooltip just goes.
    if (store.interactive) scheduleHide();
    else hide();
  };

  const blurFrom = (event: { relatedTarget: EventTarget | null }): void => {
    if (stickyRef.current) return;
    if (store.interactive) {
      const to = event.relatedTarget;
      if (to instanceof Node && tooltipRef.current?.contains(to) === true) return;
      // A press on a control that does not take focus blurs to nothing. The
      // pointer being on the card is the same answer.
      if (pointerInInteractiveTooltipRef.current) return;
    }
    hide();
  };

  const pin = (target: HTMLElement, content: ReactNode): boolean => {
    // Re-pinning from a new trigger is a new request; let `show` take it.
    pinnedTargetRef.current = null;
    // So is a click on a trigger whose card Escape just dismissed: the latch
    // only stops a focus restore from reopening it. `setSticky` clears it
    // too, but only after `show`, which would already have refused.
    dismissedTargetRef.current = null;
    if (!show(target, content)) return false;
    pinnedTargetRef.current = target;
    setSticky(true);
    emit(snapshot.state, true);
    return true;
  };

  const update = (content: ReactNode): void => {
    if (snapshot.state === undefined) return;
    emit({ ...snapshot.state, content }, snapshot.pinned);
  };

  const enterInteractiveTooltip = (): void => {
    pointerInInteractiveTooltipRef.current = true;
    cancelScheduledHide();
    store.onPointerWithin?.(true);
  };

  const leaveInteractiveTooltip = (): void => {
    pointerInInteractiveTooltipRef.current = false;
    if (!store.manualLeave) scheduleHide();
    store.onPointerWithin?.(false);
  };

  const focusFirst = (): boolean => {
    const card = tooltipRef.current;
    const target =
      card?.querySelector<HTMLElement>("[data-focus-first]") ??
      card?.querySelector<HTMLElement>(
        "button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])"
      );
    if (target === undefined || target === null) return false;
    target.focus();
    return true;
  };

  const store: TooltipStore = {
    interactive,
    placement,
    getAnchorRect,
    manualLeave,
    onHide,
    onPointerWithin,
    tooltipRef,
    targetRef,
    dismissedTargetRef,
    pinnedTargetRef,
    pointerInInteractiveTooltipRef,
    stickyRef,
    getSnapshot: () => snapshot,
    isVisible: () => snapshot.state !== undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeVisibility: (listener) => {
      visibilityListeners.add(listener);
      return () => {
        visibilityListeners.delete(listener);
      };
    },
    setPlaced: (next) => emit(next, snapshot.pinned),
    cancelScheduledHide,
    enterInteractiveTooltip,
    leaveInteractiveTooltip,
    show,
    update,
    hide,
    hideFrom,
    blurFrom,
    pin,
    scheduleHide,
    setSticky,
    focusFirst,
    getElement: () => tooltipRef.current
  };

  return store;
}

const getServerSnapshot = (): TooltipSnapshot => EMPTY_SNAPSHOT;
const getServerVisible = (): boolean => false;

const TOOLTIP_LAYER_ATTR = "data-viewport-tooltip-layer";

/**
 * Shared full-viewport portal container for plain tooltips (`contain: strict`).
 * Keeping plain tooltip mount/unmount inside a fixed, layout- and paint-
 * contained overlay prevents hover tooltips from invalidating `document.body`
 * layout or repainting `#document` / sibling panes.
 */
function plainTooltipPortalTarget(): HTMLElement {
  let layer = document.body.querySelector<HTMLElement>(
    `:scope > [${TOOLTIP_LAYER_ATTR}]`
  );
  if (layer === null) {
    layer = document.createElement("div");
    layer.setAttribute(TOOLTIP_LAYER_ATTR, "");
    layer.className = "viewport-tooltip-layer";
    document.body.appendChild(layer);
  }
  return layer;
}

function ViewportTooltipHost({
  store,
  className,
  interactive,
  label
}: {
  store: TooltipStore;
  className: string;
  interactive: boolean;
  label: string;
}): ReactElement | null {
  const { state, pinned } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    getServerSnapshot
  );
  const placedRef = useRef<{
    state: TooltipState;
    content: ReactNode;
    left: number;
    top: number;
  } | null>(null);

  // Measure and clamp the tooltip into the viewport before paint. Generic
  // tooltips re-measure after content updates and translate into place without
  // mutating left/top or triggering a second React commit; interactive cards
  // stay put once anchored and only re-render when a hover bridge changes.
  useLayoutEffect(() => {
    if (!state) {
      placedRef.current = null;
      return;
    }
    const el = store.tooltipRef.current;
    if (!el) return;
    const sameBridge = (
      a: TooltipBridge | undefined,
      b: TooltipBridge | undefined
    ): boolean => {
      if (a === b) return true;
      if (a === undefined || b === undefined || a.side !== b.side) return false;
      if ("height" in a && "height" in b) {
        return a.height === b.height && a.left === b.left && a.right === b.right;
      }
      if ("width" in a && "width" in b) {
        return a.width === b.width && a.top === b.top && a.bottom === b.bottom;
      }
      return false;
    };
    const isBeside = store.placement === "beside";
    // An interactive card should feel anchored when its live data arrives,
    // rather than jumping as it remeasures under a stationary pointer.
    // Exception: a `beside` card re-clamps `top` if async content grew it
    // past the viewport's bottom edge, while keeping `left` fixed.
    if (interactive && state.left !== undefined && state.top !== undefined) {
      if (!isBeside || placedRef.current?.content === state.content) {
        el.style.left = `${state.left}px`;
        el.style.top = `${state.top}px`;
        el.style.visibility = "";
        placedRef.current = {
          state,
          content: state.content,
          left: state.left,
          top: state.top
        };
        return;
      }
      if (placedRef.current?.state === state) return;
      const rect = el.getBoundingClientRect();
      const region = state.anchorRect ?? state.targetRect;
      const strip = document.querySelector<HTMLElement>(`[${WINDOW_STRIP_ATTR}]`);
      const clamped = placeBesideTooltip({
        anchor: region,
        targetTop: state.targetRect.top,
        tooltip: { width: rect.width, height: rect.height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        stripBottom: strip === null ? 0 : strip.getBoundingClientRect().bottom
      });
      const left = state.left;
      const top = clamped.top;
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.visibility = "";
      const style = getComputedStyle(el);
      const bridge = bridgeBetween(
        { left, top, right: left + rect.width, bottom: top + rect.height },
        state.targetRect,
        {
          top: parseFloat(style.borderTopWidth) || 0,
          bottom: parseFloat(style.borderBottomWidth) || 0,
          left: parseFloat(style.borderLeftWidth) || 0,
          right: parseFloat(style.borderRightWidth) || 0
        },
        region
      );
      placedRef.current = { state, content: state.content, left, top };
      if (top !== state.top || !sameBridge(bridge, state.bridge)) {
        store.setPlaced({
          ...state,
          left,
          top,
          ...(bridge === undefined ? {} : { bridge })
        });
      }
      return;
    }
    if (placedRef.current?.state === state) return;
    const rect = el.getBoundingClientRect();
    // Where this window's title strip ends, or 0 in a window without one.
    const strip = document.querySelector<HTMLElement>(`[${WINDOW_STRIP_ATTR}]`);
    const stripBottom = strip === null ? 0 : strip.getBoundingClientRect().bottom;
    const region = state.anchorRect ?? state.targetRect;
    const { left, top } = isBeside
      ? placeBesideTooltip({
          anchor: region,
          targetTop: state.targetRect.top,
          tooltip: { width: rect.width, height: rect.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          stripBottom
        })
      : placeViewportTooltip({
          target: state.targetRect,
          tooltip: { width: rect.width, height: rect.height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          stripBottom,
          ...(state.anchor === undefined ? {} : { anchor: state.anchor })
        });
    placedRef.current = { state, content: state.content, left, top };
    if (!interactive) {
      el.style.transform = `translate(${left}px, ${top}px)`;
      el.style.visibility = "";
      return;
    }
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.visibility = "";
    // Only a card placed against its trigger (or region in `beside` mode) gets
    // a bridge. A pointer-anchored card opens beside the cursor, over the
    // trigger's own row, so there is no gap between the two to cross.
    const style =
      isBeside || state.anchor === undefined ? getComputedStyle(el) : undefined;
    const bridge =
      style === undefined
        ? undefined
        : bridgeBetween(
            {
              left,
              top,
              right: left + rect.width,
              bottom: top + rect.height
            },
            state.targetRect,
            {
              top: parseFloat(style.borderTopWidth) || 0,
              bottom: parseFloat(style.borderBottomWidth) || 0,
              left: parseFloat(style.borderLeftWidth) || 0,
              right: parseFloat(style.borderRightWidth) || 0
            },
            isBeside ? region : state.targetRect
          );
    if (!sameBridge(bridge, state.bridge)) {
      store.setPlaced({
        ...state,
        left,
        top,
        ...(bridge === undefined ? {} : { bridge })
      });
    } else {
      state.left = left;
      state.top = top;
    }
  }, [interactive, state, store]);

  const visible = state !== undefined;
  useEffect(() => {
    if (!visible) return;
    const onScroll = (event: Event): void => {
      // Playwright and browsers can emit a scroll while bringing a control in
      // this card into view. Once the user has reached an interactive card,
      // that mechanical scroll must not make the card run away from its own
      // controls. A scroll while outside the card still dismisses it normally.
      //
      // Focus counts as having reached it, not just the pointer: a keyboard
      // user tabs in (see the trigger handoffs in `GraphRow` and
      // `WorktreeHeader`) and never sets the pointer flag, so without this
      // any scroll anywhere — the graph adjusting scrollTop as commits stream
      // in — would take the card away with their focus still inside it.
      // A pinned card is the user's; scrolling the graph underneath is not a
      // dismissal. Scrolling the trigger itself away is: the card is fixed in
      // the viewport, so it would stay put with nothing beside it. "Why?"
      // sits at the foot of the scrolling Changes list.
      if (store.stickyRef.current) {
        const pinnedOn = store.pinnedTargetRef.current;
        const scroller = event.target;
        if (
          pinnedOn !== null &&
          scroller instanceof Node &&
          scroller !== document &&
          scroller.contains(pinnedOn)
        ) {
          store.hide();
        }
        return;
      }
      if (interactive && store.pointerInInteractiveTooltipRef.current) return;
      if (
        interactive &&
        store.tooltipRef.current !== null &&
        store.tooltipRef.current.contains(document.activeElement)
      ) {
        return;
      }
      store.hide();
    };
    // WCAG 2.1 SC 1.4.13: content shown on hover must be dismissible without
    // moving the pointer or focus. Hovering elsewhere is not a substitute —
    // and a gated card takes deliberate effort to summon, so a user who did
    // not want it needs a way out that is not "move the mouse and wait".
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // Defer if something already claimed it — the same rule this handler
      // relies on surfaces underneath obeying. A click-opened overlay
      // (useDismissable) can be up at the same time as a hover card, and one
      // keystroke must not dismiss both.
      if (event.defaultPrevented) return;
      // A keyboard user may have tabbed into the card. Dismissing it must not
      // drop them at the top of the document — send them back to the trigger
      // they opened it from.
      const card = store.tooltipRef.current;
      const leavingFocusBehind =
        card !== null && card.contains(document.activeElement);
      const trigger = store.targetRef.current;
      // Dismiss always; claim only a card the keyboard summoned, so an Escape
      // meant for the surface underneath still reaches it. Why, and why
      // `:focus-visible` rather than `:focus`: "A hover card claims Escape
      // only if the keyboard summoned it" in this directory's AGENTS.md.
      const summonedByKeyboard =
        leavingFocusBehind || trigger?.matches(":focus-visible") === true;
      if (summonedByKeyboard) event.preventDefault();
      store.hide();
      // The dismissal is released by the trigger's own exit, listened for
      // here rather than folded into hide()/scheduleHide(): restoring focus
      // below blurs a control inside the card, and the card's blur handler
      // schedules a hide — which would drop the flag a moment before the
      // trigger's focus handler reads it, reopening what was just dismissed.
      //
      // Only on the claiming path. The flag exists for that focus restore, and
      // nothing re-fires on a trigger the pointer is merely resting on — while
      // the keystroke we did NOT claim is, by now, closing the surface that
      // trigger lives in. Latching it there pins a removed element, and
      // `parentNode` keeps its whole detached subtree alive with it.
      if (summonedByKeyboard && trigger !== null) {
        store.dismissedTargetRef.current = trigger;
        const release = (): void => {
          store.dismissedTargetRef.current = null;
          trigger.removeEventListener("mouseleave", release);
          trigger.removeEventListener("blur", release);
        };
        trigger.addEventListener("mouseleave", release);
        trigger.addEventListener("blur", release);
      }
      if (leavingFocusBehind) trigger?.focus();
    };
    // The trigger can leave the document with the card open — a row unmounts
    // when a refresh drops its commit — and React dispatches no `mouseleave`
    // for a node it removes, so nothing else would ever close the card. It
    // goes even when pinned: a card is anchored to its trigger, and `hide()`
    // always wins. Watched only while a card is up.
    const observer = new MutationObserver(() => {
      const trigger = store.targetRef.current;
      if (trigger !== null && !trigger.isConnected) store.hide();
    });
    observer.observe(document, { childList: true, subtree: true });
    const onDismissHover = (event: Event) => {
      const inside = (event as CustomEvent<HTMLElement | undefined>).detail;
      if (!store.stickyRef.current && !store.tooltipRef.current?.contains(inside ?? null)) {
        store.hide();
      }
    };
    // A card still up when the window is activated was opened while it was
    // in the background (macOS delivers hover to inactive windows), and the
    // pointer may have left without a `mouseleave` since: another window
    // covered it. Deactivation already closes cards; activation starts clean.
    const onWindowFocus = (event: FocusEvent): void => {
      if (!(event.target instanceof Node)) store.hide();
    };
    window.addEventListener("pwrgit:dismiss-hover-tooltips", onDismissHover);
    window.addEventListener("blur", store.hide);
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("scroll", onScroll, { capture: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      observer.disconnect();
      window.removeEventListener("pwrgit:dismiss-hover-tooltips", onDismissHover);
      window.removeEventListener("blur", store.hide);
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [interactive, store, visible]);

  // A pinned card is a click-opened overlay, so Escape on it goes through the
  // same owner as every menu and dialog: claimed, so the diff pane under it
  // does not close too, and focus handed back to the trigger.
  useDismissable({
    open: pinned,
    onDismiss: store.hide,
    triggerRef: store.pinnedTargetRef,
    surfaceRef: store.tooltipRef
  });

  // A pinned card closes on a press anywhere but itself and its trigger. The
  // press still lands where it was aimed; capture phase so a surface that
  // stops propagation cannot strand the card, as in `useRemoteActivityPopover`.
  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (store.tooltipRef.current?.contains(target) === true) return;
      if (store.pinnedTargetRef.current?.contains(target) === true) return;
      store.hide();
    };
    window.addEventListener("mousedown", onPointerDown, true);
    return () => window.removeEventListener("mousedown", onPointerDown, true);
  }, [pinned, store]);

  if (!state || typeof document === "undefined") return null;

  const placed = placedRef.current?.state === state ? placedRef.current : null;
  const tooltipStyle = interactive
    ? {
        position: "fixed" as const,
        left: state.left ?? placed?.left,
        top: state.top ?? placed?.top,
        visibility:
          state.left === undefined && placed === null
            ? ("hidden" as const)
            : undefined
      }
    : {
        position: "absolute" as const,
        left: 0,
        top: 0,
        ...(placed === null
          ? {}
          : { transform: `translate(${placed.left}px, ${placed.top}px)` }),
        visibility: placed === null ? ("hidden" as const) : undefined
      };

  const bridge = state.bridge;

  return createPortal(
    <div
      ref={store.tooltipRef}
      role={interactive ? "dialog" : "tooltip"}
      aria-label={interactive ? label : undefined}
      className={className}
      data-viewport-tooltip=""
      style={tooltipStyle}
      {...(interactive
        ? {
            onMouseEnter: store.enterInteractiveTooltip,
            onMouseLeave: store.leaveInteractiveTooltip,
            onFocusCapture: store.cancelScheduledHide,
            onBlurCapture: store.scheduleHide
          }
        : {})}
    >
      {bridge !== undefined && (
        <div
          data-tooltip-bridge=""
          aria-hidden="true"
          style={
            "height" in bridge
              ? {
                  position: "absolute",
                  left: bridge.left,
                  right: bridge.right,
                  height: bridge.height,
                  pointerEvents: "auto",
                  ...(bridge.side === "below"
                    ? { top: "100%" }
                    : { bottom: "100%" })
                }
              : {
                  position: "absolute",
                  top: bridge.top,
                  bottom: bridge.bottom,
                  width: bridge.width,
                  pointerEvents: "auto",
                  ...(bridge.side === "left"
                    ? { right: "100%" }
                    : { left: "100%" })
                }
          }
        />
      )}
      {state.content}
    </div>,
    interactive ? document.body : plainTooltipPortalTarget()
  );
}

/**
 * A hover/focus tooltip rendered into a portal so it escapes clipping
 * ancestors. Pointer-anchored callers get a card beside the cursor; generic
 * callers retain target-centred placement. Interactive cards give the pointer
 * a brief grace period to cross into the card and keep their first placement
 * through content updates. Dismisses on window blur, window activation or any
 * scroll, and stays out of the window's title strip. Callers
 * own show/hide and render `tooltipNode`. Content can be a structured card,
 * not just a text string.
 *
 * State lives inside `ViewportTooltipHost` rather than the caller so hovering
 * triggers never re-renders large owner subtrees (`Sidebar`, `TitleBar`,
 * `WorktreeHeader`, `Rail`). Callers that branch on `visible` pass
 * `trackVisibility: true` to subscribe to open/close flips only.
 */
export function useViewportTooltip(
  className = "viewport-tooltip",
  {
    interactive = false,
    trackVisibility = interactive,
    label = "Commit context",
    onPointerWithin,
    placement = "default",
    getAnchorRect,
    manualLeave = false,
    onHide
  }: ViewportTooltipOptions = {}
): ViewportTooltip {
  watchWindowActivation();
  const [store] = useState(() =>
    createTooltipStore(
      interactive,
      onPointerWithin,
      placement,
      getAnchorRect,
      manualLeave,
      onHide
    )
  );
  store.interactive = interactive;
  store.placement = placement;
  store.getAnchorRect = getAnchorRect;
  store.manualLeave = manualLeave;
  store.onHide = onHide;
  store.onPointerWithin = onPointerWithin;

  const trackedVisible = useSyncExternalStore(
    trackVisibility ? store.subscribeVisibility : noopSubscribe,
    trackVisibility ? store.isVisible : getServerVisible,
    getServerVisible
  );

  useEffect(() => {
    return () => store.cancelScheduledHide();
  }, [store]);

  const tooltipNode = (
    <ViewportTooltipHost
      store={store}
      className={className}
      interactive={interactive}
      label={label}
    />
  );

  return {
    show: store.show,
    update: store.update,
    hide: store.hide,
    hideFrom: store.hideFrom,
    blurFrom: store.blurFrom,
    pin: store.pin,
    scheduleHide: store.scheduleHide,
    setSticky: store.setSticky,
    focusFirst: store.focusFirst,
    getElement: store.getElement,
    get visible() {
      return trackVisibility ? trackedVisible : store.isVisible();
    },
    tooltipNode
  };
}

const noopSubscribe = (): (() => void) => () => undefined;

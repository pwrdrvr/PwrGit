import { type AimPoint, pointerAimsAtRect } from "./pointerAim";
import type { TooltipRect } from "./useViewportTooltip";

/**
 * Time allowed for the pointer to cross from a trigger into its beside card.
 * Renewed while the pointer continues aiming at the card.
 */
export const HOVER_CARD_GRACE_MS = 300;

/**
 * How long the pointer must rest on another trigger while a card is already up
 * (and the pointer is not heading for that card) before swapping to it.
 * Shorter than a cold hover delay so deliberate browsing down a list feels
 * responsive, while sweeping past rows never swaps.
 */
export const HOVER_CARD_SWAP_REST_MS = 150;

export type BridgedHoverCard = {
  hide: () => void;
  /** Live screen box of the card while visible, for the safe triangle. */
  getRect?: () => TooltipRect | undefined;
  /**
   * For one card shared by many triggers (every index name and repo row):
   * whether it is showing for `trigger` now. Entering another trigger of the
   * same card is a swap, not a re-entry.
   */
  showsFor?: (trigger: Element) => boolean;
};

export type HoverCardTimers = {
  set: (callback: () => void, ms: number) => number;
  clear: (id: number) => void;
  now?: () => number;
};

export type HoverCardBridge = {
  enterTrigger: (
    card: BridgedHoverCard,
    trigger: Element | undefined,
    hoverDelayMs: number
  ) => number;
  pointerMoved: (point: AimPoint, at: number) => void;
  keep: (card: BridgedHoverCard) => void;
  isShowing: (card: BridgedHoverCard) => boolean;
  isAimingAtVisible: (card: BridgedHoverCard) => boolean;
  shown: (card: BridgedHoverCard) => void;
  hidden: (card: BridgedHoverCard) => void;
  leaveTrigger: (card: BridgedHoverCard) => void;
  enterCard: (card: BridgedHoverCard) => void;
  leaveCard: (card: BridgedHoverCard) => void;
  reset: () => void;
};

/**
 * Lifecycle and safe-triangle aim owner for enterable beside hover cards,
 * matching PwrAgnt's `HoverCardBridge`.
 *
 * - Cold hover waits the full `hoverDelayMs` (no post-close warm burst).
 * - Re-entering the trigger whose card is currently shown cancels grace and
 *   returns 0.
 * - Entering another trigger while a card is open waits `hoverDelayMs` if the
 *   pointer is heading for the visible card (safe triangle), or
 *   `HOVER_CARD_SWAP_REST_MS` if the pointer has moved on.
 * - Leaving a trigger or its card keeps the card for `graceMs`, renewed by
 *   pointer moves heading for the card.
 */
export function createHoverCardBridge(
  graceMs: number = HOVER_CARD_GRACE_MS,
  timers: HoverCardTimers = {
    set: (callback, ms) => window.setTimeout(callback, ms),
    clear: (id) => window.clearTimeout(id),
    now: () => performance.now()
  },
  swapRestMs: number = HOVER_CARD_SWAP_REST_MS
): HoverCardBridge {
  /** Samples further apart or older than this mean the pointer rested. */
  const staleMs = 100;
  let visible: BridgedHoverCard | undefined;
  let graceTimer: number | undefined;
  const trail: Array<AimPoint & { at: number }> = [];

  const cancelGrace = (): void => {
    if (graceTimer === undefined) return;
    timers.clear(graceTimer);
    graceTimer = undefined;
  };

  const close = (card: BridgedHoverCard): void => {
    if (visible !== card) return;
    cancelGrace();
    visible = undefined;
    card.hide();
  };

  const aimsAt = (card: BridgedHoverCard): boolean => {
    const from = trail[0];
    const to = trail[trail.length - 1];
    if (
      from === undefined ||
      to === undefined ||
      to.at < from.at ||
      to.at - from.at > staleMs
    ) {
      return false;
    }
    const now = timers.now?.();
    if (now !== undefined && (now < to.at || now - to.at > staleMs)) return false;
    const rect = card.getRect?.();
    return (
      rect !== undefined &&
      rect.right > rect.left &&
      pointerAimsAtRect(from, to, rect)
    );
  };

  const leaveTrigger = (card: BridgedHoverCard): void => {
    if (visible !== card) return;
    cancelGrace();
    graceTimer = timers.set(() => {
      graceTimer = undefined;
      close(card);
    }, graceMs);
  };

  return {
    enterTrigger(card, trigger, hoverDelayMs) {
      const current = visible;
      if (current === card) {
        cancelGrace();
        if (trigger === undefined || card.showsFor?.(trigger) !== false) {
          return 0;
        }
      }
      if (current === undefined) return hoverDelayMs;
      if (aimsAt(current)) return hoverDelayMs;
      return Math.min(swapRestMs, hoverDelayMs);
    },
    pointerMoved(point, at) {
      // Prune stale or backward-clocked entries so a pre-pause sample cannot
      // poison fresh aiming moves.
      while (
        trail.length > 0 &&
        (at < trail[0]!.at || at - trail[0]!.at > staleMs)
      ) {
        trail.shift();
      }
      // Collapse consecutive duplicate coordinates (e.g. paired mouseover +
      // mousemove at the same point) so they don't evict the prior distinct
      // sample and collapse `from === to`.
      const last = trail[trail.length - 1];
      if (last !== undefined && last.x === point.x && last.y === point.y) {
        last.at = at;
      } else {
        trail.push({ x: point.x, y: point.y, at });
        if (trail.length > 3) trail.shift();
      }
      if (visible !== undefined && graceTimer !== undefined && aimsAt(visible)) {
        leaveTrigger(visible);
      }
    },
    keep(card) {
      if (visible === card) cancelGrace();
    },
    isShowing(card) {
      return visible === card;
    },
    isAimingAtVisible(card) {
      return visible === card && aimsAt(card);
    },
    shown(card) {
      const current = visible;
      if (current === card) return;
      cancelGrace();
      visible = card;
      current?.hide();
    },
    hidden(card) {
      if (visible !== card) return;
      cancelGrace();
      visible = undefined;
      trail.length = 0;
    },
    leaveTrigger,
    enterCard(card) {
      if (visible === card) cancelGrace();
    },
    leaveCard: leaveTrigger,
    reset() {
      cancelGrace();
      visible = undefined;
      trail.length = 0;
    }
  };
}

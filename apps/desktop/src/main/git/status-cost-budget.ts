/**
 * Background `git status` reads are paced by what they cost, not only by the
 * clock. A checkout whose status took 16s (an 800k-file monorepo) re-read every
 * 30s keeps a core busy a third of the time while it is merely on screen; the
 * same 30s for a 50ms status is noise. So the gap before the next background
 * read is at least the last measured status duration times a factor: a factor
 * of 50 caps that row at ~2% of one core, 10 at ~10%.
 *
 * Cheap checkouts are unaffected (50 × 50ms = 2.5s, below every poll period).
 * A checkout never measured yet is not held back: the first read is what
 * measures it.
 */

/** Rows that are only on screen: at most ~2% of a core each. */
export const VISIBLE_STATUS_GAP_FACTOR = 50;
/**
 * The selected worktree, and a visible row whose refs just moved: the user is
 * looking at it or something just changed, so ~10% of a core.
 */
export const ACTIVE_STATUS_GAP_FACTOR = 10;

/** Milliseconds a background read must wait after the last one, by cost. */
export function statusCostGapMs(
  lastStatusDurationMs: number | null | undefined,
  factor: number
): number {
  if (
    lastStatusDurationMs === null ||
    lastStatusDurationMs === undefined ||
    !Number.isFinite(lastStatusDurationMs) ||
    lastStatusDurationMs <= 0
  ) {
    return 0;
  }
  return lastStatusDurationMs * factor;
}

/**
 * Admission for a timer- or focus-driven read of one worktree: `tryStart`
 * answers whether this trigger may run Git now, and records the start when it
 * may. Explicit user actions (Fetch, Pull, commit) do not go through this.
 */
export class StatusCostBudget {
  private readonly lastStart = new Map<string, number>();

  constructor(
    private readonly costMs: (worktreeId: string) => number | null,
    private readonly factor: number,
    private readonly now: () => number = Date.now,
    /**
     * When the worktree was last read by anything (its cached snapshot's
     * time), so a read the visible-row refresher or an operation just took
     * counts against this budget too.
     */
    private readonly lastReadAt: (worktreeId: string) => number | null = () => null
  ) {}

  /**
   * `factor` overrides the budget's own for one trigger: a window regaining
   * focus passes 1, so returning to PwrGit still refreshes unless a read
   * started within the last measured status duration (one still running).
   */
  tryStart(worktreeId: string, factor: number = this.factor): boolean {
    const at = this.now();
    // A stamp later than now means the wall clock stepped back (a manual
    // change, a VM resumed). It proves nothing about a recent read, and
    // waiting for the clock to catch up could stall refreshes for hours.
    const usable = (stamp: number | null | undefined): number | null =>
      stamp === null || stamp === undefined || !Number.isFinite(stamp) || stamp > at
        ? null
        : stamp;
    const own = usable(this.lastStart.get(worktreeId));
    const other = usable(this.lastReadAt(worktreeId));
    const last = own === null ? other : other === null ? own : Math.max(own, other);
    if (
      last !== null &&
      at - last < statusCostGapMs(this.costMs(worktreeId), factor)
    ) {
      return false;
    }
    this.lastStart.set(worktreeId, at);
    return true;
  }
}

/**
 * The selected worktree's budget. One active refresh runs the state status
 * and the -uall change-set status, so it is charged for both
 * (`CheckoutCostTracker.getActiveRefreshCostMs`), and a read any refresher
 * just took (the cached snapshot's time) counts as a start.
 */
export function createActiveStatusBudget(deps: {
  tracker: { getActiveRefreshCostMs: (worktreeId: string) => number | null };
  lastReadAt: (worktreeId: string) => number | null;
  now?: () => number;
}): StatusCostBudget {
  return new StatusCostBudget(
    (worktreeId) => deps.tracker.getActiveRefreshCostMs(worktreeId),
    ACTIVE_STATUS_GAP_FACTOR,
    deps.now ?? Date.now,
    deps.lastReadAt
  );
}

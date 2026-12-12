import {
  canonicalForgeHostname,
  CONTRIBUTION_CAPABILITIES,
  contributionCoverageGap,
  contributionRangeDates,
  dayStart,
  localContributionDate,
  shiftContributionDate,
  type ContributionAccountScope,
  type ContributionEvent,
  type ContributionIdentity,
  type ContributionCoverage,
  type ContributionSyncMode,
  type ContributionLedger,
  type ContributionProgress,
  type ContributionBlockedOrganization,
  type ContributionRepo,
  type ContributionSnapshot,
  type ContributionWindow,
  type ForgeKind
} from "@pwrgit/shared";
import {
  CONTRIBUTION_RETENTION_MS,
  ContributionLedgerStore,
  isRepoDormantForWindow,
  type ContributionRetryTargets
} from "./contribution-ledger";
import type { DB } from "../persistence/db";
import type { ForgeHosts } from "./hosts";
import {
  GitHubContributionProvider,
  ContributionNodeMissingError,
  ContributionRateLimitError,
  ContributionSsoError,
  type ContributionProvider
} from "./github/contribution-provider";
import { logMain } from "../logs";
import { delay } from "../util/timing";

class ContributionDriftError extends Error {}

const MAX_STAGE_DRIFT_RETRIES = 2;
const MAX_AUTHORED_HEAD_RECONCILES = 5;
const MAX_AUTHORED_HEAD_PAGES = 5;
const MAX_AUTHORED_HEAD_NODES = 500;
/** How long a PR GitHub answered without (a null node) waits to be asked again. */
const LINES_UNANSWERED_RETRY_MS = 6 * 3_600_000;

function findMergeCloseEventIds(
  events: readonly ContributionEvent[],
  mergeIndex: number,
  anyMergeAt: number | null,
  scalarMergeAt: number | null
): Set<string> {
  const ids = new Set<string>();
  const mergeFloor =
    anyMergeAt !== null && scalarMergeAt !== null
      ? Math.min(anyMergeAt, scalarMergeAt)
      : (anyMergeAt ?? scalarMergeAt);
  if (mergeFloor === null) return ids;
  let lastReopenIdx = -1;
  let lastReopenAt = -Infinity;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.kind === "reopened") {
      const at = Date.parse(event.at);
      if (at > lastReopenAt || (at === lastReopenAt && i > lastReopenIdx)) {
        lastReopenAt = at;
        lastReopenIdx = i;
      }
    }
  }
  const afterMerge: ContributionEvent[] = [];
  let trailingBefore: ContributionEvent | null = null;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.kind !== "closed") continue;
    const at = Date.parse(event.at);
    const isAfterMerge =
      anyMergeAt !== null
        ? at > anyMergeAt || (at === anyMergeAt && i > mergeIndex)
        : at >= mergeFloor;
    if (isAfterMerge) {
      afterMerge.push(event);
    } else {
      const isAfterLastReopen =
        at > lastReopenAt || (at === lastReopenAt && i > lastReopenIdx);
      if (isAfterLastReopen && mergeFloor - at <= 5_000) {
        trailingBefore = event;
      }
    }
  }
  for (const event of afterMerge) ids.add(event.id);
  // If GitHub stamped the merge's accompanying ClosedEvent slightly before
  // MergedEvent/mergedAt (with no subsequent reopen and no post-merge close),
  // recognize it as the merge-close event rather than an unmerged close.
  if (afterMerge.length === 0 && trailingBefore) ids.add(trailingBefore.id);
  return ids;
}

function reconcileCompletedLifecycle(
  row: ContributionSnapshot["records"][number],
  lifecycle: NonNullable<ContributionSnapshot["records"][number]["lifecycle"]>,
  events: ContributionEvent[]
): ContributionEvent[] {
  const updatedAtMs = Date.parse(lifecycle.updatedAt);
  const allMerges = events.filter((event) => event.kind === "merged");
  if (allMerges.length > 1)
    throw new Error(
      "PR history must contain exactly one terminal merge event for a merged PR."
    );
  const anyMergeEvent = allMerges[0];
  const mergeIndex = anyMergeEvent ? events.indexOf(anyMergeEvent) : -1;
  const anyMergeAt = anyMergeEvent ? Date.parse(anyMergeEvent.at) : null;
  const scalarMergeAt = row.mergedAt !== null ? Date.parse(row.mergedAt) : null;
  if (anyMergeAt !== null) {
    let closedAfterMerge = 0;
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!;
      if (event.kind === "merged") continue;
      const at = Date.parse(event.at);
      if (at < anyMergeAt || (at === anyMergeAt && i < mergeIndex)) continue;
      if (event.kind === "closed") {
        // GitHub emits an accompanying ClosedEvent for every merge, often 1s
        // after MergedEvent. Allow at most one such merge-close event.
        closedAfterMerge++;
        if (closedAfterMerge <= 1) continue;
      }
      throw new Error(
        "PR lifecycle contains a state transition after its terminal merge event."
      );
    }
  }
  const mergeCloseIds = findMergeCloseEventIds(
    events,
    mergeIndex,
    anyMergeAt,
    scalarMergeAt
  );
  let mergeEvent: (typeof allMerges)[number] | undefined;
  if (row.mergedAt !== null) {
    if (allMerges.length !== 1)
      throw new Error(
        "PR history must contain exactly one terminal merge event for a merged PR."
      );
    mergeEvent = allMerges[0];
  } else {
    const mergesAtSnapshot = allMerges.filter(
      (event) => Date.parse(event.at) <= updatedAtMs
    );
    if (mergesAtSnapshot.length > 0)
      throw new ContributionDriftError(
        "PR lifecycle changed since authored inventory was read. Refresh to collect a consistent snapshot."
      );
  }
  let state: "OPEN" | "CLOSED" | "MERGED" = "OPEN";
  const transitions = events
    .map((event) =>
      event.kind === "merged" && row.mergedAt
        ? { ...event, at: row.mergedAt }
        : event
    )
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const includedIds = new Set<string>();
  let nextIndex = 0;
  for (; nextIndex < transitions.length; nextIndex++) {
    const event = transitions[nextIndex]!;
    if (Date.parse(event.at) > updatedAtMs) break;
    if (mergeCloseIds.has(event.id)) continue;
    includedIds.add(event.id);
    state =
      event.kind === "closed"
        ? "CLOSED"
        : event.kind === "merged"
          ? "MERGED"
          : "OPEN";
  }
  if (row.mergedAt && Date.parse(row.mergedAt) <= updatedAtMs)
    state = "MERGED";
  // GitHub writes ClosedEvent/ReopenedEvent rows separately from pull.updatedAt,
  // so a PR's final transition can land a few seconds after updatedAt/closedAt.
  // Only consume events in that lag window when the <= updatedAt replay has not
  // yet reached lifecycle.state (never when state already matches).
  if (state !== lifecycle.state && lifecycle.state !== "MERGED") {
    const closedAtMs = lifecycle.closedAt
      ? Date.parse(lifecycle.closedAt)
      : -Infinity;
    const lagLimitMs = Math.max(updatedAtMs, closedAtMs) + 5_000;
    for (; nextIndex < transitions.length; nextIndex++) {
      const event = transitions[nextIndex]!;
      const at = Date.parse(event.at);
      if (at > lagLimitMs) break;
      if (mergeCloseIds.has(event.id) || event.kind === "merged") continue;
      includedIds.add(event.id);
      state = event.kind === "closed" ? "CLOSED" : "OPEN";
      if (state === lifecycle.state) break;
    }
  }
  if (state !== lifecycle.state)
    throw new ContributionDriftError(
      "Lifecycle history does not reconcile with the PR's recorded state. Refresh to collect a consistent snapshot."
    );
  if (mergeEvent) includedIds.add(mergeEvent.id);
  return events.filter(
    (event) => !mergeCloseIds.has(event.id) && includedIds.has(event.id)
  );
}

function assertEventCap(
  records: Iterable<ContributionSnapshot["records"][number]>
): void {
  let eventCount = 0;
  for (const row of records) eventCount += row.lifecycle?.events.length ?? 0;
  if (eventCount > 50_000)
    throw new Error(
      "Lifecycle metadata exceeds the 50,000-event storage limit. Select a shorter range."
    );
}

function pruneAuthoredOnlyRecords(snapshot: ContributionSnapshot): void {
  const start = Date.parse(snapshot.window.start);
  const end = Date.parse(snapshot.window.end);
  const viewerId = snapshot.identity.id;
  snapshot.records = snapshot.records.filter((row) => {
    if (row.author !== viewerId) return true;
    const mergedAt = row.mergedAt ? Date.parse(row.mergedAt) : NaN;
    return (
      row.mergedBy === viewerId &&
      row.repo.source !== "authored_inventory" &&
      mergedAt >= start &&
      mergedAt < end
    );
  });
}

const PROVIDERS: Record<
  ForgeKind,
  ((host: string) => ContributionProvider) | null
> = {
  github: (host) => new GitHubContributionProvider(host),
  gitlab: null,
  gitcafe: null
};
const REPO_CAP = 10_000,
  RECORD_CAP = 20_000,
  ACTIVATION_PAGE_CAP = 1_000;
const accountKey = ({ profileId, host, viewerId }: ContributionAccountScope) =>
  JSON.stringify([profileId, host, viewerId]);

export function newContributionSnapshot(profileId: string, identity: ContributionIdentity, window: ContributionWindow): ContributionSnapshot {
  return {
      version: 1,
      profileId,
      identity,
      window,
      status: "collecting",
      startedAt: new Date().toISOString(),
      refreshedAt: null,
      repos: [],
      records: [],
      organizations: [],
      inventoryComplete: false,
      inventoryExpected: null,
      inventoryReceived: 0,
      inventorySeen: [],
      organizationsComplete: false,
      repoCursor: null,
      orgCursor: null,
      repoIndex: 0,
      prCursor: null,
      pages: 0,
      retryAt: null,
      issues: [],
      authoredInventory: {
        cursor: null,
        expected: null,
        received: 0,
        seen: [],
        complete: false
      }
    };
}

export class ContributionService {
  private readonly ledger: ContributionLedgerStore;
  private readonly ledgerJobs = new Map<string, { controller: AbortController; done: Promise<ContributionLedger | null> }>();
  /** Stops the account's running pass, if any. Saved progress stays as a
   *  checkpoint, so the next sync resumes it. */
  async cancelLedger(scope: ContributionAccountScope): Promise<void> {
    this.validateLocalScope(scope.profileId, scope.host);
    const job = this.ledgerJobs.get(accountKey(scope));
    job?.controller.abort();
    await job?.done.catch(() => undefined);
  }
  private activeLedger: Promise<ContributionLedger | null> | undefined;
  private readonly waitingLedgers = new Set<() => void>();
  constructor(
    private readonly db: DB,
    private readonly hosts: Pick<ForgeHosts, "kindFor" | "isEnabled">,
    private readonly providerFor: (
      kind: ForgeKind,
      host: string
    ) => ContributionProvider | null = (kind, host) =>
      PROVIDERS[kind]?.(host) ?? null,
    private readonly pause: (signal: AbortSignal) => Promise<void> = (signal) =>
      delay(150, { signal })
  ) {
    this.ledger = new ContributionLedgerStore(db);
  }
  protected validateLocalScope(profileId: string, host: string): void {
    if (!this.db.prepare("SELECT 1 FROM profiles WHERE id = ?").get(profileId))
      throw new Error("This analytics profile no longer exists.");
    if (canonicalForgeHostname(host) !== host)
      throw new Error("Analytics requires a canonical forge host.");
  }
  protected provider(profileId: string, host: string): ContributionProvider {
    this.validateLocalScope(profileId, host);
    if (!this.hosts.isEnabled(host).enabled)
      throw new Error(
        "Enable this forge host in Settings before collecting analytics."
      );
    const kind = this.hosts.kindFor(host).kind;
    const provider = kind ? this.providerFor(kind, host) : null;
    if (!provider)
      throw new Error(
        "Contribution analytics is not available for this forge."
      );
    return provider;
  }
  savedHosts(profileId: string) {
    return this.ledger.savedHosts(profileId).map(host => {
      this.validateLocalScope(profileId, host);
      const { kind } = this.hosts.kindFor(host);
      return { host, enabled: kind === null ? false : CONTRIBUTION_CAPABILITIES[kind] && this.hosts.isEnabled(host).enabled };
    });
  }
  /** The running line pass, per account; `readLedger` reports it as progress. */
  private readonly lineProgress = new Map<string, ContributionProgress>();
  /** When GitHub last answered a line-count batch without one of its PRs
   *  (a null node: lost access, SSO, deleted), per account. The attempt is
   *  remembered, never a count, so the PR is asked again after a while. */
  private readonly linesUnanswered = new Map<string, Map<string, number>>();
  ledgerProgress(scope: ContributionAccountScope): ContributionProgress | null {
    this.validateLocalScope(scope.profileId, scope.host);
    return this.lineProgress.get(accountKey(scope)) ?? null;
  }
  readLedger(scope: ContributionAccountScope): ContributionLedger | null {
    this.validateLocalScope(scope.profileId, scope.host);
    const ledger = this.ledger.read(scope, this.ledgerJobs.has(accountKey(scope)));
    const progress = this.lineProgress.get(accountKey(scope));
    return ledger && progress ? { ...ledger, progress } : ledger;
  }
  openLedger(scope: ContributionAccountScope, identity: ContributionIdentity): ContributionLedger | null {
    this.validateLocalScope(scope.profileId, scope.host);
    if (identity.id !== scope.viewerId || identity.host !== scope.host)
      throw new Error("Saved contributions account identity did not match.");
    this.ledger.migrate(scope, identity);
    return this.readLedger(scope);
  }
  findLedger(profileId: string, host: string, login?: string): ContributionLedger | null {
    this.validateLocalScope(profileId, host);
    const viewerId = this.ledger.latestViewer(profileId, host, login);
    if (viewerId) return this.readLedger({ profileId, host, viewerId });
    const legacy = this.ledger.latestLegacyIdentity(profileId, host, login);
    return legacy ? this.openLedger({ profileId, host, viewerId: legacy.id }, legacy) : null;
  }
  async verifyLedger(profileId: string, host: string) {
    const identity = await this.provider(profileId, host).verify(new AbortController().signal);
    if (identity.host !== host) throw new Error("Forge identity did not match the requested host.");
    const scope = { profileId, host, viewerId: identity.id };
    return { identity, ledger: this.openLedger(scope, identity) };
  }

  syncLedger(
    scope: ContributionAccountScope,
    mode: ContributionSyncMode,
    timezone: string,
    requested?: ContributionCoverage
  ): Promise<ContributionLedger | null> {
    const key = accountKey(scope);
    const existing = this.ledgerJobs.get(key);
    if (existing && !existing.controller.signal.aborted) return existing.done;
    const controller = new AbortController();
    // A queued account can withdraw without waiting for another profile's
    // network call. Once admitted, keep the turn until the provider unwinds.
    const turn = new Promise<void>((resolve) => {
      const withdraw = () => {
        this.waitingLedgers.delete(start);
        resolve();
      };
      const start = () => {
        this.waitingLedgers.delete(start);
        controller.signal.removeEventListener("abort", withdraw);
        this.activeLedger = done;
        resolve();
      };
      this.waitingLedgers.add(start);
      controller.signal.addEventListener("abort", withdraw, { once: true });
    });
    const done: Promise<ContributionLedger | null> = turn.then(async () => {
      if (controller.signal.aborted) return null;
      const ledger = await this.collectLedger(scope, mode, timezone, controller.signal, requested);
      if (!ledger || controller.signal.aborted) return ledger;
      await this.landLines(scope, ledger, controller.signal);
      // The job is over once this returns, so read it as not running.
      return controller.signal.aborted ? ledger : this.ledger.read(scope);
    }).finally(() => {
      if (this.ledgerJobs.get(key)?.done === done) this.ledgerJobs.delete(key);
      if (this.activeLedger === done) {
        this.activeLedger = undefined;
        this.waitingLedgers.values().next().value?.();
      }
    });
    this.ledgerJobs.set(key, { controller, done });
    if (!this.activeLedger) this.waitingLedgers.values().next().value?.();
    return done;
  }

  /**
   * After a sync: add line counts to saved pull requests that lack them, then
   * read direct commits. Best effort: a failure is logged and leaves counts
   * unknown (never 0); PR totals are already saved either way.
   */
  private async landLines(
    scope: ContributionAccountScope,
    ledger: ContributionLedger,
    signal: AbortSignal
  ): Promise<void> {
    const key = accountKey(scope);
    const started = Date.now();
    let filled = 0,
      skipped = 0,
      asked = 0,
      direct: number | null = null;
    try {
      const provider = this.provider(scope.profileId, scope.host);
      const unanswered = this.linesUnanswered.get(key) ?? new Map<string, number>();
      this.linesUnanswered.set(key, unanswered);
      const rowKey = (row: { repoId: string; id: string }) => `${row.repoId}\n${row.id}`;
      const missing = this.ledger
        .missingLines(scope)
        .filter((row) => (unanswered.get(rowKey(row)) ?? -Infinity) < started - LINES_UNANSWERED_RETRY_MS);
      asked = missing.length;
      if (provider.lines && missing.length) {
        const lines = provider.lines.bind(provider);
        let completed = 0,
          failedInARow = 0;
        this.lineProgress.set(key, { stage: "lines", completed, total: missing.length });
        // GitHub sometimes refuses a whole batch (a 502 while it diffs one
        // huge PR). Halve a refused batch until one PR is left, and skip a
        // PR that fails alone: its count stays unknown, and the attempt is
        // remembered like an unanswered PR's so it is not asked every pass.
        // Several lone failures in a row mean GitHub itself is refusing
        // (sign-in, outage), so the fill stops; direct commits are still read.
        const fill = async (batch: typeof missing): Promise<void> => {
          signal.throwIfAborted();
          let counts: Awaited<ReturnType<typeof lines>>;
          try {
            counts = await lines(ledger.identity, batch.map((row) => row.id), signal);
          } catch (cause) {
            if (signal.aborted || cause instanceof ContributionRateLimitError) throw cause;
            if (batch.length > 1) {
              const half = Math.ceil(batch.length / 2);
              await fill(batch.slice(0, half));
              await fill(batch.slice(half));
              return;
            }
            skipped++;
            unanswered.set(rowKey(batch[0]!), Date.now());
            if (++failedInARow >= 5) throw cause;
            completed += batch.length;
            this.lineProgress.set(key, { stage: "lines", completed, total: missing.length });
            return;
          }
          // Outside the try: a database failure is not GitHub refusing.
          const updates = batch.flatMap((row) => {
            const found = counts.get(row.id);
            if (!found) unanswered.set(rowKey(row), Date.now());
            return found ? [{ ...row, ...found }] : [];
          });
          this.ledger.updateLines(scope, updates);
          filled += updates.length;
          failedInARow = 0;
          completed += batch.length;
          this.lineProgress.set(key, { stage: "lines", completed, total: missing.length });
        };
        try {
          for (let start = 0; start < missing.length; start += 100)
            await fill(missing.slice(start, start + 100));
        } catch (cause) {
          if (signal.aborted || cause instanceof ContributionRateLimitError) throw cause;
          logMain("warn", "contributions", "line counts stopped; unknown counts stay unknown",
            cause instanceof Error ? cause.message : String(cause));
        }
      }
      const scan = this.ledger.commitScan(scope);
      const now = Date.now();
      const from = ledger.coveredFrom;
      if (
        provider.defaultBranchCommits &&
        from &&
        (!scan || Date.parse(scan.through) < now - 10 * 60_000 || scan.from > from)
      ) {
        this.lineProgress.set(key, { stage: "commits", completed: 0, total: null });
        // Re-read two weeks back: a commit pushed late keeps its commit date.
        const since =
          scan && scan.from <= from
            ? new Date(Math.max(Date.parse(from), Date.parse(scan.through) - 14 * 86_400_000)).toISOString()
            : from;
        const until = new Date(now).toISOString();
        const { commits, repoIds } = await provider.defaultBranchCommits(
          ledger.identity,
          since,
          until,
          signal,
          (completed, total) => this.lineProgress.set(key, { stage: "commits", completed, total })
        );
        signal.throwIfAborted();
        this.ledger.saveCommits(scope, { from: since, through: until, repoIds }, commits);
        direct = commits.length;
      }
    } catch (cause) {
      if (!signal.aborted)
        logMain("warn", "contributions", "line pass stopped; unknown counts stay unknown",
          cause instanceof Error ? cause.message : String(cause));
    } finally {
      this.lineProgress.delete(key);
      if (asked || direct !== null)
        logMain(
          "info",
          "contributions",
          `line pass ${signal.aborted ? "cancelled" : "ended"} after ${Math.round((Date.now() - started) / 1000)}s: ` +
            `${filled} of ${asked} PR line counts filled` +
            (skipped ? ` (${skipped} skipped after GitHub refused them)` : "") +
            (direct === null ? "; direct commits not read" : `; ${direct} direct commits`)
        );
    }
  }

  private async collectLedger(
    scope: ContributionAccountScope,
    mode: ContributionSyncMode,
    timezone: string,
    signal: AbortSignal,
    requested?: ContributionCoverage,
    driftRetried = false
  ): Promise<ContributionLedger | null> {
    signal.throwIfAborted();
    this.validateLocalScope(scope.profileId, scope.host);
    const saved = this.ledger.read(scope);
    const now = new Date();
    const end = now.toISOString();
    const floor = new Date(+now - CONTRIBUTION_RETENTION_MS).toISOString();
    const today = localContributionDate(now, timezone);
    if (saved?.retryAt && Date.parse(saved.retryAt) > +now)
      throw new ContributionRateLimitError(saved.retryAt);
    const resume = this.ledger.checkpoint(scope);
    const resumePass =
      mode !== "rebuild" &&
      Boolean(
        resume &&
          (resume.mode === mode || mode === "automatic" || mode === "refresh")
      );
    let bounds: ContributionCoverage = { start: dayStart(contributionRangeDates("90", timezone, now).startDate, timezone), end };
    // Keep the old cursor when the window has been shut across multiple days.
    const settle = !saved?.settledAt ||
      localContributionDate(new Date(saved.settledAt), timezone) !== today;
    const settleStart = dayStart(shiftContributionDate(today, -1), timezone);
    const blocked = saved?.blockedOrganizations ?? [];
    const blockedIds = saved?.blockedRepoIds ?? [];
    const scopedRetry = mode === "retry-sso" && saved?.partialFrom && saved.syncedThrough &&
      !blocked.some(org => !org.id && !org.login) && Boolean(blockedIds.length || blocked.length);
    const retryTargets = resumePass ? resume!.retryTargets : scopedRetry
      ? { organizations: blocked, repositories: blockedIds } : undefined;
    const isIncremental = Boolean(saved?.syncedThrough) && mode !== "backfill" && mode !== "rebuild";
    if (isIncremental && saved?.syncedThrough) {
      const overlap = new Date(Date.parse(saved.syncedThrough) - 10 * 60_000).toISOString();
      bounds.start = settle && settleStart < overlap ? settleStart : overlap;
      if (mode === "recheck" || mode === "retry-sso") {
        const week = dayStart(shiftContributionDate(today, -7), timezone);
        if (week < bounds.start) bounds.start = week;
      }
      if ((settle || mode === "recheck" || mode === "retry-sso") && saved.partialFrom && saved.partialFrom < bounds.start)
        bounds.start = saved.partialFrom;
    }
    if (retryTargets && saved?.partialFrom && saved.syncedThrough)
      bounds = { start: saved.partialFrom, end: saved.syncedThrough };
    if (mode === "rebuild") bounds.start = saved?.coverage[0]?.start ?? bounds.start;
    if (mode === "backfill" && !resumePass) {
      if (!requested || !saved?.syncedThrough ||
          !Number.isFinite(Date.parse(requested.start)) || !Number.isFinite(Date.parse(requested.end)))
        return saved;
      const from = new Date(requested.start).toISOString();
      const to = new Date(requested.end).toISOString();
      const gap = contributionCoverageGap(saved.coverage, {
        start: from < floor ? floor : from,
        end: to < saved.syncedThrough ? to : saved.syncedThrough
      });
      if (!gap) return saved;
      bounds = gap;
    }
    if (bounds.start < floor) bounds.start = floor;
    if (bounds.start >= bounds.end) return saved;
    const provider = this.provider(scope.profileId, scope.host);
    const identity = await provider.verify(signal).catch((cause: unknown) => {
      if (signal.aborted) return null;
      throw cause;
    });
    if (!identity || signal.aborted) return null;
    if (identity.id !== scope.viewerId || identity.host !== scope.host)
      throw new Error("The active account changed. Reconnect Contributions.");
    const window = {
      ...bounds, timezone: "UTC",
      startDate: bounds.start.slice(0, 10), endDate: bounds.end.slice(0, 10)
    };
    const snapshot = resumePass ? resume!.snapshot : newContributionSnapshot(scope.profileId, identity, window);
    const activeMode = resumePass ? resume!.mode : mode === "retry-sso" && !retryTargets ? "recheck" : mode;
    // A checkpoint keeps its original ordering, even if it already committed
    // partial records from the first pass. Persist that ordering with it.
    const needsFullAuthored = !saved?.authoredComplete && (settle || mode === "recheck" || mode === "retry-sso");
    const recentFirst = resumePass ? resume!.recentFirst : isIncremental && !needsFullAuthored;
    snapshot.identity = identity;
    snapshot.status = "collecting";
    snapshot.accessibleComplete = false;
    snapshot.issues = [];
    snapshot.retryAt = null;
    // Between daily settles, a top-up reads only repositories pushed since its
    // start. Settle, Re-check, Rebuild and Backfill still sweep everything,
    // which also catches anything a push-ordered read could ever miss.
    if (!resumePass && provider.pushedSince && isIncremental && !settle && !retryTargets &&
        recentFirst && (mode === "automatic" || mode === "refresh"))
      snapshot.recentOnly = true;
    // Pushed-order and updated-order pagination are not stable across
    // interruptions: an item updated while paused moves ahead of the cursor.
    if (resumePass && snapshot.recentOnly && !snapshot.inventoryComplete)
      snapshot.repoCursor = null;
    if (resumePass && snapshot.prCursor !== null)
      snapshot.prCursor = null;
    if (
      resumePass &&
      recentFirst &&
      !snapshot.authoredInventory.complete &&
      !snapshot.authoredInventory.exhausted &&
      snapshot.authoredInventory.cursor !== null
    ) {
      snapshot.authoredInventory = {
        cursor: null,
        expected: null,
        received: 0,
        seen: [],
        complete: false
      };
      pruneAuthoredOnlyRecords(snapshot);
      if (!snapshot.blockedRepoIds?.length && snapshot.inventoryComplete)
        snapshot.blockedOrganizations = [];
    }
    let nextCheckpoint = 0;
    const checkpoint = (snapshot: ContributionSnapshot) => {
      // Persist streamed progress without reserializing an unchanged account
      // after every repository in a burst of batched first pages.
      if (signal.aborted || (snapshot.status === "collecting" && Date.now() < nextCheckpoint)) return;
      this.ledger.saveCheckpoint(scope, { mode: activeMode, snapshot, recentFirst, ...(retryTargets ? { retryTargets } : {}) });
      nextCheckpoint = Date.now() + 750;
    };
    checkpoint(snapshot);
    const outcome = await this.collect(scope, snapshot, provider, signal, checkpoint, recentFirst, retryTargets);
    if (signal.aborted || !this.db.prepare("SELECT 1 FROM profiles WHERE id=?").get(scope.profileId)) return null;
    let ledger: ContributionLedger | null;
    if (outcome.staleCheckpoint) {
      this.ledger.clearCheckpoint(scope);
      if (!driftRetried) {
        const retryRequested =
          activeMode === "backfill"
            ? (requested ?? {
                start: snapshot.window.start,
                end: snapshot.window.end
              })
            : requested;
        ledger = await this.collectLedger(
          scope,
          activeMode,
          timezone,
          signal,
          retryRequested,
          true
        );
      } else {
        // Do not persist unverified partial records when discarding the checkpoint
        // after repeated drift, or incomplete lifecycles would be orphaned.
        snapshot.records = [];
        this.ledger.commit(scope, snapshot, activeMode,
          activeMode !== "backfill" && activeMode !== "retry-sso" &&
            (snapshot.window.start <= settleStart || !saved?.syncedThrough), recentFirst, retryTargets);
        this.ledger.clearCheckpoint(scope);
        ledger = this.ledger.read(scope);
      }
    } else {
      this.ledger.commit(scope, snapshot, activeMode,
        activeMode !== "backfill" && activeMode !== "retry-sso" &&
          (snapshot.window.start <= settleStart || !saved?.syncedThrough), recentFirst, retryTargets);
      ledger = this.ledger.read(scope);
    }
    // A resumed pass keeps its frozen end. Once it lands, carry on to now, so
    // Refresh after a cancelled pass never stops short of the present.
    if (resumePass && mode !== "backfill" && mode !== "retry-sso" &&
        !this.ledger.checkpoint(scope) && ledger?.accessibleComplete &&
        (!ledger.syncedThrough || ledger.syncedThrough < end))
      return this.collectLedger(scope, mode, timezone, signal);
    return ledger;
  }

  async clearLedger(scope: ContributionAccountScope): Promise<void> {
    this.validateLocalScope(scope.profileId, scope.host);
    const job = this.ledgerJobs.get(accountKey(scope));
    job?.controller.abort();
    // Abort fences checkpoint and commit writes. Clear before yielding so a
    // restart cannot plan an incremental sync from coverage about to vanish.
    this.ledger.clear(scope);
    this.linesUnanswered.delete(accountKey(scope));
    await job?.done.catch(() => undefined);
  }
  protected async collect(
    scope: Pick<ContributionAccountScope, "profileId" | "host">,
    snapshot: ContributionSnapshot,
    provider: ContributionProvider,
    signal: AbortSignal,
    save: (snapshot: ContributionSnapshot) => void,
    recentFirst = false,
    retryTargets?: ContributionRetryTargets
  ): Promise<{ staleCheckpoint: boolean }> {
    let activationPages = 0;
    let stage = "Repository discovery";
    let issueRepoId: string | null = null;
    let staleCheckpoint = false;
    const startedAt = Date.now();
    const request = async () => {
      signal.throwIfAborted();
      if (++activationPages > ACTIVATION_PAGE_CAP)
        throw new Error(
          "This pass reached its 1,000-page budget. Resume to continue the same frozen range."
        );
      await this.pause(signal);
      signal.throwIfAborted();
      this.provider(scope.profileId, scope.host);
    };
    const addBlocked = (
      organizations: ContributionBlockedOrganization[],
      repo?: ContributionRepo
    ) => {
      const known = organizations.filter((org) => org.id || org.login);
      if (repo?.ownerKind === "organization")
        known.push({ id: repo.ownerId, login: repo.owner });
      const entries = known.length ? known : [{ id: null, login: null }];
      snapshot.blockedOrganizations ??= [];
      for (const org of entries) {
        const existing = snapshot.blockedOrganizations.find((item) =>
          org.login && item.login
            ? item.login.toLowerCase() === org.login.toLowerCase()
            : item.id === org.id && item.login === org.login
        );
        if (!existing) snapshot.blockedOrganizations.push(org);
      }
    };
    const blocked = (repo: ContributionRepo) =>
      repo.ownerKind === "organization" &&
      snapshot.blockedOrganizations?.some(
        (org) => org.login?.toLowerCase() === repo.owner.toLowerCase()
      );
    const skipRepo = () => {
      if (!snapshot.repoRetry || snapshot.repoIndex < snapshot.repoRetry.index)
        snapshot.repoRetry = {
          index: snapshot.repoIndex,
          cursor: snapshot.prCursor
        };
      snapshot.blockedRepoIds ??= [];
      const id = snapshot.repos[snapshot.repoIndex]!.id;
      if (!snapshot.blockedRepoIds.includes(id))
        snapshot.blockedRepoIds.push(id);
      snapshot.repoIndex++;
      snapshot.prCursor = null;
      save(snapshot);
    };
    const inventorySso = (cause: unknown) => {
      if (!(cause instanceof ContributionSsoError) || signal.aborted)
        throw cause;
      addBlocked(cause.organizations);
      snapshot.issues.push({
        repoId: null,
        message: `${stage}: ${cause.message}`
      });
      save(snapshot);
    };
    const nextCursor = (
      previous: string | null,
      next: string | null,
      more: boolean
    ) => {
      if (more && (!next || previous === next))
        throw new Error(
          "The forge repeated a pagination cursor; coverage is incomplete."
        );
      return more ? next : null;
    };
    try {
      if (snapshot.recentOnly && provider.pushedSince) {
        stage = "Recently pushed repositories";
        try {
          while (!snapshot.inventoryComplete) {
            await request();
            const page = await provider.pushedSince(
              snapshot.identity,
              snapshot.window.start,
              snapshot.repoCursor,
              signal
            );
            const repos = new Map(snapshot.repos.map((repo) => [repo.id, repo]));
            for (const repo of page.nodes)
              repos.set(repo.id, { ...repo, source: "affiliated" });
            if (repos.size > REPO_CAP)
              throw new Error(
                "Repository inventory exceeds the 10,000-repository storage limit."
              );
            snapshot.repos = [...repos.values()];
            snapshot.repoCursor = nextCursor(snapshot.repoCursor, page.cursor, page.more);
            snapshot.inventoryComplete = !page.more;
            snapshot.pages++;
            save(snapshot);
          }
          snapshot.organizationsComplete = true;
        } catch (cause) {
          inventorySso(cause);
        }
        stage = "Repository discovery";
      } else {
        let repoDriftRetries = 0;
        const resetRepoDiscovery = () => {
          const referenced = new Set(
            snapshot.records.map((record) => record.repo.id)
          );
          snapshot.repos = snapshot.repos.filter(
            (repo) =>
              repo.source === "authored_inventory" || referenced.has(repo.id)
          );
          snapshot.inventoryComplete = false;
          snapshot.inventoryExpected = null;
          snapshot.inventoryReceived = 0;
          snapshot.inventorySeen = [];
          snapshot.repoCursor = null;
          snapshot.repoIndex = 0;
          snapshot.prCursor = null;
          delete snapshot.repoRetry;
          snapshot.blockedRepoIds = [];
          save(snapshot);
        };
        try {
          while (!snapshot.inventoryComplete) {
            await request();
            const page = await provider.repositories(
              snapshot.identity,
              snapshot.repoCursor,
              signal
            );
            try {
              if (
                page.totalCount === undefined ||
                (snapshot.inventoryExpected !== null &&
                  snapshot.inventoryExpected !== page.totalCount)
              )
                throw new ContributionDriftError(
                  "Repository inventory count changed or was unavailable. Refresh to rediscover coverage."
                );
              const repos = new Map(snapshot.repos.map((repo) => [repo.id, repo]));
              const seen = new Set(snapshot.inventorySeen);
              const positions = new Map(
                snapshot.repos.map((repo, index) => [repo.id, index])
              );
              let nextRepoIndex = snapshot.repoIndex;
              for (const repo of page.nodes) {
                if (seen.has(repo.id))
                  throw new ContributionDriftError(
                    "Repository inventory repeated a node ID. Refresh to rediscover coverage."
                  );
                seen.add(repo.id);
                if (repos.get(repo.id)?.source === "authored_inventory")
                  nextRepoIndex = Math.min(nextRepoIndex, positions.get(repo.id)!);
                repos.set(repo.id, { ...repo, source: "affiliated" });
              }
              if (repos.size > REPO_CAP)
                throw new Error(
                  "Repository inventory exceeds the 10,000-repository storage limit."
                );
              const cursor = nextCursor(
                snapshot.repoCursor,
                page.cursor,
                page.more
              );
              const received = snapshot.inventoryReceived + page.nodes.length;
              if (
                seen.size !== received ||
                received > page.totalCount ||
                (!page.more && received !== page.totalCount)
              )
                throw new ContributionDriftError(
                  "Repository inventory count does not match received nodes. Coverage is incomplete."
                );
              snapshot.inventoryExpected = page.totalCount;
              snapshot.inventoryReceived = received;
              snapshot.inventorySeen = [...seen];
              snapshot.repos = [...repos.values()];
              snapshot.records = snapshot.records.map((record) => ({
                ...record,
                repo: repos.get(record.repo.id)!
              }));
              // Authored-only entries may already have been passed without a merger
              // scan. Promotion must revisit them, preserving repository order.
              if (nextRepoIndex < snapshot.repoIndex) {
                snapshot.repoIndex = nextRepoIndex;
                snapshot.prCursor = null;
                if (snapshot.blockedRepoIds)
                  snapshot.blockedRepoIds = snapshot.blockedRepoIds.filter(
                    (id) => positions.get(id)! < nextRepoIndex
                  );
              }
              snapshot.repoCursor = cursor;
              snapshot.inventoryComplete = !page.more;
              snapshot.pages++;
              save(snapshot);
            } catch (cause) {
              if (
                cause instanceof ContributionDriftError &&
                page.totalCount !== undefined &&
                repoDriftRetries < MAX_STAGE_DRIFT_RETRIES
              ) {
                repoDriftRetries++;
                resetRepoDiscovery();
                continue;
              }
              throw cause;
            }
          }
        } catch (cause) {
          inventorySso(cause);
        }
      }
      stage = "Organization discovery";
      try {
        while (!snapshot.organizationsComplete) {
          await request();
          const page = await provider.organizations(
            snapshot.identity,
            snapshot.orgCursor,
            signal
          );
          const cursor = nextCursor(snapshot.orgCursor, page.cursor, page.more);
          snapshot.organizations = [
            ...new Set([...snapshot.organizations, ...page.nodes])
          ];
          snapshot.orgCursor = cursor;
          snapshot.organizationsComplete = !page.more;
          snapshot.pages++;
          save(snapshot);
        }
      } catch (cause) {
        inventorySso(cause);
      }
      const records = new Map(
        snapshot.records.map((row) => [
          JSON.stringify([row.repo.id, row.id]),
          row
        ])
      );
      const retryRepoIds = new Set(retryTargets?.repositories);
      const retryOwnerIds = new Set(retryTargets?.organizations.map(org => org.id));
      const retryLogins = new Set(retryTargets?.organizations.map(org => org.login?.toLowerCase()));
      const inRetry = (repo: ContributionRepo) => !retryTargets || retryRepoIds.has(repo.id) ||
        retryOwnerIds.has(repo.ownerId) || retryLogins.has(repo.owner.toLowerCase());
      if (retryTargets && snapshot.inventoryComplete) {
        const present = new Set(snapshot.inventorySeen);
        const unresolved = retryTargets.repositories.filter(id => !present.has(id));
        if (unresolved.length) {
          snapshot.blockedRepoIds = unresolved;
          addBlocked(retryTargets.organizations);
        }
      }
      const collectRepoPulls = async () => {
        stage = "Repository PR collection";
        const isDormant = (repo: ContributionRepo) =>
          isRepoDormantForWindow(repo, snapshot.window.start);
        let prefetched = new Map<string, Awaited<ReturnType<ContributionProvider["pulls"]>>>();
        let singlePageThrough = -1;
        while (snapshot.repoIndex < snapshot.repos.length) {
          const repo = snapshot.repos[snapshot.repoIndex]!;
          issueRepoId = repo.id;
          if (!inRetry(repo)) {
            snapshot.repoIndex++;
            continue;
          }
          if (blocked(repo)) {
            skipRepo();
            continue;
          }
          // External authored activity is already complete from viewer.pullRequests.
          // Do not scan tens of thousands of unrelated PRs in contributed projects.
          if (repo.source === "authored_inventory") {
            snapshot.repoIndex++;
            save(snapshot);
            continue;
          }
          // A merge always pushes to its base branch, so a repository untouched
          // since before the window start cannot hold a merge inside the window.
          if (isDormant(repo)) {
            snapshot.repoIndex++;
            snapshot.prCursor = null;
            continue;
          }
          let page: Awaited<ReturnType<ContributionProvider["pulls"]>>;
          let usedPrefetch = false;
          try {
            if (!snapshot.prCursor && !prefetched.has(repo.id) &&
                provider.firstMergedPages && snapshot.repoIndex > singlePageThrough) {
              const batch: ContributionRepo[] = [];
              let batchLastIndex = snapshot.repoIndex;
              for (
                let idx = snapshot.repoIndex;
                idx < snapshot.repos.length && batch.length < 20;
                idx++
              ) {
                const candidate = snapshot.repos[idx]!;
                if (
                  inRetry(candidate) &&
                  candidate.source !== "authored_inventory" &&
                  !blocked(candidate) &&
                  !isDormant(candidate)
                ) {
                  batch.push(candidate);
                  batchLastIndex = idx;
                }
              }
              if (batch.length > 1) {
                await request();
                try {
                  prefetched = await provider.firstMergedPages(snapshot.identity, batch, signal);
                } catch (cause) {
                  if (
                    !(
                      cause instanceof ContributionSsoError ||
                      cause instanceof ContributionNodeMissingError
                    ) ||
                    signal.aborted
                  )
                    throw cause;
                  // Re-read this batch individually to attribute the SSO refusal or missing repo.
                  singlePageThrough = batchLastIndex;
                }
              }
            }
            const cached = snapshot.prCursor ? undefined : prefetched.get(repo.id);
            if (cached) {
              usedPrefetch = true;
              page = cached;
              prefetched.delete(repo.id);
            } else {
              await request();
              page = await provider.pulls(snapshot.identity, repo, snapshot.prCursor, signal);
            }
          } catch (cause) {
            if (!(cause instanceof ContributionSsoError) || signal.aborted)
              throw cause;
            addBlocked(cause.organizations, repo);
            skipRepo();
            continue;
          }
          // Process the entire page before applying the UPDATED_AT stop boundary.
          const cursor = nextCursor(snapshot.prCursor, page.cursor, page.more);
          const additions = page.nodes.filter(
            (row) =>
              row.mergedAt &&
              Date.parse(row.mergedAt) >= Date.parse(snapshot.window.start) &&
              Date.parse(row.mergedAt) < Date.parse(snapshot.window.end) &&
              row.mergedBy === snapshot.identity.id
          );
          const unseen = new Map(additions.map(row => [JSON.stringify([row.repo.id, row.id]), row]));
          for (const id of unseen.keys()) if (records.has(id)) unseen.delete(id);
          if (records.size + unseen.size > RECORD_CAP)
            throw new Error(
              "Matching metadata exceeds the 20,000-PR storage limit. Select a shorter range."
            );
          for (const [id, row] of unseen) records.set(id, row);
          if (unseen.size) snapshot.records = [...records.values()];
          if (
            !page.more ||
            (page.oldestUpdatedAt !== null &&
              Date.parse(page.oldestUpdatedAt) <
                Date.parse(snapshot.window.start))
          ) {
            snapshot.repoIndex++;
            snapshot.prCursor = null;
          } else snapshot.prCursor = cursor;
          snapshot.pages++;
          if (!usedPrefetch || prefetched.size === 0 || snapshot.prCursor !== null)
            save(snapshot);
        }
      };
      if (recentFirst) await collectRepoPulls();

      // Direct lifetime author inventory covers personal/external projects without search indexing.
      stage = "Authored PR inventory";
      let authoredDriftRetries = 0;
      let authoredHeadReconciles = 0;
      const ingestAuthoredNode = (
        row: ContributionSnapshot["records"][number],
        seen: Set<string>,
        repos: Map<string, ContributionRepo>,
        additions: Map<string, ContributionSnapshot["records"][number]>
      ) => {
        if (row.author !== snapshot.identity.id || !row.lifecycle)
          throw new Error(
            "An authored inventory node does not belong to the verified viewer."
          );
        if (seen.has(row.id))
          throw new ContributionDriftError(
            "Authored inventory repeated a PR node ID. Restart discovery."
          );
        seen.add(row.id);
        const repo = repos.get(row.repo.id) ?? {
          ...row.repo,
          source: "authored_inventory" as const
        };
        repos.set(repo.id, repo);
        row.repo = repo;
        const mergedAt = row.mergedAt ? Date.parse(row.mergedAt) : NaN;
        if (
          Date.parse(row.lifecycle.createdAt) <
            Date.parse(snapshot.window.end) &&
          (!row.mergedAt || mergedAt >= Date.parse(snapshot.window.start))
        ) {
          if (
            Date.parse(row.lifecycle.updatedAt) <
              Date.parse(snapshot.window.start) &&
            row.lifecycle.state === "CLOSED"
          ) {
            row.lifecycle.frozenState = row.lifecycle.state;
            row.lifecycle.events = [];
            row.lifecycle.cursor = null;
            delete row.lifecycle.expected;
            row.lifecycle.complete = true;
          } else if (
            row.lifecycle.expected !== undefined &&
            row.lifecycle.cursor === null
          ) {
            try {
              row.lifecycle.events = reconcileCompletedLifecycle(
                row,
                row.lifecycle,
                row.lifecycle.events
              );
              row.lifecycle.complete = true;
            } catch {
              // If inline timelineItems disagrees with scalar PR fields, fall
              // back to the authoritative timelines() read rather than aborting
              // authored discovery.
              row.lifecycle.events = [];
              row.lifecycle.cursor = null;
              delete row.lifecycle.expected;
              row.lifecycle.complete = false;
            }
          }
          additions.set(JSON.stringify([row.repo.id, row.id]), row);
        }
      };
      const reconcileAuthoredHead = async (): Promise<boolean> => {
        const inventory = snapshot.authoredInventory;
        const headId = inventory.seen[0];
        if (
          recentFirst ||
          (inventory.skipped ?? 0) > 0 ||
          inventory.expected === null ||
          !headId ||
          authoredHeadReconciles >= MAX_AUTHORED_HEAD_RECONCILES
        )
          return false;
        const existingSeen = new Set(inventory.seen);
        const added: ContributionSnapshot["records"][number][] = [];
        const addedIds = new Set<string>();
        let headCursor: string | null = null;
        let headExpected: number | null = null;
        let foundHead = false;
        let headPages = 0;
        while (headPages < MAX_AUTHORED_HEAD_PAGES) {
          await request();
          const headPage = await provider.authored(
            snapshot.identity,
            headCursor,
            signal,
            false
          );
          headPages++;
          if (headPage.totalCount === undefined || (headPage.skipped ?? 0) > 0)
            return false;
          if (headExpected === null) headExpected = headPage.totalCount;
          else if (headExpected !== headPage.totalCount) return false;
          for (const row of headPage.nodes) {
            if (row.id === headId) {
              foundHead = true;
              break;
            }
            if (existingSeen.has(row.id) || addedIds.has(row.id)) return false;
            addedIds.add(row.id);
            added.push(row);
            if (added.length > MAX_AUTHORED_HEAD_NODES) return false;
          }
          if (foundHead) break;
          if (!headPage.more) return false;
          headCursor = nextCursor(headCursor, headPage.cursor, headPage.more);
        }
        if (
          !foundHead ||
          headExpected === null ||
          headExpected !== inventory.expected + added.length
        )
          return false;
        const seen = new Set(inventory.seen);
        const repos = new Map(snapshot.repos.map((repo) => [repo.id, repo]));
        const additions = new Map(records);
        for (const row of added)
          ingestAuthoredNode(row, seen, repos, additions);
        if (seen.size > RECORD_CAP || additions.size > RECORD_CAP)
          throw new Error(
            "Authored inventory exceeds the 20,000-PR metadata limit."
          );
        if (repos.size > REPO_CAP)
          throw new Error(
            "Authored repositories exceed the 10,000-repository limit."
          );
        assertEventCap(additions.values());
        snapshot.repos = [...repos.values()];
        inventory.expected = headExpected;
        inventory.received += added.length;
        inventory.seen = [...added.map((row) => row.id), ...inventory.seen];
        records.clear();
        for (const [id, row] of additions) records.set(id, row);
        snapshot.records = [...records.values()];
        snapshot.pages += headPages;
        authoredHeadReconciles++;
        save(snapshot);
        return true;
      };
      const resetAuthoredDiscovery = () => {
        snapshot.authoredInventory = {
          cursor: null,
          expected: null,
          received: 0,
          seen: [],
          complete: false
        };
        if (!recentFirst && snapshot.repoIndex === 0) {
          records.clear();
          snapshot.records = [];
        } else {
          snapshot.records = [...records.values()];
          pruneAuthoredOnlyRecords(snapshot);
          records.clear();
          for (const row of snapshot.records)
            records.set(JSON.stringify([row.repo.id, row.id]), row);
        }
        save(snapshot);
      };
      try {
        while (
          !snapshot.authoredInventory.complete &&
          !snapshot.authoredInventory.exhausted
        ) {
          await request();
          const inventory = snapshot.authoredInventory;
          const page = await provider.authored(
            snapshot.identity,
            inventory.cursor,
            signal,
            recentFirst
          );
          try {
            if (
              page.totalCount === undefined ||
              (inventory.expected !== null &&
                inventory.expected !== page.totalCount)
            ) {
              if (
                page.totalCount !== undefined &&
                inventory.expected !== null &&
                page.totalCount > inventory.expected &&
                page.totalCount - inventory.expected <= MAX_AUTHORED_HEAD_NODES &&
                (await reconcileAuthoredHead())
              )
                continue;
              throw new ContributionDriftError(
                "Authored inventory count changed or was unavailable. Restart discovery."
              );
            }
            const seen = new Set(inventory.seen),
              repos = new Map(snapshot.repos.map((repo) => [repo.id, repo]));
            const additions = new Map(records);
            for (const row of page.nodes)
              ingestAuthoredNode(row, seen, repos, additions);
            const skipped = page.skipped ?? 0;
            if (!Number.isSafeInteger(skipped) || skipped < 0)
              throw new Error(
                "GitHub returned invalid skipped authored coverage."
              );
            const skippedTotal = (inventory.skipped ?? 0) + skipped;
            const received = inventory.received + page.nodes.length;
            if (
              received + skippedTotal > page.totalCount ||
              (!page.more &&
                (received + skippedTotal !== page.totalCount ||
                  seen.size !== received))
            )
              throw new ContributionDriftError(
                "Authored inventory count does not match distinct received PRs."
              );
            if (
              seen.size + skippedTotal > RECORD_CAP ||
              additions.size > RECORD_CAP
            )
              throw new Error(
                "Authored inventory exceeds the 20,000-PR metadata limit."
              );
            if (repos.size > REPO_CAP)
              throw new Error(
                "Authored repositories exceed the 10,000-repository limit."
              );
            assertEventCap(additions.values());
            const cursor = nextCursor(inventory.cursor, page.cursor, page.more);
            snapshot.repos = [...repos.values()];
            if (skipped) {
              inventory.retry ??= {
                cursor: inventory.cursor,
                seenCount: inventory.seen.length
              };
              addBlocked(page.blockedOrganizations ?? []);
            }
            inventory.skipped = skippedTotal;
            // When scanning by updatedAt, validate the prefix and process the
            // whole boundary page before stopping. A skipped SSO entry can
            // conceal a newer PR and must keep accessible coverage partial.
            const boundaryReached = recentFirst && !skippedTotal && page.oldestUpdatedAt &&
              Date.parse(page.oldestUpdatedAt) < Date.parse(snapshot.window.start);
            inventory.exhausted = !page.more || Boolean(boundaryReached);
            inventory.cursor = cursor;
            inventory.expected = page.totalCount;
            inventory.received = received;
            inventory.seen = [...seen];
            inventory.complete = inventory.exhausted && skippedTotal === 0;
            records.clear();
            for (const [id, row] of additions) records.set(id, row);
            snapshot.records = [...records.values()];
            snapshot.pages++;
            save(snapshot);
          } catch (cause) {
            if (
              cause instanceof ContributionDriftError &&
              page.totalCount !== undefined &&
              authoredDriftRetries < MAX_STAGE_DRIFT_RETRIES
            ) {
              authoredDriftRetries++;
              resetAuthoredDiscovery();
              continue;
            }
            throw cause;
          }
        }
      } catch (cause) {
        inventorySso(cause);
      }
      if (!recentFirst) await collectRepoPulls();
      stage = "Authored PR lifecycle collection";
      // Lifecycle requests span repositories; a refusal cannot be assigned to one.
      issueRepoId = null;
      let singleTimelineRemaining = 0;
      const timelineDriftRetries = new Map<string, number>();
      while (true) {
        const blockedLifecycles = new Set(snapshot.blockedLifecycleIds);
        const batchSize = singleTimelineRemaining > 0 ? 1 : 25;
        const pending = snapshot.records
          .filter(
            (row) =>
              row.lifecycle &&
              !row.lifecycle.complete &&
              !blocked(row.repo) &&
              !blockedLifecycles.has(row.id)
          )
          .slice(0, batchSize);
        if (!pending.length) break;
        await request();
        let pages: Awaited<ReturnType<ContributionProvider["timelines"]>>;
        try {
          pages = await provider.timelines(snapshot.identity, pending, signal);
        } catch (cause) {
          if (
            !(
              cause instanceof ContributionSsoError ||
              cause instanceof ContributionNodeMissingError
            ) ||
            signal.aborted
          )
            throw cause;
          // Isolate only the refused or missing-node batch before blaming an org or restarting.
          if (pending.length > 1) {
            singleTimelineRemaining = pending.length;
            continue;
          }
          if (cause instanceof ContributionNodeMissingError) throw cause;
          if (singleTimelineRemaining > 0) singleTimelineRemaining--;
          addBlocked(cause.organizations, pending[0]!.repo);
          snapshot.blockedLifecycleIds ??= [];
          snapshot.blockedLifecycleIds.push(pending[0]!.id);
          save(snapshot);
          continue;
        }
        if (singleTimelineRemaining > 0) singleTimelineRemaining--;
        if (pages.length !== pending.length)
          throw new Error("Some PR lifecycle histories were not returned.");
        const updates = pending.map((row) => {
          const page = pages.find((page) => page.id === row.id),
            lifecycle = row.lifecycle!;
          if (!page) throw new Error("PR lifecycle history was unavailable.");
          const expected = lifecycle.expected ?? page.filteredCount;
          const cursor = nextCursor(lifecycle.cursor, page.cursor, page.more);
          const events = new Map(
            lifecycle.events.map((event) => [event.id, event])
          );
          for (const event of page.events) {
            if (events.has(event.id))
              throw new ContributionDriftError(
                "PR lifecycle history repeated an event ID."
              );
            events.set(event.id, event);
          }
          if (
            events.size > expected ||
            (!page.more && events.size !== expected)
          ) {
            const retries = timelineDriftRetries.get(row.id) ?? 0;
            if (lifecycle.cursor !== null && retries < MAX_STAGE_DRIFT_RETRIES) {
              timelineDriftRetries.set(row.id, retries + 1);
              const { expected: _dropped, ...rest } = lifecycle;
              return {
                row,
                lifecycle: {
                  ...rest,
                  events: [],
                  complete: false,
                  cursor: null
                }
              };
            }
            throw new ContributionDriftError(
              "PR lifecycle count does not match the initial filtered event count. Refresh to collect a consistent snapshot."
            );
          }
          if (events.size > 2000)
            throw new Error("A PR exceeds the 2,000 lifecycle event limit.");
          let persistedEvents = [...events.values()];
          if (!page.more)
            persistedEvents = reconcileCompletedLifecycle(
              row,
              lifecycle,
              persistedEvents
            );
          return {
            row,
            lifecycle: {
              ...lifecycle,
              events: persistedEvents,
              complete: !page.more,
              cursor,
              expected
            }
          };
        });
        const eventCount =
          snapshot.records.reduce(
            (sum, row) => sum + (row.lifecycle?.events.length ?? 0),
            0
          ) +
          updates.reduce(
            (sum, update) =>
              sum +
              update.lifecycle.events.length -
              update.row.lifecycle!.events.length,
            0
          );
        if (eventCount > 50_000)
          throw new Error(
            "Lifecycle metadata exceeds the 50,000-event storage limit. Select a shorter range."
          );
        for (const update of updates) update.row.lifecycle = update.lifecycle;
        snapshot.pages++;
        save(snapshot);
      }
      signal.throwIfAborted();
      snapshot.accessibleComplete = true;
      snapshot.status =
        snapshot.inventoryComplete &&
        snapshot.organizationsComplete &&
        snapshot.authoredInventory.complete &&
        !snapshot.blockedOrganizations?.length &&
        !snapshot.blockedRepoIds?.length &&
        !snapshot.blockedLifecycleIds?.length
          ? "complete"
          : "partial";
      if (snapshot.status === "complete")
        snapshot.refreshedAt = new Date().toISOString();
    } catch (cause) {
      snapshot.status = signal.aborted ? "canceled" : "partial";
      staleCheckpoint =
        !signal.aborted &&
        (cause instanceof ContributionDriftError ||
          cause instanceof ContributionNodeMissingError);
      snapshot.issues.push({
        repoId: issueRepoId,
        message: `${stage}: ${
          cause instanceof Error
            ? cause.message
            : "Collection stopped; coverage is incomplete."
        }`
      });
      snapshot.retryAt =
        cause instanceof ContributionRateLimitError ? cause.retryAt : null;
    }
    logMain(
      snapshot.status === "partial" ? "warn" : "info",
      "contributions",
      `collection ${snapshot.status} after ${Math.round((Date.now() - startedAt) / 1000)}s: ${snapshot.repoIndex}/${snapshot.repos.length} repositories, ${snapshot.pages} pages, ${snapshot.records.length} PRs`,
      ...(snapshot.issues[0] ? [snapshot.issues[0].message] : [])
    );
    // A profile deletion cascades snapshots; an in-flight read must not recreate it.
    if (
      this.db.prepare("SELECT 1 FROM profiles WHERE id=?").get(scope.profileId)
    )
      save(snapshot);
    return { staleCheckpoint };
  }
  abortProfile(profileId: string): void {
    for (const [key, job] of this.ledgerJobs) {
      if ((JSON.parse(key) as string[])[0] === profileId) job.controller.abort();
    }
  }
  stop(): void {
    for (const job of this.ledgerJobs.values()) job.controller.abort();
  }
  async settled(): Promise<void> {
    await Promise.allSettled([this.activeLedger, ...[...this.ledgerJobs.values()].map((job) => job.done)]);
  }
}

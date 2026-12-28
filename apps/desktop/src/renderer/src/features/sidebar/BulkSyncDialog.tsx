import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from "react";
import type {
  BulkSyncForkMode,
  BulkSyncMode,
  BulkSyncProgress,
  BulkSyncRepoResult,
  BulkSyncRemoteResult,
  BulkSyncSummary,
  BulkSyncWorktreeResult,
  Repo
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { readMovedOnAnswer, readPullChoice } from "../graph/pull-choice";
import { displayPath } from "../../lib/platform";
import { useModal } from "../../lib/useModal";
import {
  hoverTooltip,
  useViewportTooltip,
  type TooltipHandle
} from "../../lib/useViewportTooltip";
import { MinimizeGlyph } from "../../lib/MinimizeGlyph";
import { BulkSyncStatus, type BulkSyncStatusPhase } from "./BulkSyncStatus";
import { BulkSyncToast } from "./BulkSyncToast";
import type { BulkSyncView, FetchScope } from "./bulk-sync-prefs";
import {
  countOutcomes,
  finishedCount,
  type BulkSyncLiveProgress
} from "./bulk-sync-progress";

type RepoProgress =
  | {
      phase: "running";
      detail?: string;
      worktreePath?: string | undefined;
      totalWorktrees?: number | undefined;
      remotes: BulkSyncRemoteResult[];
      checked: number;
      worktrees: BulkSyncWorktreeResult[];
    }
  | { phase: "complete"; result: BulkSyncRepoResult };

function showWorktree(result: BulkSyncWorktreeResult): boolean {
  return result.outcome !== "skipped" || result.reason !== "detached_head";
}

// Keep the mutable index private to the event stream. A burst of completions
// should build at most one array of visible results per repository read.
class WorktreeProgress {
  private readonly checked = new Set<string>();
  private readonly visible = new Map<string, BulkSyncWorktreeResult>();
  private snapshot: BulkSyncWorktreeResult[] | undefined;

  record(result: BulkSyncWorktreeResult) {
    const id = result.worktreeId;
    this.checked.add(id);
    // Replacing a result also moves it to the end of the recent list.
    if (this.visible.delete(id)) this.snapshot = undefined;
    if (showWorktree(result)) {
      this.visible.set(id, result);
      this.snapshot = undefined;
    }
  }

  read() {
    return {
      checked: this.checked.size,
      worktrees: this.snapshot ??= Array.from(this.visible.values())
    };
  }
}

function applyRepoProgress(previous: RepoProgress | undefined, event: BulkSyncProgress): RepoProgress | undefined {
  if (event.phase === "repo_started") {
    return { phase: "running", remotes: [], checked: 0, worktrees: [] };
  }
  if (event.phase === "repo_completed" && event.result !== undefined) {
    return { phase: "complete", result: event.result };
  }
  if (event.phase !== "repo_progress" || previous?.phase === "complete") return previous;

  const state = previous?.phase === "running"
    ? previous
    : { phase: "running" as const, remotes: [], checked: 0, worktrees: [] };
  const { detail, worktreePath, remoteResult } = event;
  return {
    ...state,
    ...(detail === undefined ? {} : { detail, worktreePath }),
    totalWorktrees: event.totalWorktrees ?? state.totalWorktrees,
    remotes: remoteResult === undefined ? state.remotes : [
      ...state.remotes.filter((remote) => remote.remote !== remoteResult.remote),
      remoteResult
    ]
  };
}

/** A run retains the latest details for expansion. The collapsed surfaces
 * subscribe to changes in repository state, counts, and the active path. */
function createLiveProgress(initialTotal: number) {
  const byRepo = new Map<string, RepoProgress>();
  const pending = new Map<string, WorktreeProgress>();
  const summaryListeners = new Set<() => void>();
  const detailListeners = new Set<() => void>();
  let detailFrame: number | null = null;
  let summaryVersion = 0;
  let detailVersion = 0;
  let completed = 0;
  let total = initialTotal;
  let newestStarted: string | null = null;
  return {
    repo(id: string) {
      const state = byRepo.get(id);
      const index = pending.get(id);
      if (state?.phase !== "running" || !index) return state;
      const { checked, worktrees } = index.read();
      if (state.checked === checked && state.worktrees === worktrees) return state;
      const snapshot = { ...state, checked, worktrees };
      byRepo.set(id, snapshot);
      return snapshot;
    },
    get completed() { return completed; },
    get total() { return total; },
    get newestStarted() { return newestStarted; },
    getSummaryVersion: () => summaryVersion,
    getDetailVersion: () => detailVersion,
    subscribeSummary: (listener: () => void) => {
      summaryListeners.add(listener);
      return () => { summaryListeners.delete(listener); };
    },
    subscribeDetails: (listener: () => void) => {
      detailListeners.add(listener);
      return () => {
        detailListeners.delete(listener);
        if (detailListeners.size === 0 && detailFrame !== null) {
          cancelAnimationFrame(detailFrame);
          detailFrame = null;
        }
      };
    },
    accept(event: BulkSyncProgress) {
      let summaryChanged = completed !== event.completedRepos || total !== event.totalRepos;
      completed = event.completedRepos;
      total = event.totalRepos;
      let detailChanged = false;
      const { repoId } = event;
      if (repoId !== undefined) {
        if (event.phase === "repo_started" && newestStarted !== repoId) {
          newestStarted = repoId;
          summaryChanged = true;
        }
        const previous = byRepo.get(repoId);
        const next = applyRepoProgress(previous, event);
        if (next !== previous && next !== undefined) {
          if (next.phase === "complete" || event.phase === "repo_started") {
            pending.delete(repoId);
          } else if (event.worktreeResult !== undefined) {
            const index = pending.get(repoId) ?? new WorktreeProgress();
            index.record(event.worktreeResult);
            pending.set(repoId, index);
          }
          byRepo.set(repoId, next);
          detailChanged = true;
          summaryChanged ||= previous?.phase !== next.phase ||
            (previous.phase === "complete" && next.phase === "complete" &&
              previous.result.outcome !== next.result.outcome);
        }
      }
      if (!summaryChanged && !detailChanged) return;
      detailVersion++;
      if (summaryChanged) {
        summaryVersion++;
        for (const listener of summaryListeners) listener();
      }
      // Keep snapshots current for expansion, but publish progress to the
      // repository list once per frame, even across separate IPC deliveries.
      if (detailListeners.size > 0 && detailFrame === null) {
        detailFrame = requestAnimationFrame(() => {
          detailFrame = null;
          for (const listener of detailListeners) listener();
        });
      }
    }
  };
}

const WORKTREE_REASON: Record<
  NonNullable<BulkSyncWorktreeResult["reason"]>,
  string
> = {
  dirty: "uncommitted changes",
  conflicts: "unresolved conflicts",
  detached_head: "detached HEAD",
  no_head: "no commit",
  no_upstream: "no upstream",
  in_progress: "Git operation in progress",
  diverged: "diverged",
  ahead: "local branch ahead",
  authentication: "authentication required",
  fetch_failed: "upstream fetch failed",
  upstream_not_fetched: "upstream not fetched",
  ref_case_collision: "upstream branch name collision",
  unsafe_state: "state changed or could not be verified",
  merge_failed: "fast-forward failed",
  fork_push_failed: "fork push failed",
  cancelled: "cancelled"
};

function repoSummary(result: BulkSyncRepoResult, mode: BulkSyncMode): string {
  if (result.message !== undefined) return result.message;
  if (mode === "fetch") {
    const fetched = result.remotes.filter((remote) => remote.outcome === "fetched").length;
    const failed = result.remotes.filter((remote) => remote.outcome === "failed").length;
    const skipped = result.remotes.filter((remote) => remote.outcome === "skipped").length;
    const cancelled = result.remotes.filter(
      (remote) => remote.outcome === "cancelled"
    ).length;
    if (result.remotes.length === 0) return "No configured remotes.";
    return [
      `${fetched} fetched`,
      failed > 0 ? `${failed} failed` : null,
      skipped > 0 ? `${skipped} skipped` : null,
      cancelled > 0 ? `${cancelled} cancelled` : null
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const updated = result.worktrees.filter(
    (worktree) => worktree.outcome === "updated"
  ).length;
  const current = result.worktrees.filter(
    (worktree) => worktree.outcome === "up_to_date"
  ).length;
  const skipped = result.worktrees.filter(
    (worktree) => worktree.outcome === "skipped"
  ).length;
  const failed = result.worktrees.filter(
    (worktree) => worktree.outcome === "failed"
  ).length;
  const cancelled = result.worktrees.filter(
    (worktree) => worktree.outcome === "cancelled"
  ).length;
  return [
    `${updated} updated`,
    `${current} already current`,
    skipped > 0 ? `${skipped} skipped` : null,
    failed > 0 ? `${failed} failed` : null,
    cancelled > 0 ? `${cancelled} cancelled` : null
  ]
    .filter(Boolean)
    .join(" · ");
}

function overallSummary(summary: BulkSyncSummary): string {
  if (summary.mode === "fetch") {
    const { fetched, failed, skipped, cancelled } = summary.counts.remotes;
    return [
      `${fetched} remote${fetched === 1 ? "" : "s"} fetched`,
      failed > 0 ? `${failed} failed` : null,
      skipped > 0 ? `${skipped} skipped` : null,
      cancelled > 0 ? `${cancelled} cancelled` : null
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const { updated, upToDate, nothingToPull, skipped, failed, cancelled } =
    summary.counts.worktrees;
  return [
    `${updated} worktree${updated === 1 ? "" : "s"} updated`,
    `${upToDate} already current`,
    nothingToPull > 0 ? `${nothingToPull} with nothing to pull` : null,
    skipped > 0 ? `${skipped} safely skipped` : null,
    failed > 0 ? `${failed} failed` : null,
    cancelled > 0 ? `${cancelled} cancelled` : null
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Whether a finished run failed anywhere, at the level its summary sentence
 * counts. A fetch reports a broken remote inside a `partial` repository, so
 * repository outcomes alone would draw a green mark beside "1 failed".
 */
function summaryHasFailures(summary: BulkSyncSummary): boolean {
  const nested =
    summary.mode === "fetch"
      ? summary.counts.remotes.failed
      : summary.counts.worktrees.failed;
  return summary.counts.repos.failed + nested > 0;
}

/** Main's own start and finish, so "took" is the run and not the dialog. */
function runDurationMs(summary: BulkSyncSummary): number | null {
  const ms = Date.parse(summary.finishedAt) - Date.parse(summary.startedAt);
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

function repoStatus(
  state: RepoProgress | undefined,
  mode: BulkSyncMode
): string {
  if (state?.phase === "running") {
    return mode === "fetch" ? "Fetching…" : "Checking…";
  }
  if (state?.phase !== "complete") return "Queued";
  return state.result.outcome.replace("_", " ");
}

function RepoResultDetails({ result, includeAll = false }: {
  result: Pick<BulkSyncRepoResult, "remotes" | "worktrees">;
  includeAll?: boolean;
}) {
  const remoteDetails = result.remotes.filter(
    (remote) => includeAll || remote.outcome !== "fetched" || remote.heldBackBranches !== undefined || remote.reason === "prune_failed"
  );
  const worktreeDetails = result.worktrees.filter(
    (worktree) => includeAll || worktree.outcome !== "up_to_date"
  );
  if (remoteDetails.length === 0 && worktreeDetails.length === 0) return null;
  return (
    <ul className="bulk-sync__details">
      {remoteDetails.map((remote) => (
        <li key={`remote:${remote.remote}`}>
          <strong>{remote.remote}</strong>: {remote.message ?? remote.outcome}
        </li>
      ))}
      {worktreeDetails.map((worktree) => {
        const updatedLabel =
          worktree.forkSource === undefined
            ? "fast-forwarded"
            : worktree.beforeHead !== undefined &&
                worktree.beforeHead === worktree.afterHead
              ? `synced with ${worktree.forkSource}`
              : `fast-forwarded from ${worktree.forkSource}`;
        return (
          <li key={worktree.worktreeId}>
            <strong>{worktree.branch}</strong>: {worktree.outcome === "updated"
              ? updatedLabel
              : worktree.outcome === "up_to_date"
                ? "already current"
                : worktree.reason === undefined
                  ? worktree.outcome
                  : WORKTREE_REASON[worktree.reason]}
            {worktree.message === undefined ? "" : ` — ${worktree.message}`}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The status card's second line while a run is live. It is drawn on every
 * render, never only when exactly one repository is in flight: a line that
 * came and went as repositories started and finished moved the bar and the
 * whole list under it, several times a second (layout shift).
 *
 * It names the repository that started last, with a count of the others in
 * flight beside it. Between repositories, when nothing is in flight for a
 * moment, it keeps the last path rather than going blank.
 */
export function livePathLine(
  running: ReadonlyArray<{ id: string; path: string }>,
  newestStartedId: string | null,
  previous: string | null,
  platform: string
): string | null {
  if (running.length === 0) return previous;
  const lead =
    running.find((repo) => repo.id === newestStartedId) ?? running[0]!;
  const others = running.length - 1;
  const path = displayPath(lead.path, platform);
  return others > 0 ? `${path} · +${others} more` : path;
}

/** The run's title, which names its scope. */
export function runTitle(mode: BulkSyncMode, scope: FetchScope = "all"): string {
  if (mode === "soft-pull") {
    return scope === "recent"
      ? "Try to pull recent repositories safely"
      : "Try to pull all safely";
  }
  return scope === "recent"
    ? "Fetch recent repositories"
    : "Fetch all repositories";
}

/** Where a run is drawn. `hidden` is a timed fetch nobody has asked to see. */
export type BulkSyncPresentation = BulkSyncView | "hidden";

/** How long a clean finish stays in the toast before it leaves by itself. */
export const TOAST_DISMISS_MS = 6_000;
/** A finish with failures, or a cancel, stays longer but still leaves: a
 *  repository that fails every run (a deleted remote) otherwise pinned the
 *  toast forever. Sync options → Show last run brings it back. */
export const TOAST_FAILED_DISMISS_MS = 15_000;

const FLY_MS = 300;
const FLY_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * The dialog-to-toast motion (design/Fetch Toast and Scope - UX Review.dc.html,
 * 2b). An empty card flies from the view being left to the view arriving, and
 * the arriving view fades in under it, so the eye follows the run into the
 * corner and back. Scaling the real content instead would stretch its text
 * eight times over on the way. Reduced motion gets the fade alone.
 */
function flyBetween(from: DOMRect, target: HTMLElement): void {
  if (typeof target.animate !== "function") return;
  const reduce =
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  if (reduce) {
    target.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
    return;
  }
  const to = target.getBoundingClientRect();
  if (to.width === 0 || from.width === 0) return;
  const ghost = document.createElement("div");
  ghost.className = "bulk-sync-ghost";
  ghost.setAttribute("aria-hidden", "true");
  document.body.append(ghost);
  const frame = (rect: DOMRect) => ({
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    opacity: 1
  });
  const flight = ghost.animate([frame(from), { ...frame(to), opacity: 0.4 }], {
    duration: FLY_MS,
    easing: FLY_EASING,
    fill: "forwards"
  });
  const land = (): void => ghost.remove();
  flight.onfinish = land;
  flight.oncancel = land;
  target.animate([{ opacity: 0 }, { opacity: 0 }, { opacity: 1 }], {
    duration: FLY_MS + 80,
    easing: "ease-out"
  });
}

/**
 * Fetch all, Fetch recent and Try pull all: one run, drawn as a dialog, a
 * toast, or not at all.
 *
 * The run lives here and not in either view, so minimising the dialog does
 * not stop it. That is why closing is no longer the only way back to the
 * app: while the run is live, Escape and a backdrop click minimise, and the
 * dialog's own button says so. Unmounting this component still cancels the
 * run. Design: `design/Fetch Toast and Scope - UX Review.dc.html`, turn 2.
 */
export function BulkSyncDialog({
  profileId,
  repos,
  repoIds,
  scope = "all",
  mode,
  automatic = false,
  platform,
  view = "dialog",
  autoMinimizeMs = null,
  replay,
  onViewChange,
  onFinished,
  onProgress,
  onClose
}: {
  profileId: string;
  /** The repositories the run covers, for the list drawn before results. */
  repos: Repo[];
  /** Limit the run to these repositories (Fetch recent). */
  repoIds?: string[];
  scope?: FetchScope;
  mode: BulkSyncMode;
  automatic?: boolean;
  platform: string;
  view?: BulkSyncPresentation;
  /** Minimise the dialog by itself after this long, unless the reader has
   *  touched it — the first run's lesson in where the toast lives. */
  autoMinimizeMs?: number | null;
  /** A finished run's summary, reopened from Sync options: drawn as the
   *  finished dialog, with no new operation started. */
  replay?: BulkSyncSummary;
  /** Without it the run has no toast, and Escape closes as it always did. */
  onViewChange?: (view: BulkSyncView) => void;
  onFinished?: (summary: BulkSyncSummary | null) => void;
  /** This run's fold while it is live, for the sync button's face, hover
   *  card and menu hint. Reported hidden too: a timed run draws nothing here,
   *  and the button is then the only place it shows. */
  onProgress?: (progress: BulkSyncLiveProgress) => void;
  onClose: () => void;
}) {
  const tip = useViewportTooltip();
  const tipHandle = useMemo<TooltipHandle>(
    () => ({
      show: tip.show,
      hide: tip.hide,
      hideFrom: tip.hideFrom,
      blurFrom: tip.blurFrom
    }),
    [tip.blurFrom, tip.hide, tip.hideFrom, tip.show]
  );
  const repoSnapshot = useRef(repos).current;
  const repoIdsRef = useRef(repoIds);
  // The repository that started last, and the path line last drawn, so the
  // status card's second line always has something to say. See livePathLine.
  const lastPathRef = useRef<string | null>(null);
  const operationIdRef = useRef("");
  const replayRef = useRef(replay);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [summary, setSummary] = useState<BulkSyncSummary | null>(replay ?? null);
  const [error, setError] = useState<string | null>(null);
  const [progress] = useState(() => createLiveProgress(repoSnapshot.length));
  const showDetails = view === "dialog";
  const progressVersion = useSyncExternalStore(
    showDetails ? progress.subscribeDetails : progress.subscribeSummary,
    showDetails ? progress.getDetailVersion : progress.getSummaryVersion
  );
  const completed = summary?.results.length ?? progress.completed;
  const total = summary?.results.length ?? progress.total;
  // The live clock's origin. The operation launches one microtask after
  // mount, so this is its start to well inside the clock's one-second grain.
  const [startedAt] = useState(() => Date.now());

  useEffect(() => {
    // A reopened run is a record, not an operation.
    if (replayRef.current !== undefined) return;
    let live = true;
    let started = false;
    let settled = false;
    const operationId = crypto.randomUUID();
    operationIdRef.current = operationId;
    const off = subscribe("remote:bulkSyncProgress", (event) => {
      if (live && !settled && event.operationId === operationId) progress.accept(event);
    });
    // StrictMode mounts, cleans up, then mounts an effect again in development.
    // Deferring launch by one microtask lets the throwaway pass disappear
    // without starting and immediately cancelling a real Git operation.
    queueMicrotask(() => {
      if (!live) return;
      started = true;
      const forkModes: Record<string, BulkSyncForkMode> = {};
      if (mode === "soft-pull") {
        for (const repo of repoSnapshot) {
          const choice: BulkSyncForkMode =
            readMovedOnAnswer(repo.id) === "tracked"
              ? "tracked"
              // Without a per-repository choice, honor Sync forks with upstream.
              : readPullChoice(repo.id, "sync");
          if (choice !== "sync") forkModes[repo.id] = choice;
        }
      }
      void dispatch("remote:bulkSync", {
        operationId,
        profileId,
        mode,
        ...(automatic ? { automatic: true } : {}),
        ...(repoIdsRef.current === undefined
          ? {}
          : { repoIds: repoIdsRef.current }),
        ...(Object.keys(forkModes).length === 0 ? {} : { forkModes })
      }).then(
        (result) => {
          settled = true;
          if (!live) return;
          if (result.ok) {
            setSummary(result.value);
          } else {
            setError(result.error.message);
          }
        }
      );
    });
    return () => {
      live = false;
      off();
      if (started && !settled) {
        void dispatch("remote:cancelBulkSync", { operationId });
      }
    };
  }, [automatic, mode, profileId, progress]);

  const ordered = useMemo(
    () =>
      summary === null
        ? repoSnapshot.map((repo) => ({
            repo: { id: repo.id, name: repo.name, path: repo.path },
            progress: progress.repo(repo.id)
          }))
        : summary.results.map((result) => ({
            repo: { id: result.repoId, name: result.name, path: result.path },
            progress: { phase: "complete", result } as const
          })),
    [progress, progressVersion, repoSnapshot, showDetails, summary]
  );
  const running = summary === null && error === null;
  const notice = error ?? (running ? cancelError : null);
  const title = runTitle(mode, scope);
  const runningRepos = ordered.filter(
    ({ progress: state }) => state?.phase === "running"
  );
  const outcomeCounts = countOutcomes(
    ordered.flatMap(({ progress: state }) =>
      state?.phase === "complete" ? [state.result.outcome] : []
    )
  );
  const terminalCount = finishedCount(outcomeCounts);
  const queuedCount = ordered.length - terminalCount - runningRepos.length;
  const operationVerb = mode === "fetch" ? "Fetching" : "Checking";
  const activityTitle = cancelling
    ? "Cancelling after the current Git command…"
    : runningRepos.length > 0
      ? `${operationVerb} ${runningRepos.map(({ repo }) => repo.name).join(", ")}`
      : queuedCount === 0
        ? "Finishing…"
        : "Preparing the next repository…";
  const statusPhase: BulkSyncStatusPhase =
    summary !== null
      ? summary.cancelled
        ? "cancelled"
        : "finished"
      : cancelling
        ? "cancelling"
        : "running";

  const cancel = async (): Promise<void> => {
    setCancelling(true);
    setCancelError(null);
    const result = await dispatch("remote:cancelBulkSync", {
      operationId: operationIdRef.current
    });
    // The cancel request is separate from the operation's own completion.
    if (result.ok && result.value.cancelled) return;
    setCancelling(false);
    if (!result.ok) setCancelError(result.error.message);
  };

  const livePath = livePathLine(
    runningRepos.map(({ repo }) => repo),
    progress.newestStarted,
    lastPathRef.current,
    platform
  );
  lastPathRef.current = livePath;
  const canMinimize = running && onViewChange !== undefined;

  // The surface on screen, so a view change knows where to fly from.
  const surfaceRef = useRef<HTMLElement | null>(null);
  const flyFromRef = useRef<DOMRect | null>(null);
  const setSurface = useCallback((el: HTMLElement | null) => {
    surfaceRef.current = el;
  }, []);
  const switchView = useCallback(
    (next: BulkSyncView) => {
      flyFromRef.current = surfaceRef.current?.getBoundingClientRect() ?? null;
      onViewChange?.(next);
    },
    [onViewChange]
  );
  useLayoutEffect(() => {
    const from = flyFromRef.current;
    flyFromRef.current = null;
    if (from !== null && surfaceRef.current !== null) {
      flyBetween(from, surfaceRef.current);
    }
  }, [view]);

  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  // Primitives only, so a parent re-render that changes nothing reports
  // nothing, and the report cannot loop through the parent's state.
  // While the modal dialog covers the toolbar, omit intermediate path/inFlight
  // churn so the hidden toolbar does not repaint on every repo_started tick;
  // minimizing or running hidden/toast immediately publishes the full live fold.
  const { success, partial, skipped, failed, cancelled } = outcomeCounts;
  const inFlightCount = runningRepos.length;
  const latestProgressRef = useRef<BulkSyncLiveProgress>({
    counts: { success, partial, skipped, failed, cancelled },
    inFlight: inFlightCount,
    queued: queuedCount,
    startedAt,
    path: livePath
  });
  latestProgressRef.current = {
    counts: { success, partial, skipped, failed, cancelled },
    inFlight: inFlightCount,
    queued: queuedCount,
    startedAt,
    path: livePath
  };
  const modalOpen = view === "dialog";
  const toolbarProgressKey = modalOpen
    ? `${success}:${partial}:${skipped}:${failed}:${cancelled}:${inFlightCount > 0 ? 1 : 0}`
    : `${success}:${partial}:${skipped}:${failed}:${cancelled}:${inFlightCount}:${queuedCount}:${livePath ?? ""}`;
  useEffect(() => {
    if (!running || replayRef.current !== undefined) return;
    onProgressRef.current?.(latestProgressRef.current);
  }, [running, startedAt, modalOpen, toolbarProgressKey]);

  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const ended = !running;
  // Once per run: `summary` and the end are set in the same render, and
  // neither changes again.
  useEffect(() => {
    if (ended && replayRef.current === undefined) onFinishedRef.current?.(summary);
  }, [ended, summary]);

  // The first run's dialog minimises itself unless the reader has moved
  // over it or typed in it. Focus is not a signal: the dialog takes focus
  // itself when it opens.
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (
      autoMinimizeMs === null ||
      view !== "dialog" ||
      !canMinimize ||
      touched
    ) {
      return;
    }
    const timer = window.setTimeout(() => switchView("toast"), autoMinimizeMs);
    return () => window.clearTimeout(timer);
  }, [autoMinimizeMs, canMinimize, switchView, touched, view]);

  // A finished toast leaves by itself, and its rail shows the time left: a
  // clean finish soon, a failure or a cancel after longer, since Sync options
  // can show it again. A run that stopped with an error stays. Hovering holds
  // it: the timer banks what is left and resumes from there, as the rail
  // does. Opening the dialog starts it over.
  const [toastHeld, setToastHeld] = useState(false);
  const cleanFinish =
    summary !== null && !summary.cancelled && !summaryHasFailures(summary);
  const dismissMs = cleanFinish ? TOAST_DISMISS_MS : TOAST_FAILED_DISMISS_MS;
  const dismissing = view === "toast" && summary !== null && error === null;
  // `total` is the duration the bank was filled for: the finish decides it
  // in the same render that starts the clock, so a bank filled while the run
  // was live is refilled rather than spent at the wrong length.
  const dismissClock = useRef<{
    total: number;
    remaining: number;
    since: number | null;
  }>({ total: dismissMs, remaining: dismissMs, since: null });
  useEffect(() => {
    if (!dismissing) {
      dismissClock.current = { total: dismissMs, remaining: dismissMs, since: null };
      return;
    }
    if (dismissClock.current.total !== dismissMs) {
      dismissClock.current = { total: dismissMs, remaining: dismissMs, since: null };
    }
    if (toastHeld) return;
    const from = Date.now();
    const { remaining } = dismissClock.current;
    dismissClock.current = { total: dismissMs, remaining, since: from };
    const timer = window.setTimeout(onClose, remaining);
    return () => {
      window.clearTimeout(timer);
      dismissClock.current = {
        total: dismissMs,
        remaining: Math.max(0, remaining - (Date.now() - from)),
        since: null
      };
    };
  }, [dismissing, dismissMs, onClose, toastHeld]);
  const dismissLeft = useCallback((): number => {
    const { remaining, since } = dismissClock.current;
    return Math.max(0, since === null ? remaining : remaining - (Date.now() - since));
  }, []);

  if (view === "hidden") return null;

  if (view === "toast") {
    return (
      <BulkSyncToast
        title={title}
        mode={mode}
        surfaceRef={setSurface}
        phase={statusPhase}
        hasFailures={summary !== null && summaryHasFailures(summary)}
        activity={activityTitle}
        counts={outcomeCounts}
        inFlight={runningRepos.length}
        queued={queuedCount}
        startedAt={startedAt}
        durationMs={summary === null ? null : runDurationMs(summary)}
        error={error}
        cancelError={running ? cancelError : null}
        cancelling={cancelling}
        onExpand={() => switchView("dialog")}
        onCancel={() => void cancel()}
        onDismiss={onClose}
        onHold={setToastHeld}
        countdown={
          dismissing
            ? {
                durationMs: dismissMs,
                paused: toastHeld,
                leftMs: dismissLeft
              }
            : null
        }
      />
    );
  }

  return (
    <ModalSurface
      label={title}
      onSurface={setSurface}
      onTouch={() => setTouched(true)}
      onEscape={canMinimize ? () => switchView("toast") : onClose}
      onBackdrop={
        canMinimize ? () => switchView("toast") : running ? undefined : onClose
      }
      after={tip.tooltipNode}
    >
          <div className="bulk-sync__head">
            <div>
              <h2>{title}</h2>
              <p>
                {mode === "fetch"
                  ? automatic || scope === "recent"
                    ? "Fetch watched branches and up to 20 recently active worktree branches per repository. Local branches stay in place."
                    : "Configured remotes are fetched with --prune once per repository. This removes stale remote-tracking references; local branches are kept. One failure does not stop the rest."
                  : "Only clean, attached branches with a proven fast-forward are updated. PwrGit never stashes, merges histories, rebases, resets, or discards work here."}
              </p>
            </div>
            <span className="bulk-sync__count" aria-live="polite">
              {completed} / {total}
            </span>
            {canMinimize && (
              <button
                type="button"
                className="bulk-sync__minimize"
                aria-label="Minimise to a toast"
                {...hoverTooltip(tip, "Minimise — the run keeps going in a toast")}
                onClick={() => switchView("toast")}
              >
                <MinimizeGlyph />
              </button>
            )}
          </div>

          {(running || summary !== null) && (
            <BulkSyncStatus
              phase={statusPhase}
              hasFailures={summary !== null && summaryHasFailures(summary)}
              title={
                summary === null
                  ? activityTitle
                  : summary.cancelled
                    ? "Cancelled"
                    : "Finished"
              }
              detail={
                summary !== null
                  ? { kind: "summary", text: overallSummary(summary) }
                  : { kind: "path", text: livePath ?? "\u00a0" }
              }
              counts={outcomeCounts}
              inFlight={runningRepos.length}
              queued={queuedCount}
              startedAt={startedAt}
              durationMs={summary === null ? null : runDurationMs(summary)}
            />
          )}
          {notice !== null && <div className="modal__error">{notice}</div>}

          <div className="bulk-sync__repos" aria-label="Repository results">
            {ordered.map(({ repo, progress: state }) => (
              <BulkSyncRepoCard
                key={repo.id}
                repoName={repo.name}
                repoPath={repo.path}
                state={state}
                mode={mode}
                platform={platform}
                tip={tipHandle}
              />
            ))}
          </div>

          <div className="modal__actions">
            {running ? (
              <button
                className="modal__cancel"
                disabled={cancelling}
                onClick={() => void cancel()}
                autoFocus
              >
                <BusyLabel busy={cancelling} idle="Cancel" working="Cancelling…" />
              </button>
            ) : (
              <button className="modal__create" onClick={onClose} autoFocus>
                Close
              </button>
            )}
          </div>
    </ModalSurface>
  );
}

/** One repository card in the expanded dialog, memoized so progress ticks only
 *  re-render repositories whose state reference actually changed. */
const BulkSyncRepoCard = memo(function BulkSyncRepoCard({
  repoName,
  repoPath,
  state,
  mode,
  platform,
  tip
}: {
  repoName: string;
  repoPath: string;
  state: RepoProgress | undefined;
  mode: BulkSyncMode;
  platform: string;
  tip: TooltipHandle;
}) {
  const pathLabel = displayPath(repoPath, platform);
  const result = state?.phase === "complete"
    ? { ...state.result, worktrees: state.result.worktrees.filter(showWorktree) }
    : null;
  const status = repoStatus(state, mode);
  const stateClass =
    state?.phase === "running"
      ? "running"
      : result === null
        ? "queued"
        : result.outcome;
  return (
    <article className={`bulk-sync__repo is-${stateClass}`}>
      <div className="bulk-sync__repo-head">
        <div>
          <strong>{repoName}</strong>
          <small className="selectable" {...hoverTooltip(tip, pathLabel)}>
            {pathLabel}
          </small>
        </div>
        <span className={`bulk-sync__repo-status is-${stateClass}`}>
          {status}
        </span>
      </div>
      {result === null ? (
        state?.phase === "running" ? (
          <>
            <p role="status">{state.detail ?? "Preparing repository…"}</p>
            {state.worktreePath !== undefined && (
              <small className="bulk-sync__worktree-path selectable">
                {state.worktreePath}
              </small>
            )}
            {mode === "soft-pull" && state.totalWorktrees !== undefined && (
              <p>
                {state.checked} of {state.totalWorktrees} worktrees
                checked
              </p>
            )}
            {(state.remotes.length > 0 || state.worktrees.length > 0) && (
              <details className="bulk-sync__completed">
                <summary>
                  Completed tasks ({state.remotes.length + state.worktrees.length})
                </summary>
                <RepoResultDetails result={state} includeAll />
              </details>
            )}
            <div className="bulk-sync__recent">
              <RepoResultDetails
                result={{
                  remotes:
                    state.worktrees.length === 0 ? state.remotes.slice(-3) : [],
                  worktrees: state.worktrees.slice(-3)
                }}
                includeAll
              />
            </div>
          </>
        ) : (
          <p>Queued</p>
        )
      ) : (
        <>
          <p>{repoSummary(result, mode)}</p>
          <RepoResultDetails result={result} />
        </>
      )}
    </article>
  );
});

/**
 * The dialog's frame. Its own component so `useModal` — Escape, the focus
 * trap and focus restore — is mounted only while the dialog is: a minimised
 * run must not keep trapping focus in a dialog that is not there.
 */
function ModalSurface({
  label,
  onSurface,
  onTouch,
  onEscape,
  onBackdrop,
  after,
  children
}: {
  label: string;
  onSurface: (el: HTMLElement | null) => void;
  onTouch: () => void;
  onEscape: () => void;
  onBackdrop: (() => void) | undefined;
  after: ReactNode;
  children: ReactNode;
}) {
  const modalRef = useModal<HTMLElement>({ onClose: onEscape });
  return (
    <div className="overlay-backdrop bulk-sync-backdrop" onClick={onBackdrop}>
      <section
        ref={(el) => {
          modalRef.current = el;
          onSurface(el);
        }}
        tabIndex={-1}
        className="modal bulk-sync"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onClick={(event) => event.stopPropagation()}
        onPointerMove={onTouch}
        onKeyDown={onTouch}
      >
        {children}
      </section>
      {after}
    </div>
  );
}

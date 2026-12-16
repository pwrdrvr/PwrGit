import { err, ok } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import type { GitExec } from "./dugite";
import { inspectGitLfs } from "./git-lfs";
import { recordLfsOutcome } from "./git-lfs-notice";
import { missingWorktreeError } from "./worktree-liveness";
import { stateChanged, type WorktreeStateService } from "./worktree-state";

export type WorktreeRefresher = {
  /** Recompute one worktree; emit worktree:changed only if it actually moved. */
  refreshWorktree: (worktreeId: string) => Promise<void>;
  /** Check the same cached graph base used by worktree comparisons. */
  defaultRef?: (repoId: string, path: string) => Promise<string>;
  /** Recompute a repo; emit moved worktrees individually, then its tree once. */
  refreshRepoWorktrees: (repoId: string) => void | Promise<void>;
  /**
   * Recompute a specific batch of worktrees belonging to one repo using
   * `state.refreshMany`, emitting `worktree:changed` only for moved snapshots
   * and publishing `graph:changed` + `repo:changed` once for the whole batch.
   */
  refreshWorktrees?: (
    repoId: string,
    worktrees: readonly { id: string; branch: string }[]
  ) => Promise<void>;
};

export function createWorktreeRefresher(
  state: WorktreeStateService,
  db: DB
): WorktreeRefresher {
  type BatchRow = { id: string; branch: string };
  type TrailingRepoRefresh = {
    // A full request supersedes any scoped requests in this pass.
    rows: Map<string, BatchRow> | undefined;
    promise: Promise<void>;
    resolve: () => void;
    reject: (cause: unknown) => void;
  };
  const activeRepoRefreshes = new Set<string>();
  const trailingRepoRefreshes = new Map<string, TrailingRepoRefresh>();

  const refreshWorktree = async (worktreeId: string): Promise<void> => {
    const before = state.getCached(worktreeId);
    const fresh = await state.compute(worktreeId);
    if (fresh === null) return;
    if (before !== null && !stateChanged(before, fresh)) return;
    // The header reads live worktree state (worktree:changed); the sidebar's
    // badges (behind/ahead/merged/…) come from the repo tree, which reloads on
    // repo:changed — so a single-worktree change (pull/fetch/push/commit) must
    // nudge both, or e.g. the ↓N badge goes stale after a fast-forward.
    emitEvent("worktree:changed", { worktreeId });
    const row = db
      .prepare(
        `SELECT r.id AS repo_id, r.profile_id AS profile_id
         FROM worktrees w JOIN repos r ON r.id = w.repo_id
         WHERE w.id = ?`
      )
      .get(worktreeId) as
      | { repo_id: string; profile_id: string }
      | undefined;
    if (row !== undefined) {
      emitEvent("graph:changed", { repoId: row.repo_id });
      emitEvent("repo:changed", {
        profileId: row.profile_id,
        repoIds: [row.repo_id]
      });
    }
  };

  const runWorktreeBatch = async (
    repoId: string,
    rows: readonly { id: string; branch: string }[]
  ): Promise<void> => {
    const ids = rows.map((r) => r.id);
    if (ids.length === 0) return;
    const before = new Map(ids.map((id) => [id, state.getCached(id)]));
    await state.refreshMany([...rows]);
    // A repo refresh is also the user's explicit escape hatch when a watcher
    // misses an external filesystem change. The repo event repaints sidebar
    // badges, but the header, graph, and Changes rail subscribe to the focused
    // worktree event. Publish that event for every snapshot that really moved
    // so all visible surfaces converge on the same refresh.
    for (const id of ids) {
      const fresh = state.getCached(id);
      const previous = before.get(id) ?? null;
      if (
        fresh !== null &&
        (previous === null || stateChanged(previous, fresh))
      ) {
        emitEvent("worktree:changed", { worktreeId: id });
      }
    }
    // Lane data is cached per repo, not per worktree. A sibling HEAD/ref can
    // change the focused graph even when that focused worktree's own snapshot
    // is identical. Invalidate the repo once after every explicit family
    // refresh; this also covers newly discovered refs that do not alter any
    // coarse worktree state.
    emitEvent("graph:changed", { repoId });
    const repo = db
      .prepare("SELECT profile_id FROM repos WHERE id = ?")
      .get(repoId) as { profile_id: string } | undefined;
    if (repo !== undefined) {
      emitEvent("repo:changed", {
        profileId: repo.profile_id,
        repoIds: [repoId]
      });
    }
  };

  const runRepoRefreshOnce = async (repoId: string): Promise<void> => {
    const rows = db
      .prepare("SELECT id, branch FROM worktrees WHERE repo_id = ?")
      .all(repoId) as { id: string; branch: string }[];
    await runWorktreeBatch(repoId, rows);
  };

  // Single-flight with one coalesced trailing pass: N overlapping callers
  // arriving while a pass is in flight collapse into at most one follow-up
  // pass, while any mutation that happened mid-pass is guaranteed to be
  // observed before late callers resolve.
  const scheduleRefresh = (repoId: string, rows?: readonly BatchRow[]): Promise<void> => {
    if (activeRepoRefreshes.has(repoId)) {
      let trailing = trailingRepoRefreshes.get(repoId);
      if (trailing === undefined) {
        let resolve!: () => void;
        let reject!: (cause: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        trailing = { promise, resolve, reject, rows: new Map() };
        trailingRepoRefreshes.set(repoId, trailing);
      }
      if (rows === undefined) trailing.rows = undefined;
      else if (trailing.rows) {
        for (const row of rows) trailing.rows.set(row.id, row);
      }
      return trailing.promise;
    }

    activeRepoRefreshes.add(repoId);
    const firstRun = rows ? runWorktreeBatch(repoId, rows) : runRepoRefreshOnce(repoId);
    const drainTrailing = async (): Promise<void> => {
      try {
        while (true) {
          const trailing = trailingRepoRefreshes.get(repoId);
          if (trailing === undefined) {
            activeRepoRefreshes.delete(repoId);
            return;
          }
          trailingRepoRefreshes.delete(repoId);
          try {
            if (trailing.rows) await runWorktreeBatch(repoId, [...trailing.rows.values()]);
            else await runRepoRefreshOnce(repoId);
            trailing.resolve();
          } catch (cause) {
            trailing.reject(cause);
          }
        }
      } catch (cause) {
        activeRepoRefreshes.delete(repoId);
        throw cause;
      }
    };
    void firstRun.then(drainTrailing, drainTrailing);
    return firstRun;
  };

  return {
    refreshWorktree,
    refreshRepoWorktrees: (repoId) => scheduleRefresh(repoId),
    refreshWorktrees: (repoId, rows) => scheduleRefresh(repoId, rows),
    defaultRef: async (repoId, path) => (await state.resolveDefaultBranch(repoId, path)).ref
  };
}

export function registerWorktreeHandlers(
  bus: CommandBus,
  state: WorktreeStateService,
  db: DB,
  refresher: WorktreeRefresher,
  git: GitExec,
  onActivate: (worktreeId: string) => void
): void {
  const swallowBackgroundRefresh = (label: string, result: void | Promise<void>): void => {
    void Promise.resolve(result).catch((cause) => {
      logMain("warn", "worktree", `${label} failed:`, cause);
    });
  };

  bus.register("worktree:getState", (req) => {
    const cached = state.getCached(req.worktreeId);
    if (req.refresh !== false) {
      swallowBackgroundRefresh(`worktree:getState refresh ${req.worktreeId}`, refresher.refreshWorktree(req.worktreeId));
    }
    return ok(cached);
  });

  bus.register("worktree:activate", (req) => {
    const row = db
      .prepare("SELECT id FROM worktrees WHERE id = ?")
      .get(req.worktreeId) as { id: string } | undefined;
    if (row !== undefined) {
      onActivate(row.id);
      swallowBackgroundRefresh(`worktree:activate refresh ${row.id}`, refresher.refreshWorktree(row.id));
    }
    return ok(null);
  });

  // Lazily compute a repo's worktree states when its row is expanded, so a
  // 156-worktree repo only pays for git when the user looks at it.
  bus.register("repo:computeState", (req) => {
    swallowBackgroundRefresh(`repo:computeState refresh ${req.repoId}`, refresher.refreshRepoWorktrees(req.repoId));
    return ok(null);
  });

  bus.register("repo:getGitLfsStatus", async (req) => {
    const row = db
      .prepare("SELECT path FROM worktrees WHERE id = ? AND repo_id = ?")
      .get(req.worktreeId, req.repoId) as { path: string } | undefined;
    if (row === undefined) {
      return err({
        kind: "repo",
        code: "not_found",
        message: "repo or worktree not found"
      });
    }
    const gone = missingWorktreeError(db, req.worktreeId);
    if (gone !== null) return err(gone);
    const inspected = await inspectGitLfs(git, row.path);
    if (!inspected.ok) return inspected;
    // Best-effort bookkeeping: the repo row can be pruned while the probe's
    // git subprocesses run, and the resulting FK violation must lose the
    // announcement, not destroy the probe's answer.
    let announceReady = false;
    try {
      announceReady = recordLfsOutcome(db, req.repoId, inspected.value);
    } catch (cause) {
      logMain("warn", "lfs", "could not record LFS outcome:", cause);
    }
    return ok({ status: inspected.value, announceReady });
  });
}

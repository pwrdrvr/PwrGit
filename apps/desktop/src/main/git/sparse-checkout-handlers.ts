import { err, type PwrGitError, type Result } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import { limitConcurrency } from "../util/map-limit";
import type { GitExec } from "./dugite";
import type { CheckoutCostTracker } from "./checkout-cost";
import {
  applySparseCheckout,
  inspectSparseCheckout,
  listSparseDirectories,
  planSparseCheckout,
  type SparseWorktreeTarget
} from "./sparse-checkout";
import type { WorktreeRefresher } from "./worktree-handlers";
import { missingWorktreeError } from "./worktree-liveness";
import type { WorktreeOperationQueue } from "./worktree-operation-queue";

type WorktreeLookupRow = {
  id: string;
  repo_id: string;
  profile_id: string;
  path: string;
  branch: string;
  is_primary: number;
};

export function registerSparseCheckoutHandlers(
  bus: CommandBus,
  db: DB,
  git: GitExec,
  operations: WorktreeOperationQueue,
  refresher: Pick<WorktreeRefresher, "refreshWorktree">,
  costTracker: CheckoutCostTracker
): void {
  // Bound IPC-driven Git reads on the main side so rapid renderer navigation or
  // tree expansion cannot fan out unbounded subprocesses.
  const boundedReadGit = limitConcurrency(git, 4);

  const resolveWorktree = (
    worktreeId: string
  ): Result<{ row: WorktreeLookupRow; target: SparseWorktreeTarget }, PwrGitError> => {
    const row = db
      .prepare(
        `SELECT w.id, w.repo_id, r.profile_id, w.path, w.branch, w.is_primary
         FROM worktrees w JOIN repos r ON r.id = w.repo_id
         WHERE w.id = ?`
      )
      .get(worktreeId) as WorktreeLookupRow | undefined;
    if (row === undefined) {
      return err({
        kind: "repo",
        code: "not_found",
        message: "Worktree not found"
      });
    }
    const gone = missingWorktreeError(db, worktreeId);
    if (gone !== null) return err(gone);

    const siblings = db
      .prepare(
        "SELECT path FROM worktrees WHERE repo_id = ? AND id != ? AND missing = 0"
      )
      .all(row.repo_id, row.id) as { path: string }[];

    return {
      ok: true,
      value: {
        row,
        target: {
          id: row.id,
          path: row.path,
          branch: row.branch,
          isPrimary: row.is_primary === 1,
          siblingWorktreePaths: siblings.map((s) => s.path)
        }
      }
    };
  };

  bus.register("worktree:sparseInspect", async (req) => {
    const found = resolveWorktree(req.worktreeId);
    if (!found.ok) return found;
    return inspectSparseCheckout(boundedReadGit, found.value.target, {
      costTracker
    });
  });

  bus.register("worktree:sparseListDirs", async (req) => {
    const found = resolveWorktree(req.worktreeId);
    if (!found.ok) return found;
    return listSparseDirectories(boundedReadGit, req.worktreeId, found.value.target.path, {
      ...(req.parentDir === undefined ? {} : { parentDir: req.parentDir }),
      ...(req.query === undefined ? {} : { query: req.query }),
      ...(req.limit === undefined ? {} : { limit: req.limit })
    });
  });

  bus.register("worktree:sparsePlan", async (req) => {
    const found = resolveWorktree(req.worktreeId);
    if (!found.ok) return found;
    return planSparseCheckout(boundedReadGit, found.value.target, req.action, {
      costTracker
    });
  });

  bus.register("worktree:sparseApply", async (req, ctx) => {
    const found = resolveWorktree(req.worktreeId);
    if (!found.ok) return found;
    const { row, target } = found.value;

    const checkAuthorized = async (worktreePath: string) => {
      if (ctx.authorizeSparseApply === undefined) return undefined;
      try {
        return await ctx.authorizeSparseApply(worktreePath);
      } catch (cause) {
        return err({
          kind: "validation" as const,
          code: "authorization_failed",
          message:
            cause instanceof Error ? cause.message : String(cause)
        });
      }
    };

    // Optional MCP authorization hook verified inside the operation boundary.
    const preDenied = await checkAuthorized(target.path);
    if (preDenied !== undefined) return preDenied;

    // If extensions.worktreeConfig is not yet enabled, Git writes to the shared
    // repository config — acquire repository -> worktree lock order. Otherwise
    // only this worktree's config.worktree, index, and files are modified.
    const preInspect = await inspectSparseCheckout(boundedReadGit, target, {
      costTracker
    });
    const needsRepoLock =
      !preInspect.ok || !preInspect.value.worktreeConfigEnabled;

    const runApply = async () => {
      // Re-resolve inside the lock in case the worktree was removed or went missing.
      const fresh = resolveWorktree(req.worktreeId);
      if (!fresh.ok) return fresh;
      const inLockDenied = await checkAuthorized(fresh.value.target.path);
      if (inLockDenied !== undefined) return inLockDenied;
      const applied = await applySparseCheckout(git, fresh.value.target, req, {
        costTracker
      });
      if (applied.ok) {
        logMain(
          "info",
          "sparse-checkout",
          `applied ${req.action.kind} on ${fresh.value.target.path} -> ${applied.value.status.mode} (${applied.value.status.cones.length} cones, ${applied.value.durationMs}ms)`
        );
      }
      return applied;
    };

    const result = needsRepoLock
      ? await operations.runRepositoryWorktree(row.repo_id, row.id, runApply)
      : await operations.run(row.id, runApply);

    if (result.ok) {
      await refresher.refreshWorktree(row.id);
      emitEvent("changes:changed", { worktreeId: row.id });
      emitEvent("worktree:changed", { worktreeId: row.id });
      emitEvent("repo:changed", {
        profileId: row.profile_id,
        repoIds: [row.repo_id]
      });
    }

    return result;
  });
}

import { err, ok, type Result } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import { execGit, type GitExec } from "./dugite";
import { liveWorktreePath, worktreeMissingError } from "./worktree-liveness";
import {
  abortOperation,
  continueOperation,
  readOperationState,
  scanConflictMarkers
} from "./operation-service";
import type { WorktreeRefresher } from "./worktree-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { checkPullStash, restorePullStashConflicts } from "./pull-conflict-recovery";

const notFound = {
  kind: "repo" as const,
  code: "not_found",
  message: "worktree not found"
};

/**
 * Command-bus boundary for in-progress Git operations. This layer reports
 * state and runs Git's own `--continue`/`--abort`. Pull stash recovery is
 * separate and requires a reviewed set of unchanged conflicts.
 */
export function registerOperationHandlers(
  bus: CommandBus,
  db: DB,
  refresher: WorktreeRefresher,
  operations: WorktreeOperationQueue,
  git: GitExec = execGit
): void {
  const pathOf = (worktreeId: string): Result<string> =>
    liveWorktreePath(db, worktreeId);

  const notifyChanged = (worktreeId: string): void => {
    emitEvent("changes:changed", { worktreeId });
    void refresher.refreshWorktree(worktreeId);
  };

  bus.register("operation:state", async (req) => {
    const live = pathOf(req.worktreeId);
    if (!live.ok) return live;
    const path = live.value;
    return operations.run(req.worktreeId, () => readOperationState(git, path));
  });

  bus.register("operation:checkPullStash", async ({ worktreeId }) =>
    operations.run(worktreeId, async () => {
      const live = pathOf(worktreeId);
      return live.ok ? checkPullStash(git, live.value) : live;
    })
  );

  bus.register("operation:restorePullStashConflicts", async ({ worktreeId, review }) => {
    const row = db.prepare("SELECT repo_id AS repoId FROM worktrees WHERE id = ?")
      .get(worktreeId) as { repoId: string } | undefined;
    if (!row) return err(notFound);
    // Sibling worktrees share refs/stash. Keep stash mutations out until
    // verification and replacement have both finished.
    const result = await operations.runRepositoryWorktree(row.repoId, worktreeId, async () => {
      const live = pathOf(worktreeId);
      return live.ok ? restorePullStashConflicts(git, live.value, review) : live;
    });
    notifyChanged(worktreeId);
    return result;
  });

  // Deliberately outside `operations.run`: this reads working files and never
  // touches the index, so queueing it behind a long fetch would only stall the
  // confirmation dialog the user is waiting on.
  bus.register("operation:markerScan", async (req) => {
    const live = pathOf(req.worktreeId);
    if (!live.ok) return live;
    const path = live.value;
    return ok(await scanConflictMarkers(path, req.paths));
  });

  bus.register("operation:continue", async (req) => {
    // Identity is applied per-invocation with `-c`; PwrGit never writes
    // repo-local user.email (matches the commit path in changes-handlers).
    const row = db
      .prepare(
        `SELECT w.path AS path, w.missing AS missing, p.email AS email,
                p.author_name AS author_name
         FROM worktrees w
         JOIN repos r ON r.id = w.repo_id
         JOIN profiles p ON p.id = r.profile_id
         WHERE w.id = ?`
      )
      .get(req.worktreeId) as
      | { path: string; missing?: number; email: string; author_name: string | null }
      | undefined;
    if (row === undefined) return err(notFound);
    if (row.missing === 1) return err(worktreeMissingError(row.path));
    const identity =
      row.author_name === null
        ? { email: row.email }
        : { email: row.email, name: row.author_name };

    const result = await operations.run(req.worktreeId, () =>
      continueOperation(git, row.path, req.operation, identity)
    );
    // A sequencer can commit one step and then stop on the next, so the
    // worktree has moved whether or not the call reports success.
    notifyChanged(req.worktreeId);
    if (!result.ok) return result;
    logMain(
      "info",
      "operation",
      `continued ${req.operation} in ${row.path}: ${result.value.kind}`
    );
    return result;
  });

  bus.register("operation:abort", async (req) => {
    const live = pathOf(req.worktreeId);
    if (!live.ok) return live;
    const path = live.value;
    const result = await operations.run(req.worktreeId, () =>
      abortOperation(git, path, req.operation)
    );
    notifyChanged(req.worktreeId);
    if (!result.ok) return result;
    logMain("info", "operation", `aborted ${req.operation} in ${path}`);
    return ok(null);
  });
}

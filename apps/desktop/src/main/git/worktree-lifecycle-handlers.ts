import { err, ok, type Res } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import type { SettingsService } from "../settings/settings-service";
import { execGit } from "./dugite";
import {
  listWorktrees,
  worktreeAdd,
  worktreeRemove,
  type WorktreeInfo,
  type WorktreeRemoveError
} from "./git-service";
import type { RepoIndexer } from "./repo-indexer";
import { worktreePathFor } from "./worktree-paths";
import type { WorktreeOperationQueue } from "./worktree-operation-queue";
import type { WorktreeStateService } from "./worktree-state";

export function registerWorktreeLifecycleHandlers(
  bus: CommandBus,
  db: DB,
  indexer: RepoIndexer,
  settings: SettingsService,
  state: WorktreeStateService,
  operations: WorktreeOperationQueue
): void {
  const repoRow = (
    repoId: string
  ): { id: string; name: string; path: string; profile_id: string } | undefined =>
    db
      .prepare("SELECT id, name, path, profile_id FROM repos WHERE id = ?")
      .get(repoId) as
      | { id: string; name: string; path: string; profile_id: string }
      | undefined;

  bus.register("worktree:pathPreview", (req) => {
    const repo = repoRow(req.repoId);
    if (repo === undefined) {
      return err({ kind: "repo", code: "not_found", message: "repo not found" });
    }
    return ok({ path: worktreePathFor(settings, repo.name, req.branch) });
  });

  bus.register("worktree:create", async (req) => {
    const repo = repoRow(req.repoId);
    if (repo === undefined) {
      return err({ kind: "repo", code: "not_found", message: "repo not found" });
    }
    const wtPath = worktreePathFor(settings, repo.name, req.branch);
    const added = await worktreeAdd(execGit, repo.path, wtPath, req.branch, {
      newBranch: req.newBranch,
      ...(req.startPoint === undefined ? {} : { startPoint: req.startPoint })
    });
    if (!added.ok) return added;
    await indexer.refreshRepoWorktrees(repo.id);
    emitEvent("repo:changed", {
      profileId: repo.profile_id,
      repoIds: [repo.id]
    });
    // Hand the new worktree's id back so the caller can select it. A branch is
    // checked out in at most one worktree, so its name identifies the row the
    // refresh just indexed — reading it back beats rebuilding the id from a
    // path git may have normalised.
    const created = db
      .prepare("SELECT id FROM worktrees WHERE repo_id = ? AND branch = ?")
      .get(repo.id, req.branch) as { id: string } | undefined;
    return ok({ worktreeId: created?.id ?? null });
  });

  bus.register("worktree:removeMany", async (req) => {
    type Row = {
      path: string;
      is_primary: number;
      repo_id: string;
      repo_path: string;
      profile_id: string;
    };
    const stmt = db.prepare(
      `SELECT w.path AS path, w.is_primary AS is_primary,
              r.id AS repo_id, r.path AS repo_path, r.profile_id AS profile_id
       FROM worktrees w JOIN repos r ON r.id = w.repo_id
       WHERE w.id = ?`
    );

    const removed: string[] = [];
    const dirty: string[] = [];
    const failed: Res<"worktree:removeMany">["failed"] = [];
    const affectedRepos = new Set<string>();
    const affectedReposByProfile = new Map<string, Set<string>>();
    const markAffected = (profileId: string, repoId: string): void => {
      const repos = affectedReposByProfile.get(profileId) ?? new Set<string>();
      repos.add(repoId);
      affectedReposByProfile.set(profileId, repos);
    };

    // Every outcome reaches the log. The renderer may show a failure small, or
    // only as "not removed" — the Logs window must still say which and why.
    const fail = (
      id: string,
      path: string | null,
      error: Pick<WorktreeRemoveError, "message" | "lead" | "detail"> & {
        code?: string;
      }
    ): void => {
      failed.push({
        id,
        message: error.message,
        ...(error.code === undefined ? {} : { code: error.code }),
        ...(error.lead === undefined ? {} : { lead: error.lead }),
        ...(error.detail === undefined ? {} : { detail: error.detail })
      });
      logMain(
        "error",
        "worktree",
        `could not remove ${path ?? id}:`,
        error.message,
        ...(error.detail === undefined ? [] : [error.detail])
      );
    };
    const started = Date.now();
    logMain(
      "info",
      "worktree",
      `removing ${req.worktreeIds.length} worktree${req.worktreeIds.length === 1 ? "" : "s"}${req.force === true ? " (forced)" : ""}`
    );

    // One worktree at a time — concurrent `git worktree remove` in one repo
    // would race on .git/worktrees. Each folder's own delete is parallel
    // (`deleteTree`, four at once) and never blocks the main process.
    const releases: (() => void)[] = [];
    // One `git worktree list` per repository, not per worktree.
    const listings = new Map<string, WorktreeInfo[] | undefined>();
    try {
      for (const id of req.worktreeIds) {
        const wt = stmt.get(id) as Row | undefined;
        if (wt === undefined) {
          fail(id, null, { message: "Worktree not found — it may have been removed already." });
          continue;
        }
        if (wt.is_primary === 1) {
          fail(id, wt.path, { message: "The repository’s main checkout can’t be removed here." });
          continue;
        }
        // Windows can't delete a directory that is any process's cwd, and a
        // state probe runs a chain of git commands with cwd inside the
        // worktree — so block probes for this worktree (and drain running
        // ones) before removing it. Held until the batch's indexer refresh
        // drops the DB rows, so no probe spawns git in a deleted directory.
        releases.push(await state.lockForRemoval(id));
        const began = Date.now();
        let itemsDeleted = 0;
        // In the worktree's queue, after the probes are drained: a Pull,
        // switch or second removal of this checkout must not run Git in it
        // while its folder is deleted. The listing is read inside it too, so
        // it is no older than the wait.
        const res = await operations.run(id, async () => {
          if (!listings.has(wt.repo_path)) {
            const listed = await listWorktrees(execGit, wt.repo_path);
            listings.set(wt.repo_path, listed.ok ? listed.value : undefined);
          }
          const listed = listings.get(wt.repo_path);
          return worktreeRemove(execGit, wt.repo_path, wt.path, {
            force: req.force ?? false,
            ...(listed === undefined ? {} : { listed }),
            onProgress: (progress) => {
              itemsDeleted = progress.itemsDeleted;
              emitEvent("worktree:removeProgress", {
                worktreeId: id,
                itemsDeleted: progress.itemsDeleted
              });
            }
          });
        });
        if (res.ok) {
          logMain(
            "info",
            "worktree",
            `removed ${wt.path} (${itemsDeleted} items, ${((Date.now() - began) / 1000).toFixed(1)}s)`
          );
          removed.push(id);
          affectedRepos.add(wt.repo_id);
          markAffected(wt.profile_id, wt.repo_id);
          // Stream each removal so the sidebar prunes the row live — a batch of
          // dozens can take a while (each deletes the whole working tree).
          emitEvent("worktree:removed", { worktreeId: id });
        } else if (res.error.code === "dirty") {
          dirty.push(id);
          logMain(
            "warn",
            "worktree",
            `kept ${wt.path}: it has uncommitted or untracked changes`
          );
        } else {
          fail(id, wt.path, res.error);
          // Git disowned this path but its directory survives: the row is a
          // fossil, so drop it and let `repo:changed` reload the tree. Not a
          // `worktree:removed` — nothing was removed, and that event ticks the
          // removal progress. The failure still reaches the user so they know
          // the directory was kept.
          if (res.error.code === "not_a_worktree") {
            indexer.forgetWorktree(id);
            markAffected(wt.profile_id, wt.repo_id);
          }
        }
      }

      for (const repoId of affectedRepos) {
        await indexer.refreshRepoWorktrees(repoId);
      }
    } finally {
      for (const release of releases) release();
    }
    for (const [profileId, repoIds] of affectedReposByProfile) {
      emitEvent("repo:changed", { profileId, repoIds: [...repoIds] });
    }
    logMain(
      failed.length > 0 ? "warn" : "info",
      "worktree",
      `removed ${removed.length} of ${req.worktreeIds.length} worktree${req.worktreeIds.length === 1 ? "" : "s"}` +
        `${dirty.length > 0 ? `, ${dirty.length} kept for changes` : ""}` +
        `${failed.length > 0 ? `, ${failed.length} failed` : ""}` +
        ` (${((Date.now() - started) / 1000).toFixed(1)}s)`
    );
    return ok({ removed, dirty, failed });
  });

  bus.register("worktree:setOrder", (req) => {
    indexer.setWorktreeOrder(req.repoId, req.orderedWorktreeIds);
    return ok(null);
  });

  bus.register("repo:setOrder", (req) => {
    indexer.setRepoOrder(req.profileId, req.orderedRepoIds);
    return ok(null);
  });
}

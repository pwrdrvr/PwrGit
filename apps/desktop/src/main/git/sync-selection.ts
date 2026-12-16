import { err, ok, RECENT_MS } from "@pwrgit/shared";
import { resolve } from "node:path";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import type { DB } from "../persistence/db";
import type { BulkSyncRepoInput } from "./bulk-sync";
import { execGit } from "./dugite";
import { readWatchMappings } from "./tracking-refspec";
import { isSafeHeadRef } from "./bulk-targeted-fetch";

export type TrackedBranch = { remote: string; branch: string };
export type BranchSelection = {
  tracked: TrackedBranch[];
  activity: Map<string, { at: number; mergedHead: string | null }>;
  focusedPath?: string;
  selectedPaths?: Set<string>;
  /** Only when Pull moved local heads without changing any remote refs. */
  localRefresh?: { ids: Set<string>; movedBranches: Set<string> };
  allWorktrees?: boolean;
};

// Keep validation and persistence ordered with edits to the remote name.
export const watchWrites = new WorktreeOperationQueue();

export function reconcileRemoteWatches(
  db: DB, repoId: string, profileId: string, previous: string, next = previous, sameRepository = false
): void {
  if (sameRepository && previous === next) return;
  const changed = db.transaction(() => {
    // An unused name may still have watches after an external remote removal.
    const removed = db.prepare("DELETE FROM tracked_branches WHERE repo_id = ? AND remote = ?").run(repoId, next).changes;
    if (previous === next) return removed;
    const moved = sameRepository
      ? db.prepare("UPDATE tracked_branches SET remote = ? WHERE repo_id = ? AND remote = ?").run(next, repoId, previous)
      : db.prepare("DELETE FROM tracked_branches WHERE repo_id = ? AND remote = ?").run(repoId, previous);
    return removed + moved.changes;
  })();
  if (!changed) return;
  emitEvent("repo:trackedBranchesChanged", { repoId, profileId });
  if (!db.prepare("SELECT 1 FROM tracked_branches WHERE repo_id = ? LIMIT 1").get(repoId)) {
    emitEvent("repo:changed", { repoIds: [repoId], profileId });
  }
}

export function registerBranchTracking(bus: CommandBus, db: DB): void {
  bus.register("repo:trackedBranches", async ({ repoId, query, includeTrackingRefs }) => {
    const rows = db.prepare(
      "SELECT remote, branch FROM tracked_branches WHERE repo_id = ? ORDER BY remote, branch"
    ).all(repoId) as TrackedBranch[];
    const needle = query?.trim().toLowerCase();
    const filtered = needle ? rows.filter(row => `${row.remote}/${row.branch}`.toLowerCase().includes(needle)) : rows;
    if (!includeTrackingRefs || !filtered.length) return ok(filtered);
    const repo = db.prepare("SELECT path FROM repos WHERE id = ?").get(repoId) as { path: string };
    const mappings = await readWatchMappings(execGit, repo.path);
    return ok(filtered.map(row => ({ ...row, trackingRef: mappings.destination(row) })));
  });
  // Preserve click order while an add awaits remote validation. Keep
  // preference writes independent of long-running Git operations.
  bus.register("repo:setBranchTracking", ({ repoId, remote, branch, tracked }) =>
    watchWrites.runRepository(repoId, async () => {
      if (typeof tracked !== "boolean" || typeof remote !== "string" || typeof branch !== "string" ||
          !isSafeHeadRef(`refs/heads/${remote}`) || !isSafeHeadRef(`refs/heads/${branch}`) ||
          branch === "HEAD" || branch.startsWith("refs/heads/")) {
        return err({ kind: "validation", code: "invalid_branch", message: "Use a remote and a short branch name." });
      }
      // Allow removal even after a remote has disappeared.
      if (tracked) {
        const endpoints = await bus.dispatch("repo:remotes", { repoId });
        if (!endpoints.ok) return endpoints;
        if (!endpoints.value.some(entry => entry.name === remote && entry.fetchUrl)) {
          return err({ kind: "validation", code: "unknown_remote", message: "Select a configured fetch remote." });
        }
      }
      const repo = db.prepare("SELECT profile_id FROM repos WHERE id = ?").get(repoId) as { profile_id: string } | undefined;
      if (!repo) return err({ kind: "validation", code: "unknown_repo", message: "Repository not found." });
      // The sidebar only needs to know membership in Recent. The primary
      // key lets SQLite stop at the first row, even for a large watchlist.
      const hasWatches = () => !!db.prepare("SELECT 1 FROM tracked_branches WHERE repo_id = ? LIMIT 1").get(repoId);
      const hadWatches = tracked && hasWatches();
      const changed = db.prepare(tracked
        ? "INSERT OR IGNORE INTO tracked_branches (repo_id, remote, branch) VALUES (?, ?, ?)"
        : "DELETE FROM tracked_branches WHERE repo_id = ? AND remote = ? AND branch = ?"
      ).run(repoId, remote, branch).changes !== 0;
      if (changed) {
        emitEvent("repo:trackedBranchesChanged", { repoId, profileId: repo.profile_id });
        if (tracked ? !hadWatches : !hasWatches()) {
          emitEvent("repo:changed", { repoIds: [repoId], profileId: repo.profile_id });
        }
      }
      return ok({ changed });
    })
  );
}

/** Read only the requested profile's repositories. Never rank by the scan
 * time or HEAD's committer date: a sync must not make itself recent. */
export function loadBranchSelections(db: DB, profileId: string, repos: BulkSyncRepoInput[], now = Date.now(), collectWorktrees = false): void {
  if (!repos.length) return;
  const plans = new Map<string, BulkSyncRepoInput>();
  for (const repo of repos) {
    const selection: BranchSelection = { tracked: [], activity: new Map() };
    repo.selection = selection;
    plans.set(repo.id, repo);
  }
  const nav = db.prepare("SELECT value FROM app_meta WHERE key = ?").get(`profile:${profileId}:navigation`) as
    { value: string } | undefined;
  const navigation = nav ? JSON.parse(nav.value) as {
    visits: Record<string, number>; selectedWorktreeId: string | null;
  } : undefined;
  const ids = JSON.stringify([...plans.keys()]);
  const scope = "json_each(?) ids CROSS JOIN repos r ON r.id = ids.value";
  const tracked = db.prepare(`SELECT r.id, t.remote, t.branch FROM ${scope}
    CROSS JOIN tracked_branches t ON t.repo_id = r.id WHERE r.profile_id = ?`).all(ids, profileId) as
    Array<TrackedBranch & { id: string }>;
  for (const { id, remote, branch } of tracked) plans.get(id)!.selection!.tracked.push({ remote, branch });
  const rows = db.prepare(`SELECT r.id, w.id AS wt, w.path, w.branch, s.last_authored_at AS authored,
      CASE WHEN p.state = 'merged' THEN p.head_oid END AS mergedHead
    FROM ${scope} CROSS JOIN worktrees w ON w.repo_id = r.id
    LEFT JOIN worktree_state s ON s.worktree_id = w.id AND s.branch = w.branch
    LEFT JOIN branch_pr p ON p.repo_id = r.id AND p.branch = w.branch
    WHERE r.profile_id = ? AND w.missing = 0`).all(ids, profileId) as Array<{
      id: string; wt: string; path: string; branch: string; authored: string | null; mergedHead: string | null;
    }>;
  for (const row of rows) {
    const repo = plans.get(row.id)!;
    if (collectWorktrees) repo.worktrees.push({ id: row.wt, branch: row.branch, path: row.path });
    const at = Math.max(navigation?.visits?.[row.wt] ?? 0, Date.parse(row.authored ?? "") || 0,
      navigation?.selectedWorktreeId === row.wt ? now : 0);
    if (at >= now - RECENT_MS) repo.selection!.activity.set(resolve(row.path), { at, mergedHead: row.mergedHead });
  }
}

export function buttonSelection(db: DB, profileId: string, id: string, path: string): BulkSyncRepoInput {
  const input: BulkSyncRepoInput = { id, path, name: id, worktrees: [] };
  loadBranchSelections(db, profileId, [input], Date.now(), true);
  input.selection!.focusedPath = resolve(path);
  return input;
}

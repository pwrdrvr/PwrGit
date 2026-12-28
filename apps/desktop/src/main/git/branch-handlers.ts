import {
  err,
  ok,
  repoForkSyncEligibility,
  resolveSourceForgeRepo,
  siblingForkCandidates,
  type ForgeHostMap,
  type PrSummary,
  type RepoIdentity,
  type Result,
  type SiblingForkCandidate
} from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { registerBranchTracking } from "./sync-selection";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import { prSummaryFromRow, prSummarySelect } from "../forge/pr-row";
import type { OpenPrService } from "../github/open-pr-service";
import type { DB } from "../persistence/db";
import type { SettingsService } from "../settings/settings-service";
import { deleteLocalBranch, renameLocalBranch } from "./branch-lifecycle";
import { readForkSyncPrefs, readMirrorRemotes, readRemoteIdentities } from "./fork-sync-remotes";
import { applyTagVisibility } from "./hidden-tags";
import { tagSourcesFor } from "./tag-sources";
import { execGit } from "./dugite";
import { worktreeMissingError } from "./worktree-liveness";
import {
  checkoutNewBranchAt,
  createBranchAt,
  listBranches,
  listLocalBranchNames,
  listRemoteBranchPage,
  listRemoteEndpoints,
  listRepoRefs,
  readCheckoutDirtyCount,
  switchBranch,
  switchBranchCarryingChanges,
  ambiguousBranchTrackingRef,
  switchBranchLeavingChanges,
  worktreeAdd
} from "./git-service";
import type { RepoIndexer } from "./repo-indexer";
import { worktreePathFor } from "./worktree-paths";
import type { WorktreeRefresher } from "./worktree-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

const notFound = {
  kind: "repo" as const,
  code: "not_found",
  message: "worktree not found"
};

const partialBranchMutationCodes = new Set([
  "branch_rename_partial",
  "branch_delete_partial"
]);

type Row = {
  path: string;
  missing?: number;
  repo_id: string;
  repo_name: string;
  repo_path: string;
  profile_id: string;
};

type RepoRow = {
  path: string;
  profile_id: string;
};

export function registerBranchHandlers(
  bus: CommandBus,
  db: DB,
  indexer: RepoIndexer,
  refresher: WorktreeRefresher,
  operations: WorktreeOperationQueue,
  settings: SettingsService,
  /** Decorates branch rows with open change requests; omitted by tests. */
  openPrs?: Pick<OpenPrService, "branchPrs">,
  /** Stored forge identity for remote enrichment on `repo:refs`. */
  readIdentity?: (repoId: string) => RepoIdentity | undefined,
  hostsForRemotes?: () => ForgeHostMap,
  ensureRemoteIdentities?: (
    repoId: string,
    candidates: readonly SiblingForkCandidate[]
  ) => Promise<boolean>
): void {
  /**
   * Each local branch's change request: `branch_pr` first — it is the one
   * PrService keeps current per branch — then the open list, which is the
   * only one that knows a fork's numbered branch (`pr/121`) or a PR opened
   * since the last sweep.
   */
  const localBranchPrs = (repoId: string): Map<string, PrSummary> => {
    const out = new Map<string, PrSummary>(openPrs?.branchPrs(repoId).local);
    const rows = db
      .prepare(
        `SELECT p.branch AS branch, ${prSummarySelect("p")}
           FROM branch_pr p
          WHERE p.repo_id = ? AND p.number IS NOT NULL`
      )
      .all(repoId) as (Record<string, unknown> & { branch: string })[];
    for (const row of rows) {
      const pr = prSummaryFromRow(row);
      if (pr !== undefined) out.set(row.branch, pr);
    }
    return out;
  };

  // Not-found and a gone checkout both refuse in the lookup itself, so no
  // handler below can reach git without the check.
  const rowOf = (worktreeId: string): Result<Row> => {
    const row = db
      .prepare(
        `SELECT w.path AS path, w.missing AS missing, w.repo_id AS repo_id,
                r.name AS repo_name, r.path AS repo_path,
                r.profile_id AS profile_id
         FROM worktrees w JOIN repos r ON r.id = w.repo_id
         WHERE w.id = ?`
      )
      .get(worktreeId) as Row | undefined;
    if (row === undefined) return err(notFound);
    if (row.missing === 1) return err(worktreeMissingError(row.path));
    return ok(row);
  };

  const repoOf = (repoId: string): RepoRow | undefined =>
    db
      .prepare("SELECT path, profile_id FROM repos WHERE id = ?")
      .get(repoId) as RepoRow | undefined;

  const publishBranchMutation = async (
    repoId: string,
    profileId: string
  ): Promise<void> => {
    await indexer.refreshRepoWorktrees(repoId);
    const worktrees = db
      .prepare("SELECT id FROM worktrees WHERE repo_id = ?")
      .all(repoId) as { id: string }[];
    // A local ref moved even though no checkout did. Force every open graph of
    // this repository to invalidate its repo-level lane cache; repo:changed
    // reloads the sidebar and command-palette branch indexes separately.
    for (const worktree of worktrees) {
      emitEvent("worktree:changed", { worktreeId: worktree.id });
    }
    emitEvent("repo:changed", { profileId, repoIds: [repoId] });
  };

  bus.register("worktree:readDirty", async (req) => {
    const live = rowOf(req.worktreeId);
    if (!live.ok) return live;
    const row = live.value;
    return operations.run(req.worktreeId, async () => {
      const dirty = await readCheckoutDirtyCount(execGit, row.path);
      if (!dirty.ok) return dirty;
      return ok({ dirty: dirty.value });
    });
  });

  bus.register("branch:list", async (req) => {
    const live = rowOf(req.worktreeId);
    if (!live.ok) return live;
    const row = live.value;
    return listBranches(execGit, row.path);
  });

  bus.register("branch:localNames", async (req) => {
    const live = rowOf(req.worktreeId);
    if (!live.ok) return live;
    const row = live.value;
    return listLocalBranchNames(execGit, row.path);
  });

  registerBranchTracking(bus, db);

  bus.register("repo:refs", async (req) => {
    const repo = db
      .prepare("SELECT path, profile_id FROM repos WHERE id = ?")
      .get(req.repoId) as { path: string; profile_id: string } | undefined;
    if (repo === undefined) {
      return err({ ...notFound, message: "repo not found" });
    }
    const worktrees = db
      .prepare("SELECT id, branch FROM worktrees WHERE repo_id = ?")
      .all(req.repoId) as { id: string; branch: string }[];
    const checkedOut = new Map<string, string[]>();
    for (const worktree of worktrees) {
      const ids = checkedOut.get(worktree.branch) ?? [];
      ids.push(worktree.id);
      checkedOut.set(worktree.branch, ids);
    }
    const listed = await listRepoRefs(execGit, repo.path, checkedOut);
    if (!listed.ok) return listed;
    // The stored comparison only: the sidebar runs no extra Git for the count
    // or for which preview rows moved on the publisher.
    const store = tagSourcesFor(db).store;
    const remoteNames = listed.value.remotes.map((remote) => remote.name);
    const tagAttention = store.attention(req.repoId, remoteNames);
    const moves = store.moves(req.repoId, remoteNames, listed.value.previewTags);
    const tagPublisher = store.publisherOf(req.repoId, remoteNames);
    const identity = readIdentity?.(req.repoId);
    const hosts = hostsForRemotes?.() ?? {};
    const remoteIdentities = readRemoteIdentities(db, req.repoId);
    const forkSyncPrefs = readForkSyncPrefs(db, req.repoId);
    const eligibility = repoForkSyncEligibility(listed.value.remotes, {
      identity,
      remoteIdentities,
      prefs: forkSyncPrefs,
      hosts
    });
    const mirrors = readMirrorRemotes(db, req.repoId);
    const remotes = listed.value.remotes.map((remote) => {
      const info = eligibility.get(remote.name);
      if (info === undefined) return mirrors.has(remote.name) ? { ...remote, mirror: true } : remote;
      return {
        ...(mirrors.has(remote.name) ? { mirror: true } : {}),
        ...remote,
        ...(info.viewerCanPush === undefined
          ? {}
          : { viewerCanPush: info.viewerCanPush }),
        ...(info.parent === undefined ? {} : { forkParent: info.parent }),
        ...(info.root === undefined ? {} : { forkRoot: info.root }),
        ...(info.eligible
          ? { forkSyncEligible: true, forkSyncEnabled: info.enabled }
          : {})
      };
    });
    if (ensureRemoteIdentities !== undefined) {
      const originIsReadOnlySource =
        identity?.parent === undefined && identity?.viewerCanPush === false;
      const sourceRemoteName = originIsReadOnlySource
        ? "origin"
        : (listed.value.remotes.find((r) => r.name === "upstream")?.name ?? null);
      const source = resolveSourceForgeRepo(
        listed.value.remotes,
        sourceRemoteName,
        identity,
        hosts
      );
      if (source !== null) {
        const candidates = siblingForkCandidates(listed.value.remotes, {
          sourceRemote: sourceRemoteName,
          trackedRemote: originIsReadOnlySource ? null : "origin",
          source,
          hosts
        });
        if (candidates.length > 0) {
          void ensureRemoteIdentities(req.repoId, candidates)
            .then((changed) => {
              if (!changed) return;
              emitEvent("repo:changed", {
                profileId: repo.profile_id,
                repoIds: [req.repoId]
              });
              emitEvent("graph:changed", { repoId: req.repoId });
            })
            .catch(() => undefined);
        }
      }
    }
    // Each remote's Tags setting, and a hidden remote's tags left out of the
    // preview and count. No Git at all for a repository without a setting.
    const refs = await applyTagVisibility(execGit, db, req.repoId, repo.path, {
      ...listed.value,
      remotes,
      ...(tagAttention === undefined ? {} : { tagAttention }),
      ...(tagPublisher === null ? {} : { tagPublisher }),
      ...(moves.size === 0 ? {} : { tagMoves: Object.fromEntries(moves) })
    });
    if (!refs.ok) return refs;
    const prs = localBranchPrs(req.repoId);
    const pinned = indexer.pinnedBranchNames(req.repoId);
    if (prs.size === 0 && pinned.size === 0) return refs;
    return ok({
      ...refs.value,
      branches: refs.value.branches.map((branch) => {
        const pr = prs.get(branch.name);
        return {
          ...branch,
          ...(pr === undefined ? {} : { pr }),
          ...(pinned.has(branch.name) ? { pinned: true } : {})
        };
      })
    });
  });

  bus.register("repo:remotes", async (req) => {
    const repo = db
      .prepare("SELECT path FROM repos WHERE id = ?")
      .get(req.repoId) as { path: string } | undefined;
    if (repo === undefined) {
      return err({ ...notFound, message: "repo not found" });
    }
    return listRemoteEndpoints(execGit, repo.path);
  });

  bus.register("repo:remoteBranches", async (req) => {
    const repo = db
      .prepare("SELECT path FROM repos WHERE id = ?")
      .get(req.repoId) as { path: string } | undefined;
    if (repo === undefined) {
      return err({ ...notFound, message: "repo not found" });
    }
    return listRemoteBranchPage(execGit, repo.path, {
      ...(req.remote === undefined ? {} : { remote: req.remote }),
      ...(req.query === undefined ? {} : { query: req.query }),
      ...(req.offset === undefined ? {} : { offset: req.offset }),
      ...(req.limit === undefined ? {} : { limit: req.limit }),
      ...(openPrs === undefined
        ? {}
        : { remotePrs: openPrs.branchPrs(req.repoId).remotes })
    });
  });

  bus.register("branch:create", async (req) => {
    const live = rowOf(req.worktreeId);
    if (!live.ok) return live;
    const row = live.value;

    if (req.checkout === "here") {
      // The renderer disables this choice for a dirty worktree, but its view of
      // dirtiness is a cached snapshot — re-check against the working copy so a
      // checkout can never carry (or clobber) work the user forgot about. The
      // check shares the queued slot with the checkout it guards: read it
      // outside and a pull holding the queue could reapply its auto-stash in
      // between, leaving the checkout to run on the tree we just cleared.
      const created = await operations.run(
        req.worktreeId,
        async (): Promise<Result<void>> => {
          const dirty = await readCheckoutDirtyCount(execGit, row.path);
          if (!dirty.ok) return err(dirty.error);
          if (dirty.value > 0) {
            return err({
              kind: "repo",
              code: "dirty",
              message:
                "This worktree has uncommitted changes. Commit or stash them, or create the branch without checking it out."
            });
          }
          return checkoutNewBranchAt(
            execGit,
            row.path,
            req.branch,
            req.startPoint
          );
        }
      );
      if (!created.ok) return created;
      logMain(
        "info",
        "branch",
        `created ${req.branch} at ${req.startPoint} and checked it out in ${row.path}`
      );
      await indexer.refreshRepoWorktrees(row.repo_id);
      refresher.refreshWorktree(req.worktreeId);
      emitEvent("repo:changed", {
      profileId: row.profile_id,
      repoIds: [row.repo_id]
    });
      return ok({
        checkedOutWorktreeId: req.worktreeId,
        worktreePath: null
      });
    }

    let worktreePath: string | null = null;
    if (req.checkout === "new-worktree") {
      worktreePath = worktreePathFor(settings, row.repo_name, req.branch);
      const added = await worktreeAdd(
        execGit,
        row.repo_path,
        worktreePath,
        req.branch,
        { newBranch: true, startPoint: req.startPoint }
      );
      if (!added.ok) return added;
    } else {
      const created = await createBranchAt(
        execGit,
        row.path,
        req.branch,
        req.startPoint
      );
      if (!created.ok) return created;
    }
    logMain(
      "info",
      "branch",
      `created ${req.branch} at ${req.startPoint}${
        worktreePath === null ? "" : ` with a worktree at ${worktreePath}`
      }`
    );

    await indexer.refreshRepoWorktrees(row.repo_id);
    // The branch set changed even when this checkout did not. Graph caches are
    // repo-wide, so invalidate the repository instead of pretending one
    // worktree's own state moved.
    emitEvent("graph:changed", { repoId: row.repo_id });
    emitEvent("repo:changed", {
      profileId: row.profile_id,
      repoIds: [row.repo_id]
    });

    // A branch is checked out in at most one worktree, so the branch name
    // identifies the row the refresh just indexed. Reading it back beats
    // rebuilding the id from a path git may have normalised.
    const added =
      worktreePath === null
        ? undefined
        : (db
            .prepare("SELECT id FROM worktrees WHERE repo_id = ? AND branch = ?")
            .get(row.repo_id, req.branch) as { id: string } | undefined);

    return ok({
      checkedOutWorktreeId: added?.id ?? null,
      worktreePath
    });
  });

  bus.register("branch:switch", async (req) => {
    const live = rowOf(req.worktreeId);
    if (!live.ok) return live;
    const row = live.value;
    // Stashes are shared by linked worktrees. Multi-step switches acquire the
    // repository first, then the worktree, just like Pull. Holding only this
    // worktree would let a sibling's stash producer interleave with recovery.
    // A plain switch (no `changes`) is the "bring my changes" answer: Git
    // carries what it can and refuses, touching nothing, when it cannot.
    const switchWorktree = async (): Promise<Result<{ carried: boolean; left: boolean }>> => {
        const trackingRef = req.trackingRef ?? (req.resolveAmbiguous === true
          ? await ambiguousBranchTrackingRef(execGit, row.path, req.branch)
          : undefined);
        return req.changes === "merge"
          ? switchBranchCarryingChanges(execGit, row.path, req.branch, trackingRef).then(
              (r) => (r.ok ? ok({ carried: r.value.carried, left: false }) : r)
            )
          : req.changes === "leave"
            ? switchBranchLeavingChanges(execGit, row.path, req.branch, trackingRef).then(
                (r) => (r.ok ? ok({ carried: false, left: r.value.left }) : r)
              )
            : switchBranch(execGit, row.path, req.branch, trackingRef).then((r) =>
                r.ok ? ok({ carried: false, left: false }) : r
              );
    };
    const result = await (req.changes === "merge" || req.changes === "leave"
      ? operations.runRepositoryWorktree(row.repo_id, req.worktreeId, switchWorktree)
      : operations.run(req.worktreeId, switchWorktree));
    if (!result.ok) {
      // A leave whose rollback failed kept the work in a stash entry the
      // message names; the Stashes tab has to show it.
      if (result.error.code === "leave_rollback_failed") {
        emitEvent("stash:changed", { repoId: row.repo_id });
      }
      return result;
    }
    logMain(
      "info",
      "branch",
      `switched ${row.path} to ${req.branch}${
        result.value.carried
          ? " carrying uncommitted changes"
          : result.value.left
            ? " leaving uncommitted changes in the stash"
            : ""
      }`
    );
    // The worktree's branch column is now stale — re-list (branch is keyed by
    // path, so the id is stable) and recompute state so the header, graph, and
    // sidebar all reflect the new checkout.
    await indexer.refreshRepoWorktrees(row.repo_id);
    refresher.refreshWorktree(req.worktreeId);
    emitEvent("repo:changed", {
      profileId: row.profile_id,
      repoIds: [row.repo_id]
    });
    // The Stashes tab lists the entry the changes were left in.
    if (result.value.left) emitEvent("stash:changed", { repoId: row.repo_id });
    return ok(result.value);
  });

  bus.register("branch:rename", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === undefined) {
      return err({ ...notFound, message: "repo not found" });
    }
    const result = await operations.runRepository(req.repoId, () =>
      renameLocalBranch(
        execGit,
        repo.path,
        { branch: req.branch, expectedHead: req.expectedHead },
        req.newBranch
      )
    );
    if (!result.ok) {
      if (partialBranchMutationCodes.has(result.error.code)) {
        await publishBranchMutation(req.repoId, repo.profile_id);
      }
      return result;
    }
    logMain(
      "info",
      "branch",
      `renamed local branch ${req.branch} to ${req.newBranch} in ${repo.path}`
    );
    indexer.renamePinnedBranch(req.repoId, req.branch, req.newBranch);
    await publishBranchMutation(req.repoId, repo.profile_id);
    return ok(null);
  });

  bus.register("branch:delete", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === undefined) {
      return err({ ...notFound, message: "repo not found" });
    }
    const result = await operations.runRepository(req.repoId, () =>
      deleteLocalBranch(
        execGit,
        repo.path,
        { branch: req.branch, expectedHead: req.expectedHead },
        req.force === true
      )
    );
    if (!result.ok) {
      if (partialBranchMutationCodes.has(result.error.code)) {
        await publishBranchMutation(req.repoId, repo.profile_id);
      }
      return result;
    }
    logMain(
      "info",
      "branch",
      `${req.force === true ? "force-deleted" : "deleted"} local branch ${req.branch} in ${repo.path}`
    );
    await publishBranchMutation(req.repoId, repo.profile_id);
    return ok(null);
  });
}

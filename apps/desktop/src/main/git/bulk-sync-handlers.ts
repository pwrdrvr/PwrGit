import {
  err,
  ok,
  resolveSourceForgeRepo,
  siblingForkCandidates,
  type BulkSyncForkMode,
  type ForgeHostMap,
  type RepoIdentity,
  type SiblingForkCandidate
} from "@pwrgit/shared";
import { resolve } from "node:path";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import { withSyncTrigger } from "./sync-audit";
import { withResourceSource } from "../diagnostics/resource-usage";
import type { DB } from "../persistence/db";
import { loadBranchSelections, type TrackedAuthorsForHost } from "./sync-selection";
import { foldRefName } from "./bulk-fetch-collisions";
import { bulkSyncRepositories, type BulkSyncRepoInput } from "./bulk-sync";
import { execGit, sanitizeGitLogDetail } from "./dugite";
import { readForkSyncPrefs, readMirrorRemotes, readRemoteIdentities } from "./fork-sync-remotes";
import { listRemoteEndpoints } from "./git-service";
import type { RepoIndexer } from "./repo-indexer";
import type { WorktreeRefresher } from "./worktree-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { visibleRepoSql } from "./hidden-repos";
import { tagAutoChecksFor } from "./tag-auto-check";
import { AutomaticSyncPauses } from "./automatic-sync-pauses";
import {
  AutoFetchCoordinator,
  isCleanRemoteFetch,
  resolveCanonicalRepoKey
} from "./auto-fetch-coordinator";
import type { RemoteTipChecker } from "./remote-tip-checker";

export type BulkSyncHandlers = {
  /** Cancel work owned by a renderer window that has gone away. */
  releaseWebContents: (webContentsId: number) => void;
};

export type BulkSyncForkSupport = {
  /** Whether bulk soft-pull should sync clean fork branches with upstream. */
  enabled: () => boolean;
  readIdentity?: (repoId: string) => RepoIdentity | undefined;
  hostsForRemotes?: () => ForgeHostMap;
  ensureRemoteIdentities?: (
    repoId: string,
    candidates: readonly SiblingForkCandidate[]
  ) => Promise<boolean>;
  /** Active signed-in user (and any configured tracked users/bots) per forge
   *  host, so targeted fetches include their cached open-PR branches. */
  trackedAuthorsForHost?: TrackedAuthorsForHost;
  /** Called whenever bulk sync updated remote-tracking refs for a repository. */
  onRemoteRefsChanged?: (repoId: string) => void;
};

type RepoRow = {
  id: string;
  name: string;
  path: string;
  /** 1 when a present checkout's stored state, still for the branch it has
   * checked out, is clean and behind its upstream without being ahead: a
   * fast-forward Try pull can very likely make. */
  pullPending: number;
};
type WorktreeRow = {
  id: string;
  repoId: string;
  branch: string;
  path: string;
};

export function profileRepos(
  db: DB,
  profileId: string,
  repoIds?: readonly string[],
  options?: { syncForks?: boolean }
): BulkSyncRepoInput[] | null {
  const profile = db
    .prepare("SELECT id FROM profiles WHERE id = ?")
    .get(profileId) as { id: string } | undefined;
  if (profile === undefined) return null;
  if (repoIds?.length === 0) return [];
  // Drive scoped plans from the requested IDs, with one parameter even for
  // large scopes. CROSS JOIN keeps SQLite from scanning the profile first.
  const repoBindings = repoIds === undefined ? [] : [JSON.stringify([...new Set(repoIds)])];
  const repoSource = repoIds === undefined
    ? "repos r"
    : "json_each(?) wanted CROSS JOIN repos r ON r.id = wanted.value";
  const eligibleCheckout = "w.repo_id = r.id AND w.missing = 0";
  const pending = `s.branch = w.branch AND s.dirty = 0 AND s.has_upstream = 1
    AND (
      (s.behind > 0 AND s.ahead = 0)
      OR (? = 1 AND s.source_behind > 0 AND s.source_ahead = 0)
    )`;
  // The correlated lookup keeps SQLite from scanning unrelated state or
  // building a bloom filter over it for a scoped request.
  const pendingCheck = repoIds === undefined
    ? `JOIN worktree_state s ON s.worktree_id = w.id
       WHERE ${eligibleCheckout} AND ${pending}`
    : `WHERE ${eligibleCheckout} AND (
         SELECT ${pending} FROM worktree_state s INDEXED BY sqlite_autoindex_worktree_state_1
         WHERE s.worktree_id = w.id
       )`;
  const syncForks = options?.syncForks === true ? 1 : 0;
  const repos = db
    .prepare(
      // A hidden repository sits out Fetch all and Try pull all.
      `SELECT r.id, r.name, r.path,
         EXISTS (
           -- Stored state only orders the run's starts; Try pull re-inspects
           -- every checkout itself.
           SELECT 1 FROM worktrees w
           ${pendingCheck}
         ) AS pullPending
       FROM ${repoSource}
       WHERE r.profile_id = ? AND ${visibleRepoSql("r")}
       ORDER BY r.name COLLATE NOCASE, r.name, r.id`
    )
    .all(syncForks, ...repoBindings, profileId) as RepoRow[];
  if (repos.length === 0) return [];

  // Start from the matched IDs and check profile and visibility again before
  // looking up each repository's checkouts.
  const worktreeJoin = repoIds === undefined ? "JOIN" : "CROSS JOIN";
  const worktreeBindings = repoIds === undefined ? [] : [JSON.stringify(repos.map((r) => r.id))];
  const worktrees = db
    .prepare(
      `SELECT w.id, w.repo_id AS repoId, w.branch, w.path
       FROM ${repoSource}
       ${worktreeJoin} worktrees w ON w.repo_id = r.id
       -- A checkout that is gone has nothing to pull; the repo-level fetch
       -- still runs from the primary.
       WHERE r.profile_id = ? AND ${visibleRepoSql("r")} AND w.missing = 0
       ORDER BY w.repo_id, w.is_primary DESC, w.branch COLLATE NOCASE, w.id`
    )
    .all(...worktreeBindings, profileId) as WorktreeRow[];
  const byRepo = new Map<string, WorktreeRow[]>();
  for (const worktree of worktrees) {
    const rows = byRepo.get(worktree.repoId) ?? [];
    rows.push(worktree);
    byRepo.set(worktree.repoId, rows);
  }
  return repos.map(({ pullPending, ...repo }) => ({
    ...repo,
    ...(pullPending === 1 ? { pullPending: true } : {}),
    worktrees: (byRepo.get(repo.id) ?? []).map(
      ({ repoId: _repoId, ...row }) => row
    )
  }));
}

/** Profile-wide fetch and conservative pull handlers with cooperative cancel. */
export function registerBulkSyncHandlers(
  bus: CommandBus,
  db: DB,
  refresher: WorktreeRefresher,
  operations: WorktreeOperationQueue,
  indexer?: Pick<RepoIndexer, "refreshRepoRemoteBranches">,
  refreshIdentity?: (repoId: string) => void,
  /** A run is starting: look at the roots for new repositories too. */
  onRunStart?: (profileId: string) => void,
  forkSync?: BulkSyncForkSupport,
  fetchCoordinator: AutoFetchCoordinator = new AutoFetchCoordinator(),
  tipChecker?: Pick<RemoteTipChecker, "noteRepositoryChecked"> &
    Partial<Pick<RemoteTipChecker, "noteSyncStarted">>
): BulkSyncHandlers {
  const active = new Map<
    string,
    { controller: AbortController; webContentsId?: number }
  >();
  const automaticProfiles = new Set<string>();
  const pauses = new AutomaticSyncPauses(db);
  const lastScheduledMaintenance = new Map<string, number>();

  bus.register("remote:listAutomaticSyncPauses", ({ profileId }) =>
    ok({ pauses: pauses.list(profileId) }));
  bus.register("remote:pauseAutomaticSync", ({ profileId, repoId }) =>
    ok({ pause: pauses.pause(profileId, repoId) }));
  bus.register("remote:resumeAutomaticSync", ({ profileId, repoId }) => {
    const resumed = pauses.resume(profileId, repoId);
    if (resumed) {
      const row = db
        .prepare("SELECT path FROM repos WHERE id = ? AND profile_id = ?")
        .get(repoId, profileId) as { path: string } | undefined;
      if (row !== undefined) {
        fetchCoordinator.clearCooldown(row.path);
      }
    }
    return ok({ resumed });
  });

  const discoverSiblings = (
    profileId: string,
    repoId: string,
    cwd: string,
    trackedRemote: string | null,
    sourceRemote: string
  ): void => {
    const ensure = forkSync?.ensureRemoteIdentities;
    if (ensure === undefined) return;
    void listRemoteEndpoints(execGit, cwd).then((endpoints) => {
      if (!endpoints.ok) return;
      const identity = forkSync?.readIdentity?.(repoId);
      const hosts = forkSync?.hostsForRemotes?.() ?? {};
      const source = resolveSourceForgeRepo(
        endpoints.value,
        sourceRemote,
        identity,
        hosts
      );
      if (source === null) return;
      const candidates = siblingForkCandidates(endpoints.value, {
        sourceRemote,
        trackedRemote,
        source,
        hosts
      });
      if (candidates.length === 0) return;
      return ensure(repoId, candidates).then((changed) => {
        if (!changed) return;
        const latestIdentity = forkSync?.readIdentity?.(repoId);
        if (latestIdentity !== undefined) {
          emitEvent("repo:identityChanged", {
            profileId,
            identities: [{ repoId, identity: latestIdentity }]
          });
        }
        emitEvent("repo:changed", {
          profileId,
          repoIds: [repoId]
        });
        emitEvent("graph:changed", { repoId });
      });
    }).catch((cause: unknown) => {
      logMain(
        "debug",
        "forge",
        `bulk sync sibling fork discovery failed for ${cwd}: ${sanitizeGitLogDetail(cause)}`
      );
    });
  };

  bus.register("remote:cancelBulkSync", (req, ctx) => {
    const operation = active.get(req.operationId);
    if (operation === undefined) return ok({ cancelled: false });
    if (
      operation.webContentsId !== undefined &&
      ctx.webContentsId !== undefined &&
      operation.webContentsId !== ctx.webContentsId
    ) {
      return ok({ cancelled: false });
    }
    operation.controller.abort({
      kind: "remote",
      code: "aborted",
      message: "Repository synchronization was cancelled."
    });
    return ok({ cancelled: true });
  });

  bus.register("remote:bulkSync", async (req, ctx) => {
    if (req.operationId.trim() === "") {
      return err({
        kind: "validation",
        code: "invalid_operation_id",
        message: "Bulk synchronization needs an operation id."
      });
    }
    const automatic = req.automatic === true;
    const trigger = automatic ? "scheduled" : "manual";
    if (active.has(req.operationId) || (automatic && automaticProfiles.has(req.profileId))) {
      return err({
        kind: "remote",
        code: "operation_in_progress",
        message: "This bulk synchronization is already running."
      });
    }
    const syncForks = req.mode === "soft-pull" && forkSync?.enabled() === true;
    const repos = profileRepos(db, req.profileId, req.repoIds, { syncForks });
    if (repos === null) {
      return err({
        kind: "profile",
        code: "not_found",
        message: `No profile "${req.profileId}"`
      });
    }
    // Only manual Fetch all refreshes every configured ref. Manual Pull
    // all keeps all worktrees eligible and also includes explicit branches.
    const bounded = automatic || req.repoIds !== undefined || req.mode === "soft-pull";
    if (bounded) {
      loadBranchSelections(
        db,
        req.profileId,
        repos,
        Date.now(),
        false,
        forkSync?.trackedAuthorsForHost
      );
      if (!automatic && req.repoIds === undefined) {
        for (const repo of repos) repo.selection!.allWorktrees = true;
      }
    }
    if (syncForks) {
      const hosts = forkSync?.hostsForRemotes?.() ?? {};
      for (const repo of repos) {
        const mode: BulkSyncForkMode = req.forkModes?.[repo.id] ?? "sync";
        if (mode === "tracked") continue;
        const identity = forkSync?.readIdentity?.(repo.id);
        const parent =
          identity?.parent === undefined
            ? null
            : {
                hostname: identity.hostname,
                nameWithOwner: identity.parent.nameWithOwner
              };
        repo.forkSync = {
          mode,
          parent,
          ...(identity === undefined ? {} : { identity }),
          remoteIdentities: readRemoteIdentities(db, repo.id),
          forkSyncPrefs: readForkSyncPrefs(db, repo.id),
          mirrorRemotes: readMirrorRemotes(db, repo.id),
          hosts,
          ...(forkSync?.ensureRemoteIdentities === undefined
            ? {}
            : {
                onDiscoverSiblings: (trackedRemote, sourceRemote) =>
                  discoverSiblings(
                    req.profileId,
                    repo.id,
                    repo.path,
                    trackedRemote,
                    sourceRemote
                  )
              })
        };
      }
    }

    onRunStart?.(req.profileId);

    const controller = new AbortController();
    const abortFromContext = (): void => controller.abort(ctx.signal?.reason);
    if (ctx.signal?.aborted === true) abortFromContext();
    else ctx.signal?.addEventListener("abort", abortFromContext, { once: true });
    active.set(req.operationId, {
      controller,
      ...(ctx.webContentsId === undefined
        ? {}
        : { webContentsId: ctx.webContentsId })
    });
    if (automatic) automaticProfiles.add(req.profileId);
    logMain(
      "info",
      "remote",
      `bulk ${req.mode} started for profile ${req.profileId}: ${repos.length} repositories (${trigger})`
    );
    try {
      const scope = req.repoIds === undefined ? "all" : "recent";
      const summary = await withSyncTrigger(`${trigger}:bulk-${req.mode}:${scope}`, () =>
        withResourceSource(req.mode === "fetch" ? "bulk-fetch" : "bulk-pull", () => bulkSyncRepositories(execGit, repos, {
        operationId: req.operationId,
        mode: req.mode,
        ...(bounded ? { fetchScope: "targeted" } : {}),
        signal: controller.signal,
        fetchCoordinator,
        ...(automatic ? {
          withAutomaticSync: (repo, work) => pauses.run(req.profileId, repo, req.mode, work),
          lastScheduledMaintenance
        } : {}),
        runRepository: (repoId, operation) =>
          operations.runRepository(repoId, operation),
        runWorktree: (worktreeId, operation) =>
          operations.run(worktreeId, operation),
        onRepoSyncStart: (repo) => {
          tipChecker?.noteSyncStarted?.(repo.id);
        },
        onProgress: (progress) =>
          emitEvent("remote:bulkSyncProgress", progress),
        onRepoCompleted: async (repo, result, meta) => {
          const canonicalKey = meta?.canonicalKey ?? resolveCanonicalRepoKey(repo.path);
          const targetGen = fetchCoordinator.currentRefGeneration(canonicalKey);
          const fetched = result.remotes.some(
            (remote) => remote.outcome === "fetched"
          );
          const fetchedChanges = fetched && result.refsChanged !== false;
          const sharedRefsAdvanced = fetchCoordinator.needsRepoRefresh(canonicalKey, repo.id);
          const shouldRefreshRemoteState = fetchedChanges || sharedRefsAdvanced;
          const headMoved = result.worktrees.some(
            (worktree) =>
              worktree.outcome === "updated" ||
              (worktree.afterHead !== undefined &&
                worktree.afterHead !== worktree.beforeHead)
          );
          const pushedFork = result.worktrees.some(
            (worktree) =>
              worktree.forkPushes?.some((push) => push.outcome === "pushed") ===
              true
          );
          if (shouldRefreshRemoteState) refreshIdentity?.(repo.id);
          if (shouldRefreshRemoteState || pushedFork) {
            forkSync?.onRemoteRefsChanged?.(repo.id);
          }
          if ((shouldRefreshRemoteState || pushedFork) && indexer !== undefined) {
            try {
              const indexed = await operations.runRepository(repo.id, () =>
                indexer.refreshRepoRemoteBranches(repo.id)
              );
              if (!indexed.ok) {
                logMain(
                  "warn",
                  "remote",
                  `bulk ${req.mode} branch-index refresh failed for ${repo.path}: ${indexed.error.message}`
                );
              }
            } catch (cause) {
              logMain(
                "warn",
                "remote",
                `bulk ${req.mode} branch-index refresh failed for ${repo.path}: ${sanitizeGitLogDetail(cause)}`
              );
            }
          }
          if (shouldRefreshRemoteState || headMoved || pushedFork) {
            try {
              const local = !shouldRefreshRemoteState && !pushedFork && headMoved && result.refsChanged === false
                ? repo.selection?.localRefresh : undefined;
              const base = local && refresher.refreshWorktrees
                ? await refresher.defaultRef?.(repo.id, repo.path).catch(() => undefined) : undefined;
              // If the graph base moved, every checkout's comparison may
              // have changed. Unknown or shared changes keep the full pass.
              if (local && base && base !== "HEAD" && !local.movedBranches.has(foldRefName(base)) && refresher.refreshWorktrees) {
                await refresher.refreshWorktrees(repo.id, repo.worktrees.filter(w => local.ids.has(w.id)));
              } else {
                await refresher.refreshRepoWorktrees(repo.id);
              }
            } catch (cause) {
              logMain(
                "warn",
                "remote",
                `bulk ${req.mode} state refresh failed for ${repo.path}: ${sanitizeGitLogDetail(cause)}`
              );
            }
          }
          if (shouldRefreshRemoteState && targetGen > 0) {
            fetchCoordinator.markRepoRefreshed(canonicalKey, repo.id, targetGen);
          }
          if (headMoved || pushedFork) {
            emitEvent("graph:changed", { repoId: repo.id });
          }
          const remoteChecked =
            fetched || result.remotes.some((remote) => remote.reason === "unchanged");
          const attemptedRemotes = result.remotes.filter(
            (remote) => remote.reason !== "not_targeted" && remote.reason !== "skip_fetch_all"
          );
          const allAttemptedClean =
            result.outcome !== "cancelled" &&
            attemptedRemotes.length > 0 &&
            attemptedRemotes.every(isCleanRemoteFetch);
          if (allAttemptedClean) {
            const allRemotesFetched = attemptedRemotes.length === result.remotes.length;
            // Record worktree freshness when every attempted remote succeeded
            // cleanly (ignoring intentionally untargeted or skipFetchAll
            // remotes), and mark `full` only when every remote in the repo was
            // fetched. Coalesced/cooldown siblings register worktreeKeys
            // without double-advancing canonical backoff or clearing answers.
            tipChecker?.noteRepositoryChecked(repo.id, {
              full: req.mode === "fetch" && !bounded && allRemotesFetched,
              changed: shouldRefreshRemoteState,
              userAction: false,
              coalesced: meta?.coalesced === true,
              worktreeKeys: repo.worktrees
                .filter(w => !bounded || repo.selection?.selectedPaths?.has(resolve(w.path)))
                .map(w => `${w.id}\0${w.branch}`)
            });
          }
          if (remoteChecked && meta?.coalesced !== true) {
            // Timed and bulk syncs check tags as a toolbar Fetch does: behind
            // the sync menu's switch, hourly at most, a few at a time.
            tagAutoChecksFor(db).afterSync(repo.id);
          }
          const details = [trigger];
          if (result.automaticSyncPause) details.push(`paused=${result.automaticSyncPause.source}`);
          // An "updated" worktree can reflect only a sibling fork push.
          if (headMoved && result.worktrees.some(({ beforeHead, afterHead }) =>
            beforeHead !== undefined && afterHead !== undefined && beforeHead !== afterHead
          )) details.push("HEAD moved");
          if (pushedFork) details.push("fork pushed");
          logMain(
            result.outcome === "failed" ? "warn" : "info",
            "remote",
            `bulk ${req.mode} ${result.outcome} for ${repo.path} (${details.join(", ")})`
          );
        }
      })));
      logMain(
        summary.cancelled ? "warn" : "info",
        "remote",
        `bulk ${req.mode} finished for profile ${req.profileId}: ${summary.counts.repos.success} succeeded, ${summary.counts.repos.partial} partial, ${summary.counts.repos.skipped} skipped, ${summary.counts.repos.failed} failed, ${summary.counts.repos.cancelled} cancelled (${trigger})`
      );
      return ok(summary);
    } finally {
      active.delete(req.operationId);
      if (automatic) automaticProfiles.delete(req.profileId);
      ctx.signal?.removeEventListener("abort", abortFromContext);
    }
  });

  return {
    releaseWebContents: (webContentsId) => {
      for (const operation of active.values()) {
        if (operation.webContentsId !== webContentsId) continue;
        operation.controller.abort({
          kind: "remote",
          code: "aborted",
          message: "The window that started synchronization was closed."
        });
      }
    }
  };
}

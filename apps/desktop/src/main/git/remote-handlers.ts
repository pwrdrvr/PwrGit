import {
  err,
  ok,
  parseForgeRemote,
  forkSyncRemoteAliases,
  mirrorRefusal,
  type MirrorRefusal,
  resolveSourceForgeRepo,
  siblingForkCandidates,
  type PullProgressPhase,
  type PwrGitError,
  type RemoteActivityPhase,
  type CloneRepository,
  type DeepenHistoryResult,
  type ForkStatus,
  type ForkSyncPush,
  type ForkSyncTarget,
  type ForkTrackingOffer,
  type ForgeHostMap,
  type RemoteTagVisibility,
  type Repo,
  type RepoIdentity,
  type Result,
  type SiblingForkCandidate
} from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import {
  execGit,
  requireExit0,
  sanitizeGitLogDetail,
  sanitizeGitOutput,
  type GitExec
} from "./dugite";
import { addForkParentRemote } from "./fork-remotes";
import { deepenHistory, readShallowBoundaries } from "./shallow-history";
import { checkRemoteTips, ensureForkParentRemote } from "./auto-remote-check";
import { fetchButtonBranches, type ButtonFetch } from "./bulk-sync";
import { classifyAuthFailure } from "./auth-failure";
import {
  buttonSelection,
  persistBranchWatch,
  reconcileRemoteWatches,
  watchWrites,
  type TrackedAuthorsForHost
} from "./sync-selection";
import {
  AdvertisedBranchCache,
  discoverRemoteBranches,
  fetchSingleRemoteBranch
} from "./remote-branch-discovery";
import { manualSyncLabel, withSyncTrigger } from "./sync-audit";
import { AutomaticSyncPauses } from "./automatic-sync-pauses";
import {
  addRemote,
  commitsSince,
  headCommit,
  controlledGit,
  fetchAllRemotes,
  fetchNamedRemote,
  fetchNamedRemotes,
  fetchRemote,
  forkFetchRemotes,
  inspectRemoteDivergence,
  inspectRemoteReset,
  listRemoteEndpoints,
  pullFastForward,
  planPushRefs,
  pushBranchWithLease,
  pushPlannedRefs,
  pushRefLabel,
  pushRemote,
  rebaseOntoUpstream,
  removeRemote,
  resetToRemote,
  resetToUpstream,
  resolveForkStatus,
  resolveResetTargets,
  updateRemote,
  verifiedForkPushUrl,
  type FastForwardTarget,
  type ForkParentHint,
  type ForkStatusOptions,
  type PullOutcome
} from "./git-service";
import {
  forgetForkSyncRemotePref,
  readForkSyncPrefs,
  readMirrorRemotes,
  setMirrorRemote,
  readRemoteIdentities,
  renameForkSyncRemotePref,
  setForkSyncRemotePref
} from "./fork-sync-remotes";
import {
  RemoteActivityRegistry,
  type RemoteActivityHandle,
  type RemoteActivityInput
} from "./remote-activity";
import type { WorktreeRefresher } from "./worktree-handlers";
import type { RepoIndexer } from "./repo-indexer";
import { liveWorktreePath, worktreeMissingError } from "./worktree-liveness";
import {
  formatPullDuration,
  PULL_RECOVERY_OPERATION_TIMEOUT_MS,
  PULL_RECOVERY_STALL_TIMEOUT_MS,
  PULL_RECOVERY_STALL_WARNING_MS,
  pullPhaseDescription,
  PullWatchdog,
  type PullWatchdogPhase,
  type PullWatchdogSnapshot
} from "./pull-watchdog";
import {
  applySshRemoteRecovery,
  inspectSshPushRecovery,
  inspectSshRemoteRecovery,
  inspectSshRemotesRecovery,
  testSshRemoteRecovery
} from "./ssh-remote-recovery";
import { RemoteTipChecker, type RemoteCheckAnswer } from "./remote-tip-checker";
import { resolveCanonicalRepoKey, type AutoFetchCoordinator } from "./auto-fetch-coordinator";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { mapLimit } from "../util/map-limit";
import { inspectForkTracking, repairForkTracking } from "./fork-tracking";
import { inspectRetrack, listTrackingOptions, retrackBranch } from "./branch-tracking";
import { readRemoteConfig, tagSourcesFor, wasStopped, type RemoteConfig } from "./tag-sources";
import {
  clearTagVisibility,
  noteMovedOn,
  readTagVisibility,
  renameTagVisibility,
  writeTagVisibility
} from "./tag-visibility";
import { tagAutoChecksFor } from "./tag-auto-check";

/** Forge reads at once while confirming extra forks for tracking repair. */
const FORK_CANDIDATE_READS = 3;

const seconds = (startedAt: number): string =>
  `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;


/** What `remote:setMirror` says when a remote cannot be a mirror. */
const MIRROR_REFUSALS: Record<MirrorRefusal, (remote: string) => string> = {
  is_source: (remote) => `${remote} is what mirrors follow, so it cannot mirror itself.`,
  not_a_forge: (remote) =>
    `${remote} does not name a repository on a forge PwrGit knows, so a push there cannot be checked.`,
  push_url_differs: (remote) =>
    `${remote} pushes somewhere other than it fetches from. Give it one push URL to mirror to it.`,
  same_repository: (remote) => `${remote} is the same repository as origin, not a copy of it.`
};

export const PULL_REFRESH_WAIT_LIMIT_MS = 2 * 60_000;

const APP_AUTHORED_PULL_CODES = new Set([
  "fork_sync_stale",
  "pull_stale",
  "fork_source_missing",
  "detached_head",
  "remote_missing",
  "upstream_branch_gone"
]);

function sanitizeRemoteError(error: PwrGitError): PwrGitError {
  if (
    error.code === "canceled" ||
    error.code === "not_fast_forward" ||
    error.code === "push_denied"
  ) {
    return error.detail === undefined
      ? error
      : { ...error, detail: sanitizeGitOutput(error.detail) };
  }
  const message = sanitizeGitOutput(error.message) || error.message;
  return {
    ...error,
    message,
    ...(error.detail === undefined
      ? {}
      : { detail: sanitizeGitOutput(error.detail) })
  };
}

function safePullError(
  error: PwrGitError,
  phase: PullWatchdogPhase,
  elapsedMs: number,
  activityOutput = ""
): PwrGitError {
  if (error.code === "pull_stalled" || error.code === "pull_timed_out") {
    return {
      ...error,
      detail:
        error.detail !== undefined
          ? sanitizeGitOutput(error.detail)
          : activityOutput
    };
  }
  // A cancel is an outcome the user chose, not a failure to explain to them.
  if (error.code === "canceled") {
    return {
      kind: error.kind,
      code: error.code,
      message: `Pull canceled during ${pullPhaseDescription(phase)} after ${formatPullDuration(elapsedMs)}.`
    };
  }
  if (error.code === "not_fast_forward") return error;
  // Entirely app-authored: preserve the recovery name and missing/duplicate
  // marker guidance. Git-derived failure text still goes through the cases below.
  if (error.code === "pull_stash_ownership") return error;
  const base = { kind: error.kind, code: error.code };
  const elapsed = formatPullDuration(elapsedMs);
  if (error.code === "no_upstream") {
    return {
      ...base,
      message:
        "The current branch has no usable upstream. Configure an upstream branch, then retry Pull.",
      detail:
        error.detail !== undefined
          ? sanitizeGitOutput(error.detail)
          : activityOutput
    };
  }
  if (APP_AUTHORED_PULL_CODES.has(error.code)) {
    return {
      ...base,
      message: error.message,
      detail:
        error.detail !== undefined
          ? sanitizeGitOutput(error.detail)
          : activityOutput
    };
  }
  // Preserve sanitized Git output in `detail` so the status card's Git-output
  // block and Copy quote what Git actually wrote instead of echoing PwrGit's
  // own summary sentence when a fast failure finishes before the live tail emits.
  const detail =
    sanitizeGitOutput(error.detail ?? error.message) || activityOutput;
  switch (error.code) {
    case "authentication_required":
      return {
        ...base,
        message: `Pull needs authentication during ${pullPhaseDescription(phase)} after ${elapsed}. Configure a credential manager, authenticated remote, or SSH key, then retry. PwrGit does not open terminal credential prompts. See Logs for details.`,
        detail
      };
    case "stash_reapply_failed":
      return {
        ...base,
        message: `Pull stopped during ${pullPhaseDescription(phase)} after ${elapsed}. PwrGit could not reapply the saved local changes; the stash was kept. See Logs for details.`,
        detail
      };
    case "pull_rollback_failed":
      return {
        ...base,
        message: `Pull stopped during ${pullPhaseDescription(phase)} after ${elapsed}, and PwrGit could not fully restore the original checkout. Inspect the worktree and stash before retrying. See Logs for details.`,
        detail
      };
    default:
      return {
        ...base,
        message: `Pull failed during ${pullPhaseDescription(phase)} after ${elapsed}. See Logs for Git details, then retry.`,
        detail
      };
  }
}

async function waitForRefresh(
  refresh: Promise<void>,
  timeoutMs = PULL_REFRESH_WAIT_LIMIT_MS
): Promise<"complete" | "timed_out"> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      refresh.then(() => "complete" as const),
      new Promise<"timed_out">((resolve) => {
        timeout = setTimeout(() => resolve("timed_out"), timeoutMs);
      })
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

const notFound: PwrGitError = {
  kind: "repo",
  code: "not_found",
  message: "worktree not found"
};

export function registerRemoteHandlers(
  bus: CommandBus,
  db: DB,
  refresher: WorktreeRefresher,
  operations: WorktreeOperationQueue,
  indexer?: Pick<RepoIndexer, "refreshRepoRemoteBranches">,
  /** Re-read this repo's forge identity. `force` skips the freshness gate —
   *  the repo's own remotes just changed, so the stored row is wrong now
   *  however recently it was written. */
  refreshIdentity?: (repoId: string, options?: { force?: boolean }) => void,
  /** The stored forge identity, for the reset dialog's fork-source card. */
  readIdentity?: (repoId: string) => RepoIdentity | undefined,
  hostsForRemotes?: () => ForgeHostMap,
  /** One repository as the forge reports it, or null when the host is off,
   *  unknown, or will not answer. Confirms the extra forks the tracking
   *  repair may offer; without it only `origin` is ever offered. */
  viewForgeRepo?: (
    identity: Pick<RepoIdentity, "host" | "hostname">,
    nameWithOwner: string
  ) => Promise<CloneRepository | null>,
  isFocused: () => boolean = () => true,
  /** Background lookup for sibling remotes not yet cached in `repo_remote_identity`. */
  ensureRemoteIdentities?: (
    repoId: string,
    candidates: readonly SiblingForkCandidate[]
  ) => Promise<boolean>,
  /** Shared canonical fetch coordinator so explicit Fetch/Pull/Push updates
   *  automatic sync cooldown and clears confirmed-absent ref entries. */
  fetchCoordinator?: AutoFetchCoordinator,
  /** Active signed-in user (and any configured tracked users/bots) per forge
   *  host, so targeted Fetch/Pull includes their cached open-PR branches. */
  trackedAuthorsForHost?: TrackedAuthorsForHost
) {
  // Every long-running remote command reports through one registry: the live
  // status surfaces read it, and the cancel button acts on it.
  const activities = new RemoteActivityRegistry({
    emit: (list) => emitEvent("remote:activity", { activities: list }),
    log: (level, message) => logMain(level, "remote", message)
  });
  const discoveryCache = new AdvertisedBranchCache();

  // Not-found and a gone checkout both refuse in the lookup itself, so no
  // handler below can reach git without the check.
  const worktreeOf = (
    worktreeId: string
  ): Result<{
    path: string;
    repoId: string;
    branch: string | null;
  }> => {
    const row = db
      .prepare(
        "SELECT path, repo_id AS repoId, branch, missing FROM worktrees WHERE id = ?"
      )
      .get(worktreeId) as
      | { path: string; repoId: string; branch?: string; missing?: number }
      | undefined;
    if (row === undefined) return err(notFound);
    if (row.missing === 1) return err(worktreeMissingError(row.path));
    return ok({
      path: row.path,
      repoId: row.repoId,
      branch: row.branch ?? null
    });
  };

  const pathOf = (worktreeId: string): Result<string> =>
    liveWorktreePath(db, worktreeId);

  const repoOf = (
    repoId: string
  ): { path: string; name: string; profileId: string } | null => {
    const row = db
      .prepare("SELECT path, name, profile_id AS profileId FROM repos WHERE id = ?")
      .get(repoId) as
      | { path: string; name?: string; profileId?: string }
      | undefined;
    if (row === undefined) return null;
    // Naming falls back to the id rather than refusing: a status card that
    // cannot say which repository it belongs to is still better than none.
    return {
      path: row.path,
      name: row.name ?? repoId,
      profileId: row.profileId ?? ""
    };
  };

  // The stored identity row, never a forge call: fork surfaces answer from
  // what is known, and an unknown parent falls back to the `upstream` naming
  // convention.
  const forkParentOf = (repoId: string): ForkParentHint | null => {
    const identity = readIdentity?.(repoId);
    return identity?.parent === undefined
      ? null
      : {
          hostname: identity.hostname,
          nameWithOwner: identity.parent.nameWithOwner
        };
  };

  const forkStatusOptionsOf = (repoId: string): ForkStatusOptions => ({
    remoteIdentities: readRemoteIdentities(db, repoId),
    forkSyncPrefs: readForkSyncPrefs(db, repoId),
    mirrorRemotes: readMirrorRemotes(db, repoId),
    hosts: hostsForRemotes?.() ?? {}
  });

  const discoverSiblingForks = (
    repoId: string,
    cwd: string,
    trackedRemote: string | null,
    sourceRemote: string
  ): void => {
    if (ensureRemoteIdentities === undefined) return;
    void listRemoteEndpoints(execGit, cwd).then((endpoints) => {
      if (!endpoints.ok) return;
      const identity = readIdentity?.(repoId);
      const hosts = hostsForRemotes?.() ?? {};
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
      return ensureRemoteIdentities(repoId, candidates).then((changed) => {
        if (!changed) return;
        const repo = repoOf(repoId);
        const latestIdentity = readIdentity?.(repoId);
        if (repo !== null && latestIdentity !== undefined) {
          emitEvent("repo:identityChanged", {
            profileId: repo.profileId,
            identities: [{ repoId, identity: latestIdentity }]
          });
        }
        if (repo !== null) {
          emitEvent("repo:changed", {
            profileId: repo.profileId,
            repoIds: [repoId]
          });
        }
        emitEvent("graph:changed", { repoId });
      });
    }).catch((cause: unknown) => {
      logMain(
        "debug",
        "forge",
        `sibling fork lookup failed for ${repoId}: ${sanitizeGitLogDetail(cause)}`
      );
    });
  };

  /**
   * Wrap `execGit` so one activity sees every command it runs, the output Git
   * writes, and the liveness that proves the transfer is moving.
   *
   * `signal` is a parameter rather than `activity.signal` because Pull has a
   * watchdog of its own and must hand Git ONE signal that carries both — a
   * cancel and a stall have to reach the same process.
   */
  const activityGit = (
    activity: RemoteActivityHandle,
    signal: AbortSignal | undefined
  ): GitExec => {
    const controlled = controlledGit(execGit, {
      ...(signal === undefined ? {} : { signal }),
      onActivity: activity.onActivity,
      onStderr: activity.onStderr
    });
    return async (args, cwd, options) => {
      activity.setCommand(args);
      let clear = true;
      try {
        const result = await controlled(args, cwd, options);
        // Keep the failing Git command visible on the settled card and Copy report.
        clear = result.ok && result.value.exitCode === 0;
        return result;
      } catch (cause) {
        clear = false;
        throw cause;
      } finally {
        if (clear) activity.setCommand(null);
      }
    };
  };

  // Assigned by the automatic-check block below, which owns their state.
  let yieldAutoChecks: (repoId: string) => void = () => undefined;
  let remoteOperationSucceeded: () => void = () => undefined;

  /**
   * Run one tracked remote command under its repository lock: registered
   * BEFORE the lock is taken, so waiting behind another operation shows as
   * `queued` instead of as a silent spinner, moved to `phase` once it owns the
   * lock, and always retired afterwards.
   */
  const tracked = async <T>(
    input: RemoteActivityInput,
    phase: RemoteActivityPhase,
    run: (git: GitExec, activity: RemoteActivityHandle) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> => {
    // Something the user asked for outranks a background check: stop it
    // rather than queue this behind it.
    yieldAutoChecks(input.repoId);
    const activity = activities.begin(input);
    try {
      const result = await operations.runRepository(input.repoId, async () => {
        activity.setPhase(phase);
        const combined = signal === undefined
          ? activity.signal
          : AbortSignal.any([activity.signal, signal]);
        return run(activityGit(activity, combined), activity);
      });
      if (typeof result === "object" && result !== null && "ok" in result && result.ok === true) {
        remoteOperationSucceeded();
      }
      return result;
    } finally {
      activity.finish();
    }
  };

  bus.register("remote:activities", () => ok(activities.list()));

  bus.register("remote:activityLog", (req) => {
    const lines = activities.logFor(req.operationId);
    return ok(lines === null ? null : { lines });
  });

  bus.register("remote:cancelActivity", (req) =>
    ok({
      canceled: activities.cancel(
        req.operationId,
        "Stopped at your request."
      )
    })
  );

  const refreshRemoteBranches = async (
    repoId: string,
    operation: string,
    options: { emitChanged?: boolean; invalidateDiscovery?: boolean } = {}
  ): Promise<void> => {
    // Any fetch/pull/push/remote-edit other than single-branch fetch (which
    // calls `discoveryCache.markFetched`) invalidates the discovery cache, so
    // branches with local namesakes (omitted from SQLite `remote_branches`)
    // never linger as "not fetched".
    if (options.invalidateDiscovery !== false) {
      discoveryCache.invalidate(repoId);
    }
    if (indexer === undefined) return;
    try {
      const refreshed = await indexer.refreshRepoRemoteBranches(repoId);
      if (refreshed.ok) {
        if (options.emitChanged === false) return;
        // The refs listing moved even when no checkout's state did (a new
        // branch on a remote), and the worktree refresh announces only state.
        // Name the repository, so the sidebar re-reads its row and its
        // Branches and Remotes sections reload; nothing else does.
        const row = db
          .prepare("SELECT profile_id FROM repos WHERE id = ?")
          .get(repoId) as { profile_id: string } | undefined;
        if (row !== undefined) {
          emitEvent("repo:changed", {
            profileId: row.profile_id,
            repoIds: [repoId]
          });
        }
      } else {
        logMain(
          "warn",
          "remote",
          `${operation} branch-index refresh failed for ${repoId}: ${refreshed.error.message}`
        );
      }
    } catch (cause) {
      logMain(
        "warn",
        "remote",
        `${operation} branch-index refresh failed for ${repoId}: ${sanitizeGitLogDetail(cause)}`
      );
    }
  };

  // Background checks belong to main: a renderer effect alone cannot cap the
  // number of Git children across profile windows or rapid selection changes.
  //
  // They are NOT tracked activities. The registry drives the header's buttons,
  // its status card and the elsewhere-toast, so a check registered there
  // turned the Fetch button into a spinner and locked Pull and Push for up to
  // the whole timeout, every minute, without the user having asked for
  // anything. The registry exists for commands that can wedge with no end;
  // these carry their own timeout instead, and give way to any tracked
  // operation on the same repository (see `yieldAutoChecks` in `tracked`).
  type AutoCheckStatus = "checked" | "untracked" | "unavailable" | "superseded";
  const AUTO_CHECK_SUPERSEDED = "superseded by a remote operation";
  const AUTO_CHECK_PAUSED = "paused by automatic sync CPU protection";
  const autoCheckAborts = new Map<string, Set<AbortController>>();
  const canonicalRepoByPath = new Map<string, string>();
  const repoIdsByCanonical = new Map<string, Set<string>>();
  const canonicalRepoKey = (repoId: string): string => {
    const repo = repoOf(repoId);
    const key = (() => {
      if (repo === null) return repoId;
      let resolved = canonicalRepoByPath.get(repo.path);
      if (resolved === undefined) {
        resolved = resolveCanonicalRepoKey(repo.path);
        canonicalRepoByPath.set(repo.path, resolved);
      }
      return resolved;
    })();
    let members = repoIdsByCanonical.get(key);
    if (members === undefined) {
      members = new Set();
      repoIdsByCanonical.set(key, members);
    }
    members.add(repoId);
    return key;
  };
  const abortAutoChecks = (canonicalKey: string): void => {
    for (const controller of autoCheckAborts.get(canonicalKey) ?? []) {
      controller.abort(AUTO_CHECK_SUPERSEDED);
    }
  };
  const automaticSyncPauses = new AutomaticSyncPauses(db);
  let networkPausedUntil = 0;

  yieldAutoChecks = (repoId) => {
    const canonical = canonicalRepoKey(repoId);
    abortAutoChecks(canonical);
    tagAutoChecksFor(db).yield(repoId);
    tipChecker.invalidateRepository(repoId);
  };
  remoteOperationSucceeded = () => { networkPausedUntil = 0; };

  const tipChecker = new RemoteTipChecker({
    isFocused,
    resolveRepository: canonicalRepoKey,
    isExternalSyncActive: (canonical) => fetchCoordinator?.isFetchInFlight(canonical) ?? false,
    isAmbientPaused: (canonical) => {
      const members = repoIdsByCanonical.get(canonical);
      if (members === undefined) return false;
      for (const repoId of members) {
        if (automaticSyncPauses.isPaused(repoId)) return true;
      }
      return false;
    },
    onLockForRemoval: (canonical) => {
      abortAutoChecks(canonical);
      repoIdsByCanonical.delete(canonical);
      for (const [path, mapped] of canonicalRepoByPath) {
        if (mapped === canonical) canonicalRepoByPath.delete(path);
      }
    },
    // Combined single-query lookup avoids duplicate `worktreeOf` SQLite reads
    // per visible row during reconcile/request/run.
    describeWorktree: (id) => {
      const row = worktreeOf(id);
      if (!row.ok) return null;
      return {
        key: `${id}\0${row.value.branch ?? ""}`,
        repository: row.value.repoId
      };
    },
    check: async (ids, request) => {
      const answers = new Map<string, RemoteCheckAnswer>();
      const worktrees: { id: string; path: string; repoId: string; branch: string }[] = [];
      for (const id of ids) {
        const live = worktreeOf(id);
        if (!live.ok) { answers.set(id, live); continue; }
        if (live.value.branch === null) { answers.set(id, ok({ status: "untracked" })); continue; }
        worktrees.push({ id, ...live.value, branch: live.value.branch });
      }
      const first = worktrees[0];
      if (first === undefined) return answers;
      const distinctRepoIds = [...new Set(worktrees.map((w) => w.repoId))].sort();
      const repo = repoOf(first.repoId);
      const canonical = canonicalRepoKey(first.repoId);
      const finishAll = (status: AutoCheckStatus | "paused"): typeof answers => {
        for (const w of worktrees) answers.set(w.id, status === "paused" ? status : ok({ status }));
        return answers;
      };
      if (repo === null || Date.now() < networkPausedUntil) return finishAll("unavailable");
      // Ambient tip checks can fetch refspecs and refresh checkout status.
      // Selection is a direct request to check this checkout.
      const automatic = request.reason !== "selected" && request.reason !== "hover";
      const isAnyPaused = (): boolean =>
        distinctRepoIds.some((repoId) => automaticSyncPauses.isPaused(repoId));
      if (automatic && isAnyPaused()) return finishAll("paused");
      const controller = new AbortController();
      const superseded = () => finishAll(controller.signal.reason === AUTO_CHECK_PAUSED ? "paused" : "superseded");
      const aborts = autoCheckAborts.get(canonical) ?? new Set();
      aborts.add(controller);
      autoCheckAborts.set(canonical, aborts);
      const timeout = AbortSignal.timeout(12_000);
      const signal = AbortSignal.any([controller.signal, timeout]);
      const git = controlledGit(execGit, { signal });
      let waitedForLock = false;
      const runAllRepositories = <T>(repoIds: readonly string[], run: () => Promise<T>): Promise<T> => {
        const next = (index: number): Promise<T> =>
          index >= repoIds.length
            ? run()
            : operations.runRepository(repoIds[index]!, () => next(index + 1));
        return next(0);
      };
      const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
        const queuedAt = Date.now();
        return runAllRepositories(distinctRepoIds, () => {
          if (Date.now() - queuedAt > 250) waitedForLock = true;
          if (automatic && isAnyPaused()) {
            controller.abort(AUTO_CHECK_PAUSED);
            throw controller.signal.reason;
          }
          return run();
        });
      };
      const unavailable = (cause: unknown): void => {
        const detail = sanitizeGitLogDetail(cause);
        if ((timeout.aborted && !waitedForLock) || /network is unreachable|could not resolve|failed to connect|connection timed out|no route to host/i.test(detail)) {
          networkPausedUntil = Date.now() + 2 * 60_000;
        }
        logMain("debug", "remote", `automatic tip check (${request.reason}, userAction=${request.userAction}) unavailable for ${repo.path}: ${detail}`);
      };
      let fetched = false;
      try {
        const identity =
          distinctRepoIds
            .map((repoId) => readIdentity?.(repoId))
            .find((id) => id?.parent !== undefined) ??
          readIdentity?.(first.repoId);
        if (identity?.parent !== undefined) {
          const ensured = await exclusive(() => ensureForkParentRemote(
            git, first.path,
            { hostname: identity.hostname, nameWithOwner: identity.parent!.nameWithOwner },
            { hostname: identity.hostname, nameWithOwner: identity.nameWithOwner },
            hostsForRemotes?.() ?? {}
          ));
          if (controller.signal.aborted) return superseded();
          if (!ensured.ok) { unavailable(ensured.error.message); return finishAll("unavailable"); }
        }
        const forkParent =
          distinctRepoIds
            .map((repoId) => forkParentOf(repoId))
            .find((parent) => parent !== null) ?? null;
        const result = await checkRemoteTips(git, worktrees, forkParent, exclusive, () => { fetched = true; });
        if (controller.signal.aborted) return superseded();
        for (const w of worktrees) {
          const answer = result.get(w.id);
          if (answer !== undefined && !answer.ok) unavailable(answer.error.message);
          answers.set(w.id, {
            answer: ok({ status: answer?.ok ? answer.value : "unavailable" }),
            changed: fetched
          });
        }
        return answers;
      } catch (cause) {
        if (controller.signal.aborted) return superseded();
        unavailable(cause);
        return finishAll("unavailable");
      } finally {
        aborts.delete(controller);
        if (aborts.size === 0) autoCheckAborts.delete(canonical);
        if (fetched) {
          const bumpedGen = fetchCoordinator?.bumpRefGeneration(canonical);
          const byRepoId = new Map<string, typeof worktrees>();
          for (const w of worktrees) {
            const list = byRepoId.get(w.repoId) ?? [];
            list.push(w);
            byRepoId.set(w.repoId, list);
          }
          for (const [repoId, repoWorktrees] of byRepoId) {
            if (refresher.refreshWorktrees !== undefined) {
              // Batch the whole visible worktree set once: avoids O(W^2) SQLite/IPC
              // reloads and W+1 uncoalesced repo:changed / graph:changed events.
              await refreshRemoteBranches(repoId, "automatic check", { emitChanged: false });
              await refresher.refreshWorktrees(repoId, repoWorktrees);
            } else {
              await refreshRemoteBranches(repoId, "automatic check");
              // Keep each queue slot to one Git-producing probe at a time.
              for (const w of repoWorktrees) await refresher.refreshWorktree(w.id);
              emitEvent("graph:changed", { repoId });
            }
            if (bumpedGen !== undefined) {
              fetchCoordinator?.markRepoRefreshed(canonical, repoId, bumpedGen);
            }
          }
        }
      }
    }
  });
  // ---- Published tags (tag-sources.ts) -----------------------------------
  //
  // Listing a remote's tags is a full `ls-remote --tags`: protocol v2 has no
  // "changed since". Explicit listings (Refresh / Check once / Details) are
  // tracked activities here. The automatic ones (the Tags tab, and after any
  // Fetch or Pull behind the sync menu's switch) are background checks in
  // `tag-auto-check.ts`, stopped by `yieldAutoChecks` like the tip checker.
  const tagSources = tagSourcesFor(db);
  const tagChecks = tagAutoChecksFor(db);
  tagChecks.pauseWhile(
    (repoId) => Date.now() < networkPausedUntil || activities.list().some((activity) => activity.repoId === repoId)
  );
  /** Refusals of a Take whose reviewed values are no longer current. */
  const STALE_TAKE_CODES = new Set(["local_tag_changed", "remote_tag_changed", "remote_tag_missing"]);
  /** A listing landed. The lineage redraws only when a moved tag came or went. */
  const announceTags = (repoId: string, movedSetChanged: boolean): void => {
    const repo = repoOf(repoId);
    if (repo !== null) emitEvent("tag:changed", { profileId: repo.profileId, repoId, refreshPreview: true });
    if (movedSetChanged) emitEvent("graph:changed", { repoId });
  };

  bus.register("tag:refreshRemote", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    if (req.mode === "auto") {
      const checked = await tagChecks.view(req.repoId);
      const source = await tagSources.source(execGit, req.repoId, repo.path);
      return source.ok ? ok({ checked, source: source.value.state }) : source;
    }
    const before = await tagSources.source(execGit, req.repoId, repo.path);
    if (!before.ok) return before;
    const remote = req.remote ?? before.value.state.primary;
    if (remote === null) {
      return err({ kind: "repo", code: "no_tag_source", message: "Choose which remote publishes this repository's tags first." });
    }
    const startedAt = Date.now();
    const result = await tracked(
      {
        kind: "fetch",
        profileId: repo.profileId,
        repoId: req.repoId,
        repoName: repo.name,
        branch: `${remote} tags`
      },
      "fetch",
      (git) => tagSources.refresh(git, req.repoId, repo.path, remote)
    );
    if (!result.ok) {
      if (!wasStopped(result.error)) {
        emitEvent("tag:changed", { profileId: repo.profileId, repoId: req.repoId, refreshPreview: false });
      }
      return err(classifyAuthFailure(result.error));
    }
    logMain("info", "tag", `listed ${remote}'s tags for ${repo.path} (${seconds(startedAt)})`);
    tagChecks.clearFailure(req.repoId, remote);
    announceTags(req.repoId, result.value);
    const source = await tagSources.source(execGit, req.repoId, repo.path);
    return source.ok ? ok({ checked: true, source: source.value.state }) : source;
  });

  bus.register("tag:adoptRemote", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const result = await tracked(
      {
        kind: "fetch",
        profileId: repo.profileId,
        repoId: req.repoId,
        repoName: repo.name,
        branch: req.name
      },
      "fetch",
      (git) =>
        tagSources.adopt(git, req.repoId, repo.path, {
          name: req.name,
          remote: req.remote,
          expectedRemoteObjectId: req.expectedRemoteObjectId,
          expectedLocalObjectId: req.expectedLocalObjectId
        })
    );
    if (!result.ok) {
      // A value moved since the marks were drawn. Without a re-read, the
      // sidebar and lineage chips keep offering the Take that just failed.
      if (STALE_TAKE_CODES.has(result.error.code)) announceTags(req.repoId, true);
      return err(classifyAuthFailure(result.error));
    }
    logMain(
      "info",
      "tag",
      `adopted ${req.remote}'s ${req.name} ${result.value.objectId}${result.value.replacedRef === null ? "" : `; previous value kept as ${result.value.replacedRef}`}`
    );
    announceTags(req.repoId, true);
    return result;
  });

  bus.register("remote:checkSelected", (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    return tipChecker.request(req.worktreeId, req.intent ?? "selected").result;
  });

  // Ordinary sync successes log at info; Pull adds live phase/failure details
  // below because a long-running command cannot wait for command-bus logging.
  const trackingWarning = (unavailable: string[]): string =>
    `Could not fetch ${unavailable.slice(0, 3).join(", ")}${unavailable.length > 3 ? ` and ${unavailable.length - 3} more` : ""}.`;

  const manualFetch = async (
    { command, origin, path, scope, remotes }: {
      command: "remote:fetch" | "remote:fetchRepo";
      origin: "reset-to-remote" | "add-fork-parent" | undefined;
      path: string;
      scope: "active" | "default" | "named" | "all";
      remotes: () => { requested: string[] } | { fetched: string[]; failed: string[] };
    },
    run: () => Promise<Result<void>>
  ): Promise<Result<void>> => {
    const startedAt = Date.now();
    const trigger = origin ? `${command} origin=${origin}` : command;
    const label = `${manualSyncLabel(trigger, path)} scope=${scope}`;
    logMain("info", "remote", `fetch started ${path} (${label})`);
    let result: Result<void> | undefined;
    try {
      result = await withSyncTrigger(trigger, run);
      return result;
    } finally {
      const outcome = result?.ok ? "finished" : result?.error.code === "canceled" ? "canceled" : "failed";
      const detail = Object.entries(remotes())
        .filter(([, names]) => names.length > 0)
        .map(([key, names]) => ` ${key}=${sanitizeGitLogDetail(names.join(", "))}`)
        .join("");
      logMain(outcome === "failed" ? "warn" : "info", "remote",
        `fetch ${outcome} ${path} (${label}${detail} ${seconds(startedAt)})`);
    }
  };

  bus.register("remote:fetch", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const repo = repoOf(worktree.repoId);
    // The remotes asked, for the receipt ("Fetched origin + upstream"). Empty
    // when a bare fetch let Git choose its own remote.
    let asked: string[] = [];
    let failedRemotes: string[] = [];
    const bounded = req.activeBranches && req.remotes === undefined;
    let unavailable: string[] = [];
    let selected: ButtonFetch["selected"] = [];
    const scope = bounded ? "active" : req.remotes === undefined ? "default" : "named";
    const run = () => tracked(
      {
        kind: "fetch",
        profileId: repo?.profileId ?? "",
        repoId: worktree.repoId,
        repoName: repo?.name ?? worktree.repoId,
        worktreeId: req.worktreeId,
        branch: worktree.branch
      },
      "fetch",
      async (git, activity) => {
        let fetched: Result<void>;
        if (bounded) {
          const input = buttonSelection(
            db,
            repo?.profileId ?? "",
            worktree.repoId,
            worktree.path,
            trackedAuthorsForHost
          );
          const batch = await fetchButtonBranches(git, input, activity.signal);
          if (!batch.ok) return batch;
          unavailable = batch.value.unavailable;
          asked = batch.value.remotes;
          failedRemotes = batch.value.failedRemotes;
          selected = batch.value.selected;
          fetched = batch.value.failure ? err(batch.value.failure) : ok(undefined);
        } else {
          const remotes = req.remotes ?? await forkFetchRemotes(
            execGit, worktree.path, forkParentOf(worktree.repoId), readIdentity?.(worktree.repoId),
            forkStatusOptionsOf(worktree.repoId)
          );
          asked = remotes ?? [];
          fetched = await (remotes == null
            ? fetchRemote(git, worktree.path, true)
            : fetchNamedRemotes(git, worktree.path, remotes, true));
        }
        if (fetched.ok || (bounded && asked.length)) {
          // Off the network phase before the branch index is rebuilt. Silence
          // is only evidence while `--progress` obliges Git to speak; leaving
          // the phase at `fetch` makes a long re-index report the successful
          // transfer as a stalled one.
          activity.setPhase("refresh");
          await refreshRemoteBranches(worktree.repoId, "fetch");
          // Tag updates (and other remotes' tips) move no worktree counters.
          // Force a graph rebuild without adding all tags to every cache check.
          emitEvent("graph:changed", { repoId: worktree.repoId });
        }
        return fetched;
      }
    );
    const result = await manualFetch({
      command: "remote:fetch",
      origin: req.origin === "reset-to-remote" ? req.origin : undefined,
      path: worktree.path,
      scope,
      remotes: () => bounded ? { fetched: asked, failed: failedRemotes } : { requested: asked }
    }, run);
    if (!result.ok && !(bounded && asked.length)) return err(sanitizeRemoteError(classifyAuthFailure(result.error)));
    refreshIdentity?.(worktree.repoId);
    if (selected.length && refresher.refreshWorktrees) void refresher.refreshWorktrees(worktree.repoId, selected);
    else refresher.refreshWorktree(req.worktreeId);
    if (result.ok) tipChecker.noteRepositoryChecked(worktree.repoId, {
      full: false,
      userAction: true,
      worktreeKeys: [`${req.worktreeId}\0${worktree.branch ?? ""}`]
    });
    fetchCoordinator?.recordManualFetch(worktree.path, {
      ...(!bounded && asked.length > 0 ? { remoteNames: asked } : {}),
      repoId: worktree.repoId,
      clearKnownAbsent: true
    });
    if (!bounded) discoveryCache.invalidate(worktree.repoId);
    tagChecks.afterSync(worktree.repoId);
    if (!result.ok) return err(sanitizeRemoteError(classifyAuthFailure(result.error)));
    return ok({ remotes: asked, ...(unavailable.length ? { trackingWarning: trackingWarning(unavailable) } : {}) });
  });

  bus.register("remote:fetchRepo", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const scope = req.remote === undefined ? "all" : "named";
    const run = () => tracked(
      {
        kind: "fetch",
        profileId: repo.profileId,
        repoId: req.repoId,
        repoName: repo.name
      },
      "fetch",
      async (git, activity) => {
        const fetched = await (req.remote === undefined
          ? fetchAllRemotes(git, repo.path, true)
          : fetchNamedRemote(git, repo.path, req.remote, true));
        if (fetched.ok) {
          activity.setPhase("refresh");
          await refreshRemoteBranches(req.repoId, "fetch");
          emitEvent("graph:changed", { repoId: req.repoId });
        }
        return fetched;
      }
    );
    const result = await manualFetch({
      command: "remote:fetchRepo",
      origin: req.origin === "add-fork-parent" ? req.origin : undefined,
      path: repo.path,
      scope,
      remotes: () => ({ requested: req.remote === undefined ? [] : [req.remote] })
    }, run);
    if (!result.ok) return err(sanitizeRemoteError(classifyAuthFailure(result.error)));
    refreshIdentity?.(req.repoId);
    refresher.refreshRepoWorktrees(req.repoId);
    tipChecker.noteRepositoryChecked(req.repoId, {
      full: req.remote === undefined,
      userAction: true
    });
    fetchCoordinator?.recordManualFetch(repo.path, {
      ...(req.remote !== undefined ? { remoteNames: [req.remote] } : { allRemotes: true }),
      repoId: req.repoId,
      clearKnownAbsent: true
    });
    discoveryCache.invalidate(req.repoId);
    tagChecks.afterSync(req.repoId);
    return ok(null);
  });

  bus.register("remote:discoverBranches", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    if (req.force !== true) {
      const fetchedRows = db
        .prepare("SELECT full_name FROM remote_branches WHERE repo_id = ?")
        .all(req.repoId) as Array<{ full_name: string }>;
      const excludeTrackingRefs =
        fetchedRows.length === 0
          ? undefined
          : new Set(fetchedRows.map((row) => row.full_name));
      const cached = discoveryCache.get(req.repoId, {
        ...(req.remote === undefined ? {} : { remote: req.remote }),
        ...(req.query === undefined ? {} : { query: req.query }),
        ...(req.limit === undefined ? {} : { limit: req.limit }),
        ...(excludeTrackingRefs === undefined ? {} : { excludeTrackingRefs })
      });
      if (cached !== null) return ok(cached);
    }
    if (req.cachedOnly === true) {
      return ok({
        rows: [],
        total: 0,
        unfetchedTotal: 0,
        remotesChecked: [],
        failures: [],
        fromCache: false
      });
    }
    const startedAt = Date.now();
    const result = await withSyncTrigger("remote:discoverBranches", () =>
      tracked(
        {
          kind: "fetch",
          profileId: repo.profileId,
          repoId: req.repoId,
          repoName: repo.name,
          branch: req.remote === undefined ? "remote branches" : `${req.remote} branches`
        },
        "fetch",
        (git, activity) =>
          discoverRemoteBranches(git, repo.path, {
            ...(req.remote === undefined ? {} : { remote: req.remote }),
            ...(req.query === undefined ? {} : { query: req.query }),
            ...(req.limit === undefined ? {} : { limit: req.limit }),
            includeAllUnfetched: true,
            signal: activity.signal
          })
      )
    );
    if (!result.ok) return err(sanitizeRemoteError(classifyAuthFailure(result.error)));
    const { allUnfetched, ...response } = result.value;
    if (allUnfetched !== undefined && response.remotesChecked.length > 0) {
      discoveryCache.put(req.repoId, req.remote, {
        rows: allUnfetched,
        remotesChecked: response.remotesChecked,
        failures: response.failures
      });
    }
    logMain(
      "info",
      "remote",
      `discovered ${response.unfetchedTotal} unfetched branch(es) across ${response.remotesChecked.join(", ") || "no remotes"} for ${repo.path} (${seconds(startedAt)})`
    );
    return ok({ ...response, fromCache: false });
  });

  bus.register("remote:fetchBranch", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const startedAt = Date.now();
    const fetched = await withSyncTrigger("remote:fetchBranch", () =>
      tracked(
        {
          kind: "fetch",
          profileId: repo.profileId,
          repoId: req.repoId,
          repoName: repo.name,
          branch: `${req.remote}/${req.branch}`
        },
        "fetch",
        async (git, activity) => {
          const single = await fetchSingleRemoteBranch(git, repo.path, {
            remote: req.remote,
            branch: req.branch,
            signal: activity.signal
          });
          if (single.ok) {
            activity.setPhase("refresh");
            await refreshRemoteBranches(req.repoId, "fetch", { invalidateDiscovery: false });
            emitEvent("graph:changed", { repoId: req.repoId });
          }
          return single;
        }
      )
    );
    if (!fetched.ok) return err(sanitizeRemoteError(classifyAuthFailure(fetched.error)));
    discoveryCache.markFetched(req.repoId, req.remote, req.branch);
    let watched = false;
    if (req.watch === true) {
      await watchWrites.runRepository(req.repoId, async () => {
        persistBranchWatch(db, req.repoId, repo.profileId, req.remote, req.branch, true);
      });
      watched = true;
    } else {
      watched =
        db
          .prepare(
            "SELECT 1 FROM tracked_branches WHERE repo_id = ? AND remote = ? AND branch = ? LIMIT 1"
          )
          .get(req.repoId, req.remote, req.branch) !== undefined;
    }
    logMain(
      "info",
      "remote",
      `fetched ${req.remote}/${req.branch} into ${fetched.value.trackingRef} for ${repo.path} (${seconds(startedAt)})`
    );
    refreshIdentity?.(req.repoId);
    // Avoid scanning every worktree on an 80-worktree repo when fetching a
    // brand-new branch that no checkout tracks: refresh only matching checkouts,
    // or all checkouts only if the default branch moved.
    const defaultRef = await refresher.defaultRef?.(req.repoId, repo.path).catch(() => undefined);
    const trackingRef = fetched.value.trackingRef;
    const isDefaultBranch =
      defaultRef === "HEAD" ||
      defaultRef === req.branch ||
      defaultRef === `${req.remote}/${req.branch}` ||
      defaultRef === trackingRef ||
      (defaultRef !== undefined && trackingRef === `refs/remotes/${defaultRef}`);
    if (isDefaultBranch) {
      refresher.refreshRepoWorktrees(req.repoId);
    } else {
      const matchingWorktrees = db
        .prepare("SELECT id, branch, path FROM worktrees WHERE repo_id = ? AND missing = 0 AND branch = ?")
        .all(req.repoId, req.branch) as Array<{ id: string; branch: string; path: string }>;
      if (matchingWorktrees.length > 0) {
        if (refresher.refreshWorktrees) {
          void refresher.refreshWorktrees(req.repoId, matchingWorktrees);
        } else {
          for (const wt of matchingWorktrees) refresher.refreshWorktree(wt.id);
        }
      }
    }
    fetchCoordinator?.recordManualFetch(repo.path, {
      repoId: req.repoId,
      clearKnownAbsent: true
    });
    return ok({
      remote: fetched.value.remote,
      branch: fetched.value.branch,
      trackingRef: fetched.value.trackingRef,
      watched
    });
  });

  // Older history for a shallow repository. Asked for by a button, never by
  // browsing; tracked like any fetch so it shows progress and can be stopped.
  // A stop leaves Git's own state: a deepen that did not finish moved nothing.
  bus.register("remote:deepenHistory", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    let cwd = repo.path;
    let worktreeId: string | null = null;
    let branch: string | null = null;
    if (req.worktreeId !== undefined) {
      const live = worktreeOf(req.worktreeId);
      if (!live.ok) return live;
      if (live.value.repoId !== req.repoId) {
        return err({ ...notFound, message: "worktree not found in that repository" });
      }
      cwd = live.value.path;
      worktreeId = req.worktreeId;
      branch = live.value.branch;
    }
    const startedAt = Date.now();
    const result = await tracked(
      {
        kind: "fetch",
        profileId: repo.profileId,
        repoId: req.repoId,
        repoName: repo.name,
        worktreeId,
        branch
      },
      "fetch",
      async (git, activity): Promise<Result<DeepenHistoryResult>> => {
        const boundaries = await readShallowBoundaries(git, cwd);
        if (!boundaries.ok) return boundaries;
        // Already complete (another window, a terminal): nothing to ask for,
        // and `--unshallow` on a complete repository is an error in Git.
        if (boundaries.value === null) {
          return ok({ remote: req.remote, shallow: false, fetched: false });
        }
        const deepened = await deepenHistory(git, cwd, req.remote, req.mode);
        if (!deepened.ok) return deepened;
        activity.setPhase("refresh");
        await refreshRemoteBranches(req.repoId, "fetch");
        return ok({ remote: req.remote, shallow: deepened.value.shallow, fetched: true });
      }
    );
    if (!result.ok) {
      return err(
        result.error.code === "shallow_unsupported" ? result.error : classifyAuthFailure(result.error)
      );
    }
    if (result.value.fetched) {
      logMain(
        "info",
        "remote",
        `fetched older history (${req.mode.kind}) from ${req.remote} for ${repo.path} (${seconds(startedAt)})`
      );
      // Deepening moves no ref, so the lane cache's ref stamp cannot see it.
      emitEvent("graph:changed", { repoId: req.repoId });
      refresher.refreshRepoWorktrees(req.repoId);
    }
    return result;
  });

  bus.register("remote:add", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const result = await operations.runRepository(req.repoId, () => watchWrites.runRepository(req.repoId, async () => {
      const added = await addRemote(execGit, repo.path, req);
      if (added.ok) {
        reconcileRemoteWatches(db, req.repoId, repo.profileId, req.name.trim());
        await refreshRemoteBranches(req.repoId, "add remote");
      }
      return added;
    }));
    if (!result.ok) return result;
    discoveryCache.invalidate(req.repoId);
    logMain("info", "remote", `added remote ${req.name} to ${repo.path}`);
    // Forced: the remote set is part of the stored identity, and it just
    // changed. Without `force` the freshness gate skips the row and the
    // repo row keeps its old forge chip for up to six hours.
    refreshIdentity?.(req.repoId, { force: true });
    refresher.refreshRepoWorktrees(req.repoId);
    return ok(null);
  });

  bus.register("remote:addForkParent", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const identity = readIdentity?.(req.repoId);
    const parent = forkParentOf(req.repoId);
    if (identity === undefined || parent === null) {
      return err({ kind: "remote", code: "remote_config_failed", message: "The forge has not identified a fork parent for this repository." });
    }
    const result = await operations.runRepository(req.repoId, () =>
      addForkParentRemote(execGit, repo.path, parent, req, identity, hostsForRemotes?.())
    );
    if (!result.ok) return result;
    discoveryCache.invalidate(req.repoId);
    logMain("info", "remote", `added fork parent as ${result.value.name} to ${repo.path}`);
    refreshIdentity?.(req.repoId, { force: true });
    refresher.refreshRepoWorktrees(req.repoId);
    return result;
  });

  bus.register("remote:update", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const hosts = hostsForRemotes?.() ?? {};
    const result = await operations.runRepository(req.repoId, () => watchWrites.runRepository(req.repoId, async () => {
      const before = await listRemoteEndpoints(execGit, repo.path);
      const updated = await updateRemote(execGit, repo.path, req);
      if (updated.ok) {
        const prev = before.ok
          ? before.value.find((entry) => entry.name === req.originalName)
          : undefined;
        const prevForge =
          prev === undefined ? null : parseForgeRemote(prev.fetchUrl, hosts);
        const nextForge = parseForgeRemote(req.fetchUrl, hosts);
        const sameRepo =
          prevForge !== null &&
          nextForge !== null &&
          prevForge.hostname === nextForge.hostname &&
          prevForge.nameWithOwner.toLowerCase() ===
            nextForge.nameWithOwner.toLowerCase();
        reconcileRemoteWatches(db, req.repoId, repo.profileId, req.originalName.trim(), req.name.trim(),
          sameRepo || prev?.fetchUrl === req.fetchUrl.trim());
        if (sameRepo) {
          renameForkSyncRemotePref(db, req.repoId, req.originalName, req.name);
          // The Tags setting follows the name too: Git moves its tagOpt.
          renameTagVisibility(db, req.repoId, req.originalName, req.name);
        } else {
          forgetForkSyncRemotePref(db, req.repoId, req.originalName);
          // Another repository behind the name: its tags are not the old
          // one's, so the setting goes, with the tagOpt PwrGit wrote for it
          // (Git kept it through the rename and URL change).
          if (readTagVisibility(db, req.repoId).get(req.originalName)?.tagOptSetByPwrGit === true) {
            await unsetPwrGitTagOpt(repo.path, req.name);
          }
          clearTagVisibility(db, req.repoId, req.originalName);
          if (req.name !== req.originalName) {
            forgetForkSyncRemotePref(db, req.repoId, req.name);
            clearTagVisibility(db, req.repoId, req.name);
          }
        }
        await refreshRemoteBranches(req.repoId, "update remote");
      }
      return updated;
    }));
    if (!result.ok) return result;
    discoveryCache.invalidate(req.repoId);
    logMain(
      "info",
      "remote",
      `updated remote ${req.originalName} as ${req.name} in ${repo.path}`
    );
    // Forced: the remote set is part of the stored identity, and it just
    // changed. Without `force` the freshness gate skips the row and the
    // repo row keeps its old forge chip for up to six hours.
    refreshIdentity?.(req.repoId, { force: true });
    refresher.refreshRepoWorktrees(req.repoId);
    return ok(null);
  });

  bus.register("remote:inspectSshRecovery", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    if (req.remotes !== undefined) {
      return inspectSshRemotesRecovery(
        execGit,
        worktree.path,
        req.remotes,
        req.operation
      );
    }
    if (req.operation === "push") {
      return req.remote === undefined
        ? inspectSshPushRecovery(execGit, worktree.path)
        : inspectSshPushRecovery(execGit, worktree.path, req.remote);
    }
    if (req.remote !== undefined) {
      return inspectSshRemoteRecovery(execGit, worktree.path, req.remote);
    }
    const primary = await inspectSshRemoteRecovery(execGit, worktree.path);
    if (!primary.ok || primary.value !== null || req.operation !== "fetch") {
      return primary;
    }
    // On a fork, a bare `remote:fetch` also fetches the fork source (e.g.
    // `upstream`). If the tracked remote was already SSH, check the fork
    // fetch remotes so an HTTPS upstream still offers SSH recovery.
    const forkRemotes = await forkFetchRemotes(
      execGit,
      worktree.path,
      forkParentOf(worktree.repoId),
      readIdentity?.(worktree.repoId),
      forkStatusOptionsOf(worktree.repoId)
    );
    if (forkRemotes === null || forkRemotes.length === 0) return primary;
    return inspectSshRemotesRecovery(execGit, worktree.path, forkRemotes, "fetch");
  });

  bus.register("remote:testSshRecovery", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const startedAt = Date.now();
    logMain(
      "info",
      "remote",
      `testing SSH read access for ${req.recovery.remote} in ${worktree.path}`
    );
    const result = await operations.run(req.worktreeId, () =>
      testSshRemoteRecovery(execGit, worktree.path, req.recovery)
    );
    if (!result.ok) return result;
    logMain(
      "info",
      "remote",
      `SSH read test succeeded for ${req.recovery.remote} in ${worktree.path} (${seconds(startedAt)})`
    );
    return ok(null);
  });

  bus.register("remote:applySshRecovery", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const result = await operations.run(req.worktreeId, () =>
      applySshRemoteRecovery(execGit, worktree.path, req.recovery)
    );
    if (!result.ok) return result;
    logMain(
      "info",
      "remote",
      `changed ${req.recovery.remote} from HTTPS to SSH in ${worktree.path}`
    );
    refresher.refreshRepoWorktrees(worktree.repoId);
    return ok(null);
  });

  bus.register("remote:remove", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const result = await operations.runRepository(req.repoId, () => watchWrites.runRepository(req.repoId, async () => {
      const removed = await removeRemote(execGit, repo.path, req.remote);
      if (removed.ok) {
        reconcileRemoteWatches(db, req.repoId, repo.profileId, req.remote.trim());
        await refreshRemoteBranches(req.repoId, "remove remote");
      }
      return removed;
    }));
    if (!result.ok) return result;
    discoveryCache.invalidate(req.repoId);
    logMain("info", "remote", `removed remote ${req.remote} from ${repo.path}`);
    // Its published tags, Keep-local decisions, publisher choice and fork sync
    // opt-out go too: a remote re-added under this name may be another repository.
    tagSources.store.forgetRemote(req.repoId, req.remote);
    forgetForkSyncRemotePref(db, req.repoId, req.remote);
    // Forced: the remote set is part of the stored identity, and it just
    // changed. Without `force` the freshness gate skips the row and the
    // repo row keeps its old forge chip for up to six hours.
    refreshIdentity?.(req.repoId, { force: true });
    refresher.refreshRepoWorktrees(req.repoId);
    return ok(null);
  });

  // Both halves of the push review are tracked, for the reason
  // `src/main/git/AGENTS.md` gives: they are network commands, and the review
  // fetches EVERY destination remote before it can compare anything. An SSH
  // agent that accepts the connection and then never answers wedges them
  // exactly as it wedges a fetch — and until they were registered here the
  // only thing that said so was a button in a modal reading "Pushing…", with
  // no elapsed, no Git output and no way to stop it.
  //
  // Repo-scoped: no worktree owns a push the user aimed at named remotes, and
  // `worktreeId: null` is also what makes the elsewhere-toast keep it visible
  // once the dialog is closed.
  bus.register("remote:planPushRefs", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const result = await tracked(
      {
        kind: "fetch",
        profileId: repo.profileId,
        repoId: req.repoId,
        repoName: repo.name,
        branch: pushRefLabel(req.sourceRef)
      },
      "fetch",
      async (git, activity) => {
        const planned = await planPushRefs(
          git,
          repo.path,
          req.sourceRef,
          req.destinations
        );
        if (planned.ok) {
          // PwrGit's own bookkeeping, not Git's: the quiet warning is scoped
          // to network phases, and leaving this one inside `fetch` would make
          // a slow index refresh read as a transfer that had gone silent.
          activity.setPhase("refresh");
          await refreshRemoteBranches(req.repoId, "plan push refs");
        }
        return planned;
      }
    );
    refresher.refreshRepoWorktrees(req.repoId);
    return result;
  });

  bus.register("remote:pushRefs", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const startedAt = Date.now();
    const result = await tracked(
      {
        kind: "push",
        profileId: repo.profileId,
        repoId: req.repoId,
        repoName: repo.name,
        branch:
          req.plans[0] === undefined
            ? null
            : pushRefLabel(req.plans[0].sourceRef)
      },
      "push",
      async (git, activity) => {
        const pushed = await pushPlannedRefs(git, repo.path, req.plans);
        if (pushed.ok) {
          activity.setPhase("refresh");
          await refreshRemoteBranches(req.repoId, "push refs");
        }
        return pushed;
      }
    );
    refresher.refreshRepoWorktrees(req.repoId);
    if (!result.ok) return result;
    const pushed = result.value.filter((item) => item.outcome === "pushed").length;
    logMain(
      "info",
      "remote",
      `pushed ${pushed}/${result.value.length} reviewed refs for ${repo.path} (${seconds(startedAt)})`
    );
    return result;
  });

  /** Push one reviewed object to a remote branch, leased on its reviewed tip. */
  const runLeasedPush = async (
    worktreeId: string,
    req: { remote: string; branch: string; head: string; expectedHead: string },
    sync?: { branch: string; sourceRef: string; target: ForkSyncTarget }
  ): Promise<Result<null>> => {
    const live = worktreeOf(worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const repo = repoOf(worktree.repoId);
    const startedAt = Date.now();
    const result = await tracked<Result<void>>(
      {
        kind: "push",
        profileId: repo?.profileId ?? "",
        repoId: worktree.repoId,
        repoName: repo?.name ?? worktree.repoId,
        worktreeId,
        branch: worktree.branch
      },
      "push",
      async (git, activity) => {
        const path = worktree.path;
        let url: string | undefined;
        if (sync !== undefined) {
          // This read and the push share the remote:update lock. Keep the
          // reviewed lease even if a fresh status sees a different remote tip.
          const options = forkStatusOptionsOf(worktree.repoId);
          const current = await resolveForkStatus(
            git, path, forkParentOf(worktree.repoId), readIdentity?.(worktree.repoId), options
          );
          if (!current.ok) return current;
          const source = current.value?.source;
          const target = source?.syncTargets?.find((entry) =>
            entry.remote === req.remote && entry.branch === req.branch &&
            entry.tracked === sync.target.tracked && entry.hostname === sync.target.hostname &&
            entry.nameWithOwner === sync.target.nameWithOwner
          );
          if (current.value?.branch !== sync.branch || source?.ref !== sync.sourceRef ||
              source.head !== req.head || target?.enabled !== true) {
            if (activity.signal.aborted) {
              return err({ kind: "remote", code: "canceled", message: "Stopped at your request." });
            }
            return err({ kind: "remote", code: "fork_sync_stale", message: "The sync route changed." });
          }
          // The explicit lease guards the destination tip. Independently
          // require a fast-forward from that exact tip to the pinned source.
          const ancestor = await git(["merge-base", "--is-ancestor", req.expectedHead, req.head], path);
          if (!ancestor.ok) return ancestor;
          if (ancestor.value.exitCode !== 0) {
            return err({ kind: "remote", code: "fork_sync_stale", message: "The planned update is no longer a fast-forward." });
          }
          if (!target.tracked && target.hostname !== undefined && target.nameWithOwner !== undefined) {
            const verified = await verifiedForkPushUrl(git, path, req.remote, {
              hostname: target.hostname,
              nameWithOwner: target.nameWithOwner
            }, options.hosts);
            if (verified === null) {
              return activity.signal.aborted
                ? err({ kind: "remote", code: "canceled", message: "Stopped at your request." })
                : err({
                    kind: "remote", code: "fork_push_url_changed",
                    message: `${req.remote}'s push URLs no longer match the confirmed fork repository.`
                  });
            }
            url = verified;
          }
        }
        const pushed = url === undefined
          ? await pushBranchWithLease(git, path, req)
          : await pushBranchWithLease(git, path, req, url);
        if (pushed.ok) {
          if (url !== undefined) {
            // Older Git does not update tracking refs on URL-based pushes.
            activity.setPhase("fetch");
            await fetchNamedRemotes(git, path, [req.remote], true);
          }
          activity.setPhase("refresh");
          await refreshRemoteBranches(worktree.repoId, "push");
        }
        return pushed;
      }
    );
    if (!result.ok) return err(classifyAuthFailure(result.error));
    logMain(
      "info",
      "remote",
      `pushed ${req.head} to ${req.remote}/${req.branch} leased on ${req.expectedHead} for ${worktree.path} (${seconds(startedAt)})`
    );
    // The pushed branch may be the repository default, which every sibling's
    // staleness is measured against.
    refresher.refreshRepoWorktrees(worktree.repoId);
    return ok(null);
  };

  /**
   * Pull's fast-forward, with everything that makes it survivable: the
   * repository fetch lock, the stall watchdog, rollback, and the stash
   * reapply. A fork sync runs the same thing toward the fork's source.
   */
  const runPull = async (
    worktreeId: string,
    target: FastForwardTarget = { kind: "upstream" }
  ): Promise<Result<PullOutcome>> => {
    const live = worktreeOf(worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const path = worktree.path;
    const repo = repoOf(worktree.repoId);
    const startedAt = Date.now();
    const label = manualSyncLabel(target.kind === "ref" ? "remote:syncFork" : "remote:pull", path);
    let currentPhase: PullWatchdogPhase = "starting";
    let recoveryActive = false;
    let recoveryWatchdog: PullWatchdog | undefined;
    logMain(
      "info",
      "remote",
      `pull started ${path}${target.kind === "ref" ? ` toward ${target.label}` : ""} (${label} ${seconds(startedAt)})`
    );
    const activity = activities.begin({
      kind: "pull",
      profileId: repo?.profileId ?? "",
      repoId: worktree.repoId,
      repoName: repo?.name ?? worktree.repoId,
      worktreeId: worktreeId,
      branch: worktree.branch
    });
    let synced = false;
    let batch: ButtonFetch | undefined;
    try {
      // A stall warning that only says "no output" leaves the reader guessing
      // which command produced none. Name the command and the last line Git did
      // write — on a wedged transfer those two ARE the diagnosis.
      const stallContext = (): string => {
        const command = activity.command();
        const last = activity.lastLine();
        return [
          command === null ? null : `running ${command}`,
          last === null ? "Git has written nothing" : `last Git output: ${last}`
        ]
          .filter((part) => part !== null)
          .join("; ");
      };
      const onStallWarning = (snapshot: PullWatchdogSnapshot): void => {
        logMain(
          "warn",
          "remote",
          `pull still waiting ${path} during ${pullPhaseDescription(snapshot.phase)} (${formatPullDuration(snapshot.elapsedMs)} elapsed; no Git output for ${formatPullDuration(snapshot.idleMs)}; ${stallContext()})`
        );
      };
      const onTimeout = (
        error: PwrGitError,
        snapshot: PullWatchdogSnapshot
      ): void => {
        logMain(
          "error",
          "remote",
          `pull timeout ${path} during ${pullPhaseDescription(snapshot.phase)} after ${formatPullDuration(snapshot.elapsedMs)}: ${error.code}; ${stallContext()}; direct Git termination requested (LFS/filter helpers should exit when inherited pipes close)`
        );
      };
      let reportPhase: (phase: PullProgressPhase) => void = () => {};
      let result: Awaited<ReturnType<typeof pullFastForward>>;
      try {
        result = await operations.runRepository(worktree.repoId, async () => {
          // Start the watchdog only after this pull owns the repository fetch
          // scope. Time spent queued behind another fetch is not a Git stall —
          // and the activity reports that wait as `queued` for the same reason.
          const watchdog = new PullWatchdog({ onStallWarning, onTimeout });
          // Git gets one signal carrying both endings: the watchdog's timeout
          // and the user's cancel. Passing either alone loses the other.
          const signal = AbortSignal.any([watchdog.signal, activity.signal]);
          reportPhase = (phase: PullProgressPhase): void => {
            if (recoveryActive) {
              logMain(
                "info",
                "remote",
                `pull recovery step ${pullPhaseDescription(phase)} ${path} (${seconds(startedAt)})`
              );
              return;
            }
            // Once a timeout fires, preserve its phase while cleanup runs.
            if (watchdog.signal.aborted) return;
            currentPhase = phase;
            watchdog.setPhase(phase);
            activity.setPhase(phase);
            logMain(
              "info",
              "remote",
              `pull phase ${pullPhaseDescription(phase)} ${path} (${seconds(startedAt)})`
            );
          };
          activity.setPhase("fetch");
          try {
            const pulled = await operations.run(worktreeId, () =>
              pullFastForward(activityGit(activity, undefined), path, reportPhase, {
                signal,
                fetchSelection: async (git, tracking) => {
                  const input = buttonSelection(
                    db,
                    repo?.profileId ?? "",
                    worktree.repoId,
                    path,
                    trackedAuthorsForHost
                  );
                  const { tracked, authored, activity: recent, focusedPath } = input.selection!;
                  if (!tracking) {
                    if (!tracked.length) return null;
                    // Do not synthesize a remote for a local, absent or
                    // ambiguous upstream. Watches are independently named.
                    input.selection = { tracked, activity: new Map() };
                  } else if (
                    !tracked.length &&
                    !(authored && authored.length > 0) &&
                    (recent.size === 0 || (recent.size === 1 && recent.has(focusedPath!)))
                  ) {
                    return null;
                  }
                  const fetched = await fetchButtonBranches(git, input, signal, tracking);
                  if (!fetched.ok) return fetched;
                  batch = fetched.value;
                  return ok(undefined);
                },
                onActivity: () => watchdog.noteActivity(),
                startRecovery: () => {
                  watchdog.finish();
                  const priorPhase = currentPhase;
                  recoveryActive = true;
                  currentPhase = "recovery";
                  activity.setPhase("recovery");
                  logMain(
                    "info",
                    "remote",
                    `pull phase ${pullPhaseDescription("recovery")} ${path} (${seconds(startedAt)})`
                  );
                  recoveryWatchdog = new PullWatchdog({
                    stallWarningMs: PULL_RECOVERY_STALL_WARNING_MS,
                    stallTimeoutMs: PULL_RECOVERY_STALL_TIMEOUT_MS,
                    operationTimeoutMs: PULL_RECOVERY_OPERATION_TIMEOUT_MS,
                    onStallWarning,
                    onTimeout
                  });
                  recoveryWatchdog.setPhase("recovery");
                  return {
                    signal: recoveryWatchdog.signal,
                    onActivity: () => recoveryWatchdog?.noteActivity(),
                    finish: (succeeded: boolean) => {
                      recoveryWatchdog?.finish();
                      recoveryActive = false;
                      if (succeeded) {
                        currentPhase = priorPhase;
                        if (priorPhase !== "starting") {
                          activity.setPhase(priorPhase);
                        }
                      }
                    }
                  };
                }
              }, target)
            );
            if (pulled.ok) {
              // Git has finished; branch-index maintenance remains under the
              // repository lock, but it must not be counted as a stalled pull.
              watchdog.finish();
              recoveryWatchdog?.finish();
              if (batch) {
                // The focused worktree lock has been released. Other checkouts
                // use Try pull's clean-only checks and their own locks.
                const warnings = batch.unavailable.length ? [trackingWarning(batch.unavailable)] : [];
                try {
                  const updates = await batch.pullTracked(activityGit(activity, undefined),
                    (id, work) => operations.run(id, work));
                  let skipped = 0;
                  for (const update of updates) {
                    if (update.outcome !== "updated" && update.outcome !== "up_to_date") {
                      skipped++;
                      logMain("warn", "remote", `Watched branch ${update.branch}: ${update.message ?? update.outcome}`);
                    }
                  }
                  if (skipped) warnings.push(`Skipped ${skipped} watched worktree${skipped === 1 ? "" : "s"}. See Logs for details.`);
                  const siblings = batch.selected.filter(w => w.id !== worktreeId);
                  if (siblings.length) await refresher.refreshWorktrees?.(worktree.repoId, siblings);
                } catch (cause) {
                  warnings.push("Could not finish refreshing watched worktrees. See Logs for details.");
                  logMain("warn", "remote", `Watched worktree refresh failed: ${sanitizeGitLogDetail(cause)}`);
                }
                if (warnings.length) pulled.value.trackingWarning = warnings.join(" ");
              }
              refreshIdentity?.(worktree.repoId);
              await refreshRemoteBranches(worktree.repoId, "pull");
            } else if (batch) {
              // A successful watch transfer can precede a refused integration.
              fetchCoordinator?.recordManualFetch(path, { repoId: worktree.repoId });
              await refreshRemoteBranches(worktree.repoId, "pull");
              emitEvent("graph:changed", { repoId: worktree.repoId });
            }
            return pulled;
          } finally {
            watchdog.finish();
            recoveryWatchdog?.finish();
          }
        });
      } catch (cause) {
        const detail = sanitizeGitLogDetail(cause);
        logMain(
          "error",
          "remote",
          `pull failed ${path} during ${pullPhaseDescription(currentPhase)} after ${seconds(startedAt)} (${label}): handler exception${detail === "" ? "" : `: ${detail}`}`
        );
        return err({
          kind: "remote",
          code: "pull_failed",
          message: `Pull failed during ${pullPhaseDescription(currentPhase)} after ${formatPullDuration(Date.now() - startedAt)}. See Logs for details, then retry.`,
          detail: activity.recentOutput()
        });
      }
      if (!result.ok) {
        const classified = classifyAuthFailure(result.error);
        const detail = sanitizeGitLogDetail(
          result.error.detail || result.error.message
        );
        logMain(
          classified.code === "canceled" ? "info" : "error",
          "remote",
          `pull ${classified.code === "canceled" ? "canceled" : "failed"} ${path} during ${pullPhaseDescription(currentPhase)} after ${seconds(startedAt)} (${label}): ${classified.kind}/${classified.code}${detail === "" ? "" : `: ${detail}`}`
        );
        return err(
          safePullError(
            classified,
            currentPhase,
            Date.now() - startedAt,
            activity.recentOutput()
          )
        );
      }

      const { stashed, reappliedWithConflicts, recoveryStash } = result.value;
      const integration = result.value.headUnverified
        ? "merge succeeded, HEAD unverified"
        : result.value.fastForwarded ? "fast-forwarded" : "already up to date";
      const outcome = reappliedWithConflicts
        ? `${integration}, stash reapplied WITH CONFLICTS`
        : stashed
          ? `${integration}, stashed changes reapplied`
          : integration;
      reportPhase("refresh");
      try {
        const refresh = await waitForRefresh(
          refresher.refreshWorktree(worktreeId)
        );
        if (refresh === "timed_out") {
          logMain(
            "warn",
            "remote",
            `pull refresh still running for ${path} after ${formatPullDuration(PULL_REFRESH_WAIT_LIMIT_MS)}; completing the successful pull without waiting longer (${seconds(startedAt)} elapsed)`
          );
        }
      } catch (cause) {
        // The pull has already changed the repository successfully. A failed
        // state refresh must not turn that completed mutation into "Pull failed".
        logMain(
          "warn",
          "remote",
          `pull refresh failed ${path} during ${pullPhaseDescription("refresh")} after ${seconds(startedAt)}: ${sanitizeGitLogDetail(cause)}`
        );
      }
      // A graph built between fetch and fast-forward can show an unapplied
      // tip even when the branch counters end up exactly where they started.
      emitEvent("graph:changed", { repoId: worktree.repoId });
      logMain(
        "info",
        "remote",
        `pull finished ${path}: ${outcome}${recoveryStash === undefined ? "" : ", recovery stash kept in Stashes"} (${label} ${seconds(startedAt)})`
      );
      synced = true;
      return result;
    } finally {
      activity.finish();
      // After finish: the check skips a repository with a live activity.
      if (synced) {
        tipChecker.noteRepositoryChecked(worktree.repoId, {
          full: false,
          userAction: true,
          worktreeKeys: [`${worktreeId}\0${worktree.branch ?? ""}`]
        });
        fetchCoordinator?.recordManualFetch(worktree.path, {
          repoId: worktree.repoId
        });
        // Tracked Pull skips tags. A publisher check here could contact a second remote.
        if (target.kind === "ref") tagChecks.afterSync(worktree.repoId);
      }
      // Pull retains its recovery copy after successful and failed restoration.
      emitEvent("stash:changed", { repoId: worktree.repoId });
    }
  };

  bus.register("remote:pull", (req) => runPull(req.worktreeId));

  bus.register("remote:push", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const repo = repoOf(worktree.repoId);
    const startedAt = Date.now();
    const result = await tracked(
      {
        kind: "push",
        profileId: repo?.profileId ?? "",
        repoId: worktree.repoId,
        repoName: repo?.name ?? worktree.repoId,
        worktreeId: req.worktreeId,
        branch: worktree.branch
      },
      "push",
      async (git, activity) => {
        const pushed = await pushRemote(git, worktree.path, true, req.publish);
        if (pushed.ok) {
          activity.setPhase("refresh");
          await refreshRemoteBranches(worktree.repoId, "push");
        }
        return pushed;
      }
    );
    if (!result.ok) return err(sanitizeRemoteError(classifyAuthFailure(result.error)));
    logMain("info", "remote", `pushed ${worktree.path} (${seconds(startedAt)})`);
    refresher.refreshWorktree(req.worktreeId);
    tipChecker.noteUserInteraction(worktree.repoId);
    fetchCoordinator?.clearKnownAbsent(worktree.path);
    return ok(null);
  });

  bus.register("remote:inspectDivergence", async (req) => {
    const live = pathOf(req.worktreeId);
    if (!live.ok) return live;
    const path = live.value;
    return inspectRemoteDivergence(execGit, path, req.ref);
  });

  bus.register("remote:resetToUpstream", async (req) => {
    const live = pathOf(req.worktreeId);
    if (!live.ok) return live;
    const path = live.value;
    const startedAt = Date.now();
    const result = await operations.run(req.worktreeId, () =>
      resetToUpstream(execGit, path, req)
    );
    if (!result.ok) return result;
    logMain("info", "remote", `reset ${path} to upstream (${seconds(startedAt)})`);
    refresher.refreshWorktree(req.worktreeId);
    return ok(null);
  });

  bus.register("remote:resetTargets", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    return resolveResetTargets(
      execGit,
      worktree.path,
      forkParentOf(worktree.repoId)
    );
  });

  // The header asks on every worktree and graph event, and a burst of them
  // (a rebase, a run of commits) must not become a burst of full reads. One
  // read per checkout runs; everyone who asks meanwhile shares one more after
  // it, since the running read may predate the change they were told about.
  type ForkStatusRead = Promise<Result<ForkStatus | null>>;
  const forkStatusReads = new Map<
    string,
    { running: ForkStatusRead; trailing: ForkStatusRead | null }
  >();
  const startForkStatusRead = (
    worktreeId: string,
    read: () => ForkStatusRead
  ): ForkStatusRead => {
    const entry = { running: read(), trailing: null as ForkStatusRead | null };
    forkStatusReads.set(worktreeId, entry);
    const settle = (): void => {
      if (forkStatusReads.get(worktreeId) === entry && entry.trailing === null) {
        forkStatusReads.delete(worktreeId);
      }
    };
    void entry.running.then(settle, settle);
    return entry.running;
  };

  const trackingInspections = new Map<string, Promise<Result<ForkTrackingOffer | null>>>();
  bus.register("remote:inspectForkTracking", async (req) => {
    const ongoing = trackingInspections.get(req.worktreeId);
    if (ongoing !== undefined) return ongoing;
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const identity = readIdentity?.(worktree.repoId);
    const read = (async (): Promise<Result<ForkTrackingOffer | null>> => {
      const inspected = await operations.runRepositoryWorktree(
        worktree.repoId, req.worktreeId, () => inspectForkTracking(
          execGit, worktree.path, identity, hostsForRemotes?.()
        )
      );
      if (!inspected.ok || inspected.value === null) return inspected.ok ? ok(null) : inspected;
      const { offer, candidates } = inspected.value;
      if (identity === undefined || viewForgeRepo === undefined || candidates.length === 0) {
        return ok(offer);
      }
      // Outside the lock: these are network reads. A remote's URL says only
      // where it points; the forge says whether that is another fork of the
      // same parent, and whether you may push there. Anything unanswered is
      // left out rather than offered on a guess.
      // Bounded: each read is a CLI process, and a checkout can carry a
      // remote per contributor.
      const parent = offer.parent.toLowerCase();
      const confirmed = new Set<string>();
      await mapLimit(candidates, FORK_CANDIDATE_READS, async (candidate) => {
        const repository = await viewForgeRepo(identity, candidate.nameWithOwner).catch(() => null);
        if (
          repository !== null && repository.viewerCanPush === true &&
          repository.parent?.nameWithOwner.toLowerCase() === parent
        ) confirmed.add(candidate.remote);
      });
      // In the order the remotes are listed, not the order the forge answered.
      return ok({
        ...offer,
        targets: [...offer.targets, ...candidates.filter((row) => confirmed.has(row.remote))]
      });
    })();
    trackingInspections.set(req.worktreeId, read);
    try {
      return await read;
    } finally {
      if (trackingInspections.get(req.worktreeId) === read) trackingInspections.delete(req.worktreeId);
    }
  });

  bus.register("remote:repairForkTracking", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const result = await operations.runRepositoryWorktree(
      worktree.repoId, req.worktreeId, () => repairForkTracking(
        execGit, worktree.path, readIdentity?.(worktree.repoId), req, hostsForRemotes?.()
      )
    );
    if (!result.ok) return result;
    refresher.refreshRepoWorktrees(worktree.repoId);
    return ok(null);
  });

  // The switcher's tracking chip: which remote a branch follows, and moving
  // it to another. Reads are local; the change runs under both locks because
  // it can move a branch tip as well as rewrite its upstream.
  bus.register("remote:trackingOptions", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    return listTrackingOptions(
      execGit, worktree.path, req.branch, readIdentity?.(worktree.repoId), hostsForRemotes?.()
    );
  });

  bus.register("remote:inspectRetrack", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    return inspectRetrack(
      execGit, worktree.path, req, readIdentity?.(worktree.repoId), hostsForRemotes?.()
    );
  });

  bus.register("remote:retrack", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const { worktreeId: _worktreeId, ...change } = req;
    const result = await operations.runRepositoryWorktree(
      worktree.repoId, req.worktreeId, () => retrackBranch(execGit, worktree.path, change)
    );
    // A refused move changes nothing, but a failed upstream write after a
    // move does; refresh either way.
    await refresher.refreshRepoWorktrees(worktree.repoId);
    const profile = db
      .prepare("SELECT profile_id AS profileId FROM repos WHERE id = ?")
      .get(worktree.repoId) as { profileId: string } | undefined;
    // A tracking-only change moves no worktree state, so nothing above would
    // repaint the sidebar's "tracks" text or the lanes drawn from upstreams.
    if (profile !== undefined) {
      emitEvent("repo:changed", { profileId: profile.profileId, repoIds: [worktree.repoId] });
    }
    emitEvent("graph:changed", { repoId: worktree.repoId });
    if (!result.ok) return result;
    logMain(
      "info",
      "remote",
      `${req.branch} in ${worktree.path} now tracks ${req.remote}/${req.remoteBranch}` +
        (result.value.moved ? ` (moved ${req.move} to ${req.targetHead.slice(0, 7)})` : "") +
        (result.value.copied !== null ? `; old tip kept on ${result.value.copied}` : "")
    );
    return result;
  });

  bus.register("remote:setForkSyncRemote", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const remote = req.remote.trim();
    if (remote === "") {
      return err({
        kind: "validation",
        code: "invalid_remote",
        message: "Remote name is required."
      });
    }
    const saved = await operations.runRepository(req.repoId, async () => {
      const endpoints = await listRemoteEndpoints(execGit, repo.path);
      if (!endpoints.ok) return endpoints;
      // A preference for a remote that is gone would outlive it and apply to
      // whatever repository is next added under that name.
      if (!endpoints.value.some((entry) => entry.name === remote)) {
        return err({ ...notFound, message: `There is no remote named ${remote}.` });
      }
      for (const alias of forkSyncRemoteAliases(remote, endpoints.value, hostsForRemotes?.() ?? {})) {
        setForkSyncRemotePref(db, req.repoId, alias, req.enabled);
      }
      return ok(null);
    });
    if (!saved.ok) return saved;
    emitEvent("repo:changed", {
      profileId: repo.profileId,
      repoIds: [req.repoId]
    });
    emitEvent("graph:changed", { repoId: req.repoId });
    return ok({ remote, enabled: req.enabled });
  });

  // ---- Mirrors (mirror-remotes.ts) ----------------------------------------
  // A mirror follows the source's default branch on every fork sync. It is
  // declared here and nowhere else: no forge can vouch for a copy on another
  // forge, so PwrGit never infers one.
  bus.register("remote:setMirror", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const remote = req.remote.trim();
    const saved = await operations.runRepository(req.repoId, async () => {
      const endpoints = await listRemoteEndpoints(execGit, repo.path);
      if (!endpoints.ok) return endpoints;
      if (!endpoints.value.some((entry) => entry.name === remote)) {
        return err({ ...notFound, message: `There is no remote named ${remote}.` });
      }
      if (req.mirror) {
        const source = endpoints.value.some((entry) => entry.name === "origin") ? "origin" : null;
        const refusal = mirrorRefusal(remote, endpoints.value, source, hostsForRemotes?.() ?? {});
        if (refusal !== null) {
          return err({
            kind: "validation" as const,
            code: `mirror_${refusal}`,
            message: MIRROR_REFUSALS[refusal](remote)
          });
        }
      }
      setMirrorRemote(db, req.repoId, remote, req.mirror);
      return ok(null);
    });
    if (!saved.ok) return saved;
    logMain("info", "remote", `${remote} ${req.mirror ? "now mirrors" : "no longer mirrors"} the source of ${repo.path}`);
    emitEvent("repo:changed", { profileId: repo.profileId, repoIds: [req.repoId] });
    emitEvent("graph:changed", { repoId: req.repoId });
    return ok({ remote, mirror: req.mirror });
  });

  // ---- A remote's Tags setting (tag-visibility.ts) ------------------------
  // Show / Hide / Don't fetch. Only Don't fetch writes Git config, and only
  // `remote.<name>.tagOpt`; leaving it unsets a value PwrGit wrote and nothing
  // else. Design: design/Upstream Tags After Moving On - UX Review.dc.html.
  const announceTagVisibility = (repoId: string, profileId: string, path: string, remotes: readonly RemoteConfig[]): void => {
    emitEvent("repo:changed", { profileId, repoIds: [repoId] });
    emitEvent("tag:changed", { profileId, repoId, refreshPreview: true });
    emitEvent("graph:changed", { repoId });
    // The hidden remote may never have been listed: list it in the background
    // so its tags leave the lists without waiting for the next Fetch.
    tagChecks.hiddenChanged(repoId, { path, remotes });
  };

  /** Unset `remote.<name>.tagOpt` only while it is the `--no-tags` PwrGit
   *  wrote; any other value was set by hand and stays. */
  const unsetPwrGitTagOpt = async (path: string, remote: string): Promise<Result<void>> => {
    const config = await readRemoteConfig(execGit, path);
    if (!config.ok) return config;
    if (config.value.find((entry) => entry.name === remote)?.tagOpt !== "--no-tags") return ok(undefined);
    const key = `remote.${remote}.tagOpt`;
    const unset = await execGit(["config", "--unset", key], path);
    if (!unset.ok) return unset;
    const checked = requireExit0(unset.value, ["config", "--unset", key]);
    return checked.ok ? ok(undefined) : checked;
  };

  bus.register("remote:setTagVisibility", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    if (req.mode !== "show" && req.mode !== "hide" && req.mode !== "skip") {
      return err({ kind: "validation", code: "invalid_mode", message: `Unknown tag setting: ${String(req.mode)}` });
    }
    const saved = await operations.runRepository(req.repoId, async () => {
      const config = await readRemoteConfig(execGit, repo.path);
      if (!config.ok) return config;
      const remote = config.value.find((entry) => entry.name === req.remote);
      // A setting for a remote that is gone would outlive it and apply to the
      // next remote added under that name.
      if (remote === undefined) {
        return err({ ...notFound, message: `There is no remote named ${req.remote}.` });
      }
      // The published remote's tags are the repository's releases: the Tags
      // tab compares against them, so they are never hidden. Show is still
      // allowed, to undo a setting made before it became the publisher.
      const names = config.value.map((entry) => entry.name);
      if (req.mode !== "show" && tagSources.store.publisherOf(req.repoId, names) === remote.name) {
        return err({
          kind: "validation" as const,
          code: "published_remote",
          message: `${remote.name} publishes this repository's tags, so its tags always show.`
        });
      }
      const current = readTagVisibility(db, req.repoId).get(remote.name);
      let tagOptSet = current?.tagOptSetByPwrGit ?? false;
      const key = `remote.${remote.name}.tagOpt`;
      if (req.mode === "skip" && remote.tagOpt !== "--no-tags") {
        const wrote = await execGit(["config", key, "--no-tags"], repo.path);
        if (!wrote.ok) return wrote;
        const checked = requireExit0(wrote.value, ["config", key]);
        if (!checked.ok) return checked;
        tagOptSet = true;
      } else if (req.mode !== "skip" && tagOptSet) {
        // Only a value PwrGit wrote, and only while it is still that value.
        if (remote.tagOpt === "--no-tags") {
          const unset = await execGit(["config", "--unset", key], repo.path);
          if (!unset.ok) return unset;
          const checked = requireExit0(unset.value, ["config", "--unset", key]);
          if (!checked.ok) return checked;
        }
        tagOptSet = false;
      }
      const value: RemoteTagVisibility = { mode: req.mode, auto: false, tagOptSetByPwrGit: tagOptSet };
      writeTagVisibility(db, req.repoId, remote.name, value);
      return ok({ value, remotes: config.value });
    });
    if (!saved.ok) return saved;
    logMain("info", "tag", `tags from ${req.remote} set to ${req.mode} for ${repo.path}`);
    announceTagVisibility(req.repoId, repo.profileId, repo.path, saved.value.remotes);
    return ok(saved.value.value);
  });

  // One repository's answers apply in the order they were given: each reads
  // Git config before its read-modify-write, and a quick sync-then-fork in the
  // Pull menu must not land as fork-then-sync.
  const movedOnChains = new Map<string, Promise<unknown>>();
  bus.register("remote:noteMovedOn", async (req) => {
    const repo = repoOf(req.repoId);
    if (repo === null) return err({ ...notFound, message: "repo not found" });
    const apply = async (): Promise<Result<{ changed: boolean }>> => {
      const config = await readRemoteConfig(execGit, repo.path);
      if (!config.ok) return config;
      if (!config.value.some((entry) => entry.name === req.remote)) {
        return err({ ...notFound, message: `There is no remote named ${req.remote}.` });
      }
      const changed = noteMovedOn(db, req.repoId, req.remote, req.movedOn);
      if (changed) announceTagVisibility(req.repoId, repo.profileId, repo.path, config.value);
      return ok({ changed });
    };
    const previous = movedOnChains.get(req.repoId) ?? Promise.resolve();
    const run = previous.then(apply, apply);
    movedOnChains.set(req.repoId, run);
    try {
      return await run;
    } finally {
      if (movedOnChains.get(req.repoId) === run) movedOnChains.delete(req.repoId);
    }
  });

  bus.register("remote:forkStatus", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const read = async (): ForkStatusRead => {
      const status = await resolveForkStatus(
        execGit,
        worktree.path,
        forkParentOf(worktree.repoId),
        readIdentity?.(worktree.repoId),
        forkStatusOptionsOf(worktree.repoId)
      );
      if (status.ok && status.value?.source != null) {
        discoverSiblingForks(
          worktree.repoId,
          worktree.path,
          status.value.tracked?.remote ?? null,
          status.value.source.remote
        );
      }
      return status;
    };
    const entry = forkStatusReads.get(req.worktreeId);
    if (entry === undefined) return startForkStatusRead(req.worktreeId, read);
    const next = (): ForkStatusRead => startForkStatusRead(req.worktreeId, read);
    entry.trailing ??= entry.running.then(next, next);
    return entry.trailing;
  });

  bus.register("remote:syncFork", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const parent = forkParentOf(worktree.repoId);
    const identity = readIdentity?.(worktree.repoId);
    const options = { ...forkStatusOptionsOf(worktree.repoId), includeMissingSiblings: true };
    const before = await resolveForkStatus(
      execGit,
      worktree.path,
      parent,
      identity,
      options
    );
    if (!before.ok) return before;
    const status = before.value;
    const source = status?.source ?? null;
    if (
      status === null ||
      source === null ||
      status.branch !== req.branch ||
      source.ref !== req.sourceRef
    ) {
      return err({
        kind: "remote",
        code: "fork_sync_stale",
        message: `${req.branch} is no longer checked out against that source. Nothing was changed.`
      });
    }
    const tracking = status.tracked;
    const fetchRemotes = [...new Set(tracking === null ? [source.remote] : [tracking.remote, source.remote])];
    const pulled = await runPull(req.worktreeId, {
      kind: "ref",
      ref: source.ref,
      label: source.label,
      remotes: fetchRemotes,
      branch: status.branch
    });
    if (!pulled.ok) return pulled;

    const sourceHead = pulled.value.sourceHead!;
    const arrived = await commitsSince(execGit, worktree.path, status.head, sourceHead);
    const outcome = {
      source: source.label,
      arrived,
      stashed: pulled.value.stashed,
      reappliedWithConflicts: pulled.value.reappliedWithConflicts,
      ...(pulled.value.recoveryStash === undefined ? {} : { recoveryStash: pulled.value.recoveryStash })
    };
    const readCurrent = async () => {
      const after = await resolveForkStatus(
        execGit,
        worktree.path,
        forkParentOf(worktree.repoId),
        readIdentity?.(worktree.repoId),
        { ...forkStatusOptionsOf(worktree.repoId), includeMissingSiblings: true }
      );
      const now = after.ok ? after.value : null;
      return now?.branch === status.branch && now.source?.ref === source.ref &&
        now.source.head === sourceHead && now.tracked?.ref === tracking?.ref
        ? now.source
        : null;
    };

    const now = await readCurrent();
    if (now === null) return ok({ ...outcome, push: { outcome: "no_tracking" as const } });
    const skip = (target: ForkSyncTarget): ForkSyncPush => ({
      outcome: "skipped", remote: target.remote, branch: target.branch
    });
    const targets = now.syncTargets ?? [];
    const planned = (source.syncTargets ?? []).filter((entry) => entry.enabled);
    if (!req.push || planned.length === 0) {
      const skipped = targets.map(skip);
      return ok({
        ...outcome,
        push: skipped[0] ?? { outcome: "no_tracking" as const },
        ...(skipped.length > 1 ? { pushes: skipped } : {})
      });
    }

    const targetFor = (current: typeof now, entry: ForkSyncTarget) =>
      current.syncTargets?.find((item) =>
        item.remote === entry.remote && item.tracked === entry.tracked &&
        item.hostname === entry.hostname && item.nameWithOwner === entry.nameWithOwner
      );
    const pushes: ForkSyncPush[] = [];
    const repo = repoOf(worktree.repoId);
    let stopped = false;
    // Every planned destination gets an entry in the receipt. One left out
    // reads as pushed when the sync says "synced".
    let routeChanged = false;
    for (const entry of planned) {
      if (stopped || routeChanged) {
        pushes.push(skip(entry));
        continue;
      }
      let current = await readCurrent();
      if (current === null) {
        routeChanged = true;
        pushes.push(skip(entry));
        continue;
      }
      let target = targetFor(current, entry);
      if (target === undefined) {
        pushes.push(skip(entry));
        continue;
      }
      if (!target.enabled) {
        pushes.push(skip(target));
        continue;
      }
      if (!entry.tracked) {
        const fetched = await tracked(
          {
            kind: "fetch",
            profileId: repo?.profileId ?? "",
            repoId: worktree.repoId,
            repoName: repo?.name ?? worktree.repoId,
            worktreeId: req.worktreeId,
            branch: status.branch
          },
          "fetch",
          async (git, activity) => {
            const fetched = await fetchNamedRemotes(git, worktree.path, [entry.remote], true);
            if (fetched.ok) {
              activity.setPhase("refresh");
              await refreshRemoteBranches(worktree.repoId, "fork sync fetch");
            }
            return fetched;
          }
        );
        if (!fetched.ok) {
          stopped = fetched.error.code === "canceled";
          if (stopped) {
            pushes.push({ outcome: "stopped", remote: entry.remote, branch: entry.branch });
          } else {
            const classified = classifyAuthFailure(fetched.error);
            pushes.push({
              outcome: "fetch_failed",
              remote: entry.remote,
              branch: entry.branch,
              message: sanitizeGitLogDetail(classified.message),
              ...(classified.code === "authentication_required"
                ? { code: classified.code }
                : {})
            });
          }
          continue;
        }
        current = await readCurrent();
        if (current === null) {
          routeChanged = true;
          pushes.push(skip(entry));
          continue;
        }
        target = targetFor(current, entry);
      }

      if (target === undefined || target.unfetched) {
        pushes.push(skip(target ?? entry));
        continue;
      }
      if (!target.enabled) {
        pushes.push(skip(target));
        continue;
      }
      const { remote, branch, pushBack } = target;
      if (pushBack === null) {
        pushes.push({ outcome: "up_to_date", remote, branch });
      } else if (pushBack.overwrites > 0) {
        pushes.push({ outcome: "diverged", remote, branch, overwrites: pushBack.overwrites });
      } else {
        const pushed = await runLeasedPush(req.worktreeId, {
          remote, branch, head: sourceHead, expectedHead: pushBack.head
        }, { branch: status.branch, sourceRef: source.ref, target });
        if (pushed.ok) {
          pushes.push({ outcome: "pushed", remote, branch });
        } else if (pushed.error.code === "canceled") {
          stopped = true;
          pushes.push({ outcome: "stopped", remote, branch });
        } else if (pushed.error.code === "fork_sync_stale") {
          pushes.push(skip(target));
        } else {
          pushes.push({
            outcome: "failed",
            remote,
            branch,
            message: pushed.error.message,
            ...(pushed.error.code === "authentication_required"
              ? { code: pushed.error.code }
              : {})
          });
        }
      }
    }

    const primary: ForkSyncPush = pushes[0] ?? { outcome: "no_tracking" };
    return ok({
      ...outcome,
      push: primary,
      ...(pushes.length > 1 ? { pushes } : {})
    });
  });

  bus.register("remote:inspectReset", async (req) => {
    const live = pathOf(req.worktreeId);
    if (!live.ok) return live;
    const path = live.value;
    return inspectRemoteReset(execGit, path, req.remoteRef);
  });

  bus.register("remote:resetToRemote", async (req) => {
    const live = worktreeOf(req.worktreeId);
    if (!live.ok) return live;
    const worktree = live.value;
    const startedAt = Date.now();
    const result = await operations.run(req.worktreeId, () =>
      resetToRemote(execGit, worktree.path, req, req.mode)
    );
    // A failed hard reset can still have touched the checkout before a file
    // operation failed. The moved branch may also be the repository default,
    // which changes every sibling's derived staleness/merge relationships.
    // Recompute the repository once for both outcomes.
    refresher.refreshRepoWorktrees(worktree.repoId);
    if (!result.ok) return result;
    logMain(
      "info",
      "remote",
      `${req.mode}-reset ${worktree.path} (${req.branch}) to ${req.remoteRef} at ${req.remoteHead} (${seconds(startedAt)})`
    );
    return ok(null);
  });

  bus.register("remote:pushBranchWithLease", (req) =>
    runLeasedPush(req.worktreeId, req)
  );

  bus.register("remote:rebaseOntoUpstream", async (req) => {
    const live = pathOf(req.worktreeId);
    if (!live.ok) return live;
    const path = live.value;
    const startedAt = Date.now();
    const result = await operations.run(req.worktreeId, () =>
      rebaseOntoUpstream(execGit, path, req, req.ref)
    );
    // A stopped rebase changes the checkout too; refresh so the Changes panel
    // and sync badges show the conflict state immediately.
    refresher.refreshWorktree(req.worktreeId);
    if (!result.ok) return result;
    logMain(
      "info",
      "remote",
      `rebased ${path} onto ${req.ref ?? "upstream"} (${seconds(startedAt)})`
    );
    const { pushTo } = req;
    if (pushTo === undefined) return ok({ push: null });

    // A fork's branch rebased onto its source: the tracked branch still holds
    // the commits the rebase rewrote, so only a forced push brings it along —
    // leased on the tip the review showed, so work pushed there since is
    // refused rather than replaced. The rebase stands either way.
    const target = { remote: pushTo.remote, branch: pushTo.branch };
    const head = await headCommit(execGit, path);
    if (head === null) {
      return ok({
        push: {
          outcome: "failed" as const,
          ...target,
          message: "Could not read the rebased commit to push."
        }
      });
    }
    const pushed = await runLeasedPush(req.worktreeId, {
      ...target,
      head,
      expectedHead: pushTo.expectedHead
    });
    return ok({
      push: pushed.ok
        ? { outcome: "pushed" as const, ...target }
        : {
            outcome: "failed" as const,
            ...target,
            message: pushed.error.message,
            ...(pushed.error.code === "authentication_required"
              ? { code: pushed.error.code }
              : {})
          }
    });
  });
  const readOriginHead = (repo: Repo, signal?: AbortSignal) =>
    tracked(
      {
        kind: "fetch",
        profileId: repo.profileId,
        repoId: repo.id,
        repoName: repo.name,
        branch: "origin HEAD"
      },
      "fetch",
      async (git) => {
        const args = ["ls-remote", "--symref", "origin", "HEAD"];
        const result = await git(args, repo.path);
        return result.ok ? requireExit0(result.value, args) : result;
      },
      signal
    );
  return {
    tipChecker,
    readOriginHead,
    invalidateDiscoveryCache: (repoId: string) => discoveryCache.invalidate(repoId)
  };
}

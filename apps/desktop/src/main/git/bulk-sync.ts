import {
  type AutomaticSyncPause,
  type BulkSyncCounts,
  type BulkSyncMode,
  type BulkSyncProgress,
  type BulkSyncRemoteResult,
  type BulkSyncRepoResult,
  type BulkSyncSummary,
  type BulkSyncWorktreeResult,
  type PwrGitError,
  err,
  ok,
  type Result
} from "@pwrgit/shared";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { classifyAuthFailure } from "./auth-failure";
import { mapLimit } from "../util/map-limit";
import { logMain } from "../logs";
import { nestedWorktreePathspec } from "@pwrgit/mcp-server/nested-worktrees";
import {
  NO_OPTIONAL_LOCKS,
  requireExit0,
  sanitizeGitLogDetail,
  type GitExec,
  type GitProcessEvent,
  type GitOutput
} from "./dugite";
import { formatPullDuration, PullWatchdog } from "./pull-watchdog";
import {
  BULK_OPERATION_STATE_PATHS, HEAD_REVISIONS, readBulkSyncSnapshot, readBulkSyncRefs, readFetchRefs,
  readLinkedCheckoutTracking, plannedCheckout, matchesCheckoutRoute, bulkSyncRefsChanged, remoteTipsUnchanged, inspectReadOnlyWorktree,
  inspectScheduledWorktree, type BulkSyncSnapshot, type BulkSyncRef
} from "./bulk-sync-preflight";
import {
  parseGitBoolean,
  readScopedConfigurationResult
} from "./checkout-config-variance";
import { listRemoteEndpoints, pullUpstreamGone, type PullTracking } from "./git-service";
import {
  caseFoldingRefStore, foldRefName, followReviewedRemoteHead, includeUnresolvedTrackingRefs, parseRemoteBranchTips, parseTrackingRefs,
  remoteHeadMode, reviewedFetchBlock, planReviewedRemoteFetch,
  standardFetchMapping, tagFollowingRefspecs, type LocalTrackingRef, type ReviewedRemoteFetch
} from "./bulk-fetch-collisions";
import {
  hasInternalCaseCollision,
  isMissingRemoteRefError,
  planTargetedRemoteRefs,
  planTargetedReviewedFetch,
  type TargetedRemotePlan,
  type TargetedRemoteRef,
  type TargetedReviewedFetch
} from "./bulk-targeted-fetch";
import { recordReviewedFetch } from "./bulk-fetch-freshness";
import {
  repoMaySyncFork,
  tryBulkForkSync,
  worktreeMayHaveForkSource,
  type BulkSyncForkConfig
} from "./bulk-sync-fork";
import {
  AutoFetchCoordinator,
  isCleanRemoteFetch,
  resolveCanonicalRepoKey,
  reviewedCoversTargetedPlan,
  type CoalescedFetchOutcome
} from "./auto-fetch-coordinator";

export type { BulkSyncForkConfig } from "./bulk-sync-fork";

export const BULK_SYNC_CONCURRENCY = 3;
/** Each repository worker runs at most four independent checkout operations. */
export const BULK_WORKTREE_CONCURRENCY = 4;

const FETCH_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

export type BulkSyncRepoInput = {
  selection?: import("./sync-selection").BranchSelection;
  id: string;
  name: string;
  path: string;
  worktrees: Array<{
    id: string;
    branch: string;
    path: string;
  }>;
  /** Stored worktree state already shows a clean checkout behind its upstream
   * and not ahead of it: a fast-forward this pull can very likely make. */
  pullPending?: boolean;
  /** Optional fork-sync configuration for soft-pull. Absent when disabled or
   *  when callers want tracked-upstream pulls only. */
  forkSync?: BulkSyncForkConfig;
};

type LockRunner = <T>(id: string, operation: () => Promise<T>) => Promise<T>;

export type BulkSyncFetchScope = "targeted" | "full";

export type BulkSyncOptions = {
  operationId: string;
  mode: BulkSyncMode;
  /** Controls whether eligible standard remotes fetch only active worktree,
   *  default-branch, and fork refs (`targeted`) or all configured branches
   *  (`full`). Defaults to `full` for manual `fetch`, and `targeted` for
   *  `soft-pull` and scheduled (`withAutomaticSync`) runs. */
  fetchScope?: BulkSyncFetchScope;
  /** Stops queued work, transfers and probes. A started checkout finishes and
   * verifies its commit under the worktree lock before cancellation completes. */
  signal?: AbortSignal;
  concurrency?: number;
  runRepository?: LockRunner;
  runWorktree?: LockRunner;
  onProgress?: (progress: BulkSyncProgress) => void;
  /** Scheduled runs check the repository's pause and measure Git through refresh. */
  withAutomaticSync?: (
    repo: BulkSyncRepoInput,
    work: (pause?: AutomaticSyncPause) => Promise<void>
  ) => Promise<void>;
  /** Shared across scheduled cycles. A due fetch gives Git its usual chance
   * to run auto-maintenance, under the same repository lock as the fetch. */
  lastScheduledMaintenance?: Map<string, number>;
  /** Process-wide canonical repository fetch coordinator for cross-window
   *  in-flight coalescing, cooldown, and confirmed-absent target caching. */
  fetchCoordinator?: AutoFetchCoordinator;
  /** Called right before a repository enters its sync phase (e.g., to yield
   *  ambient background tip checks on the same repository). */
  onRepoSyncStart?: (repo: BulkSyncRepoInput) => void;
  onRepoCompleted?: (
    repo: BulkSyncRepoInput,
    result: BulkSyncRepoResult,
    meta?: { coalesced?: boolean; canonicalKey?: string }
  ) => void | Promise<void>;
  now?: () => Date;
};

type RepoProgressUpdate = Pick<
  BulkSyncProgress,
  "detail" | "worktreePath" | "remoteResult" | "worktreeResult"
>;
type ReportProgress = (update: RepoProgressUpdate) => void;

/** Each interruptible Git invocation gets a clock after its queue lock is held.
 * Output from another repository/checkout cannot keep a wedged command alive. */
export function watchedGit(git: GitExec, signal: AbortSignal | undefined): GitExec {
  return async (args, cwd, options) => {
    if (signal?.aborted) {
      return err({ kind: "remote", code: "aborted", message: "Repository synchronization was cancelled." });
    }
    const commandLabel = () => sanitizeGitLogDetail(`git ${args.join(" ")} (${cwd})`);
    let processState: GitProcessEvent | undefined;
    let interruptionReported = false;
    let pendingOutput = "";
    let droppingOutput = false;
    const tail: string[] = [];
    const processContext = (): string =>
      processState === undefined ? "spawn not observed" :
        `pid=${processState.pid ?? "unknown"} event=${processState.event} exit=${processState.exitCode ?? "none"} signal=${processState.signalCode ?? "none"}`;
    const stallContext = (): string => {
      // An unfinished URL can contain credentials whose trailing @ has not
      // arrived yet. Describe partial output without logging those bytes.
      const pending = pendingOutput === "" ? "" :
        `; ${pendingOutput.length} chars of unfinished stderr withheld${/password|passphrase|username|continue connecting/i.test(pendingOutput) ? " (possible authentication or host-key prompt)" : ""}`;
      return `${processContext()}; stderr tail: ${tail.join(" | ") || "(no complete stderr lines)"}${pending}`;
    };
    let timeout: PwrGitError | undefined;
    const watchdog = new PullWatchdog({
      operationName: "Repository synchronization",
      onStallWarning: (snapshot) => logMain(
        "warn", "remote",
        `bulk sync still waiting: ${commandLabel()}; ${formatPullDuration(snapshot.elapsedMs)} elapsed; no Git output for ${formatPullDuration(snapshot.idleMs)}; ${stallContext()}`
      ),
      onTimeout: (error) => {
        timeout = error;
        interruptionReported = true;
        logMain("error", "remote", `bulk sync timeout: ${commandLabel()}; ${error.code}; ${error.message}; ${stallContext()}; direct Git termination requested`);
      }
    });
    watchdog.setPhase(
      args[0] === "fetch" || args[0] === "push" || args[0] === "ls-remote"
        ? "fetch"
        : args[0] === "merge"
          ? "fast_forward"
          : "prepare"
    );
    const signals = [watchdog.signal];
    if (signal !== undefined) signals.push(signal);
    if (options?.signal !== undefined) signals.push(options.signal);
    try {
      const commandSignal = AbortSignal.any(signals);
      const result = await git(args, cwd, {
        ...options,
        signal: commandSignal,
        killSignal: "SIGKILL",
        onActivity: () => {
          watchdog.noteActivity();
          options?.onActivity?.();
        },
        onProcess: (event) => {
          processState = event;
          // GitExec can settle on abort before the child closes its pipes.
          if (interruptionReported && event.event === "close") {
            logMain("debug", "remote", `bulk sync Git closed after interruption: ${commandLabel()}; ${processContext()}`);
          }
          options?.onProcess?.(event);
        },
        onStderr: (chunk) => {
          // Keep complete lines so a credential split across chunks is redacted
          // before logging. Omit oversized lines instead of retaining fragments.
          const lines = (pendingOutput + chunk).split(/[\r\n]/);
          pendingOutput = lines.pop() ?? "";
          if (droppingOutput) {
            if (lines.length === 0) pendingOutput = "";
            else {
              lines.shift();
              droppingOutput = false;
            }
          }
          for (const line of lines) {
            if (line) tail.push(line.length > 16_384 ? "[oversized Git output line omitted]" : sanitizeGitLogDetail(line));
          }
          if (pendingOutput.length > 16_384) {
            pendingOutput = "";
            droppingOutput = true;
            tail.push("[oversized Git output line omitted]");
          }
          tail.splice(0, Math.max(0, tail.length - 3));
          options?.onStderr?.(chunk);
        }
      });
      // A timeout is a failure, even if the process reports a generic abort or
      // exits successfully as the deadline fires. It does not cancel the batch.
      if (timeout !== undefined) return err(timeout);
      // execGit already reports nonzero exits and spawn failures. Record
      // process state here. Git stderr can contain custom HTTP credentials.
      const aborted = commandSignal.aborted;
      if (aborted || processState?.signalCode != null) {
        interruptionReported = true;
        const reason = aborted ? "aborted" : "Git stopped by signal";
        logMain(aborted ? "debug" : "warn", "remote", `bulk sync ${reason}: ${commandLabel()}; ${processContext()}`);
      }
      return result;
    } finally {
      watchdog.finish();
    }
  };
}

type ConfiguredRemote = {
  name: string;
  skipFetchAll: boolean;
  configError: boolean;
  standardMapping?: boolean;
  followRemoteHead?: string;
  noTags?: boolean;
  fetchUrl?: string;
};
type ReadyWorktree = {
  branch: string;
  head: string;
  upstream: string;
  upstreamHead: string;
  remote: string;
};
type WorktreeInspection =
  | { kind: "ready"; value: ReadyWorktree }
  | { kind: "result"; value: BulkSyncWorktreeResult };

const authFailure = (message: string): boolean =>
  classifyAuthFailure({ kind: "remote", code: "fetch_failed", message }).code === "authentication_required";

const isAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted ?? false;

const checked = async (
  git: GitExec,
  args: string[],
  cwd: string
): Promise<Result<GitOutput>> => {
  const raw = await git(args, cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok) return raw;
  return requireExit0(raw.value, args);
};

async function configuredRemotes(
  git: GitExec,
  cwd: string
): Promise<Result<ConfiguredRemote[]>> {
  const listed = await checked(git, ["remote"], cwd);
  if (!listed.ok) return listed;
  const names = listed.value.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (names.length === 0) return ok([]);
  const [scopedRes, endpointsRes] = await Promise.all([
    readScopedConfigurationResult(git, cwd),
    listRemoteEndpoints(git, cwd)
  ]);
  if (!scopedRes.ok) return scopedRes;
  if (!endpointsRes.ok) return endpointsRes;
  const config = scopedRes.value?.values ?? null;
  const urlByName = new Map(
    endpointsRes.value.map((endpoint) => [endpoint.name, endpoint.fetchUrl])
  );
  const remotes: ConfiguredRemote[] = [];
  for (const name of names) {
    let skipFetchAll = false;
    let configError = false;
    let standardMapping: boolean | undefined;
    let noTags: boolean | undefined;
    if (config !== null) {
      const skipRaw = config.get(`remote.${name}.skipfetchall`)?.at(-1);
      if (skipRaw !== undefined) {
        const parsed = parseGitBoolean(skipRaw);
        if (parsed !== null) {
          skipFetchAll = parsed;
        } else {
          const exact = await git(["config", "--bool", "--get", `remote.${name}.skipFetchAll`], cwd, NO_OPTIONAL_LOCKS);
          if (!exact.ok) return exact;
          skipFetchAll = exact.value.exitCode === 0 && exact.value.stdout.trim() === "true";
          configError = exact.value.exitCode !== 0 && exact.value.exitCode !== 1;
        }
      }
      const mappings = (config.get(`remote.${name}.fetch`) ?? [])
        .filter((value): value is string => value !== null);
      standardMapping = mappings.length === 1 && mappings[0] === standardFetchMapping(name);
      noTags = config.get(`remote.${name}.tagopt`)?.at(-1) === "--no-tags" &&
        !config.has("fetch.prunetags") && !config.has(`remote.${name}.prunetags`);
    } else {
      const key = `remote.${name}.skipFetchAll`;
      const raw = await git(["config", "--bool", "--get", key], cwd, NO_OPTIONAL_LOCKS);
      if (!raw.ok) return raw;
      skipFetchAll = raw.value.exitCode === 0 && raw.value.stdout.trim() === "true";
      configError = raw.value.exitCode !== 0 && raw.value.exitCode !== 1;
    }
    const fetchUrl = urlByName.get(name);
    remotes.push({
      name,
      skipFetchAll,
      configError,
      ...(standardMapping === undefined ? {} : { standardMapping }),
      ...(config === null ? {} : { followRemoteHead: remoteHeadMode(config, name) }),
      ...(noTags === undefined ? {} : { noTags }),
      ...(fetchUrl === undefined ? {} : { fetchUrl })
    });
  }
  return ok(remotes);
}

function cancelledRemote(remote: string): BulkSyncRemoteResult {
  return {
    remote,
    outcome: "cancelled",
    reason: "cancelled",
    message: "Cancelled before this remote completed."
  };
}

// Only expose known diagnostics. Git and SSH stderr can include credentials.
function sshFetchFailure(stderr: string): string | undefined {
  if (/^riser: invalid SSH identification[ \t]*$/im.test(stderr)) {
    return "Riser rejected the server’s SSH identification. Check the configured Git SSH client.";
  }
  if (/^host key verification failed/im.test(stderr)) return "SSH host key verification failed.";
  if (/^ssh: could not resolve hostname /im.test(stderr)) return "SSH could not resolve the server hostname.";
  if (/^(?:kex_exchange_identification:|invalid SSH identification$)/im.test(stderr)) {
    return "SSH identification failed before authentication. Check the SSH client and server connection.";
  }
  return undefined;
}

function failedRemoteResult(
  repoPath: string,
  remote: string,
  raw: Result<GitOutput>,
  heldBack?: { heldBackBranches: string[]; message: string }
): BulkSyncRemoteResult {
  const detail = raw.ok ? `${raw.value.stderr}\n${raw.value.stdout}` : raw.error.message;
  const timeoutMessage = !raw.ok && ["pull_stalled", "pull_timed_out"].includes(raw.error.code) ? raw.error.message : null;
  const authentication = raw.ok ? authFailure(detail) : classifyAuthFailure(raw.error).code === "authentication_required";
  const message = timeoutMessage ?? (authentication
    ? "Authentication is required; PwrGit did not open an interactive prompt."
    : sshFetchFailure(raw.ok ? raw.value.stderr : raw.error.message) ?? "Git could not fetch this remote. See Logs for details.");
  const status = raw.ok ? `exit ${raw.value.exitCode}` : raw.error.code;
  logMain("warn", "remote", sanitizeGitLogDetail(`bulk fetch failed for ${remote} (${repoPath}), ${status}: ${message}`));
  return {
    remote,
    outcome: "failed",
    reason: authentication ? "authentication" : "fetch_failed",
    ...heldBack,
    message: [message, heldBack?.message].filter(Boolean).join(" ")
  };
}

function heldBackDetail(reviewed: ReviewedRemoteFetch | null): { heldBackBranches: string[]; message: string } | undefined {
  return reviewed === null || reviewed.heldBackBranches.length === 0 ? undefined : {
    heldBackBranches: reviewed.heldBackBranches,
    message: `Branch names collide on this filesystem. Held back ${reviewed.heldBackBranches.join(", ")}.`
  };
}

async function readCaseFoldingTrackingRefs(
  git: GitExec,
  repoPath: string,
  foldingStore: { commonDir: string; gitDir: string },
  namespace: string
): Promise<Result<LocalTrackingRef[]>> {
  const refs = await checked(git, [
    "for-each-ref", "--ignore-case", "--format=%(refname)%00%(objectname)%00%(symref)",
    "--", `refs/remotes/${namespace}`
  ], repoPath);
  if (!refs.ok) return refs;
  const tracking = parseTrackingRefs(refs.value.stdout);
  if (tracking === null) {
    return err({ kind: "remote", code: "invalid_tracking_refs", message: "Git could not read the local tracking refs." });
  }
  try {
    return ok(await includeUnresolvedTrackingRefs(foldingStore.commonDir, namespace, tracking));
  } catch {
    return err({ kind: "remote", code: "fetch_failed", message: "Could not verify local tracking refs before fetching." });
  }
}

async function readTargetTrackingRefs(
  git: GitExec,
  snapshot: BulkSyncSnapshot,
  targets: readonly TargetedRemoteRef[],
  foldingStore: { commonDir: string; gitDir: string } | null,
  namespace: string
): Promise<Result<LocalTrackingRef[]>> {
  if (foldingStore !== null) {
    // A custom mapping can write outside the named remote's namespace.
    const namespaces = new Set(targets.map(t => t.destination.split("/")[2] ?? namespace));
    const local: LocalTrackingRef[] = [];
    for (const name of namespaces) {
      const rows = await readCaseFoldingTrackingRefs(git, snapshot.path, foldingStore, name);
      if (!rows.ok) return rows;
      local.push(...rows.value);
    }
    return ok(local);
  }

  // Case-sensitive stores need only exact destinations, not one scan of
  // the whole snapshot per remote. Git omits dangling symbolic refs from
  // for-each-ref, so check only missing destinations before writing to them.
  const refs: LocalTrackingRef[] = [];
  for (const { destination } of targets) {
    const ref = snapshot.refs.get(destination);
    if (ref === undefined) {
      const alias = await git(["symbolic-ref", "--quiet", "--no-recurse", destination], snapshot.path, NO_OPTIONAL_LOCKS);
      if (!alias.ok) return alias;
      if (alias.value.exitCode === 1) continue;
      if (alias.value.exitCode !== 0) {
        return err({ kind: "remote", code: "fetch_failed", message: "Git could not verify a tracking ref before fetching." });
      }
      refs.push({ name: destination, oid: "", symbolic: true });
      continue;
    }
    refs.push({
      name: ref.name,
      oid: ref.oid,
      symbolic: ref.symbolic !== "",
      ...(ref.symbolic === "" ? {} : { target: ref.symbolic })
    });
  }
  return ok(refs);
}

function mergeAbsentRefs(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined
): ReadonlySet<string> | undefined {
  if (a === undefined || a.size === 0) return b;
  if (b === undefined || b.size === 0) return a;
  return new Set([...a, ...b]);
}

async function readLocalTrackingOids(
  git: GitExec,
  repoPath: string,
  refs: readonly string[]
): Promise<Map<string, string> | null> {
  const unique = [...new Set(refs)];
  if (unique.length === 0) return new Map();
  const raw = await git(
    ["for-each-ref", "--stdin", "--format=%(refname)%00%(objectname)"],
    repoPath,
    { ...NO_OPTIONAL_LOCKS, input: `${unique.join("\n")}\n` }
  );
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  const oids = new Map<string, string>();
  for (const line of raw.value.stdout.split("\n")) {
    const sep = line.indexOf("\0");
    if (sep <= 0) continue;
    const refName = line.slice(0, sep);
    const oid = line.slice(sep + 1).trim();
    if (oid !== "") oids.set(refName, oid);
  }
  return oids;
}

async function fetchTargetedRemote(
  git: GitExec,
  repo: BulkSyncRepoInput,
  remote: ConfiguredRemote,
  targets: readonly TargetedRemoteRef[],
  signal: AbortSignal | undefined,
  report: ReportProgress,
  snapshot: BulkSyncSnapshot,
  foldingStore: { commonDir: string; gitDir: string } | null,
  reviewedFetches: Map<string, ReviewedRemoteFetch>,
  lastMaintenance: Map<string, number> | undefined,
  planAbsentRefs?: ReadonlySet<string>,
  onConfirmedAbsent?: (remote: ConfiguredRemote, missing: readonly TargetedRemoteRef[], retained?: ReadonlyMap<string, string>) => void
): Promise<BulkSyncRemoteResult> {
  const namespace = remote.name.split("/", 1)[0]!;
  const remoteArg = remote.name.startsWith("-") ? ["--", remote.name] : [remote.name];
  const runFetch = async (refspecs: readonly string[]): Promise<Result<GitOutput>> => {
    const last = lastMaintenance?.get(repo.path);
    const elapsed = last === undefined ? Infinity : Date.now() - last;
    const deferMaintenance = elapsed >= 0 && elapsed < FETCH_MAINTENANCE_INTERVAL_MS;
    const args = [
      "fetch", "--atomic", "--no-prune", "--no-prune-tags",
      "--no-write-fetch-head", "--no-tags", "--refmap=", "--stdin", "--progress"
    ];
    const fetchOptions = {
      input: refspecs.join("\n") + "\n",
      env: { LC_ALL: "C" },
      ...(signal === undefined ? {} : { signal })
    };
    let raw = await git([...args, ...(deferMaintenance ? ["--no-auto-maintenance"] : []), ...remoteArg], repo.path, fetchOptions);
    if (deferMaintenance && raw.ok && raw.value.exitCode === 129 &&
      raw.value.stderr.includes("no-auto-maintenance")) {
      raw = await git([...args, "--no-auto-gc", ...remoteArg], repo.path, fetchOptions);
    }
    if (!deferMaintenance && raw.ok && raw.value.exitCode === 0 && !isAborted(signal)) {
      lastMaintenance?.set(repo.path, Date.now());
    }
    return raw;
  };

  const leaseOids = new Map<string, string>();
  const initial = await readTargetTrackingRefs(git, snapshot, targets, foldingStore, namespace);
  if (isAborted(signal)) return cancelledRemote(remote.name);
  if (!initial.ok) {
    return { remote: remote.name, outcome: "failed", reason: "fetch_failed", message: initial.error.message };
  }
  const local = initial.value;
  for (const ref of local) {
    if (!ref.symbolic && ref.oid !== "") leaseOids.set(ref.name, ref.oid);
  }

  if (foldingStore === null || !hasInternalCaseCollision(targets)) {
    // A symbolic destination can redirect fetch to an unrelated branch even
    // on a case-sensitive store. Review it before sending any refspecs.
    const reviewed = planTargetedReviewedFetch(targets, local, undefined, undefined, {
      caseFolding: foldingStore !== null
    });
    const heldBack = heldBackDetail(reviewed);
    const completed = planAbsentRefs === undefined ? reviewed : { ...reviewed, absentRefs: planAbsentRefs };
    if (reviewed.refspecs.length === 0 && heldBack !== undefined) {
      reviewedFetches.set(remote.name, completed);
      return { remote: remote.name, outcome: "skipped", ...heldBack };
    }
    if (isAborted(signal)) return cancelledRemote(remote.name);
    report({ detail: `Fetching ${remote.name}…` });
    const raw = await runFetch(reviewed.refspecs);
    if (isAborted(signal)) return cancelledRemote(remote.name);
    if (raw.ok && raw.value.exitCode === 0) {
      reviewedFetches.set(remote.name, completed);
      return { remote: remote.name, outcome: "fetched", ...heldBack };
    }
    const missingRef = raw.ok && raw.value.exitCode === 128 &&
      isMissingRemoteRefError(raw.value.stderr) && !authFailure(raw.value.stderr);
    if (!missingRef) return failedRemoteResult(repo.path, remote.name, raw, heldBack);
  }

  // Fallback for deleted target refs or internal target-vs-target case
  // collisions: verify surviving targets against the remote advertisement,
  // re-review live local refs, fetch only stale survivors by OID, and
  // leased-prune only confirmed-deleted targets.
  if (isAborted(signal)) return cancelledRemote(remote.name);
  report({ detail: `Checking ${remote.name} branch tips…` });
  // Keep the retry bounded to the batch. As in automatic tip checks, fall
  // back to a single unrestricted listing for names too long for Windows.
  const sources = targets.map((target) => target.source);
  const patterns = sources.reduce((length, ref) => length + ref.length + 1, 0) < 8_000 ? sources : [];
  const listedHeads = await git(["ls-remote", "--heads", "--refs", ...remoteArg, ...patterns], repo.path);
  if (isAborted(signal)) return cancelledRemote(remote.name);
  if (!listedHeads.ok || listedHeads.value.exitCode !== 0) {
    return failedRemoteResult(repo.path, remote.name, listedHeads);
  }
  const advertisement = parseRemoteBranchTips(listedHeads.value.stdout);
  if (advertisement === null) {
    return failedRemoteResult(
      repo.path, remote.name,
      err({ kind: "remote", code: "invalid_advertisement", message: "Git could not read the advertised branch names." })
    );
  }

  let liveLocal: LocalTrackingRef[];
  if (foldingStore !== null) {
    const reread = await readTargetTrackingRefs(git, snapshot, targets, foldingStore, namespace);
    if (isAborted(signal)) return cancelledRemote(remote.name);
    if (!reread.ok) {
      return {
        remote: remote.name,
        outcome: "failed",
        reason: "fetch_failed",
        message: reread.error.message || "Could not verify local tracking refs before fetching."
      };
    }
    liveLocal = reread.value;
  } else {
    liveLocal = local;
  }

  const resolved = planTargetedReviewedFetch(
    targets,
    liveLocal,
    advertisement.heads,
    leaseOids,
    { caseFolding: foldingStore !== null }
  );
  if (resolved.missingTargets.length > 0) {
    onConfirmedAbsent?.(remote, resolved.missingTargets, repo.selection ? leaseOids : undefined);
  }
  const mergedAbsent = mergeAbsentRefs(resolved.absentRefs, planAbsentRefs);
  const finalizedResolved: TargetedReviewedFetch = mergedAbsent === undefined
    ? resolved
    : { ...resolved, absentRefs: mergedAbsent };
  const heldBack = heldBackDetail(finalizedResolved);
  if (finalizedResolved.refspecs.length === 0 && heldBack !== undefined) {
    reviewedFetches.set(remote.name, finalizedResolved);
    return { remote: remote.name, outcome: "skipped", ...heldBack };
  }
  const localOidByName = new Map(
    liveLocal
      .filter((ref) => !ref.symbolic && ref.oid !== "")
      .map((ref) => [ref.name, ref.oid])
  );
  const staleRefspecs = finalizedResolved.safeTargets
    .filter((target) => localOidByName.get(target.destination) !== advertisement.heads.get(target.source))
    .map((target) => `+${advertisement.heads.get(target.source)!}:${target.destination}`);
  if (staleRefspecs.length > 0) {
    if (isAborted(signal)) return cancelledRemote(remote.name);
    report({ detail: `Fetching ${remote.name}…` });
    const retry = await runFetch(staleRefspecs);
    if (isAborted(signal)) return cancelledRemote(remote.name);
    if (!retry.ok || retry.value.exitCode !== 0) {
      return failedRemoteResult(repo.path, remote.name, retry, heldBack);
    }
  }
  if (!repo.selection && finalizedResolved.prune.length > 0) {
    const pruned = await git(["update-ref", "--no-deref", "--stdin"], repo.path, {
      input: `start\n${finalizedResolved.prune.join("\n")}\ncommit\n`
    });
    if (!pruned.ok || pruned.value.exitCode !== 0) {
      reviewedFetches.set(remote.name, { ...finalizedResolved, pruneFailed: true });
      return {
        remote: remote.name,
        outcome: "fetched",
        reason: "prune_failed",
        message: "Branches fetched. Git could not prune the reviewed stale tracking refs."
      };
    }
  }
  reviewedFetches.set(remote.name, finalizedResolved);
  return { remote: remote.name, outcome: "fetched", ...heldBack };
}

type FetchedUrlRecord = {
  remoteName: string;
  targets: readonly TargetedRemoteRef[];
  reviewed: ReviewedRemoteFetch;
  oidsBySource?: Map<string, string>;
};

async function syncTargetedMirrorFromPrior(
  git: GitExec,
  repo: BulkSyncRepoInput,
  remote: ConfiguredRemote,
  targets: readonly TargetedRemoteRef[],
  planAbsentRefs: ReadonlySet<string> | undefined,
  prior: FetchedUrlRecord,
  signal: AbortSignal | undefined,
  snapshot: BulkSyncSnapshot,
  foldingStore: { commonDir: string; gitDir: string } | null,
  reviewedFetches: Map<string, ReviewedRemoteFetch>
): Promise<BulkSyncRemoteResult | null> {
  if (prior.oidsBySource === undefined) {
    const fetchedDestinations = [...prior.reviewed.fetchedRefs.keys()];
    const localOids = await readLocalTrackingOids(git, repo.path, fetchedDestinations);
    if (localOids === null) return null;
    const oidsBySource = new Map<string, string>();
    for (const [destination, source] of prior.reviewed.fetchedRefs) {
      const oid = localOids.get(destination);
      if (oid !== undefined) oidsBySource.set(source, oid);
    }
    prior.oidsBySource = oidsBySource;
  }
  const priorAbsentSources = new Set<string>();
  for (const target of prior.targets) {
    if (prior.reviewed.absentRefs?.has(target.destination)) {
      priorAbsentSources.add(target.source);
    }
  }
  // Only coalesce locally when every requested target was answered by the prior
  // remote fetch (either fetched or confirmed absent).
  const allCovered = targets.every(
    (target) => prior.oidsBySource!.has(target.source) || priorAbsentSources.has(target.source)
  );
  if (!allCovered) return null;

  const namespace = remote.name.split("/", 1)[0]!;
  const reread = await readTargetTrackingRefs(git, snapshot, targets, foldingStore, namespace);
  if (isAborted(signal)) return cancelledRemote(remote.name);
  if (!reread.ok) return null;
  const liveLocal = reread.value;

  const leaseOids = new Map<string, string>();
  for (const ref of liveLocal) {
    if (!ref.symbolic && ref.oid !== "") leaseOids.set(ref.name, ref.oid);
  }
  const resolved = planTargetedReviewedFetch(
    targets,
    liveLocal,
    prior.oidsBySource,
    leaseOids,
    { caseFolding: foldingStore !== null }
  );
  const mergedAbsent = mergeAbsentRefs(resolved.absentRefs, planAbsentRefs);
  const finalizedResolved: TargetedReviewedFetch = mergedAbsent === undefined
    ? resolved
    : { ...resolved, absentRefs: mergedAbsent };
  const heldBack = heldBackDetail(finalizedResolved);
  if (finalizedResolved.refspecs.length === 0 && heldBack !== undefined) {
    reviewedFetches.set(remote.name, finalizedResolved);
    return { remote: remote.name, outcome: "skipped", ...heldBack };
  }

  const updates: string[] = [];
  for (const target of finalizedResolved.safeTargets) {
    const nextOid = prior.oidsBySource.get(target.source);
    if (nextOid === undefined) continue;
    const prevOid = leaseOids.get(target.destination);
    if (prevOid === nextOid) continue;
    // Copying an earlier fetch is only safe while the mirror is unchanged.
    // On a lost lease the caller fetches the mirror itself for a fresh tip.
    if (prevOid !== snapshot.refs.get(target.destination)?.oid) return null;
    updates.push(prevOid === undefined
      ? `create ${target.destination} ${nextOid}`
      : `update ${target.destination} ${nextOid} ${prevOid}`);
  }
  const txLines = repo.selection ? updates : [...updates, ...finalizedResolved.prune];
  if (txLines.length > 0) {
    const updated = await git(["update-ref", "--no-deref", "--stdin"], repo.path, {
      input: `start\n${txLines.join("\n")}\ncommit\n`
    });
    if (!updated.ok || updated.value.exitCode !== 0) {
      return null;
    }
  }
  reviewedFetches.set(remote.name, finalizedResolved);
  return { remote: remote.name, outcome: "fetched", ...heldBack };
}

async function fetchConfiguredRemotes(
  git: GitExec,
  repo: BulkSyncRepoInput,
  remotes: ConfiguredRemote[],
  signal: AbortSignal | undefined,
  report: ReportProgress,
  snapshot: BulkSyncSnapshot | null,
  targetedPlans: ReadonlyMap<string, TargetedRemotePlan> | null,
  reviewedFetches: Map<string, ReviewedRemoteFetch>,
  lastMaintenance: Map<string, number> | undefined,
  onConfirmedAbsent?: (remote: ConfiguredRemote, missing: readonly TargetedRemoteRef[], retained?: ReadonlyMap<string, string>) => void
): Promise<BulkSyncRemoteResult[]> {
  const willFetchAny = remotes.some((remote) => {
    if (remote.configError || remote.skipFetchAll) return false;
    return targetedPlans?.get(remote.name)?.kind !== "skip";
  });
  const foldingStore = willFetchAny
    ? await caseFoldingRefStore(git, repo.path, repo.selection && snapshot?.primaryFilesStore)
    : null;
  const results: BulkSyncRemoteResult[] = [];
  const fetchedByUrl = new Map<string, FetchedUrlRecord>();
  let previousFetch = false;
  const complete = (result: BulkSyncRemoteResult): void => {
    results.push(result);
    report({ remoteResult: result });
  };
  for (const remote of remotes) {
    if (remote.configError) {
      complete({
        remote: remote.name,
        outcome: "failed",
        reason: "fetch_failed",
        message: "Git could not read this remote's fetch configuration."
      });
      continue;
    }
    if (remote.skipFetchAll) {
      complete({
        remote: remote.name,
        outcome: "skipped",
        reason: "skip_fetch_all",
        message: "This remote opts out through remote.*.skipFetchAll."
      });
      continue;
    }
    if (isAborted(signal)) {
      complete(cancelledRemote(remote.name));
      continue;
    }

    const plan = targetedPlans?.get(remote.name);
    if (plan?.kind === "skip") {
      complete({
        remote: remote.name,
        outcome: "skipped",
        reason: "not_targeted",
        message: "No selected branches use this remote."
      });
      continue;
    }
    if (plan?.kind === "targeted" && snapshot !== null) {
      const priorForUrl =
        remote.fetchUrl !== undefined && remote.fetchUrl !== ""
          ? fetchedByUrl.get(remote.fetchUrl)
          : undefined;
      if (priorForUrl !== undefined) {
        const mirrored = await syncTargetedMirrorFromPrior(
          git, repo, remote, plan.refs, plan.absentRefs, priorForUrl,
          signal, snapshot, foldingStore, reviewedFetches
        );
        if (mirrored !== null) {
          if (mirrored.outcome === "fetched") previousFetch = true;
          complete(mirrored);
          continue;
        }
      }
      const result = await fetchTargetedRemote(
        git, repo, remote, plan.refs, signal, report, snapshot, foldingStore, reviewedFetches,
        lastMaintenance, plan.absentRefs, onConfirmedAbsent
      );
      if (result.outcome === "fetched") {
        previousFetch = true;
        const reviewed = reviewedFetches.get(remote.name);
        if (
          reviewed !== undefined &&
          remote.fetchUrl !== undefined &&
          remote.fetchUrl !== "" &&
          !fetchedByUrl.has(remote.fetchUrl)
        ) {
          fetchedByUrl.set(remote.fetchUrl, {
            remoteName: remote.name,
            targets: plan.refs,
            reviewed
          });
        }
      }
      complete(result);
      continue;
    }

    const namespace = remote.name.split("/", 1)[0]!;
    const remoteArg = remote.name.startsWith("-") ? ["--", remote.name] : [remote.name];
    let standard = remote.standardMapping ?? false;
    let raw: Result<GitOutput> | undefined;
    if (foldingStore !== null && remote.standardMapping === undefined) {
      const mapping = await git(["config", "--null", "--get-all", `remote.${remote.name}.fetch`], repo.path, NO_OPTIONAL_LOCKS);
      if (!mapping.ok || (mapping.value.exitCode !== 0 && mapping.value.exitCode !== 1)) raw = mapping;
      else standard = mapping.value.stdout === `${standardFetchMapping(remote.name)}\0`;
    }
    let reviewed: ReviewedRemoteFetch | null = null;
    let remoteDefault: { source: string; oid: string } | undefined;
    let local: LocalTrackingRef[] = [];
    if (raw === undefined && standard && (foldingStore !== null || remote.noTags)) {
      report({ detail: `Checking ${remote.name} branch tips…` });
      const listedHeads = await git(
        foldingStore === null
          ? ["ls-remote", "--heads", "--refs", ...remoteArg]
          : ["ls-remote", "--symref", ...remoteArg, "HEAD", "refs/heads/*"],
        repo.path
      );
      if (!listedHeads.ok || listedHeads.value.exitCode !== 0) raw = listedHeads;
      else {
        const advertisement = parseRemoteBranchTips(listedHeads.value.stdout);
        if (advertisement === null && foldingStore !== null) {
          raw = err({ kind: "remote", code: "invalid_advertisement", message: "Git could not read the advertised branch names." });
        } else if (advertisement !== null) {
          const { heads, defaultBranch } = advertisement;
          if (foldingStore !== null) {
            // Read after the network wait so an externally created alias
            // cannot be missed by the earlier worktree snapshot.
            const refs = await checked(git, [
              "for-each-ref", "--ignore-case", "--format=%(refname)%00%(objectname)%00%(symref)",
              "--", `refs/remotes/${namespace}`
            ], repo.path);
            if (!refs.ok) raw = refs;
            else {
              const tracking = parseTrackingRefs(refs.value.stdout);
              if (tracking === null) {
                raw = err({ kind: "remote", code: "invalid_tracking_refs", message: "Git could not read the local tracking refs." });
              } else {
                try {
                  local = await includeUnresolvedTrackingRefs(foldingStore.commonDir, namespace, tracking);
                } catch {
                  complete({ remote: remote.name, outcome: "failed", reason: "fetch_failed",
                    message: "Could not verify local tracking refs before fetching." });
                  continue;
                }
                const defaultTip = defaultBranch === undefined ? undefined : heads.get(defaultBranch);
                if (defaultBranch !== undefined && defaultTip !== undefined) {
                  remoteDefault = { source: defaultBranch, oid: defaultTip };
                }
                reviewed = planReviewedRemoteFetch(remote.name, heads, local);
                const prefix = `refs/remotes/${remote.name}/`;
                const current = local.filter((ref) => !ref.symbolic && ref.name.startsWith(prefix));
                if (!isAborted(signal) && remote.noTags && reviewed.heldBackBranches.length === 0 &&
                    heads.size === current.length &&
                    current.every((ref) => heads.get(`refs/heads/${ref.name.slice(prefix.length)}`) === ref.oid)) {
                  reviewedFetches.set(remote.name, reviewed);
                  complete({ remote: remote.name, outcome: "skipped", reason: "unchanged", message: "Remote branch tips are unchanged." });
                  continue;
                }
              }
            }
          } else if (!isAborted(signal) && snapshot !== null && !previousFetch && remote.noTags &&
              remoteTipsUnchanged(snapshot, remote.name, heads)) {
            complete({ remote: remote.name, outcome: "skipped", reason: "unchanged", message: "Remote branch tips are unchanged." });
            continue;
          }
        }
      }
    }
    const heldBack = reviewed === null || reviewed.heldBackBranches.length === 0 ? undefined : {
      heldBackBranches: reviewed.heldBackBranches,
      message: `Branch names collide on this filesystem. Held back ${reviewed.heldBackBranches.join(", ")}.`
    };
    if (isAborted(signal)) {
      complete(cancelledRemote(remote.name));
      continue;
    }
    let fetchedUrl: string | undefined;
    if (raw === undefined) {
      if (reviewed !== null && reviewed.refspecs.length === 0 && heldBack !== undefined) {
        reviewedFetches.set(remote.name, reviewed);
        complete({ remote: remote.name, outcome: "skipped", ...heldBack });
        continue;
      }
      if (reviewed !== null && heldBack === undefined) {
        if (remote.fetchUrl !== undefined && remote.fetchUrl !== "") {
          fetchedUrl = remote.fetchUrl;
        } else {
          const url = await git(["remote", "get-url", ...remoteArg], repo.path, NO_OPTIONAL_LOCKS);
          if (url.ok && url.value.exitCode === 0) fetchedUrl = url.value.stdout.trim();
        }
      }
      report({ detail: `Fetching ${remote.name}…` });
      const last = lastMaintenance?.get(repo.path);
      const elapsed = last === undefined ? Infinity : Date.now() - last;
      const deferMaintenance = elapsed >= 0 && elapsed < FETCH_MAINTENANCE_INTERVAL_MS;
      // Explicit refspecs keep the fetch within the reviewed write set.
      // An empty stdin would re-enable the configured branch mapping.
      const args = reviewed === null
        ? ["fetch", "--atomic", "--prune", "--progress"]
        : ["fetch", "--atomic", "--no-prune", "--no-prune-tags", "--no-write-fetch-head", "--refmap=", "--stdin", "--progress"];
      const input = reviewed === null ? undefined : reviewed.refspecs.length === 0
        ? tagFollowingRefspecs()
        : reviewed.refspecs.join("\n") + "\n";
      const fetchOptions = input === undefined
        ? (signal === undefined ? undefined : { signal })
        : { input, ...(signal === undefined ? {} : { signal }) };
      raw = await git([...args, ...(deferMaintenance ? ["--no-auto-maintenance"] : []), ...remoteArg], repo.path, fetchOptions);
      // Older installed Git calls the same option --no-auto-gc. Usage
      // errors occur before a transfer or a ref update.
      if (deferMaintenance && raw.ok && raw.value.exitCode === 129 &&
        raw.value.stderr.includes("no-auto-maintenance")) {
        raw = await git([...args, "--no-auto-gc", ...remoteArg], repo.path, fetchOptions);
      }
      if (!deferMaintenance && raw.ok && raw.value.exitCode === 0 && !isAborted(signal)) {
        lastMaintenance?.set(repo.path, Date.now());
      }
    }
    if (isAborted(signal)) {
      complete(cancelledRemote(remote.name));
      continue;
    }
    if (!raw.ok || raw.value.exitCode !== 0) {
      complete(failedRemoteResult(repo.path, remote.name, raw, heldBack));
      continue;
    }
    previousFetch = true;
    if (reviewed !== null && reviewed.prune.length > 0) {
      const pruned = await git(["update-ref", "--no-deref", "--stdin"], repo.path, {
        input: `start\n${reviewed.prune.join("\n")}\ncommit\n`
      });
      if (!pruned.ok || pruned.value.exitCode !== 0) {
        reviewedFetches.set(remote.name, { ...reviewed, pruneFailed: true });
        complete({
          remote: remote.name, outcome: "fetched", reason: "prune_failed",
          message: "Branches fetched. Git could not prune the reviewed stale tracking refs."
        });
        continue;
      }
    }
    if (reviewed !== null) {
      reviewedFetches.set(remote.name, reviewed);
      await followReviewedRemoteHead(git, repo.path, remote.name, remoteDefault, reviewed, local, remote.followRemoteHead);
      if (foldingStore !== null && fetchedUrl) {
        await recordReviewedFetch(foldingStore.gitDir, remote.name, fetchedUrl).catch(() => {
          logMain("warn", "remote", "Could not record bulk fetch freshness for Reset to Remote.");
        });
      }
    }
    complete({ remote: remote.name, outcome: "fetched", ...heldBack });
  }
  return results;
}

function worktreeResult(
  worktree: BulkSyncRepoInput["worktrees"][number],
  result: Omit<BulkSyncWorktreeResult, "worktreeId" | "branch" | "path"> & {
    branch?: string;
  }
): BulkSyncWorktreeResult {
  const { branch = worktree.branch, ...rest } = result;
  return {
    worktreeId: worktree.id,
    branch,
    path: worktree.path,
    ...rest
  };
}

function unsafeProbe(
  worktree: BulkSyncRepoInput["worktrees"][number],
  message: string
): WorktreeInspection {
  return {
    kind: "result",
    value: worktreeResult(worktree, {
      outcome: "failed",
      reason: "unsafe_state",
      message
    })
  };
}

async function inspectWorktree(
  git: GitExec,
  worktree: BulkSyncRepoInput["worktrees"][number],
  fetched: ReadonlyMap<string, BulkSyncRemoteResult>,
  reviewedFetches: ReadonlyMap<string, ReviewedRemoteFetch>,
  report: (detail: string) => void,
  expected?: ReadyWorktree,
  planned?: BulkSyncRef
): Promise<WorktreeInspection> {
  report("Checking for uncommitted changes…");
  const status = await checked(
    git,
    [
      "status",
      "--porcelain=v2",
      "--untracked-files=all",
      ...(await nestedWorktreePathspec(worktree.path))
    ],
    worktree.path
  );
  if (!status.ok) {
    return unsafeProbe(worktree, "Git could not inspect the working tree safely.");
  }
  const statusLines = status.value.stdout.split("\n").filter(Boolean);
  if (statusLines.some((line) => line.startsWith("u "))) {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        outcome: "skipped",
        reason: "conflicts",
        message: "The worktree has unresolved conflicts."
      })
    };
  }

  report("Checking for in-progress Git operations…");
  // Resolve the operation paths, HEAD's object id, and then its full ref
  // name in one invocation. --symbolic-full-name applies to the second
  // HEAD argument. The trailing -- keeps filenames out of revision parsing.
  const pathArgs = BULK_OPERATION_STATE_PATHS.flatMap((path) => ["--git-path", path]);
  const checkout = await git(
    ["rev-parse", ...pathArgs, ...HEAD_REVISIONS],
    worktree.path,
    NO_OPTIONAL_LOCKS
  );
  if (!checkout.ok) {
    return unsafeProbe(worktree, "Git could not inspect in-progress operations.");
  }
  const lines = checkout.value.stdout.trimEnd().split(/\r?\n/);
  const pathCount = BULK_OPERATION_STATE_PATHS.length;
  const headOid = lines[pathCount];
  const headRef = lines[pathCount + 1];
  const branchPrefix = "refs/heads/";
  const batched = checkout.value.exitCode === 0 && lines.length === pathCount + 2 &&
    headOid !== undefined && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headOid) &&
    headRef !== undefined && (headRef === "HEAD" || headRef.startsWith(branchPrefix));
  let paths = lines.slice(0, pathCount);
  if (!batched) {
    // An unborn or ambiguous HEAD may produce a partial answer. Keep the
    // individual queries for those cases, including operation detection.
    const statePaths = await checked(git, ["rev-parse", ...pathArgs], worktree.path);
    if (!statePaths.ok) {
      return unsafeProbe(worktree, "Git could not inspect in-progress operations.");
    }
    paths = statePaths.value.stdout.split("\n");
  }
  const present = await Promise.all(
    paths
      .map((path) => path.trim())
      .filter(Boolean)
      .map((path) =>
        access(resolve(worktree.path, path)).then(
          () => true,
          () => false
        )
      )
  );
  if (present.includes(true)) {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        outcome: "skipped",
        reason: "in_progress",
        message: "A merge, rebase, cherry-pick, revert, or bisect is in progress."
      })
    };
  }

  // Uncommitted changes only block a pull that would move HEAD. A dirty
  // worktree already at its upstream (or ahead of it) has nothing to pull, so
  // it reports as up to date rather than inflating the skipped count.
  const dirty = statusLines.length > 0;

  report("Reading branch and upstream…");
  let branch: string;
  if (batched) {
    branch = headRef === "HEAD" ? "" : headRef.slice(branchPrefix.length);
  } else {
    const branchRaw = await checked(git, ["branch", "--show-current"], worktree.path);
    if (!branchRaw.ok) {
      return unsafeProbe(worktree, "Git could not inspect the checked-out branch.");
    }
    branch = branchRaw.value.stdout.trim();
  }
  if (branch === "") {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch: "(detached)",
        outcome: "skipped",
        reason: "detached_head",
        message: "Detached HEADs are never moved by bulk pull."
      })
    };
  }

  let head = batched ? headOid : "";
  if (!batched) {
    const headRaw = await checked(git, ["rev-parse", "--verify", "HEAD"], worktree.path);
    if (headRaw.ok) head = headRaw.value.stdout.trim();
  }
  if (head === "") {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "skipped",
        reason: "no_head",
        message: "The checked-out branch has no commit to fast-forward."
      })
    };
  }
  const changedSinceSelection = (): WorktreeInspection => ({
    kind: "result",
    value: worktreeResult(worktree, {
      branch, outcome: "skipped", reason: "unsafe_state",
      message: "The checkout or its upstream changed after branch selection."
    })
  });
  if (planned && (planned.name !== branchPrefix + branch || planned.oid !== head)) {
    return changedSinceSelection();
  }
  // Git can resolve an absent upstream through a differently-cased loose
  // ref. Compare its configured destination before looking up its commit.
  let upstreamRef = "@{u}";
  if (planned || reviewedFetches.size > 0) {
    const branchRef = `refs/heads/${branch}`;
    const tracking = await checked(git, [
      "for-each-ref", "--format=%(refname)%00%(upstream:remotename)%00%(upstream)%00%(upstream:remoteref)", branchRef
    ], worktree.path);
    if (!tracking.ok) return unsafeProbe(worktree, "Git could not inspect the branch upstream.");
    const row = tracking.value.stdout.split("\n").find((line) => line.startsWith(`${branchRef}\0`));
    if (row === undefined) return unsafeProbe(worktree, "Git could not verify the checked-out branch.");
    const [, remote = "", upstream = "", source = ""] = row.split("\0");
    if (planned && (planned.remote !== remote || planned.upstream !== upstream || planned.remoteRef !== source ||
        !await matchesCheckoutRoute(git, worktree.path, planned))) {
      return changedSinceSelection();
    }
    const partial = reviewedFetches.get(remote);
    if (partial !== undefined) {
      const blocked = reviewedFetchBlock(partial, upstream, source);
      if (blocked !== null) {
        if (
          expected !== undefined &&
          upstream.replace(/^refs\/(?:remotes|heads)\//, "") !== expected.upstream
        ) {
          return {
            kind: "result",
            value: worktreeResult(worktree, {
              branch,
              outcome: "skipped",
              reason: "unsafe_state",
              message: "The branch or upstream changed during the safety check."
            })
          };
        }
        return { kind: "result", value: worktreeResult(worktree, { branch, ...blocked }) };
      }
      upstreamRef = upstream;
    }
  }
  const upstreamNameRaw = await git(
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", upstreamRef],
    worktree.path,
    NO_OPTIONAL_LOCKS
  );
  if (
    !upstreamNameRaw.ok ||
    upstreamNameRaw.value.exitCode !== 0 ||
    upstreamNameRaw.value.stdout.trim() === ""
  ) {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "skipped",
        reason: "no_upstream",
        message: "The branch has no usable upstream."
      })
    };
  }
  const upstream = upstreamNameRaw.value.stdout.trim();
  const upstreamHeadRaw = await checked(
    git,
    ["rev-parse", "--verify", upstreamRef],
    worktree.path
  );
  if (!upstreamHeadRaw.ok || upstreamHeadRaw.value.stdout.trim() === "") {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "skipped",
        reason: "no_upstream",
        message: "The configured upstream could not be resolved."
      })
    };
  }
  const upstreamHead = upstreamHeadRaw.value.stdout.trim();

  const branchRemoteRaw = await git(
    ["config", "--get", `branch.${branch}.remote`],
    worktree.path,
    NO_OPTIONAL_LOCKS
  );
  if (!branchRemoteRaw.ok) {
    return unsafeProbe(worktree, "Git could not inspect the branch remote.");
  }
  const remote = branchRemoteRaw.value.stdout.trim();
  if (branchRemoteRaw.value.exitCode !== 0 || remote === "" || remote === ".") {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "skipped",
        reason: "upstream_not_fetched",
        message: "The upstream is not backed by a fetched remote."
      })
    };
  }

  const remoteResult = fetched.get(remote);
  if (remoteResult?.outcome !== "fetched" && remoteResult?.reason !== "unchanged") {
    const reason =
      remoteResult?.reason === "authentication"
        ? "authentication"
        : remoteResult?.outcome === "failed"
          ? "fetch_failed"
          : "upstream_not_fetched";
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "skipped",
        reason,
        message:
          reason === "authentication"
            ? "The upstream remote needs authentication."
            : reason === "fetch_failed"
              ? "The upstream remote could not be fetched."
              : "The upstream remote was not fetched."
      })
    };
  }

  const ready = { branch, head, upstream, upstreamHead, remote };
  if (
    expected !== undefined &&
    (ready.branch !== expected.branch ||
      ready.head !== expected.head ||
      ready.upstream !== expected.upstream ||
      ready.upstreamHead !== expected.upstreamHead ||
      ready.remote !== expected.remote)
  ) {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "skipped",
        reason: "unsafe_state",
        message: "The branch or upstream changed during the safety check."
      })
    };
  }

  if (head === upstreamHead) {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "up_to_date",
        beforeHead: head,
        afterHead: head
      })
    };
  }

  report("Comparing local and upstream commits…");
  const canFastForward = await git(
    ["merge-base", "--is-ancestor", head, upstreamHead],
    worktree.path,
    NO_OPTIONAL_LOCKS
  );
  if (!canFastForward.ok) {
    return unsafeProbe(worktree, "Git could not prove a fast-forward is safe.");
  }
  if (canFastForward.value.exitCode === 0) {
    if (dirty) {
      return {
        kind: "result",
        value: worktreeResult(worktree, {
          branch,
          outcome: "skipped",
          reason: "dirty",
          message: "The worktree has uncommitted or untracked changes."
        })
      };
    }
    return { kind: "ready", value: ready };
  }
  if (canFastForward.value.exitCode !== 1) {
    return unsafeProbe(worktree, "Git could not compare the local and upstream tips.");
  }

  const upstreamIsAncestor = await git(
    ["merge-base", "--is-ancestor", upstreamHead, head],
    worktree.path,
    NO_OPTIONAL_LOCKS
  );
  if (!upstreamIsAncestor.ok) {
    return unsafeProbe(worktree, "Git could not compare the local and upstream tips.");
  }
  if (upstreamIsAncestor.value.exitCode === 0) {
    return {
      kind: "result",
      value: worktreeResult(worktree, {
        branch,
        outcome: "skipped",
        reason: "ahead",
        message: "The local branch is ahead; there is nothing to fast-forward."
      })
    };
  }
  if (upstreamIsAncestor.value.exitCode !== 1) {
    return unsafeProbe(worktree, "Git could not compare the local and upstream tips.");
  }
  return {
    kind: "result",
    value: worktreeResult(worktree, {
      branch,
      outcome: "skipped",
      reason: "diverged",
      message: "The local branch and upstream have diverged."
    })
  };
}

async function softPullWorktree(
  git: GitExec,
  finishGit: GitExec,
  worktree: BulkSyncRepoInput["worktrees"][number],
  fetched: ReadonlyMap<string, BulkSyncRemoteResult>,
  reviewedFetches: ReadonlyMap<string, ReviewedRemoteFetch>,
  signal: AbortSignal | undefined,
  report: (detail: string) => void,
  planned?: BulkSyncRef
): Promise<BulkSyncWorktreeResult> {
  const cancelled = (): BulkSyncWorktreeResult => worktreeResult(worktree, {
    outcome: "cancelled", reason: "cancelled",
    message: "Cancelled before the fast-forward started."
  });
  if (isAborted(signal)) return cancelled();
  const first = await inspectWorktree(git, worktree, fetched, reviewedFetches, report, undefined, planned);
  if (isAborted(signal)) return cancelled();
  if (first.kind === "result") return first.value;

  // Re-read every fact immediately before mutation. The exact upstream commit
  // is passed to merge, so this never follows a ref that changed after review.
  const second = await inspectWorktree(
    git, worktree, fetched, reviewedFetches,
    (detail) => report(`Rechecking before update: ${detail}`),
    first.value, planned
  );
  if (isAborted(signal)) return cancelled();
  if (second.kind === "result") return second.value;
  report("Fast-forwarding…");
  if (isAborted(signal)) return cancelled();
  // A switch to a sibling tracking the same upstream can pass every upstream
  // check. Read HEAD again after inspecting operation paths and ancestry.
  const checkout = await checked(git, ["rev-parse", ...HEAD_REVISIONS], worktree.path);
  if (isAborted(signal)) return cancelled();
  const [head, ref] = checkout.ok ? checkout.value.stdout.trimEnd().split(/\r?\n/) : [];
  const expectedRef = `refs/heads/${second.value.branch}`;
  let sameBranch = ref === expectedRef;
  // A tag named HEAD can suppress the symbolic name without suppressing the
  // OID. Ask Git for the exact symbolic ref in that case.
  if (ref === undefined && head === second.value.head) {
    const symbolic = await checked(git, ["symbolic-ref", "--quiet", "HEAD"], worktree.path);
    if (isAborted(signal)) return cancelled();
    sameBranch = symbolic.ok && symbolic.value.stdout.trim() === expectedRef;
  }
  if (head !== second.value.head || !sameBranch) {
    return worktreeResult(worktree, {
      branch: second.value.branch,
      outcome: "skipped",
      reason: "unsafe_state",
      message: "The checked-out branch or commit could not be verified before the fast-forward."
    });
  }
  // Checkout can partially write files before it moves HEAD. Preserve bulk
  // pull's non-interruptible mutation semantics: keep this merge and its final
  // verification under the worktree lock, outside cancellation and watchdogs.
  const merge = await finishGit(
    [
      "merge",
      "--ff-only",
      "--progress",
      "--no-edit",
      "--no-overwrite-ignore",
      second.value.upstreamHead
    ],
    worktree.path
  );
  if (!merge.ok || merge.value.exitCode !== 0) {
    return worktreeResult(worktree, {
      branch: second.value.branch,
      outcome: "failed",
      reason: "merge_failed",
      message: "Git refused or could not complete the fast-forward. See Logs for details.",
      beforeHead: second.value.head
    });
  }
  report("Verifying updated commit…");
  const after = await checked(finishGit, ["rev-parse", "--verify", "HEAD"], worktree.path);
  if (!after.ok || after.value.stdout.trim() !== second.value.upstreamHead) {
    return worktreeResult(worktree, {
      branch: second.value.branch,
      outcome: "failed",
      reason: "merge_failed",
      message: "The fast-forward did not finish at the reviewed upstream commit.",
      beforeHead: second.value.head,
      ...(after.ok ? { afterHead: after.value.stdout.trim() } : {})
    });
  }
  return worktreeResult(worktree, {
    branch: second.value.branch,
    outcome: "updated",
    beforeHead: second.value.head,
    afterHead: second.value.upstreamHead
  });
}

// Skips with nothing to pull: a detached HEAD, a branch with no upstream (or
// one deleted on the remote), or a branch only ahead. The worktree row keeps
// its reason, but the repository is not held back by it. Agent worktrees are
// mostly these, so counting them turned whole repositories "partial".
const NOTHING_TO_PULL = new Set<NonNullable<BulkSyncWorktreeResult["reason"]>>([
  "detached_head",
  "no_upstream",
  "ahead"
]);
const nothingToPull = (result: BulkSyncWorktreeResult): boolean =>
  result.outcome === "skipped" &&
  result.reason !== undefined &&
  NOTHING_TO_PULL.has(result.reason);

function repoOutcome(
  mode: BulkSyncMode,
  remotes: BulkSyncRemoteResult[],
  worktrees: BulkSyncWorktreeResult[]
): BulkSyncRepoResult["outcome"] {
  const cancelled =
    remotes.some((result) => result.outcome === "cancelled") ||
    worktrees.some((result) => result.outcome === "cancelled");
  const failed =
    remotes.some((result) => result.outcome === "failed") ||
    worktrees.some((result) => result.outcome === "failed");
  const skipped =
    remotes.some(
      (result) =>
        result.outcome === "skipped" &&
        result.reason !== "unchanged" &&
        result.reason !== "not_targeted"
    ) ||
    worktrees.some(
      (result) => result.outcome === "skipped" && !nothingToPull(result)
    );
  const succeeded =
    mode === "fetch"
      ? remotes.some((result) => result.outcome === "fetched")
      : worktrees.some(
          (result) =>
            result.outcome === "updated" || result.outcome === "up_to_date"
        );
  // Nothing-to-pull worktrees are neutral: they don't make a failed or
  // blocked repository partial, and a repository of only those succeeded.
  const idle =
    mode === "soft-pull" && worktrees.length > 0 && worktrees.every(nothingToPull);
  const partialFetch = remotes.some((result) => result.outcome === "fetched" && (result.heldBackBranches !== undefined || result.reason === "prune_failed"));
  if (succeeded && (partialFetch || cancelled || failed || skipped)) return "partial";
  if (cancelled) return "cancelled";
  if (failed) return "failed";
  if (skipped || partialFetch || !(succeeded || idle)) return "skipped";
  return "success";
}

function cancelledRepo(repo: BulkSyncRepoInput): BulkSyncRepoResult {
  return {
    repoId: repo.id,
    name: repo.name,
    path: repo.path,
    outcome: "cancelled",
    remotes: [],
    worktrees: repo.worktrees.map((worktree) =>
      worktreeResult(worktree, {
        outcome: "cancelled",
        reason: "cancelled",
        message: "Cancelled before this repository completed."
      })
    )
  };
}

type SyncRepoInternalOptions = {
  canonicalKey?: string;
  coordinator?: AutoFetchCoordinator;
  allowRemoteCooldown?: boolean;
  coalescedOutcome?: CoalescedFetchOutcome;
  cooldownRemoteNames?: readonly string[];
};

type SyncRepoOutput = {
  result: BulkSyncRepoResult;
  reviewedFetches: Map<string, ReviewedRemoteFetch>;
  didNetworkFetch: boolean;
};

/** A local fast-forward also changes the upstream of branches tracking
 * that local ref. Include those checkouts even when they were idle. */
async function localRefreshScope(
  git: GitExec, repo: BulkSyncRepoInput, snapshot: BulkSyncSnapshot,
  results: BulkSyncWorktreeResult[]
) {
  const moved = results.filter(row => row.outcome === "updated" ||
    (row.afterHead !== undefined && row.afterHead !== row.beforeHead));
  if (!moved.length || moved.length === repo.worktrees.length) return;
  // The planning snapshot predates all checkout queue waits. Re-read the
  // family once, including newly enabled worktree-specific configuration.
  const live = await readBulkSyncSnapshot(git, repo.path, "dependencies");
  if (!live) return;
  const movedBranches = new Set(moved.map(row => foldRefName(row.branch)));
  const ids = new Set(moved.map(row => row.worktreeId));
  // A loose ref can resolve under another spelling on a folding filesystem.
  // An extra refresh on a case-sensitive store is safe.
  const movedRefs = new Set(moved.map(row => `refs/heads/${row.branch}`));
  const upstreams = new Set([...movedRefs].map(foldRefName));
  const followsMove = (name: string) => name !== "" && upstreams.has(foldRefName(name));
  for (const ref of live.refs.values()) {
    // A symbolic alias of a moved branch may itself be a tracking ref or base.
    if (followsMove(ref.symbolic)) return;
    // A separate commit while waiting for a checkout lock can also move
    // the comparison base or an upstream outside the planned set.
    if (ref.path && !movedRefs.has(ref.name) && snapshot.refs.get(ref.name)?.oid !== ref.oid) return;
  }
  const dependents = await mapLimit(repo.worktrees, BULK_WORKTREE_CONCURRENCY, async w => {
    if (ids.has(w.id)) return false;
    const path = resolve(w.path);
    const ref = live.checkouts.get(path);
    const before = snapshot.checkouts.get(path);
    if (!ref || before?.name !== ref.name || before.upstream !== ref.upstream ||
        live.ambiguousUpstreams?.has(ref.name) || followsMove(ref.upstream)) return true;
    if (path === live.path || !live.checkoutDependent) return false;
    // A conditional include can turn an otherwise unrelated checkout into
    // a local tracker. Read its route only, never scan its working files.
    const raw = await git(["for-each-ref", "--format=%(HEAD)%00%(upstream)", ref.name], w.path, NO_OPTIONAL_LOCKS);
    if (!raw.ok || raw.value.exitCode !== 0 || raw.value.stderr) return true;
    const match = /^\*\0([^\r\n]*)\r?\n$/.exec(raw.value.stdout);
    return !match || followsMove(match[1]!);
  });
  dependents.forEach((include, index) => {
    if (include) ids.add(repo.worktrees[index]!.id);
  });
  return { ids, movedBranches };
}

async function syncRepo(
  exec: GitExec,
  repo: BulkSyncRepoInput,
  options: BulkSyncOptions,
  report: ReportProgress,
  internal?: SyncRepoInternalOptions
): Promise<SyncRepoOutput> {
  const emptyReviewed = new Map<string, ReviewedRemoteFetch>();
  if (isAborted(options.signal)) {
    return { result: cancelledRepo(repo), reviewedFetches: emptyReviewed, didNetworkFetch: false };
  }

  // Fast-path: automatic `fetch` when every eligible remote is cleanly fresh.
  if (internal?.cooldownRemoteNames !== undefined && options.mode === "fetch") {
    const skippedRemotes: BulkSyncRemoteResult[] = internal.cooldownRemoteNames.map((remote) => ({
      remote,
      outcome: "skipped",
      reason: "unchanged",
      message: "Recently fetched."
    }));
    return {
      result: {
        repoId: repo.id,
        name: repo.name,
        path: repo.path,
        outcome: repoOutcome(options.mode, skippedRemotes, []),
        remotes: skippedRemotes,
        worktrees: [],
        refsChanged: false
      },
      reviewedFetches: emptyReviewed,
      didNetworkFetch: false
    };
  }

  // Fast-path: coalesced `fetch` when the leader covered every remote (no `not_targeted`).
  // Failures, held-back case collisions, and prune failures are preserved verbatim.
  const coalesced = internal?.coalescedOutcome;
  if (
    coalesced !== undefined && repo.selection === undefined &&
    options.mode === "fetch" &&
    !coalesced.remotes.some((remote) => remote.reason === "not_targeted")
  ) {
    const mappedRemotes: BulkSyncRemoteResult[] = coalesced.remotes.map((remote) =>
      isCleanRemoteFetch(remote)
        ? {
            remote: remote.remote,
            outcome: "skipped",
            reason: "unchanged",
            message: "Recently fetched."
          }
        : { ...remote }
    );
    return {
      result: {
        repoId: repo.id,
        name: repo.name,
        path: repo.path,
        outcome: repoOutcome(options.mode, mappedRemotes, []),
        remotes: mappedRemotes,
        worktrees: [],
        refsChanged: false
      },
      reviewedFetches: new Map(coalesced.reviewedFetches),
      didNetworkFetch: false
    };
  }

  const git = watchedGit(exec, options.signal);
  const automatic = options.withAutomaticSync !== undefined;
  const fetchScope = options.fetchScope ?? (options.mode === "soft-pull" || automatic ? "targeted" : "full");
  const targeted = fetchScope === "targeted";
  report({ detail: "Reading remote configuration…" });
  let snapshot = targeted || (options.mode === "soft-pull" && repo.worktrees.length > 0)
    ? await readBulkSyncSnapshot(git, repo.path) : null;
  // A bounded request must never degrade to fetching every configured ref.
  if (targeted && repo.selection && snapshot === null) {
    return { result: { repoId: repo.id, name: repo.name, path: repo.path, outcome: "failed",
      remotes: [], worktrees: [], message: "Could not determine which branches to fetch." },
      reviewedFetches: emptyReviewed, didNetworkFetch: false };
  }
  const remotes = snapshot === null ? await configuredRemotes(git, repo.path) : ok(snapshot.remotes);
  if (!remotes.ok) {
    if (isAborted(options.signal)) {
      return { result: cancelledRepo(repo), reviewedFetches: emptyReviewed, didNetworkFetch: false };
    }
    return {
      result: {
        repoId: repo.id,
        name: repo.name,
        path: repo.path,
        outcome: "failed",
        remotes: [],
        worktrees: [],
        message: "Git could not read or fetch the repository's remotes."
      },
      reviewedFetches: emptyReviewed,
      didNetworkFetch: false
    };
  }
  const plannedCheckouts = new Map<string, BulkSyncRef>();
  const selectedPaths = new Set<string>();
  const watchOnlyPaths = new Set<string>();
  let targetedPlans: Map<string, TargetedRemotePlan> | null = null;
  if (targeted && snapshot !== null) {
    const worktreeOverrides = snapshot.checkoutDependent
      ? await readLinkedCheckoutTracking(git, snapshot, repo.selection)
      : undefined;
    const knownAbsentRefs =
      internal?.canonicalKey !== undefined && options.fetchCoordinator !== undefined
        ? options.fetchCoordinator.knownAbsentFor(internal.canonicalKey, snapshot)
        : undefined;
    targetedPlans = planTargetedRemoteRefs(snapshot, {
      ...(repo.selection ? { selection: repo.selection, selectedPaths, watchOnlyPaths } : {}),
      ...(worktreeOverrides === undefined ? {} : { worktreeOverrides }),
      ...(repo.forkSync === undefined ? {} : { forkSync: repo.forkSync }),
      ...(knownAbsentRefs === undefined || knownAbsentRefs.size === 0 ? {} : { knownAbsentRefs }),
      skipGoneUpstreams: automatic
    });
    if (repo.selection) {
      repo.selection.selectedPaths = selectedPaths;
      // Save the pre-network checkout and route. The post-fetch snapshot
      // may already describe a replacement branch using the same upstream.
      for (const path of selectedPaths) {
        const ref = snapshot.checkouts.get(path)!;
        plannedCheckouts.set(path, plannedCheckout(snapshot, ref, worktreeOverrides?.get(path)));
      }
    }
  }

  const reviewedFetches = new Map<string, ReviewedRemoteFetch>();
  const reusedByName = new Map<string, BulkSyncRemoteResult>();
  const remotesToFetch: ConfiguredRemote[] = [];
  const leaderByName =
    coalesced === undefined
      ? null
      : new Map(coalesced.remotes.map((remote) => [remote.remote, remote]));

  for (const remote of remotes.value) {
    const plan = targetedPlans?.get(remote.name);
    if (remote.configError || remote.skipFetchAll || plan?.kind === "skip") {
      remotesToFetch.push(remote);
      continue;
    }

    // 1. Reuse in-flight leader result for this remote when it covers our plan,
    // preserving failures, held-back case collisions, and prune failures verbatim.
    const leaderRemote = leaderByName?.get(remote.name);
    if (leaderRemote !== undefined) {
      const leaderReviewed = coalesced!.reviewedFetches.get(remote.name);
      if (leaderRemote.outcome === "failed" || leaderRemote.outcome === "cancelled") {
        if (leaderReviewed !== undefined) reviewedFetches.set(remote.name, leaderReviewed);
        reusedByName.set(remote.name, { ...leaderRemote });
        continue;
      }
      if (
        leaderRemote.reason !== "not_targeted" &&
        reviewedCoversTargetedPlan(leaderReviewed, plan)
      ) {
        if (leaderReviewed !== undefined) reviewedFetches.set(remote.name, leaderReviewed);
        reusedByName.set(
          remote.name,
          isCleanRemoteFetch(leaderRemote)
            ? {
                remote: remote.name,
                outcome: "skipped",
                reason: "unchanged",
                message: "Recently fetched."
              }
            : { ...leaderRemote }
        );
        continue;
      }
    }

    // 2. Per-remote cooldown for automatic / duplicate-in-run entries: only
    // bypass network fetch for remotes that completed cleanly and cover `plan`.
    if (
      internal?.allowRemoteCooldown === true &&
      internal.canonicalKey !== undefined &&
      internal.coordinator !== undefined
    ) {
      const fresh = internal.coordinator.freshRemote(internal.canonicalKey, remote.name, plan);
      if (fresh.fresh) {
        if (fresh.reviewed !== undefined) reviewedFetches.set(remote.name, fresh.reviewed);
        reusedByName.set(remote.name, {
          remote: remote.name,
          outcome: "skipped",
          reason: "unchanged",
          message: "Recently fetched."
        });
        continue;
      }
    }

    remotesToFetch.push(remote);
  }

  const didNetworkFetch = remotesToFetch.some(
    (remote) =>
      !remote.skipFetchAll &&
      !remote.configError &&
      targetedPlans?.get(remote.name)?.kind !== "skip"
  );
  const hasOrdinaryFetch = remotesToFetch.some(
    (remote) =>
      !remote.skipFetchAll &&
      !remote.configError &&
      targetedPlans?.get(remote.name)?.kind !== "targeted" &&
      targetedPlans?.get(remote.name)?.kind !== "skip"
  );
  const beforeFetch = automatic && options.mode === "fetch" && hasOrdinaryFetch
    ? await readFetchRefs(git, repo.path) : null;

  const networkFetched =
    remotesToFetch.length === 0
      ? []
      : await fetchConfiguredRemotes(
          git,
          repo,
          remotesToFetch,
          options.signal,
          report,
          snapshot,
          targetedPlans,
          reviewedFetches,
          automatic ? options.lastScheduledMaintenance : undefined,
          internal?.canonicalKey !== undefined && options.fetchCoordinator !== undefined
            ? (remote, missing, retained) =>
                options.fetchCoordinator!.recordAbsent(
                  internal.canonicalKey!,
                  remote.name,
                  remote.fetchUrl,
                  missing, retained
                )
            : undefined
        );
  const networkByName = new Map(networkFetched.map((result) => [result.remote, result]));
  const fetched: BulkSyncRemoteResult[] = [];
  for (const remote of remotes.value) {
    const reused = reusedByName.get(remote.name);
    if (reused !== undefined) {
      report({ remoteResult: reused });
      fetched.push(reused);
    } else {
      const result = networkByName.get(remote.name);
      if (result !== undefined) fetched.push(result);
    }
  }
  let worktrees: BulkSyncWorktreeResult[] = [];
  let refsChanged: boolean | undefined;
  const anyFetched = fetched.some((remote) => remote.outcome === "fetched");
  if (beforeFetch !== null && anyFetched) {
    const afterFetch = await readFetchRefs(git, repo.path);
    if (afterFetch !== null) refsChanged = beforeFetch !== afterFetch;
  } else if ((automatic || repo.selection) && options.mode === "fetch" && snapshot !== null && anyFetched) {
    // Manual Fetch recent has the same preflight snapshot as the timer.
    // Confirm changes before scheduling status/index work for every checkout.
    const afterRefs = await readBulkSyncRefs(git, repo.path);
    if (afterRefs !== null) refsChanged = bulkSyncRefsChanged(snapshot.refs, afterRefs.refs);
  }
  if (options.mode === "soft-pull") {
    // Fetch may have added, deleted or rewritten upstream tips. Read them in
    // one batch again before selecting checkouts that actually need a pull.
    if (snapshot !== null && anyFetched) {
      const refs = await readBulkSyncRefs(git, repo.path);
      refsChanged = refs === null ? undefined : bulkSyncRefsChanged(snapshot.refs, refs.refs);
      snapshot = refs === null ? null : { ...snapshot, ...refs };
    }
    const fetchedByName = new Map(
      fetched.map((result) => [result.remote, result])
    );
    const runWorktree: LockRunner =
      options.runWorktree ?? ((_id, operation) => operation());
    // Serialize fork-sync pushes per repository so concurrent worktrees never
    // race on remote-tracking ref updates inside `.git/packed-refs`.
    let pushTail: Promise<void> = Promise.resolve();
    const runRepoPush = async <T>(operation: () => Promise<T>): Promise<T> => {
      const wait = pushTail;
      let release!: () => void;
      pushTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await wait;
      try {
        return await operation();
      } finally {
        release();
      }
    };
    const maySyncFork = repoMaySyncFork(snapshot, repo.forkSync);
    const selected = repo.selection && targeted
      ? repo.worktrees.filter(w => selectedPaths.has(resolve(w.path))) : repo.worktrees;
    worktrees = await mapLimit(selected, BULK_WORKTREE_CONCURRENCY, async (worktree) => {
      if (isAborted(options.signal)) {
        return worktreeResult(worktree, {
          outcome: "cancelled",
          reason: "cancelled",
          message: "Cancelled before this worktree was checked."
        });
      }
      const reportWorktree = (detail: string): void => report({
        detail: `${worktree.branch || "(detached)"}: ${detail}`,
        worktreePath: worktree.path
      });
      reportWorktree("Waiting for another worktree operation…");
      const result = await runWorktree(worktree.id, async () => {
        if (isAborted(options.signal)) return worktreeResult(worktree, {
          outcome: "cancelled", reason: "cancelled", message: "Cancelled before this worktree was checked."
        });
        const path = resolve(worktree.path);
        const planned = plannedCheckouts.get(path);
        const allowFork = maySyncFork && !watchOnlyPaths.has(path);
        const checkFork =
          allowFork &&
          repo.forkSync !== undefined &&
          worktreeMayHaveForkSource(snapshot, worktree.path, repo.forkSync);
        const inspectIdle = () =>
          (automatic ? inspectScheduledWorktree : inspectReadOnlyWorktree)(git, snapshot, worktree.path, fetchedByName, reviewedFetches);
        if (!checkFork) {
          const readOnly = await inspectIdle();
          if (readOnly !== null && !isAborted(options.signal)) return worktreeResult(worktree, readOnly);
        }
        if (allowFork && repo.forkSync !== undefined) {
          const forked = await tryBulkForkSync(
            git,
            exec,
            worktree,
            repo.forkSync,
            fetchedByName,
            reviewedFetches,
            options.signal,
            reportWorktree,
            runRepoPush,
            automatic,
            planned,
            snapshot
          );
          if (forked !== null) return forked;
          if (automatic && checkFork && !isAborted(options.signal)) {
            const readOnly = await inspectIdle();
            if (readOnly !== null && !isAborted(options.signal)) return worktreeResult(worktree, readOnly);
          }
        }
        return softPullWorktree(git, exec, worktree, fetchedByName, reviewedFetches, options.signal, reportWorktree, planned);
      });
      report({ worktreeResult: result });
      return result;
    });
    if (
      worktrees.some(
        (worktree) =>
          worktree.forkPushes?.some((push) => push.outcome === "pushed") === true
      )
    ) {
      refsChanged = true;
    }
    if (repo.selection && !repo.selection.allWorktrees && snapshot && refsChanged === false) {
      const scope = await localRefreshScope(git, repo, snapshot, worktrees);
      if (scope) repo.selection.localRefresh = scope;
      else delete repo.selection.localRefresh;
    }
  }
  return {
    result: {
      repoId: repo.id,
      name: repo.name,
      path: repo.path,
      outcome: repoOutcome(options.mode, fetched, worktrees),
      remotes: fetched,
      worktrees,
      ...(refsChanged === undefined ? {} : { refsChanged })
    },
    reviewedFetches,
    didNetworkFetch
  };
}

function countResults(results: BulkSyncRepoResult[]): BulkSyncCounts {
  const counts: BulkSyncCounts = {
    repos: { success: 0, partial: 0, skipped: 0, failed: 0, cancelled: 0 },
    remotes: { fetched: 0, skipped: 0, failed: 0, cancelled: 0 },
    worktrees: {
      updated: 0,
      upToDate: 0,
      nothingToPull: 0,
      skipped: 0,
      failed: 0,
      cancelled: 0
    }
  };
  for (const repo of results) {
    counts.repos[repo.outcome] += 1;
    for (const remote of repo.remotes) counts.remotes[remote.outcome] += 1;
    for (const worktree of repo.worktrees) {
      if (worktree.outcome === "up_to_date") counts.worktrees.upToDate += 1;
      else if (nothingToPull(worktree)) counts.worktrees.nothingToPull += 1;
      else counts.worktrees[worktree.outcome] += 1;
    }
  }
  return counts;
}

/**
 * The order repositories start in. A pull starts the repositories whose stored
 * state already shows a pending fast-forward first, so the commits the sidebar
 * is advertising land before an unrelated fetch sweep; everything else keeps
 * its input order. A fetch has nothing known to gain and runs in input order.
 */
export function bulkSyncStartOrder(
  repos: readonly BulkSyncRepoInput[],
  mode: BulkSyncMode
): number[] {
  const order = repos.map((_, index) => index);
  if (mode === "fetch") return order;
  return [
    ...order.filter((index) => repos[index]!.pullPending === true),
    ...order.filter((index) => repos[index]!.pullPending !== true)
  ];
}

/**
 * Run a bounded profile-wide sync. Repositories are the concurrency unit, so
 * worktrees sharing refs fetch once and are inspected serially under one repo
 * lock. Repositories start in `bulkSyncStartOrder`; results stay in input
 * order even though progress arrives by completion.
 */
export async function bulkSyncRepositories(
  git: GitExec,
  repos: BulkSyncRepoInput[],
  options: BulkSyncOptions
): Promise<BulkSyncSummary> {
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const totalRepos = repos.length;
  const results: Array<BulkSyncRepoResult | undefined> = new Array(totalRepos);
  const startOrder = bulkSyncStartOrder(repos, options.mode);
  const automatic = options.withAutomaticSync !== undefined;
  const coordinator =
    options.fetchCoordinator ??
    new AutoFetchCoordinator({ cooldownMs: Number.POSITIVE_INFINITY });
  const canonicalKeys = repos.map((repo) => resolveCanonicalRepoKey(repo.path));
  const seenCanonicalInRun = new Set<string>();
  let nextStart = 0;
  let completedRepos = 0;
  const runRepository: LockRunner =
    options.runRepository ?? ((_id, operation) => operation());
  options.onProgress?.({
    operationId: options.operationId,
    mode: options.mode,
    phase: "starting",
    totalRepos,
    completedRepos
  });

  const complete = async (
    index: number,
    result: BulkSyncRepoResult,
    meta?: { coalesced?: boolean; canonicalKey?: string }
  ): Promise<void> => {
    results[index] = result;
    completedRepos += 1;
    options.onProgress?.({
      operationId: options.operationId,
      mode: options.mode,
      phase: "repo_completed",
      totalRepos,
      completedRepos,
      repoId: result.repoId,
      repoName: result.name,
      result
    });
    try {
      await options.onRepoCompleted?.(repos[index]!, result, meta);
    } catch {
      // Refresh/index maintenance is best-effort after Git has completed. It
      // must not erase this repository's result or stop unrelated workers.
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      if (isAborted(options.signal)) return;
      if (nextStart >= startOrder.length) return;
      const index = startOrder[nextStart]!;
      nextStart += 1;
      const repo = repos[index]!;
      const canonicalKey = canonicalKeys[index]!;
      const duplicateInRun = seenCanonicalInRun.has(canonicalKey);
      seenCanonicalInRun.add(canonicalKey);
      options.onProgress?.({
        operationId: options.operationId,
        mode: options.mode,
        phase: "repo_started",
        totalRepos,
        completedRepos,
        repoId: repo.id,
        repoName: repo.name
      });
      const run = async (pause?: AutomaticSyncPause): Promise<void> => {
        if (pause !== undefined) {
          return complete(index, {
            repoId: repo.id,
            name: repo.name,
            path: repo.path,
            outcome: "skipped",
            remotes: [],
            worktrees: [],
            automaticSyncPause: pause,
            message:
              pause.source === "manual"
                ? "Scheduled fetch and pull are paused."
                : "Scheduled fetch and pull are paused because Git used too much CPU."
          });
        }
        let result: BulkSyncRepoResult;
        let coalesced = false;
        try {
          const report: ReportProgress = (update) => options.onProgress?.({
            operationId: options.operationId,
            mode: options.mode,
            phase: "repo_progress",
            totalRepos,
            completedRepos,
            repoId: repo.id,
            repoName: repo.name,
            totalWorktrees: repo.worktrees.length,
            ...update
          });
          report({ detail: "Waiting for another repository operation…" });
          options.onRepoSyncStart?.(repo);
          const allowCooldown = automatic || duplicateInRun;
          const admission = await coordinator.acquireFetch(canonicalKey, {
            automatic: allowCooldown,
            fastPathCooldown: options.mode === "fetch" && !repo.selection,
            ...(options.signal === undefined ? {} : { signal: options.signal })
          });
          if (admission.kind === "coalesced") {
            if (admission.outcome.cancelled || isAborted(options.signal)) {
              coalesced = true;
              result = cancelledRepo(repo);
            } else {
              const output = await coordinator.runExclusive(canonicalKey, () =>
                runRepository(repo.id, () =>
                  syncRepo(git, repo, options, report, {
                    canonicalKey,
                    coordinator,
                    allowRemoteCooldown: allowCooldown,
                    coalescedOutcome: admission.outcome
                  })
                )
              );
              result = output.result;
              coalesced = !output.didNetworkFetch;
              const fetchedChanges =
                result.remotes.some((remote) => remote.outcome === "fetched") &&
                result.refsChanged !== false;
              const cancelled = result.outcome === "cancelled" || isAborted(options.signal);
              if (fetchedChanges) coordinator.bumpRefGeneration(canonicalKey);
              if (output.didNetworkFetch && !cancelled) {
                coordinator.recordCompleted(canonicalKey, result.remotes, {
                  reviewedFetches: output.reviewedFetches,
                  full: !automatic && options.mode === "fetch"
                });
              }
            }
          } else if (admission.kind === "cooldown") {
            coalesced = true;
            const output = await coordinator.runExclusive(canonicalKey, () =>
              runRepository(repo.id, () =>
                syncRepo(git, repo, options, report, {
                  canonicalKey,
                  coordinator,
                  allowRemoteCooldown: true,
                  cooldownRemoteNames: admission.remoteNames
                })
              )
            );
            result = output.result;
          } else {
            let outcome: CoalescedFetchOutcome = {
              succeeded: false,
              cancelled: false,
              remotes: [],
              reviewedFetches: new Map()
            };
            try {
              const output = await coordinator.runExclusive(canonicalKey, () =>
                runRepository(repo.id, () =>
                  syncRepo(git, repo, options, report, {
                    canonicalKey,
                    coordinator,
                    allowRemoteCooldown: allowCooldown
                  })
                )
              );
              result = output.result;
              coalesced = !output.didNetworkFetch;
              const fetchedAny = result.remotes.some((remote) => remote.outcome === "fetched");
              const fetchedChanges = fetchedAny && result.refsChanged !== false;
              const anyClean = result.remotes.some(isCleanRemoteFetch);
              const cancelled = result.outcome === "cancelled" || isAborted(options.signal);
              if (fetchedChanges) {
                // Bump BEFORE releasing `admission.finish` so coalesced siblings
                // observe the new ref generation immediately upon waking.
                coordinator.bumpRefGeneration(canonicalKey);
              }
              outcome = {
                succeeded: anyClean && !cancelled,
                cancelled,
                remotes: result.remotes,
                reviewedFetches: output.reviewedFetches
              };
              if (!cancelled && output.didNetworkFetch) {
                coordinator.recordCompleted(canonicalKey, result.remotes, {
                  reviewedFetches: output.reviewedFetches,
                  full: !automatic && options.mode === "fetch",
                  clearKnownAbsent: !automatic && options.mode === "fetch"
                });
              }
            } finally {
              admission.finish(outcome);
            }
          }
        } catch {
          result = {
            repoId: repo.id,
            name: repo.name,
            path: repo.path,
            outcome: "failed",
            remotes: [],
            worktrees: [],
            message: "An unexpected synchronization failure occurred. See Logs for details."
          };
        }
        await complete(index, result, { coalesced, canonicalKey });
      };
      if (options.withAutomaticSync === undefined) await run();
      else await options.withAutomaticSync(repo, run);
    }
  };

  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? BULK_SYNC_CONCURRENCY, totalRepos || 1)
  );
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  for (let index = 0; index < repos.length; index += 1) {
    if (results[index] !== undefined) continue;
    await complete(index, cancelledRepo(repos[index]!));
  }
  const ordered = results as BulkSyncRepoResult[];
  return {
    operationId: options.operationId,
    mode: options.mode,
    cancelled: isAborted(options.signal),
    startedAt,
    finishedAt: now().toISOString(),
    counts: countResults(ordered),
    results: ordered
  };
}

export type ButtonFetch = {
  /** Some refs changed, but a header Fetch must still report the failed remote. */
  failure?: PwrGitError;
  failedRemotes: string[];
  unavailable: string[];
  remotes: string[];
  selected: BulkSyncRepoInput["worktrees"];
  pullTracked: (exec: GitExec, lock: LockRunner) => Promise<BulkSyncWorktreeResult[]>;
};

/** Already under the button's repository lock. Use the same reviewed batch as
 * scheduled sync, but let the focused checkout keep its own stash/recovery
 * semantics. Other checkouts only move on an explicit tracking preference. */
export async function fetchButtonBranches(
  git: GitExec,
  repo: BulkSyncRepoInput,
  signal: AbortSignal,
  required?: PullTracking
): Promise<Result<ButtonFetch>> {
  const stopped = () => {
    const reason = signal.reason;
    return err<PwrGitError>(reason?.code === "pull_stalled" || reason?.code === "pull_timed_out"
      ? reason : { kind: "remote", code: "canceled", message: "Stopped at your request." });
  };
  const selection = repo.selection!;
  const snapshot = await readBulkSyncSnapshot(git, repo.path);
  const failed = (message: string) => err<PwrGitError>({ kind: "remote", code: "fetch_failed", message });
  if (signal.aborted) return stopped();
  if (!snapshot) return failed("Cannot determine which branches to fetch.");
  // skipFetchAll governs collective refreshes, not an explicit Pull of
  // the current upstream.
  if (required) {
    const remote = snapshot.remotes.find(row => row.name === required.remote);
    if (remote) remote.skipFetchAll = false;
  }
  const overrides = await readLinkedCheckoutTracking(git, snapshot, selection);
  if (signal.aborted) return stopped();
  const paths = new Set<string>();
  // The active branch can be unborn or have no local tracking ref yet.
  const plans = planTargetedRemoteRefs(snapshot, {
    selection, ...(required ? { required } : {}), selectedPaths: paths, worktreeOverrides: overrides
  });
  if (required) {
    const plan = plans.get(required.remote);
    if (plan?.kind !== "targeted" || !plan.refs.some(ref =>
      ref.source === required.source && ref.destination === required.destination)) {
      return failed("The current upstream mapping is missing or ambiguous.");
    }
  }
  const reviewed = new Map<string, ReviewedRemoteFetch>();
  let requiredAbsent = false;
  const results = await fetchConfiguredRemotes(git, repo, snapshot.remotes, signal, () => {},
    snapshot, plans, reviewed, undefined, (remote, missing) => {
      requiredAbsent ||= remote.name === required?.remote &&
        missing.some(ref => ref.destination === required.destination);
    });
  if (signal.aborted) return stopped();
  // Set only after `ls-remote` answered without the branch, never by a failure.
  // Before the failures: fetching the batch's other branches can still fail,
  // as `topic/part` does beside the ref of a deleted `topic`.
  if (required && (requiredAbsent || reviewed.get(required.remote)?.absentRefs?.has(required.destination))) {
    return pullUpstreamGone(required);
  }
  const failures = results.filter(row => row.outcome === "failed");
  const failedRow = required ? failures.find(row => row.remote === required.remote) : failures[0];
  const failure: PwrGitError | undefined = failedRow && {
    kind: "remote", code: failedRow.reason === "authentication" ? "authentication_required" : "fetch_failed",
    message: failedRow.message ?? "Could not fetch selected branches."
  };
  if (failure && (required || !results.some(row => row.outcome === "fetched"))) return err(failure);
  if (required && reviewed.get(required.remote)?.fetchedRefs.get(required.destination) !== required.source) {
    return failed("The current upstream was missing or could not be fetched safely.");
  }
  const remotes = results.filter(row => row.outcome === "fetched").map(row => row.remote);
  if (!remotes.length) return failed("No selected branch could be fetched. Check branch tracking or use Fetch all.");
  const selected = repo.worktrees.filter(w => paths.has(resolve(w.path)));
  const byName = new Map(results.map(row => [row.remote, row]));
  const tracked = new Set(selection.tracked.map(row => `${row.remote}\0refs/heads/${row.branch}`));
  const unavailable = new Set(tracked);
  for (const [remote, review] of reviewed) {
    for (const source of review.fetchedRefs.values()) unavailable.delete(`${remote}\0${source}`);
  }
  const pullTracked: ButtonFetch["pullTracked"] = async (exec, lock) => {
    const updates: BulkSyncWorktreeResult[] = [];
    for (const w of selected) {
      if (signal.aborted) break;
      const path = resolve(w.path);
      if (path === selection.focusedPath) continue;
      const ref = snapshot.checkouts.get(path);
      const route = overrides.get(path) ?? ref;
      if (!ref || !route || !tracked.has(`${route.remote}\0${route.remoteRef}`)) continue;
      const review = reviewed.get(route.remote);
      if (!review || review.fetchedRefs.get(route.upstream) !== route.remoteRef) continue;
      const fetched = byName.get(route.remote);
      if (fetched?.outcome !== "fetched") continue;
      // Limit both inspections to this exact verified route even if another
      // process reconfigures the checkout to a different fetched branch.
      const only = { ...review, fetchedRefs: new Map([[route.upstream, route.remoteRef]]) };
      updates.push(await lock(w.id, () => softPullWorktree(
        watchedGit(exec, signal), exec, w, new Map([[route.remote, fetched]]),
        new Map([[route.remote, only]]), signal, () => {}, plannedCheckout(snapshot, ref, route)
      )));
    }
    return updates;
  };
  return ok({ remotes, failedRemotes: failures.map(row => row.remote), selected, pullTracked, ...(failure ? { failure } : {}),
    unavailable: [...unavailable].map(key => key.replace("\0refs/heads/", "/")) });
}

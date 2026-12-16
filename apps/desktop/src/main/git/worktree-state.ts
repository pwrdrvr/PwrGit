import { resolve } from "node:path";
import {
  RECENT_MS,
  type WorktreeForkSource,
  type WorktreeState
} from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import { limitConcurrency, mapLimit } from "../util/map-limit";
import {
  NO_OPTIONAL_LOCKS,
  requireExit0,
  type GitExec,
  type GitExecOptions
} from "./dugite";
import { checkoutExists } from "./worktree-liveness";
import { checkoutCommonGitDir, nestedWorktreePathspec } from "@pwrgit/mcp-server/nested-worktrees";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { defaultComparisonApplies, readDefaultComparisons, type DefaultComparisons } from "./worktree-default-comparison";
import {
  AuthoredFactCache,
  checkoutPresent,
  createAuthoredSweepContext,
  readColdAuthoredTips,
  stillColdAuthoredTip
} from "./worktree-authored-sweep";

/** A probe found `branch`'s configured upstream deleted. */
export type UpstreamGoneChange = {
  worktreeId: string;
  repoId: string;
  branch: string;
  /** The last snapshot did not say gone: this probe saw it happen. */
  firstSeen: boolean;
};

export type ParsedStatus = {
  head: string;
  branch: string;
  hasUpstream: boolean;
  ahead: number;
  behind: number;
  dirty: number;
  /** An upstream is configured but its ref is gone (see below). */
  upstreamGone: boolean;
};

/**
 * Parse `git status --porcelain=v2 --branch`. Header lines start with `#`;
 * every non-header line is a changed/renamed/unmerged/untracked entry.
 *
 * A configured upstream whose remote branch was pruned still prints
 * `# branch.upstream`, but Git omits `# branch.ab` because there is nothing
 * to count against. Reading that as 0/0 reported a finished branch as "up to
 * date"; `upstreamGone` says what actually happened.
 */
export function parseStatus(stdout: string): ParsedStatus {
  let head = "";
  let branch = "";
  let hasUpstream = false;
  let ahead = 0;
  let behind = 0;
  let dirty = 0;
  let sawCounts = false;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("# branch.oid ")) head = line.slice(13).trim();
    else if (line.startsWith("# branch.head ")) branch = line.slice(14).trim();
    else if (line.startsWith("# branch.upstream ")) hasUpstream = true;
    else if (line.startsWith("# branch.ab ")) {
      sawCounts = true;
      const m = /\+(-?\d+)\s+-(-?\d+)/.exec(line);
      if (m !== null) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.length > 0 && !line.startsWith("#")) {
      dirty += 1;
    }
  }

  return {
    head,
    branch,
    hasUpstream,
    ahead,
    behind,
    dirty,
    upstreamGone: hasUpstream && !sawCounts
  };
}

type WorktreeRow = {
  id: string;
  branch: string;
  path: string;
  repo_id: string;
  repo_path: string;
  missing: number;
  is_primary: number;
};
type StateRow = {
  worktree_id: string;
  /** Joined from `worktrees.missing`, the one home of that flag. */
  missing: number;
  branch: string;
  head: string;
  has_upstream: number;
  ahead: number;
  behind: number;
  dirty: number;
  behind_default: number;
  default_branch: string;
  merged_into_default: number;
  diverged_from_default: number;
  is_default_branch: number;
  last_activity_at: string | null;
  last_authored_at: string | null;
  updated_at: string;
  upstream_gone: number;
  source_remote: string | null;
  source_label: string | null;
  source_parent: string | null;
  source_ahead: number | null;
  source_behind: number | null;
};
type ResolvedDefaultBranch = { ref: string; name: string };
type CachedDefaultBranch = {
  value: ResolvedDefaultBranch;
  /** Exact ref used to avoid Git's shorthand revision DWIM during validation. */
  verifyRef: string;
  /** True when the cached branch had no commits yet (unborn HEAD). */
  unborn?: boolean;
};
type DefaultObservation = {
  value: ResolvedDefaultBranch;
  oid: string | null;
};
type DefaultBatchRequest = {
  branches: string[];
  pending?: Promise<DefaultComparisons | null>;
};

function rowToState(r: StateRow): WorktreeState {
  // A gone checkout has nothing dirty, ahead, behind or merged: the stored
  // counts are what was true before it went, and reading them as live is the
  // stale badge the flag exists to retire. Zero them at read time — the row
  // itself is kept, so a remounted volume resumes from a real snapshot — in
  // the same way `RepoIndexer` zeroes the sidebar's `Worktree` projection.
  const missing = r.missing === 1;
  const s: WorktreeState = {
    worktreeId: r.worktree_id,
    branch: r.branch,
    head: r.head,
    hasUpstream: r.has_upstream === 1,
    ahead: missing ? 0 : r.ahead,
    behind: missing ? 0 : r.behind,
    dirty: missing ? 0 : r.dirty,
    behindDefault: missing ? 0 : r.behind_default,
    defaultBranch: r.default_branch,
    mergedIntoDefault: !missing && r.merged_into_default === 1,
    divergedFromDefault: !missing && r.diverged_from_default === 1,
    isDefaultBranch: r.is_default_branch === 1,
    updatedAt: r.updated_at
  };
  if (r.last_activity_at !== null) s.lastActivityAt = r.last_activity_at;
  if (!missing && r.last_authored_at !== null) s.lastAuthoredAt = r.last_authored_at;
  if (missing) s.missing = true;
  if (!missing && r.upstream_gone === 1) s.upstreamGone = true;
  const source = missing ? undefined : forkSourceFromRow(r);
  if (source !== undefined) s.source = source;
  return s;
}

/** The stored fork-source columns (0038), or undefined when there is none. */
export function forkSourceFromRow(r: {
  source_remote: string | null;
  source_label: string | null;
  source_parent: string | null;
  source_ahead: number | null;
  source_behind: number | null;
}): WorktreeForkSource | undefined {
  if (r.source_remote === null || r.source_label === null) return undefined;
  const source: WorktreeForkSource = {
    remote: r.source_remote,
    label: r.source_label,
    ahead: r.source_ahead ?? 0,
    behind: r.source_behind ?? 0
  };
  if (r.source_parent !== null) source.parent = r.source_parent;
  return source;
}

/**
 * Answers the branch's counterpart on the fork's source for one checkout, or
 * null when there is none. Injected so this service needs no forge identity
 * of its own (`fork-source-probe.ts`).
 */
export type ForkSourceProbe = (
  repoId: string,
  repoPath: string,
  worktreePath: string,
  /** Use the state service's shared subprocess ceiling when supplied. */
  git?: GitExec
) => Promise<WorktreeForkSource | null>;

/** Did anything a surface draws move between two snapshots? */
export function stateChanged(a: WorktreeState, b: WorktreeState): boolean {
  return (
    a.hasUpstream !== b.hasUpstream ||
    a.dirty !== b.dirty ||
    a.upstreamGone !== b.upstreamGone ||
    // The fork source moves on its own — an agent fetching `upstream` changes
    // nothing else here — so it has to count as a move by itself.
    a.source?.remote !== b.source?.remote ||
    a.source?.label !== b.source?.label ||
    a.source?.parent !== b.source?.parent ||
    a.source?.ahead !== b.source?.ahead ||
    a.source?.behind !== b.source?.behind ||
    a.ahead !== b.ahead ||
    a.behind !== b.behind ||
    a.head !== b.head ||
    a.branch !== b.branch ||
    a.behindDefault !== b.behindDefault ||
    a.defaultBranch !== b.defaultBranch ||
    a.mergedIntoDefault !== b.mergedIntoDefault ||
    a.divergedFromDefault !== b.divergedFromDefault ||
    a.isDefaultBranch !== b.isDefaultBranch ||
    a.lastActivityAt !== b.lastActivityAt ||
    a.lastAuthoredAt !== b.lastAuthoredAt ||
    a.missing !== b.missing
  );
}

/**
 * Computes and caches per-worktree state. `getState` never blocks on git; it
 * returns the cached snapshot and the caller schedules a background refresh.
 * GitExec is injected (tests drive it against system git).
 */
export class WorktreeStateService {
  /** Per-repo default branch (ref + name), cached while its ref resolves. */
  private readonly defaultBranch = new Map<string, CachedDefaultBranch>();
  private readonly pendingDefaultBranches = new Map<string, Promise<DefaultObservation>>();

  /** Probes currently running git for a worktree (removal drains these). */
  private readonly inFlight = new Map<string, Set<Promise<unknown>>>();

  /** One queued/running state probe per worktree; overlapping polls share it. */
  private readonly pendingComputes = new Map<
    string,
    Promise<WorktreeState | null>
  >();

  /** Worktrees whose removal is underway; counted so overlapping batches nest. */
  private readonly removalLocks = new Map<string, number>();
  /** Wall execution time inside the concurrency permit, keyed by call options. */
  private readonly callDurations = new WeakMap<GitExecOptions, number>();
  /** Verified unchanged-fact cache for authored commit timestamps and raw user.email. */
  private readonly authoredFacts = new AuthoredFactCache();
  private readonly git: GitExec;

  constructor(
    private readonly db: DB,
    git: GitExec,
    private readonly operations = new WorktreeOperationQueue()
  ) {
    // Measure actual Git execution time inside the concurrency slot so queue
    // wait behind other worktrees does not inflate status duration readings.
    const timedGit: GitExec = async (args, cwd, options) => {
      const startedAt = performance.now();
      const result = await git(args, cwd, options);
      if (options !== undefined) {
        this.callDurations.set(options, performance.now() - startedAt);
      }
      return result;
    };
    // Independent reads overlap without multiplying refreshMany's eight slots
    // into eight subprocesses per worktree.
    this.git = limitConcurrency(timedGit, 8);
  }

  private repoPathMissing: ((repoId: string) => void) | null = null;
  private worktreePathMissing:
    | ((worktreeId: string, repoId: string) => void)
    | null = null;
  private upstreamGone: ((change: UpstreamGoneChange) => void) | null = null;
  private forkSource: ForkSourceProbe | null = null;
  private statusDurationListener:
    | ((worktreeId: string, durationMs: number, failed: boolean) => void)
    | null = null;

  /**
   * Observe the wall time of each `git status` probe without extra Git spawns.
   * `failed` marks a probe that did not exit 0: its time still counts, but a
   * fast failure says nothing about what a real read of the checkout costs.
   */
  onStatusDuration(
    listener: (worktreeId: string, durationMs: number, failed: boolean) => void
  ): void {
    this.statusDurationListener = listener;
  }

  /** Count each branch against its fork's source as part of every probe. */
  setForkSourceProbe(probe: ForkSourceProbe): void {
    this.forkSource = probe;
  }

  /**
   * Hear about a probe that finds a repository's OWN checkout gone — the
   * primary, not a linked worktree. A linked worktree's row is the thing to
   * flag; a missing primary usually means the whole repository was deleted
   * or moved, and only a profile rescan can drop its row (see index.ts).
   */
  onRepoPathMissing(listener: (repoId: string) => void): void {
    this.repoPathMissing = listener;
  }

  /**
   * Hear about a probe that finds a LINKED worktree's checkout gone. The
   * row is flagged either way; the listener is how a repo re-index hears
   * that git's record may now be one to drop (vanished-worktrees.ts).
   */
  onWorktreePathMissing(
    listener: (worktreeId: string, repoId: string) => void
  ): void {
    this.worktreePathMissing = listener;
  }

  /**
   * Hear about every probe that finds a branch's upstream gone. `fetch
   * --prune` deletes the ref the moment the remote branch goes, but the
   * branch's change request is cached on its own, longer TTL — so for up to
   * that window the row read "gone" beside an open-looking PR that had in fact
   * merged. The listener is how the PR cache hears that its answer is now in
   * doubt (index.ts). Called on every such probe, not just the first:
   * `firstSeen` tells the transition apart from a branch that stays gone.
   */
  onUpstreamGone(listener: (change: UpstreamGoneChange) => void): void {
    this.upstreamGone = listener;
  }

  getCached(worktreeId: string): WorktreeState | null {
    const row = this.db
      .prepare(
        `SELECT s.*, w.missing AS missing
         FROM worktree_state s JOIN worktrees w ON w.id = s.worktree_id
         WHERE s.worktree_id = ?`
      )
      .get(worktreeId) as StateRow | undefined;
    return row === undefined ? null : rowToState(row);
  }

  private worktreeRow(worktreeId: string): WorktreeRow | null {
    const row = this.db
      .prepare(
        `SELECT w.id, w.branch, w.path, w.repo_id, w.missing, w.is_primary,
                r.path AS repo_path
         FROM worktrees w JOIN repos r ON r.id = w.repo_id
         WHERE w.id = ?`
      )
      .get(worktreeId) as WorktreeRow | undefined;
    return row ?? null;
  }

  /**
   * The probe found no checkout behind the row. Flag it; `rowToState` reads
   * the counts as zero while the flag is set, and the stored snapshot is kept
   * so a remounted volume resumes from it. The row itself is not dropped
   * here: a linked worktree's listener re-indexes the repo, which drops it
   * unless the folder may come back (vanished-worktrees.ts), and the next
   * successful probe clears the flag. A row that never had a snapshot gets a
   * blank one — the refresher announces a flip by comparing snapshots, and
   * null-to-null is not a change it can see.
   */
  private markMissing(wt: WorktreeRow): WorktreeState | null {
    // A background rescan may already have pruned this row while Git ran.
    if (this.worktreeRow(wt.id) === null) return null;
    if (wt.is_primary === 1) this.repoPathMissing?.(wt.repo_id);
    else this.worktreePathMissing?.(wt.id, wt.repo_id);
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE worktrees SET missing = 1 WHERE id = ?")
        .run(wt.id);
      if (this.getCached(wt.id) === null) {
        this.upsert({
          worktreeId: wt.id,
          branch: wt.branch,
          head: "",
          hasUpstream: false,
          ahead: 0,
          behind: 0,
          dirty: 0,
          behindDefault: 0,
          defaultBranch: "",
          mergedIntoDefault: false,
          divergedFromDefault: false,
          isDefaultBranch: false,
          updatedAt: new Date().toISOString()
        });
      }
    })();
    return this.getCached(wt.id);
  }

  private cachedUnlessMissing(wt: WorktreeRow): WorktreeState | null {
    return checkoutExists(wt.path)
      ? this.getCached(wt.id)
      : this.markMissing(wt);
  }

  /**
   * Resolve a repo's default branch: prefer the remote default
   * (`origin/HEAD` → `origin/<name>`), then a local `main`/`master`, then the
   * currently checked-out branch. Repositories materialized at a commit with
   * no branch refs (for example, build/test sandboxes) use `HEAD` itself so
   * history remains readable instead of passing a nonexistent `main` to Git.
   * Cached per repo while the chosen ref continues to resolve to a commit.
   */
  async resolveDefaultBranch(
    repoId: string,
    repoPath: string
  ): Promise<ResolvedDefaultBranch> {
    return (await this.observeDefaultBranch(repoId, repoPath)).value;
  }

  private async observeDefaultBranch(
    repoId: string,
    repoPath: string
  ): Promise<DefaultObservation> {
    // Siblings in a family refresh ask the same question from the same cwd.
    // Share only a running read. Later refreshes must still check that the ref
    // resolves, and other cwd values may have different Git configuration.
    const key = JSON.stringify([repoId, repoPath]);
    const pending = this.pendingDefaultBranches.get(key);
    if (pending !== undefined) return pending;
    const read = this.readDefaultBranch(repoId, repoPath);
    this.pendingDefaultBranches.set(key, read);
    try {
      return await read;
    } finally {
      this.pendingDefaultBranches.delete(key);
    }
  }

  private async readDefaultBranch(
    repoId: string,
    repoPath: string
  ): Promise<DefaultObservation> {
    const cached = this.defaultBranch.get(repoId);
    if (cached !== undefined) {
      if (cached.unborn === true) {
        // An unborn branch has no commit yet, so `verifyRef^{commit}` always
        // exits 1. Check in one ref walk whether origin/HEAD, main, master, or
        // the cached ref gained a commit; if not, confirm HEAD still points to
        // the same unborn ref instead of running the full fallback chain every poll.
        const candidates = [
          "refs/remotes/origin/HEAD",
          "refs/heads/main",
          "refs/heads/master",
          ...(cached.verifyRef.startsWith("refs/") ? [cached.verifyRef] : [])
        ];
        const candidateSet = new Set(candidates);
        const refs = await this.git(
          ["for-each-ref", "--format=%(refname)", ...candidateSet],
          repoPath
        );
        if (!refs.ok || refs.value.exitCode !== 0) {
          return { value: cached.value, oid: null };
        }
        // `for-each-ref` treats positional patterns as ref prefixes, so a
        // descendant branch like `refs/heads/main/v1` matches `refs/heads/main`.
        // Only exact matches against the candidate set can promote the default.
        const exactHit = refs.value.stdout
          .split("\n")
          .some((line) => candidateSet.has(line.trim()));
        if (!exactHit) {
          const current = await this.git(["symbolic-ref", "--quiet", "HEAD"], repoPath);
          if (!current.ok) return { value: cached.value, oid: null };
          const stillSameUnborn =
            current.value.exitCode === 0 && current.value.stdout.trim() === cached.verifyRef;
          if (stillSameUnborn) return { value: cached.value, oid: null };
        }
        this.defaultBranch.delete(repoId);
      } else {
        const stillExists = await this.git(
          ["rev-parse", "--verify", "--quiet", `${cached.verifyRef}^{commit}`],
          repoPath
        );
        // `rev-parse --quiet` uses 1 for an unresolved ref. Preserve the last
        // known answer for operational failures such as an inaccessible cwd,
        // which start Git successfully but exit 128.
        if (!stillExists.ok || stillExists.value.exitCode !== 1) {
          return {
            value: cached.value,
            oid: stillExists.ok && stillExists.value.exitCode === 0 ? stillExists.value.stdout.trim() : null
          };
        }
        this.defaultBranch.delete(repoId);
      }
    }

    let resolved: ResolvedDefaultBranch | null = null;
    let verifyRef = "";
    let oid: string | null = null;
    const sym = await this.git(
      ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
      repoPath
    );
    if (sym.ok && sym.value.exitCode === 0) {
      const fullRef = sym.value.stdout.trim();
      const prefix = "refs/remotes/origin/";
      const name = fullRef.startsWith(prefix)
        ? fullRef.slice(prefix.length)
        : "";
      const ref = `origin/${name}`;
      // `fetch --prune` removes a deleted remote branch but can leave
      // origin/HEAD pointing at it. A symbolic-ref lookup still succeeds in
      // that state, so verify the target before caching it as the graph base.
      const target =
        name === ""
          ? null
          : await this.git(
              ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`],
              repoPath
            );
      if (target?.ok === true && target.value.exitCode === 0) {
        resolved = { ref, name };
        verifyRef = fullRef;
        oid = target.value.stdout.trim();
      }
    }
    if (resolved === null) {
      for (const cand of ["main", "master"]) {
        const fullRef = `refs/heads/${cand}`;
        const v = await this.git(
          ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`],
          repoPath
        );
        if (v.ok && v.value.exitCode === 0) {
          resolved = { ref: cand, name: cand };
          verifyRef = fullRef;
          oid = v.value.stdout.trim();
          break;
        }
      }
    }
    let unborn = false;
    if (resolved === null) {
      const current = await this.git(
        ["symbolic-ref", "--quiet", "HEAD"],
        repoPath
      );
      if (current.ok && current.value.exitCode === 0) {
        const fullRef = current.value.stdout.trim();
        const prefix = "refs/heads/";
        const name = fullRef.startsWith(prefix)
          ? fullRef.slice(prefix.length)
          : "";
        if (name !== "") {
          resolved = { ref: name, name };
          verifyRef = fullRef;
          const headCommit = await this.git(
            ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`],
            repoPath
          );
          if (headCommit.ok && headCommit.value.exitCode === 0) {
            oid = headCommit.value.stdout.trim();
          } else if (headCommit.ok && headCommit.value.exitCode === 1) {
            unborn = true;
          }
        }
      }
    }
    if (resolved === null) {
      resolved = { ref: "HEAD", name: "HEAD" };
      verifyRef = "HEAD";
    }
    this.defaultBranch.set(repoId, { value: resolved, verifyRef, ...(unborn ? { unborn: true } : {}) });
    return { value: resolved, oid };
  }

  /**
   * Run git and cache a fresh snapshot for one worktree. While the worktree is
   * locked for removal the probe is dropped (cached state is returned, no git
   * spawns): on Windows a directory that is any process's cwd cannot be
   * deleted, so a probe racing the removal would make the delete fail.
   */
  async compute(worktreeId: string, defaultBatch?: DefaultBatchRequest): Promise<WorktreeState | null> {
    if (this.removalLocks.has(worktreeId)) return this.getCached(worktreeId);

    const pending = this.pendingComputes.get(worktreeId);
    if (pending !== undefined) return pending;

    const run = this.operations.run(worktreeId, () =>
      this.computeFresh(worktreeId, defaultBatch)
    );
    this.pendingComputes.set(worktreeId, run);
    let running = this.inFlight.get(worktreeId);
    if (running === undefined) {
      running = new Set();
      this.inFlight.set(worktreeId, running);
    }
    running.add(run);
    try {
      return await run;
    } finally {
      if (this.pendingComputes.get(worktreeId) === run) {
        this.pendingComputes.delete(worktreeId);
      }
      running.delete(run);
      if (running.size === 0) this.inFlight.delete(worktreeId);
    }
  }

  /**
   * Lock a worktree for removal: from now until the returned release fn runs,
   * compute() is a no-op for it. Resolves once every already-running probe has
   * finished, i.e. once no git process has its cwd inside the worktree.
   */
  async lockForRemoval(worktreeId: string): Promise<() => void> {
    this.removalLocks.set(
      worktreeId,
      (this.removalLocks.get(worktreeId) ?? 0) + 1
    );
    const running = this.inFlight.get(worktreeId);
    if (running !== undefined) await Promise.allSettled([...running]);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.removalLocks.get(worktreeId) ?? 0;
      if (count <= 1) this.removalLocks.delete(worktreeId);
      else this.removalLocks.set(worktreeId, count - 1);
    };
  }

  private async computeFresh(
    worktreeId: string,
    defaultBatch: DefaultBatchRequest | undefined
  ): Promise<WorktreeState | null> {
    const wt = this.worktreeRow(worktreeId);
    if (wt === null) return null;

    // Ask the filesystem before asking git. A missing checkout needs no
    // process spawned into it — and the exit code alone cannot be trusted
    // either way: `git status` from a directory whose own `.git` link is gone
    // resolves some PARENT repository (a linked worktree nested in the
    // primary's tree, reduced to a plain folder) and succeeds, reporting
    // that repo's branch and dirt as this row's.
    if (!checkoutExists(wt.path)) return this.markMissing(wt);

    // An agent's worktree nested in this one (`.claude/worktrees/x`) is
    // another checkout with its own row, not this one's dirt. Resolve excludes
    // before calling `this.git` so filesystem lookup and concurrency queue wait
    // are never counted toward `git status` execution time.
    const nestedExcludes = await nestedWorktreePathspec(wt.path);
    const statusOptions: GitExecOptions = { ...NO_OPTIONAL_LOCKS };
    const statusRaw = await this.git(
      [
        "status",
        "--porcelain=v2",
        "--branch",
        // Coarse dirtiness is also a checkout-safety signal. Dirty initialized
        // children must keep this count nonzero or a cached clean state can
        // suppress the branch-switch confirmation.
        "--ignore-submodules=none",
        ...nestedExcludes
      ],
      wt.path,
      statusOptions
    );
    // Preserve cached state for transient Git failures, but check for deletion
    // again: a focus refresh can share this in-flight probe rather than start
    // another one after the checkout disappeared.
    // Record the cost whatever the exit: a status that runs 20s and then
    // fails (an index lock, a timeout) costs as much battery as one that
    // succeeds, and an unmeasured checkout is never throttled.
    const status = statusRaw.ok
      ? requireExit0(statusRaw.value, ["status"])
      : statusRaw;
    const statusDurationMs = this.callDurations.get(statusOptions);
    if (statusDurationMs !== undefined) {
      this.statusDurationListener?.(worktreeId, statusDurationMs, !status.ok);
    }
    if (!status.ok) return this.cachedUnlessMissing(wt);
    if (wt.missing === 1) {
      this.db
        .prepare("UPDATE worktrees SET missing = 0 WHERE id = ?")
        .run(worktreeId);
    }
    const parsed = parseStatus(status.value.stdout);

    // Without a tracker Git omits branch.ab; zero then hides local commits.
    // Exclude every fetched remote branch, so a push without -u (or to a
    // different remote/name) does not make published history look unpushed.
    // This remains a local snapshot; the bounded background remote check
    // refreshes same-name remote tips separately, as it does for trackers.
    let ahead = parsed.ahead;
    if (!parsed.hasUpstream && parsed.branch !== "(detached)" &&
        parsed.head !== "(initial)" && parsed.head !== "") {
      const unpublished = await this.git(
        ["rev-list", "--count", parsed.head, "--not", "--remotes"], wt.path
      );
      if (!unpublished.ok || unpublished.value.exitCode !== 0) {
        return this.cachedUnlessMissing(wt);
      }
      const count = Number(unpublished.value.stdout.trim());
      if (!Number.isSafeInteger(count) || count < 0) return this.cachedUnlessMissing(wt);
      ahead = count;
    }

    const observation = this.observeDefaultBranch(wt.repo_id, wt.repo_path);
    const comparison = observation.then(async ({ value, oid }) => {
      if (defaultBatch === undefined || value.ref === "HEAD" || oid === null ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid)) return null;
      const pending = defaultBatch.pending ??= readDefaultComparisons(
        this.git, wt.repo_path, value.ref, oid, defaultBatch.branches
      );
      const batch = await pending;
      // Verify the short name and graph in this checkout after its live status.
      // A moved tip, changed graph or replaced checkout uses the ordinary probe.
      const entry = batch?.byHead.get(parsed.head);
      if (entry === undefined || batch?.base !== oid ||
        await checkoutCommonGitDir(wt.path) !== batch.commonDir ||
        !await defaultComparisonApplies(this.git, wt.path, value.ref, batch)) return null;
      return entry;
    });
    const [lastActivityAt, lastAuthoredAt, { value: def }, defaultComparison] = await Promise.all([
      comparison.then(async (entry) => {
        if (entry?.lastActivityAt) return entry.lastActivityAt;
        const raw = await this.git(["log", "-1", "--format=%cI"], wt.path);
        return raw.ok && raw.value.exitCode === 0 ? raw.value.stdout.trim() || undefined : undefined;
      }),
      this.readLastAuthoredAt(wt.path),
      observation,
      comparison
    ]);

    // Agents and terminal git switch branches without going through PwrGit,
    // and only a full rescan rewrites the worktrees.branch column the sidebar
    // and header labels read — so every state refresh (poll, focus, activate)
    // reconciles that column with the live checkout. Detached HEADs get the
    // same label the indexer writes.
    const liveBranch =
      parsed.branch === "(detached)"
        ? `detached@${parsed.head.slice(0, 7)}`
        : parsed.branch;
    if (liveBranch !== "" && liveBranch !== wt.branch) {
      this.db
        .prepare("UPDATE worktrees SET branch = ? WHERE id = ?")
        .run(liveBranch, worktreeId);
    }

    // Staleness vs the repo's default branch.
    const branchName = liveBranch !== "" ? liveBranch : wt.branch;
    const isDefaultBranch = branchName === def.name;
    let behindDefault = 0;
    let mergedIntoDefault = false;
    let divergedFromDefault = false;
    if (!isDefaultBranch && defaultComparison !== null) {
      ({ behindDefault, mergedIntoDefault, divergedFromDefault } = defaultComparison);
    } else if (!isDefaultBranch) {
      // With no common ancestor (rewritten/orphaned history), `HEAD..default`
      // counts the *entire* default branch — a misleading "behind" number. Flag
      // it as diverged instead of reporting the inflated count.
      const mergeBase = await this.git(["merge-base", parsed.head, def.ref], wt.path);
      const hasMergeBase = mergeBase.ok && mergeBase.value.exitCode === 0;
      if (!hasMergeBase) {
        divergedFromDefault = true;
      } else {
        const bd = await this.git(["rev-list", "--count", `${parsed.head}..${def.ref}`], wt.path);
        if (bd.ok && bd.value.exitCode === 0) {
          behindDefault = Number(bd.value.stdout.trim()) || 0;
        }
        // HEAD is contained in default iff their best common ancestor is
        // HEAD itself. Reuse that answer instead of spawning is-ancestor for
        // every worktree on every refresh. Pin both walks to the status
        // snapshot: an external checkout can move HEAD between Git calls.
        mergedIntoDefault = mergeBase.value.stdout.trim() === parsed.head;
      }
    }

    // Best-effort: a fork probe that fails leaves the branch without a source
    // count rather than failing the snapshot the rest of the row needs.
    const source =
      this.forkSource === null
        ? null
        : await this.forkSource(wt.repo_id, wt.repo_path, wt.path, this.git).catch(
            () => null
          );

    // Even successful commands can have read the checkout just before it went.
    // Never publish those counts as live once the probe can see it is gone.
    if (!checkoutExists(wt.path)) return this.markMissing(wt);

    const state: WorktreeState = {
      worktreeId,
      branch: branchName,
      head: parsed.head,
      hasUpstream: parsed.hasUpstream,
      ahead,
      behind: parsed.behind,
      dirty: parsed.dirty,
      behindDefault,
      defaultBranch: def.name,
      mergedIntoDefault,
      divergedFromDefault,
      isDefaultBranch,
      updatedAt: new Date().toISOString()
    };
    if (lastActivityAt !== undefined) state.lastActivityAt = lastActivityAt;
    if (lastAuthoredAt !== undefined) state.lastAuthoredAt = lastAuthoredAt;
    if (parsed.upstreamGone) state.upstreamGone = true;
    if (source !== null) state.source = source;

    // Read before the upsert overwrites it, and only when it can matter.
    const previous =
      state.upstreamGone === true && this.upstreamGone !== null
        ? this.getCached(worktreeId)
        : null;
    this.upsert(state);
    if (state.upstreamGone === true && this.upstreamGone !== null) {
      // A listener's failure is the PR cache's problem; this snapshot is
      // already written and the caller is owed it.
      try {
        this.upstreamGone({
          worktreeId,
          repoId: wt.repo_id,
          branch: branchName,
          firstSeen: previous?.upstreamGone !== true
        });
      } catch {
        // Best-effort.
      }
    }
    return state;
  }

  /**
   * Author time of the newest commit on HEAD by the repo's user.email within
   * `RECENT_DAYS`, or undefined. HEAD's own date (`lastActivityAt`) moves
   * with every pull, so it cannot say whether *you* worked here. The log is
   * bounded by the window, and the identity is read only when it has rows.
   */
  private async readLastAuthoredAt(path: string, sinceMs = Date.now() - RECENT_MS): Promise<string | undefined> {
    const inspected = await this.authoredFacts.inspectCheckout(path);
    if (inspected.status === "missing" || inspected.status === "unborn") return undefined;
    if (inspected.status === "commit") {
      return this.authoredFacts.resolveCommit(this.git, path, inspected, sinceMs);
    }
    return this.authoredFacts.readFallback(this.git, path, sinceMs);
  }

  /**
   * Re-read `lastAuthoredAt` for every indexed worktree, on screen or not.
   * `compute` runs for visible rows, and the Focused list decides what is
   * visible, so without this a repo you committed in from a terminal never
   * became Focused (nor joined Fetch/Pull recent). Reuses verified unchanged
   * commit/config facts across sweeps and batches cold tips in large families.
   * Returns the repos whose value moved, by profile, for `repo:changed`.
   */
  async sweepAuthored(concurrency = 4): Promise<Map<string, string[]>> {
    const rows = this.db
      .prepare(
        `SELECT w.id, w.path, w.branch, w.repo_id, r.path AS repo_path,
                r.profile_id, s.last_authored_at, s.updated_at
         FROM worktrees w
         JOIN repos r ON r.id = w.repo_id
         JOIN worktree_state s ON s.worktree_id = w.id
         WHERE w.missing = 0`
      )
      .all() as {
      id: string;
      path: string;
      branch: string;
      repo_id: string;
      repo_path: string;
      profile_id: string;
      last_authored_at: string | null;
      updated_at: string;
    }[];
    const refsByRepo = new Map<string, Set<string>>();
    for (const { repo_path, branch } of rows) {
      if (branch === "" || branch.startsWith("detached@") || /[\r\n]/.test(branch)) continue;
      const refs = refsByRepo.get(repo_path) ?? new Set<string>();
      refs.add(`refs/heads/${branch}`);
      refsByRepo.set(repo_path, refs);
    }
    const coldTips = new Map<string, ReturnType<typeof readColdAuthoredTips>>();
    const sweepCtx = createAuthoredSweepContext();
    const sinceMs = Date.now() - RECENT_MS;
    const moved = new Map<string, Set<string>>();
    const update = this.db.prepare(
      `UPDATE worktree_state SET last_authored_at = ?
       WHERE worktree_id = ? AND updated_at = ? AND last_authored_at IS ?
         AND EXISTS (SELECT 1 FROM worktrees w
                     WHERE w.id = worktree_state.worktree_id AND w.path = ? AND w.missing = 0)`
    );
    await mapLimit(rows, concurrency, async (row) => {
      const inspected = await this.authoredFacts.inspectCheckout(row.path, sweepCtx);
      if (inspected.status === "missing") return;
      let next: string | null;
      if (inspected.status === "unborn") {
        next = null;
      } else if (inspected.status === "commit") {
        const cached = await this.authoredFacts.tryResolveCachedCommit(
          this.git,
          row.path,
          inspected,
          sinceMs,
          sweepCtx
        );
        if (cached.hit) {
          next = cached.value ?? null;
        } else {
          const refs = refsByRepo.get(row.repo_path);
          let cold = false;
          let ranColdBatch = false;
          // Amortize the cold-tip batch over linked checkouts on a cache miss.
          if (refs !== undefined && refs.size >= 4 && refs.size <= 256) {
            ranColdBatch = true;
            let pending = coldTips.get(row.repo_path);
            if (pending === undefined) {
              pending = readColdAuthoredTips(this.git, row.repo_path, refs, sinceMs);
              coldTips.set(row.repo_path, pending);
            }
            const snapshot = await pending;
            cold = await stillColdAuthoredTip(row.path, snapshot);
            if (cold && snapshot !== null) {
              const tip = snapshot.tips.get(resolve(row.path));
              if (tip !== undefined && tip.oid === inspected.headOid && snapshot.commonDir === inspected.commonDir) {
                this.authoredFacts.recordColdTip(
                  inspected.commonDir,
                  inspected.headOid,
                  inspected.shallowVersion,
                  sinceMs
                );
              }
            }
          }
          if (cold) {
            next = null;
          } else if (ranColdBatch) {
            // Re-inspect without sweepCtx memoization after awaiting the shared
            // batch: a ref move, symlink, or replacement installed during
            // `for-each-ref` invalidates the pre-batch snapshot.
            const fresh = await this.authoredFacts.inspectCheckout(row.path);
            if (fresh.status === "missing") return;
            if (fresh.status === "unborn") {
              next = null;
            } else if (fresh.status === "commit") {
              next = (await this.authoredFacts.resolveCommit(this.git, row.path, fresh, sinceMs, sweepCtx)) ?? null;
            } else {
              next = (await this.authoredFacts.readFallback(this.git, row.path, sinceMs)) ?? null;
            }
          } else {
            next = (await this.authoredFacts.resolveCommit(
              this.git,
              row.path,
              inspected,
              sinceMs,
              sweepCtx,
              cached
            )) ?? null;
          }
        }
      } else {
        const refs = refsByRepo.get(row.repo_path);
        let cold = false;
        if (refs !== undefined && refs.size >= 4 && refs.size <= 256) {
          let pending = coldTips.get(row.repo_path);
          if (pending === undefined) {
            pending = readColdAuthoredTips(this.git, row.repo_path, refs, sinceMs);
            coldTips.set(row.repo_path, pending);
          }
          cold = await stillColdAuthoredTip(row.path, await pending);
        }
        next = cold ? null : (await this.authoredFacts.readFallback(this.git, row.path, sinceMs)) ?? null;
      }
      if (next === row.last_authored_at) return;
      // A visible refresh or reindex can publish newer state during Git I/O.
      // Announce only rows this sweep actually changed.
      if (!(await checkoutPresent(row.path))) return;
      if (update.run(next, row.id, row.updated_at, row.last_authored_at, row.path).changes === 0) return;
      const repos = moved.get(row.profile_id) ?? new Set<string>();
      repos.add(row.repo_id);
      moved.set(row.profile_id, repos);
    });
    return new Map([...moved].map(([profile, repos]) => [profile, [...repos]]));
  }

  /** Background refresh for many worktrees, concurrency-bounded. */
  async refreshMany(worktrees: Array<{ id: string; branch: string }>, concurrency = 8): Promise<void> {
    const branches = worktrees.filter(({ branch }) =>
      branch !== "" && !branch.startsWith("detached@") && !/[\r\n]/.test(branch)
    ).map(({ branch }) => `refs/heads/${branch}`);
    // Batch families large enough to amortize setup. Git's comparison memory
    // grows with the number of tips.
    const defaultBatch: DefaultBatchRequest | undefined =
      branches.length >= 8 && branches.length <= 256 ? { branches } : undefined;
    // An independent watcher may already have read status before the
    // mutation that requested this batch. Drain only those older probes.
    // Newer callers can still share the fresh computation.
    const prior = worktrees.map(({ id }) => this.pendingComputes.get(id));
    await mapLimit(worktrees, concurrency, async ({ id }, index) => {
      const pending = prior[index];
      if (pending) await pending.catch(() => undefined);
      await this.compute(id, defaultBatch);
    });
  }

  private upsert(s: WorktreeState): void {
    this.db
      .prepare(
        `INSERT INTO worktree_state
           (worktree_id, branch, head, has_upstream, ahead, behind, dirty,
            behind_default, default_branch, merged_into_default, diverged_from_default,
            is_default_branch, last_activity_at, last_authored_at, updated_at, upstream_gone,
            source_remote, source_label, source_parent, source_ahead, source_behind)
         VALUES (@worktree_id, @branch, @head, @has_upstream, @ahead, @behind, @dirty,
                 @behind_default, @default_branch, @merged_into_default, @diverged_from_default,
                 @is_default_branch, @last_activity_at, @last_authored_at, @updated_at, @upstream_gone,
                 @source_remote, @source_label, @source_parent, @source_ahead, @source_behind)
         ON CONFLICT(worktree_id) DO UPDATE SET
           branch = excluded.branch, head = excluded.head,
           has_upstream = excluded.has_upstream, ahead = excluded.ahead,
           behind = excluded.behind, dirty = excluded.dirty,
           behind_default = excluded.behind_default,
           default_branch = excluded.default_branch,
           merged_into_default = excluded.merged_into_default,
           diverged_from_default = excluded.diverged_from_default,
           is_default_branch = excluded.is_default_branch,
           last_activity_at = excluded.last_activity_at,
           last_authored_at = excluded.last_authored_at, updated_at = excluded.updated_at,
           upstream_gone = excluded.upstream_gone,
           source_remote = excluded.source_remote, source_label = excluded.source_label,
           source_parent = excluded.source_parent, source_ahead = excluded.source_ahead,
           source_behind = excluded.source_behind`
      )
      .run({
        worktree_id: s.worktreeId,
        branch: s.branch,
        head: s.head,
        has_upstream: s.hasUpstream ? 1 : 0,
        ahead: s.ahead,
        behind: s.behind,
        dirty: s.dirty,
        behind_default: s.behindDefault,
        default_branch: s.defaultBranch,
        merged_into_default: s.mergedIntoDefault ? 1 : 0,
        diverged_from_default: s.divergedFromDefault ? 1 : 0,
        is_default_branch: s.isDefaultBranch ? 1 : 0,
        last_activity_at: s.lastActivityAt ?? null,
        last_authored_at: s.lastAuthoredAt ?? null,
        updated_at: s.updatedAt,
        upstream_gone: s.upstreamGone === true ? 1 : 0,
        source_remote: s.source?.remote ?? null,
        source_label: s.source?.label ?? null,
        source_parent: s.source?.parent ?? null,
        source_ahead: s.source?.ahead ?? null,
        source_behind: s.source?.behind ?? null
      });
  }
}

import { createHash } from "node:crypto";
import {
  openPrFromRow,
  openPrSelect,
  prSummaryFromRow,
  prSummarySelect
} from "../forge/pr-row";
import { type Dirent, readdirSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { checkoutGitDirs } from "@pwrgit/mcp-server/nested-worktrees";
import {
  changeRequestLocalBranch,
  claimWorktreeOwnership,
  err,
  ok,
  toForgeHost,
  type BranchRef,
  type BranchTrackingStatus,
  type ForgeHost,
  type Profile,
  type ProfileId,
  type Repo,
  type RepoId,
  type RepoIdentity,
  type RepoSearchHit,
  type RepoVisibility,
  type RepoWorktreeRefresh,
  type Result,
  type Worktree
} from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import { parseJsonStringList } from "../persistence/json-string-list";
import { mapLimit } from "../util/map-limit";
import { requireExit0, type GitExec } from "./dugite";
import { buildFtsQuery } from "./fts-query";
import {
  changeRequestAnswersQuery,
  rankSearchHits,
  registerSearchSqlFunctions,
  SEARCH_EXACT_TIER_SQL,
  SEARCH_REPO_BEGUN_SQL,
  searchExactTierParams
} from "./search-rank";
import {
  listBranches,
  listRemoteNames,
  listWorktrees,
  type WorktreeInfo
} from "./git-service";
import { SEARCH_ROW_REPO_SQL, visibleRepoSql } from "./hidden-repos";
import { forgetVanishedWorktrees } from "./vanished-worktrees";
import { checkoutExists } from "./worktree-liveness";
import { forkSourceFromRow } from "./worktree-state";

/**
 * A worktree is pinned when it is, or when its branch is (`pinned_branches`).
 * The second half is what makes a pin survive the branch gaining a worktree.
 * Used against a `worktrees` row aliased `w`.
 */
const PINNED_WORKTREE_SQL = `(w.pinned = 1 OR EXISTS (
  SELECT 1 FROM pinned_branches pb
  WHERE pb.repo_id = w.repo_id AND pb.branch = w.branch
))`;
const MAX_SCAN_DEPTH = 5;
const GIT_CONCURRENCY = 12;
const HYDRATION_GIT_CONCURRENCY = 4;
const BRANCH_WRITE_CHUNK_SIZE = 100;
const DISCOVERY_YIELD_EVERY = 32;
const DISCOVERY_CONCURRENCY = 4;
const PROFILE_RESCAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const HYDRATION_RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "out",
  "build",
  "target",
  "vendor",
  ".cache",
  "Library"
]);

/**
 * The never-opened rule every walk for repositories shares: dot folders
 * (`.ssh`, `.aws`, `.git` itself) and the build and cache folders in
 * `SKIP_DIRS`. The profile scan and the home-folder search (`repo-search.ts`)
 * both ask this, so they cannot disagree about which folders they open.
 */
export function isScanSkippedDir(name: string): boolean {
  return SKIP_DIRS.has(name) || name.startsWith(".");
}

export function hashId(path: string): string {
  return createHash("sha1").update(path).digest("hex").slice(0, 12);
}

type RepoRow = {
  tracked?: number;
  id: string;
  profile_id: string;
  name: string;
  path: string;
  pinned: number;
  custom_order: number | null;
  root_commit?: string | null;
};
type RepoIdentityRow = {
  repo_id: string;
  host: string;
  hostname: string;
  owner: string;
  name: string;
  visibility: string;
  parent_slug: string | null;
  parent_url: string | null;
  root_slug: string | null;
  root_url: string | null;
  remote_hosts: string | null;
  viewer_can_push: number | null;
  fetched_at: string;
};

/** Widen the persisted strings back into the union types. A row written by a
 *  newer build (or edited by hand) degrades to `other`/`unknown` rather than
 *  producing a Repo whose type is a lie. */
export function repoIdentityFromRow(row: RepoIdentityRow): RepoIdentity {
  const host: ForgeHost = toForgeHost(row.host);
  const visibility: RepoVisibility =
    row.visibility === "public" ||
    row.visibility === "private" ||
    row.visibility === "internal"
      ? row.visibility
      : "unknown";
  const identity: RepoIdentity = {
    host,
    hostname: row.hostname,
    owner: row.owner,
    name: row.name,
    nameWithOwner: `${row.owner}/${row.name}`,
    visibility,
    fetchedAt: row.fetched_at
  };
  if (row.parent_slug !== null) {
    identity.parent = {
      nameWithOwner: row.parent_slug,
      url: row.parent_url ?? `https://${row.hostname}/${row.parent_slug}`
    };
  }
  if (row.root_slug !== null) {
    identity.root = {
      nameWithOwner: row.root_slug,
      url: row.root_url ?? `https://${row.hostname}/${row.root_slug}`
    };
  }
  // Left absent when the column is NULL, which is a row written before it
  // existed. That is "not known", and the forge chip stays quiet about second
  // remotes rather than claiming there are none.
  const remoteHostnames = parseJsonStringList(row.remote_hosts);
  if (remoteHostnames !== null) identity.remoteHostnames = remoteHostnames;
  // Same rule, and it matters more here: NULL widened to `false` would put a
  // read-only mark on every repository nobody has asked the forge about.
  if (row.viewer_can_push !== null) {
    identity.viewerCanPush = row.viewer_can_push !== 0;
  }
  return identity;
}
type WorktreeRow = {
  id: string;
  repo_id: string;
  branch: string;
  path: string;
  is_primary: number;
  pinned: number;
  missing: number;
  locked: number;
  dirty: number | null;
  ahead: number | null;
  behind: number | null;
  has_upstream: number | null;
  behind_default: number | null;
  default_branch: string | null;
  merged_into_default: number | null;
  diverged_from_default: number | null;
  is_default_branch: number | null;
  last_activity_at: string | null;
  last_authored_at: string | null;
  head: string | null;
  upstream_gone: number | null;
  source_remote: string | null;
  source_label: string | null;
  source_parent: string | null;
  source_ahead: number | null;
  source_behind: number | null;
  custom_order: number | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_title: string | null;
  pr_state: string | null;
  pr_is_draft: number | null;
};

function trackingFromWorktreeState(
  worktree: Pick<
    WorktreeRow,
    "branch" | "has_upstream" | "ahead" | "behind" | "upstream_gone"
  >
): BranchTrackingStatus | undefined {
  // A null marks an uncomputed LEFT JOIN, not "no upstream". Keeping it
  // absent preserves the Focused lens's honest first-run state.
  if (worktree.has_upstream === null) return undefined;
  // Detached HEAD is not a local branch waiting to be published.
  if (worktree.branch.startsWith("detached@")) return undefined;
  if (worktree.has_upstream === 0) return "unpublished";
  // Git names the upstream but has nothing to count against: the remote
  // branch was deleted, which is finished work rather than "up to date".
  if (worktree.upstream_gone === 1) return "upstream_missing";
  const ahead = worktree.ahead ?? 0;
  const behind = worktree.behind ?? 0;
  if (ahead > 0 && behind > 0) return "diverged";
  if (ahead > 0) return "ahead";
  if (behind > 0) return "behind";
  return "up_to_date";
}

type IndexedBranches = {
  sequence: number;
  branches: BranchRef[];
  remoteNames: string[];
};

type DerivedBranchValues = [
  id: string,
  repoId: string,
  name: string,
  fullName: string,
  remoteName?: string
];
type StoredDerivedBranch = [id: string, name: string, fullName: string, remoteName?: string];

export type RepoIndexerOptions = {
  yieldToEventLoop?: () => Promise<void>;
  branchWriteChunkSize?: number;
  discoveryYieldEvery?: number;
  profileRescanIntervalMs?: number;
  hydrationRetryIntervalMs?: number;
  now?: () => number;
};

export type RepoRescanOptions = {
  signal?: AbortSignal;
};

type ProfileScan = {
  controller: AbortController;
  result: Promise<Repo[]>;
  replacement?: Promise<Repo[]>;
};

const defaultYieldToEventLoop = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

/**
 * How many `change_request` rows one search reads, out of the 60 the rest of
 * the index gets. Small on purpose: a repository with hundreds of open change
 * requests must not be able to answer a search about the repository itself.
 */
const CHANGE_REQUEST_SEARCH_LIMIT = 15;

/**
 * Which profile is searching, and whether it wants the others too.
 *
 * `profileId` is the profile whose window asked — it ranks its own rows first
 * either way. `allProfiles` is the reader's choice (Settings → General →
 * Search all profiles), off by default: another profile's branch answering a
 * query here is a surprise unless it was asked for.
 */
export type SearchScope = {
  profileId: ProfileId | null;
  allProfiles: boolean;
  /** The repository the asking window has focused, if any. */
  focusedRepoId?: RepoId | null;
};

/** No window in particular, every profile — the default for tests and tools. */
const EVERY_PROFILE: SearchScope = { profileId: null, allProfiles: true };

/** A matched open change request, and the ref in the checkout holding its head. */
type ChangeRequestMatch = {
  hit: RepoSearchHit;
  heldBy: {
    kind: "worktree" | "local_branch" | "remote_branch";
    entityId: string;
  } | null;
};

/**
 * Discovers git repositories under a profile's root folders and persists a
 * repo/worktree index the sidebar reads. Read-only with respect to git.
 * The GitExec is injected so the scan logic is testable against system git.
 */
export class RepoIndexer {
  private readonly trackedSql: string;
  /** `repos.root_commit`, or NULL on a database older than 0060. */
  private readonly rootSql: string;
  private readonly repoDeletedListeners = new Set<(repoId: string) => void>();
  private readonly scans = new Map<ProfileId, ProfileScan>();
  private readonly branchIndexTurns = new Map<string, Promise<void>>();
  private readonly branchIndexSequences = new Map<string, number>();
  private branchListingSequence = 0;
  private readonly yieldToEventLoop: () => Promise<void>;
  private readonly branchWriteChunkSize: number;
  private readonly discoveryYieldEvery: number;
  private readonly profileRescanIntervalMs: number;
  private readonly hydrationRetryIntervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly db: DB,
    private readonly git: GitExec,
    options: RepoIndexerOptions = {}
  ) {
    registerSearchSqlFunctions(db);
    // Historical profiles can be indexed before the watch migration runs.
    this.trackedSql = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'tracked_branches'").get()
      ? "EXISTS (SELECT 1 FROM tracked_branches t WHERE t.repo_id = r.id)"
      : "0";
    const columns = db.prepare("PRAGMA table_info(repos)");
    this.rootSql = typeof columns?.all === "function" &&
      (columns.all() as { name: string }[]).some((column) => column.name === "root_commit")
      ? "r.root_commit"
      : "NULL";
    this.yieldToEventLoop =
      options.yieldToEventLoop ?? defaultYieldToEventLoop;
    this.branchWriteChunkSize = Math.max(
      1,
      options.branchWriteChunkSize ?? BRANCH_WRITE_CHUNK_SIZE
    );
    this.discoveryYieldEvery = Math.max(
      1,
      options.discoveryYieldEvery ?? DISCOVERY_YIELD_EVERY
    );
    this.profileRescanIntervalMs = Math.max(
      1,
      options.profileRescanIntervalMs ?? PROFILE_RESCAN_INTERVAL_MS
    );
    this.hydrationRetryIntervalMs = Math.max(
      1,
      options.hydrationRetryIntervalMs ?? HYDRATION_RETRY_INTERVAL_MS
    );
    this.now = options.now ?? Date.now;
  }

  onRepoDeleted(listener: (repoId: string) => void): void {
    this.repoDeletedListeners.add(listener);
  }

  private repoDeleted(repoId: string): void {
    this.branchIndexSequences.delete(repoId);
    for (const listener of this.repoDeletedListeners) listener(repoId);
  }

  /** Full root discovery is periodic; explicit user rescans bypass this gate. */
  shouldRescanProfile(profileId: ProfileId): boolean {
    const pendingBranchIndex = this.db
      .prepare(
        `SELECT 1
         FROM repos r
         LEFT JOIN remote_branch_index_state s ON s.repo_id = r.id
         WHERE r.profile_id = ?
           AND r.source = 'scan'
           AND s.repo_id IS NULL
         LIMIT 1`
      )
      .get(profileId);
    if (pendingBranchIndex !== undefined) return true;

    const state = this.db
      .prepare(
        `SELECT scanned_at_ms
         FROM profile_scan_state
         WHERE profile_id = ?`
      )
      .get(profileId) as { scanned_at_ms: number } | undefined;
    return (
      state === undefined ||
      this.now() - state.scanned_at_ms >= this.profileRescanIntervalMs
    );
  }

  /** Rescan a profile's roots; upsert discovered repos, prune vanished ones —
   *  but only when the scan saw enough to be sure they are gone (see
   *  `canPruneFromScan`). */
  async rescanProfile(
    profile: Profile,
    options: RepoRescanOptions = {}
  ): Promise<Repo[]> {
    options.signal?.throwIfAborted();
    const previous = this.scans.get(profile.id);
    // Discovery may have spent a whole directory walk holding an old
    // profile. Check the saved roots before displacing a newer scan.
    const saved = this.db.prepare("SELECT roots FROM profiles WHERE id = ?")
      .get(profile.id) as { roots: string } | undefined;
    if (!saved) return [];
    const roots = parseJsonStringList(saved.roots);
    if (!roots || roots.length !== profile.roots.length ||
        roots.some((root, i) => root !== profile.roots[i])) {
      return previous?.result ?? this.listRepos(profile.id);
    }

    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    const scan: ProfileScan = {
      controller,
      result: this.scanProfile(profile, signal).catch((cause: unknown) => {
        if (!scan.replacement || cause !== controller.signal.reason) throw cause;
        options.signal?.throwIfAborted();
        return scan.replacement;
      })
    };
    this.scans.set(profile.id, scan);
    if (previous) {
      // Keep the successor's result even if it finishes before the old
      // probe unwinds. A manual rescan computes additions from this answer.
      previous.replacement = scan.result;
      previous.controller.abort();
    }
    try {
      const repos = await scan.result;
      options.signal?.throwIfAborted();
      return repos;
    } finally {
      if (this.scans.get(profile.id) === scan) this.scans.delete(profile.id);
    }
  }

  private async scanProfile(profile: Profile, signal: AbortSignal): Promise<Repo[]> {
    const { found, everyRootReadable } = await this.walkRoots(profile);
    signal.throwIfAborted();

    // Resolve each found dir to its canonical (primary worktree) path via git,
    // deduping repos reachable from more than one worktree dir.
    const canonical = new Map<
      string,
      {
        path: string;
        worktrees: Worktree[];
        indexedBranches: IndexedBranches | null;
      }
    >();
    // Folders Git could not read this pass: recorded as unseen, so the next
    // look asks again instead of treating a clone caught mid-write as known.
    const unread = new Set<string>();

    // Deduplicate discovered checkouts by common Git directory on disk before
    // spawning Git. A scan root containing a primary checkout plus N linked
    // worktrees otherwise spawns `listWorktrees` + `listIndexedBranches` N+1
    // times for the same repository and discards N of the results.
    const groupsByCommon = new Map<string, { primary: string | null; dirs: string[] }>();
    const ungroupedDirs: string[] = [];
    await mapLimit([...found], DISCOVERY_CONCURRENCY, async (dir) => {
      const gitDirs = await checkoutGitDirs(dir);
      if (gitDirs === null) {
        ungroupedDirs.push(dir);
        return;
      }
      const existing = groupsByCommon.get(gitDirs.commonDir);
      const isPrimary = gitDirs.gitDir === gitDirs.commonDir;
      if (existing === undefined) {
        groupsByCommon.set(gitDirs.commonDir, {
          primary: isPrimary ? dir : null,
          dirs: [dir]
        });
      } else {
        if (isPrimary && existing.primary === null) existing.primary = dir;
        existing.dirs.push(dir);
      }
    });
    signal.throwIfAborted();

    const dirGroups: string[][] = [
      ...[...groupsByCommon.values()].map(({ primary, dirs }) =>
        primary === null ? dirs : [primary, ...dirs.filter((d) => d !== primary)]
      ),
      ...ungroupedDirs.map((dir) => [dir])
    ];

    const comparablePath = (dir: string): string => {
      const normalized = resolve(dir);
      return process.platform === "win32" ? normalized.toLowerCase() : normalized;
    };
    const resolveComparablePath = async (dir: string): Promise<string> =>
      comparablePath(await realpath(dir).catch(() => dir));

    const probeDir = async (dir: string): Promise<WorktreeInfo[] | null> => {
      const listed = await listWorktrees(this.git, dir);
      if (signal.aborted) return null;
      if (!listed.ok) {
        unread.add(dir);
        return null;
      }
      if (listed.value.length === 0) return listed.value;
      const primary = listed.value[0];
      if (primary === undefined || primary.bare) return listed.value;
      if (canonical.has(primary.path)) return listed.value;
      // Claim the repo before awaiting, so a second directory of the same
      // repo cannot also run its removals or branch listing.
      const entry = {
        path: primary.path,
        worktrees: [] as Worktree[],
        indexedBranches: null as IndexedBranches | null
      };
      canonical.set(primary.path, entry);
      const [listedBranches, kept] = await Promise.all([
        this.listIndexedBranches(primary.path),
        forgetVanishedWorktrees(this.git, primary.path, listed.value)
      ]);
      entry.indexedBranches = listedBranches.ok ? listedBranches.value : null;
      entry.worktrees = kept
        .filter((w) => !w.bare)
        .map((w, i) => worktreeShape(w, i === 0));
      return listed.value;
    };

    await mapLimit(dirGroups, GIT_CONCURRENCY, async (group) => {
      const remaining = [...group];
      while (remaining.length > 0 && !signal.aborted) {
        const dir = remaining.shift()!;
        const listed = await probeDir(dir);
        if (listed === null || remaining.length === 0) continue;
        // Any sibling in this commonDir group that Git's own worktree listing
        // already includes needs no redundant Git probe; keep probing any dir
        // that wasn't covered (e.g., a stale or unrelated `.git` link).
        const covered = new Set(
          await Promise.all(listed.map((w) => resolveComparablePath(w.path)))
        );
        const uncovered: string[] = [];
        for (const sibling of remaining) {
          if (!covered.has(await resolveComparablePath(sibling))) {
            uncovered.push(sibling);
          }
        }
        remaining.length = 0;
        remaining.push(...uncovered);
      }
    });
    signal.throwIfAborted();

    const seenRepoIds = new Set<string>();
    for (const { path, worktrees, indexedBranches } of canonical.values()) {
      signal.throwIfAborted();
      const repoId = hashId(path);
      await this.syncWorktreeIndex(repoId, path, worktrees, indexedBranches, {
        signal,
        saveRepo: () => this.upsertRepoRow(repoId, profile.id, basename(path), path, "scan")
      });
      seenRepoIds.add(repoId);
      if (indexedBranches === null) {
        // Record the attempt so one temporarily unreadable repo does not turn
        // the one-time migration repair into an every-launch full rescan. The
        // daily scan (or an explicit refresh) retries it normally.
        signal.throwIfAborted();
        this.markRemoteBranchesIndexed(repoId);
      }
      await this.yieldToEventLoop();
    }
    signal.throwIfAborted();
    // Failure to list a discovered checkout isn't evidence of deletion.
    // Match primary and linked paths in one pass; an unrelated broken clone
    // must not prevent pruning repositories genuinely removed from the roots.
    const resolvedCount = seenRepoIds.size;
    if (unread.size > 0 && everyRootReadable && resolvedCount > 0) {
      const paths = new Set(await mapLimit([...unread], DISCOVERY_CONCURRENCY, resolveComparablePath));
      signal.throwIfAborted();
      const rows = this.db.prepare(`
        SELECT r.id, r.path, w.path AS checkout FROM repos r
        LEFT JOIN worktrees w ON w.repo_id = r.id AND w.is_primary = 0
        WHERE r.profile_id = ? AND r.source = 'scan'
      `).all(profile.id) as { id: string; path: string; checkout: string | null }[];
      for (const row of rows) {
        if (paths.has(comparablePath(row.path)) ||
            (row.checkout !== null && paths.has(comparablePath(row.checkout)))) {
          seenRepoIds.add(row.id);
        }
      }
    }
    const pruned = this.db.transaction(() => {
      const removed = canPruneFromScan(profile, everyRootReadable, resolvedCount)
        ? this.pruneScannedRepos(profile.id, [...seenRepoIds])
        : [];
      // The scan clock records that a discovery pass got to look, which is a
      // weaker claim than the one pruning needs: a readable root that holds no
      // repos did complete a pass. A root that could not be listed did not, and
      // stamping it would arm the 24h throttle in `shouldRescanProfile` off a
      // scan that saw nothing — leaving the volume undiscovered for a day after
      // it mounts, with no manual rescan to reach for.
      if (everyRootReadable) this.markProfileScanned(profile.id);
      // What this pass's walk saw and Git could read, for `unscannedRepoDirs`.
      // Recorded readable roots or not: an unreadable root adds nothing here,
      // so its folders read as new, and ask for a scan, once it mounts.
      this.recordScannedDirs(
        profile.id,
        [...found].filter((dir) => !unread.has(dir))
      );
      return removed;
    })();
    for (const { id } of pruned) this.repoDeleted(id);

    return this.listRepos(profile.id);
  }

  /**
   * Repository folders under the profile's roots that its last scan did not
   * see: a clone, a `git init`, a worktree added by another tool, a volume
   * that mounted. Non-empty means "rescan now", past the daily throttle.
   *
   * This is the walk alone (no Git process; ~260 directory reads for ~135
   * repositories), compared with the walk recorded by the last scan, so
   * paths are spelled the same way on both sides. A folder that is gone is
   * not reported: a removal is the missing-repo probe's to notice, and only
   * a scan may prune.
   */
  async unscannedRepoDirs(profile: Profile): Promise<string[]> {
    const { found } = await this.walkRoots(profile);
    if (found.size === 0) return [];
    const seen = new Set(
      (
        this.db
          .prepare("SELECT dir FROM profile_scan_dirs WHERE profile_id = ?")
          .all(profile.id) as { dir: string }[]
      ).map((row) => row.dir)
    );
    return [...found].filter((dir) => !seen.has(dir)).sort();
  }

  private async walkRoots(
    profile: Profile
  ): Promise<{ found: Set<string>; everyRootReadable: boolean }> {
    const found = new Set<string>();
    let everyRootReadable = true;
    const scans = await mapLimit(profile.roots, DISCOVERY_CONCURRENCY, (root) =>
      scanRepoRoot(root, MAX_SCAN_DEPTH, {
        yieldEvery: this.discoveryYieldEvery,
        yieldToEventLoop: this.yieldToEventLoop
      })
    );
    for (const scan of scans) {
      if (!scan.rootReadable) everyRootReadable = false;
      for (const dir of scan.dirs) found.add(dir);
    }
    return { found, everyRootReadable };
  }

  /** Index a single repo path (manual add) under the given profile. */
  async indexRepoAt(
    profileId: ProfileId,
    path: string
  ): Promise<Result<Repo>> {
    const [listed, listedBranches] = await Promise.all([
      listWorktrees(this.git, path),
      this.listIndexedBranches(path)
    ]);
    if (!listed.ok) return listed;
    const primary = listed.value[0];
    if (primary === undefined || primary.bare) {
      return err({
        kind: "repo",
        code: "not_a_repo",
        message: `No git worktree found at ${path}`
      });
    }
    const worktrees = (
      await forgetVanishedWorktrees(this.git, primary.path, listed.value)
    )
      .filter((w) => !w.bare)
      .map((w, i) => worktreeShape(w, i === 0));

    const repoId = hashId(primary.path);
    await this.syncWorktreeIndex(
      repoId, primary.path, worktrees, listedBranches.ok ? listedBranches.value : null,
      { saveRepo: () => this.upsertRepoRow(repoId, profileId, basename(primary.path), primary.path, "manual") }
    );

    const repo = this.getRepo(repoId);
    return repo === null
      ? err({ kind: "repo", code: "insert_failed", message: "repo did not persist" })
      : ok(repo);
  }

  /** `includeHidden` is for callers asking what is on disk rather than what
   *  to show — clone's "already cloned" and fork's "Reveal checkout".
   *  `repoIds` reads only those rows: a `repo:changed` that names its
   *  repositories is answered with them, not with the whole profile. */
  listRepos(
    profileId: ProfileId,
    options: { includeHidden?: boolean; repoIds?: readonly string[] } = {}
  ): Repo[] {
    const only = options.repoIds;
    if (only !== undefined && only.length === 0) return [];
    // NOCASE so "apple" sorts next to "Apple" rather than after "Zebra" —
    // SQLite's default TEXT collation is binary (all uppercase before any
    // lowercase). The trailing `name` breaks NOCASE ties deterministically.
    const repoRows = this.db
      .prepare(
        // Hand-arranged repos lead, in their arranged order; everything the
        // user hasn't touched follows by name. `(custom_order IS NULL)` sorts
        // 0 before 1, which is how NULLs go last without a dialect-specific
        // NULLS LAST. `sort_order` is dropped from the key: it has only ever
        // held its DEFAULT 0, so it contributed nothing but a false suggestion
        // that repo ordering already existed.
        // A hidden repository is not listed at all (hidden-repos.ts): the
        // sidebar, its lens counts and every bulk action start from this list.
        `SELECT id, profile_id, name, path, pinned, custom_order,
          ${this.rootSql} AS root_commit,
          ${this.trackedSql} AS tracked FROM repos r
         WHERE profile_id = ?
           ${options.includeHidden === true ? "" : `AND ${visibleRepoSql("r")}`}
           ${only === undefined ? "" : `AND r.id IN (${only.map(() => "?").join(", ")})`}
         ORDER BY pinned DESC, (custom_order IS NULL), custom_order,
                  name COLLATE NOCASE, name`
      )
      .all(profileId, ...(only ?? [])) as RepoRow[];
    // Ownership filter: a fossil DB (older builds) can hold the same worktree
    // under two repos, which renders as two "selected" rows at once.
    if (repoRows.length === 0) return [];
    const identities = this.identityRows(profileId, only);
    const worktreesByRepo = this.worktreeRowsByRepo(profileId, only);
    const pinnedByRepo = this.pinnedBranchesByRepo(profileId, only);
    return claimWorktreeOwnership(
      repoRows.map((r) =>
        this.repoFromRow(
          r,
          identities.get(r.id) ?? null,
          worktreesByRepo.get(r.id) ?? [],
          pinnedByRepo.get(r.id) ?? []
        )
      )
    );
  }

  /** Fork preflight needs matching paths, including hidden checkouts, in
   *  sidebar order. Do not load worktrees, pins or other repositories. */
  checkoutPathsForIdentity(
    profileId: ProfileId,
    identity: Pick<RepoIdentity, "host" | "hostname" | "owner" | "name">
  ): string[] {
    const rows = this.db.prepare(
      `SELECT r.path FROM repos r JOIN repo_identity i ON i.repo_id = r.id
       WHERE r.profile_id = ? AND i.host = ? AND i.hostname = ?
         AND i.owner = ? COLLATE NOCASE AND i.name = ? COLLATE NOCASE
       ORDER BY r.pinned DESC, (r.custom_order IS NULL), r.custom_order,
                r.name COLLATE NOCASE, r.name`
    ).all(profileId, identity.host, identity.hostname, identity.owner, identity.name) as { path: string }[];
    return rows.map(row => row.path);
  }

  getRepo(repoId: string): Repo | null {
    const row = this.db
      .prepare(
        `SELECT id, profile_id, name, path, pinned, custom_order, ${this.rootSql} AS root_commit, ${this.trackedSql} AS tracked FROM repos r WHERE id = ?`
      )
      .get(repoId) as RepoRow | undefined;
    return row === undefined ? null : this.repoFromRow(row);
  }

  /** Refresh only the derived branch search rows (remote-only + local-only)
   *  for one repository — what a fetch or a remote edit can change. */
  async refreshRepoRemoteBranches(repoId: string): Promise<Result<void>> {
    const repo = this.db
      .prepare("SELECT path FROM repos WHERE id = ?")
      .get(repoId) as { path: string } | undefined;
    if (repo === undefined) {
      return err({ kind: "repo", code: "not_found", message: "repo not found" });
    }
    const listed = await this.listIndexedBranches(repo.path);
    if (!listed.ok) return listed;
    await this.syncBranchIndexChunked(repoId, listed.value);
    return ok(undefined);
  }

  /**
   * Backfill the derived branch index for persisted repositories. The
   * completion marker makes this migration repair a one-time operation;
   * routine profile scans and remote mutations maintain the index afterward.
   */
  async hydrateRemoteBranches(options: {
    excludeScannedProfileId?: ProfileId | null;
  } = {}): Promise<{ refreshed: number; failed: number }> {
    const repos = this.db
      .prepare(
        `SELECT r.id, r.path
         FROM repos r
         LEFT JOIN remote_branch_index_state s ON s.repo_id = r.id
         LEFT JOIN remote_branch_hydration_retry h ON h.repo_id = r.id
         WHERE s.repo_id IS NULL
           AND (h.repo_id IS NULL OR h.retry_after_ms <= ?)
           AND (? IS NULL OR r.profile_id <> ? OR r.source <> 'scan')
         ORDER BY r.id`
      )
      .all(
        this.now(),
        options.excludeScannedProfileId ?? null,
        options.excludeScannedProfileId ?? null
      ) as { id: string; path: string }[];
    let refreshed = 0;
    let failed = 0;
    for (
      let offset = 0;
      offset < repos.length;
      offset += HYDRATION_GIT_CONCURRENCY
    ) {
      const batch = repos.slice(offset, offset + HYDRATION_GIT_CONCURRENCY);
      const inspected: {
        repoId: string;
        result: Result<IndexedBranches>;
      }[] = [];
      await mapLimit(batch, HYDRATION_GIT_CONCURRENCY, async (repo) => {
        inspected.push({
          repoId: repo.id,
          result: await this.listIndexedBranches(repo.path)
        });
      });
      for (const item of inspected) {
        if (!item.result.ok) {
          failed += 1;
          this.scheduleRemoteBranchHydrationRetry(item.repoId);
          continue;
        }
        await this.syncBranchIndexChunked(item.repoId, item.result.value);
        refreshed += 1;
      }
      await this.yieldToEventLoop();
    }
    return { refreshed, failed };
  }

  /**
   * Unpinning also drops the manual order. Only pinned repos are numbered (the
   * Pinned lens is the arrangeable one), so an unpinned repo's index goes stale
   * the moment its former neighbors are rearranged without it — and re-pinning
   * would then reinsert it at an index another repo already holds, landing it
   * somewhere the user never chose. Clearing on the way out means a re-pinned
   * repo arrives unarranged, sorting by name behind the arranged ones.
   */
  setRepoPinned(repoId: string, pinned: boolean): void {
    this.db
      .prepare(
        pinned
          ? "UPDATE repos SET pinned = 1 WHERE id = ?"
          : "UPDATE repos SET pinned = 0, custom_order = NULL WHERE id = ?"
      )
      .run(repoId);
  }

  setWorktreePinned(worktreeId: string, pinned: boolean): void {
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE worktrees SET pinned = ? WHERE id = ?")
        .run(pinned ? 1 : 0, worktreeId);
      // A worktree also reads as pinned when its BRANCH is (see
      // `pinnedWorktreeSql`), so unpinning it has to release the branch too or
      // the click would change nothing.
      if (!pinned) {
        this.db
          .prepare(
            `DELETE FROM pinned_branches
             WHERE (repo_id, branch) IN (
               SELECT repo_id, branch FROM worktrees WHERE id = ?
             )`
          )
          .run(worktreeId);
      }
    })();
  }

  /**
   * Pin or unpin one local branch. A worktree holding it is pinned directly, so
   * the branch and its checkout are never pinned apart; with none, the pin is
   * the `pinned_branches` row alone.
   */
  setBranchPinned(repoId: string, branch: string, pinned: boolean): void {
    if (branch === "") return;
    this.db.transaction(() => {
      const held = this.db
        .prepare(
          "UPDATE worktrees SET pinned = ? WHERE repo_id = ? AND branch = ?"
        )
        .run(pinned ? 1 : 0, repoId, branch).changes;
      if (pinned && held > 0) return;
      // Unpinning always clears the row (it may pre-date the worktree); pinning
      // writes one only for a branch nothing holds, so a pin taken through a
      // worktree goes away with it, as a worktree pin always has.
      this.db
        .prepare(
          pinned
            ? "INSERT OR IGNORE INTO pinned_branches (repo_id, branch) VALUES (?, ?)"
            : "DELETE FROM pinned_branches WHERE repo_id = ? AND branch = ?"
        )
        .run(repoId, branch);
    })();
  }

  /** A rename keeps the pin: the pin follows the branch, not its name. */
  renamePinnedBranch(repoId: string, from: string, to: string): void {
    this.db
      .prepare(
        "UPDATE OR REPLACE pinned_branches SET branch = ? WHERE repo_id = ? AND branch = ?"
      )
      .run(to, repoId, from);
  }

  /** Every branch of this repository that is pinned — by row, or through a
   *  pinned worktree holding it. What the refs browser's star reads. */
  pinnedBranchNames(repoId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT branch FROM pinned_branches WHERE repo_id = ?
         UNION
         SELECT branch FROM worktrees
          WHERE repo_id = ? AND pinned = 1 AND branch <> ''`
      )
      .all(repoId, repoId) as { branch: string }[];
    return new Set(rows.map((row) => row.branch));
  }

  /**
   * Persist a manual drag order for a profile's repos. Only the ids handed in
   * are numbered; repos left out keep their NULL custom_order and sort by name
   * behind the arranged ones (see the ORDER BY in listRepos). That is what lets
   * the user arrange their pinned shelf without implicitly freezing the order
   * of the other hundred repos in the profile.
   */
  setRepoOrder(profileId: string, orderedIds: string[]): void {
    const stmt = this.db.prepare(
      "UPDATE repos SET custom_order = ? WHERE id = ? AND profile_id = ?"
    );
    const run = this.db.transaction(() => {
      orderedIds.forEach((id, i) => stmt.run(i, id, profileId));
    });
    run();
  }

  /** Persist a manual drag order for a repo's worktrees (U14). */
  setWorktreeOrder(repoId: string, orderedIds: string[]): void {
    const stmt = this.db.prepare(
      "UPDATE worktrees SET custom_order = ? WHERE id = ? AND repo_id = ?"
    );
    const run = this.db.transaction(() => {
      orderedIds.forEach((id, i) => stmt.run(i, id, repoId));
    });
    run();
  }

  /** Forget a repository whose main checkout PwrGit just moved to the Trash.
   *  Everything keyed to `repos(id)` cascades; `branch_pr` predates that FK,
   *  so it is cleared first, as profile deletion does. A hide entry is kept:
   *  it is keyed by path and Settings lists it as not found until forgotten. */
  deleteRepo(repoId: string): void {
    const removed = this.db.transaction(() => {
      this.db.prepare("DELETE FROM branch_pr WHERE repo_id = ?").run(repoId);
      return this.db.prepare("DELETE FROM repos WHERE id = ?").run(repoId).changes;
    })();
    if (removed) this.repoDeleted(repoId);
  }

  /** Drop one worktree row without re-listing the repo: for a path git no
   *  longer recognises, a refresh would only confirm the row is a fossil (and
   *  pay a full branch re-index to do it). */
  forgetWorktree(worktreeId: string): void {
    this.db.prepare("DELETE FROM worktrees WHERE id = ?").run(worktreeId);
  }

  /** Re-list an existing repo's worktrees (after create/remove), preserving
   *  its source, pins, and custom order (syncWorktrees only touches identity). */
  async refreshRepoWorktrees(
    repoId: string,
    options: { refreshBranches?: boolean } = {}
  ): Promise<Result<RepoWorktreeRefresh>> {
    const repo = this.getRepo(repoId);
    if (repo === null) {
      return err({
        kind: "repo",
        code: "not_found",
        message: "repo not found"
      });
    }
    const [listed, listedBranches] = await Promise.all([
      listWorktrees(this.git, repo.path),
      options.refreshBranches === false
        ? Promise.resolve(null)
        : this.listIndexedBranches(repo.path)
    ]);
    if (!listed.ok) return listed;
    const primary = listed.value[0];
    // A repo row whose dir is actually a LINKED worktree of another repo (its
    // listed primary path isn't its own path) is a fossil — older builds could
    // index one. Syncing it would steal the whole family back and forth with
    // the canonical repo; delete it instead (worktrees cascade, and the
    // canonical repo reclaims its rows whenever a scan reaches it). Dropping
    // the row is the completed refresh, so report it as one — an error here
    // reaches the renderer as "Couldn't refresh …" while the row visibly
    // disappears. Hand back the owning path too: reclaim needs that repo to be
    // under a scan root, which we cannot promise, so the UI names where the
    // worktree went instead of asserting it is already listed.
    if (primary !== undefined && !primary.bare && primary.path !== repo.path) {
      this.deleteRepo(repoId);
      return ok({
        outcome: "deindexed",
        profileId: repo.profileId,
        ownerPath: primary.path
      });
    }
    const worktrees = (
      await forgetVanishedWorktrees(this.git, repo.path, listed.value)
    )
      .filter((w) => !w.bare)
      .map((w, i) => worktreeShape(w, i === 0));
    const worktreeIndex = await this.syncWorktreeIndex(
      repoId, repo.path, worktrees,
      listedBranches?.ok ? listedBranches.value : null,
      { refreshReleased: options.refreshBranches === false }
    );
    if (!worktreeIndex.ok) return worktreeIndex;

    const refreshed = this.getRepo(repoId);
    if (refreshed === null) {
      return err({
        kind: "repo",
        code: "refresh_failed",
        message: "refreshed repo did not persist"
      });
    }

    const before = new Map(repo.worktrees.map((w) => [w.id, w]));
    const after = new Map(refreshed.worktrees.map((w) => [w.id, w]));
    const added = refreshed.worktrees.filter((w) => !before.has(w.id)).length;
    const removed = repo.worktrees.filter((w) => !after.has(w.id)).length;
    const updated = refreshed.worktrees.filter((w) => {
      const old = before.get(w.id);
      return (
        old !== undefined &&
        (old.branch !== w.branch ||
          old.path !== w.path ||
          old.isPrimary !== w.isPrimary ||
          old.missing !== w.missing ||
          old.locked !== w.locked)
      );
    }).length;

    return ok({
      outcome: "reconciled",
      repo: refreshed,
      added,
      removed,
      updated
    });
  }

  /** ⌘F search: repos, worktrees (by branch/path), and branches with no
   *  worktree — remote-only (0019) and local-only (0022) —
   *  through the FTS5 index over `search_fts` (0008, and `search_fts_index`
   *  since 0037_search_rows_indexed) — prefix matching per token,
   *  any token order, diacritic/punctuation-insensitive, one bm25-ranked
   *  mixed list with names weighted above paths. Empty/junk queries fall
   *  back to browsing repos by name (the overlay's initial state).
   *
   *  `scope` says which profile's window asked and whether it wants the other
   *  profiles too (Settings → Search all profiles). The filter is a WHERE
   *  clause rather than a pass over the answer because both queries below are
   *  capped — see 0033_search_profile_scope.sql. Even unfiltered, the asking
   *  profile's own rows rank first. */
  searchAll(query: string, scope: SearchScope = EVERY_PROFILE): RepoSearchHit[] {
    const fts = buildFtsQuery(query);
    if (fts === null) return this.browseRepos(scope);
    const only = scope.allProfiles ? null : scope.profileId;
    const mine = scope.profileId;

    // Exact names come first so the intended row survives the result cap,
    // and an exact repository name leads even exact branch and folder
    // matches, so naming a project cannot lose its row to a busy checkout
    // collection (SEARCH_EXACT_TIER_SQL). Next, a repository whose name the
    // query begins (SEARCH_REPO_BEGUN_SQL), for the same reason: main ranks it
    // first in its tier. Then the focused repository's rows, its own row
    // included: `repo_name` is empty on a repository's row, so matching on it
    // left the repository behind its 300 branches. Within each tier, bm25
    // weights per column (entity_id, kind, name, path, repo_name, pr): a hit
    // in the repo/branch name outranks one buried in a path; PR number/title
    // hits rank just under names. `path` breaks bm25's ties, so two
    // same-named repositories always come back in one order.
    const exactTier = searchExactTierParams(query);
    const prLike = exactTier[1];
    const focusedRepoId = scope.focusedRepoId ?? null;
    // Rows of a hidden repository are dropped before the cap, not after it
    // (src/main/AGENTS.md). Most profiles hide nothing indexed, and then the
    // clause and its per-row lookup are left out entirely.
    const hidden = this.anyHiddenRepos(only)
      ? `AND (${SEARCH_ROW_REPO_SQL}) NOT IN (
           SELECT r.id FROM repos r
           JOIN hidden_repos h ON h.profile_id = r.profile_id AND h.path = r.path)`
      : "";
    const refs = this.db
      .prepare(
        // One statement for both scopes: a null `profileId` satisfies the
        // first test and leaves every profile in.
        `SELECT entity_id, kind FROM search_fts_index
         WHERE search_fts_index MATCH ? AND kind <> 'change_request'
           AND (? IS NULL OR profile_id = ?)
           ${hidden}
         ORDER BY ${SEARCH_EXACT_TIER_SQL},
                  ${SEARCH_REPO_BEGUN_SQL},
                  CASE WHEN ? IS NULL THEN 0
                       ELSE (${SEARCH_ROW_REPO_SQL}) = ? END DESC,
                  profile_id = ? DESC,
                  bm25(search_fts_index, 0.0, 0.0, 10.0, 2.0, 4.0, 8.0, 0.0),
                  path
         LIMIT 60`
      )
      .all(
        fts, only, only, ...exactTier, exactTier[0], focusedRepoId, focusedRepoId, mine
      ) as {
      entity_id: string;
      kind: RepoSearchHit["kind"];
    }[];
    // A repository the query names is looked up outside the index as well.
    // unicode61 does not fold case maps that change length, so `STRASSE`
    // never matched `straße` there and the repository was not returned at
    // all. This is the same test as the exact tier, over the profile's
    // repositories (hundreds of rows, one JS call each), in the order a tie
    // between same-named repositories takes everywhere: the one you are in,
    // then this profile's, then by folder.
    const namedRepos = this.db
      .prepare(
        `SELECT r.id AS entity_id, 'repo' AS kind FROM repos r
         WHERE (? IS NULL OR r.profile_id = ?)
           AND ${visibleRepoSql("r")}
           AND pwrgit_search_exact_tier('repo', r.name, r.path, ?) = -1
         ORDER BY r.id = ? DESC, r.profile_id = ? DESC, r.path, r.id`
      )
      .all(only, only, exactTier[0], focusedRepoId, mine) as {
      entity_id: string;
      kind: RepoSearchHit["kind"];
    }[];
    // Change requests take their own small slice rather than competing for
    // those 60 rows. Every one of them carries its repository's name in the
    // indexed `repo_name` column, so a query naming a busy repository matches
    // all of them — and `changeRequestAnswersQuery` discards them only AFTER
    // the cap has been spent, which would leave the worktrees the reader was
    // looking for off the list entirely.
    const changeRequestRows = this.db
      .prepare(
        `SELECT entity_id, kind FROM search_fts_index
         WHERE search_fts_index MATCH ? AND kind = 'change_request'
           AND (? IS NULL OR profile_id = ?)
           ${hidden}
         ORDER BY CASE WHEN pr LIKE ? THEN 0 ELSE 1 END,
                  profile_id = ? DESC,
                  bm25(search_fts_index, 0.0, 0.0, 10.0, 2.0, 4.0, 8.0, 0.0)
         LIMIT ${CHANGE_REQUEST_SEARCH_LIMIT}`
      )
      .all(fts, only, only, prLike, mine) as {
      entity_id: string;
      kind: RepoSearchHit["kind"];
    }[];
    // Appended, not interleaved: a change request the query named by number is
    // lifted to the front by `rankSearchHits` anyway (tier 0), and one matched
    // only by its title belongs under the refs that matched by name.
    const matches = [...namedRepos, ...refs, ...changeRequestRows];
    if (matches.length === 0) return [];

    // One hit per entity: a dirty index (fossil DBs could double-insert via
    // the 0008 backfill) must not emit duplicate hits — they become duplicate
    // React keys in the overlay and leave ghost rows behind on re-render.
    const seen = new Set<string>();
    const unique = matches.filter((m) => {
      const key = `${m.kind}:${m.entity_id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const idsOf = (kind: RepoSearchHit["kind"]): string[] =>
      unique.filter((m) => m.kind === kind).map((m) => m.entity_id);
    const repoIds = idsOf("repo");
    // An open change request is found by its own row and answered by the ref
    // that holds its head, so those refs join the hydration lists below.
    const changeRequests = this.changeRequestMatches(
      idsOf("change_request"),
      query
    );
    const heldIds = (kind: RepoSearchHit["kind"]): string[] => [
      ...new Set([
        ...idsOf(kind),
        ...[...changeRequests.values()].flatMap((match) =>
          match.heldBy?.kind === kind ? [match.heldBy.entityId] : []
        )
      ])
    ];
    const wtIds = heldIds("worktree");
    const remoteBranchIds = heldIds("remote_branch");
    const localBranchIds = heldIds("local_branch");

    const marks = (n: number): string => Array(n).fill("?").join(",");
    const repoHits = new Map<string, RepoSearchHit>();
    if (repoIds.length > 0) {
      const rows = this.db
        .prepare(
          `SELECT r.id, r.name, r.path, r.profile_id, r.pinned, p.name AS profile_name,
                  (SELECT COUNT(*) FROM worktrees w WHERE w.repo_id = r.id) AS wt_count
           FROM repos r JOIN profiles p ON p.id = r.profile_id
           WHERE r.id IN (${marks(repoIds.length)})`
        )
        .all(...repoIds) as {
        id: string;
        name: string;
        path: string;
        profile_id: string;
        pinned: number;
        profile_name: string;
        wt_count: number;
      }[];
      for (const r of rows) {
        repoHits.set(r.id, {
          kind: "repo",
          repoId: r.id,
          name: r.name,
          path: r.path,
          profileId: r.profile_id,
          profileName: r.profile_name,
          worktreeCount: r.wt_count,
          pinned: r.pinned === 1
        });
      }
    }

    const wtHits = new Map<string, RepoSearchHit>();
    if (wtIds.length > 0) {
      const rows = this.db
        .prepare(
          `SELECT w.id, w.branch, w.path, ${PINNED_WORKTREE_SQL} AS pinned, r.id AS repo_id, r.name AS repo_name,
                  r.profile_id, p.name AS profile_name,
                  ${prSummarySelect("pr")}
           FROM worktrees w
           JOIN repos r ON r.id = w.repo_id
           JOIN profiles p ON p.id = r.profile_id
           LEFT JOIN branch_pr pr
             ON pr.repo_id = w.repo_id AND pr.branch = w.branch
           WHERE w.id IN (${marks(wtIds.length)})`
        )
        .all(...wtIds) as {
        id: string;
        branch: string;
        path: string;
        pinned: number;
        repo_id: string;
        repo_name: string;
        profile_id: string;
        profile_name: string;
        pr_number: number | null;
        pr_url: string | null;
        pr_title: string | null;
        pr_state: string | null;
        pr_is_draft: number | null;
      }[];
      for (const w of rows) {
        const hit: RepoSearchHit = {
          kind: "worktree",
          repoId: w.repo_id,
          name: w.branch,
          path: w.path,
          profileId: w.profile_id,
          profileName: w.profile_name,
          worktreeCount: 0,
          pinned: w.pinned === 1,
          worktreeId: w.id,
          repoName: w.repo_name
        };
        const pr = prSummaryFromRow(w as unknown as Record<string, unknown>);
        if (pr !== undefined) hit.pr = pr;
        wtHits.set(w.id, hit);
      }
    }

    const remoteBranchHits = new Map<string, RepoSearchHit>();
    if (remoteBranchIds.length > 0) {
      const rows = this.db
        .prepare(
          `SELECT b.id, b.repo_id, b.name, b.full_name, b.remote_name,
                  r.name AS repo_name, r.path, r.profile_id,
                  p.name AS profile_name
           FROM remote_branches b
           JOIN repos r ON r.id = b.repo_id
           JOIN profiles p ON p.id = r.profile_id
           WHERE b.id IN (${marks(remoteBranchIds.length)})`
        )
        .all(...remoteBranchIds) as {
        id: string;
        repo_id: string;
        name: string;
        full_name: string;
        remote_name: string;
        repo_name: string;
        path: string;
        profile_id: string;
        profile_name: string;
      }[];
      // Only a same-repository head on the remote that listed it: a
      // same-named branch on another remote is somebody else's. A row with
      // no state row yet (carried across 0039) was origin's.
      const openForHead = this.db.prepare(
        `SELECT ${openPrSelect("o")} FROM repo_open_pr o
           LEFT JOIN repo_open_pr_state s
             ON s.repo_id = o.repo_id AND s.forge_repo = o.forge_repo
          WHERE o.repo_id = ? AND o.head_ref = ? AND o.head_repo_path IS NULL
            AND COALESCE(s.remote, 'origin') = ?
          ORDER BY COALESCE(o.updated_at, o.opened_at, 0) DESC
          LIMIT 1`
      );
      for (const branch of rows) {
        const hit: RepoSearchHit = {
          kind: "remote_branch",
          repoId: branch.repo_id,
          name: branch.name,
          path: branch.path,
          profileId: branch.profile_id,
          profileName: branch.profile_name,
          worktreeCount: 0,
          pinned: false,
          repoName: branch.repo_name,
          remoteRef: branch.full_name,
          remoteName: branch.remote_name
        };
        const row = openForHead.get(branch.repo_id, branch.name, branch.remote_name) as
          | Record<string, unknown>
          | undefined;
        const pr = row === undefined ? undefined : openPrFromRow(row);
        if (pr !== undefined) hit.pr = pr;
        remoteBranchHits.set(branch.id, hit);
      }
    }

    const localBranchHits = new Map<string, RepoSearchHit>();
    if (localBranchIds.length > 0) {
      const rows = this.db
        .prepare(
          `SELECT b.id, b.repo_id, b.name,
                  r.name AS repo_name, r.path, r.profile_id,
                  p.name AS profile_name,
                  EXISTS (
                    SELECT 1 FROM pinned_branches pb
                    WHERE pb.repo_id = b.repo_id AND pb.branch = b.name
                  ) AS pinned,
                  ${prSummarySelect("pr")}
           FROM local_branches b
           JOIN repos r ON r.id = b.repo_id
           JOIN profiles p ON p.id = r.profile_id
           LEFT JOIN branch_pr pr
             ON pr.repo_id = b.repo_id AND pr.branch = b.name
           WHERE b.id IN (${marks(localBranchIds.length)})`
        )
        .all(...localBranchIds) as {
        id: string;
        repo_id: string;
        name: string;
        repo_name: string;
        path: string;
        profile_id: string;
        profile_name: string;
        pinned: number;
      }[];
      for (const branch of rows) {
        const hit: RepoSearchHit = {
          kind: "local_branch",
          repoId: branch.repo_id,
          name: branch.name,
          path: branch.path,
          profileId: branch.profile_id,
          profileName: branch.profile_name,
          worktreeCount: 0,
          pinned: branch.pinned === 1,
          repoName: branch.repo_name
        };
        const pr = prSummaryFromRow(branch as unknown as Record<string, unknown>);
        if (pr !== undefined) hit.pr = pr;
        localBranchHits.set(branch.id, hit);
      }
    }

    // Emit in bm25 order; hydration misses (an index row whose entity vanished
    // mid-flight) are simply skipped. How directly a hit is NAMED by the query
    // is stronger intent than term frequency, though — see search-rank.ts:
    // without that promotion a branch containing the query tokens repeatedly
    // can outrank the literal branch the user pasted, and a checkout the user
    // named by its directory loses to any branch merely starting with the same
    // word.
    //
    // A change request answers as the ref holding its head, carrying the PR,
    // so the thing the user gets is the checkout, branch or remote ref they
    // would act on. A ref the query ALSO named directly is emitted once, at
    // whichever position came first.
    const hydrated = (
      kind: RepoSearchHit["kind"],
      entityId: string
    ): RepoSearchHit | undefined =>
      kind === "repo"
        ? repoHits.get(entityId)
        : kind === "worktree"
          ? wtHits.get(entityId)
          : kind === "remote_branch"
            ? remoteBranchHits.get(entityId)
            : kind === "local_branch"
              ? localBranchHits.get(entityId)
              : undefined;
    const out: RepoSearchHit[] = [];
    const emitted = new Set<RepoSearchHit>();
    for (const m of unique) {
      let hit: RepoSearchHit | undefined;
      if (m.kind === "change_request") {
        const match = changeRequests.get(m.entity_id);
        if (match === undefined) continue;
        const held =
          match.heldBy === null
            ? undefined
            : hydrated(match.heldBy.kind, match.heldBy.entityId);
        if (held !== undefined && held.pr === undefined && match.hit.pr !== undefined) {
          held.pr = match.hit.pr;
        }
        hit = held ?? match.hit;
      } else {
        hit = hydrated(m.kind, m.entity_id);
      }
      if (hit === undefined || emitted.has(hit)) continue;
      emitted.add(hit);
      out.push(hit);
    }
    return rankSearchHits(out, query);
  }

  /**
   * Hydrate matched `change_request` index rows (the `repo_open_pr` row id),
   * keeping only those the query named for a reason of their own, and find
   * the ref in this checkout that holds each one's head.
   *
   * A head in a repository this checkout has a remote on — the listing one,
   * or another listed one (your fork, for a PR sent to the original) — is
   * looked up by name, worktree first, then that remote's tracking ref: the
   * order the derived branch tables already imply, since `local_branches`
   * drops anything checked out and `remote_branches` anything with a local
   * branch. Which remote is which comes from the state rows the last refresh
   * wrote; a row from before 0039 has none and was origin's. Any other
   * fork's head is only ever the product's numbered branch (`pr/121`).
   */
  private changeRequestMatches(
    entityIds: string[],
    query: string
  ): Map<string, ChangeRequestMatch> {
    const out = new Map<string, ChangeRequestMatch>();
    if (entityIds.length === 0) return out;
    const read = this.db.prepare(
      `SELECT ${openPrSelect("o")}, o.repo_id AS repo_id,
              COALESCE(listed.remote, 'origin') AS listed_remote,
              CASE WHEN o.head_forge_repo IS NULL
                   THEN COALESCE(listed.remote, 'origin')
                   ELSE head.remote END AS head_remote,
              r.name AS repo_name, r.path, r.profile_id, p.name AS profile_name
         FROM repo_open_pr o
         JOIN repos r ON r.id = o.repo_id
         JOIN profiles p ON p.id = r.profile_id
         LEFT JOIN repo_open_pr_state listed
           ON listed.repo_id = o.repo_id AND listed.forge_repo = o.forge_repo
         LEFT JOIN repo_open_pr_state head
           ON head.repo_id = o.repo_id AND head.forge_repo = o.head_forge_repo
        WHERE o.id = ?`
    );
    const worktreeFor = this.db.prepare(
      "SELECT id FROM worktrees WHERE repo_id = ? AND branch = ? LIMIT 1"
    );
    const localFor = this.db.prepare(
      "SELECT id FROM local_branches WHERE repo_id = ? AND name = ? LIMIT 1"
    );
    const remoteFor = this.db.prepare(
      `SELECT id FROM remote_branches
        WHERE repo_id = ? AND remote_name = ? AND name = ? LIMIT 1`
    );
    const idOf = (row: unknown): string | null =>
      (row as { id: string } | undefined)?.id ?? null;
    for (const entityId of entityIds) {
      const id = Number(entityId);
      if (!Number.isSafeInteger(id)) continue;
      const row = read.get(id) as
        | (Record<string, unknown> & {
            repo_id: string;
            listed_remote: string;
            head_remote: string | null;
            repo_name: string;
            path: string;
            profile_id: string;
            profile_name: string;
          })
        | undefined;
      const pr = row === undefined ? undefined : openPrFromRow(row);
      if (row === undefined || pr === undefined) continue;
      if (!changeRequestAnswersQuery(pr, row.repo_name, query)) continue;
      const repoId = row.repo_id;
      const headRemote = row.head_remote;
      const branch =
        headRemote === null
          ? pr.forge === undefined
            ? null
            : changeRequestLocalBranch(pr.forge, pr.number, row.listed_remote)
          : (pr.headRefName ?? null);
      let heldBy: ChangeRequestMatch["heldBy"] = null;
      if (branch !== null) {
        const worktree = idOf(worktreeFor.get(repoId, branch));
        const local = worktree === null ? idOf(localFor.get(repoId, branch)) : null;
        const remote =
          worktree === null && local === null && headRemote !== null
            ? idOf(remoteFor.get(repoId, headRemote, branch))
            : null;
        heldBy =
          worktree !== null
            ? { kind: "worktree", entityId: worktree }
            : local !== null
              ? { kind: "local_branch", entityId: local }
              : remote !== null
                ? { kind: "remote_branch", entityId: remote }
                : null;
      }
      out.set(entityId, {
        hit: {
          kind: "change_request",
          repoId,
          name: pr.title,
          path: row.path,
          profileId: row.profile_id,
          profileName: row.profile_name,
          worktreeCount: 0,
          pinned: false,
          repoName: row.repo_name,
          pr
        },
        heldBy
      });
    }
    return out;
  }

  /** Whether a search in `profileId` (every profile when null) can meet a
   *  hidden repository: an entry in scope whose folder is still indexed. */
  private anyHiddenRepos(profileId: ProfileId | null): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM hidden_repos h
           JOIN repos r ON r.profile_id = h.profile_id AND r.path = h.path
           WHERE ? IS NULL OR h.profile_id = ? LIMIT 1`
        )
        .get(profileId, profileId) !== undefined
    );
  }

  /** The overlay's empty-query state: all repos, pinned first, alphabetical. */
  private browseRepos(scope: SearchScope = EVERY_PROFILE): RepoSearchHit[] {
    const only = scope.allProfiles ? null : scope.profileId;
    const rows = this.db
      .prepare(
        // Scoped in SQL for the same reason the search is: this list is capped
        // at 50, and another profile's pinned repos would otherwise take the
        // slots before this profile's own repos are reached.
        `SELECT r.id, r.name, r.path, r.profile_id, r.pinned, p.name AS profile_name,
                (SELECT COUNT(*) FROM worktrees w WHERE w.repo_id = r.id) AS wt_count
         FROM repos r JOIN profiles p ON p.id = r.profile_id
         WHERE (? IS NULL OR r.profile_id = ?) AND ${visibleRepoSql("r")}
         ORDER BY r.profile_id = ? DESC, r.pinned DESC,
                  r.name COLLATE NOCASE, r.name LIMIT 50`
      )
      .all(only, only, scope.profileId) as {
      id: string;
      name: string;
      path: string;
      profile_id: string;
      pinned: number;
      profile_name: string;
      wt_count: number;
    }[];
    return rows.map((r) => ({
      kind: "repo",
      repoId: r.id,
      name: r.name,
      path: r.path,
      profileId: r.profile_id,
      profileName: r.profile_name,
      worktreeCount: r.wt_count,
      pinned: r.pinned === 1
    }));
  }

  private repoFromRow(
    r: RepoRow,
    // `null` means a batch read already answered "this repo has none";
    // `undefined` means nothing looked yet. Collapsing the two made every
    // repository without an identity cost its own query, which is the N+1
    // the batch read exists to remove.
    identity?: RepoIdentityRow | null,
    batchedWorktrees?: WorktreeRow[],
    batchedPinnedBranches?: string[]
  ): Repo {
    const rawWorktrees =
      batchedWorktrees !== undefined
        ? batchedWorktrees
        : (this.db
            .prepare(
              `SELECT w.id, w.repo_id, w.branch, w.path, w.is_primary,
                      ${PINNED_WORKTREE_SQL} AS pinned,
                      w.missing, w.locked, w.custom_order AS custom_order,
                      s.dirty AS dirty, s.ahead AS ahead, s.behind AS behind,
                      s.has_upstream AS has_upstream,
                      s.behind_default AS behind_default,
                      s.default_branch AS default_branch,
                      s.merged_into_default AS merged_into_default,
                      s.diverged_from_default AS diverged_from_default,
                      s.is_default_branch AS is_default_branch,
                      s.last_activity_at AS last_activity_at,
                      s.last_authored_at AS last_authored_at,
                      s.head AS head,
                      s.upstream_gone AS upstream_gone,
                      s.source_remote AS source_remote,
                      s.source_label AS source_label,
                      s.source_parent AS source_parent,
                      s.source_ahead AS source_ahead,
                      s.source_behind AS source_behind,
                      ${prSummarySelect("p")}
               FROM worktrees w
               LEFT JOIN worktree_state s ON s.worktree_id = w.id
               LEFT JOIN branch_pr p ON p.repo_id = w.repo_id AND p.branch = w.branch
               WHERE w.repo_id = ?
               ORDER BY (w.custom_order IS NULL), w.custom_order, w.is_primary DESC,
                        w.branch COLLATE NOCASE, w.branch`
            )
            .all(r.id) as WorktreeRow[]);
    const worktrees = rawWorktrees.map((w): Worktree => {
      // A gone checkout has nothing dirty, ahead, behind or merged — the
      // cached counts are what was true before it went, and reading them as
      // live is exactly the stale green badge this flag exists to retire.
      // Zero them here, in the one place every sidebar consumer reads (rows,
      // lenses, bulk sync), the same way `rowToState` zeroes the header's
      // snapshot, and keep the cached row so a remounted volume resumes.
      const missing = w.missing === 1;
      const wt: Worktree = {
        id: w.id,
        repoId: w.repo_id,
        branch: w.branch,
        path: w.path,
        dirty: missing ? 0 : (w.dirty ?? 0),
        ahead: missing ? 0 : (w.ahead ?? 0),
        behind: missing ? 0 : (w.behind ?? 0),
        behindDefault: missing ? 0 : (w.behind_default ?? 0),
        defaultBranch: w.default_branch ?? "",
        mergedIntoDefault: !missing && w.merged_into_default === 1,
        divergedFromDefault: !missing && w.diverged_from_default === 1,
        isDefaultBranch: w.is_default_branch === 1,
        pinned: w.pinned === 1,
        isPrimary: w.is_primary === 1
      };
      if (missing) wt.missing = true;
      if (w.locked === 1) wt.locked = true;
      const tracking = missing ? undefined : trackingFromWorktreeState(w);
      if (tracking !== undefined) wt.tracking = tracking;
      if (w.last_activity_at !== null) wt.lastActivityAt = w.last_activity_at;
      // A gone checkout is no longer work of yours to focus on.
      if (!missing && w.last_authored_at !== null) wt.lastAuthoredAt = w.last_authored_at;
      if (!missing && w.head !== null && w.head !== "") wt.head = w.head;
      const source = missing ? undefined : forkSourceFromRow(w);
      if (source !== undefined) wt.source = source;
      if (w.custom_order !== null) wt.order = w.custom_order;
      const pr = prSummaryFromRow(w as unknown as Record<string, unknown>);
      if (pr !== undefined) {
        wt.pr = pr;
      }
      return wt;
    });
    const repo: Repo = {
      id: r.id,
      name: r.name,
      path: r.path,
      profileId: r.profile_id,
      pinned: r.pinned === 1,
      worktrees
    };
    if (r.tracked === 1) repo.hasTrackedBranches = true;
    if (r.custom_order !== null) repo.order = r.custom_order;
    if (typeof r.root_commit === "string" && r.root_commit !== "") repo.rootCommit = r.root_commit;
    // Pinned branches nothing has checked out. A held one is already
    // represented by its worktree, which reads as pinned.
    const held = new Set(worktrees.map((wt) => wt.branch));
    const rawPinned =
      batchedPinnedBranches !== undefined
        ? batchedPinnedBranches
        : (
            this.db
              .prepare(
                "SELECT branch FROM pinned_branches WHERE repo_id = ? ORDER BY branch COLLATE NOCASE, branch"
              )
              .all(r.id) as { branch: string }[]
          ).map((row) => row.branch);
    const pinnedBranches = rawPinned.filter((branch) => !held.has(branch));
    if (pinnedBranches.length > 0) repo.pinnedBranches = pinnedBranches;
    // Attached here rather than fetched by the renderer: the identity marks
    // sit on every repo row, so they have to arrive with the first
    // `repo:list` or the sidebar paints once without them and again a moment
    // later. `identity` is passed in so a list read costs one query for the
    // whole profile rather than one prepare+get per repository.
    const row = identity === undefined ? this.identityRow(r.id) : identity;
    if (row !== undefined && row !== null) {
      repo.identity = repoIdentityFromRow(row);
    }
    return repo;
  }

  private identityRow(repoId: string): RepoIdentityRow | undefined {
    return this.db
      .prepare(
        `SELECT repo_id, host, hostname, owner, name, visibility,
                parent_slug, parent_url, root_slug, root_url, fetched_at
         FROM repo_identity WHERE repo_id = ?`
      )
      .get(repoId) as RepoIdentityRow | undefined;
  }

  /** Every stored identity for one profile, keyed by repo id. */
  private identityRows(
    profileId: ProfileId,
    repoIds?: readonly string[]
  ): Map<string, RepoIdentityRow> {
    const rows = this.db
      .prepare(
        `SELECT i.repo_id, i.host, i.hostname, i.owner, i.name, i.visibility,
                i.parent_slug, i.parent_url, i.root_slug, i.root_url,
                i.remote_hosts, i.viewer_can_push, i.fetched_at
         FROM repo_identity i
         JOIN repos r ON r.id = i.repo_id
         WHERE r.profile_id = ?
           ${repoIds === undefined ? "" : `AND r.id IN (${repoIds.map(() => "?").join(", ")})`}`
      )
      .all(profileId, ...(repoIds ?? [])) as RepoIdentityRow[];
    return new Map(rows.map((row) => [row.repo_id, row]));
  }

  /** Batched worktree+state+PR rows for one profile (avoids N+1 in `listRepos`). */
  private worktreeRowsByRepo(
    profileId: ProfileId,
    repoIds?: readonly string[]
  ): Map<string, WorktreeRow[]> {
    const rows = this.db
      .prepare(
        `SELECT w.id, w.repo_id, w.branch, w.path, w.is_primary,
                ${PINNED_WORKTREE_SQL} AS pinned,
                w.missing, w.locked, w.custom_order AS custom_order,
                s.dirty AS dirty, s.ahead AS ahead, s.behind AS behind,
                s.has_upstream AS has_upstream,
                s.behind_default AS behind_default,
                s.default_branch AS default_branch,
                s.merged_into_default AS merged_into_default,
                s.diverged_from_default AS diverged_from_default,
                s.is_default_branch AS is_default_branch,
                s.last_activity_at AS last_activity_at,
                s.last_authored_at AS last_authored_at,
                s.head AS head,
                s.upstream_gone AS upstream_gone,
                s.source_remote AS source_remote,
                s.source_label AS source_label,
                s.source_parent AS source_parent,
                s.source_ahead AS source_ahead,
                s.source_behind AS source_behind,
                ${prSummarySelect("p")}
         FROM worktrees w
         JOIN repos r ON r.id = w.repo_id
         LEFT JOIN worktree_state s ON s.worktree_id = w.id
         LEFT JOIN branch_pr p ON p.repo_id = w.repo_id AND p.branch = w.branch
         WHERE r.profile_id = ?
           ${repoIds === undefined ? "" : `AND r.id IN (${repoIds.map(() => "?").join(", ")})`}
         ORDER BY w.repo_id, (w.custom_order IS NULL), w.custom_order, w.is_primary DESC,
                  w.branch COLLATE NOCASE, w.branch`
      )
      .all(profileId, ...(repoIds ?? [])) as WorktreeRow[];
    const byRepo = new Map<string, WorktreeRow[]>();
    for (const row of rows) {
      const list = byRepo.get(row.repo_id) ?? [];
      list.push(row);
      byRepo.set(row.repo_id, list);
    }
    return byRepo;
  }

  /** Batched pinned branches for one profile (avoids N+1 in `listRepos`). */
  private pinnedBranchesByRepo(
    profileId: ProfileId,
    repoIds?: readonly string[]
  ): Map<string, string[]> {
    const rows = this.db
      .prepare(
        `SELECT pb.repo_id, pb.branch
         FROM pinned_branches pb
         JOIN repos r ON r.id = pb.repo_id
         WHERE r.profile_id = ?
           ${repoIds === undefined ? "" : `AND r.id IN (${repoIds.map(() => "?").join(", ")})`}
         ORDER BY pb.repo_id, pb.branch COLLATE NOCASE, pb.branch`
      )
      .all(profileId, ...(repoIds ?? [])) as { repo_id: string; branch: string }[];
    const byRepo = new Map<string, string[]>();
    for (const row of rows) {
      const list = byRepo.get(row.repo_id) ?? [];
      list.push(row.branch);
      byRepo.set(row.repo_id, list);
    }
    return byRepo;
  }

  private upsertRepoRow(
    id: string,
    profileId: string,
    name: string,
    path: string,
    source: "scan" | "manual"
  ): void {
    // Assigning even the same name fires SQLite's UPDATE OF name triggers,
    // which rewrite the search entries for every branch in the repository.
    const seen = this.db
      .prepare(
        `UPDATE repos SET source = ?, last_seen_at = datetime('now')
         WHERE id = ? AND profile_id = ? AND name = ?`
      )
      .run(source, id, profileId, name);
    if (seen.changes > 0) return;

    this.db
      .prepare(
        `INSERT INTO repos (id, profile_id, name, path, source, last_seen_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           profile_id = excluded.profile_id,
           name = excluded.name,
           source = excluded.source,
           last_seen_at = datetime('now')`
      )
      .run(id, profileId, name, path, source);
  }

  private syncWorktrees(repoId: string, worktrees: Worktree[]): void {
    const seen: string[] = [];
    // repo_id is reclaimed on conflict: the repo currently listing a path owns
    // it. Without this, a row minted under an older/wrong repo (e.g. a linked
    // worktree once indexed as its own repo) stays stranded there forever.
    const stmt = this.db.prepare(
      `INSERT INTO worktrees (id, repo_id, branch, path, is_primary, missing,
                              locked, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         repo_id = excluded.repo_id,
         branch = excluded.branch,
         is_primary = excluded.is_primary,
         missing = excluded.missing,
         locked = excluded.locked,
         last_seen_at = datetime('now')`
    );
    for (const w of worktrees) {
      const id = hashId(w.path);
      seen.push(id);
      stmt.run(
        id,
        repoId,
        w.branch,
        w.path,
        w.isPrimary ? 1 : 0,
        w.missing === true ? 1 : 0,
        w.locked === true ? 1 : 0
      );
    }
    if (seen.length === 0) {
      this.db.prepare("DELETE FROM worktrees WHERE repo_id = ?").run(repoId);
      return;
    }
    const placeholders = seen.map(() => "?").join(",");
    this.db
      .prepare(
        `DELETE FROM worktrees WHERE repo_id = ? AND id NOT IN (${placeholders})`
      )
      .run(repoId, ...seen);
  }

  private async listIndexedBranches(cwd: string): Promise<Result<IndexedBranches>> {
    const sequence = ++this.branchListingSequence;
    // Parse remote-tracking refs and index them against the same list of names.
    const remotes = listRemoteNames(this.git, cwd);
    const [branches, remoteNames] = await Promise.all([
      listBranches(this.git, cwd, remotes),
      remotes
    ]);
    if (!branches.ok) return branches;
    if (!remoteNames.ok) return remoteNames;
    return ok({ sequence, branches: branches.value, remoteNames: remoteNames.value });
  }

  private async syncWorktreeIndex(
    repoId: string,
    path: string,
    worktrees: Worktree[],
    listing: IndexedBranches | null,
    options: {
      signal?: AbortSignal | undefined;
      saveRepo?: () => void;
      refreshReleased?: boolean;
    } = {}
  ): Promise<Result<void>> {
    const { signal, saveRepo, refreshReleased } = options;
    return this.withBranchIndexTurn(repoId, async () => {
      signal?.throwIfAborted();
      const stale = listing !== null && this.isStaleBranchListing(repoId, listing);
      let releasedBranches: string[] = [];
      if (refreshReleased || stale) {
        // An older listing cannot be replayed, but changing checkouts still
        // changes which local refs need their own search row. Verify releases
        // after taking the turn so a queued refresh cannot undo a ref deletion.
        const released = await this.listReleasedBranches(repoId, path, worktrees, signal);
        signal?.throwIfAborted();
        if (released.ok) releasedBranches = released.value;
        else if (refreshReleased) return released;
      }
      this.db.transaction(() => {
        saveRepo?.();
        this.syncWorktrees(repoId, worktrees);
        if (releasedBranches.length > 0) {
          const insertReleased = this.db.prepare(`
            INSERT INTO local_branches (id, repo_id, name, full_name)
            VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
          `);
          for (const branch of releasedBranches) {
            const fullName = `refs/heads/${branch}`;
            insertReleased.run(`${repoId}:${fullName}`, repoId, branch, fullName);
          }
        }
        this.db.prepare(`DELETE FROM local_branches
          WHERE repo_id = ? AND name IN (
            SELECT branch FROM worktrees WHERE repo_id = ?
          )`).run(repoId, repoId);
      })();
      if (listing !== null && !stale) await this.reconcileBranchIndex(repoId, listing, signal);
      return ok(undefined);
    });
  }

  private async listReleasedBranches(
    repoId: string,
    path: string,
    worktrees: Worktree[],
    signal?: AbortSignal
  ): Promise<Result<string[]>> {
    const checkedOut = new Set(worktrees.map((wt) => wt.branch));
    const released = this.db
      .prepare<[string], string>(
        "SELECT DISTINCT branch FROM worktrees WHERE repo_id = ? AND branch <> ''"
      )
      .pluck()
      .all(repoId)
      .filter((branch) => !checkedOut.has(branch));
    const verified: string[] = [];
    // Bound argv size and verify only the refs that lost their checkout.
    for (let offset = 0; offset < released.length; offset += BRANCH_WRITE_CHUNK_SIZE) {
      const batch = released.slice(offset, offset + BRANCH_WRITE_CHUNK_SIZE);
      const args = [
        "for-each-ref", "--format=%(refname)", "--",
        ...batch.map((branch) => `refs/heads/${branch}`)
      ];
      const raw = await this.git(args, path, signal === undefined ? undefined : { signal });
      if (!raw.ok) return raw;
      const checked = requireExit0(raw.value, args);
      if (!checked.ok) return checked;
      const existing = new Set(checked.value.stdout.trim().split(/\r?\n/));
      // for-each-ref patterns also match descendants; accept exact refs only.
      verified.push(...batch.filter((branch) => existing.has(`refs/heads/${branch}`)));
    }
    return ok(verified);
  }

  private isStaleBranchListing(repoId: string, listing: IndexedBranches): boolean {
    return listing.sequence < (this.branchIndexSequences.get(repoId) ?? 0);
  }

  private async syncBranchIndexChunked(repoId: string, listing: IndexedBranches): Promise<void> {
    await this.withBranchIndexTurn(repoId, async () => {
      if (this.isStaleBranchListing(repoId, listing)) return;
      await this.reconcileBranchIndex(repoId, listing);
    });
  }

  /**
   * Refresh both derived branch tables for one repo from a single ref listing:
   * remote-only branches (0019) and local branches no worktree has checked out
   * (0022). Chunked writes keep the main process responsive on repos with
   * thousands of refs; the shared completion marker covers both tables.
   */
  private async reconcileBranchIndex(
    repoId: string,
    { sequence, branches, remoteNames }: IndexedBranches,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    // Record this listing before its first chunk so older listings stay
    // stale if it is cancelled partway through.
    this.branchIndexSequences.set(repoId, sequence);
    await this.syncRemoteBranchRows(repoId, branches, remoteNames, signal);
    signal?.throwIfAborted();
    await this.syncLocalBranchRows(repoId, branches, signal);
    signal?.throwIfAborted();
    this.markRemoteBranchesIndexed(repoId);
  }

  private async withBranchIndexTurn<T>(
    repoId: string,
    reconcile: () => Promise<T>
  ): Promise<T> {
    // Compare against the rows left by the previous turn, including its deletes.
    // Git listings and writes for other repositories can still overlap.
    const previous = this.branchIndexTurns.get(repoId) ?? Promise.resolve();
    const turn = previous.then(reconcile);
    const tail = turn.then(() => undefined, () => undefined);
    this.branchIndexTurns.set(repoId, tail);
    try {
      return await turn;
    } finally {
      if (this.branchIndexTurns.get(repoId) === tail) {
        this.branchIndexTurns.delete(repoId);
      }
    }
  }

  private async syncRemoteBranchRows(
    repoId: string,
    branches: BranchRef[],
    remoteNames: string[],
    signal?: AbortSignal
  ): Promise<void> {
    const localNames = new Set(
      branches.filter((branch) => !branch.isRemote).map((branch) => branch.name)
    );
    const rows: DerivedBranchValues[] = [];
    const remotePrefixes = remoteNames
      .slice()
      .sort((left, right) => right.length - left.length)
      .map((remoteName) => ({ remoteName, prefix: `${remoteName}/` }));
    for (const branch of branches) {
      if (!branch.isRemote) continue;
      const remote = remotePrefixes.find(({ prefix }) =>
        branch.name.startsWith(prefix)
      );
      if (remote === undefined) continue;
      const { remoteName, prefix } = remote;
      const name = branch.name.slice(prefix.length);
      if (name === "") continue;
      if (localNames.has(name)) continue;
      const fullName = `refs/remotes/${branch.name}`;
      rows.push([`${repoId}:${fullName}`, repoId, name, fullName, remoteName]);
    }

    await this.replaceDerivedBranchRows(
      "remote_branches",
      repoId,
      rows,
      `INSERT INTO remote_branches (id, repo_id, name, full_name, remote_name)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         repo_id = excluded.repo_id,
         name = excluded.name,
         full_name = excluded.full_name,
         remote_name = excluded.remote_name
       WHERE remote_branches.repo_id <> excluded.repo_id
          OR remote_branches.name <> excluded.name
          OR remote_branches.full_name <> excluded.full_name
          OR remote_branches.remote_name <> excluded.remote_name`,
      signal
    );
  }

  /**
   * Local branches with no worktree of their own. A branch that IS checked out
   * already has a kind='worktree' row in the FTS index — indexing it here too
   * would put the same branch in the palette twice, so those are skipped.
   *
   * The exclusion reads the worktrees table rather than git because that table
   * IS the set of kind='worktree' rows we are deduplicating against: agreeing
   * with it is what keeps a branch to exactly one hit, even when it has drifted
   * from the repo on disk. Callers that re-list worktrees (rescanProfile,
   * indexRepoAt, refreshRepoWorktrees) do so before calling in, so they dedupe
   * against fresh rows; the ref-only callers (refreshRepoRemoteBranches,
   * hydrateRemoteBranches) dedupe against the app's current view, which is
   * exactly what the palette is showing.
   */
  private async syncLocalBranchRows(
    repoId: string,
    branches: BranchRef[],
    signal?: AbortSignal
  ): Promise<void> {
    const checkedOut = new Set(
      (
        this.db
          .prepare("SELECT branch FROM worktrees WHERE repo_id = ?")
          .all(repoId) as { branch: string }[]
      ).map((row) => row.branch)
    );
    const rows: DerivedBranchValues[] = [];
    for (const branch of branches) {
      if (branch.isRemote) continue;
      if (branch.name === "") continue;
      if (checkedOut.has(branch.name)) continue;
      const fullName = `refs/heads/${branch.name}`;
      rows.push([`${repoId}:${fullName}`, repoId, branch.name, fullName]);
    }

    // The listing is the whole truth about which branches exist, so a pin on a
    // branch git no longer has (deleted or renamed elsewhere) is dropped here.
    const existing = new Set(
      branches.filter((b) => !b.isRemote).map((b) => b.name)
    );
    const stale = (
      this.db
        .prepare("SELECT branch FROM pinned_branches WHERE repo_id = ?")
        .all(repoId) as { branch: string }[]
    ).filter((row) => !existing.has(row.branch));
    if (stale.length > 0) {
      const drop = this.db.prepare(
        "DELETE FROM pinned_branches WHERE repo_id = ? AND branch = ?"
      );
      this.db.transaction(() => {
        for (const row of stale) drop.run(repoId, row.branch);
      })();
    }

    await this.replaceDerivedBranchRows(
      "local_branches",
      repoId,
      rows,
      `INSERT INTO local_branches (id, repo_id, name, full_name)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         repo_id = excluded.repo_id,
         name = excluded.name,
         full_name = excluded.full_name
       WHERE local_branches.repo_id <> excluded.repo_id
          OR local_branches.name <> excluded.name
          OR local_branches.full_name <> excluded.full_name`,
      signal
    );
  }

  /**
   * Reconcile a derived branch table with one repo's listing: chunked inserts
   * and metadata updates, then deletes of whatever the listing no longer contains
   * (a deleted branch, a removed remote, a branch that just gained a
   * worktree). Yielding between chunks keeps a repo with thousands of refs
   * from blocking IPC; each chunk is its own transaction, so the FTS triggers
   * commit alongside the rows they mirror.
   */
  private async replaceDerivedBranchRows(
    table: "remote_branches" | "local_branches",
    repoId: string,
    rows: DerivedBranchValues[],
    upsertSql: string,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const current = this.db
      .prepare<[string], StoredDerivedBranch>(
        `SELECT id, name, full_name${table === "remote_branches" ? ", remote_name" : ""}
         FROM ${table} WHERE repo_id = ?`
      )
      .raw()
      .all(repoId);
    const byId = new Map(current.map((row) => [row[0], row]));
    const changed: DerivedBranchValues[] = [];
    for (const args of rows) {
      const [id, , name, fullName, remoteName] = args;
      const stored = byId.get(id);
      byId.delete(id);
      if (stored === undefined || stored[1] !== name ||
          stored[2] !== fullName || stored[3] !== remoteName) {
        changed.push(args);
      }
    }
    const stale = [...byId.keys()];
    if (changed.length > 0) {
      const upsert = this.db.prepare(upsertSql);
      for (
        let offset = 0;
        offset < changed.length;
        offset += this.branchWriteChunkSize
      ) {
        signal?.throwIfAborted();
        const chunk = changed.slice(offset, offset + this.branchWriteChunkSize);
        this.db.transaction(() => {
          for (const args of chunk) upsert.run(...args);
        })();
        await this.yieldToEventLoop();
      }
    }

    for (
      let offset = 0;
      offset < stale.length;
      offset += this.branchWriteChunkSize
    ) {
      signal?.throwIfAborted();
      const chunk = stale.slice(offset, offset + this.branchWriteChunkSize);
      const placeholders = chunk.map(() => "?").join(",");
      this.db.transaction(() => {
        this.db
          .prepare(
            `DELETE FROM ${table}
             WHERE repo_id = ? AND id IN (${placeholders})`
          )
          .run(repoId, ...chunk);
      })();
      await this.yieldToEventLoop();
    }
  }

  private markRemoteBranchesIndexed(repoId: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO remote_branch_index_state (repo_id)
           VALUES (?)`
        )
        .run(repoId);
      this.db
        .prepare("DELETE FROM remote_branch_hydration_retry WHERE repo_id = ?")
        .run(repoId);
    })();
  }

  private scheduleRemoteBranchHydrationRetry(repoId: string): void {
    this.db
      .prepare(
        `INSERT INTO remote_branch_hydration_retry (repo_id, retry_after_ms)
         VALUES (?, ?)
         ON CONFLICT(repo_id) DO UPDATE SET
           retry_after_ms = excluded.retry_after_ms`
      )
      .run(repoId, this.now() + this.hydrationRetryIntervalMs);
  }

  private markProfileScanned(profileId: ProfileId): void {
    this.db
      .prepare(
        `INSERT INTO profile_scan_state (profile_id, scanned_at_ms)
         VALUES (?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           scanned_at_ms = excluded.scanned_at_ms`
      )
      .run(profileId, this.now());
  }

  private recordScannedDirs(profileId: ProfileId, dirs: readonly string[]): void {
    this.db
      .prepare("DELETE FROM profile_scan_dirs WHERE profile_id = ?")
      .run(profileId);
    const insert = this.db.prepare(
      "INSERT INTO profile_scan_dirs (profile_id, dir) VALUES (?, ?)"
    );
    for (const dir of dirs) insert.run(profileId, dir);
  }

  private pruneScannedRepos(profileId: string, keepIds: string[]): { id: string }[] {
    const excludeKept = keepIds.length ? `AND id NOT IN (${keepIds.map(() => "?").join(",")})` : "";
    return this.db
      .prepare(
        `DELETE FROM repos WHERE profile_id = ? AND source = 'scan' ${excludeKept} RETURNING id`
      )
      .all(profileId, ...keepIds) as { id: string }[];
  }
}

/**
 * Whether a finished scan is strong enough evidence to prune on.
 *
 * A prune deletes `repos` rows, and everything keyed to `repos(id)` cascades
 * with them: the pin, the sort and custom order, the identity, the branch and
 * PR caches, the LFS notice. Re-discovering the same directory later re-inserts
 * a row under the same hashed id but rebuilds none of that, so a prune driven
 * by an incomplete scan is unrecoverable — the user's arrangement is simply
 * gone once the volume comes back.
 *
 * Two scans are too weak to prune on:
 *
 * - One where a root could not be listed at all (`rootReadable` false): an
 *   unmounted external volume, a share not mounted yet at login. `readdir`
 *   threw, discovery skipped the whole subtree, and the scan found nothing
 *   because it looked nowhere.
 * - One that resolved no repos at all while roots remain configured. Here the
 *   roots read fine but their contents did not — an empty mountpoint standing
 *   in for the share, or a `git` invocation that failed for every candidate.
 *   Emptying a profile wholesale is a large enough claim to want evidence for,
 *   and a scan with zero results supplies none.
 *
 * Clearing every root is the one deliberate way to reach zero, and it still
 * prunes: with no roots left there is nowhere to look, so the repos really are
 * out of scope (`ProfileService.setRoots` relies on this).
 */
function canPruneFromScan(
  profile: Profile,
  everyRootReadable: boolean,
  resolvedRepoCount: number
): boolean {
  if (!everyRootReadable) return false;
  return resolvedRepoCount > 0 || profile.roots.length === 0;
}

function worktreeShape(w: WorktreeInfo, isPrimary: boolean): Worktree {
  const shape: Worktree = {
    id: hashId(w.path),
    repoId: "",
    branch: w.branch,
    path: w.path,
    dirty: 0,
    ahead: 0,
    behind: 0,
    behindDefault: 0,
    defaultBranch: "",
    mergedIntoDefault: false,
    divergedFromDefault: false,
    isDefaultBranch: false,
    pinned: false,
    isPrimary
  };
  // Git's `prunable` line is git's own `.git`-link test, so for an unlocked
  // linked worktree it already answers what `checkoutExists` would — and git
  // paid for that stat in a child process. Git never reports a LOCKED
  // worktree prunable, though (that is what locking is for), so a locked
  // checkout on an unmounted drive would flip between the probe (gone) and
  // the re-index (fine) forever: ask the filesystem for those, and only
  // those — a synchronous stat here runs on the main thread for every
  // worktree of every repo in a rescan, and the locked-because-removable rows
  // are the few that can hang it. The primary was just listed successfully.
  if (w.prunable || (w.locked && !isPrimary && !checkoutExists(w.path))) {
    shape.missing = true;
  }
  if (w.locked) shape.locked = true;
  return shape;
}

/**
 * Depth-bounded scan for directories containing a `.git` entry.
 *
 * Reference implementation for the depth and skip rules, and the oracle
 * `scanRepoRoot`'s test compares against — not a production scanner. It cannot
 * tell an unreadable root from an empty one, so anything whose result feeds
 * `pruneScannedRepos` must use `scanRepoRoot` instead.
 */
export function findRepoDirs(
  root: string,
  maxDepth: number = MAX_SCAN_DEPTH
): string[] {
  const results: string[] = [];

  const walk = (dir: string, depth: number): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // A `.git` entry (dir or file) marks a repo/worktree — record it and do
    // not descend further into it.
    if (entries.some((e) => e.name === ".git")) {
      results.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (isScanSkippedDir(entry.name)) continue;
      walk(join(dir, entry.name), depth + 1);
    }
  };

  walk(root, 0);
  return results;
}

export type RootScan = {
  /** Directories under the root that hold a `.git` entry. */
  dirs: string[];
  /**
   * Whether the root itself could be listed. False means the scan looked
   * nowhere — an unmounted external volume, a network share not mounted yet
   * at login, a folder whose permission was revoked — which is a very
   * different claim from "this root holds no repos".
   */
  rootReadable: boolean;
};

/**
 * Non-blocking counterpart to `findRepoDirs`, used by startup rescans.
 * Directory IO happens off the main thread, and explicit bounded yields keep
 * Electron IPC responsive even when cached filesystem reads resolve in a tight
 * loop.
 *
 * Unreadable directories are skipped rather than thrown, so an empty result is
 * ambiguous on its own; `rootReadable` is what separates the two readings. See
 * `canPruneFromScan` for why the caller must not confuse them.
 */
export async function scanRepoRoot(
  root: string,
  maxDepth: number = MAX_SCAN_DEPTH,
  options: {
    yieldEvery?: number;
    yieldToEventLoop?: () => Promise<void>;
  } = {}
): Promise<RootScan> {
  const results: string[] = [];
  const pending: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  const yieldEvery = Math.max(1, options.yieldEvery ?? DISCOVERY_YIELD_EVERY);
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYieldToEventLoop;
  let visited = 0;
  let rootReadable = true;

  while (pending.length > 0) {
    const batch = pending.splice(-DISCOVERY_CONCURRENCY);
    const reads = await mapLimit(batch, DISCOVERY_CONCURRENCY, async (current) => {
      const entries = await readdir(current.dir, { withFileTypes: true }).catch(() => null);
      return { current, entries };
    });
    for (const { current, entries } of reads) {
      if (entries === null) {
        // Only the root is queued at depth 0, so this identifies it without
        // re-comparing paths the filesystem may normalise differently.
        if (current.depth === 0) rootReadable = false;
        continue;
      }

      visited += 1;
      if (entries.some((entry) => entry.name === ".git")) {
        results.push(current.dir);
      } else if (current.depth < maxDepth) {
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (isScanSkippedDir(entry.name)) continue;
          pending.push({
            dir: join(current.dir, entry.name),
            depth: current.depth + 1
          });
        }
      }

      if (visited % yieldEvery === 0) await yieldToEventLoop();
    }
  }

  return { dirs: results, rootReadable };
}

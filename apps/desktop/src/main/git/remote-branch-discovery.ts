import {
  err,
  isMergeQueueBranchName,
  ok,
  type DiscoveredRemoteBranch,
  type RemoteBranchDiscoveryFailure,
  type RemoteBranchDiscoveryResult,
  type Result
} from "@pwrgit/shared";
import { classifyAuthFailure } from "./auth-failure";
import {
  caseFoldingRefStore,
  includeUnresolvedTrackingRefs,
  parseRemoteBranchTips,
  parseTrackingRefs,
  standardFetchMapping,
  type LocalTrackingRef
} from "./bulk-fetch-collisions";
import {
  isMissingRemoteRefError,
  isSafeHeadRef,
  planTargetedReviewedFetch
} from "./bulk-targeted-fetch";
import {
  parseGitBoolean,
  readScopedConfiguration
} from "./checkout-config-variance";
import { NO_OPTIONAL_LOCKS, requireExit0, type GitExec } from "./dugite";
import { listRemoteEndpoints } from "./git-service";
import { mappedTrackingRefs } from "./tracking-refspec";

const HEADS = "refs/heads/";
const REMOTES = "refs/remotes/";
const DEFAULT_DISCOVERY_LIMIT = 100;
const MAX_DISCOVERY_LIMIT = 500;
export const ADVERTISED_BRANCH_CACHE_TTL_MS = 5 * 60_000;
const ADVERTISED_BRANCH_CACHE_MAX_ENTRIES = 32;

/** Filter a full unfetched snapshot by query, optional exclusions, and cap to `limit`. */
export function filterDiscoveredBranches(
  snapshot: {
    rows: readonly DiscoveredRemoteBranch[];
    remotesChecked: readonly string[];
    failures: readonly RemoteBranchDiscoveryFailure[];
  },
  options?: {
    query?: string;
    limit?: number;
    fromCache?: boolean;
    excludeTrackingRefs?: ReadonlySet<string>;
  }
): RemoteBranchDiscoveryResult {
  const needle = (options?.query ?? "").trim().toLowerCase();
  const limit = Math.max(
    1,
    Math.min(MAX_DISCOVERY_LIMIT, Math.trunc(options?.limit ?? DEFAULT_DISCOVERY_LIMIT))
  );
  const excluded = options?.excludeTrackingRefs;
  const unfetched =
    excluded === undefined || excluded.size === 0
      ? snapshot.rows
      : snapshot.rows.filter(
          (row) => row.trackingRef === undefined || !excluded.has(row.trackingRef)
        );
  const matching =
    needle === ""
      ? unfetched
      : unfetched.filter((row) =>
          row.qualifiedName.toLowerCase().includes(needle)
        );
  return {
    rows: matching.slice(0, limit),
    total: matching.length,
    unfetchedTotal: unfetched.length,
    remotesChecked: [...snapshot.remotesChecked],
    failures: [...snapshot.failures],
    ...(options?.fromCache === undefined ? {} : { fromCache: options.fromCache })
  };
}

type CachedDiscoveryEntry = {
  repoId: string;
  scope: string;
  cachedAt: number;
  rows: DiscoveredRemoteBranch[];
  remotesChecked: string[];
  failures: RemoteBranchDiscoveryFailure[];
};

/**
 * Bounded per-repository in-memory cache of advertised remote branch names + OIDs
 * (zero Git objects). Lets Cmd+K, Branch Switcher, and RepoRefsModal filter
 * recently discovered branch names locally in <1ms without re-running SSH/ls-remote.
 */
export class AdvertisedBranchCache {
  private readonly entries = new Map<string, CachedDiscoveryEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: { ttlMs?: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? ADVERTISED_BRANCH_CACHE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? ADVERTISED_BRANCH_CACHE_MAX_ENTRIES;
    // Monotonic clock avoids immortal entries on backward wall-clock jumps.
    this.now = options?.now ?? (() => performance.now());
  }

  private key(repoId: string, remote?: string): string {
    return `${repoId}\0${remote ?? "*"}`;
  }

  private readFreshEntry(key: string): CachedDiscoveryEntry | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    const elapsed = this.now() - entry.cachedAt;
    if (elapsed < 0 || elapsed >= this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    // Refresh recency for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  get(
    repoId: string,
    options?: {
      remote?: string;
      query?: string;
      limit?: number;
      excludeTrackingRefs?: ReadonlySet<string>;
    }
  ): RemoteBranchDiscoveryResult | null {
    const exact = this.readFreshEntry(this.key(repoId, options?.remote));
    if (exact !== null) {
      return filterDiscoveredBranches(exact, {
        ...(options?.query === undefined ? {} : { query: options.query }),
        ...(options?.limit === undefined ? {} : { limit: options.limit }),
        ...(options?.excludeTrackingRefs === undefined
          ? {}
          : { excludeTrackingRefs: options.excludeTrackingRefs }),
        fromCache: true
      });
    }
    // A single-remote query can reuse a fresh all-remotes ("*") snapshot when
    // that remote was already checked, avoiding a redundant ls-remote.
    if (options?.remote !== undefined) {
      const all = this.readFreshEntry(this.key(repoId, undefined));
      if (all !== null && all.remotesChecked.includes(options.remote)) {
        const remote = options.remote;
        return filterDiscoveredBranches(
          {
            rows: all.rows.filter((row) => row.remote === remote),
            remotesChecked: [remote],
            failures: all.failures.filter((failure) => failure.remote === remote)
          },
          {
            ...(options.query === undefined ? {} : { query: options.query }),
            ...(options.limit === undefined ? {} : { limit: options.limit }),
            ...(options.excludeTrackingRefs === undefined
              ? {}
              : { excludeTrackingRefs: options.excludeTrackingRefs }),
            fromCache: true
          }
        );
      }
    }
    return null;
  }

  put(
    repoId: string,
    remote: string | undefined,
    snapshot: {
      rows: readonly DiscoveredRemoteBranch[];
      remotesChecked: readonly string[];
      failures: readonly RemoteBranchDiscoveryFailure[];
    }
  ): void {
    const key = this.key(repoId, remote);
    this.entries.delete(key);
    this.entries.set(key, {
      repoId,
      scope: remote ?? "*",
      cachedAt: this.now(),
      rows: [...snapshot.rows],
      remotesChecked: [...snapshot.remotesChecked],
      failures: [...snapshot.failures]
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  markFetched(repoId: string, remote: string, branch: string): void {
    for (const entry of this.entries.values()) {
      if (entry.repoId !== repoId) continue;
      entry.rows = entry.rows.filter(
        (row) => !(row.remote === remote && row.name === branch)
      );
    }
  }

  invalidate(repoId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.repoId === repoId) this.entries.delete(key);
    }
  }
}

type RemoteFetchConfig = {
  name: string;
  fetchUrl: string;
  skipFetchAll: boolean;
  fetchSpecs: string[];
  standardMapping: boolean;
};

/** Read configured fetch remotes and their effective `fetch` / `skipFetchAll` config. */
async function readDiscoveryRemotes(
  git: GitExec,
  repoPath: string
): Promise<Result<RemoteFetchConfig[]>> {
  const [endpointsRes, scoped] = await Promise.all([
    listRemoteEndpoints(git, repoPath),
    readScopedConfiguration(git, repoPath)
  ]);
  if (!endpointsRes.ok) return endpointsRes;
  const config = scoped?.values ?? null;
  const remotes: RemoteFetchConfig[] = [];
  for (const endpoint of endpointsRes.value) {
    if (endpoint.fetchUrl === "") continue;
    let skipFetchAll = false;
    let fetchSpecs: string[];
    if (config !== null) {
      const rawSkip = config.get(`remote.${endpoint.name}.skipfetchall`)?.at(-1);
      if (rawSkip !== undefined) {
        const parsed = parseGitBoolean(rawSkip);
        if (parsed !== null) {
          skipFetchAll = parsed;
        } else {
          const exact = await git(
            ["config", "--bool", "--get", `remote.${endpoint.name}.skipFetchAll`],
            repoPath,
            NO_OPTIONAL_LOCKS
          );
          if (!exact.ok) return exact;
          skipFetchAll = exact.value.exitCode === 0 && exact.value.stdout.trim() === "true";
        }
      }
      fetchSpecs = (config.get(`remote.${endpoint.name}.fetch`) ?? []).filter(
        (value): value is string => value !== null
      );
    } else {
      const [skipRaw, fetchRaw] = await Promise.all([
        git(["config", "--bool", "--get", `remote.${endpoint.name}.skipFetchAll`], repoPath, NO_OPTIONAL_LOCKS),
        git(["config", "--null", "--get-all", `remote.${endpoint.name}.fetch`], repoPath, NO_OPTIONAL_LOCKS)
      ]);
      if (!skipRaw.ok) return skipRaw;
      if (!fetchRaw.ok) return fetchRaw;
      skipFetchAll = skipRaw.value.exitCode === 0 && skipRaw.value.stdout.trim() === "true";
      fetchSpecs = fetchRaw.value.exitCode === 0
        ? fetchRaw.value.stdout.split("\0").filter((value) => value !== "")
        : [];
    }
    remotes.push({
      name: endpoint.name,
      fetchUrl: endpoint.fetchUrl,
      skipFetchAll,
      fetchSpecs,
      standardMapping:
        fetchSpecs.length === 1 && fetchSpecs[0] === standardFetchMapping(endpoint.name)
    });
  }
  return ok(remotes);
}

/** Resolve the single safe local remote-tracking ref for `refs/heads/<branch>`. */
export function resolveTrackingDestination(
  remote: Pick<RemoteFetchConfig, "name" | "fetchSpecs" | "standardMapping">,
  branch: string
): string | undefined {
  const source = `${HEADS}${branch}`;
  if (!isSafeHeadRef(source) || branch === "HEAD") return undefined;
  if (remote.standardMapping) return `${REMOTES}${remote.name}/${branch}`;
  const mapped = mappedTrackingRefs(source, remote.fetchSpecs);
  if (mapped.length !== 1) return undefined;
  const candidate = mapped[0]!;
  const suffix = candidate.slice(REMOTES.length);
  return suffix !== "" && isSafeHeadRef(`${HEADS}${suffix}`) ? candidate : undefined;
}

/**
 * Collect and deterministically sort ALL unfetched, mapped, non-merge-queue
 * advertised branches in a single pass (without truncating to display limit).
 */
function collectUnfetchedAdvertisedBranches(input: {
  remotes: ReadonlyArray<{
    remote: Pick<RemoteFetchConfig, "name" | "fetchSpecs" | "standardMapping">;
    heads: ReadonlyMap<string, string>;
  }>;
  localTrackingRefs: ReadonlySet<string>;
}): DiscoveredRemoteBranch[] {
  const allUnfetched: DiscoveredRemoteBranch[] = [];
  for (const { remote, heads } of input.remotes) {
    for (const [sourceRef, head] of heads) {
      if (!sourceRef.startsWith(HEADS)) continue;
      const name = sourceRef.slice(HEADS.length);
      if (name === "" || name === "HEAD") continue;
      if (!isSafeHeadRef(sourceRef)) continue;
      if (isMergeQueueBranchName(name)) continue;
      const trackingRef = resolveTrackingDestination(remote, name);
      if (trackingRef !== undefined && input.localTrackingRefs.has(trackingRef)) {
        continue;
      }
      // If a remote has custom negative/unmapped fetch specs, skip heads that
      // cannot be tracked locally through its configured fetch refspecs.
      if (trackingRef === undefined) continue;
      allUnfetched.push({
        remote: remote.name,
        name,
        qualifiedName: `${remote.name}/${name}`,
        sourceRef,
        head,
        trackingRef
      });
    }
  }
  allUnfetched.sort(
    (a, b) => a.remote.localeCompare(b.remote) || a.name.localeCompare(b.name)
  );
  return allUnfetched;
}

/**
 * Pure filter/ranking for advertised heads vs local remote-tracking refs.
 * Excludes already-fetched tracking refs, `HEAD`, unsafe ref names, and
 * GitHub merge-queue scratch branches.
 */
export function selectUnfetchedAdvertisedBranches(input: {
  remotes: ReadonlyArray<{
    remote: Pick<RemoteFetchConfig, "name" | "fetchSpecs" | "standardMapping">;
    heads: ReadonlyMap<string, string>;
  }>;
  localTrackingRefs: ReadonlySet<string>;
  query?: string;
  limit?: number;
}): {
  rows: DiscoveredRemoteBranch[];
  total: number;
  unfetchedTotal: number;
} {
  const allUnfetched = collectUnfetchedAdvertisedBranches(input);
  const filtered = filterDiscoveredBranches(
    { rows: allUnfetched, remotesChecked: [], failures: [] },
    {
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.limit === undefined ? {} : { limit: input.limit })
    }
  );
  return {
    rows: filtered.rows,
    total: filtered.total,
    unfetchedTotal: filtered.unfetchedTotal
  };
}

/**
 * List advertised remote heads (`git ls-remote --heads --refs`) that do not
 * yet exist in local `refs/remotes/`. Transfers zero Git objects.
 */
export async function discoverRemoteBranches(
  git: GitExec,
  repoPath: string,
  options?: {
    remote?: string;
    query?: string;
    limit?: number;
    signal?: AbortSignal;
    /** When true, return the full unfiltered unfetched set (for caching). */
    includeAllUnfetched?: boolean;
  }
): Promise<Result<RemoteBranchDiscoveryResult & { allUnfetched?: DiscoveredRemoteBranch[] }>> {
  const remotesRes = await readDiscoveryRemotes(git, repoPath);
  if (!remotesRes.ok) return remotesRes;
  const targetRemotes =
    options?.remote !== undefined
      ? remotesRes.value.filter((remote) => remote.name === options.remote)
      : remotesRes.value.filter((remote) => !remote.skipFetchAll);
  if (options?.remote !== undefined && targetRemotes.length === 0) {
    return err({
      kind: "validation",
      code: "unknown_remote",
      message: `Remote "${options.remote}" is not configured for fetch.`
    });
  }
  if (targetRemotes.length === 0) {
    return ok({
      rows: [],
      total: 0,
      unfetchedTotal: 0,
      remotesChecked: [],
      failures: []
    });
  }

  const localRefsRes = await git(
    ["for-each-ref", "--format=%(refname)", "refs/remotes"],
    repoPath,
    NO_OPTIONAL_LOCKS
  );
  if (!localRefsRes.ok) return localRefsRes;
  const checkedLocal = requireExit0(localRefsRes.value, ["for-each-ref"]);
  if (!checkedLocal.ok) return checkedLocal;
  const localTrackingRefs = new Set(
    checkedLocal.value.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
  );

  const advertised: Array<{
    remote: RemoteFetchConfig;
    heads: Map<string, string>;
  }> = [];
  const remotesChecked: string[] = [];
  const failures: RemoteBranchDiscoveryFailure[] = [];

  for (const remote of targetRemotes) {
    if (options?.signal?.aborted) {
      return err({
        kind: "remote",
        code: "canceled",
        message: "Stopped at your request."
      });
    }
    const remoteArg = remote.name.startsWith("-") ? ["--", remote.name] : [remote.name];
    const listed = await git(
      ["ls-remote", "--heads", "--refs", ...remoteArg],
      repoPath,
      {
        env: { LC_ALL: "C" },
        ...(options?.signal === undefined ? {} : { signal: options.signal })
      }
    );
    if (!listed.ok) {
      if (listed.error.code === "canceled" || options?.signal?.aborted) {
        return err(listed.error);
      }
      const classified = classifyAuthFailure(listed.error);
      failures.push({
        remote: remote.name,
        message: classified.message,
        ...(classified.code === "authentication_required"
          ? { authenticationRequired: true }
          : {})
      });
      continue;
    }
    if (listed.value.exitCode !== 0) {
      const detail = listed.value.stderr.trim() || listed.value.stdout.trim();
      const classified = classifyAuthFailure({
        kind: "remote",
        code: "fetch_failed",
        message: detail || `Could not query ${remote.name}.`,
        detail
      });
      failures.push({
        remote: remote.name,
        message: classified.message,
        ...(classified.code === "authentication_required"
          ? { authenticationRequired: true }
          : {})
      });
      continue;
    }
    const parsed = parseRemoteBranchTips(listed.value.stdout);
    if (parsed === null) {
      failures.push({
        remote: remote.name,
        message: "Git could not read the advertised branch names."
      });
      continue;
    }
    remotesChecked.push(remote.name);
    advertised.push({ remote, heads: parsed.heads });
  }

  if (remotesChecked.length === 0 && failures.length > 0) {
    const first = failures[0]!;
    return err({
      kind: "remote",
      code: first.authenticationRequired ? "authentication_required" : "fetch_failed",
      message: first.message
    });
  }

  const allUnfetched = collectUnfetchedAdvertisedBranches({
    remotes: advertised,
    localTrackingRefs
  });
  const selected = filterDiscoveredBranches(
    { rows: allUnfetched, remotesChecked, failures },
    {
      ...(options?.query === undefined ? {} : { query: options.query }),
      ...(options?.limit === undefined ? {} : { limit: options.limit })
    }
  );
  return ok({
    ...selected,
    ...(options?.includeAllUnfetched === true ? { allUnfetched } : {})
  });
}

async function readSingleTargetLocalRefs(
  git: GitExec,
  repoPath: string,
  destination: string,
  foldingStore: { commonDir: string; gitDir: string } | null
): Promise<Result<LocalTrackingRef[]>> {
  if (foldingStore !== null) {
    const namespace = destination.split("/")[2] ?? "";
    const refs = await git(
      [
        "for-each-ref",
        "--ignore-case",
        "--format=%(refname)%00%(objectname)%00%(symref)",
        "--",
        `refs/remotes/${namespace}`
      ],
      repoPath,
      NO_OPTIONAL_LOCKS
    );
    if (!refs.ok) return refs;
    const checked = requireExit0(refs.value, ["for-each-ref"]);
    if (!checked.ok) return checked;
    const tracking = parseTrackingRefs(checked.value.stdout);
    if (tracking === null) {
      return err({
        kind: "remote",
        code: "invalid_tracking_refs",
        message: "Git could not read the local tracking refs."
      });
    }
    try {
      return ok(await includeUnresolvedTrackingRefs(foldingStore.commonDir, namespace, tracking));
    } catch {
      return err({
        kind: "remote",
        code: "fetch_failed",
        message: "Could not verify local tracking refs before fetching."
      });
    }
  }

  const exact = await git(
    ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", "--", destination],
    repoPath,
    NO_OPTIONAL_LOCKS
  );
  if (!exact.ok) return exact;
  const checked = requireExit0(exact.value, ["for-each-ref"]);
  if (!checked.ok) return checked;
  const parsed = parseTrackingRefs(checked.value.stdout);
  if (parsed === null) {
    return err({
      kind: "remote",
      code: "invalid_tracking_refs",
      message: "Git could not read the local tracking ref."
    });
  }
  if (parsed.length > 0) return ok(parsed);
  const alias = await git(
    ["symbolic-ref", "--quiet", "--no-recurse", destination],
    repoPath,
    NO_OPTIONAL_LOCKS
  );
  if (!alias.ok) return alias;
  if (alias.value.exitCode === 1) return ok([]);
  if (alias.value.exitCode !== 0) {
    return err({
      kind: "remote",
      code: "fetch_failed",
      message: "Git could not verify the tracking ref before fetching."
    });
  }
  return ok([{ name: destination, oid: "", symbolic: true }]);
}

/**
 * Fetch a single remote branch (`+<source>:<destination>`) with `--no-tags
 * --refmap= --stdin`, transferring only that branch's objects and reviewing
 * local tracking refs for case-folding collisions first.
 */
export async function fetchSingleRemoteBranch(
  git: GitExec,
  repoPath: string,
  input: {
    remote: string;
    branch: string;
    signal?: AbortSignal;
  }
): Promise<Result<{ remote: string; branch: string; trackingRef: string }>> {
  const source = `${HEADS}${input.branch}`;
  if (
    !isSafeHeadRef(`${HEADS}${input.remote}`) ||
    !isSafeHeadRef(source) ||
    input.branch === "HEAD" ||
    input.branch.startsWith(HEADS)
  ) {
    return err({
      kind: "validation",
      code: "invalid_branch",
      message: "Use a configured remote and a short branch name."
    });
  }
  const remotesRes = await readDiscoveryRemotes(git, repoPath);
  if (!remotesRes.ok) return remotesRes;
  const remote = remotesRes.value.find((entry) => entry.name === input.remote);
  if (remote === undefined) {
    return err({
      kind: "validation",
      code: "unknown_remote",
      message: `Remote "${input.remote}" is not configured for fetch.`
    });
  }
  const destination = resolveTrackingDestination(remote, input.branch);
  if (destination === undefined) {
    return err({
      kind: "validation",
      code: "unmapped_branch",
      message: `Remote "${input.remote}" does not map "${input.branch}" to a single remote-tracking branch.`
    });
  }

  const foldingStore = await caseFoldingRefStore(git, repoPath);
  const localRes = await readSingleTargetLocalRefs(git, repoPath, destination, foldingStore);
  if (!localRes.ok) return localRes;
  const reviewed = planTargetedReviewedFetch(
    [{ source, destination }],
    localRes.value,
    undefined,
    undefined,
    { caseFolding: foldingStore !== null }
  );
  if (reviewed.heldBackBranches.length > 0 || reviewed.refspecs.length === 0) {
    return err({
      kind: "remote",
      code: "case_collision",
      message: `Cannot fetch ${input.remote}/${input.branch} because its tracking ref collides with an existing local ref on this filesystem.`
    });
  }

  const remoteArg = remote.name.startsWith("-") ? ["--", remote.name] : [remote.name];
  const raw = await git(
    [
      "fetch",
      "--atomic",
      "--no-prune",
      "--no-prune-tags",
      "--no-write-fetch-head",
      "--no-tags",
      "--refmap=",
      "--stdin",
      "--progress",
      ...remoteArg
    ],
    repoPath,
    {
      input: `${reviewed.refspecs.join("\n")}\n`,
      env: { LC_ALL: "C" },
      ...(input.signal === undefined ? {} : { signal: input.signal })
    }
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    const stderr = raw.value.stderr.trim();
    if (isMissingRemoteRefError(stderr)) {
      return err({
        kind: "remote",
        code: "branch_not_found",
        message: `Branch "${input.branch}" was not found on ${input.remote}.`,
        detail: stderr
      });
    }
    return err(
      classifyAuthFailure({
        kind: "remote",
        code: "fetch_failed",
        message: stderr || `Git could not fetch ${input.remote}/${input.branch}.`,
        detail: stderr
      })
    );
  }
  return ok({
    remote: input.remote,
    branch: input.branch,
    trackingRef: destination
  });
}

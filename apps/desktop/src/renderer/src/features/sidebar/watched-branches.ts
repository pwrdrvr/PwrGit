import type { LocalBranchSummary, RemoteBranchSummary } from "@pwrgit/shared";

/**
 * PwrGit's own list of remote branches it keeps fetched: the "Watch" the refs
 * browser offers. The IPC and code say `tracked` (`repo:trackedBranches`,
 * `repo:setBranchTracking`); the user-facing word is "Watch", because
 * "tracking" already means a branch's git upstream everywhere else in the app
 * (`trackingLabel`, the switcher's "tracks origin/main" chip). All the copy is
 * here so that a rename is a one-file change.
 */

/** One watched remote branch, as main lists it: short names, no `refs/`. */
export type WatchedBranch = { remote: string; branch: string; trackingRef?: string | null };

/** A map key for a remote branch. `:` cannot appear in a ref name or a remote
 *  name, so two different pairs never share a key. */
export function watchKey(remote: string, branch: string): string {
  return `${remote}:${branch}`;
}

/** `origin/feature/x`, as Git prints a remote-tracking branch. */
export function watchedRefName(watched: WatchedBranch): string {
  return `${watched.remote}/${watched.branch}`;
}

/**
 * Split an upstream such as `my/fork/feature/x` into its remote and branch.
 * Remote names can contain a slash, so the longest configured remote that
 * prefixes the upstream wins. Null when no configured remote owns it, or when
 * nothing is left over for the branch.
 */
export function parseUpstream(
  upstream: string,
  remoteNames: readonly string[]
): WatchedBranch | null {
  let best: string | null = null;
  for (const remote of remoteNames) {
    if (remote === "" || !upstream.startsWith(`${remote}/`)) continue;
    if (upstream.length === remote.length + 1) continue;
    if (best === null || remote.length > best.length) best = remote;
  }
  return best === null
    ? null
    : { remote: best, branch: upstream.slice(best.length + 1) };
}

export function localBranchWatch(local: LocalBranchSummary, remoteNames: readonly string[]): WatchedBranch | null {
  if (local.watchSource !== undefined) return local.watchSource;
  return local.upstream ? parseUpstream(local.upstream, remoteNames) : null;
}

/** The remote a remote-tracking summary belongs to: `qualifiedName` is
 *  `remote/name`, and `name` is the branch's name on that remote. */
export function remoteBranchWatch(
  branch: RemoteBranchSummary
): WatchedBranch | null {
  if (branch.watchSource !== undefined) return branch.watchSource;
  const suffix = `/${branch.name}`;
  if (branch.name === "" || !branch.qualifiedName.endsWith(suffix)) return null;
  const remote = branch.qualifiedName.slice(0, -suffix.length);
  return remote === "" ? null : { remote, branch: branch.name };
}

/**
 * The local branch a watched branch reaches: the one whose upstream it is,
 * else (as the Branches tab folds a remote row into a same-named local one)
 * a same-named local branch that tracks nothing else.
 */
export function indexWatchedLocals(
  locals: readonly LocalBranchSummary[],
  remoteNames: readonly string[]
) {
  const byName = new Map<string, LocalBranchSummary>();
  const byUpstream = new Map<string, LocalBranchSummary>();
  for (const local of locals) {
    byName.set(local.name, local);
    if (!local.upstream) continue;
    const parsed = localBranchWatch(local, remoteNames);
    if (!parsed) continue;
    const key = watchKey(parsed.remote, parsed.branch);
    const previous = byUpstream.get(key);
    if (!previous || (!previous.checkedOutWorktreeIds.length && local.checkedOutWorktreeIds.length)) {
      byUpstream.set(key, local);
    }
  }
  return (watched: WatchedBranch) => {
    const named = byName.get(watched.branch);
    const local = byUpstream.get(watchKey(watched.remote, watched.branch)) ??
      (named?.upstream === undefined ? named : undefined);
    return { local, clash: !local && !!named };
  };
}

/** Whether a watched row answers the Watched tab's filter. */
export function watchedMatches(watched: WatchedBranch, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle === "" || watchedRefName(watched).toLowerCase().includes(needle);
}

/** Newest-first is meaningless without dates, so: by remote, then branch. */
export function sortWatched(rows: readonly WatchedBranch[]): WatchedBranch[] {
  return [...rows].sort(
    (a, b) =>
      a.remote.localeCompare(b.remote) || a.branch.localeCompare(b.branch)
  );
}

/**
 * Fold pending toggles over main's list: a toggle shows at once and is
 * dropped when the re-read list arrives, as the pin override is.
 */
export function applyWatchOverrides(
  rows: readonly WatchedBranch[],
  overrides: ReadonlyMap<string, { watched: WatchedBranch; on: boolean }>
): WatchedBranch[] {
  const out = rows.filter((row) => {
    const pending = overrides.get(watchKey(row.remote, row.branch));
    return pending === undefined || pending.on;
  });
  const present = new Set(out.map((row) => watchKey(row.remote, row.branch)));
  for (const [key, pending] of overrides) {
    if (pending.on && !present.has(key)) {
      out.push(pending.watched);
      present.add(key);
    }
  }
  return sortWatched(out);
}

export const WATCH_COPY = {
  tab: "Watched",
  menuEntry: "Watched branches…",
  searchPlaceholder: "Filter watched…",
  watchLabel: (ref: string) => `Watch ${ref}`,
  unwatchLabel: (ref: string) => `Stop watching ${ref}`,
  /** The remote row menu's entry, which already names the branch. */
  menuWatch: "Watch branch",
  menuUnwatch: "Stop watching",
  /** On a local branch's menu: what it watches is its upstream. */
  localMenuHint: "Its upstream stays as it is",
  watchTooltip:
    "Watch this branch to include it in Fetch and Pull from other branches. Your upstream and pins stay the same.",
  unwatchTooltip: (ref: string) =>
    `Stop watching ${ref}\nFetch and Pull include this branch. Your upstream and pins stay the same.`,
  upstreamMarker: (ref: string) => `${ref} is watched`,
  bannerTitle:
    "PwrGit fetches these on every Fetch, Pull and scheduled sync, whichever branch is focused.",
  bannerBody:
    "Pull can fast-forward a clean worktree that follows a watched branch. Without a worktree, only the remote tip updates. Watching leaves upstreams and pins unchanged.",
  emptyTitle: "No watched branches",
  emptyLead: "Watch a remote branch to keep it fetched while you work on another.",
  emptyBody:
    "Press the eye on any remote branch in Branches or Remotes, or choose Watch branch from its menu.",
  emptyAction: "Browse remote branches",
  noMatches: "No watched branches match this filter.",
  /** Null when the local branch has the watched branch's own name. */
  localNoWorktree: (name: string | null) =>
    name === null ? "Local branch, no worktree" : `Local branch ${name}, no worktree`,
  footer: (shown: number, total: number) =>
    shown === total
      ? `${total} watched · fetched with every sync`
      : `Showing ${shown} of ${total} watched`,
  notCheckedOut: "Not checked out",
  loadFailed: "Couldn't read the watched branches",
  setFailed: (on: boolean, ref: string) =>
    on ? `Couldn't watch ${ref}` : `Couldn't stop watching ${ref}`
} as const;

import {
  isPrunableWorktree,
  RECENT_MS,
  type Lens,
  type Repo,
  type Worktree,
  type WorktreeSort
} from "@pwrgit/shared";
import { pathLeaf } from "../../lib/platform";
import type { FocusVisits } from "./focus-visits";

export const LENSES: Lens[] = [
  "Focused",
  "Pinned",
  "Behind",
  "Stale",
  "All"
];

/**
 * Where a window lands before the user has ever picked a lens.
 *
 * All, not Focused. Four of the five lenses are answered from per-worktree Git
 * state (behind/dirty/last activity), and that state is computed lazily, one
 * repo at a time, when a row is expanded — scanning 150 repos at launch storms
 * git, so the index deliberately doesn't. The consequence is that on a freshly
 * scanned profile Focused, Behind and Stale are all *structurally* empty: the
 * first thing a new user saw after adding their folders was a blank list, and
 * every other lens they clicked was blank too. All is the only lens that is
 * right from the first scan, so it is where a first run starts; the Sidebar
 * promotes a returning user back to Focused once there is something in it.
 */
export const DEFAULT_LENS: Lens = "All";

/**
 * Can this lens show anything at all right now?
 *
 * A lens with nothing in it isn't a view worth entering — it can only answer
 * "nothing", which the dimmed chip already says without costing a click and a
 * trip back. All is always available: it is the way back, and its own empty
 * state ("add a folder") is the one empty list that tells a new user what to
 * do next.
 */
export function lensIsAvailable(
  lens: Lens,
  counts: Record<Lens, number>
): boolean {
  return lens === "All" || counts[lens] > 0;
}

/**
 * What an empty lens says, for the list body AND for the dimmed chip that
 * cannot be entered. One map because these are one message on two surfaces —
 * they were two, and `Pinned` had already been written out identically in
 * both.
 *
 * Each states the fact first and the mechanism second, in that order and only
 * where the mechanism is always true. "PwrGit hasn't looked yet" reads as
 * honest on a fresh scan and as a lie to someone who has opened every row and
 * genuinely has nothing behind — so Behind and Stale describe *when* PwrGit
 * checks rather than claiming it has not.
 *
 * Stale is the one lens with a way out of that wait: the sidebar's "Prune
 * worktrees" sweep computes state for every repository without expanding a
 * single row, which is the whole reason it exists. Naming it here matters more
 * than it looks — this copy is what a *dimmed, unenterable* Stale chip says on
 * hover, so it is the only text a first-run user sees at the moment they most
 * want the thing that would fill it. `Behind` has no such counterpart and so
 * still only describes when PwrGit looks.
 */
export const LENS_EMPTY_COPY: Record<Lens, string> = {
  Focused:
    "No focused repos yet. Browse All, then open or pin what matters.",
  Pinned: "Nothing pinned yet. Star a repo to keep it here.",
  Behind:
    "No repo is behind its upstream. PwrGit compares each one with its upstream as you open its row.",
  Stale:
    "No worktrees look safe to prune. PwrGit works out what's prunable as you open each repo's row — or open Repository maintenance → Worktrees to check every repository at once.",
  All: "No repos yet — add a folder and PwrGit will scan it for repositories."
};

/**
 * The lenses the user can actually move to — the available ones, plus whichever
 * they are in. The active lens stays selectable even once it empties out (unpin
 * the last repo and Pinned is suddenly 0) because yanking someone out of the
 * view they chose is worse than showing them its empty copy.
 */
export function selectableLenses(
  counts: Record<Lens, number>,
  active: Lens
): Lens[] {
  return LENSES.filter((l) => l === active || lensIsAvailable(l, counts));
}

/** Focus is deliberately a small, explainable window rather than a score. */
export const FOCUS_RECENCY_DAYS = 30;
export const FOCUS_REPO_LIMIT = 12;
export const FOCUS_WORKTREE_LIMIT = 5;

export type FocusContext = {
  selectedWorktreeId: string | null;
  visits: FocusVisits;
};

export type FocusReason =
  | "current"
  | "pinned"
  | "viewed"
  | "authored"
  | "changed"
  | "recent";

const FOCUS_REASON_RANK: Record<FocusReason, number> = {
  current: 0,
  pinned: 1,
  viewed: 2,
  authored: 3,
  changed: 4,
  recent: 5
};

const focusThreshold = (now: number): number =>
  now - FOCUS_RECENCY_DAYS * 24 * 60 * 60 * 1000;

const validTime = (value: string | undefined): number => {
  if (value === undefined) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

function repoFocus(repo: Repo, context: FocusContext, since: number) {
  let current = false;
  let viewedAt = Number.NEGATIVE_INFINITY;
  let authoredAt = Number.NEGATIVE_INFINITY;
  for (const worktree of repo.worktrees) {
    current ||= worktree.id === context.selectedWorktreeId;
    const visit = context.visits[worktree.id];
    if (visit !== undefined && visit > viewedAt) viewedAt = visit;
    authoredAt = Math.max(authoredAt, validTime(worktree.lastAuthoredAt));
  }
  const activity = viewedAt >= since ? "viewed" : authoredAt >= since ? "authored" : null;
  const reason: FocusReason | null = current ? "current" : repoIsPinned(repo) ? "pinned" : activity;
  return { repo, reason, recent: current || activity !== null, viewedAt, authoredAt };
}

/**
 * The first matching rule is the reason rendered beside a focused repo. A
 * repo is focused only for something *you* did: it holds the current
 * worktree, you pinned it, you opened it in PwrGit, or you committed in it,
 * the last two within `RECENT_DAYS`. Uncommitted or unpushed work and HEAD's
 * date are not enough: agent worktrees carry the first, and every pull moves
 * the second, so through 0.46.0 "recent" held most of a profile.
 */
export function focusReasonForRepo(
  repo: Repo,
  context: FocusContext,
  now: number = Date.now()
): FocusReason | null {
  return repoFocus(repo, context, now - RECENT_MS).reason;
}

/**
 * The Focused repo list is a transparent priority ladder, never a weighted
 * score: current → pinned → viewed → committed by you. Recent sync uses the
 * current and activity signals.
 */
export function focusedAndRecentRepos(
  repos: Repo[],
  context: FocusContext,
  now: number = Date.now()
): { focused: Repo[]; recent: Repo[] } {
  const since = now - RECENT_MS;
  const ranked = repos
    .map((repo) => repoFocus(repo, context, since))
    .filter(
      (
        item
      ): item is typeof item & { reason: FocusReason } => item.reason !== null
    )
    .sort((a, b) => {
      const byReason = FOCUS_REASON_RANK[a.reason] - FOCUS_REASON_RANK[b.reason];
      if (byReason !== 0) return byReason;
      const aAt = a.reason === "viewed" ? a.viewedAt : a.authoredAt;
      const bAt = b.reason === "viewed" ? b.viewedAt : b.authoredAt;
      if (aAt !== bAt) return bAt - aAt;
      return byName(a.repo, b.repo);
    });
  const focused: Repo[] = [];
  const recent: Repo[] = [];
  for (const item of ranked) {
    focused.push(item.repo);
    if (item.recent) recent.push(item.repo);
  }
  // Explicit tracking keeps a repository in scheduled and manual Recent
  // even after its last checkout visit expires. Do not change the Focused lens.
  const included = new Set(recent.map(repo => repo.id));
  for (const repo of repos) {
    if (repo.hasTrackedBranches && !included.has(repo.id)) recent.push(repo);
  }
  return { focused, recent };
}

export function focusedRepos(
  repos: Repo[],
  context: FocusContext,
  now: number = Date.now()
): Repo[] {
  return focusedAndRecentRepos(repos, context, now).focused;
}

export function focusedRepoPage(
  repos: Repo[],
  showAll: boolean,
  limit: number = FOCUS_REPO_LIMIT
): { repos: Repo[]; hidden: number } {
  const shown = showAll ? repos : repos.slice(0, Math.max(0, limit));
  return { repos: shown, hidden: Math.max(0, repos.length - shown.length) };
}

/** Focused linked worktrees use the same ladder, minus repo-level pins. */
export function focusReasonForWorktree(
  worktree: Worktree,
  context: FocusContext,
  now: number = Date.now()
): FocusReason | null {
  if (worktree.id === context.selectedWorktreeId) return "current";
  if (worktree.pinned) return "pinned";
  if (
    (context.visits[worktree.id] ?? Number.NEGATIVE_INFINITY) >=
    focusThreshold(now)
  ) {
    return "viewed";
  }
  if (
    worktree.dirty > 0 ||
    worktree.ahead > 0 ||
    worktree.tracking === "unpublished"
  ) {
    return "changed";
  }
  return validTime(worktree.lastActivityAt) >= focusThreshold(now)
    ? "recent"
    : null;
}

export function partitionFocusedWorktrees(
  worktrees: Worktree[],
  context: FocusContext,
  now: number = Date.now(),
  limit: number = FOCUS_WORKTREE_LIMIT
): { focused: Worktree[]; remaining: Worktree[] } {
  const ranked = worktrees
    // A just-merged branch was committed to recently, which is all "recent"
    // asks; Working is for work still in flight. The current one stays.
    .filter(
      (worktree) =>
        worktree.id === context.selectedWorktreeId ||
        !isFinishedWorktree(worktree, now)
    )
    .map((worktree, index) => ({
      worktree,
      index,
      reason: focusReasonForWorktree(worktree, context, now),
      viewedAt: context.visits[worktree.id] ?? Number.NEGATIVE_INFINITY,
      activityAt: validTime(worktree.lastActivityAt)
    }))
    .filter(
      (
        item
      ): item is typeof item & { reason: FocusReason } => item.reason !== null
    )
    .sort((a, b) => {
      const byReason = FOCUS_REASON_RANK[a.reason] - FOCUS_REASON_RANK[b.reason];
      if (byReason !== 0) return byReason;
      const aAt = a.reason === "viewed" ? a.viewedAt : a.activityAt;
      const bAt = b.reason === "viewed" ? b.viewedAt : b.activityAt;
      if (aAt !== bAt) return bAt - aAt;
      return a.index - b.index;
    })
    .slice(0, Math.max(0, limit));
  const focusedIds = new Set(ranked.map(({ worktree }) => worktree.id));
  return {
    focused: ranked.map(({ worktree }) => worktree),
    remaining: worktrees.filter((worktree) => !focusedIds.has(worktree.id))
  };
}

/**
 * The folder-row "behind" count reflects the repo's **primary checkout** (its
 * local directory), not a max across all worktrees — a stale feature-branch
 * worktree that's behind its own upstream shouldn't make the whole repo look
 * behind. Falls back to the first worktree if none is flagged primary.
 */
export function repoPrimaryBehind(repo: Repo): number {
  const primary = repo.worktrees.find((w) => w.isPrimary) ?? repo.worktrees[0];
  return primary?.behind ?? 0;
}

/**
 * What Pull would bring into a checkout, as the sidebar should say it
 * (Fork Sync, turn 3e). On a fork the branch tracks the user's own copy, so
 * `behind` reads 0 while the source moves on; the source count is the one the
 * header chip and Pull's accent use, and when both are behind the source wins,
 * because that is what Pull's default fetches. `null` means nothing to bring.
 */
export type PullSummary =
  | {
      kind: "source";
      behind: number;
      label: string;
      /** The branch's own commits the source lacks — the header chip's
       *  `· ↑N`, so the row counts against the same thing it does. */
      ahead: number;
      /** What the branch it tracks also has for it. The source wins the
       *  badge, so this one is said in the badge's words only. */
      trackedBehind: number;
      /** What a push would carry to the branch it tracks. The row's own `↑`
       *  steps aside for the source's, so this too lives in the words. */
      trackedAhead: number;
    }
  | { kind: "tracked"; behind: number };

export function worktreePull(worktree: Worktree): PullSummary | null {
  const source = worktree.source;
  if (source !== undefined && source.behind > 0) {
    return {
      kind: "source",
      behind: source.behind,
      label: source.label,
      ahead: source.ahead,
      trackedBehind: worktree.behind,
      trackedAhead: worktree.ahead
    };
  }
  return worktree.behind > 0
    ? { kind: "tracked", behind: worktree.behind }
    : null;
}

/** `worktreePull` for the repo row: its primary checkout, as `repoPrimaryBehind`. */
export function repoPrimaryPull(repo: Repo): {
  pull: PullSummary;
  branch: string;
} | null {
  const primary = repo.worktrees.find((w) => w.isPrimary) ?? repo.worktrees[0];
  if (primary === undefined) return null;
  const pull = worktreePull(primary);
  return pull === null ? null : { pull, branch: primary.branch };
}

/**
 * How many **linked worktrees** a repo has. The primary checkout is the repo's
 * own directory, not a worktree you added — counting it made every repo claim
 * one more than it has, and a repo with nothing but a local checkout read
 * "1 wt" when the honest answer is that it has none. Callers hide the count
 * entirely at 0 rather than printing "0 wts" on most rows in the list.
 */
export function linkedWorktreeCount(repo: Repo): number {
  return repo.worktrees.filter((worktree) => !worktree.isPrimary).length;
}

/**
 * Newest known activity across a repo's worktrees, or `-Infinity` when nothing
 * has been computed for it yet. Worktree state is filled lazily (on expand) but
 * persisted afterwards, so this sharpens as the user works rather than being
 * empty forever — and a repo with no known activity sorts last instead of
 * jumping around.
 */
export function repoLastActivity(repo: Repo): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const worktree of repo.worktrees) {
    if (worktree.lastActivityAt === undefined) continue;
    const at = Date.parse(worktree.lastActivityAt);
    if (Number.isFinite(at) && at > newest) newest = at;
  }
  return newest;
}

/** Case-insensitive, natural-numeric: "Foo" sits by "foo", "v2" precedes "v10". */
const byName = (a: Repo, b: Repo): number =>
  a.name.localeCompare(b.name, undefined, {
    sensitivity: "accent",
    numeric: true
  });

export type RepoGroup = { root: string; label: string; repos: Repo[] };

// Repo/root paths arrive with the platform's separators (backslashes on
// Windows); normalize before any prefix or segment math so grouping doesn't
// silently dump every repo into "Other" off-POSIX.
const normalizeSlashes = (path: string): string => path.replace(/\\/g, "/");

// Windows paths (drive-letter prefix) additionally compare case-insensitively:
// repo paths come from `git worktree list`, which reports true-case
// forward-slash paths (C:/Users/runneradmin/…), while picked roots keep the
// shell's casing (C:\Users\RUNNERADMIN\…) — same directory, different string.
const comparablePath = (path: string): string => {
  const normalized = normalizeSlashes(path);
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
};

/** A path's final segment — the folder a repo or worktree lives in. Exported
 *  because a switch confirm has to name the checkout it would move, and it
 *  names it by folder for the same reason the rows do. */
export const lastSegment = (path: string): string =>
  pathLeaf(path);

const isUnder = (path: string, root: string): boolean => {
  const p = comparablePath(path);
  const r = comparablePath(root);
  return p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`);
};

/**
 * Bucket repos by the scan root they live under (longest-prefix wins, so nested
 * roots attribute correctly). Empty groups are dropped; repos under no root land
 * in a trailing "Other" group. Order follows the profile's root order.
 */
export function groupReposByRoot(repos: Repo[], roots: string[]): RepoGroup[] {
  const byLongest = [...roots].sort((a, b) => b.length - a.length);
  const buckets = new Map<string, Repo[]>(roots.map((r) => [r, []]));
  const other: Repo[] = [];
  for (const repo of repos) {
    const root = byLongest.find((r) => isUnder(repo.path, r));
    if (root === undefined) other.push(repo);
    else buckets.get(root)?.push(repo);
  }
  const groups: RepoGroup[] = roots
    .map((r) => ({ root: r, label: lastSegment(r), repos: buckets.get(r) ?? [] }))
    .filter((g) => g.repos.length > 0);
  if (other.length > 0) groups.push({ root: "", label: "Other", repos: other });
  return groups;
}

/** The staleness rule itself lives in `@pwrgit/shared` — the pruner's sweep
 *  runs it in the main process over freshly computed state, and the Stale lens
 *  runs it here over the tree it already has. Re-exported so the lens, the
 *  rows, and their tests keep reading it from one place. */
export { isPrunableWorktree, STALE_AGE_DAYS } from "@pwrgit/shared";

function repoIsPinned(r: Repo): boolean {
  return (
    r.pinned ||
    r.worktrees.some((w) => w.pinned) ||
    (r.pinnedBranches?.length ?? 0) > 0
  );
}

/**
 * Why a repo is in the Pinned lens. The two pins are independent — pinning a
 * worktree pulls its repo into the lens without lighting the repo's own star —
 * so a row can otherwise look like it doesn't belong in the list it's in. The
 * row uses this to say which it is instead of leaving the star ambiguous.
 */
export type RepoPinSource = "repo" | "worktree" | "branch" | "none";

export function repoPinSource(r: Repo): RepoPinSource {
  if (r.pinned) return "repo";
  if (r.worktrees.some((w) => w.pinned)) return "worktree";
  if ((r.pinnedBranches?.length ?? 0) > 0) return "branch";
  return "none";
}

function repoHasPrunable(r: Repo, now: number, finishedAfterDays?: number): boolean {
  return r.worktrees.some((w) => isPrunableWorktree(w, now, finishedAfterDays));
}

/**
 * Counts shown on the lens chips.
 *
 * Focused is contextual, so callers provide the selected worktree and the
 * bounded durable visit history. Its count is the full matching set even when
 * the sidebar initially renders only FOCUS_REPO_LIMIT rows.
 */
export function lensCounts(
  repos: Repo[],
  now: number = Date.now(),
  focus: FocusContext = { selectedWorktreeId: null, visits: {} },
  /** The Focused list, when the caller already has it. */
  focused: readonly Repo[] = focusedRepos(repos, focus, now),
  /** The Stale lens's merged-branch rule (`worktreeFinishedAfterDays`). */
  finishedAfterDays?: number
): Record<Lens, number> {
  return {
    Focused: focused.length,
    Pinned: repos.filter(repoIsPinned).length,
    Behind: repos.filter((r) => r.worktrees.some((w) => w.behind > 0)).length,
    Stale: repos.filter((r) => repoHasPrunable(r, now, finishedAfterDays)).length,
    All: repos.length
  };
}

/**
 * Compact a lens count so the filter row stays inside the sidebar. Five chips
 * share one row, and a four-digit count is wide enough to push the row past
 * what it has — the tracks are floored at their content width, so an
 * unabbreviated "1099" would overflow the pill rather than clip inside it.
 *
 * Truncates rather than rounds: a count is a floor ("at least this many"), so
 * 1999 reads 1.9K, never 2K. One decimal only below 10 of a unit — past that
 * the decimal costs a glyph without telling you anything you'd act on.
 *
 *   999 → "999"    1000 → "1K"     1150 → "1.1K"
 *   1999 → "1.9K"  10_400 → "10K"  1_250_000 → "1.2M"
 */
export function formatLensCount(count: number): string {
  if (!Number.isFinite(count) || count < 1000) return String(count);
  const [value, suffix] =
    count < 1_000_000 ? [count / 1000, "K"] : [count / 1_000_000, "M"];
  // Truncate to one decimal, then drop a trailing ".0" so 1000 reads "1K".
  const truncated = Math.floor(value * 10) / 10;
  const shown = truncated < 10 ? truncated.toFixed(1).replace(/\.0$/, "") : String(Math.floor(truncated));
  return `${shown}${suffix}`;
}

/**
 * Whether a repository leads its lens: its own star. A pinned worktree or
 * branch admits its repository to the Pinned lens (`repoIsPinned`) but does
 * not lift it above the seam, because the row's star is not lit.
 */
export function repoLeads(r: Repo): boolean {
  return r.pinned;
}

/** The pins' one order: arranged by hand first, in that order; pins never
 *  dragged follow by name. */
const byHand = (a: Repo, b: Repo): number => {
  const ao = a.order ?? Number.MAX_SAFE_INTEGER;
  const bo = b.order ?? Number.MAX_SAFE_INTEGER;
  return ao !== bo ? ao - bo : byName(a, b);
};

/**
 * The pins of a list in their hand order, and the rest as it came. The pins
 * are the same sequence in every lens and in both sidebar columns, as in
 * PwrAgnt's project index; a lens only decides which of them it lists.
 */
export function splitPins(list: readonly Repo[]): { pins: Repo[]; rest: Repo[] } {
  return {
    pins: list.filter(repoLeads).sort(byHand),
    rest: list.filter((r) => !repoLeads(r))
  };
}

/** Pins lead; the rest keeps its incoming order. */
export function pinsFirst(list: readonly Repo[]): Repo[] {
  const { pins, rest } = splitPins(list);
  return [...pins, ...rest];
}

/**
 * Filter by lens, then order it: the lens's pins lead in their hand order,
 * and the rest follows in the order the lens is *for*.
 *
 * Focused keeps the ladder described by `focusedRepos` for its rest; every
 * other lens lists its rest by name. No lens may put an unpinned repository
 * above a pinned one: All did (strictly A-Z), so a starred repository was
 * wherever its name fell among the profile's.
 * Design: `design/Pinned Repos Lead Every Lens - UX Review.dc.html`, 1c and 2.
 */
export function filterReposByLens(
  repos: Repo[],
  lens: Lens,
  now: number = Date.now(),
  focus: FocusContext = { selectedWorktreeId: null, visits: {} },
  /** The Stale lens's merged-branch rule (`worktreeFinishedAfterDays`). */
  finishedAfterDays?: number
): Repo[] {
  let list = repos;
  if (lens === "Focused") {
    return pinsFirst(focusedRepos(repos, focus, now));
  } else if (lens === "Behind") {
    list = repos.filter((r) => r.worktrees.some((w) => w.behind > 0));
  } else if (lens === "Pinned") {
    list = repos.filter(repoIsPinned);
  } else if (lens === "Stale") {
    list = repos.filter((r) => repoHasPrunable(r, now, finishedAfterDays));
  }
  return pinsFirst([...list].sort(byName));
}

/**
 * The profile's whole pin order with one repository moved beside `targetId`.
 * A lens may list only some pins, so a move is made in the full order, never
 * by renumbering the pins on screen: that gave two pins the same index.
 * `dragId` need not be a pin yet (a drop that pins it).
 */
export function movePin(
  repos: readonly Repo[],
  dragId: string,
  targetId: string,
  position: DropPosition
): string[] {
  const ids = splitPins(repos).pins.map((r) => r.id);
  return reorder(ids.includes(dragId) ? ids : [...ids, dragId], dragId, targetId, position);
}

export const SORT_CYCLE: Record<Exclude<WorktreeSort, "custom">, WorktreeSort> = {
  recent: "pinned",
  pinned: "az",
  az: "active",
  active: "recent"
};

export const SORT_LABEL: Record<WorktreeSort, string> = {
  recent: "Recent",
  pinned: "Pinned",
  az: "A–Z",
  active: "Active",
  custom: "Custom"
};

/**
 * Order a worktree list. A user drag-order (customOrder) wins; otherwise the
 * selected sort mode applies.
 */
export function orderWorktrees(
  worktrees: Worktree[],
  sort: WorktreeSort,
  customOrder?: string[]
): Worktree[] {
  const list = [...worktrees];
  if (customOrder !== undefined && customOrder.length > 0) {
    const rank = (id: string): number => {
      const i = customOrder.indexOf(id);
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    return list.sort((a, b) => rank(a.id) - rank(b.id));
  }
  if (sort === "recent") {
    // Most recently active first, so live work floats to the top instead of
    // whatever discovery order happened to produce. Rows without a computed
    // timestamp (state not filled yet) sink to the bottom and shuffle into
    // place as their state lands.
    return list.sort((a, b) => {
      const ta =
        a.lastActivityAt !== undefined ? Date.parse(a.lastActivityAt) : -1;
      const tb =
        b.lastActivityAt !== undefined ? Date.parse(b.lastActivityAt) : -1;
      return tb - ta;
    });
  }
  if (sort === "az") {
    // Case-insensitive + natural-numeric, so "Foo" sits by "foo" and "v2"
    // precedes "v10" — not ASCII order with every capital hoisted to the top.
    return list.sort((a, b) =>
      a.branch.localeCompare(b.branch, undefined, {
        sensitivity: "accent",
        numeric: true
      })
    );
  }
  if (sort === "active") {
    return list.sort((a, b) => b.dirty + b.ahead - (a.dirty + a.ahead));
  }
  // "pinned"
  return list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
}

/** How many in-flight rows Other worktrees shows before "View all" — the
 *  ref sections' slice (`BRANCH_SLICE`), for the same reason. */
export const WORKTREE_SLICE = 6;

/**
 * A branch cut from the default branch is "merged into" it until its first
 * commit. Ancestry alone calls a worktree finished only once it has sat this
 * long, so one an agent just created is not hidden before it starts.
 */
export const FINISHED_ANCESTRY_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Its work has landed and nothing of it is only here — so it does not take one
 * of Other worktrees' six slots. A display rule, not a deletion rule: a
 * finished row is still one click away (View all, or the ghost when selected),
 * and Prune keeps its own, stricter `prunableReason`.
 *
 * - **Never** the primary checkout, the default branch, a pinned row, a missing
 *   or locked checkout, or one with changes on disk.
 * - **A merged or closed change request** lands it — but after a squash merge
 *   nothing in Git connects the two, so when both are known the checkout's
 *   HEAD must BE the change request's final head. A tip that moved on after
 *   the merge is new work. Without a head to compare, no commits to push.
 * - **Otherwise, commits to push** keep it in flight.
 * - **An open change request** keeps it in flight, even with its upstream
 *   gone: until the refresh that gone triggers lands (gone-pr-refresh.ts), the
 *   open answer may be stale, and when it is not the PR's head lives elsewhere
 *   (a fork) — both are in flight.
 * - **A gone upstream** with no change request lands it.
 * - **Ancestry** (`mergedIntoDefault`) lands it after the grace above.
 */
export function isFinishedWorktree(
  worktree: Worktree,
  now: number = Date.now()
): boolean {
  if (worktree.isPrimary || worktree.isDefaultBranch || worktree.pinned) {
    return false;
  }
  if (worktree.missing === true || worktree.locked === true) return false;
  if (worktree.dirty > 0) return false;
  const pr = worktree.pr;
  if (pr !== undefined && pr.state !== "open") {
    // The tip IS the change request's final head: proven, even where `ahead`
    // counts commits no remote ref holds any more (a branch pushed without
    // `-u`, squash-merged, its remote branch then deleted).
    if (pr.headOid !== undefined && worktree.head !== undefined) {
      return pr.headOid === worktree.head;
    }
    return worktree.ahead === 0;
  }
  if (pr !== undefined || worktree.ahead > 0) return false;
  if (worktree.tracking === "upstream_missing") return true;
  if (!worktree.mergedIntoDefault) return false;
  return validTime(worktree.lastActivityAt) < now - FINISHED_ANCESTRY_GRACE_MS;
}

/**
 * Other worktrees, capped: the first `limit` in-flight rows in the list's own
 * order (sort chip or drag order), the rest of the in-flight rows, and the
 * finished ones, which never take a slot. Finished rows are taken out BEFORE
 * the slice, so "Recent" still means the most recent in-flight work.
 */
export function sliceOtherWorktrees(
  remaining: Worktree[],
  now: number = Date.now(),
  limit: number = WORKTREE_SLICE
): { shown: Worktree[]; overflow: Worktree[]; finished: Worktree[] } {
  const inFlight: Worktree[] = [];
  const finished: Worktree[] = [];
  for (const worktree of remaining) {
    (isFinishedWorktree(worktree, now) ? finished : inFlight).push(worktree);
  }
  const cap = Math.max(0, limit);
  return {
    shown: inFlight.slice(0, cap),
    overflow: inFlight.slice(cap),
    finished
  };
}

/**
 * Keep the primary checkout and pinned linked worktrees in the always-visible
 * part of an expanded repo. The remaining linked worktrees retain the user's
 * chosen ordering behind the Worktrees disclosure.
 */
export function groupWorktreesForNavigation(
  worktrees: Worktree[],
  sort: WorktreeSort,
  customOrder?: string[]
): {
  primary: Worktree | undefined;
  pinned: Worktree[];
  remaining: Worktree[];
  displayIds: string[];
} {
  const primary = worktrees.find((worktree) => worktree.isPrimary);
  const ordered = orderWorktrees(
    worktrees.filter((worktree) => !worktree.isPrimary),
    sort,
    customOrder
  );
  const pinned = ordered.filter((worktree) => worktree.pinned);
  const remaining = ordered.filter((worktree) => !worktree.pinned);
  return {
    primary,
    pinned,
    remaining,
    displayIds: [
      ...(primary === undefined ? [] : [primary.id]),
      ...pinned.map((worktree) => worktree.id),
      ...remaining.map((worktree) => worktree.id)
    ]
  };
}

// Letters and numbers of any script survive; everything else collapses to a
// single dash, so "feat/new-graph" and "feat-new-graph" compare equal. A branch
// name can hold characters a directory cannot, and the tools that create
// worktrees flatten them differently — comparing the raw strings would then
// print a "folder" that is the branch with its slashes swapped, on every row.
const folderKey = (value: string): string =>
  value
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");

/**
 * The worktree's own directory name, or null when the branch name already
 * tells you what it is.
 *
 * A worktree's row is titled by its branch, which is normally the same word as
 * the directory it lives in — but nothing keeps them together. Agent-driven
 * checkouts are the case that hurts: the directory is named for whatever branch
 * existed when it was created, the branch is later renamed or recreated, and
 * the row then names something you cannot find on disk (nor, searching for the
 * directory you *are* sitting in, recognise in the results). Detached
 * checkouts have no branch name to go on at all.
 *
 * `impliedBy` takes further names that make the directory redundant — a repo's
 * primary checkout lives in the repo's own folder, which its folder row above
 * already shows.
 */
export function worktreeFolderLabel(
  branch: string,
  path: string,
  impliedBy: (string | undefined)[] = []
): string | null {
  const folder = lastSegment(path);
  if (folder === "") return null;
  const key = folderKey(folder);
  // "feat/graph-x" in a "graph-x" directory is the same name, one segment of it.
  const branchTail = branch.split("/").filter(Boolean).pop() ?? branch;
  const redundant = [branch, branchTail, ...impliedBy].some(
    (name) => name !== undefined && folderKey(name) === key
  );
  return redundant ? null : folder;
}

/**
 * The only parts of an event the row-selection logic reads. Declared
 * structurally so a click and a keypress both satisfy it — the alternative was
 * casting a KeyboardEvent to a MouseEvent, which type-checks by discarding the
 * very guarantee that made the cast safe.
 */
export type SelectionModifiers = {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
};

/** Which side of the hovered row a drop lands on. */
export type DropPosition = "before" | "after";

/**
 * Move an id to sit next to `targetId` (drag-reorder).
 *
 * `position` is what makes the last slot reachable: with only a "before"
 * insert, no gesture can put a row at the end of the list — you can drop
 * before the final row forever and never past it.
 */
export function reorder(
  ids: string[],
  dragId: string,
  targetId: string,
  position: DropPosition = "before"
): string[] {
  if (dragId === targetId) return ids;
  const next = ids.filter((id) => id !== dragId);
  const at = next.indexOf(targetId);
  if (at === -1) return ids;
  next.splice(position === "after" ? at + 1 : at, 0, dragId);
  return next;
}

/**
 * Where a pointer sitting at `clientY` within `rect` wants to drop: past the
 * row's midpoint means after it. Shared by the repo and worktree lists so both
 * feel identical, and so the indicator drawn during the drag and the splice
 * performed on release can never disagree about which gap was meant.
 */
export function dropPositionWithin(rect: DOMRect, clientY: number): DropPosition {
  return clientY >= rect.top + rect.height / 2 ? "after" : "before";
}

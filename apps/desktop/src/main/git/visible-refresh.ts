import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { WorktreeState } from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import { mapLimit } from "../util/map-limit";
import {
  ACTIVE_STATUS_GAP_FACTOR,
  statusCostGapMs,
  VISIBLE_STATUS_GAP_FACTOR
} from "./status-cost-budget";
import { stateChanged } from "./worktree-state";

/** A visible row older than this is re-read while a window is focused. */
export const VISIBLE_STALE_MS = 30_000;
/** With no PwrGit window focused, visible rows wait this much longer. */
export const UNFOCUSED_STALE_FACTOR = 4;
/** At most this many worktrees are re-read per round. */
export const VISIBLE_BATCH = 8;
/** Git processes one round may run at once (each probe runs several). */
const ROUND_CONCURRENCY = 4;
/** One window cannot ask for more than this many rows. */
export const VISIBLE_REPORT_CAP = 400;

type VisibleRow = {
  id: string;
  repo_id: string;
  path: string;
  repo_path: string;
  profile_id: string;
};

export type VisibleRefreshDeps = {
  db: DB;
  state: {
    getCached: (worktreeId: string) => WorktreeState | null;
    compute: (worktreeId: string) => Promise<WorktreeState | null>;
  };
  emit: {
    worktreeChanged: (worktreeId: string) => void;
    graphChanged: (repoId: string) => void;
    /** The repositories whose rows moved, grouped by profile. */
    repoChanged: (profileId: string, repoIds: string[]) => void;
  };
  isFocused: () => boolean;
  now?: () => number;
  /**
   * The last measured `git status` duration for a worktree, or null when it
   * was never measured. A slow checkout waits longer between reads; see
   * `status-cost-budget.ts`.
   */
  statusCostMs?: (worktreeId: string) => number | null;
  /** Spawn-free change stamp for a repository's refs; see `refsFingerprint`. */
  fingerprint?: (repoPath: string, worktreePaths: readonly string[]) => string;
};

/**
 * Keeps the rows a window is showing current with work done outside PwrGit.
 *
 * Agents fetch, pull and push in these repositories all day, and nothing in
 * the app hears it: the one continuous refresh was the selected worktree. The
 * renderer reports which rows are on screen (`worktree:reportVisible`); this
 * decides what that costs, per the git layer's rule that main owns process
 * counts. A round re-reads at most `VISIBLE_BATCH` worktrees, oldest first,
 * and never overlaps the previous one. A row is due when it is older than
 * `VISIBLE_STALE_MS`, or at once when its repository's refs fingerprint moved
 * (a fetch rewrites `FETCH_HEAD`; a pull or commit moves a `HEAD` reflog) —
 * read with `stat`, so an unchanged repository costs no Git at all between
 * its stale reads. Both waits stretch for a checkout whose last status was
 * slow (`status-cost-budget.ts`), so a huge repository on screen costs a
 * bounded share of a core rather than a status every 30s.
 *
 * No filesystem watchers: recursive watches pegged fseventd on large trees
 * (see `index.ts`), and this is the same poll-and-fingerprint shape
 * `StashWatch` uses.
 */
export class VisibleWorktreeRefresher {
  private readonly reports = new Map<number, Set<string>>();
  private readonly lastRead = new Map<string, number>();
  private readonly fingerprints = new Map<string, string>();
  private readonly checkoutRefFingerprints = new Map<string, string>();
  private readonly checkoutIndexFingerprints = new Map<string, string>();
  /**
   * Rows whose refs or index moved but that their status cost has not let us
   * read yet. The fingerprint is consumed when it is compared, so without this
   * a held-back move would wait out the full stale window instead of the
   * shorter moved-row gap.
   */
  private readonly pendingMoved = new Set<string>();
  private running: Promise<void> | null = null;

  constructor(private readonly deps: VisibleRefreshDeps) {}

  /** Replace one window's visible set. */
  report(webContentsId: number, worktreeIds: readonly string[]): void {
    this.reports.set(
      webContentsId,
      new Set(worktreeIds.slice(0, VISIBLE_REPORT_CAP))
    );
  }

  /** A window closed: stop refreshing what only it was showing. */
  releaseWebContents(webContentsId: number): void {
    this.reports.delete(webContentsId);
  }

  /** Run one round; a round already running is returned, not doubled. */
  tick(): Promise<void> {
    if (this.running !== null) return this.running;
    const round = this.round().finally(() => {
      this.running = null;
    });
    this.running = round;
    return round;
  }

  private visibleIds(): string[] {
    const ids = new Set<string>();
    for (const set of this.reports.values()) {
      for (const id of set) ids.add(id);
    }
    return [...ids];
  }

  private rowsFor(ids: readonly string[]): VisibleRow[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    return this.deps.db
      .prepare(
        `SELECT w.id, w.repo_id, w.path, r.path AS repo_path,
                r.profile_id AS profile_id
         FROM worktrees w JOIN repos r ON r.id = w.repo_id
         WHERE w.id IN (${placeholders})
         ORDER BY w.id`
      )
      .all(...ids) as VisibleRow[];
  }

  private async round(): Promise<void> {
    const now = this.deps.now ?? Date.now;
    const rows = this.rowsFor(this.visibleIds());
    if (rows.length === 0) return;

    const byRepo = new Map<string, VisibleRow[]>();
    for (const row of rows) {
      const list = byRepo.get(row.repo_id) ?? [];
      list.push(row);
      byRepo.set(row.repo_id, list);
    }
    const movedRepos = new Set<string>();
    const movedWorktrees = new Set<string>();
    if (this.deps.fingerprint !== undefined) {
      const fingerprint = this.deps.fingerprint;
      for (const [repoId, list] of byRepo) {
        const first = list[0];
        if (first === undefined) continue;
        const stamp = fingerprint(
          first.repo_path,
          list.map((row) => row.path)
        );
        const previous = this.fingerprints.get(repoId);
        this.fingerprints.set(repoId, stamp);
        if (previous !== undefined && previous !== stamp) movedRepos.add(repoId);
      }
    } else {
      // Split repository-wide common refs (FETCH_HEAD, packed-refs) from each
      // checkout's own stamp (HEAD, logs/HEAD, index) so scrolling rows in or
      // out of the viewport never falsely marks the whole repository as moved.
      for (const [repoId, list] of byRepo) {
        const first = list[0];
        if (first === undefined) continue;
        const repoStamp = repoRefsFingerprint(first.repo_path);
        const prevRepo = this.fingerprints.get(repoId);
        this.fingerprints.set(repoId, repoStamp);
        if (prevRepo !== undefined && prevRepo !== repoStamp) {
          movedRepos.add(repoId);
        }
        for (const row of list) {
          const wtRefStamp = checkoutRefFingerprint(row.path);
          const prevWtRef = this.checkoutRefFingerprints.get(row.id);
          this.checkoutRefFingerprints.set(row.id, wtRefStamp);
          const wtIndexStamp = checkoutIndexFingerprint(row.path);
          const prevWtIndex = this.checkoutIndexFingerprints.get(row.id);
          this.checkoutIndexFingerprints.set(row.id, wtIndexStamp);
          if (prevWtRef !== undefined && prevWtRef !== wtRefStamp) {
            // A HEAD / logs/HEAD move (commit, merge, reset, checkout) can change
            // siblings' `behindDefault` / `mergedIntoDefault` badges too.
            movedRepos.add(repoId);
          } else if (prevWtIndex !== undefined && prevWtIndex !== wtIndexStamp) {
            // Index-only staging changes affect only this checkout.
            movedWorktrees.add(row.id);
          }
        }
      }
    }

    const staleAfter =
      VISIBLE_STALE_MS * (this.deps.isFocused() ? 1 : UNFOCUSED_STALE_FACTOR);
    const at = now();
    // The newer of this refresher's own read and the stored snapshot: the
    // selected worktree's poll and every header operation re-read too, and a
    // row one of them just refreshed is not due again here.
    // One snapshot read per row per round: the sort below compares rows
    // O(d log d) times, and each uncached lookup is a SQLite query.
    const lastReads = new Map<string, number>();
    const lastOf = (id: string): number => {
      const known = lastReads.get(id);
      if (known !== undefined) return known;
      const updated = this.deps.state.getCached(id)?.updatedAt;
      const parsed = updated === undefined ? Number.NaN : Date.parse(updated);
      // A stamp later than now means the wall clock stepped back (a manual
      // change, a VM resumed): it proves nothing, and honoring it would stall
      // the row until the clock caught up, possibly for hours.
      const usable = (stamp: number | undefined): number =>
        stamp === undefined || Number.isNaN(stamp) || stamp > at ? 0 : stamp;
      const last = Math.max(usable(this.lastRead.get(id)), usable(parsed));
      lastReads.set(id, last);
      return last;
    };
    // A row scrolled out of view is read fresh whenever it comes back.
    const onScreen = new Set(rows.map((row) => row.id));
    for (const id of this.pendingMoved) {
      if (!onScreen.has(id)) this.pendingMoved.delete(id);
    }
    for (const row of rows) {
      if (movedRepos.has(row.repo_id) || movedWorktrees.has(row.id)) {
        this.pendingMoved.add(row.id);
      }
    }
    const isMoved = (row: VisibleRow): boolean => this.pendingMoved.has(row.id);
    // A moved row skips the stale wait, and a stale one is due by the clock,
    // but neither may read a slow checkout faster than its cost allows: a
    // 16s status every 30s is a third of a core for a row merely on screen.
    const isDue = (row: VisibleRow): boolean => {
      const age = at - lastOf(row.id);
      const cost = this.deps.statusCostMs?.(row.id) ?? null;
      if (isMoved(row)) {
        return age >= statusCostGapMs(cost, ACTIVE_STATUS_GAP_FACTOR);
      }
      return age >= Math.max(
        staleAfter,
        statusCostGapMs(cost, VISIBLE_STATUS_GAP_FACTOR) *
          (this.deps.isFocused() ? 1 : UNFOCUSED_STALE_FACTOR)
      );
    };
    const due = rows
      .filter(isDue)
      // A repository or checkout whose refs just moved goes first, then oldest first,
      // so a fleet larger than one batch still converges.
      .sort(
        (a, b) =>
          Number(isMoved(b)) - Number(isMoved(a)) ||
          lastOf(a.id) - lastOf(b.id)
      )
      .slice(0, VISIBLE_BATCH);
    if (due.length === 0) return;

    const changed: VisibleRow[] = [];
    await mapLimit(due, ROUND_CONCURRENCY, async (row) => {
      const before = this.deps.state.getCached(row.id);
      this.pendingMoved.delete(row.id);
      const fresh = await this.deps.state.compute(row.id);
      this.lastRead.set(row.id, now());
      if (fresh === null) return;
      if (before === null || stateChanged(before, fresh)) changed.push(row);
    });
    if (changed.length === 0) return;

    // One tree reload per profile and one graph invalidation per repository
    // for the whole round: the per-worktree refresher emits all three for each
    // row, which for a batch of eight is eight full sidebar reloads.
    const repos = new Set<string>();
    const profiles = new Map<string, Set<string>>();
    for (const row of changed) {
      this.deps.emit.worktreeChanged(row.id);
      repos.add(row.repo_id);
      const ids = profiles.get(row.profile_id) ?? new Set<string>();
      ids.add(row.repo_id);
      profiles.set(row.profile_id, ids);
    }
    for (const repoId of repos) this.deps.emit.graphChanged(repoId);
    for (const [profileId, ids] of profiles) {
      this.deps.emit.repoChanged(profileId, [...ids]);
    }
  }
}

const gitDirCache = new Map<string, string | null>();

/**
 * The directory Git keeps a checkout's own state in: `<path>/.git` for a
 * primary checkout, or the `gitdir:` a linked worktree's `.git` file names.
 * Read from disk rather than asked of Git, because this runs every few
 * seconds per visible repository and its whole point is to spawn nothing.
 */
export function checkoutGitDir(checkoutPath: string): string | null {
  const cached = gitDirCache.get(checkoutPath);
  if (cached !== undefined) return cached;
  const dotGit = join(checkoutPath, ".git");
  let dir: string | null = null;
  try {
    if (statSync(dotGit).isDirectory()) {
      dir = dotGit;
    } else {
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      const target = match?.[1]?.trim();
      if (target !== undefined && target !== "") {
        dir = isAbsolute(target) ? target : resolve(checkoutPath, target);
      }
    }
  } catch {
    dir = null;
  }
  // A missing checkout is not cached: it may be a volume that is mounted later.
  if (dir !== null) gitDirCache.set(checkoutPath, dir);
  return dir;
}

/** A linked worktree's gitdir names the shared one in its `commondir` file. */
function commonDirOf(gitDir: string): string {
  const pointer = join(gitDir, "commondir");
  if (!existsSync(pointer)) return gitDir;
  try {
    const target = readFileSync(pointer, "utf8").trim();
    return isAbsolute(target) ? target : resolve(gitDir, target);
  } catch {
    return gitDir;
  }
}

function stamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "-";
  }
}

/** Repository-wide ref stamp (`FETCH_HEAD` + `packed-refs`) independent of which worktrees are visible. */
export function repoRefsFingerprint(repoPath: string): string {
  const primary = checkoutGitDir(repoPath);
  if (primary === null) return "missing";
  const common = commonDirOf(primary);
  return `${stamp(join(common, "FETCH_HEAD"))}|${stamp(join(common, "packed-refs"))}`;
}

/** Single-checkout HEAD/reflog stamp (`HEAD`, `logs/HEAD`). */
export function checkoutRefFingerprint(worktreePath: string): string {
  const dir = checkoutGitDir(worktreePath);
  if (dir === null) return "missing";
  return `${stamp(join(dir, "HEAD"))}|${stamp(join(dir, "logs", "HEAD"))}`;
}

/** Single-checkout index stamp (`index`). */
export function checkoutIndexFingerprint(worktreePath: string): string {
  const dir = checkoutGitDir(worktreePath);
  if (dir === null) return "missing";
  return stamp(join(dir, "index"));
}

/** Single-checkout stamp (`HEAD`, `logs/HEAD`, `index`). */
export function checkoutFingerprint(worktreePath: string): string {
  const dir = checkoutGitDir(worktreePath);
  if (dir === null) return "missing";
  return `${stamp(join(dir, "HEAD"))}|${stamp(join(dir, "logs", "HEAD"))}|${stamp(join(dir, "index"))}`;
}

/**
 * A change stamp for everything outside work can do to a repository's refs,
 * read with `stat` alone. `FETCH_HEAD` is rewritten by every fetch (even one
 * that brings nothing); `packed-refs` moves on a pack or prune; each
 * checkout's `HEAD`, `logs/HEAD` and `index` move on a pull, commit, checkout
 * or stage. A push that moves only a loose remote-tracking ref is not seen
 * here, and the stale read catches it within `VISIBLE_STALE_MS`.
 */
export function refsFingerprint(
  repoPath: string,
  worktreePaths: readonly string[]
): string {
  const repo = repoRefsFingerprint(repoPath);
  if (repo === "missing") return "missing";
  return [repo, ...worktreePaths.map(checkoutFingerprint)].join("|");
}

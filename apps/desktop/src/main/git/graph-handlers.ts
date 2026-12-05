import { createHash } from "node:crypto";
import {
  type Commit,
  type LaneGraph,
  err,
  isMergeQueueRemoteRef,
  type LaneBranchInfo,
  type MovedTag,
  ok
} from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { prSummaryFromRow, prSummarySelect } from "../forge/pr-row";
import type { DB } from "../persistence/db";
import { limitConcurrency } from "../util/map-limit";
import { execGit, type GitExec } from "./dugite";
import { missingWorktreeError } from "./worktree-liveness";
import {
  branchTips,
  isUnbornHead,
  listLocalBranchNames,
  readLog,
  readLogRefs,
  readUniqueCommits,
  readUnpushedCommits,
  selectActiveBranches,
  selectAllGraphBranches,
  topoMergeCommits,
  unappliedUpstreams
} from "./git-service";
import { readGraphTagIndex, tagPriority, type GraphLocalTag } from "./graph-tags";
import { readRemoteConfig, tagSourcesFor } from "./tag-sources";
import { readShallowState } from "./shallow-history";
import type { WorktreeStateService } from "./worktree-state";

/** The repo-level part of the lane graph (same for every worktree of a repo);
 *  only the HEAD dot varies per worktree, so this is cached and reused. */
type CachedLanes = {
  tags: NonNullable<LaneGraph["tags"]>;
  /** Every local tag on a commit by name, for the per-request published comparison. */
  localTags: Map<string, GraphLocalTag>;
  /** Configured remote names: who publishes tags is chosen among them. */
  remotes: string[];
  commits: Commit[];
  tips: Record<string, string[]>;
  /** commit hash → remote-tracking refs tipped there (e.g. "origin/main"). */
  remoteTips: Record<string, string[]>;
  branches: Record<string, LaneBranchInfo>;
  defaultBranch: string;
  /** The resolvable ref for the default branch (e.g. "origin/develop"). */
  defaultRef: string;
  /** Tips of each remote's copy of the default branch. */
  defaultRefTips: string[];
  /** Local branch → its upstream, for branches holding unapplied upstream
   *  work. Repo-level, so the per-worktree step can consult it for free. */
  upstreamOf: Record<string, string>;
  shownBranches: string[];
  upstreamRefs: string[];
  matchedBranches: number;
  hiddenBranches: number;
  /** The branch refs as they stood when this build began (`readRefsStamp`). */
  refsStamp: string;
  at: number;
};
type LaneCacheEntry = {
  lanes: CachedLanes;
  // Supplements belong to this exact base. An old request can finish building
  // one after invalidation without exposing it to the replacement entry.
  supplements: Map<string, CachedLanes>;
};
const LANE_TTL_MS = 30_000;
/** Trunk window — recent default-branch history drawn as the spine. */
const TRUNK_CAP = 150;
/** Cap on the one-walk union of all branch segments (not-in-trunk commits). */
const UNIQUE_CAP = 500;
/** Most branches drawn as lanes in "active" scope — a machine with hundreds of
 *  active worktree branches must not become a 400-lane curtain. Most recent
 *  first; the toolbar reports "N of M". */
const ACTIVE_DRAW_CAP = 30;

/**
 * A digest of every local and remote-tracking branch tip. A cached build is
 * only served while this still matches: refs move without a `graph:changed`
 * reaching the renderer (a pull fetches, then fast-forwards seconds later; an
 * agent pulls in a terminal), and a build that read them in between draws the
 * trunk dashed until something forces a rebuild. Null when git cannot answer,
 * which never matches. Tags are left out: tag commands invalidate the graph
 * themselves, and a repo can carry tens of thousands of them.
 */
async function readRefsStamp(git: GitExec, cwd: string): Promise<string | null> {
  const raw = await git(
    ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes"],
    cwd
  );
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  // GitHub's merge-group refs come and go with every queue run and are never
  // drawn, so they must not invalidate the lanes either.
  const drawn = raw.value.stdout.split("\n").filter((line) => {
    const space = line.indexOf(" ");
    return space < 0 || !isMergeQueueRemoteRef(line.slice(space + 1));
  });
  return createHash("sha1").update(drawn.join("\n")).digest("hex");
}

/**
 * Local tags whose published value differs, where either value is drawn. Read
 * per request from the stored comparison (never cached with the lanes: a tag
 * check moves it without moving a ref), so it costs no Git.
 */
function drawnMovedTags(
  db: DB,
  repoId: string,
  lanes: Pick<CachedLanes, "localTags" | "remotes">,
  commits: readonly Commit[]
): MovedTag[] {
  const drawn = new Set(commits.map((commit) => commit.hash));
  const moves = tagSourcesFor(db).store.moves(repoId, lanes.remotes, lanes.localTags.values());
  const out: MovedTag[] = [];
  for (const [name, published] of moves) {
    const tag = lanes.localTags.get(name);
    if (tag === undefined) continue;
    if (!drawn.has(tag.targetId) && !drawn.has(published.targetId)) continue;
    // A published commit that is drawn is in this repository.
    out.push({
      name,
      local: {
        objectId: tag.objectId,
        targetId: tag.targetId,
        // A tag that peels to a commit other than its own object is annotated.
        kind: tag.objectId === tag.targetId ? "lightweight" : "annotated"
      },
      published: drawn.has(published.targetId) ? { ...published, available: true } : published
    });
  }
  return out;
}

/** The most prominent tag on `hash` that is not hidden, as the scan picks one. */
function visibleTagAt(
  all: Iterable<GraphLocalTag>,
  hash: string,
  hidden: ReadonlyMap<string, string>
): NonNullable<LaneGraph["tags"]>[string] | undefined {
  let best: { name: string; annotated: boolean; priority: number } | undefined;
  for (const tag of all) {
    if (tag.targetId !== hash || hidden.has(tag.name)) continue;
    // A tag that peels to a commit other than its own object is annotated.
    const annotated = tag.objectId !== tag.targetId;
    const priority = tagPriority(tag.name, annotated);
    if (priority > 0 && (best === undefined || priority > best.priority)) best = { name: tag.name, annotated, priority };
  }
  return best === undefined ? undefined : { name: best.name, kind: best.annotated ? "annotated" : "lightweight" };
}

export function registerGraphHandlers(
  bus: CommandBus,
  db: DB,
  state: WorktreeStateService
): (repoId: string) => void {
  const laneCache = new Map<string, LaneCacheEntry>();
  const laneBuilds = new Map<string, symbol>();
  // Shared across requests: overlapping graph rebuilds share this ceiling.
  const git = limitConcurrency(execGit, 6);
  bus.register("graph:log", async (req) => {
    const wt = db
      .prepare("SELECT path, repo_id FROM worktrees WHERE id = ?")
      .get(req.worktreeId) as { path: string; repo_id: string } | undefined;
    if (wt === undefined) {
      return err({
        kind: "repo",
        code: "not_found",
        message: "worktree not found"
      });
    }
    const gone = missingWorktreeError(db, req.worktreeId);
    if (gone !== null) return err(gone);

    const [def, unborn] = await Promise.all([
      state.resolveDefaultBranch(wt.repo_id, wt.path),
      isUnbornHead(git, wt.path)
    ]);
    if (!unborn.ok) return unborn;
    if (unborn.value) {
      return ok({ commits: [], branchRoot: null, defaultBranch: def.name });
    }

    const [commits, mb] = await Promise.all([
      readLog(git, wt.path, req.limit ?? 200),
      git(["merge-base", "HEAD", def.ref], wt.path)
    ]);
    if (!commits.ok) return commits;

    let branchRoot: string | null = null;
    if (mb.ok && mb.value.exitCode === 0) {
      const hash = mb.value.stdout.trim();
      branchRoot = hash !== "" ? hash : null;
    }

    return ok({ commits: commits.value, branchRoot, defaultBranch: def.name });
  });

  bus.register("graph:lanes", async (req) => {
    // SHA-1 and SHA-256 object IDs, and nothing between: a range would admit
    // lengths git cannot resolve, which then have to fail somewhere worse.
    if (req.revealHash !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(req.revealHash)) {
      return err({ kind: "git", code: "invalid_commit", message: "Invalid commit object ID" });
    }
    const wt = db
      .prepare(
        `SELECT w.path AS path, w.repo_id AS repo_id, w.branch AS branch,
                p.email AS email
         FROM worktrees w
         JOIN repos r ON r.id = w.repo_id
         JOIN profiles p ON p.id = r.profile_id
         WHERE w.id = ?`
      )
      .get(req.worktreeId) as
      | { path: string; repo_id: string; branch: string | null; email: string }
      | undefined;
    if (wt === undefined) {
      return err({ kind: "repo", code: "not_found", message: "worktree not found" });
    }
    const gone = missingWorktreeError(db, req.worktreeId);
    if (gone !== null) return err(gone);

    const [unborn, refsStamp] = await Promise.all([
      isUnbornHead(git, wt.path),
      readRefsStamp(git, wt.path)
    ]);
    if (!unborn.ok) return unborn;
    if (unborn.value) {
      const def = await state.resolveDefaultBranch(wt.repo_id, wt.path);
      return ok({
        commits: [],
        tips: {},
        remoteTips: {},
        branches: {
          ...(wt.branch === null
            ? {}
            : {
                [wt.branch]: {
                  worktreeId: req.worktreeId,
                  worktreePath: wt.path
                }
              })
        },
        head: "",
        headOnlyCommits: [],
        defaultBranch: def.name,
        defaultRef: def.ref,
        defaultRefTips: [],
        shownBranches: [],
        upstreamRefs: [],
        matchedBranches: 0,
        hiddenBranches: 0
      });
    }

    // The branch set + union log is the same for every worktree in a repo — only
    // the HEAD dot moves — so compute it once and cache it. A plain worktree
    // switch reuses the cache (one cheap rev-parse and a for-each-ref); `force`
    // (a real change), the TTL, and any branch ref that moved recompute it.
    // The stamp is read BEFORE the build reads anything, so a ref that moves
    // mid-build leaves the entry older than its refs, never newer.
    const key = `${wt.repo_id}:${req.scope}`;
    let entry = laneCache.get(key);
    const fresh =
      entry !== undefined &&
      req.force !== true &&
      refsStamp !== null &&
      entry.lanes.refsStamp === refsStamp &&
      Date.now() - entry.lanes.at < LANE_TTL_MS;

    if (!fresh) {
      const build = Symbol();
      laneBuilds.set(key, build);
      const def = await state.resolveDefaultBranch(wt.repo_id, wt.path);

      const select = async () => {
        if (req.scope === "all") {
          // Everything in flight: unmerged local + remote branches, recency-capped.
          const all = await selectAllGraphBranches(git, wt.path, def.ref, def.name);
          return all.ok
            ? ok({ shown: all.value.branches, matchedBranches: all.value.total, hiddenBranches: 0 })
            : all;
        }
        const worktreeBranches = new Set(
          (
            db
              .prepare("SELECT branch FROM worktrees WHERE repo_id = ?")
              .all(wt.repo_id) as { branch: string }[]
          ).map((r) => r.branch)
        );
        const mergedPrBranches = new Set(
          (
            db
              .prepare(
                "SELECT branch FROM branch_pr WHERE repo_id = ? AND state = 'merged'"
              )
              .all(wt.repo_id) as { branch: string }[]
          ).map((r) => r.branch)
        );
        // Recency-sorted (listLocalBranchNames sorts by committerdate).
        const [allLocal, active] = await Promise.all([
          listLocalBranchNames(git, wt.path),
          selectActiveBranches(git, wt.path, {
            defaultRef: def.ref,
            defaultName: def.name,
            email: wt.email,
            worktreeBranches,
            mergedPrBranches
          })
        ]);
        if (!allLocal.ok) return allLocal;
        if (!active.ok) return active;
        // Draw the most recently committed active branches, capped.
        const activeSet = new Set(active.value);
        const shown = allLocal.value
          .filter((b) => activeSet.has(b))
          .slice(0, ACTIVE_DRAW_CAP);
        const matchedBranches = active.value.length;
        const totalOther = allLocal.value.filter((b) => b !== def.name).length;
        const hiddenBranches = Math.max(0, totalOther - shown.length);
        return ok({ shown, matchedBranches, hiddenBranches });
      };
      const [selection, tips, unapplied, tags, remoteConfig] = await Promise.all([
        select(),
        branchTips(git, wt.path),
        unappliedUpstreams(git, wt.path),
        readGraphTagIndex(git, wt.path),
        readRemoteConfig(git, wt.path)
      ]);
      if (!selection.ok) return selection;
      const { shown, matchedBranches, hiddenBranches } = selection.value;
      if (!tips.ok) return tips;
      // Every remote's copy of the default branch joins the trunk walk, so a
      // remote-ahead trunk (origin/main, or upstream/main on a fork) is in the
      // window — the graph draws it as the dashed top of the spine, with the
      // remote ref's chip at its tip.
      const remoteDefaultRefs: string[] = [];
      const defaultRefTips = new Set<string>();
      for (const [hash, names] of Object.entries(tips.value.remote)) {
        for (const n of names) {
          if (n.slice(n.indexOf("/") + 1) !== def.name) continue;
          remoteDefaultRefs.push(n);
          defaultRefTips.add(hash);
        }
      }

      // A branch behind its upstream has fetched commits that no local ref
      // reaches. The trunk already gets this through `remoteDefaultRefs`;
      // without the same for every other drawn branch, origin/releases/1.0's
      // commits sit in the object store and are never drawn — the lane reads
      // as current when it is a commit short, and the "↓1" in the sidebar has
      // nothing to point at. Their refs ride in `upstreamRefs` — NOT in
      // `shownBranches`, which the toolbar counts as active branches — and the
      // renderer draws that union, dashing them as fetched-but-unapplied.
      if (!unapplied.ok) return unapplied;
      // The trunk's own remotes are already walked and drawn as the spine.
      // Re-adding one here would hand the default branch's ref to a feature
      // branch's lane, so any branch TRACKING the trunk — common for branches
      // cut from main and never pushed — contributes nothing extra.
      const trunkRefs = new Set([def.ref, ...remoteDefaultRefs]);
      const upstreamOf: Record<string, string> = {};
      for (const u of unapplied.value) {
        if (u.branch === def.name || trunkRefs.has(u.upstream)) continue;
        upstreamOf[u.branch] = u.upstream;
      }
      const drawn = new Set(shown);
      const upstreamRefs = [
        ...new Set(
          shown
            .map((b) => upstreamOf[b])
            .filter((r): r is string => r !== undefined && !drawn.has(r))
        )
      ];
      const walkRefs = [...shown, ...upstreamRefs];

      // Compose the log from segments instead of one flat window: a busy trunk
      // would otherwise flood `git log refs -n N` and silently drop every
      // branch tip older than the trunk's newest N commits. Trunk and branch
      // segments are fetched separately (branch segments in ONE not-in-trunk
      // walk) and topo-merged, so every drawn branch is genuinely present.
      const [trunk, uniques] = await Promise.all([
        readLogRefs(
          git,
          wt.path,
          [...new Set([def.ref, ...remoteDefaultRefs])],
          req.limit ?? TRUNK_CAP
        ),
        readUniqueCommits(
          git,
          wt.path,
          def.ref,
          walkRefs,
          UNIQUE_CAP
        )
      ]);
      if (!trunk.ok) return trunk;
      if (!uniques.ok) return uniques;

      // Per-branch adornments for the tip chips: PR (from branch_pr) and the
      // worktree the branch is checked out in. Repo-level like everything
      // else in this cache.
      const branchInfo: Record<string, LaneBranchInfo> = {};
      const wtRows = db
        .prepare("SELECT id, branch, path FROM worktrees WHERE repo_id = ?")
        .all(wt.repo_id) as { id: string; branch: string; path: string }[];
      for (const row of wtRows) {
        branchInfo[row.branch] = { worktreeId: row.id, worktreePath: row.path };
      }
      const prRows = db
        .prepare(
          `SELECT branch, ${prSummarySelect("branch_pr", "")}
           FROM branch_pr WHERE repo_id = ? AND number IS NOT NULL`
        )
        .all(wt.repo_id) as (Record<string, unknown> & { branch: string })[];
      for (const row of prRows) {
        // Same projection the sidebar uses: a branch chip's card has to carry
        // the same detail as the same PR's chip anywhere else.
        const pr = prSummaryFromRow(row, "");
        if (pr === undefined) continue;
        const entry = (branchInfo[row.branch] ??= {});
        entry.pr = pr;
      }

      // Tags are decoration on a commit row. A refs/tags directory this
      // process cannot read is a reason to draw no chips, not a reason to
      // refuse the graph — which is what returning the error here would do.
      const lanes: CachedLanes = {
        tags: tags.ok ? tags.value.prominent : {},
        localTags: new Map((tags.ok ? tags.value.all : []).map((tag) => [tag.name, tag])),
        remotes: remoteConfig.ok ? remoteConfig.value.map((remote) => remote.name) : [],
        commits: topoMergeCommits([trunk.value, uniques.value]),
        tips: tips.value.local,
        remoteTips: tips.value.remote,
        branches: branchInfo,
        defaultBranch: def.name,
        defaultRef: def.ref,
        defaultRefTips: [...defaultRefTips],
        upstreamOf,
        shownBranches: shown,
        upstreamRefs,
        matchedBranches,
        hiddenBranches,
        refsStamp: refsStamp ?? "",
        at: Date.now()
      };
      entry = { lanes, supplements: new Map() };
      // A newer build or a repo invalidation can supersede this snapshot.
      // The request still gets its result, but later windows must read afresh.
      if (laneBuilds.get(key) === build) {
        laneCache.set(key, entry);
        laneBuilds.delete(key);
      }
    }
    if (entry === undefined) {
      return err({ kind: "repo", code: "graph_failed", message: "graph unavailable" });
    }
    const cached = entry.lanes;

    // HEAD is per-worktree — always resolve it (one cheap call).
    const headSha = await git(["rev-parse", "HEAD"], wt.path);
    const head =
      headSha.ok && headSha.value.exitCode === 0
        ? headSha.value.stdout.trim()
        : "";

    // Unlike the lanes themselves, this is specific to the selected
    // worktree. It gives the renderer an authoritative answer to "is this
    // commit beyond the default ref?" without guessing from visual lanes or
    // from a ref chip. In particular, a detached checkout should not lend its
    // label to every shared ancestor in the graph.
    let headOnlyCommits: string[] = [];
    // Which of HEAD's commits are already on a remote, so "Edit history from
    // here" can say a rewrite will need a force push.
    let headUnpushedCommits: string[] | undefined;
    // Per request, like the moved tags: deepening moves no ref, so a cached
    // build cannot know the boundary moved. A complete repository pays one
    // `rev-parse`; a failed read draws no boundary, never a wrong one.
    const shallowRead = readShallowState(git, wt.path, cached.defaultRef);
    if (head !== "") {
      const [headOnly, unpushed] = await Promise.all([
        readUniqueCommits(git, wt.path, cached.defaultRef, [head], UNIQUE_CAP),
        readUnpushedCommits(git, wt.path, head, UNIQUE_CAP)
      ]);
      // Context labeling is supplemental. Preserve a usable graph if this
      // extra rev walk cannot run (for example, a transiently unavailable
      // worktree); the card simply omits branch context in that case.
      if (headOnly.ok) headOnlyCommits = headOnly.value.map((commit) => commit.hash);
      if (unpushed.ok) headUnpushedCommits = unpushed.value;
    }

    // Two things the repo-level walk can miss for THIS worktree:
    //
    //   • HEAD itself — a detached checkout, or a branch the active filter hid
    //     (merged via PR, or past the recency cap). The graph must still show
    //     "you are here".
    //   • the checked-out branch's unapplied upstream work, when that branch
    //     did not make the drawn set. The branch the user is focused on is the
    //     one place we must never skip this: being told "↓1" while the graph
    //     omits the commit is the whole complaint.
    //
    // Cached per head SHA + upstream; repos with few odd worktrees pay rarely.
    const headBranch = wt.branch ?? "";
    const headUpstream =
      headBranch === "" ? undefined : cached.upstreamOf[headBranch];
    // The upstream ref to add, or undefined when the repo-level walk already
    // drew it (or there is nothing unapplied to draw).
    // Checked against both lists: in "all" scope a remote whose local branch is
    // merged is drawn as a branch in its own right, and appending it again
    // would draw the same ref twice.
    const missingUpstream =
      headUpstream !== undefined &&
      !cached.upstreamRefs.includes(headUpstream) &&
      !cached.shownBranches.includes(headUpstream)
        ? headUpstream
        : undefined;
    const missingHead =
      head !== "" && !cached.commits.some((c) => c.hash === head);

    let out = cached;
    if (missingHead || missingUpstream !== undefined) {
      const supKey = `${head}:${missingUpstream ?? ""}`;
      const supCached = entry.supplements.get(supKey);
      if (
        supCached !== undefined &&
        req.force !== true &&
        refsStamp !== null &&
        supCached.refsStamp === refsStamp &&
        Date.now() - supCached.at < LANE_TTL_MS
      ) {
        out = supCached;
      } else {
        // This worktree's own line (commits not in the trunk), topo-merged
        // into the cached graph. A HEAD that IS old trunk history has no
        // unique commits — fall back to the lone commit so "you are here"
        // resolves.
        const supRefs = [
          ...(missingHead ? [head] : []),
          ...(missingUpstream !== undefined ? [missingUpstream] : [])
        ];
        const line = await readUniqueCommits(
          git,
          wt.path,
          cached.defaultRef,
          supRefs,
          80
        );
        if (!line.ok) return line;
        let extra = line.value;
        if (missingHead && !extra.some((c) => c.hash === head)) {
          const self = await readLogRefs(git, wt.path, [head], 1);
          if (self.ok) extra = [...extra, ...self.value];
        }
        out = {
          ...cached,
          commits: topoMergeCommits([cached.commits, extra]),
          upstreamRefs:
            missingUpstream !== undefined
              ? [...cached.upstreamRefs, missingUpstream]
              : cached.upstreamRefs,
          at: Date.now()
        };
        entry.supplements.set(supKey, out);
      }
    }

    // Navigation is per request: never contaminate the shared repo cache.
    let commits = out.commits;
    if (req.revealHash !== undefined && !commits.some((c) => c.hash === req.revealHash)) {
      // The reveal is an enhancement to this request, so a hash this repo
      // cannot resolve costs the caller the jump, not the graph. A stale
      // target racing a cross-repo switch is the ordinary way that happens.
      const window = await readLogRefs(git, wt.path, [req.revealHash], 40);
      if (window.ok) commits = topoMergeCommits([commits, window.value]);
    }
    // Built from the commits being drawn, not from every tag in the repo: the
    // map has at most one entry per row, and a repo with 20k tagged commits
    // should not pay for 20k of them on a graph that shows 150.
    const tags: NonNullable<LaneGraph["tags"]> = {};
    for (const commit of commits) {
      const tag = out.tags[commit.hash];
      if (tag !== undefined) tags[commit.hash] = tag;
    }
    // A hidden remote's tags are not drawn: the commit shows its next visible
    // tag, or none. Read per request, like the moved tags, from the stored
    // listings: hiding never rebuilds the lanes.
    const hiddenTags = tagSourcesFor(db).store.hidden(wt.repo_id, out.remotes, out.localTags.values());
    if (hiddenTags.size > 0) {
      for (const [hash, tag] of Object.entries(tags)) {
        if (!hiddenTags.has(tag.name)) continue;
        const next = visibleTagAt(out.localTags.values(), hash, hiddenTags);
        if (next === undefined) delete tags[hash];
        else tags[hash] = next;
      }
    }
    const movedTags = drawnMovedTags(db, wt.repo_id, out, commits);
    const shallowState = await shallowRead;
    const shallow =
      shallowState.ok && shallowState.value !== null
        ? {
            boundaries: commits
              .filter((commit) => shallowState.value!.boundaries.has(commit.hash))
              .map((commit) => commit.hash),
            remote: shallowState.value.remote,
            fetchesOnly: shallowState.value.fetchesOnly
          }
        : undefined;
    return ok({
      commits,
      tags,
      ...(movedTags.length === 0 ? {} : { movedTags }),
      tips: out.tips,
      remoteTips: out.remoteTips,
      ...(headUpstream === undefined ? {} : { headUpstream }),
      branches: out.branches,
      head,
      headOnlyCommits,
      ...(headUnpushedCommits === undefined ? {} : { headUnpushedCommits }),
      defaultBranch: out.defaultBranch,
      defaultRef: out.defaultRef,
      defaultRefTips: out.defaultRefTips,
      shownBranches: out.shownBranches,
      upstreamRefs: out.upstreamRefs,
      matchedBranches: out.matchedBranches,
      hiddenBranches: out.hiddenBranches,
      ...(shallow === undefined ? {} : { shallow })
    });
  });

  // Observe repo changes for the lifetime of the cache. A window can close
  // with a refresh queued while an older read is still running in main.
  return (repoId) => {
    for (const scope of ["active", "all"]) {
      const key = `${repoId}:${scope}`;
      laneCache.delete(key);
      laneBuilds.delete(key);
    }
  };
}

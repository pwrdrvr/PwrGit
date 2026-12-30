import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync
} from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkoutCommonGitDir, nestedWorktreePathspec } from "@pwrgit/mcp-server/nested-worktrees";
import {
  type BranchRef,
  type BranchTrackingStatus,
  changeRequestMatch,
  changeRequestNumberQuery,
  eligibleSiblingForkRemotes,
  forkTrackingRepair,
  isForkSyncRemoteEnabled,
  isMergeQueueBranchName,
  isMergeQueueRemoteRef,
  matchesForkSyncRepository,
  mirrorSyncRemotes,
  remoteFetchForgeMetadata,
  type ChangeSet,
  CHANGE_LIST_LIMIT,
  type Commit,
  type CommitFileChange,
  type CommitStats,
  type DivergenceCommitAlignment,
  type DivergenceCommit,
  type ForgeHostMap,
  type ForkDrift,
  type ForkPushBack,
  type ForkSourceTarget,
  type ForkStatus,
  type ForkSyncTarget,
  type HookRun,
  type LocalBranchSummary,
  type OpenChangeRequest,
  type PushPublishTarget,
  type PushRefPlan,
  type PushRefResult,
  type PullProgressPhase,
  PWRGIT_PULL_STASH_MESSAGE,
  pwrgitLeftOnStashMessage,
  type PwrGitError,
  type RemoteBranchPage,
  type RemoteBranchSummary,
  type RemoteDivergence,
  type RemoteEndpoint,
  type RemoteForgeIdentity,
  type RemoteResetMode,
  type RemoteResetPreview,
  type RemoteResetSnapshot,
  type RemoteSummary,
  type RepoIdentity,
  type RemoteTagAction,
  type RemoteTagPlan,
  type RemoteTagResult,
  REMOTE_BRANCH_PAGE_MAX,
  REMOTE_BRANCH_PAGE_SIZE,
  REMOTE_BRANCH_PREVIEW,
  type RepoRefs,
  type ResetTargets,
  type ResetTargetSuggestion,
  type ResolvedCommit,
  type TagPage,
  type TagSummary,
  TAG_PAGE_MAX,
  TAG_PAGE_SIZE,
  TAG_PREVIEW,
  type WorktreeForkSource,
  err,
  type FileStatus,
  ok,
  type Result
} from "@pwrgit/shared";
import { parseRemoteUrl } from "../forge/resolve";
import {
  deleteTree,
  DeleteTreeError,
  type DeleteTreeProgress
} from "../util/delete-tree";
import { delay } from "../util/timing";
import { classifyAuthFailure } from "./auth-failure";
import { isMissingRemoteRefError } from "./bulk-targeted-fetch";
import { mappedTrackingRefs, readWatchMappings, watchMappings } from "./tracking-refspec";
import { parseGitBoolean, readScopedConfigurationResult } from "./checkout-config-variance";
import { NO_OPTIONAL_LOCKS, requireExit0, type GitExec } from "./dugite";
import { readReviewedFetch } from "./bulk-fetch-freshness";
import { parseHookTrace } from "./hook-trace";
import {
  commitIdentityArgs,
  SCRUBBED_IDENTITY_ENV,
  type CommitIdentity
} from "./commit-identity";

/** A symbolic HEAD whose branch ref does not exist is a valid unborn branch.
 * Keep this stricter than a failed `rev-parse HEAD`: that can also mean a
 * corrupt ref, which callers should surface instead of disguising as empty. */
export async function isUnbornHead(
  git: GitExec,
  cwd: string
): Promise<Result<boolean>> {
  const symbolicArgs = ["symbolic-ref", "--quiet", "HEAD"];
  const symbolic = await git(symbolicArgs, cwd);
  if (!symbolic.ok) return symbolic;
  if (symbolic.value.exitCode !== 0) return ok(false);
  const headRef = symbolic.value.stdout.trim();
  if (!headRef.startsWith("refs/heads/")) return ok(false);

  const refArgs = ["show-ref", "--verify", "--quiet", headRef];
  const ref = await git(refArgs, cwd);
  if (!ref.ok) return ref;
  if (ref.value.exitCode === 0) return ok(false);
  if (ref.value.exitCode === 1) return ok(true);
  const checked = requireExit0(ref.value, refArgs);
  return checked.ok ? ok(false) : checked;
}

function mapStatusCode(c: string | undefined): FileStatus {
  switch (c) {
    case "A":
      return "A";
    case "D":
      return "D";
    case "R":
      return "R";
    case "C":
      return "C";
    case "U":
      return "U";
    default:
      return "M";
  }
}

/**
 * Parse `git status --porcelain=v2`. Ordinary/renamed entries carry an index
 * (staged) code X and a worktree (unstaged) code Y; a file can appear in both.
 */
export function parseChanges(stdout: string): ChangeSet {
  const staged: ChangeSet["staged"] = [];
  const unstaged: ChangeSet["unstaged"] = [];

  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const kind = line[0];

    if (kind === "1" || kind === "2") {
      const parts = line.split(" ");
      const xy = parts[1] ?? "..";
      const x = xy[0];
      const y = xy[1];
      const path =
        kind === "1"
          ? parts.slice(8).join(" ")
          : (parts.slice(9).join(" ").split("\t")[0] ?? "");
      if (path === "") continue;
      if (x !== "." && x !== undefined) {
        staged.push({ path, status: mapStatusCode(x), staged: true });
      }
      if (y !== "." && y !== undefined) {
        unstaged.push({ path, status: mapStatusCode(y), staged: false });
      }
    } else if (kind === "u") {
      const path = line.split(" ").slice(10).join(" ");
      if (path !== "") unstaged.push({ path, status: "U", staged: false });
    } else if (kind === "?") {
      const path = line.slice(2);
      if (path !== "") unstaged.push({ path, status: "?", staged: false });
    }
  }

  return { staged, unstaged };
}

/**
 * Cap a change set at `limit` entries per section, recording what was dropped.
 * The largest untracked folder is computed over the FULL list — it is the
 * actionable part of the notice ("dist/ is 19,800 of these"), and picking it
 * from the surviving 1,000 would name whichever folder happened to sort first.
 */
export function capChangeSet(
  set: ChangeSet,
  limit: number = CHANGE_LIST_LIMIT
): ChangeSet {
  if (set.staged.length <= limit && set.unstaged.length <= limit) return set;

  const perFolder = new Map<string, number>();
  for (const file of set.unstaged) {
    if (file.status !== "?") continue;
    const slash = file.path.lastIndexOf("/");
    if (slash <= 0) continue;
    const dir = file.path.slice(0, slash);
    perFolder.set(dir, (perFolder.get(dir) ?? 0) + 1);
  }
  let largestUntrackedFolder: { dir: string; count: number } | null = null;
  for (const [dir, count] of perFolder) {
    if (largestUntrackedFolder === null || count > largestUntrackedFolder.count) {
      largestUntrackedFolder = { dir, count };
    }
  }

  return {
    staged: set.staged.slice(0, limit),
    unstaged: set.unstaged.slice(0, limit),
    truncated: {
      staged: set.staged.length,
      unstaged: set.unstaged.length,
      largestUntrackedFolder
    }
  };
}

/** Read the staged/unstaged change set for a worktree. */
export async function readChanges(
  git: GitExec,
  cwd: string
): Promise<Result<ChangeSet>> {
  // -uall, not git's default -unormal: normal collapses a wholly-untracked
  // directory into one `? dir/` entry, which lists no files, hides how much a
  // click is about to stage, and makes a folder masquerade as a file row. The
  // renderer regroups the flat list back into folders itself.
  const raw = await git(
    [
      "status",
      "--porcelain=v2",
      "--untracked-files=all",
      // Internal child dirtiness is represented by submodules:list. Asking
      // parent status to recurse into it duplicates that state and can turn a
      // 20-child parent refresh into a long synchronous walk. Commit-pin
      // mismatches still appear as changes.
      "--ignore-submodules=dirty",
      // An agent's worktree inside this checkout is another checkout, not
      // content to stage.
      ...(await nestedWorktreePathspec(cwd))
    ],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["status"]);
  if (!checked.ok) return checked;
  return ok(capChangeSet(parseChanges(checked.value.stdout)));
}

/**
 * Live checkout guard. Unlike the Changes list, this deliberately asks Git to
 * inspect initialized submodules: branch switches can carry dirty child work
 * just as they carry dirty parent files, so suppressing those rows here would
 * bypass the user's confirmation.
 */
export async function readCheckoutDirtyCount(
  git: GitExec,
  cwd: string
): Promise<Result<number>> {
  const args = [
    "status",
    "--porcelain=v2",
    "--untracked-files=normal",
    "--ignore-submodules=none",
    // A nested worktree of this repository is never carried by a switch.
    ...(await nestedWorktreePathspec(cwd))
  ];
  const raw = await git(args, cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  return ok(
    checked.value.stdout
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("# ")).length
  );
}

/**
 * Pathspecs per git invocation. Callers stage whole folders by naming every
 * file in them — exact, unlike passing the directory, which would also sweep in
 * nested folders the user never saw. That trades one long argument list for
 * precision, and Windows caps a command line at ~32 KB, so long lists are split
 * across runs rather than truncated.
 */
const PATHSPEC_BATCH = 100;

async function runBatched(
  git: GitExec,
  cwd: string,
  prefix: string[],
  paths: string[]
): Promise<Result<void>> {
  if (paths.length === 0) return ok(undefined);
  for (let i = 0; i < paths.length; i += PATHSPEC_BATCH) {
    const batch = paths.slice(i, i + PATHSPEC_BATCH);
    const raw = await git([...prefix, "--", ...batch], cwd);
    if (!raw.ok) return raw;
    const checked = requireExit0(raw.value, prefix);
    if (!checked.ok) return checked;
  }
  return ok(undefined);
}

export async function stagePaths(
  git: GitExec,
  cwd: string,
  paths: string[]
): Promise<Result<void>> {
  return runBatched(git, cwd, ["add"], paths);
}

export async function unstagePaths(
  git: GitExec,
  cwd: string,
  paths: string[]
): Promise<Result<void>> {
  return runBatched(git, cwd, ["restore", "--staged"], paths);
}

/** Unified diff for one working-tree file. Untracked files (empty `git diff`)
 *  are rendered as a new-file diff via --no-index. */
export async function fileDiff(
  git: GitExec,
  cwd: string,
  path: string,
  staged: boolean
): Promise<Result<string>> {
  const args = staged
    ? ["diff", "--cached", "--no-color", "--", path]
    : ["diff", "--no-color", "--", path];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  if (staged || raw.value.stdout.trim() !== "") return ok(raw.value.stdout);
  // Unstaged but empty → likely untracked; synthesize a new-file diff.
  const nul = process.platform === "win32" ? "NUL" : "/dev/null";
  const untracked = await git(
    ["diff", "--no-color", "--no-index", "--", nul, path],
    cwd
  );
  // --no-index exits 1 when the files differ (the normal case here), so we take
  // stdout regardless of exit code.
  return untracked.ok ? ok(untracked.value.stdout) : ok(raw.value.stdout);
}

/** Unified diff of the changes a commit introduced (all files, renames detected). */
export async function commitDiff(
  git: GitExec,
  cwd: string,
  hash: string
): Promise<Result<string>> {
  const raw = await git(
    ["show", "--no-color", "--format=", "--patch", "-M", hash],
    cwd
  );
  if (!raw.ok) return raw;
  return ok(raw.value.stdout);
}

/** Parse `--name-status` output ("M\tpath", "R100\told\tnew", …). Renames and
 *  copies report the NEW path. */
export function parseNameStatus(stdout: string): CommitFileChange[] {
  const out: CommitFileChange[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const code = parts[0]?.[0];
    if (code === undefined) continue;
    const path = (parts.length > 2 ? parts[2] : parts[1]) ?? "";
    if (path === "") continue;
    out.push({ path, status: mapStatusCode(code) });
  }
  return out;
}

/** The files a commit touched, with status letters. */
export async function commitFiles(
  git: GitExec,
  cwd: string,
  hash: string
): Promise<Result<CommitFileChange[]>> {
  const raw = await git(
    ["show", "--name-status", "--format=", "-M", hash],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["show"]);
  if (!checked.ok) return checked;
  return ok(parseNameStatus(checked.value.stdout));
}

/** Sum Git's tab-delimited numstat output. Binary entries are represented by
 * dashes and deliberately contribute neither additions nor deletions. */
export function parseNumstat(stdout: string): CommitStats {
  let additions = 0;
  let deletions = 0;
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const [added = "", removed = ""] = line.split("\t", 3);
    const addedCount = Number.parseInt(added, 10);
    const removedCount = Number.parseInt(removed, 10);
    if (Number.isFinite(addedCount)) additions += addedCount;
    if (Number.isFinite(removedCount)) deletions += removedCount;
  }
  return { additions, deletions };
}

/** Diffstat for one commit. Merge commits use their first parent, the same
 * comparison that makes a single-commit diff useful in the UI. */
export async function commitStats(
  git: GitExec,
  cwd: string,
  hash: string
): Promise<Result<CommitStats>> {
  const raw = await git(
    ["show", "--format=", "--numstat", "--diff-merges=first-parent", hash],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["show"]);
  if (!checked.ok) return checked;
  return ok(parseNumstat(checked.value.stdout));
}

/** Unified diff of ONE file within a commit. */
export async function commitFileDiff(
  git: GitExec,
  cwd: string,
  hash: string,
  path: string
): Promise<Result<string>> {
  const raw = await git(
    ["show", "--no-color", "--format=", "--patch", "-M", hash, "--", path],
    cwd
  );
  if (!raw.ok) return raw;
  return ok(raw.value.stdout);
}

export type { CommitIdentity } from "./commit-identity";

/**
 * Commit staged changes under a per-commit identity override — PwrGit never
 * writes repo-local `user.email` (KTD4). The override is complete
 * (`commitIdentityArgs`, and inherited identity variables removed), so what
 * the commit footer shows is what Git records. Amend rewrites the last
 * commit and keeps its author; only the committer is this identity.
 */
export async function commitChanges(
  git: GitExec,
  cwd: string,
  message: string,
  identity: CommitIdentity,
  options: { amend?: boolean; noVerify?: boolean } = {}
): Promise<Result<{ hooks: HookRun[] }>> {
  const args = commitIdentityArgs(identity);
  args.push("commit");
  if (options.amend === true) args.push("--amend");
  if (options.noVerify === true) args.push("--no-verify");
  args.push("-m", message);

  // Tracing is observational. A temp-file or read failure must never turn a
  // successful commit into an error or prevent the commit from being tried.
  let traceDir: string | null = null;
  try {
    traceDir = mkdtempSync(join(tmpdir(), "pwrgit-hook-trace-"));
  } catch {
    // The commit can still proceed without a receipt.
  }
  const tracePath = traceDir === null ? null : join(traceDir, "events.jsonl");
  let raw: Awaited<ReturnType<GitExec>>;
  let hooks: HookRun[] = [];
  try {
    raw = await git(args, cwd, {
      env: {
        ...SCRUBBED_IDENTITY_ENV,
        ...(tracePath === null ? {} : { GIT_TRACE2_EVENT: tracePath })
      }
    });
    if (tracePath !== null && existsSync(tracePath)) {
      try {
        hooks = parseHookTrace(readFileSync(tracePath, "utf8"));
      } catch {
        // Git completed; a missing receipt is better than a false failure.
      }
    }
  } finally {
    if (traceDir !== null) {
      try { rmSync(traceDir, { recursive: true, force: true }); } catch { /* Observational cleanup. */ }
    }
  }
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    const combined = `${raw.value.stdout}\n${raw.value.stderr}`;
    const code = /nothing to commit/i.test(combined)
      ? "nothing_to_commit"
      : "commit_failed";
    const failedHook = hooks.find((hook) => hook.exitCode !== 0);
    return err({
      kind: "git",
      code,
      message: failedHook !== undefined
        ? `${failedHook.name} refused the commit`
        : raw.value.stderr.trim() || "commit failed",
      detail: combined.trim(),
      ...(failedHook === undefined ? {} : { hook: failedHook })
    });
  }
  return ok({ hooks });
}

const LOG_FORMAT = ["%H", "%P", "%an", "%ae", "%cI", "%s"].join("%x1f") + "%x1e";

/** Parse the delimited `git log` output produced with LOG_FORMAT. */
export function parseLog(stdout: string): Commit[] {
  return stdout
    .split("\x1e")
    .map((r) => r.trim())
    .filter((r) => r.length > 0)
    .map((rec) => {
      const [hash = "", parents = "", an = "", ae = "", cI = "", subject = ""] =
        rec.split("\x1f");
      const parentList = parents.trim().split(/\s+/).filter((p) => p.length > 0);
      return {
        hash,
        shortHash: hash.slice(0, 7),
        parents: parentList,
        subject,
        authorName: an,
        authorEmail: ae,
        committedAt: cI,
        isMerge: parentList.length > 1
      };
    });
}

/**
 * One commit's subject and body.
 *
 * Deliberately not folded into `LOG_FORMAT`: that format also drives the
 * 200-commit graph walk, where a body per row is payload nothing reads. A NUL
 * separates the fields — a commit message cannot contain one. `%H` leads so
 * the same ref-shadowing guard `readCommit` applies can run here too: Git
 * prefers an exact all-hex ref NAME over an object-ID prefix, and without the
 * check a branch named like a hex string answers with the wrong commit.
 */
export async function readCommitMessage(
  git: GitExec,
  cwd: string,
  hash: string,
  signal?: AbortSignal
): Promise<Result<{ subject: string; body: string } | null>> {
  const candidate = hash.trim();
  if (!/^[0-9a-f]{4,64}$/i.test(candidate)) return ok(null);
  const raw = await git(
    [
      "show",
      "--no-patch",
      "--no-show-signature",
      "--pretty=format:%H%x00%s%x00%b",
      `${candidate}^{commit}`
    ],
    cwd,
    signal === undefined ? undefined : { signal }
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) return ok(null);
  const [resolvedHash = "", subject = "", ...rest] =
    raw.value.stdout.split("\0");
  if (!resolvedHash.toLowerCase().startsWith(candidate.toLowerCase())) {
    return ok(null);
  }
  return ok({ subject, body: rest.join("\0").trim() });
}

/** Resolve one full or abbreviated SHA without walking the visible graph. */
export async function readCommit(
  git: GitExec,
  cwd: string,
  hash: string
): Promise<Result<Commit | null>> {
  const candidate = hash.trim();
  // Besides avoiding revision-option injection, this keeps ordinary palette
  // text from spawning Git probes. Four characters is Git's practical floor
  // for an abbreviated object ID; SHA-1 and SHA-256 repositories are covered.
  if (!/^[0-9a-f]{4,64}$/i.test(candidate)) return ok(null);

  const raw = await git(
    [
      "show",
      "--no-patch",
      `--pretty=format:${LOG_FORMAT}`,
      `${candidate}^{commit}`
    ],
    cwd
  );
  if (!raw.ok) return raw;
  // Missing and ambiguous abbreviations are normal search misses.
  if (raw.value.exitCode !== 0) return ok(null);
  const commit = parseLog(raw.value.stdout)[0];
  // Git's revision parser prefers an exact all-hex ref name over interpreting
  // it as an object-ID prefix. Reject that ref resolution unless its target is
  // also genuinely identified by the entered SHA.
  if (
    commit === undefined ||
    !commit.hash.toLowerCase().startsWith(candidate.toLowerCase())
  ) {
    return ok(null);
  }
  return ok(commit);
}

/** Read a page of commit history for a worktree (HEAD-first). */
export async function readLog(
  git: GitExec,
  cwd: string,
  limit: number
): Promise<Result<Commit[]>> {
  const raw = await git(
    ["log", `--pretty=format:${LOG_FORMAT}`, "-n", String(limit)],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["log"]);
  if (!checked.ok) return checked;
  return ok(parseLog(checked.value.stdout));
}

/** Read a topo-ordered union log across several refs (for the multi-lane graph). */
export async function readLogRefs(
  git: GitExec,
  cwd: string,
  refs: string[],
  limit: number
): Promise<Result<Commit[]>> {
  if (refs.length === 0) return ok([]);
  const raw = await git(
    [
      "log",
      "--topo-order",
      `--pretty=format:${LOG_FORMAT}`,
      "-n",
      String(limit),
      ...refs,
      "--"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["log"]);
  if (!checked.ok) return checked;
  return ok(parseLog(checked.value.stdout));
}

/**
 * The union of commits reachable from `refs` but NOT from `notRef`, in one
 * walk. This is how branch segments are fetched for the graph: a flat
 * `git log refs -n N` gets flooded by a busy trunk (newest N commits are all
 * trunk), silently dropping branch tips — fetching only the not-in-trunk
 * commits guarantees every branch's work is present no matter how noisy the
 * default branch is.
 *
 * `--ignore-missing` because callers pass remote-tracking refs, and every
 * fetch here runs `--prune`: a ref can vanish between being listed and being
 * walked. Without it one pruned ref is `fatal: bad revision`, which fails the
 * whole graph — a view should lose that segment, not go blank.
 *
 * Caveat: the flag covers `notRef` too. If the default ref itself disappears
 * (a renamed remote default, say) the exclusion quietly stops applying and
 * this returns plain history up to `limit` rather than erroring. Callers on
 * the repo-level path walk the trunk first, which has no such flag and fails
 * loudly there; the cached per-worktree path can serve one stale graph before
 * the TTL refreshes it.
 */
export async function readUniqueCommits(
  git: GitExec,
  cwd: string,
  notRef: string,
  refs: string[],
  limit: number
): Promise<Result<Commit[]>> {
  if (refs.length === 0) return ok([]);
  const raw = await git(
    [
      "log",
      "--topo-order",
      "--ignore-missing",
      `--pretty=format:${LOG_FORMAT}`,
      "-n",
      String(limit),
      ...refs,
      "--not",
      notRef,
      "--"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["log"]);
  if (!checked.ok) return checked;
  return ok(parseLog(checked.value.stdout));
}

/**
 * HEAD's commits that no remote-tracking ref reaches, newest first, at most
 * `limit`. These are the ones a history edit can rewrite without anyone else
 * having them; everything else on HEAD is already pushed somewhere
 * (`git log HEAD --not --remotes`, the same test as Git's own "unpushed").
 */
export async function readUnpushedCommits(
  git: GitExec,
  cwd: string,
  head: string,
  limit: number
): Promise<Result<string[]>> {
  const raw = await git(
    ["rev-list", "-n", String(limit), head, "--not", "--remotes", "--"],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["rev-list"]);
  if (!checked.ok) return checked;
  return ok(
    checked.value.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
  );
}

/**
 * Merge separately-fetched commit groups (trunk window + branch segments) into
 * one children-before-parents order, newest-first among the ready set — the
 * order the lane layout expects. Kahn's algorithm over the sub-DAG; parents
 * outside the set are simply absent (the layout draws them as trailing stubs).
 */
export function topoMergeCommits(groups: Commit[][]): Commit[] {
  const byHash = new Map<string, Commit>();
  for (const group of groups) {
    for (const c of group) if (!byHash.has(c.hash)) byHash.set(c.hash, c);
  }
  const childCount = new Map<string, number>();
  for (const c of byHash.values()) {
    for (const p of c.parents) {
      if (byHash.has(p)) childCount.set(p, (childCount.get(p) ?? 0) + 1);
    }
  }
  const at = (c: Commit): number => new Date(c.committedAt).getTime();
  const ready: Commit[] = [];
  for (const c of byHash.values()) {
    if ((childCount.get(c.hash) ?? 0) === 0) ready.push(c);
  }
  const out: Commit[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => at(b) - at(a));
    const c = ready.shift();
    if (c === undefined) break;
    out.push(c);
    for (const p of c.parents) {
      const parent = byHash.get(p);
      if (parent === undefined) continue;
      const n = (childCount.get(p) ?? 0) - 1;
      childCount.set(p, n);
      if (n === 0) ready.push(parent);
    }
  }
  return out;
}

/**
 * Branches to draw in "all" scope: everything still in flight — local heads
 * AND remote-tracking branches not merged into the default branch, most
 * recently committed first, capped. Remote branches shadowed by a same-named
 * local are dropped (the local lane covers them). This is the "is anybody
 * else working on something here?" view.
 */
export async function selectAllGraphBranches(
  git: GitExec,
  cwd: string,
  defaultRef: string,
  defaultName: string,
  cap = 40
): Promise<Result<{ branches: string[]; total: number }>> {
  const raw = await git(
    [
      "for-each-ref",
      "--sort=-committerdate",
      `--count=${cap * 3}`,
      `--no-merged=${defaultRef}`,
      "--format=%(refname)%09%(refname:short)",
      "refs/heads",
      "refs/remotes"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;

  type Entry = { short: string; remote: boolean };
  const entries: Entry[] = [];
  const locals = new Set<string>();
  for (const line of checked.value.stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [full = "", short = ""] = line.split("\t");
    if (full === "" || short === "") continue;
    if (full.startsWith("refs/heads/")) {
      entries.push({ short, remote: false });
      locals.add(short);
    } else if (!short.endsWith("/HEAD") && !isMergeQueueRemoteRef(full)) {
      entries.push({ short, remote: true });
    }
  }

  const qualified: string[] = [];
  for (const e of entries) {
    if (!e.remote) {
      if (e.short !== defaultName) qualified.push(e.short);
      continue;
    }
    const tail = e.short.replace(/^[^/]+\//, "");
    if (tail === defaultName || e.short === defaultRef) continue;
    if (locals.has(tail)) continue;
    qualified.push(e.short);
  }
  return ok({ branches: qualified.slice(0, cap), total: qualified.length });
}

/** Short names of all local branches, most recently committed first. */
export async function listLocalBranchNames(
  git: GitExec,
  cwd: string
): Promise<Result<string[]>> {
  const raw = await git(
    [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)",
      "refs/heads"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;
  return ok(
    checked.value.stdout.split("\n").map((s) => s.trim()).filter((s) => s !== "")
  );
}

/** A local branch paired with the upstream it tracks. */
export type BranchUpstream = { branch: string; upstream: string };

/**
 * Local branches whose upstream holds commits the branch does not, read from
 * `%(upstream:trackshort)`: `<` is behind, `<>` is diverged, and both mean
 * fetched work that no local ref reaches. `=` and `>` have nothing unapplied;
 * a branch with no upstream — or a gone one — reports an empty field. The
 * short form is used rather than `%(upstream:track)` because it is a fixed set
 * of symbols instead of a sentence git may translate.
 */
export function parseUnappliedUpstreams(stdout: string): BranchUpstream[] {
  const out: BranchUpstream[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const branch = (parts[0] ?? "").trim();
    const upstream = (parts[1] ?? "").trim();
    const track = (parts[2] ?? "").trim();
    if (branch === "" || upstream === "") continue;
    if (track !== "<" && track !== "<>") continue;
    out.push({ branch, upstream });
  }
  return out;
}

/** One `for-each-ref` answering "which branches are behind their upstream?" */
export async function unappliedUpstreams(
  git: GitExec,
  cwd: string
): Promise<Result<BranchUpstream[]>> {
  const raw = await git(
    [
      "for-each-ref",
      "--format=%(refname:short)%09%(upstream:short)%09%(upstream:trackshort)",
      "refs/heads"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;
  return ok(parseUnappliedUpstreams(checked.value.stdout));
}

/** Branch tips for graph ref labels, split by where the ref lives. */
export type BranchTips = {
  /** commit hash → local branch names tipped there. */
  local: Record<string, string[]>;
  /** commit hash → remote-tracking refs tipped there (e.g. "origin/main").
   *  Remote HEAD aliases (refs/remotes/&ast;/HEAD) are excluded — the graph
   *  labels concrete branches, not symrefs. */
  remote: Record<string, string[]>;
};

export async function branchTips(
  git: GitExec,
  cwd: string
): Promise<Result<BranchTips>> {
  const raw = await git(
    [
      "for-each-ref",
      "--format=%(objectname)%09%(refname)%09%(refname:short)",
      "refs/heads",
      "refs/remotes"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;

  const local: Record<string, string[]> = {};
  const remote: Record<string, string[]> = {};
  for (const line of checked.value.stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [hash = "", full = "", name = ""] = line.split("\t");
    if (hash === "" || name === "") continue;
    if (full.startsWith("refs/heads/")) {
      (local[hash] ??= []).push(name);
    } else if (full.startsWith("refs/remotes/") && !full.endsWith("/HEAD") &&
      !isMergeQueueRemoteRef(full)) {
      (remote[hash] ??= []).push(name);
    }
  }
  return ok({ local, remote });
}

/**
 * Which of `branches` contain a commit (not in the default branch) authored or
 * co-authored by `email` — computed in ONE `git log` across all of them via
 * `--source` (%S), rather than one process per branch.
 */
async function branchesIAuthored(
  git: GitExec,
  cwd: string,
  defaultRef: string,
  branches: string[],
  email: string
): Promise<Set<string>> {
  const mine = new Set<string>();
  if (email === "" || branches.length === 0) return mine;
  const fmt =
    "%S%x00%ae%x00%(trailers:key=Co-authored-by,valueonly,separator=%x1f)";
  const raw = await git(
    ["log", "--source", "--no-patch", `--format=${fmt}`, ...branches, "--not", defaultRef],
    cwd
  );
  if (!raw.ok || raw.value.exitCode !== 0) return mine;
  for (const line of raw.value.stdout.split("\n")) {
    if (line === "") continue;
    const [src = "", authorEmail = "", coauthors = ""] = line.split("\x00");
    if (src === "") continue;
    if (
      authorEmail.toLowerCase() === email ||
      coauthors.toLowerCase().includes(email)
    ) {
      mine.add(src);
    }
  }
  return mine;
}

export type ActiveBranchInput = {
  /** e.g. "origin/develop" or "main". */
  defaultRef: string;
  defaultName: string;
  /** Active profile's commit email (authored/co-authored ⇒ "mine"). */
  email: string;
  /** Branches checked out in a local worktree (always count as "mine"). */
  worktreeBranches: Set<string>;
  /** Branches with a merged PR — hidden even if not ancestry-merged (squash). */
  mergedPrBranches: Set<string>;
};

/**
 * The quiet default set: local branches with work not in the default branch
 * (ancestry-unmerged), that are "mine" (authored/co-authored a commit, or
 * checked out in a worktree), and not already merged via PR. This is what keeps
 * the lineage from becoming "everything that ever happened".
 */
export async function selectActiveBranches(
  git: GitExec,
  cwd: string,
  input: ActiveBranchInput
): Promise<Result<string[]>> {
  const raw = await git(
    [
      "for-each-ref",
      "--format=%(refname:short)",
      `--no-merged=${input.defaultRef}`,
      "refs/heads"
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;

  const candidates = checked.value.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(
      (s) =>
        s !== "" && s !== input.defaultName && !input.mergedPrBranches.has(s)
    );

  // Worktree branches are "mine" outright; the rest need an authorship check,
  // batched into a single git log.
  const worktreeMine: string[] = [];
  const others: string[] = [];
  for (const b of candidates) {
    (input.worktreeBranches.has(b) ? worktreeMine : others).push(b);
  }
  const authored = await branchesIAuthored(
    git,
    cwd,
    input.defaultRef,
    others,
    input.email.toLowerCase()
  );
  return ok([...worktreeMine, ...others.filter((b) => authored.has(b))]);
}

export type WorktreeInfo = {
  path: string;
  branch: string;
  head: string;
  detached: boolean;
  bare: boolean;
  /** Git still lists it, but its directory (or its `.git` link) is gone —
   *  the entry `git worktree prune` would drop. Never pruned repo-wide: an
   *  unmounted volume reads the same way and comes back. The indexer drops
   *  such entries one at a time instead (vanished-worktrees.ts). */
  prunable: boolean;
  /** `git worktree lock`ed, typically because it lives on removable media. */
  locked: boolean;
};

/** `locked` and `prunable` print bare or followed by a reason. */
const flagLine = (line: string, flag: string): boolean =>
  line === flag || line.startsWith(`${flag} `);

/**
 * Parse `git worktree list --porcelain` output. Blocks are separated by blank
 * lines; the first block is always the repo's primary worktree.
 */
export function parseWorktreeList(stdout: string): WorktreeInfo[] {
  const blocks = stdout
    .split(/\n\n+/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);

  const out: WorktreeInfo[] = [];
  for (const block of blocks) {
    let path = "";
    let head = "";
    let branch = "";
    let detached = false;
    let bare = false;
    let prunable = false;
    let locked = false;

    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9).trim();
      else if (line.startsWith("HEAD ")) head = line.slice(5).trim();
      else if (line.startsWith("branch "))
        branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
      else if (line === "detached") detached = true;
      else if (line === "bare") bare = true;
      else if (flagLine(line, "prunable")) prunable = true;
      else if (flagLine(line, "locked")) locked = true;
    }

    if (path === "") continue;
    if (branch === "") {
      branch = detached
        ? `detached@${head.slice(0, 7)}`
        : bare
          ? "(bare)"
          : "(unknown)";
    }
    out.push({ path, branch, head, detached, bare, prunable, locked });
  }
  return out;
}

/** List a repository's worktrees (primary first). */
export async function listWorktrees(
  git: GitExec,
  repoPath: string,
  options?: { signal?: AbortSignal }
): Promise<Result<WorktreeInfo[]>> {
  const raw = await git(
    ["worktree", "list", "--porcelain"],
    repoPath,
    options?.signal === undefined ? undefined : { signal: options.signal }
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["worktree", "list"]);
  if (!checked.ok) return checked;
  return ok(parseWorktreeList(checked.value.stdout));
}

/**
 * Classify a failure from `git branch` / `git checkout -b`. Both refuse an
 * existing name and an unusable start point with distinct messages, so the
 * dialog can point at the field that is actually wrong.
 */
function branchCreationError(stderr: string): {
  kind: "repo";
  code: string;
  message: string;
} {
  const message = stderr.trim();
  const code = /already exists/i.test(message)
    ? "already_exists"
    : /not a valid (object|branch) name|unknown revision|invalid reference/i.test(
          message
        )
      ? "invalid_start_point"
      : /is not a valid branch name/i.test(message)
        ? "invalid_branch"
        : /overwritten by checkout|local changes|would be overwritten/i.test(
              message
            )
          ? "dirty"
          : "branch_create_failed";
  return {
    kind: "repo",
    code,
    message: message !== "" ? message : "Could not create the branch"
  };
}

/** Point a new branch at a commit without touching any working copy. */
export async function createBranchAt(
  git: GitExec,
  cwd: string,
  branch: string,
  startPoint: string
): Promise<Result<void>> {
  const raw = await git(["branch", "--", branch, startPoint], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) return err(branchCreationError(raw.value.stderr));
  return ok(undefined);
}

/** Create a branch at a commit and check it out in this worktree. */
export async function checkoutNewBranchAt(
  git: GitExec,
  cwd: string,
  branch: string,
  startPoint: string
): Promise<Result<void>> {
  const raw = await git(["checkout", "-b", branch, startPoint], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) return err(branchCreationError(raw.value.stderr));
  return ok(undefined);
}

/** Create a worktree, optionally checking out a new branch. */
export async function worktreeAdd(
  git: GitExec,
  repoPath: string,
  worktreePath: string,
  branch: string,
  options: { newBranch: boolean; startPoint?: string }
): Promise<Result<void>> {
  const args = options.newBranch
    ? [
        "worktree",
        "add",
        "-b",
        branch,
        worktreePath,
        ...(options.startPoint === undefined ? [] : [options.startPoint])
      ]
    : ["worktree", "add", worktreePath, branch];
  const raw = await git(args, repoPath);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    const message = raw.value.stderr.trim();
    const code = /already exists|already checked out|already used/i.test(message)
      ? "already_exists"
      : "worktree_add_failed";
    return err({ kind: "repo", code, message: message || "worktree add failed" });
  }
  return ok(undefined);
}

/**
 * Which listed worktree is `wanted`: the spelling Git printed, else the same
 * place on disk. The fallback resolves asynchronously — a listed path on an
 * unmounted or slow volume must not stall the main process — and resolves
 * `wanted` once rather than per entry.
 */
async function findListedWorktree(
  listed: WorktreeInfo[],
  wanted: string
): Promise<number> {
  const exact = listed.findIndex((w) => w.path === wanted);
  if (exact !== -1) return exact;
  const real = await realpath(wanted).catch(() => null);
  if (real === null) return -1;
  const direct = listed.findIndex((w) => w.path === real);
  if (direct !== -1) return direct;
  for (const [index, w] of listed.entries()) {
    if ((await realpath(w.path).catch(() => null)) === real) return index;
  }
  return -1;
}

/** The worktree's `.git` link names its admin directory under the repo's. */
function worktreeAdminDir(worktreePath: string): string | null {
  try {
    const link = readFileSync(join(worktreePath, ".git"), "utf8");
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(link);
    return match?.[1] === undefined ? null : resolve(worktreePath, match[1]);
  } catch {
    return null;
  }
}

/**
 * A removal failure, worded for the person reading it: `message` opens with
 * `lead`, a short phrase the dialog sets in bold ("Permission denied"), and
 * `detail` carries what Node or Git actually said, for Details and the log.
 */
export type WorktreeRemoveError = PwrGitError & { lead?: string };

/** errno → [lead, what to know or do after it]. */
const DELETE_REASONS: Record<string, [string, string]> = {
  EACCES: ["Permission denied", "It is read-only or in use."],
  EPERM: ["Permission denied", "It is read-only or in use."],
  EBUSY: ["A file is in use", "Close the app that uses it, then retry."],
  ETXTBSY: ["A file is in use", "Close the app that uses it, then retry."],
  ENOTEMPTY: ["Something kept writing", "Stop what writes to it, then retry."],
  EROFS: ["The volume is read-only", "Nothing on it can be deleted."]
};

/** Say what stopped a delete in words, and keep the errno for Details. */
export function describeDeleteFailure(
  worktreePath: string,
  cause: unknown,
  /** False once Git has already dropped its record: Retry cannot help. */
  stillRegistered = true
): WorktreeRemoveError {
  const code = stillRegistered ? "delete_failed" : "not_a_worktree";
  const left = stillRegistered
    ? `The rest of ${worktreePath} is still on disk and still a worktree. Remove it again to continue.`
    : `The rest of ${worktreePath} is still on disk, but Git no longer lists it as a worktree. Delete the folder yourself.`;
  if (!(cause instanceof DeleteTreeError)) {
    const raw = cause instanceof Error ? cause.message : String(cause);
    return {
      kind: "repo",
      code,
      lead: "Couldn’t delete the folder",
      message: "Couldn’t delete the folder. See Details.",
      detail: `${worktreePath}: ${raw}\n${left}`
    };
  }
  const what = cause.relativePath === "" ? "the folder" : cause.relativePath;
  const known = cause.code === undefined ? undefined : DELETE_REASONS[cause.code];
  const lead = known?.[0] ?? `Couldn’t delete ${what}`;
  const why =
    cause.cause instanceof Error ? cause.cause.message : String(cause.cause);
  const items = cause.itemsDeleted === 1 ? "1 item was" : `${cause.itemsDeleted} items were`;
  return {
    kind: "repo",
    code,
    lead,
    // The dialog sets `lead` in bold only when the message opens with it.
    message:
      known === undefined ? `${lead}. See Details.` : `${lead}: couldn’t delete ${what}. ${known[1]}`,
    detail: `${why}\n${items} deleted before it stopped. ${left}`
  };
}

/**
 * `git worktree remove` itself, for what PwrGit does not delete on its own:
 * a worktree whose folder is already gone (git then only drops its record), or
 * one whose checks only Git can make (submodules, a missing `.git` link).
 */
async function gitWorktreeRemove(
  git: GitExec,
  repoPath: string,
  worktreePath: string,
  force: boolean
): Promise<Result<void, WorktreeRemoveError>> {
  const args = ["worktree", "remove"];
  if (force) args.push("--force");
  args.push(worktreePath);
  // Windows transiently locks files another process just touched — antivirus
  // scanning fresh files, or a state probe whose cwd was the worktree. Retry
  // those briefly, bounded so a genuinely stuck handle still surfaces.
  const maxAttempts = 6;
  for (let attempt = 1; ; attempt += 1) {
    const raw = await git(args, repoPath);
    if (!raw.ok) return raw;
    if (raw.value.exitCode === 0) return ok(undefined);
    const message = raw.value.stderr.trim();
    // Nothing on disk and nothing in git: an index pass forgot this entry
    // after the caller listed it (vanished-worktrees.ts). Already removed.
    if (/is not a working tree/i.test(message) && !existsSync(worktreePath)) {
      return ok(undefined);
    }
    // A retry can find the record already gone: the failed attempt dropped
    // Git's metadata before its file deletion hit the lock. Finish the delete
    // Git started — asynchronously, never `rmSync` on main — so the folder is
    // not left behind with nothing listing it.
    if (attempt > 1 && /is not a working tree/i.test(message)) {
      try {
        await deleteTree(worktreePath);
        return ok(undefined);
      } catch (cause) {
        return err(describeDeleteFailure(worktreePath, cause, false));
      }
    }
    const transient = /permission denied|device or resource busy|ebusy|eperm/i.test(
      message
    );
    if (transient && attempt < maxAttempts) {
      await delay(300 * attempt);
      continue;
    }
    const code = /modified or untracked|contains modified|is dirty|use --force/i.test(
      message
    )
      ? "dirty"
      : /is a main working tree|main worktree/i.test(message)
        ? "is_primary"
        : "worktree_remove_failed";
    if (code !== "worktree_remove_failed") {
      return err({ kind: "repo", code, message: message || "worktree remove failed" });
    }
    const firstLine =
      message.split(/\r?\n/).find((line) => line.trim() !== "")?.replace(/^(fatal|error):\s*/i, "") ??
      "worktree remove failed";
    return err({
      kind: "repo",
      code,
      lead: "Git couldn’t remove it",
      message: `Git couldn’t remove it: ${firstLine}.`,
      detail: message || "worktree remove failed"
    });
  }
}

export type WorktreeRemoveOptions = {
  force: boolean;
  /**
   * `git worktree list` for this repository, when the caller already has it —
   * a bulk removal lists each repository once instead of once per worktree.
   * Only used to find this worktree's entry, so a list taken earlier in the
   * same batch is fine.
   */
  listed?: WorktreeInfo[];
  /** Streamed while the folder is deleted, throttled to a few per second. */
  onProgress?: (progress: DeleteTreeProgress) => void;
};

/**
 * Remove a worktree; refuses when it has changes unless forced.
 *
 * PwrGit deletes the folder itself (`deleteTree`: individual unlinks, four at
 * once, progress as it goes) and only then asks Git to drop its record. Git's
 * own delete runs in one process that reports nothing, stops at the first
 * read-only directory (a Go module cache), and unregisters the worktree even
 * when it stopped — leaving a folder no list shows. The 2026-10-16 beachball
 * was the synchronous `rmSync` that used to mop up after that.
 *
 * Git's refusals are checked first, against what Git itself checks
 * (builtin/worktree.c `remove_worktree`): the main worktree, a lock, and —
 * unless forced — `status --porcelain --ignore-submodules=none`, which is the
 * exact command Git runs. Anything Git checks that this does not (submodules,
 * a missing `.git` link) is handed to `git worktree remove` unchanged.
 *
 * If the delete stops partway the worktree stays registered, its `.git` link
 * deleted last so Git still recognises what is left; the error names the
 * entry that stopped it.
 */
export async function worktreeRemove(
  git: GitExec,
  repoPath: string,
  worktreePath: string,
  options: WorktreeRemoveOptions = { force: false }
): Promise<Result<void, WorktreeRemoveError>> {
  let worktrees = options.listed;
  if (worktrees === undefined) {
    const listed = await listWorktrees(git, repoPath);
    if (!listed.ok) return listed;
    worktrees = listed.value;
  }
  const index = await findListedWorktree(worktrees, worktreePath);
  const entry = worktrees[index];
  if (entry === undefined) {
    // Git no longer lists it: another tool deleted the checkout and pruned it
    // (or git pruned on its own) before PwrGit re-indexed. Do NOT `worktree
    // prune` here — that is repo-wide and also unregisters every worktree
    // whose directory is merely unreachable right now (an unmounted volume).
    // A directory git disowns may belong to something else now (a fresh clone
    // at the same path), so never delete it — report it and leave it.
    if (existsSync(worktreePath)) {
      return err({
        kind: "repo",
        code: "not_a_worktree",
        lead: "Git no longer lists this folder",
        message: "Git no longer lists this folder as a worktree, so it was left in place. Delete it yourself.",
        detail: `${worktreePath} is not listed by git worktree list for this repository.`
      });
    }
    // Nothing on disk and nothing in git: the removal already happened.
    return ok(undefined);
  }
  if (index === 0 || entry.bare) {
    return err({
      kind: "repo",
      code: "is_primary",
      message: `${worktreePath} is the repository's main working tree`
    });
  }
  if (entry.locked) {
    return err({
      kind: "repo",
      code: "locked",
      lead: "Worktree is locked",
      message: "Worktree is locked with git worktree lock. Unlock it before removing it.",
      detail: `${worktreePath} is locked.`
    });
  }

  const adminDir = worktreeAdminDir(worktreePath);
  const ours =
    existsSync(worktreePath) &&
    adminDir !== null &&
    !entry.prunable &&
    // Git refuses a worktree with submodules unless forced; let it decide.
    (options.force ||
      (!existsSync(join(worktreePath, ".gitmodules")) &&
        !existsSync(join(adminDir, "modules"))));
  if (!ours) {
    return gitWorktreeRemove(git, repoPath, worktreePath, options.force);
  }

  if (!options.force) {
    const args = ["status", "--porcelain", "--ignore-submodules=none"];
    const raw = await git(args, worktreePath, NO_OPTIONAL_LOCKS);
    if (!raw.ok) return raw;
    const checked = requireExit0(raw.value, args);
    if (!checked.ok) return checked;
    if (checked.value.stdout.trim() !== "") {
      return err({
        kind: "repo",
        code: "dirty",
        message: `'${worktreePath}' contains modified or untracked files, use --force to delete it`
      });
    }
  }

  try {
    await deleteTree(worktreePath, options.onProgress, { deleteLast: [".git"] });
  } catch (cause) {
    return err(describeDeleteFailure(worktreePath, cause));
  }
  // The folder is gone, so this only clears Git's record of this one
  // worktree — the targeted form of what `prune` would do to all of them.
  return gitWorktreeRemove(git, repoPath, worktreePath, true);
}

function isConcurrentRefUpdate(stderr: string): boolean {
  return (
    /incorrect old value provided/i.test(stderr) ||
    /cannot lock ref\b[^\r\n]*\bis at [0-9a-f]+ but expected [0-9a-f]+/i.test(
      stderr
    )
  );
}

async function fetchWithRefRaceRetry(
  git: GitExec,
  cwd: string,
  args: string[],
  options?: Parameters<GitExec>[2]
): Promise<Result<void>> {
  // A linked worktree or another Git client can update the shared remote ref
  // after fetch reads its old value but before its ref transaction commits.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await (options === undefined ? git(args, cwd) : git(args, cwd, options));
    if (!raw.ok) return raw;
    const checked = requireExit0(raw.value, args);
    if (checked.ok) return ok(undefined);
    if (attempt === 0 && isConcurrentRefUpdate(raw.value.stderr)) continue;
    return checked;
  }
  // The loop always returns on its second attempt.
  return ok(undefined);
}

/**
 * Fetch exactly one refspec from one remote — a change request's head, which
 * no configured fetch refspec covers. Same concurrent-ref retry as every other
 * fetch here. The caller owns validating what it puts in the refspec.
 */
export async function fetchRefspec(
  git: GitExec,
  cwd: string,
  remote: string,
  refspec: string
): Promise<Result<void>> {
  return fetchWithRefRaceRetry(git, cwd, ["fetch", "--no-tags", remote, refspec]);
}

export async function fetchRefspecs(
  git: GitExec,
  cwd: string,
  remote: string,
  refspecs: readonly string[]
): Promise<Result<void>> {
  return fetchWithRefRaceRetry(git, cwd, ["fetch", "--no-tags", remote, ...refspecs]);
}

/** Fetch the checked-out branch's configured remote (or origin) and prune. */
export async function fetchRemote(
  git: GitExec,
  cwd: string,
  forceProgress = false
): Promise<Result<void>> {
  const args = ["fetch", "--prune", ...(forceProgress ? ["--progress"] : [])];
  return fetchWithRefRaceRetry(git, cwd, args);
}

/** Fetch one explicit remote and prune its deleted remote-tracking branches. */
export async function fetchNamedRemote(
  git: GitExec,
  cwd: string,
  remote: string,
  forceProgress = false
): Promise<Result<void>> {
  return fetchWithRefRaceRetry(git, cwd, [
    "fetch",
    "--prune",
    ...(forceProgress ? ["--progress"] : []),
    remote
  ]);
}

/**
 * Fetch exactly these remotes, in one `FETCH_HEAD`. What the reset dialog
 * asks for: a bare fetch refreshes only the branch's own remote, and on a fork
 * that leaves the source's tip — the one being reset to — as old as ever.
 */
export async function fetchNamedRemotes(
  git: GitExec,
  cwd: string,
  remotes: readonly string[],
  forceProgress = false
): Promise<Result<void>> {
  // Checked against the configured names rather than left to Git: after
  // `--multiple` every argument is a remote, and one that begins with `-`
  // would be read as an option instead.
  const names = await listRemoteNames(git, cwd);
  if (!names.ok) return names;
  const unknown = remotes.find((remote) => !names.value.includes(remote));
  if (unknown !== undefined || remotes.length === 0) {
    return err({
      kind: "remote",
      code: "remote_missing",
      message:
        unknown === undefined
          ? "Name at least one remote to fetch."
          : `Remote "${unknown}" no longer exists.`
    });
  }
  return fetchWithRefRaceRetry(git, cwd, [
    "fetch",
    "--prune",
    ...(forceProgress ? ["--progress"] : []),
    "--multiple",
    ...remotes
  ]);
}

/** Fetch every configured remote except those opted out with skipFetchAll. */
export async function fetchAllRemotes(
  git: GitExec,
  cwd: string,
  forceProgress = false
): Promise<Result<void>> {
  return fetchWithRefRaceRetry(git, cwd, [
    "fetch",
    "--all",
    "--prune",
    ...(forceProgress ? ["--progress"] : [])
  ]);
}

async function checkedRemoteMutation(
  git: GitExec,
  cwd: string,
  args: string[],
  fallback: string
): Promise<Result<void>> {
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 0) return ok(undefined);
  return err({
    kind: "remote",
    code: "remote_config_failed",
    message: raw.value.stderr.trim() || fallback
  });
}

async function setRemotePushUrl(
  git: GitExec,
  cwd: string,
  name: string,
  pushUrl: string | undefined
): Promise<Result<void>> {
  if (pushUrl === undefined || pushUrl.trim() === "") {
    const raw = await git(["config", "--unset-all", `remote.${name}.pushurl`], cwd);
    if (!raw.ok) return raw;
    // Exit 5 means there was no explicit push URL, which is already desired.
    if (raw.value.exitCode === 0 || raw.value.exitCode === 5) return ok(undefined);
    return err({
      kind: "remote",
      code: "remote_config_failed",
      message: raw.value.stderr.trim() || "Could not clear the remote push URL."
    });
  }
  return checkedRemoteMutation(
    git,
    cwd,
    ["config", "--replace-all", `remote.${name}.pushurl`, pushUrl.trim()],
    "Could not set the remote push URL."
  );
}

export async function addRemote(
  git: GitExec,
  cwd: string,
  input: { name: string; fetchUrl: string; pushUrl?: string }
): Promise<Result<void>> {
  const added = await checkedRemoteMutation(
    git,
    cwd,
    ["remote", "add", input.name.trim(), input.fetchUrl.trim()],
    "Could not add the remote."
  );
  if (!added.ok) return added;
  return setRemotePushUrl(git, cwd, input.name.trim(), input.pushUrl);
}

export async function updateRemote(
  git: GitExec,
  cwd: string,
  input: {
    originalName: string;
    name: string;
    fetchUrl: string;
    pushUrl?: string;
  }
): Promise<Result<void>> {
  const originalName = input.originalName.trim();
  const name = input.name.trim();
  if (originalName !== name) {
    const renamed = await checkedRemoteMutation(
      git,
      cwd,
      ["remote", "rename", originalName, name],
      "Could not rename the remote."
    );
    if (!renamed.ok) return renamed;
  }
  const updated = await checkedRemoteMutation(
    git,
    cwd,
    ["remote", "set-url", name, input.fetchUrl.trim()],
    "Could not update the remote URL."
  );
  if (!updated.ok) return updated;
  return setRemotePushUrl(git, cwd, name, input.pushUrl);
}

export async function removeRemote(
  git: GitExec,
  cwd: string,
  remote: string
): Promise<Result<void>> {
  return checkedRemoteMutation(
    git,
    cwd,
    ["remote", "remove", remote],
    "Could not remove the remote."
  );
}

export type PullOutcome = {
  /** Merge succeeded, but the final HEAD could not be confirmed. */
  headUnverified?: true;
  trackingWarning?: string;
  fastForwarded: boolean;
  /** Commit used as the merge target for a pull to an explicit ref. */
  sourceHead?: string;
  /** Local work was stashed to let the fast-forward proceed. */
  stashed: boolean;
  /** Reapplying the stash after the pull hit conflicts (markers left in-tree). */
  reappliedWithConflicts: boolean;
  /** Verified commit retained in Stashes as a recovery copy. */
  recoveryStash?: string;
};

/**
 * Where a fast-forward takes the branch: its own upstream, which is Pull, or a
 * fetched ref on another remote — a fork's source — with the remotes to fetch
 * before reading it.
 */
export type FastForwardTarget =
  | { kind: "upstream" }
  | {
      kind: "ref";
      ref: string;
      label: string;
      remotes: readonly string[];
      /** The branch that must still be checked out once the fetch is done. */
      branch: string;
    };

/**
 * Per-operation hooks a network command threads through: how it is stopped,
 * how liveness is observed, and where its raw stderr goes.
 *
 * `onStderr` is what makes a long operation legible — Git's own progress and
 * `remote:` messages are the only ground truth about where it is stuck, and
 * they exist nowhere else once the process exits.
 */
export type GitControl = {
  signal?: AbortSignal;
  onActivity?: () => void;
  onStderr?: (chunk: string) => void;
};

export type PullExecutionControl = GitControl & {
  /** An absent route permits only explicit watches, never a guessed upstream.
   * Returning null leaves the single-branch transfer to the caller. */
  fetchSelection?: (git: GitExec, tracking?: PullTracking) => Promise<Result<void> | null>;
  startRecovery?: () => PullRecoveryControl;
};

export type PullRecoveryControl = PullExecutionControl & {
  finish?: (succeeded: boolean) => void;
};

/** Wrap a `GitExec` so every command it runs carries one operation's control. */
export function controlledGit(git: GitExec, control: GitControl): GitExec {
  return (args, path, options) =>
    git(args, path, {
      ...options,
      ...(control.signal !== undefined ? { signal: control.signal } : {}),
      // A pull is force-stopped only after the generous watchdog limits, or
      // when the user cancels. The direct Git process receives SIGKILL;
      // LFS/filter children normally exit when Git and their inherited pipes
      // close.
      ...(control.signal !== undefined ? { killSignal: "SIGKILL" } : {}),
      onActivity: () => {
        options?.onActivity?.();
        control.onActivity?.();
      },
      onStderr: (chunk) => {
        options?.onStderr?.(chunk);
        control.onStderr?.(chunk);
      }
    });
}

function isPullTimeout(error: PwrGitError): boolean {
  return error.code === "pull_stalled" || error.code === "pull_timed_out";
}

type UpstreamRef = {
  trackingWarning?: string;
  name: string;
  head: string;
};

type CheckedOutRef = {
  branch: string;
  head: string;
};

type RecoverySnapshot = Pick<
  RemoteDivergence,
  "branch" | "head" | "upstreamHead"
>;

const DIVERGENCE_LOG_FORMAT = "%x1e%H%x1f%s";
const RANGE_DIFF_HEADER =
  /^\s*(?:\d+|-):\s+([0-9a-f]{40}|-{40})\s+([=!<>])\s+(?:\d+|-):\s+([0-9a-f]{40}|-{40})(?:\s|$)/;

function parseDivergenceCommits(stdout: string): DivergenceCommit[] {
  return stdout
    .split("\x1e")
    .map((record) => record.trimEnd())
    .filter((record) => record.trim() !== "")
    .map((record) => {
      const [header = "", ...stats] = record.trimStart().split(/\r?\n/);
      const [hash = "", subject = ""] = header.split("\x1f");
      let additions = 0;
      let deletions = 0;
      for (const line of stats) {
        const [added, deleted] = line.split("\t");
        if (/^\d+$/.test(added ?? "")) additions += Number(added);
        if (/^\d+$/.test(deleted ?? "")) deletions += Number(deleted);
      }
      return {
        hash,
        shortHash: hash.slice(0, 7),
        subject,
        additions,
        deletions
      };
    })
    .filter((commit) => commit.shortHash !== "");
}

function parseRangeDiff(
  stdout: string,
  localCommits: DivergenceCommit[],
  upstreamCommits: DivergenceCommit[]
): DivergenceCommitAlignment[] {
  const localByHash = new Map(localCommits.map((commit) => [commit.hash, commit]));
  const upstreamByHash = new Map(
    upstreamCommits.map((commit) => [commit.hash, commit])
  );
  const rangeRows: DivergenceCommitAlignment[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const match = RANGE_DIFF_HEADER.exec(line);
    if (match === null) continue;
    const [, localHash = "", marker = "", upstreamHash = ""] = match;
    const local = localByHash.get(localHash) ?? null;
    const upstream = upstreamByHash.get(upstreamHash) ?? null;
    const relation =
      marker === "="
        ? "equivalent"
        : marker === "!"
          ? "changed"
          : marker === "<"
            ? "local-only"
            : "upstream-only";
    rangeRows.push({ local, upstream, relation });
  }

  // range-diff deliberately omits merge commits. Use its rows as alignment
  // anchors, then fill every unreported commit from each complete log as a
  // side-only row, including a range made entirely of merge commits.
  const localOldestFirst = [...localCommits].reverse();
  const upstreamOldestFirst = [...upstreamCommits].reverse();
  const reportedLocal = new Set(
    rangeRows.flatMap((row) => (row.local === null ? [] : [row.local.hash]))
  );
  const reportedUpstream = new Set(
    rangeRows.flatMap((row) =>
      row.upstream === null ? [] : [row.upstream.hash]
    )
  );
  const completeRows: DivergenceCommitAlignment[] = [];
  let localIndex = 0;
  let upstreamIndex = 0;

  const appendLocalUntil = (hash: string | null): void => {
    while (
      localIndex < localOldestFirst.length &&
      localOldestFirst[localIndex]?.hash !== hash
    ) {
      const commit = localOldestFirst[localIndex];
      if (commit !== undefined && !reportedLocal.has(commit.hash)) {
        completeRows.push({
          local: commit,
          upstream: null,
          relation: "local-only"
        });
      }
      localIndex += 1;
    }
    if (hash !== null && localOldestFirst[localIndex]?.hash === hash) {
      localIndex += 1;
    }
  };

  const appendUpstreamUntil = (hash: string | null): void => {
    while (
      upstreamIndex < upstreamOldestFirst.length &&
      upstreamOldestFirst[upstreamIndex]?.hash !== hash
    ) {
      const commit = upstreamOldestFirst[upstreamIndex];
      if (commit !== undefined && !reportedUpstream.has(commit.hash)) {
        completeRows.push({
          local: null,
          upstream: commit,
          relation: "upstream-only"
        });
      }
      upstreamIndex += 1;
    }
    if (hash !== null && upstreamOldestFirst[upstreamIndex]?.hash === hash) {
      upstreamIndex += 1;
    }
  };

  for (const row of rangeRows) {
    if (row.local !== null) appendLocalUntil(row.local.hash);
    if (row.upstream !== null) appendUpstreamUntil(row.upstream.hash);
    completeRows.push(row);
  }
  appendLocalUntil(null);
  appendUpstreamUntil(null);

  // Both source logs and the recovery dialog present branch tips first.
  return completeRows.reverse();
}

async function resolveUpstream(
  git: GitExec,
  cwd: string
): Promise<Result<UpstreamRef>> {
  const nameRaw = await git(
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    cwd
  );
  if (!nameRaw.ok) return nameRaw;
  if (nameRaw.value.exitCode !== 0) {
    return err({
      kind: "remote",
      code: "no_upstream",
      message: "This branch has no configured upstream."
    });
  }
  const name = nameRaw.value.stdout.trim();
  if (name === "") {
    return err({
      kind: "remote",
      code: "no_upstream",
      message: "This branch has no configured upstream."
    });
  }

  const headRaw = await git(["rev-parse", "--verify", "@{u}"], cwd);
  if (!headRaw.ok) return headRaw;
  if (headRaw.value.exitCode !== 0) {
    return err({
      kind: "remote",
      code: "no_upstream",
      message: "The configured upstream could not be resolved."
    });
  }
  const head = headRaw.value.stdout.trim();
  if (head === "") {
    return err({
      kind: "remote",
      code: "no_upstream",
      message: "The configured upstream could not be resolved."
    });
  }
  return ok({ name, head });
}

/** A fetched ref's tip, for a fast-forward to something other than @{u}. */
async function resolveFetchedRef(
  git: GitExec,
  cwd: string,
  target: { ref: string; label: string }
): Promise<Result<UpstreamRef>> {
  const raw = await git(
    ["rev-parse", "--verify", "--quiet", `${target.ref}^{commit}`],
    cwd
  );
  if (!raw.ok) return raw;
  const head = raw.value.exitCode === 0 ? raw.value.stdout.trim() : "";
  if (head === "") {
    return err({
      kind: "remote",
      code: "fork_source_missing",
      message: `${target.label} is no longer fetched.`
    });
  }
  return ok({ name: target.label, head });
}

async function resolveCheckedOutRef(
  git: GitExec,
  cwd: string
): Promise<Result<CheckedOutRef>> {
  const branchRaw = await git(["branch", "--show-current"], cwd);
  if (!branchRaw.ok) return branchRaw;
  const branch = requireExit0(branchRaw.value, ["branch", "--show-current"]);
  if (!branch.ok) return branch;
  const name = branch.value.stdout.trim();
  if (name === "") {
    return err({
      kind: "remote",
      code: "detached_head",
      message: "This worktree is detached from a local branch."
    });
  }

  const headRaw = await git(["rev-parse", "--verify", "HEAD"], cwd);
  if (!headRaw.ok) return headRaw;
  const verifiedHead = requireExit0(headRaw.value, [
    "rev-parse",
    "--verify",
    "HEAD"
  ]);
  if (!verifiedHead.ok) return verifiedHead;
  const head = verifiedHead.value.stdout.trim();
  if (head === "") {
    return err({
      kind: "remote",
      code: "no_head",
      message: "This worktree has no checked-out commit."
    });
  }
  return ok({ branch: name, head });
}

async function requireCleanWorktree(
  git: GitExec,
  cwd: string
): Promise<Result<void>> {
  const statusRaw = await git(
    ["status", "--porcelain", ...(await nestedWorktreePathspec(cwd))],
    cwd
  );
  if (!statusRaw.ok) return statusRaw;
  const status = requireExit0(statusRaw.value, ["status"]);
  if (!status.ok) return status;
  if (status.value.stdout.trim() !== "") {
    return err({
      kind: "remote",
      code: "dirty",
      message:
        "Your working tree has uncommitted changes. Commit, stash, or discard them before choosing a recovery action."
    });
  }
  return ok(undefined);
}

/**
 * Compare the current branch against its fetched upstream after a
 * non-fast-forward pull. Commit subjects are compared only as a signal for
 * the UI; object identity remains authoritative.
 */
/** The two unique commit ranges between HEAD and another tip, plus Git's
 *  patch-aware correspondence between them. */
type CommitRangeComparison = {
  localCommits: DivergenceCommit[];
  otherCommits: DivergenceCommit[];
  alignedCommits: DivergenceCommitAlignment[];
};

/**
 * Compare HEAD against one other revision the way the recovery dialog does.
 *
 * `other` reaches `git` as a single argv entry and is never shell-interpreted,
 * but it still names three ranges, so callers pass either a literal (`@{u}`)
 * or a ref they have already verified exists — see `resolveFetchedRemoteBranch`.
 *
 * The range-diff is what makes the result honest: a rebased-and-force-pushed
 * remote shares no object names with the local branch, and a count of the two
 * ranges alone would report every commit as lost.
 */
async function compareCommitRanges(
  git: GitExec,
  cwd: string,
  other: string
): Promise<Result<CommitRangeComparison>> {
  const [localRaw, otherRaw, rangeDiffRaw] = await Promise.all([
    git(
      ["log", "--numstat", `--format=${DIVERGENCE_LOG_FORMAT}`, `${other}..HEAD`],
      cwd
    ),
    git(
      ["log", "--numstat", `--format=${DIVERGENCE_LOG_FORMAT}`, `HEAD..${other}`],
      cwd
    ),
    git(
      [
        "range-diff",
        "--no-color",
        "--no-dual-color",
        "--abbrev=40",
        `HEAD...${other}`
      ],
      cwd
    )
  ]);
  if (!localRaw.ok) return localRaw;
  if (!otherRaw.ok) return otherRaw;
  if (!rangeDiffRaw.ok) return rangeDiffRaw;
  const local = requireExit0(localRaw.value, ["log"]);
  if (!local.ok) return local;
  const remote = requireExit0(otherRaw.value, ["log"]);
  if (!remote.ok) return remote;
  const rangeDiff = requireExit0(rangeDiffRaw.value, ["range-diff"]);
  if (!rangeDiff.ok) return rangeDiff;

  const localCommits = parseDivergenceCommits(local.value.stdout);
  const otherCommits = parseDivergenceCommits(remote.value.stdout);
  return ok({
    localCommits,
    otherCommits,
    alignedCommits: parseRangeDiff(
      rangeDiff.value.stdout,
      localCommits,
      otherCommits
    )
  });
}

/**
 * The tip a recovery compares against: the branch's own upstream, or — for a
 * fork sync that could not fast-forward — a named fetched remote-tracking
 * branch, the fork's source.
 */
async function resolveComparedRef(
  git: GitExec,
  cwd: string,
  ref: string | undefined
): Promise<Result<UpstreamRef>> {
  if (ref === undefined) return resolveUpstream(git, cwd);
  const head = await resolveFetchedRemoteBranch(git, cwd, ref);
  if (!head.ok) return head;
  return ok({ name: ref.slice("refs/remotes/".length), head: head.value });
}

export async function inspectRemoteDivergence(
  git: GitExec,
  cwd: string,
  ref?: string
): Promise<Result<RemoteDivergence>> {
  const checkout = await resolveCheckedOutRef(git, cwd);
  if (!checkout.ok) return checkout;
  const upstream = await resolveComparedRef(git, cwd, ref);
  if (!upstream.ok) return upstream;

  const [statusRaw, comparison] = await Promise.all([
    nestedWorktreePathspec(cwd).then((nested) =>
      git(["status", "--porcelain", ...nested], cwd)
    ),
    compareCommitRanges(git, cwd, ref ?? "@{u}")
  ]);
  if (!statusRaw.ok) return statusRaw;
  if (!comparison.ok) return comparison;
  const status = requireExit0(statusRaw.value, ["status"]);
  if (!status.ok) return status;

  const { localCommits, otherCommits: upstreamCommits, alignedCommits } =
    comparison.value;
  const matchingCommitSubjects =
    localCommits.length > 0 &&
    localCommits.length === upstreamCommits.length &&
    localCommits.every(
      (commit, index) => commit.subject === upstreamCommits[index]?.subject
    );

  return ok({
    branch: checkout.value.branch,
    head: checkout.value.head,
    upstream: upstream.value.name,
    upstreamHead: upstream.value.head,
    workingTreeClean: status.value.stdout.trim() === "",
    localCommits,
    upstreamCommits,
    alignedCommits,
    matchingCommitSubjects
  });
}

async function checkedRecoveryUpstream(
  git: GitExec,
  cwd: string,
  expected: RecoverySnapshot,
  ref?: string
): Promise<Result<UpstreamRef>> {
  const checkout = await resolveCheckedOutRef(git, cwd);
  if (!checkout.ok) return checkout;
  if (
    checkout.value.branch !== expected.branch ||
    checkout.value.head !== expected.head
  ) {
    return err({
      kind: "remote",
      code: "checkout_changed",
      message:
        "The checked-out branch or commit changed while this comparison was open. Pull again to review the current history."
    });
  }
  const clean = await requireCleanWorktree(git, cwd);
  if (!clean.ok) return clean;
  const upstream = await resolveComparedRef(git, cwd, ref);
  if (!upstream.ok) return upstream;
  if (upstream.value.head !== expected.upstreamHead) {
    return err({
      kind: "remote",
      code: "upstream_changed",
      message:
        "The upstream changed while this comparison was open. Pull again to review the latest history."
    });
  }
  return upstream;
}

/** Reset a clean branch to the exact upstream commit the user reviewed. */
export async function resetToUpstream(
  git: GitExec,
  cwd: string,
  expected: RecoverySnapshot
): Promise<Result<void>> {
  const upstream = await checkedRecoveryUpstream(git, cwd, expected);
  if (!upstream.ok) return upstream;
  const raw = await git(["reset", "--hard", upstream.value.head], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 0) return ok(undefined);
  return err({
    kind: "remote",
    code: "reset_failed",
    message: "Could not reset the local branch to its upstream."
  });
}

async function resolveFetchedRemoteBranch(
  git: GitExec,
  cwd: string,
  remoteRef: string
): Promise<Result<string>> {
  if (
    !remoteRef.startsWith("refs/remotes/") ||
    remoteRef.slice("refs/remotes/".length).split("/").length < 2
  ) {
    return err({
      kind: "remote",
      code: "invalid_remote_ref",
      message: "The reset target must be a fetched remote-tracking branch."
    });
  }

  const formatRaw = await git(["check-ref-format", remoteRef], cwd);
  if (!formatRaw.ok) return formatRaw;
  if (formatRaw.value.exitCode !== 0) {
    return err({
      kind: "remote",
      code: "invalid_remote_ref",
      message: "The selected remote-tracking branch name is invalid."
    });
  }

  const refRaw = await git(["show-ref", "--verify", "--hash", remoteRef], cwd);
  if (!refRaw.ok) return refRaw;
  if (refRaw.value.exitCode !== 0 || refRaw.value.stdout.trim() === "") {
    return err({
      kind: "remote",
      code: "remote_ref_missing",
      message:
        "The selected fetched remote-tracking branch no longer exists. Refresh and review the reset again."
    });
  }

  // refs/remotes/<name>/HEAD is usually a symbolic convenience ref, not a
  // fetched branch tip. Never allow it (or any other symbolic remote ref) to
  // stand in for the concrete branch the user selected.
  const symbolicRaw = await git(["symbolic-ref", "--quiet", remoteRef], cwd);
  if (!symbolicRaw.ok) return symbolicRaw;
  if (symbolicRaw.value.exitCode === 0) {
    return err({
      kind: "remote",
      code: "invalid_remote_ref",
      message: "Select a fetched remote branch, not a symbolic remote HEAD."
    });
  }

  const head = refRaw.value.stdout.trim();
  const typeRaw = await git(["cat-file", "-t", head], cwd);
  if (!typeRaw.ok) return typeRaw;
  if (typeRaw.value.exitCode !== 0 || typeRaw.value.stdout.trim() !== "commit") {
    return err({
      kind: "remote",
      code: "invalid_remote_ref",
      message: "The selected remote-tracking branch does not point to a commit."
    });
  }
  return ok(head);
}

/**
 * Working-tree entries a hard reset actually overwrites.
 *
 * Deliberately not `readCheckoutDirtyCount`, which counts untracked files
 * because a branch switch can carry them. `reset --hard` does not: it leaves
 * untracked and ignored files alone, so counting them here would overstate the
 * loss on the one screen whose job is to state it exactly — and contradict the
 * dialog's own mode copy, which says untracked files survive.
 *
 * Porcelain v2 marks tracked entries `1` (changed), `2` (renamed/copied) and
 * `u` (unmerged); `?` and `!` are the untracked and ignored ones we skip.
 */
async function readTrackedDirtyCount(
  git: GitExec,
  cwd: string
): Promise<Result<number>> {
  const args = [
    "status",
    "--porcelain=v2",
    "--untracked-files=no",
    "--ignore-submodules=none"
  ];
  const raw = await git(args, cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  return ok(
    checked.value.stdout
      .split("\n")
      .filter((line) => /^[12u] /.test(line)).length
  );
}

/**
 * Resolve the exact checkout and fetched remote tip presented for reset, with
 * the commits that would leave the branch and Git's alignment between the two
 * ranges. The alignment is the difference between "9 commits are destroyed"
 * and "7 of these 9 are already on the target under new hashes" — the two
 * cases look identical to a plain ahead/behind count and are not remotely the
 * same decision.
 */
export async function inspectRemoteReset(
  git: GitExec,
  cwd: string,
  remoteRef: string
): Promise<Result<RemoteResetPreview>> {
  const checkout = await resolveCheckedOutRef(git, cwd);
  if (!checkout.ok) return checkout;
  // Verify the ref before it reaches the comparison: `compareCommitRanges`
  // interpolates it into three revision ranges.
  const remoteHead = await resolveFetchedRemoteBranch(git, cwd, remoteRef);
  if (!remoteHead.ok) return remoteHead;

  const [comparison, dirty] = await Promise.all([
    compareCommitRanges(git, cwd, remoteRef),
    readTrackedDirtyCount(git, cwd)
  ]);
  if (!comparison.ok) return comparison;
  if (!dirty.ok) return dirty;

  return ok({
    snapshot: {
      branch: checkout.value.branch,
      head: checkout.value.head,
      remoteRef,
      remoteHead: remoteHead.value
    },
    leaving: comparison.value.localCommits,
    arriving: comparison.value.otherCommits,
    alignedCommits: comparison.value.alignedCommits,
    dirty: dirty.value
  });
}

/** Read one fetched ref's tip, date and subject, or null when it is absent. */
async function resetTargetOf(
  git: GitExec,
  cwd: string,
  ref: string,
  remote: string
): Promise<ResetTargetSuggestion | null> {
  // --left-right counts each side of the symmetric difference: left is HEAD.
  // It does not depend on the ref read, so both go out together.
  const [refRaw, countRaw] = await Promise.all([
    git(["for-each-ref", `--format=${REMOTE_BRANCH_FORMAT}`, ref], cwd),
    git(["rev-list", "--left-right", "--count", `HEAD...${ref}`], cwd)
  ]);
  if (!refRaw.ok || refRaw.value.exitCode !== 0) return null;
  const line = refRaw.value.stdout.split("\n").find((row) => row.trim() !== "");
  if (line === undefined) return null;
  const fields = line.split("\t");
  const [fullName = "", shortName = "", head = "", lastCommitAt = ""] = fields;
  if (fullName !== ref || shortName === "" || head === "") return null;
  const subject = fields.slice(4).join("\t");

  const counts = leftRightCounts(countRaw);
  if (counts === null) return null;

  return {
    ref: fullName,
    label: shortName,
    remote,
    head,
    ...(lastCommitAt === "" ? {} : { lastCommitAt }),
    ...(subject === "" ? {} : { subject }),
    ahead: counts.left,
    behind: counts.right
  };
}

/** Both sides of a `rev-list --left-right --count`, or null on any failure. */
function leftRightCounts(
  raw: Result<{ stdout: string; exitCode: number }>
): { left: number; right: number } | null {
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  const [leftText = "", rightText = ""] = raw.value.stdout.trim().split(/\s+/);
  const left = Number.parseInt(leftText, 10);
  const right = Number.parseInt(rightText, 10);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return null;
  return { left, right };
}

/** The remote whose default branch is worth offering, or null when none is. */
function defaultBranchRemote(
  remotes: readonly string[],
  upstreamRef: string | null
): string | null {
  if (upstreamRef !== null) {
    // Longest first, for the same reason `splitRemoteRef` does it: `team` is a
    // prefix of `team/fork`, so plain iteration order hands back the wrong
    // remote and we read the wrong `<remote>/HEAD`.
    const owner = [...remotes]
      .sort((a, b) => b.length - a.length)
      .find((remote) => upstreamRef.startsWith(`refs/remotes/${remote}/`));
    if (owner !== undefined) return owner;
  }
  if (remotes.includes("origin")) return "origin";
  return remotes[0] ?? null;
}

/** Who a fork was made from, as the stored forge identity names it. */
export type ForkParentHint = { hostname: string; nameWithOwner: string };

/**
 * The remote that points at the repository this checkout's fork came from.
 *
 * Forge identity decides when it has answered: a remote whose fetch URL names
 * the parent is the fork's source, whatever it is called. A host alias
 * (`git@github-work:owner/repo`) still names the project, so the host is only
 * a tie-break. Otherwise Git's convention stands in — GitHub's fork docs,
 * `gh repo fork` and PwrGit's own Fork all keep the original as `upstream` —
 * and `confirmed: false` stops the card claiming a relationship nobody
 * checked. The branch's own remote is never its fork source: that card
 * already exists as the tracked branch.
 */
export function forkSourceRemote(
  endpoints: readonly RemoteEndpoint[],
  trackedRemote: string | null,
  parent: ForkParentHint | null
): { remote: string; confirmed: boolean } | null {
  const others = endpoints.filter((endpoint) => endpoint.name !== trackedRemote);
  if (parent !== null) {
    const slug = parent.nameWithOwner.toLowerCase();
    const host = parent.hostname.toLowerCase();
    const named = others.filter(
      (endpoint) => parseRemoteUrl(endpoint.fetchUrl)?.path.toLowerCase() === slug
    );
    const match =
      named.find((endpoint) => parseRemoteUrl(endpoint.fetchUrl)?.host === host) ??
      named[0];
    if (match !== undefined) return { remote: match.name, confirmed: true };
  }
  return others.some((endpoint) => endpoint.name === "upstream")
    ? { remote: "upstream", confirmed: false }
    : null;
}

/**
 * A remote URL as Git writes it into `FETCH_HEAD`: credentials dropped
 * (`transport_anonymize_url`), then trailing slashes, then one `.git`.
 * Applied to both sides so a configured URL and its `FETCH_HEAD` note compare
 * equal.
 */
function fetchHeadUrl(url: string): string {
  let text = url.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text);
  if (scheme !== null) {
    const rest = text.slice(scheme[0].length);
    const at = rest.indexOf("@");
    const slash = rest.indexOf("/");
    if (at !== -1 && (slash === -1 || at < slash)) {
      text = scheme[0] + rest.slice(at + 1);
    }
  } else if (!text.startsWith("/") && !text.startsWith(".")) {
    // scp syntax, `user@host:path`. A local path is copied literally by Git.
    const at = text.indexOf("@");
    if (at !== -1 && text.indexOf(":", at) !== -1) text = text.slice(at + 1);
  }
  text = text.replace(/\/+$/, "");
  return text.endsWith(".git") ? text.slice(0, -4) : text;
}

/**
 * The remotes a `FETCH_HEAD` names. Each line ends `… of <url>`, and a
 * multi-remote fetch appends one block per remote, so this is exactly what
 * the last fetch asked — not what it changed.
 */
export function fetchHeadRemotes(
  fetchHead: string,
  endpoints: readonly RemoteEndpoint[]
): string[] {
  const urls = new Set<string>();
  for (const line of fetchHead.split("\n")) {
    const at = line.lastIndexOf(" of ");
    if (at === -1) continue;
    urls.add(fetchHeadUrl(line.slice(at + " of ".length)));
  }
  return endpoints
    .filter((endpoint) => urls.has(fetchHeadUrl(endpoint.fetchUrl)))
    .map((endpoint) => endpoint.name);
}

/** Git records the latest ordinary fetch in FETCH_HEAD. Bulk sync records
 * its completed reviewed fetch separately so it leaves Git's merge input
 * intact. Both live in this checkout's Git directory. A sibling worktree's
 * fetch can move the shared refs without refreshing this receipt. */
async function lastFetch(
  git: GitExec,
  cwd: string,
  endpoints: readonly RemoteEndpoint[]
): Promise<{ at: string | null; remotes: string[] }> {
  const none = { at: null, remotes: [] };
  const dirRaw = await git(["rev-parse", "--absolute-git-dir"], cwd);
  if (!dirRaw.ok || dirRaw.value.exitCode !== 0) return none;
  const gitDir = dirRaw.value.stdout.trim();
  if (gitDir === "") return none;
  const reviewed = await readReviewedFetch(gitDir, endpoints);
  const path = join(gitDir, "FETCH_HEAD");
  try {
    const at = statSync(path).mtime;
    if (reviewed === null || reviewed.mtime <= at) {
      return { at: at.toISOString(), remotes: fetchHeadRemotes(readFileSync(path, "utf8"), endpoints) };
    }
  } catch {
    // A reviewed fetch can be the first fetch since the clone.
  }
  return reviewed === null ? none : { at: reviewed.mtime.toISOString(), remotes: [reviewed.remote] };
}

/**
 * How many remote-tracking branches this repository has fetched.
 *
 * `listRemoteBranchPage` reports the same total, but reaches it by building a
 * summary object per ref and re-reading the remote names — on a fetched fork
 * network that is thousands of allocations and a second git process to render
 * one integer. Same two exclusions as the page, so the number agrees with the
 * list the user opens.
 */
async function countRemoteBranches(
  git: GitExec,
  cwd: string,
  remotes: readonly string[]
): Promise<Result<number>> {
  const args = ["for-each-ref", "--format=%(refname)", "refs/remotes"];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  const longestFirst = [...remotes].sort((a, b) => b.length - a.length);
  let total = 0;
  for (const line of checked.value.stdout.split("\n")) {
    const fullName = line.trim();
    if (fullName === "") continue;
    const split = splitRemoteRef(fullName, longestFirst);
    if (split === null || split.name === "HEAD") continue;
    if (isMergeQueueBranchName(split.name)) continue;
    total += 1;
  }
  return ok(total);
}

/**
 * The checked-out branch's counterpart on the fork's source: the same branch
 * name there, or — when this branch is its remote's default — the source's
 * default under whatever name the source uses for it.
 */
async function forkSourceTarget(
  git: GitExec,
  cwd: string,
  source: { remote: string; confirmed: boolean },
  parent: ForkParentHint | null,
  branchName: string,
  tracksDefault: boolean,
  taken: ReadonlySet<string>
): Promise<ForkSourceTarget | null> {
  const candidates = [`refs/remotes/${source.remote}/${branchName}`];
  if (tracksDefault) {
    const headRaw = await git(
      ["symbolic-ref", "--quiet", `refs/remotes/${source.remote}/HEAD`],
      cwd
    );
    const head = headRaw.ok && headRaw.value.exitCode === 0
      ? headRaw.value.stdout.trim()
      : "";
    if (head.startsWith(`refs/remotes/${source.remote}/`)) candidates.push(head);
  }
  for (const ref of candidates) {
    if (taken.has(ref)) return null;
    const target = await resetTargetOf(git, cwd, ref, source.remote);
    if (target === null) continue;
    return {
      ...target,
      ...(source.confirmed && parent !== null
        ? { parent: parent.nameWithOwner }
        : {}),
      pushBack: null
    };
  }
  return null;
}

/**
 * What pushing the fork source's tip to the tracked branch would do. Null
 * when they already agree — the reset alone leaves nothing to push.
 */
async function forkPushBack(
  git: GitExec,
  cwd: string,
  localBranch: string,
  tracked: ResetTargetSuggestion,
  sourceHead: string
): Promise<ForkPushBack | null> {
  // The branch on the remote is `branch.<name>.merge`, not the tracking ref's
  // tail: a custom fetch refspec can file `main` under any local name.
  const [mergeRaw, countRaw] = await Promise.all([
    git(["config", "--get", `branch.${localBranch}.merge`], cwd),
    git(
      ["rev-list", "--left-right", "--count", `${tracked.head}...${sourceHead}`],
      cwd
    )
  ]);
  const merge =
    mergeRaw.ok && mergeRaw.value.exitCode === 0
      ? mergeRaw.value.stdout.trim()
      : "";
  if (!merge.startsWith("refs/heads/")) return null;
  const counts = leftRightCounts(countRaw);
  if (counts === null || counts.left + counts.right === 0) return null;
  return {
    remote: tracked.remote,
    branch: merge.slice("refs/heads/".length),
    ref: tracked.ref,
    head: tracked.head,
    overwrites: counts.left,
    adds: counts.right
  };
}

/**
 * The fork source's default branch: its own `HEAD` when a fetch recorded one,
 * else the branch named like a home remote's default. A remote added after
 * the clone has no `HEAD` until something sets it, and PwrGit's Fork in place
 * adds `upstream` exactly that way. `homeRemotes` is every other remote, the
 * tracked one first.
 */
async function forkSourceDefaultRef(
  git: GitExec,
  cwd: string,
  sourceRemote: string,
  homeRemotes: readonly string[]
): Promise<string | null> {
  // Read all remote HEAD symrefs and source remote branches in one ref walk
  // rather than looping symbolic-ref + rev-parse per home remote (O(R) -> O(1)).
  const refsRaw = await git(
    [
      "for-each-ref",
      "--format=%(refname)%00%(symref)",
      `refs/remotes/${sourceRemote}`,
      ...homeRemotes.map((remote) => `refs/remotes/${remote}/HEAD`)
    ],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (refsRaw.ok && refsRaw.value.exitCode === 0) {
    const symrefs = new Map<string, string>();
    const sourceBranches = new Set<string>();
    const sourcePrefix = `refs/remotes/${sourceRemote}/`;
    for (const line of refsRaw.value.stdout.split("\n")) {
      if (line === "") continue;
      const sep = line.indexOf("\0");
      if (sep <= 0) continue;
      const refname = line.slice(0, sep);
      const symref = line.slice(sep + 1).trim();
      if (symref !== "") {
        symrefs.set(refname, symref);
      } else if (refname.startsWith(sourcePrefix)) {
        sourceBranches.add(refname);
      }
    }
    const ownTarget = symrefs.get(`${sourcePrefix}HEAD`) ?? "";
    if (ownTarget.startsWith(sourcePrefix)) return ownTarget;
    for (const remote of homeRemotes) {
      const prefix = `refs/remotes/${remote}/`;
      const target = symrefs.get(`${prefix}HEAD`) ?? "";
      if (!target.startsWith(prefix)) continue;
      const candidate = `${sourcePrefix}${target.slice(prefix.length)}`;
      if (sourceBranches.has(candidate)) return candidate;
    }
    return null;
  }
  const symbolic = async (remote: string): Promise<string | null> => {
    const raw = await git(
      ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`],
      cwd
    );
    const target = raw.ok && raw.value.exitCode === 0 ? raw.value.stdout.trim() : "";
    const prefix = `refs/remotes/${remote}/`;
    return target.startsWith(prefix) ? target.slice(prefix.length) : null;
  };
  const own = await symbolic(sourceRemote);
  if (own !== null) return `refs/remotes/${sourceRemote}/${own}`;
  for (const remote of homeRemotes) {
    const name = await symbolic(remote);
    if (name === null) continue;
    const candidate = `refs/remotes/${sourceRemote}/${name}`;
    const exists = await git(
      ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
      cwd
    );
    if (exists.ok && exists.value.exitCode === 0) return candidate;
  }
  return null;
}

/**
 * How far the source's default branch has moved on without HEAD — the same
 * question the `main +4` chip asks of the tracked remote's default, asked of
 * the branch a fork's pull request lands on.
 */
async function forkDrift(
  git: GitExec,
  cwd: string,
  defaultRef: string
): Promise<ForkDrift> {
  const [baseRaw, countRaw] = await Promise.all([
    git(["merge-base", "HEAD", defaultRef], cwd),
    git(["rev-list", "--left-right", "--count", `${defaultRef}...HEAD`], cwd)
  ]);
  const counts = leftRightCounts(countRaw);
  const shared = baseRaw.ok && baseRaw.value.exitCode === 0;
  // Nothing to say once the branch's work is in it, or with no shared
  // history — the tracked-remote chip stays quiet in both cases too.
  const behind =
    !shared || counts === null || counts.right === 0 ? 0 : counts.left;
  return { label: defaultRef.slice("refs/remotes/".length), behind };
}

/** Cached sibling-remote metadata and per-remote preferences for fork sync. */
export type ForkStatusOptions = {
  remoteIdentities?: readonly RemoteForgeIdentity[];
  forkSyncPrefs?: ReadonlyMap<string, boolean>;
  /** Remotes declared mirrors of the source (`readMirrorRemotes`). */
  mirrorRemotes?: ReadonlySet<string>;
  hosts?: ForgeHostMap;
  includeMissingSiblings?: boolean;
};

/**
 * Resolve one sibling fork remote's push target for `branchName` against
 * `sourceRef`. Never invents a brand-new branch on a sibling fork that already
 * has fetched refs and does not carry that branch.
 */
async function siblingForkSyncTarget(
  git: GitExec,
  cwd: string,
  sibling: { remote: string; hostname: string; nameWithOwner: string },
  branchName: string,
  allowDefaultFallback: boolean,
  sourceHead: string,
  enabled: boolean,
  includeMissing: boolean,
  mayBeUnfetched: boolean
): Promise<ForkSyncTarget | null> {
  const prefix = `refs/remotes/${sibling.remote}/`;
  const candidates: Array<{ branch: string; ref: string }> = [
    { branch: branchName, ref: `${prefix}${branchName}` }
  ];
  if (allowDefaultFallback) {
    const headRaw = await git(
      ["symbolic-ref", "--quiet", `${prefix}HEAD`],
      cwd
    );
    const sym =
      headRaw.ok && headRaw.value.exitCode === 0
        ? headRaw.value.stdout.trim()
        : "";
    if (sym.startsWith(prefix)) {
      const defBranch = sym.slice(prefix.length);
      if (defBranch !== branchName) {
        candidates.push({ branch: defBranch, ref: sym });
      }
    }
  }
  for (const candidate of candidates) {
    const revRaw = await git(
      ["rev-parse", "--verify", "--quiet", `${candidate.ref}^{commit}`],
      cwd
    );
    if (!revRaw.ok || revRaw.value.exitCode !== 0) continue;
    const head = revRaw.value.stdout.trim();
    if (head === "") continue;
    const countRaw = await git(
      ["rev-list", "--left-right", "--count", `${head}...${sourceHead}`],
      cwd
    );
    const counts = leftRightCounts(countRaw);
    const pushBack: ForkPushBack | null =
      counts === null || counts.left + counts.right === 0
        ? null
        : {
            remote: sibling.remote,
            branch: candidate.branch,
            ref: candidate.ref,
            head,
            overwrites: counts.left,
            adds: counts.right
          };
    return {
      remote: sibling.remote,
      branch: candidate.branch,
      hostname: sibling.hostname,
      nameWithOwner: sibling.nameWithOwner,
      tracked: false,
      enabled,
      pushBack
    };
  }
  if (!includeMissing) {
    if (!mayBeUnfetched) return null;
    const refs = await git(
      ["for-each-ref", "--count=1", "--format=%(refname)", `refs/remotes/${sibling.remote}`],
      cwd
    );
    if (!refs.ok || refs.value.exitCode !== 0 || refs.value.stdout.trim() !== "") return null;
  }
  return {
    remote: sibling.remote,
    hostname: sibling.hostname,
    nameWithOwner: sibling.nameWithOwner,
    branch: branchName,
    tracked: false,
    enabled,
    pushBack: null,
    unfetched: true
  };
}

/**
 * Verify that EVERY configured push URL on `remote` resolves to the exact
 * forge repository `(hostname, nameWithOwner)` confirmed by the forge.
 * Prevents a sibling fork sync push from accidentally writing to a second
 * `pushurl` mirror or a re-pointed remote.
 */
export async function verifiedForkPushUrl(
  git: GitExec,
  cwd: string,
  remote: string,
  expected: { hostname: string; nameWithOwner: string },
  hosts: ForgeHostMap = {}
): Promise<string | null> {
  const urls = await git(
    ["remote", "get-url", "--push", "--all", "--", remote],
    cwd
  );
  if (!urls.ok || urls.value.exitCode !== 0) return null;
  const lines = urls.value.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.every((url) => matchesForkSyncRepository(url, expected, hosts))
    ? lines[0] ?? null
    : null;
}

/**
 * Lightweight fork-source probe for `WorktreeStateService` / `fork-source-probe.ts`.
 * Computes only `{ remote, label, ahead, behind, parent }` using already-known
 * repository `endpoints`, skipping the header's `tracked`, `pushBack`, `drift`,
 * and `syncTargets` probes (which `WorktreeForkSource` discards).
 */
export async function resolveWorktreeForkSource(
  git: GitExec,
  cwd: string,
  forkParent: ForkParentHint | null,
  endpoints: readonly RemoteEndpoint[]
): Promise<Result<WorktreeForkSource | null>> {
  const headRaw = await git(
    ["symbolic-ref", "--quiet", "HEAD"],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!headRaw.ok) return headRaw;
  if (headRaw.value.exitCode !== 0) return ok(null);
  const headRef = headRaw.value.stdout.trim();
  if (!headRef.startsWith("refs/heads/")) return ok(null);
  const branch = headRef.slice("refs/heads/".length);

  // Read `HEAD` OID + configured upstream in one `for-each-ref` call.
  const refRaw = await git(
    ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)", headRef],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!refRaw.ok) return refRaw;
  if (refRaw.value.exitCode !== 0) return ok(null);
  const row = refRaw.value.stdout
    .split("\n")
    .find((line) => line.startsWith(`${headRef}\0`));
  if (row === undefined) return ok(null);
  const [, headOid = "", rawUpstream = ""] = row.split("\0");
  if (headOid === "") return ok(null);
  const upstreamRef = rawUpstream.startsWith("refs/remotes/") ? rawUpstream : null;

  const longestFirst = endpoints
    .map((endpoint) => endpoint.name)
    .sort((a, b) => b.length - a.length);
  const tracked =
    upstreamRef === null ? null : splitRemoteRef(upstreamRef, longestFirst);

  const source = forkSourceRemote(endpoints, tracked?.remote ?? null, forkParent);
  if (source === null) return ok(null);

  const branchName = tracked?.name ?? branch;
  const sourcePrefix = `refs/remotes/${source.remote}/`;
  const primaryCandidate = `${sourcePrefix}${branchName}`;
  const taken = new Set(upstreamRef === null ? [] : [upstreamRef]);

  const refQueries = [primaryCandidate];
  if (tracked !== null && upstreamRef !== null) {
    refQueries.push(`refs/remotes/${tracked.remote}/HEAD`, `${sourcePrefix}HEAD`);
  }
  const sourceRefsRaw = await git(
    ["for-each-ref", "--format=%(refname)%00%(refname:short)%00%(symref)", ...refQueries],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!sourceRefsRaw.ok) return sourceRefsRaw;
  if (sourceRefsRaw.value.exitCode !== 0) return ok(null);

  const shortByFull = new Map<string, string>();
  const symByFull = new Map<string, string>();
  for (const line of sourceRefsRaw.value.stdout.split("\n")) {
    if (line === "") continue;
    const [full = "", short = "", sym = ""] = line.split("\0");
    if (full === "") continue;
    if (short !== "") shortByFull.set(full, short);
    if (sym !== "") symByFull.set(full, sym);
  }

  let targetRef: string | null = null;
  let targetLabel = "";
  if (!taken.has(primaryCandidate) && shortByFull.has(primaryCandidate)) {
    targetRef = primaryCandidate;
    targetLabel = shortByFull.get(primaryCandidate)!;
  } else if (
    tracked !== null &&
    upstreamRef !== null &&
    symByFull.get(`refs/remotes/${tracked.remote}/HEAD`) === upstreamRef
  ) {
    const sourceHead = symByFull.get(`${sourcePrefix}HEAD`) ?? "";
    if (sourceHead.startsWith(sourcePrefix) && !taken.has(sourceHead)) {
      targetRef = sourceHead;
      targetLabel = shortByFull.get(sourceHead) ?? sourceHead.slice("refs/remotes/".length);
    }
  }
  if (targetRef === null) return ok(null);

  const countRaw = await git(
    ["rev-list", "--left-right", "--count", `${headOid}...${targetRef}`],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!countRaw.ok) return countRaw;
  const counts = leftRightCounts(countRaw);
  if (counts === null) return ok(null);

  const result: WorktreeForkSource = {
    remote: source.remote,
    label: targetLabel,
    ahead: counts.left,
    behind: counts.right
  };
  if (source.confirmed && forkParent !== null) {
    result.parent = forkParent.nameWithOwner;
  }
  return ok(result);
}

/**
 * The checked-out branch against the fork's source, for the header. The same
 * resolution as the reset dialog's fork card, without the dialog's branch
 * count and fetch history. Null for a detached checkout and a repository with
 * no fork source; `source` is null for a branch the source does not carry.
 */
export async function resolveForkStatus(
  git: GitExec,
  cwd: string,
  forkParent: ForkParentHint | null,
  identity?: RepoIdentity,
  options: ForkStatusOptions = {}
): Promise<Result<ForkStatus | null>> {
  const checkout = await resolveCheckedOutRef(git, cwd);
  if (!checkout.ok) {
    return checkout.error.code === "detached_head" ||
      checkout.error.code === "no_head"
      ? ok(null)
      : checkout;
  }
  const [upstreamRaw, endpoints] = await Promise.all([
    git(["rev-parse", "--symbolic-full-name", "@{u}"], cwd),
    listRemoteEndpoints(git, cwd)
  ]);
  if (!upstreamRaw.ok) return upstreamRaw;
  if (!endpoints.ok) return endpoints;
  const upstreamRef =
    upstreamRaw.value.exitCode === 0 &&
    upstreamRaw.value.stdout.trim().startsWith("refs/remotes/")
      ? upstreamRaw.value.stdout.trim()
      : null;
  const longestFirst = endpoints.value
    .map((endpoint) => endpoint.name)
    .sort((a, b) => b.length - a.length);
  const tracked =
    upstreamRef === null ? null : splitRemoteRef(upstreamRef, longestFirst);
  const remoteIdentities = options.remoteIdentities ?? [];
  const hosts = options.hosts ?? {};
  const prefs = options.forkSyncPrefs ?? new Map<string, boolean>();

  // If `origin` is not a fork (e.g. `origin` is the read-only upstream) but
  // the tracked remote has a confirmed forge parent, use that as the parent hint.
  let effectiveParent = forkParent;
  if (effectiveParent === null && tracked !== null) {
    const trackedEndpoint = endpoints.value.find((e) => e.name === tracked.remote);
    if (trackedEndpoint !== undefined) {
      const trackedMeta = remoteFetchForgeMetadata(
        trackedEndpoint,
        identity,
        endpoints.value,
        remoteIdentities,
        hosts
      );
      if (trackedMeta?.parent !== undefined) {
        effectiveParent = {
          hostname: trackedMeta.hostname,
          nameWithOwner: trackedMeta.parent
        };
      }
    }
  }

  const mirrors = options.mirrorRemotes ?? new Set<string>();
  const forkSource = forkSourceRemote(
    endpoints.value,
    tracked?.remote ?? null,
    effectiveParent
  );
  // No fork, but declared mirrors follow the branch's own remote: read that
  // remote as the source, so the sync that keeps a fork's siblings level
  // keeps the mirrors level too. Only on the remote's default branch, the one
  // thing a mirror follows.
  const mirrorSource =
    forkSource === null && tracked !== null && upstreamRef !== null &&
    mirrorSyncRemotes(endpoints.value, mirrors, {
      sourceRemote: tracked.remote,
      trackedRemote: tracked.remote,
      hosts
    }).length > 0 &&
    await remoteDefaultRef(git, cwd, tracked.remote) === upstreamRef;
  const source = mirrorSource
    ? { remote: tracked!.remote, confirmed: false }
    : forkSource;
  if (source === null) {
    const repair = forkTrackingRepair(identity, endpoints.value, {
      name: checkout.value.branch,
      ...(tracked === null ? {} : { upstream: `${tracked.remote}/${tracked.name}` })
    }, hosts);
    if (repair === null) return ok(null);
    const trackedTarget = upstreamRef === null || tracked === null
      ? null : await resetTargetOf(git, cwd, upstreamRef, tracked.remote);
    return ok({
      branch: checkout.value.branch,
      head: checkout.value.head,
      source: null,
      tracked: trackedTarget,
      drift: null,
      trackingRepair: repair
    });
  }

  const defaultRaw =
    tracked === null
      ? null
      : await git(
          ["symbolic-ref", "--quiet", `refs/remotes/${tracked.remote}/HEAD`],
          cwd
        );
  const tracksDefault =
    defaultRaw !== null &&
    defaultRaw.ok &&
    defaultRaw.value.exitCode === 0 &&
    defaultRaw.value.stdout.trim() === upstreamRef;
  const homeRemotes = endpoints.value
    .map((endpoint) => endpoint.name)
    .filter((name) => name !== source.remote)
    .sort((a, b) => Number(b === tracked?.remote) - Number(a === tracked?.remote));
  const [target, trackedTarget, sourceDefaultRef] = await Promise.all([
    forkSourceTarget(
      git,
      cwd,
      source,
      effectiveParent,
      tracked?.name ?? checkout.value.branch,
      tracksDefault,
      // The tracked branch is never its own fork source; for mirrors it is
      // the source by declaration.
      new Set(upstreamRef === null || mirrorSource ? [] : [upstreamRef])
    ),
    upstreamRef === null || tracked === null
      ? Promise.resolve(null)
      : resetTargetOf(git, cwd, upstreamRef, tracked.remote),
    forkSourceDefaultRef(git, cwd, source.remote, [])
  ]);
  const defaultRef = sourceDefaultRef ??
    await forkSourceDefaultRef(git, cwd, source.remote, homeRemotes);
  const [pushBack, drift] = await Promise.all([
    target === null || trackedTarget === null
      ? Promise.resolve(null)
      : forkPushBack(
          git,
          cwd,
          checkout.value.branch,
          trackedTarget,
          target.head
        ),
    // On the default's own counterpart the status chip reads against the
    // source instead, so there is no drift to state.
    defaultRef === null || defaultRef === target?.ref
      ? Promise.resolve(null)
      : forkDrift(git, cwd, defaultRef)
  ]);

  let syncTargets: ForkSyncTarget[] | undefined;
  if (target !== null) {
    const targets: ForkSyncTarget[] = [];
    const targetBranch =
      pushBack?.branch ?? tracked?.name ?? checkout.value.branch;
    if (trackedTarget !== null && !mirrorSource) {
      const trackedEndpoint = endpoints.value.find(
        (entry) => entry.name === trackedTarget.remote
      );
      const trackedMeta =
        trackedEndpoint === undefined
          ? null
          : remoteFetchForgeMetadata(
              trackedEndpoint,
              identity,
              endpoints.value,
              remoteIdentities,
              hosts
            );
      if (trackedMeta?.viewerCanPush !== false) {
        targets.push({
          remote: trackedTarget.remote,
          branch: targetBranch,
          ...(trackedMeta === null ? {} : {
            hostname: trackedMeta.hostname, nameWithOwner: trackedMeta.nameWithOwner
          }),
          tracked: true,
          enabled: isForkSyncRemoteEnabled(trackedTarget.remote, prefs, endpoints.value, hosts),
          pushBack
        });
      }
    }
    const siblings = eligibleSiblingForkRemotes(endpoints.value, {
      sourceRemote: source.remote,
      trackedRemote: tracked?.remote ?? null,
      identity,
      remoteIdentities,
      hosts
    });
    if (siblings.length > 0) {
      const resolvedSiblings = await Promise.all(
        siblings.map((sibling) =>
          siblingForkSyncTarget(
            git,
            cwd,
            sibling,
            targetBranch,
            tracksDefault && target.ref === sourceDefaultRef,
            target.head,
            isForkSyncRemoteEnabled(sibling.remote, prefs, endpoints.value, hosts),
            options.includeMissingSiblings === true,
            tracksDefault
          )
        )
      );
      for (const item of resolvedSiblings) {
        if (item !== null) targets.push(item);
      }
    }
    // Declared mirrors follow the source's default branch and nothing else:
    // on any other branch they are not a destination at all.
    const onDefault = tracksDefault && target.ref === sourceDefaultRef;
    const listed = new Set(targets.map((entry) => entry.remote));
    const mirrorTargets = onDefault
      ? mirrorSyncRemotes(endpoints.value, mirrors, {
          sourceRemote: source.remote,
          trackedRemote: mirrorSource ? null : tracked?.remote ?? null,
          hosts
        }).filter((entry) => !listed.has(entry.remote))
      : [];
    if (mirrorTargets.length > 0) {
      const resolvedMirrors = await Promise.all(
        mirrorTargets.map((mirror) =>
          siblingForkSyncTarget(
            git,
            cwd,
            mirror,
            targetBranch,
            true,
            target.head,
            isForkSyncRemoteEnabled(mirror.remote, prefs, endpoints.value, hosts),
            options.includeMissingSiblings === true,
            true
          )
        )
      );
      for (const item of resolvedMirrors) {
        if (item !== null) targets.push({ ...item, mirror: true });
      }
    }
    syncTargets = targets;
  }

  return ok({
    branch: checkout.value.branch,
    head: checkout.value.head,
    source:
      target === null
        ? null
        : {
            ...target,
            pushBack,
            ...(syncTargets === undefined ? {} : { syncTargets }),
            ...(mirrorSource ? { mirror: true as const } : {})
          },
    tracked: trackedTarget,
    drift
  });
}

/** The checkout's commit, or null when it cannot be read. */
export async function headCommit(git: GitExec, cwd: string): Promise<string | null> {
  const raw = await git(["rev-parse", "--verify", "HEAD"], cwd);
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  const head = raw.value.stdout.trim();
  return head === "" ? null : head;
}

/** Commits the merge target has beyond the original checkout tip. */
export async function commitsSince(
  git: GitExec,
  cwd: string,
  base: string,
  head: string
): Promise<number> {
  const raw = await git(["rev-list", "--count", `${base}..${head}`], cwd);
  if (!raw.ok || raw.value.exitCode !== 0) return 0;
  return Number.parseInt(raw.value.stdout.trim(), 10) || 0;
}

/**
 * What a plain Fetch should ask on a fork: the branch's own remote and the
 * fork's source. A bare `git fetch` asks only the first, so the source's tip —
 * the only thing that can say the fork is behind — never moves. Null when the
 * checkout has no fork source or its branch tracks nothing, and a plain fetch
 * is already the whole answer.
 */
export async function forkFetchRemotes(
  git: GitExec,
  cwd: string,
  forkParent: ForkParentHint | null,
  identity?: RepoIdentity,
  options: ForkStatusOptions = {}
): Promise<string[] | null> {
  const [upstreamRaw, endpoints] = await Promise.all([
    git(["rev-parse", "--symbolic-full-name", "@{u}"], cwd),
    listRemoteEndpoints(git, cwd)
  ]);
  if (!upstreamRaw.ok || upstreamRaw.value.exitCode !== 0 || !endpoints.ok) {
    return null;
  }
  const tracked = splitRemoteRef(
    upstreamRaw.value.stdout.trim(),
    endpoints.value.map((endpoint) => endpoint.name).sort((a, b) => b.length - a.length)
  );
  if (tracked === null) return null;
  const remoteIdentities = options.remoteIdentities ?? [];
  const hosts = options.hosts ?? {};
  const prefs = options.forkSyncPrefs ?? new Map<string, boolean>();
  let effectiveParent = forkParent;
  if (effectiveParent === null) {
    const trackedEndpoint = endpoints.value.find((e) => e.name === tracked.remote);
    if (trackedEndpoint !== undefined) {
      const trackedMeta = remoteFetchForgeMetadata(
        trackedEndpoint,
        identity,
        endpoints.value,
        remoteIdentities,
        hosts
      );
      if (trackedMeta?.parent !== undefined) {
        effectiveParent = {
          hostname: trackedMeta.hostname,
          nameWithOwner: trackedMeta.parent
        };
      }
    }
  }
  const source = forkSourceRemote(endpoints.value, tracked.remote, effectiveParent);
  const mirrors = mirrorSyncRemotes(endpoints.value, options.mirrorRemotes ?? new Set(), {
    sourceRemote: source?.remote ?? tracked.remote,
    trackedRemote: tracked.remote,
    hosts
  }).filter((mirror) => isForkSyncRemoteEnabled(mirror.remote, prefs, endpoints.value, hosts))
    .map((mirror) => mirror.remote);
  if (source === null) {
    // No fork: a plain fetch reads the tracked remote alone, and a mirror's
    // state would never move. Ask the mirrors too.
    return mirrors.length === 0 ? null : [tracked.remote, ...mirrors];
  }
  const remotes = [tracked.remote];
  const siblings = eligibleSiblingForkRemotes(endpoints.value, {
    sourceRemote: source.remote,
    trackedRemote: tracked.remote,
    identity,
    remoteIdentities,
    hosts
  });
  for (const sibling of siblings) {
    if (
      isForkSyncRemoteEnabled(sibling.remote, prefs, endpoints.value, hosts) &&
      !remotes.includes(sibling.remote)
    ) {
      remotes.push(sibling.remote);
    }
  }
  for (const mirror of mirrors) if (!remotes.includes(mirror)) remotes.push(mirror);
  if (!remotes.includes(source.remote)) remotes.push(source.remote);
  return remotes;
}

/** `refs/remotes/<remote>/HEAD`'s target, or null when the remote has none. */
async function remoteDefaultRef(
  git: GitExec,
  cwd: string,
  remote: string
): Promise<string | null> {
  const raw = await git(["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`], cwd);
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  const ref = raw.value.stdout.trim();
  return ref.startsWith(`refs/remotes/${remote}/`) ? ref : null;
}

/**
 * Rank the reset targets worth naming before the full branch list.
 *
 * Everything here is best-effort: a branch with no upstream, a remote with no
 * symbolic HEAD, and a repository that has never fetched are all ordinary
 * states, and none of them should stop the dialog from opening.
 *
 * `forkParent` is the stored forge identity's parent, when the repository is
 * a known fork; it decides which remote the fork-source card comes from.
 */
export async function resolveResetTargets(
  git: GitExec,
  cwd: string,
  forkParent: ForkParentHint | null = null
): Promise<Result<ResetTargets>> {
  const checkout = await resolveCheckedOutRef(git, cwd);
  if (!checkout.ok) return checkout;

  // None of these reads another's answer, and the dialog waits on all three.
  const [upstreamRaw, remotes, endpoints] = await Promise.all([
    git(["rev-parse", "--symbolic-full-name", "@{u}"], cwd),
    listRemoteNames(git, cwd),
    listRemoteEndpoints(git, cwd)
  ]);
  if (!upstreamRaw.ok) return upstreamRaw;
  const upstreamRef =
    upstreamRaw.value.exitCode === 0 &&
    upstreamRaw.value.stdout.trim().startsWith("refs/remotes/")
      ? upstreamRaw.value.stdout.trim()
      : null;

  if (!remotes.ok) return remotes;
  const owner = defaultBranchRemote(remotes.value, upstreamRef);
  const headRaw =
    owner === null
      ? null
      : await git(["symbolic-ref", "--quiet", `refs/remotes/${owner}/HEAD`], cwd);
  const defaultRef =
    headRaw !== null &&
    headRaw.ok &&
    headRaw.value.exitCode === 0 &&
    headRaw.value.stdout.trim().startsWith("refs/remotes/")
      ? headRaw.value.stdout.trim()
      : null;

  const longestFirst = [...remotes.value].sort((a, b) => b.length - a.length);
  const tracked =
    upstreamRef === null ? null : splitRemoteRef(upstreamRef, longestFirst);
  // A remote listing that failed costs the fork card, never the dialog.
  const source = forkSourceRemote(
    endpoints.ok ? endpoints.value : [],
    tracked?.remote ?? null,
    forkParent
  );

  const [upstream, defaultBranch, forkSource, branchCount, fetched] =
    await Promise.all([
      upstreamRef === null || tracked === null
        ? Promise.resolve(null)
        : resetTargetOf(git, cwd, upstreamRef, tracked.remote),
      // The upstream card already names it; a second identical card is noise.
      defaultRef === null || defaultRef === upstreamRef || owner === null
        ? Promise.resolve(null)
        : resetTargetOf(git, cwd, defaultRef, owner),
      source === null
        ? Promise.resolve(null)
        : forkSourceTarget(
            git,
            cwd,
            source,
            forkParent,
            tracked?.name ?? checkout.value.branch,
            upstreamRef !== null && upstreamRef === defaultRef,
            new Set([upstreamRef, defaultRef].filter((ref) => ref !== null))
          ),
      countRemoteBranches(git, cwd, remotes.value),
      lastFetch(git, cwd, endpoints.ok ? endpoints.value : [])
    ]);
  if (!branchCount.ok) return branchCount;

  const pushBack =
    forkSource === null || upstream === null
      ? null
      : await forkPushBack(
          git,
          cwd,
          checkout.value.branch,
          upstream,
          forkSource.head
        );

  return ok({
    branch: checkout.value.branch,
    head: checkout.value.head,
    upstream,
    defaultBranch,
    forkSource: forkSource === null ? null : { ...forkSource, pushBack },
    branchCount: branchCount.value,
    lastFetchedAt: fetched.at,
    lastFetchedRemotes: fetched.remotes
  });
}

/**
 * Apply Git's soft/hard reset semantics only to the exact checkout and fetched
 * remote-tracking tip reviewed by the user. Dirty state is intentional input:
 * soft preserves it and hard may discard tracked changes after confirmation.
 */
export async function resetToRemote(
  git: GitExec,
  cwd: string,
  expected: RemoteResetSnapshot,
  mode: RemoteResetMode
): Promise<Result<void>> {
  if (mode !== "soft" && mode !== "hard") {
    return err({
      kind: "remote",
      code: "invalid_reset_mode",
      message: "Choose either a soft or hard reset."
    });
  }

  const checkout = await resolveCheckedOutRef(git, cwd);
  if (!checkout.ok) return checkout;
  if (
    checkout.value.branch !== expected.branch ||
    checkout.value.head !== expected.head
  ) {
    return err({
      kind: "remote",
      code: "checkout_changed",
      message:
        "The checked-out branch or commit changed while this reset was open. Review the current checkout again."
    });
  }

  const remoteHead = await resolveFetchedRemoteBranch(
    git,
    cwd,
    expected.remoteRef
  );
  if (!remoteHead.ok) return remoteHead;
  if (remoteHead.value !== expected.remoteHead) {
    return err({
      kind: "remote",
      code: "remote_ref_changed",
      message:
        "The fetched remote-tracking branch changed while this reset was open. Review its current tip again."
    });
  }

  // Re-read after resolving the remote ref so a checkout changed during that
  // inspection is rejected before Git is asked to move anything.
  const finalCheckout = await resolveCheckedOutRef(git, cwd);
  if (!finalCheckout.ok) return finalCheckout;
  if (
    finalCheckout.value.branch !== expected.branch ||
    finalCheckout.value.head !== expected.head
  ) {
    return err({
      kind: "remote",
      code: "checkout_changed",
      message:
        "The checked-out branch or commit changed while this reset was open. Review the current checkout again."
    });
  }

  const raw = await git(["reset", `--${mode}`, expected.remoteHead], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 0) return ok(undefined);
  return err({
    kind: "remote",
    code: "reset_failed",
    message:
      raw.value.stderr.trim() ||
      `Could not ${mode}-reset the local branch to the selected remote branch.`
  });
}

/**
 * Replay clean local-only commits on the exact upstream commit reviewed —
 * the branch's own upstream, or `ref` when the review compared against
 * another fetched branch.
 */
export async function rebaseOntoUpstream(
  git: GitExec,
  cwd: string,
  expected: RecoverySnapshot,
  ref?: string
): Promise<Result<void>> {
  const upstream = await checkedRecoveryUpstream(git, cwd, expected, ref);
  if (!upstream.ok) return upstream;
  const raw = await git(["rebase", upstream.value.head], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 0) return ok(undefined);
  const message = `${raw.value.stdout}\n${raw.value.stderr}`;
  const conflicted = /conflict|resolve all conflicts|could not apply/i.test(message);
  return err({
    kind: "remote",
    code: conflicted ? "rebase_conflict" : "rebase_failed",
    message: conflicted
      ? "Rebase stopped on a conflict. Resolve it, then continue or abort the rebase from a terminal."
      : "Could not rebase the local commits onto the upstream branch."
  });
}

/** Find Pull's unique reflog message, never the current top of the shared stack.
 * Duplicate occurrences are ambiguous even if their commit hashes match. */
async function ownedPullStash(
  git: GitExec,
  cwd: string,
  message: string
): Promise<Result<string>> {
  const args = ["stash", "list", "--format=%H%x00%gs"];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  const matches = checked.value.stdout.split("\n").filter((line) =>
    line.trimEnd().endsWith(`: ${message}`)
  );
  const sha = matches[0]?.split("\0")[0] ?? "";
  if (matches.length !== 1 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    return err({
      kind: "remote",
      code: "pull_stash_ownership",
      message: `PwrGit cannot identify Pull's saved changes${matches.length > 1 ? " because the recovery marker appears more than once" : " because the recovery entry is missing"}. No stash was applied or removed. Check Stashes for "${message}" before retrying.`
    });
  }
  return ok(sha);
}

/** Apply an immutable commit. Git's pop/drop take shifting reflog positions,
 * so Pull deliberately retains its recovery copy, including after success. */
async function applyPullStash(
  git: GitExec,
  cwd: string,
  sha: string,
  allowConflicts: boolean
): Promise<Result<{ conflicts: boolean }>> {
  let applied = await git(["stash", "apply", "--index", sha], cwd);
  if (!applied.ok) return applied;
  if (applied.value.exitCode !== 0 && allowConflicts) {
    const args = ["status", "--porcelain"];
    const raw = await git(args, cwd);
    if (!raw.ok) return raw;
    const status = requireExit0(raw.value, args);
    if (!status.ok) return status;
    // --index can refuse before touching the checkout. Only then try plain
    // apply, using the SAME commit even if a sibling just pushed a stash.
    if (status.value.stdout.trim() === "") {
      applied = await git(["stash", "apply", sha], cwd);
      if (!applied.ok) return applied;
    }
  }
  if (applied.value.exitCode === 0) return ok({ conflicts: false });
  if (allowConflicts) {
    const args = ["diff", "--name-only", "--diff-filter=U", "-z"];
    const raw = await git(args, cwd);
    if (!raw.ok) return raw;
    const conflicts = requireExit0(raw.value, args);
    if (!conflicts.ok) return conflicts;
    if (conflicts.value.stdout !== "") return ok({ conflicts: true });
  }
  const gitOutput = `${applied.value.stderr}\n${applied.value.stdout}`.trim();
  return err({
    kind: "remote",
    code: "stash_reapply_failed",
    message: gitOutput || "Git could not restore the saved changes.",
    detail: gitOutput,
    cause: applied.value
  });
}

export type PullTracking = { branch: string; remote: string; source: string; destination: string };

const noPullUpstream = () => err<PwrGitError>({
  kind: "remote",
  code: "no_upstream",
  message: "Pull needs one configured upstream branch and an unambiguous tracking ref."
});

/** The remote answered, and the branch this checkout tracks is not there.
 * Retrying cannot help, unlike a fetch that failed, so it has its own code.
 * Only for an absence Git confirmed: never infer it from a missing local ref. */
export function pullUpstreamGone(
  tracking: Pick<PullTracking, "remote" | "source">,
  detail?: string
): Result<never, PwrGitError> {
  const branch = tracking.source.replace(/^refs\/heads\//, "");
  return err({
    kind: "remote",
    code: "upstream_branch_gone",
    message: `${branch} no longer exists on ${tracking.remote}, so there is nothing to pull. Switch to another branch to keep pulling.`,
    ...(detail === undefined ? {} : { detail })
  });
}

/** Read in this checkout, including worktree config and conditional includes.
 * Neither an unborn branch nor a never-fetched upstream has a ref to look up. */
async function pullTracking(git: GitExec, cwd: string): Promise<Result<PullTracking>> {
  const symbolic = await git(["symbolic-ref", "--quiet", "HEAD"], cwd);
  if (!symbolic.ok) return symbolic;
  const branch = symbolic.value.stdout.trim();
  if (symbolic.value.exitCode !== 0 || !branch.startsWith("refs/heads/")) {
    return err({ kind: "remote", code: "detached_head", message: "Check out a branch before pulling." });
  }
  const config = await readScopedConfigurationResult(git, cwd);
  if (!config.ok) return config;
  if (config.value === null) return noPullUpstream();
  const { values } = config.value;
  const key = `branch.${branch.slice("refs/heads/".length)}`;
  const remote = values.get(`${key}.remote`)?.at(-1);
  const merges = values.get(`${key}.merge`);
  const source = merges?.[0];
  if (!remote || merges?.length !== 1 || !source?.startsWith("refs/heads/")) return noPullUpstream();
  if (remote === ".") return ok({ branch, remote, source, destination: source });
  if (!values.get(`remote.${remote}.url`)?.[0]) return noPullUpstream();
  const mappings = values.get(`remote.${remote}.fetch`) ?? [];
  const destinations = mappedTrackingRefs(source, mappings.filter((spec) => spec !== null));
  const destination = destinations[0];
  if (!destination || destinations.length !== 1) return noPullUpstream();
  return ok({ branch, remote, source, destination });
}

async function fetchPullUpstream(
  git: GitExec,
  cwd: string,
  originalHead: string | undefined,
  fetchSelection: PullExecutionControl["fetchSelection"]
): Promise<Result<UpstreamRef>> {
  const plan = await pullTracking(git, cwd);
  if (!plan.ok) {
    if (plan.error.code === "no_upstream" || plan.error.code === "detached_head") {
      await fetchSelection?.(git);
    }
    return plan;
  }
  const { branch, remote, source, destination } = plan.value;
  const valid = await git(["check-ref-format", source], cwd);
  if (!valid.ok) return valid;
  if (valid.value.exitCode !== 0) return noPullUpstream();
  let trackingWarning: string | undefined;
  if (remote === ".") {
    const watched = await fetchSelection?.(git);
    if (watched && !watched.ok) {
      if (isPullTimeout(watched.error) || ["canceled", "aborted"].includes(watched.error.code)) return watched;
      trackingWarning = "Could not fetch watched branches. Check your connection and remote settings.";
    }
  } else {
    // Never write through a symbolic tracking ref to another branch.
    const symbolic = await git(["symbolic-ref", "--quiet", destination], cwd);
    if (!symbolic.ok) return symbolic;
    if (symbolic.value.exitCode !== 1) return noPullUpstream();
    // An explicit source:destination plus an empty refmap confines writes
    // even with configured pruning, extra mappings or a custom tracking name.
    const selected = await fetchSelection?.(git, plan.value);
    if (selected) {
      if (!selected.ok) return selected;
    } else {
      const fetched = await fetchWithRefRaceRetry(git, cwd, [
        "fetch", "--progress", "--no-prune", "--no-prune-tags", "--no-tags",
        "--no-write-fetch-head", "--refmap=", "--", remote, `+${source}:${destination}`
      ], { env: { LC_ALL: "C" } });
      if (!fetched.ok) {
        // One refspec was asked for, so a missing ref can only be this one.
        const output = fetched.error.detail ?? fetched.error.message;
        return isMissingRemoteRefError(output) &&
          classifyAuthFailure(fetched.error).code !== "authentication_required"
          ? pullUpstreamGone(plan.value, output)
          : fetched;
      }
    }
  }

  // Another client can switch branches or change tracking during the transfer.
  // Stop before stashing or merging if the checkout or route changed.
  const current = await pullTracking(git, cwd);
  if (!current.ok) return current;
  const head = await git(["rev-parse", "--verify", "HEAD"], cwd);
  if (!head.ok) return head;
  if (
    current.value.branch !== branch ||
    current.value.remote !== remote ||
    current.value.source !== source ||
    current.value.destination !== destination ||
    (head.value.exitCode === 0 ? head.value.stdout.trim() : undefined) !== originalHead
  ) {
    return err({
      kind: "remote",
      code: "pull_stale",
      message: "The branch or its upstream changed during Pull. Retry from the current branch."
    });
  }
  const upstream = await git(["rev-parse", "--symbolic-full-name", "@{u}"], cwd);
  if (!upstream.ok) return upstream;
  if (upstream.value.exitCode !== 0 || upstream.value.stdout.trim() !== destination) return noPullUpstream();
  const tip = await git(["rev-parse", "--verify", `${destination}^{commit}`], cwd);
  if (!tip.ok) return tip;
  const oid = tip.value.stdout.trim();
  if (tip.value.exitCode !== 0 || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(oid)) return noPullUpstream();
  return ok({ name: destination, head: oid, ...(trackingWarning ? { trackingWarning } : {}) });
}

/**
 * Fetch and fast-forward, saving dirty tracked/untracked work first. Restore
 * only the verified recovery commit and retain it in Stashes; never consume a
 * moving reflog position. Conflicts and failed restoration remain recoverable.
 */
export async function pullFastForward(
  git: GitExec,
  cwd: string,
  onProgress: (phase: PullProgressPhase) => void = () => undefined,
  control: PullExecutionControl = {},
  target: FastForwardTarget = { kind: "upstream" }
): Promise<Result<PullOutcome>> {
  const pullGit = controlledGit(git, control);
  const originalHeadArgs = ["rev-parse", "--verify", "HEAD"];
  const originalHeadRaw = await pullGit(originalHeadArgs, cwd);
  if (!originalHeadRaw.ok) return originalHeadRaw;
  const originalHead = requireExit0(originalHeadRaw.value, originalHeadArgs);
  let originalHeadOid: string | undefined;
  if (originalHead.ok) {
    originalHeadOid = originalHead.value.stdout.trim();
  } else {
    // A symbolic HEAD with no commit is a valid tracked unborn branch. Other
    // rev-parse failures still abort before pull mutates the checkout.
    const symbolicHeadRaw = await pullGit(
      ["symbolic-ref", "--quiet", "HEAD"],
      cwd
    );
    if (!symbolicHeadRaw.ok) return symbolicHeadRaw;
    const symbolicHead = requireExit0(symbolicHeadRaw.value, [
      "symbolic-ref",
      "--quiet",
      "HEAD"
    ]);
    if (!symbolicHead.ok) return originalHead;
  }

  onProgress("fetch");
  // Force progress even though PwrGit captures stderr instead of attaching a
  // terminal. The watchdog treats those records as proof the transfer is alive.
  if (target.kind === "ref") {
    const fetched = await fetchNamedRemotes(pullGit, cwd, target.remotes, true);
    if (!fetched.ok) return fetched;
  }
  const upstream = await (target.kind === "upstream"
    ? fetchPullUpstream(pullGit, cwd, originalHeadOid, control.fetchSelection)
    : resolveFetchedRef(pullGit, cwd, target));
  if (!upstream.ok) return upstream;
  if (target.kind === "ref") {
    // A fork sync names the branch it was offered for. One switched away
    // while the fetch ran would otherwise be fast-forwarded in its place.
    const current = await resolveCheckedOutRef(pullGit, cwd);
    if (!current.ok) return current;
    if (current.value.branch !== target.branch) {
      return err({
        kind: "remote",
        code: "fork_sync_stale",
        message: `${target.branch} is no longer checked out here.`
      });
    }
  }

  // A filter can fail after checkout has written paths that only exist in the
  // incoming commit. Record that bounded pathset before any mutation so
  // rollback never has to clean unrelated untracked files repository-wide.
  const incomingPathArgs =
    originalHeadOid === undefined
      ? ["ls-tree", "-r", "--name-only", "-z", upstream.value.head]
      : [
          "diff",
          "--name-only",
          "-z",
          "--diff-filter=A",
          "--no-renames",
          originalHeadOid,
          upstream.value.head,
          "--"
        ];
  const incomingPathsRaw = await pullGit(incomingPathArgs, cwd);
  if (!incomingPathsRaw.ok) return incomingPathsRaw;
  const incomingPathsResult = requireExit0(
    incomingPathsRaw.value,
    incomingPathArgs
  );
  if (!incomingPathsResult.ok) return incomingPathsResult;
  const incomingPaths = incomingPathsResult.value.stdout
    .split("\0")
    .filter((path) => path !== "");

  onProgress("prepare");
  // A nested agent worktree alone must not make the pull stash: git skips it
  // ("Ignoring path") and would record an empty stash.
  const statusArgs = ["status", "--porcelain=v2", ...(await nestedWorktreePathspec(cwd))];
  const statusRaw = await pullGit(statusArgs, cwd);
  if (!statusRaw.ok) return statusRaw;
  const status = requireExit0(statusRaw.value, statusArgs);
  if (!status.ok) return status;
  // Stash cannot save an unmerged index. Porcelain v2 marks every conflict
  // with a "u" record, even after the user has edited out the markers.
  if (/(?:^|\n)u /.test(status.value.stdout)) {
    return err({
      kind: "remote",
      code: "unmerged_index",
      message: "Resolve the conflicts in Changes and stage the files. If Pull left them, choose Check pull stash."
    });
  }
  // Porcelain v2 can report metadata such as "# stash 1" on a clean tree.
  const dirty = /(?:^|\n)[12?] /.test(status.value.stdout);

  let stashed = false;
  let stashSha: string | undefined;
  let stashFailure: PwrGitError | undefined;
  const stashMessage = `${PWRGIT_PULL_STASH_MESSAGE} [${randomUUID()}]`;
  const recoveryNote = () => `Recovery stash kept in Stashes as "${stashMessage}"${stashSha === undefined ? "" : ` (${stashSha})`}.`;
  if (dirty) {
    const stashArgs = [
      "stash",
      "push",
      "--include-untracked",
      "-m",
      stashMessage
    ];
    const stashRaw = await pullGit(stashArgs, cwd, PARSEABLE_SWITCH);
    if (!stashRaw.ok) {
      // Cancellation can arrive after Git has saved and cleaned the checkout.
      // Discover ownership and recover with a fresh signal before returning it.
      stashFailure = stashRaw.error;
      stashed = true;
    } else {
      const stash = requireExit0(stashRaw.value, stashArgs);
      if (!stash.ok) stashFailure = stash.error;
      stashed = !stash.ok || !/no local changes to save/i.test(stash.value.stdout);
    }
  }

  const rollbackFailedMerge = async (): Promise<Result<void>> => {
    const recoveryControl = control.startRecovery?.();
    const recoveryGit = controlledGit(git, recoveryControl ?? {});
    const rollbackStep = async (args: string[]): Promise<Result<void>> => {
      const raw = await recoveryGit(args, cwd);
      if (raw.ok && raw.value.exitCode === 0) return ok(undefined);
      if (!raw.ok && isPullTimeout(raw.error)) return raw;
      const detail = raw.ok
        ? `${raw.value.stderr}\n${raw.value.stdout}`.trim()
        : (raw.error.detail ?? raw.error.message);
      return err({
        kind: "remote",
        code: "pull_rollback_failed",
        message: `Pull failed, and PwrGit could not restore the original checkout.${
          stashed ? ` Your local changes remain in the stash. ${recoveryNote()}` : ""
        }${detail !== "" ? ` ${detail}` : ` git ${args.join(" ")} failed.`}`,
        detail,
        cause: raw.ok ? raw.value : raw.error
      });
    };

    const run = async (): Promise<Result<void>> => {
      if (stashed && stashSha === undefined) {
        const owned = await ownedPullStash(recoveryGit, cwd, stashMessage);
        if (!owned.ok) {
          // A failed push may not have saved anything. Never reset the dirty
          // checkout, or apply somebody else's entry, without proven ownership.
          return stashFailure === undefined ? owned : err({
            ...stashFailure,
            message: `${stashFailure.message} ${owned.error.message}`
          });
        }
        stashSha = owned.value;
      }
      if (originalHeadOid !== undefined) {
        const reset = await rollbackStep(["reset", "--hard", originalHeadOid]);
        if (!reset.ok) return reset;
      } else {
        // Restore an unborn checkout even if the failed merge created its branch
        // ref or partially populated the index/worktree.
        for (const args of [
          ["update-ref", "-d", "HEAD"],
          ["read-tree", "--empty"]
        ]) {
          const step = await rollbackStep(args);
          if (!step.ok) return step;
        }
      }

      // reset --hard does not remove paths that are untracked relative to the
      // original commit. Limit cleanup to paths newly tracked upstream, in
      // bounded argument chunks; files created concurrently elsewhere survive.
      const cleanPrefix = ["--literal-pathspecs", "clean", "-fd", "--"];
      let cleanArgs = [...cleanPrefix];
      let cleanArgLength = cleanArgs.join(" ").length;
      const flushClean = async (): Promise<Result<void>> => {
        if (cleanArgs.length === cleanPrefix.length) return ok(undefined);
        const cleaned = await rollbackStep(cleanArgs);
        cleanArgs = [...cleanPrefix];
        cleanArgLength = cleanArgs.join(" ").length;
        return cleaned;
      };
      for (const path of incomingPaths) {
        if (
          cleanArgs.length > cleanPrefix.length &&
          cleanArgLength + path.length + 1 > 24_000
        ) {
          const cleaned = await flushClean();
          if (!cleaned.ok) return cleaned;
        }
        cleanArgs.push(path);
        cleanArgLength += path.length + 1;
      }
      const cleaned = await flushClean();
      if (!cleaned.ok) return cleaned;

      if (stashSha === undefined) return ok(undefined);
      onProgress("reapply");
      const restored = await applyPullStash(recoveryGit, cwd, stashSha, false);
      if (!restored.ok) {
        if (isPullTimeout(restored.error)) return restored;
        return err({
          kind: "remote",
          code: "stash_reapply_failed",
          message: `Pull failed and PwrGit restored the original commit, but your saved changes could not be reapplied. ${recoveryNote()} ${restored.error.message}`,
          detail: restored.error.detail ?? restored.error.message,
          cause: restored.error
        });
      }
      return ok(undefined);
    };

    let succeeded = false;
    try {
      const result = await run();
      succeeded = result.ok;
      return result;
    } finally {
      recoveryControl?.finish?.(succeeded);
    }
  };

  if (stashFailure !== undefined) {
    const rollback = await rollbackFailedMerge();
    if (!rollback.ok) return rollback;
    return err({ ...stashFailure, message: `${stashFailure.message} Local changes restored. ${recoveryNote()}` });
  }
  if (stashed) {
    const owned = await ownedPullStash(pullGit, cwd, stashMessage);
    if (!owned.ok) {
      if (owned.error.code === "pull_stash_ownership") return owned;
      const rollback = await rollbackFailedMerge();
      if (!rollback.ok) return rollback;
      return err({ ...owned.error, message: `${owned.error.message} Local changes restored. ${recoveryNote()}` });
    }
    stashSha = owned.value;
  }

  onProgress("fast_forward");
  const merge = await pullGit(
    ["merge", "--ff-only", "--progress", upstream.value.head],
    cwd
  );
  if (!merge.ok) {
    const rollback = await rollbackFailedMerge();
    if (!rollback.ok) return rollback;
    return stashed ? err({ ...merge.error, message: `${merge.error.message} Local changes restored. ${recoveryNote()}` }) : merge;
  }
  if (merge.value.exitCode !== 0) {
    const rollback = await rollbackFailedMerge();
    if (!rollback.ok) return rollback;
    const message = `${merge.value.stderr}\n${merge.value.stdout}`.trim();
    const code = /fast-forward|diverg(?:e|ing)/i.test(message)
      ? "not_fast_forward"
      : /upstream|tracking/i.test(message)
        ? "no_upstream"
        : "merge_failed";
    const reason = code === "not_fast_forward"
      ? target.kind === "upstream"
        ? "Your local branch and its upstream have diverged."
        : `This branch has commits ${target.label} doesn't, so it can't fast-forward to it.`
      : message !== "" ? message : "Pull could not fast-forward.";
    return err({
      kind: "remote",
      code,
      message: stashed ? `${reason} Local changes restored. ${recoveryNote()}` : reason,
      ...(code === "not_fast_forward" ? {} : { detail: message })
    });
  }

  // A successful --ff-only merge also accepts an equal or older target.
  // Verify differing tips without parsing localized Git output or walking
  // history again. A failed diagnostic must never prevent stash recovery.
  let headUnverified = false;
  let fastForwarded = originalHeadOid === undefined;
  if (originalHeadOid !== undefined && originalHeadOid !== upstream.value.head) {
    const head = await pullGit(originalHeadArgs, cwd).catch(() => undefined);
    const oid = head?.ok && head.value.exitCode === 0 ? head.value.stdout.trim() : undefined;
    fastForwarded = oid === upstream.value.head;
    headUnverified = !fastForwarded && oid !== originalHeadOid;
  }
  const source = target.kind === "ref" ? { sourceHead: upstream.value.head }
    : upstream.value.trackingWarning ? { trackingWarning: upstream.value.trackingWarning } : {};
  const integration = { ...source, fastForwarded, ...(headUnverified ? { headUnverified: true as const } : {}) };
  if (stashSha === undefined) {
    return ok({ ...integration, stashed: false, reappliedWithConflicts: false });
  }
  // Restoring saved work is recovery: cancellation must not strand it after a
  // successful merge. Use the fresh bounded recovery signal, as rollback does.
  onProgress("reapply");
  const recoveryControl = control.startRecovery?.();
  const recoveryGit = controlledGit(git, recoveryControl ?? {});
  let succeeded = false;
  try {
    const restored = await applyPullStash(recoveryGit, cwd, stashSha, true);
    if (!restored.ok) return err({
      ...restored.error,
      code: isPullTimeout(restored.error) ? restored.error.code : "stash_reapply_failed",
      message: `Pull succeeded, but your saved changes could not be fully restored. ${recoveryNote()} ${restored.error.message}`,
      detail: restored.error.detail ?? restored.error.message
    });
    succeeded = true;
    return ok({
      ...integration,
      stashed: true,
      reappliedWithConflicts: restored.value.conflicts,
      recoveryStash: stashSha
    });
  } finally {
    recoveryControl?.finish?.(succeeded);
  }
}

/**
 * Discard a file's uncommitted changes. A file that exists in HEAD is reset
 * (index + worktree) back to HEAD; a new file (untracked, or staged-add) is
 * unstaged and removed. Destructive — callers confirm first.
 */
/**
 * Which of `paths` exist in the HEAD tree. One `ls-tree` per batch rather than
 * a `cat-file -e` per path: discarding a folder of 200 files would otherwise
 * spawn 200 processes before doing any work. `-z` sidesteps quoting — git
 * would otherwise escape non-ASCII names and we'd have to unescape them back
 * into pathspecs.
 */
async function pathsInHead(
  git: GitExec,
  cwd: string,
  paths: string[]
): Promise<Result<Set<string>>> {
  const found = new Set<string>();
  for (let i = 0; i < paths.length; i += PATHSPEC_BATCH) {
    const batch = paths.slice(i, i + PATHSPEC_BATCH);
    const raw = await git(
      ["ls-tree", "-z", "-r", "--name-only", "HEAD", "--", ...batch],
      cwd
    );
    if (!raw.ok) return raw;
    // An unborn HEAD has no tree; everything is then "new", which is correct.
    if (raw.value.exitCode !== 0) continue;
    for (const name of raw.value.stdout.split("\0")) {
      if (name !== "") found.add(name);
    }
  }
  return ok(found);
}

/** Which of `paths` the index currently holds. */
async function pathsInIndex(
  git: GitExec,
  cwd: string,
  paths: string[]
): Promise<Result<Set<string>>> {
  const found = new Set<string>();
  for (let i = 0; i < paths.length; i += PATHSPEC_BATCH) {
    const raw = await git(
      ["ls-files", "-z", "--", ...paths.slice(i, i + PATHSPEC_BATCH)],
      cwd
    );
    if (!raw.ok) return raw;
    const checked = requireExit0(raw.value, ["ls-files"]);
    if (!checked.ok) return checked;
    for (const name of checked.value.stdout.split("\0")) {
      if (name !== "") found.add(name);
    }
  }
  return ok(found);
}

/**
 * Discard uncommitted changes to `paths`: tracked ones go back to their HEAD
 * content, new ones are unstaged and deleted. Destructive — callers confirm.
 *
 * The three sets are worked out up front because git validates a whole
 * pathspec list before acting, so a batch is all-or-nothing. Sending an
 * untracked path to the unstage step would abort it for the staged-new paths
 * beside it, and `clean` then refuses to remove them — the index still claims
 * them. `rm --cached` rather than `restore --staged` for that step: it means
 * the same thing here and also works on an unborn HEAD, which has no commit to
 * restore an index entry from.
 */
export async function discardPaths(
  git: GitExec,
  cwd: string,
  paths: string[]
): Promise<Result<void>> {
  if (paths.length === 0) return ok(undefined);

  const head = await pathsInHead(git, cwd, paths);
  if (!head.ok) return head;
  const index = await pathsInIndex(git, cwd, paths);
  if (!index.ok) return index;

  const committed = paths.filter((path) => head.value.has(path));
  const isNew = paths.filter((path) => !head.value.has(path));
  const stagedNew = isNew.filter((path) => index.value.has(path));

  if (committed.length > 0) {
    const restored = await runBatched(
      git,
      cwd,
      ["restore", "--source=HEAD", "--staged", "--worktree"],
      committed
    );
    if (!restored.ok) return restored;
  }
  if (stagedNew.length > 0) {
    const unstaged = await runBatched(
      git,
      cwd,
      ["rm", "--cached", "--force"],
      stagedNew
    );
    if (!unstaged.ok) return unstaged;
  }
  if (isNew.length > 0) {
    const cleaned = await runBatched(git, cwd, ["clean", "-fd"], isNew);
    if (!cleaned.ok) return cleaned;
  }

  return ok(undefined);
}

/**
 * Discard every uncommitted change in a worktree. Restore tracked and staged
 * paths from HEAD in one operation, then remove untracked (but not ignored)
 * files and directories in one clean operation. Destructive — callers confirm
 * first.
 */
export async function discardAllChanges(
  git: GitExec,
  cwd: string
): Promise<Result<void>> {
  const restoreArgs = [
    "restore",
    "--source=HEAD",
    "--staged",
    "--worktree",
    "--",
    "."
  ];
  const restored = await git(restoreArgs, cwd);
  if (!restored.ok) return restored;
  const checkedRestore = requireExit0(restored.value, restoreArgs);
  if (!checkedRestore.ok) {
    // An unborn repository has no HEAD tree to restore. Confirm that specific
    // condition before falling back so an unrelated restore failure never
    // triggers more destructive work.
    const symbolicArgs = ["symbolic-ref", "--quiet", "HEAD"];
    const symbolic = await git(symbolicArgs, cwd);
    if (!symbolic.ok) return symbolic;
    if (symbolic.value.exitCode !== 0) return checkedRestore;
    const headRef = symbolic.value.stdout.trim();
    if (!headRef.startsWith("refs/heads/")) return checkedRestore;

    // A missing branch ref proves HEAD is unborn. An existing ref whose object
    // cannot be resolved is corrupt, and must retain the original restore error
    // without clearing recoverable index/worktree data. Other probe failures
    // are also unsafe to treat as an unborn branch.
    const refArgs = ["show-ref", "--verify", "--quiet", headRef];
    const ref = await git(refArgs, cwd);
    if (!ref.ok) return ref;
    if (ref.value.exitCode !== 1) return checkedRestore;

    // Make staged additions untracked so the clean below removes them too.
    const clearArgs = ["read-tree", "--empty"];
    const cleared = await git(clearArgs, cwd);
    if (!cleared.ok) return cleared;
    const checkedClear = requireExit0(cleared.value, clearArgs);
    if (!checkedClear.ok) return checkedClear;
  }

  // `git clean` excludes ignored paths unless `-x`/`-X` is supplied.
  const cleanArgs = ["clean", "-fd"];
  const cleaned = await git(cleanArgs, cwd);
  if (!cleaned.ok) return cleaned;
  const checkedClean = requireExit0(cleaned.value, cleanArgs);
  return checkedClean.ok ? ok(undefined) : checkedClean;
}

// Tab-delimited so subjects (last field) can contain anything but a tab.
const BRANCH_FORMAT = [
  "%(refname)",
  "%(refname:short)",
  "%(HEAD)",
  "%(upstream:short)",
  "%(committerdate:iso8601-strict)",
  "%(contents:subject)"
].join("%09");

function splitRemoteRefnameSorted(
  refname: string,
  longestFirstRemotes: readonly string[]
): { remote: string; remoteBranch: string } | null {
  const prefix = "refs/remotes/";
  if (!refname.startsWith(prefix)) return null;
  const rest = refname.slice(prefix.length);
  const remote = longestFirstRemotes.find((name) => rest.startsWith(`${name}/`));
  if (remote === undefined) return null;
  const remoteBranch = rest.slice(remote.length + 1);
  return remoteBranch === "" || remoteBranch === "HEAD"
    ? null
    : { remote, remoteBranch };
}

/** `refs/remotes/team/fork/main` → `team/fork` + `main` when `team/fork` is a
 *  configured remote. Longest remote name first: `team` is a prefix of
 *  `team/fork`. Null for a ref no configured remote owns, and for `HEAD`. */
export function splitRemoteRefname(
  refname: string,
  remotes: readonly string[]
): { remote: string; remoteBranch: string } | null {
  return splitRemoteRefnameSorted(
    refname,
    [...remotes].sort((a, b) => b.length - a.length)
  );
}

/** Parse the tab-delimited `git for-each-ref` output produced with BRANCH_FORMAT. */
export function parseBranchRefs(
  stdout: string,
  remotes: readonly string[] = []
): BranchRef[] {
  const longestFirstRemotes = [...remotes].sort((a, b) => b.length - a.length);
  const out: BranchRef[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [full = "", name = "", head = "", upstream = "", date = "", subject = ""] =
      line.split("\t");
    if (full === "" || name === "") continue;
    const isRemote = full.startsWith("refs/remotes/");
    // Git can shorten refs/remotes/origin/HEAD to just "origin". Filter the
    // full ref so that alias never becomes a switchable branch.
    if (isRemote && /^refs\/remotes\/[^/]+\/HEAD$/.test(full)) continue;
    // A merge group's `gh-readonly-queue/<base>/…` is GitHub's, made and
    // deleted by the queue: never a branch to switch to, list or index.
    const owner = isRemote ? splitRemoteRefnameSorted(full, longestFirstRemotes) : null;
    if (isRemote && (owner === null ? isMergeQueueRemoteRef(full)
      : isMergeQueueBranchName(owner.remoteBranch))) continue;
    const ref: BranchRef = { name, isRemote, isCurrent: head === "*" };
    if (upstream !== "") ref.upstream = upstream;
    if (date !== "") ref.lastCommitAt = date;
    if (subject !== "") ref.subject = subject;
    if (owner !== null) {
      ref.remote = owner.remote;
      ref.remoteBranch = owner.remoteBranch;
    }
    out.push(ref);
  }
  return out;
}

/**
 * List a worktree's switchable branches — local heads and remote-tracking refs,
 * most-recently-committed first. `%(HEAD)` marks the branch checked out in the
 * worktree the command runs in (so it's correct per-worktree, not per-repo).
 */
export async function listBranches(
  git: GitExec,
  cwd: string,
  remoteNames?: Promise<Result<string[]>>
): Promise<Result<BranchRef[]>> {
  const [raw, remotes] = await Promise.all([
    git(
      [
        "for-each-ref",
        "--sort=-committerdate",
        `--format=${BRANCH_FORMAT}`,
        "refs/heads",
        "refs/remotes"
      ],
      cwd
    ),
    remoteNames ?? listRemoteNames(git, cwd)
  ]);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;
  // Without the remote names a ref only loses its `remote` field — the list
  // itself is still right, so a failed `git remote` does not fail it.
  return ok(parseBranchRefs(checked.value.stdout, remotes.ok ? remotes.value : []));
}

const REPO_REFS_FORMAT = [
  "%(refname)",
  "%(refname:short)",
  "%(objectname)",
  "%(upstream:short)",
  "%(upstream:track)",
  "%(committerdate:iso8601-strict)",
  "%(contents:subject)"
].join("%09");

const REPO_REFS_WITH_SYMREF_FORMAT = `%(symref)%09${REPO_REFS_FORMAT}`;

type RepoRefRow = {
  fullName: string;
  shortName: string;
  head: string;
  upstream: string;
  track: string;
  lastCommitAt: string;
  subject: string;
  symref?: string;
};

/** Parse repository ref rows separately from remote configuration metadata. */
export function parseRepoRefRows(
  stdout: string,
  options: { withSymref?: boolean } = {}
): RepoRefRow[] {
  const withSymref = options.withSymref === true;
  const offset = withSymref ? 1 : 0;
  const rows: RepoRefRow[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const fields = line.split("\t");
    const symref = withSymref ? (fields[0] ?? "") : "";
    const fullName = fields[offset] ?? "";
    const shortName = fields[offset + 1] ?? "";
    const head = fields[offset + 2] ?? "";
    const upstream = fields[offset + 3] ?? "";
    const track = fields[offset + 4] ?? "";
    const lastCommitAt = fields[offset + 5] ?? "";
    if (fullName === "" || shortName === "" || head === "") continue;
    rows.push({
      fullName,
      shortName,
      head,
      upstream,
      track,
      lastCommitAt,
      subject: fields.slice(offset + 6).join("\t"),
      ...(symref === "" ? {} : { symref })
    });
  }
  return rows;
}

const TAG_FIELDS = [
  "%(refname)",
  "%(refname:short)",
  "%(objectname)",
  "%(objecttype)",
  "%(*objectname)",
  "%(*objecttype)",
  "%(taggername)",
  "%(taggeremail)",
  "%(taggerdate:iso8601-strict)",
  "%(contents:subject)",
  "%(contents:body)"
];

// Tag messages can contain tabs and newlines. NUL is forbidden in a Git
// object, so NUL-delimited fields plus a double-NUL record marker preserve the
// annotation without one `cat-file` process per tag.
const TAG_FORMAT = `${TAG_FIELDS.join("%00")}%00%00`;

function gitObjectType(value: string): TagSummary["objectType"] {
  switch (value) {
    case "commit":
    case "tree":
    case "blob":
    case "tag":
      return value;
    default:
      return "unknown";
  }
}

/** Parse the NUL-delimited `for-each-ref` tag format above. */
export function parseTagRows(stdout: string): TagSummary[] {
  const tags: TagSummary[] = [];
  const stream = stdout.split("\0");
  // Eleven fields plus one intentionally empty token from the second NUL.
  // Empty metadata fields are why a delimiter-search cannot find records.
  for (
    let index = 0;
    index + TAG_FIELDS.length <= stream.length;
    index += TAG_FIELDS.length + 1
  ) {
    const fields = stream.slice(index, index + TAG_FIELDS.length);
    const first = fields[0]?.replace(/^\r?\n/, "") ?? "";
    if (first === "") continue;
    const [
      ,
      name = "",
      objectId = "",
      rawObjectType = "",
      peeledId = "",
      rawPeeledType = "",
      taggerName = "",
      rawTaggerEmail = "",
      taggedAt = "",
      subject = "",
      body = ""
    ] = fields;
    const fullName = first;
    if (!fullName.startsWith("refs/tags/") || name === "" || objectId === "") {
      continue;
    }
    const annotated = rawObjectType === "tag";
    const targetId = annotated && peeledId !== "" ? peeledId : objectId;
    const targetType = annotated ? rawPeeledType : rawObjectType;
    const taggerEmail = rawTaggerEmail.replace(/^</, "").replace(/>$/, "");
    tags.push({
      name,
      fullName,
      kind: annotated ? "annotated" : "lightweight",
      objectId,
      objectType: gitObjectType(rawObjectType),
      targetId,
      targetType: gitObjectType(targetType),
      ...(annotated
        ? {
            annotation: {
              subject,
              ...(body.trim() === "" ? {} : { body: body.trimEnd() }),
              ...(taggerName === "" ? {} : { taggerName }),
              ...(taggerEmail === "" ? {} : { taggerEmail }),
              ...(taggedAt === "" ? {} : { taggedAt })
            }
          }
        : {})
    });
  }
  return tags;
}

/**
 * Rich rows for the named local tags, in the order asked. A `for-each-ref`
 * pattern also matches refs below it (`refs/tags/v1` matches `refs/tags/v1/x`),
 * so the answer is filtered to exact names. Batched to stay under Windows'
 * command-line limit.
 */
export async function readTagSummaries(
  git: GitExec,
  cwd: string,
  names: string[]
): Promise<Result<Map<string, TagSummary>>> {
  const found = new Map<string, TagSummary>();
  const wanted = new Set(names);
  for (let index = 0; index < names.length; index += 100) {
    const batch = names.slice(index, index + 100).map((name) => `refs/tags/${name}`);
    const read = await readTagSummariesByName(git, cwd, batch, wanted, found);
    if (!read.ok) return read;
  }
  return ok(found);
}

/** Every local tag's rich row from one `for-each-ref`: the cost a metadata search already pays. */
export async function readAllTagSummaries(
  git: GitExec,
  cwd: string
): Promise<Result<Map<string, TagSummary>>> {
  return readTagSummariesByName(git, cwd, ["refs/tags"], null, new Map());
}

async function readTagSummariesByName(
  git: GitExec,
  cwd: string,
  patterns: string[],
  wanted: Set<string> | null,
  found: Map<string, TagSummary>
): Promise<Result<Map<string, TagSummary>>> {
  const raw = await git(["for-each-ref", `--format=${TAG_FORMAT}`, ...patterns], cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;
  for (const tag of parseTagRows(checked.value.stdout)) {
    // `%(refname:short)` becomes `tags/<name>` when a branch shares the
    // name, so key by the full ref.
    const name = tag.fullName.slice("refs/tags/".length);
    if (wanted === null || wanted.has(name)) found.set(name, { ...tag, name });
  }
  return ok(found);
}

export type TagPageOptions = {
  query?: string;
  offset?: number;
  limit?: number;
};

/**
 * List local tags newest creator date first. Filtering is main-process-wide
 * and only the requested page crosses IPC.
 */
export async function listTagPage(
  git: GitExec,
  cwd: string,
  options: TagPageOptions = {}
): Promise<Result<TagPage>> {
  const { query = "", offset = 0, limit = TAG_PAGE_SIZE } = options;
  const start = Number.isSafeInteger(offset)
    ? Math.min(Math.max(0, offset), 2_147_483_000)
    : 0;
  const size = Number.isSafeInteger(limit)
    ? Math.min(Math.max(1, limit), TAG_PAGE_MAX)
    : TAG_PAGE_SIZE;
  const needle = query.trim().toLowerCase();
  const args = [
    "for-each-ref",
    "--sort=refname",
    "--sort=-creatordate",
    ...(needle === "" ? [`--count=${start + size}`] : []),
    `--format=${TAG_FORMAT}`,
    "refs/tags"
  ];
  // Unfiltered browsing needs only enough rich rows to reach this page. Count
  // all refs with a name-only format in parallel, avoiding annotation bodies
  // for thousands of off-page tags. Search still reads all metadata because
  // tag messages and taggers are part of the searchable contract.
  const [raw, countRaw] = await Promise.all([
    git(args, cwd),
    needle === ""
      ? git(["for-each-ref", "--format=%(refname)", "refs/tags"], cwd)
      : Promise.resolve(null)
  ]);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  if (countRaw !== null && !countRaw.ok) return countRaw;
  if (countRaw !== null) {
    const countChecked = requireExit0(countRaw.value, ["for-each-ref"]);
    if (!countChecked.ok) return countChecked;
    const total = countChecked.value.stdout
      .split("\n")
      .filter((line) => line !== "").length;
    return ok({
      rows: parseTagRows(checked.value.stdout).slice(start),
      total
    });
  }
  const matches = parseTagRows(checked.value.stdout).filter((tag) => {
    const annotation = tag.annotation;
    return `${tag.name} ${annotation?.subject ?? ""} ${annotation?.body ?? ""} ${annotation?.taggerName ?? ""} ${annotation?.taggerEmail ?? ""}`
      .toLowerCase()
      .includes(needle);
  });
  return ok({ rows: matches.slice(start, start + size), total: matches.length });
}

export async function validTagName(
  git: GitExec,
  cwd: string,
  name: string
): Promise<Result<string>> {
  const trimmed = name.trim();
  if (trimmed === "") {
    return err({
      kind: "repo",
      code: "invalid_tag",
      message: "Tag name is required"
    });
  }
  const fullName = `refs/tags/${trimmed}`;
  const args = ["check-ref-format", fullName];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    return err({
      kind: "repo",
      code: "invalid_tag",
      message: `${trimmed} is not a valid tag name`
    });
  }
  return ok(trimmed);
}

async function tagByName(
  git: GitExec,
  cwd: string,
  name: string
): Promise<Result<TagSummary | null>> {
  const valid = await validTagName(git, cwd, name);
  if (!valid.ok) return valid;
  const fullName = `refs/tags/${valid.value}`;
  const args = ["for-each-ref", `--format=${TAG_FORMAT}`, fullName];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  return ok(
    parseTagRows(checked.value.stdout).find((tag) => tag.fullName === fullName) ??
      null
  );
}

function tagMutationError(stderr: string, fallback: string): {
  kind: "repo";
  code: string;
  message: string;
} {
  const message = stderr.trim();
  return {
    kind: "repo",
    code: /already exists/i.test(message)
      ? "already_exists"
      : /not a valid tag name/i.test(message)
        ? "invalid_tag"
        : "tag_operation_failed",
    message: message || fallback
  };
}

const RESOLVE_FORMAT = ["%H", "%h", "%an", "%cI", "%s"].join("%x1f");

/**
 * Turn whatever the user typed — `HEAD`, a branch, `v1.0~3`, a short id — into
 * the one full commit object id a tag would be created at, with enough of that
 * commit to recognise it.
 *
 * This is deliberately NOT a relaxation of `createTagAt`'s hex-only rule. That
 * rule exists because a commit-ish can mean a different commit at execution
 * time than it did at review time, and it still holds: the caller resolves
 * here, shows the user the commit, and creates the tag at the returned id. The
 * resolution the user used to do in their head — with no confirmation, and no
 * way to do it at all from inside the dialog — now happens once, on screen.
 */
export async function resolveTagTarget(
  git: GitExec,
  cwd: string,
  revision: string
): Promise<Result<ResolvedCommit>> {
  const rev = revision.trim();
  if (rev === "") {
    return err({
      kind: "repo",
      code: "invalid_target_commit",
      message: "Enter a commit, branch, or tag"
    });
  }
  // Arguments reach git as an argv array, so this is not shell injection — but
  // `rev-parse -n` would still be read as an option rather than a revision.
  if (rev.startsWith("-")) {
    return err({
      kind: "repo",
      code: "invalid_target_commit",
      message: `${rev} is not a revision`
    });
  }

  // A hex-looking input is offered to the object database FIRST, the way
  // createTagAt reads it, so a ref literally named `deadbee` can never stand in
  // for the object whose id starts with those characters — resolving it as a
  // revision here and as an object id there would let the dialog confirm one
  // commit and the create land on another. Only when no object matches at all
  // does it fall through to revision resolution below.
  const hexish = /^[0-9a-f]{7,64}$/i.test(rev);
  let asObject: string[] = [];
  if (hexish) {
    const raw = await git(["rev-parse", `--disambiguate=${rev}`], cwd);
    if (!raw.ok) return raw;
    asObject = raw.value.stdout
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter((value) => value !== "");
    // More than one object shares the prefix: refuse rather than pick, and
    // never fall through to a ref, since the input is genuinely ambiguous.
    if (asObject.length > 1) {
      return err({
        kind: "repo",
        code: "invalid_target_commit",
        message: `${rev} is an ambiguous object ID`
      });
    }
  }

  // An object match always wins, so a ref literally named `deadbee` can never
  // stand in for the object whose id starts with those characters. But
  // `--disambiguate` searches the object database ALONE: with no such object,
  // a branch or tag that merely looks hexadecimal would otherwise be reported
  // as unresolvable, even though it is a perfectly good revision. Fall through
  // to revision resolution, which also records `resolvedFrom` so the dialog
  // shows it was read as a name.
  const fromObject = asObject.length === 1;
  let commitId = asObject[0] ?? "";
  if (!fromObject) {
    const args = [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${rev}^{commit}`
    ];
    const raw = await git(args, cwd);
    if (!raw.ok) return raw;
    const resolvedId = raw.value.stdout.trim();
    if (raw.value.exitCode !== 0 || resolvedId === "") {
      return err({
        kind: "repo",
        code: "invalid_target_commit",
        message: `${rev} does not resolve to a commit`
      });
    }
    commitId = resolvedId;
  }

  // `--disambiguate` matches objects of any type, and a revision may have
  // peeled through a tag; either way the tag must land on a commit.
  const typeRaw = await git(["cat-file", "-t", commitId], cwd);
  if (!typeRaw.ok) return typeRaw;
  if (
    typeRaw.value.exitCode !== 0 ||
    typeRaw.value.stdout.trim() !== "commit"
  ) {
    return err({
      kind: "repo",
      code: "invalid_target_commit",
      message: `${rev} does not resolve to a commit`
    });
  }

  const showArgs = [
    "show",
    "--no-patch",
    `--format=${RESOLVE_FORMAT}`,
    commitId
  ];
  const showRaw = await git(showArgs, cwd);
  if (!showRaw.ok) return showRaw;
  const checked = requireExit0(showRaw.value, showArgs);
  if (!checked.ok) return checked;
  const [hash = commitId, shortId = "", authorName = "", committedAt = "", ...rest] =
    checked.value.stdout.trim().split("\x1f");
  // %s is the last field, so anything after the fourth separator is still the
  // subject — rejoin rather than truncating at an embedded separator byte.
  const subject = rest.join("\x1f");
  return ok({
    commitId: hash,
    shortId,
    subject,
    authorName,
    committedAt,
    // What the field said versus what it meant. An object id is already the
    // commit, so echoing it back as a "resolved from" would be noise; a name
    // — including a hexadecimal-looking one — is worth showing.
    ...(fromObject ? {} : { resolvedFrom: rev })
  });
}

/** Create a lightweight or annotated tag at an explicitly supplied commit id. */
export async function createTagAt(
  git: GitExec,
  cwd: string,
  input: {
    name: string;
    targetCommit: string;
    kind: "lightweight" | "annotated";
    message?: string;
  },
  identity: CommitIdentity
): Promise<Result<TagSummary>> {
  const valid = await validTagName(git, cwd, input.name);
  if (!valid.ok) return valid;
  const target = input.targetCommit.trim();
  // Commit-ish names would make "at this commit" ambiguous and could change
  // between review and execution. An object id (full or unambiguous short) is
  // explicit and cannot be interpreted as an option.
  if (!/^[0-9a-f]{7,64}$/i.test(target)) {
    return err({
      kind: "repo",
      code: "invalid_target_commit",
      message: "Target commit must be an explicit commit object ID"
    });
  }
  // `rev-parse deadbee^{commit}` prefers a ref literally named `deadbee` over
  // the object whose ID starts with that prefix. Disambiguate in the object
  // database first so a hex-looking ref can never redirect tag creation.
  const resolveArgs = ["rev-parse", `--disambiguate=${target}`];
  const resolved = await git(resolveArgs, cwd);
  if (!resolved.ok) return resolved;
  const candidates = resolved.value.stdout
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter((value) => value !== "");
  if (resolved.value.exitCode !== 0 || candidates.length !== 1) {
    return err({
      kind: "repo",
      code: "invalid_target_commit",
      message:
        candidates.length > 1
          ? `${target} is an ambiguous object ID`
          : `${target} does not resolve to a commit`
    });
  }
  const commitId = candidates[0] ?? "";
  const typeArgs = ["cat-file", "-t", commitId];
  const objectType = await git(typeArgs, cwd);
  if (!objectType.ok) return objectType;
  if (
    objectType.value.exitCode !== 0 ||
    objectType.value.stdout.trim() !== "commit"
  ) {
    return err({
      kind: "repo",
      code: "invalid_target_commit",
      message: `${target} does not resolve to a commit`
    });
  }
  const message = input.message?.trim() ?? "";
  if (input.kind === "annotated" && message === "") {
    return err({
      kind: "repo",
      code: "annotation_required",
      message: "Annotated tags require a message"
    });
  }
  const args: string[] = [];
  if (input.kind === "annotated") {
    // Annotated tags need a tagger identity. Use the repository profile as a
    // per-command override, just like commits, so tag creation neither depends
    // on a machine-global gitconfig nor writes identity into the repository.
    args.push(...commitIdentityArgs(identity));
    args.push(
      "tag",
      "--annotate",
      "--message",
      message,
      "--",
      valid.value,
      commitId
    );
  } else {
    args.push("tag", "--", valid.value, commitId);
  }
  const created = await git(args, cwd, { env: { ...SCRUBBED_IDENTITY_ENV } });
  if (!created.ok) return created;
  if (created.value.exitCode !== 0) {
    return err(tagMutationError(created.value.stderr, "Could not create the tag"));
  }
  const tag = await tagByName(git, cwd, valid.value);
  if (!tag.ok) return tag;
  if (tag.value === null) {
    return err({
      kind: "repo",
      code: "tag_not_found",
      message: "The tag was created but could not be read back"
    });
  }
  return ok(tag.value);
}

/** Atomically delete only the local tag object the caller confirmed. */
export async function deleteLocalTag(
  git: GitExec,
  cwd: string,
  name: string,
  expectedObjectId: string
): Promise<Result<void>> {
  const valid = await validTagName(git, cwd, name);
  if (!valid.ok) return valid;
  if (!/^[0-9a-f]{40,64}$/i.test(expectedObjectId)) {
    return err({
      kind: "repo",
      code: "invalid_tag_object",
      message: "Invalid tag object ID"
    });
  }
  const args = ["update-ref", "-d", `refs/tags/${valid.value}`, expectedObjectId];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    return err({
      kind: "repo",
      code: "tag_changed",
      message:
        raw.value.stderr.trim() ||
        "The tag changed after confirmation. Refresh and review the deletion again."
    });
  }
  return ok(undefined);
}

function trackingStatus(
  upstream: string,
  track: string
): Pick<LocalBranchSummary, "ahead" | "behind" | "tracking"> {
  if (upstream === "") {
    return { ahead: 0, behind: 0, tracking: "unpublished" };
  }
  if (/gone/i.test(track)) {
    return { ahead: 0, behind: 0, tracking: "upstream_missing" };
  }
  const ahead = Number(/ahead\s+(\d+)/i.exec(track)?.[1] ?? 0);
  const behind = Number(/behind\s+(\d+)/i.exec(track)?.[1] ?? 0);
  let tracking: BranchTrackingStatus = "up_to_date";
  if (ahead > 0 && behind > 0) tracking = "diverged";
  else if (ahead > 0) tracking = "ahead";
  else if (behind > 0) tracking = "behind";
  return { ahead, behind, tracking };
}

/**
 * Every remote's name and push URL, from one `git remote -v`.
 *
 * `listRepoRefs` answers this too, but only after walking every local and
 * remote-tracking ref with ahead/behind, a page of tags and four Git processes
 * per remote — which is what the toolbar's Push used to wait on, showing
 * nothing, before it could ask where to publish.
 *
 * The push URL falls back to the fetch URL, as `git remote get-url --push`
 * does; a remote with several push URLs is drawn by its first.
 */
function parseRemoteVerbose(
  stdout: string
): Map<string, { fetch?: string; push: string[] }> {
  const urls = new Map<string, { fetch?: string; push: string[] }>();
  for (const line of stdout.split("\n")) {
    const match = /^([^\t]+)\t(.*) \((fetch|push)\)$/.exec(line.trimEnd());
    if (match === null) continue;
    const [, name = "", url = "", role] = match;
    const entry = urls.get(name) ?? { push: [] };
    if (role === "push") entry.push.push(url);
    else entry.fetch ??= url;
    urls.set(name, entry);
  }
  return urls;
}

export async function listRemoteEndpoints(
  git: GitExec,
  cwd: string
): Promise<Result<RemoteEndpoint[]>> {
  const raw = await git(["remote", "-v"], cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["remote", "-v"]);
  if (!checked.ok) return checked;
  const urls = parseRemoteVerbose(checked.value.stdout);
  return ok(
    [...urls].map(([name, entry]) => ({
      name,
      fetchUrl: entry.fetch ?? entry.push[0] ?? "",
      pushUrl: entry.push[0] ?? entry.fetch ?? "",
      ...(entry.push.length > 1 ? { pushUrls: entry.push } : {})
    }))
  );
}

export async function listRemoteNames(
  git: GitExec,
  cwd: string
): Promise<Result<string[]>> {
  const raw = await git(["remote"], cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["remote"]);
  if (!checked.ok) return checked;
  return ok(
    checked.value.stdout
      .split("\n")
      .map((name) => name.trim())
      .filter((name) => name !== "")
  );
}

type RemoteTagSnapshot = {
  objectId: string;
  targetId: string;
};

async function remoteTagSnapshot(
  git: GitExec,
  cwd: string,
  remote: string,
  fullName: string
): Promise<Result<RemoteTagSnapshot | null>> {
  const args = ["ls-remote", "--tags", remote, fullName, `${fullName}^{}`];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  let objectId = "";
  let targetId = "";
  for (const line of checked.value.stdout.split("\n")) {
    const [id = "", ref = ""] = line.trim().split(/\s+/, 2);
    if (ref === fullName) objectId = id;
    else if (ref === `${fullName}^{}`) targetId = id;
  }
  if (objectId === "") return ok(null);
  return ok({ objectId, targetId: targetId || objectId });
}

async function checkedRemoteName(
  git: GitExec,
  cwd: string,
  remote: string
): Promise<Result<void>> {
  const names = await listRemoteNames(git, cwd);
  if (!names.ok) return names;
  if (!names.value.includes(remote)) {
    return err({
      kind: "repo",
      code: "invalid_remote",
      message: `Not a configured remote: ${remote}`
    });
  }
  return ok(undefined);
}

/** Inspect one exact remote tag for an explicit push/delete review. */
export async function planRemoteTag(
  git: GitExec,
  cwd: string,
  input: { name: string; remote: string; action: RemoteTagAction }
): Promise<Result<RemoteTagPlan>> {
  const valid = await validTagName(git, cwd, input.name);
  if (!valid.ok) return valid;
  const remote = await checkedRemoteName(git, cwd, input.remote);
  if (!remote.ok) return remote;
  const pushUrl = await remotePushUrl(git, cwd, input.remote);
  if (!pushUrl.ok) return pushUrl;
  const fullName = `refs/tags/${valid.value}`;
  const remoteTag = await remoteTagSnapshot(git, cwd, pushUrl.value, fullName);
  if (!remoteTag.ok) return remoteTag;

  if (input.action === "delete") {
    if (remoteTag.value === null) {
      return err({
        kind: "repo",
        code: "remote_tag_missing",
        message: `${input.remote}/${valid.value} does not exist`
      });
    }
    return ok({
      action: "delete",
      remote: input.remote,
      pushUrl: pushUrl.value,
      tagName: valid.value,
      fullName,
      remoteObjectId: remoteTag.value.objectId,
      remoteTargetId: remoteTag.value.targetId,
      status: "delete"
    });
  }

  if (input.action !== "push") {
    return err({
      kind: "repo",
      code: "invalid_tag_action",
      message: "Invalid tag action"
    });
  }
  const localTag = await tagByName(git, cwd, valid.value);
  if (!localTag.ok) return localTag;
  if (localTag.value === null) {
    return err({
      kind: "repo",
      code: "local_tag_missing",
      message: `Local tag ${valid.value} does not exist`
    });
  }
  if (
    remoteTag.value !== null &&
    remoteTag.value.objectId !== localTag.value.objectId
  ) {
    return err({
      kind: "repo",
      code: "remote_tag_conflict",
      message: `${input.remote}/${valid.value} points to ${remoteTag.value.objectId.slice(0, 12)}, not ${localTag.value.objectId.slice(0, 12)}. PwrGit never overwrites a remote tag; delete it through a separate reviewed action first.`
    });
  }
  return ok({
    action: "push",
    remote: input.remote,
    pushUrl: pushUrl.value,
    tagName: valid.value,
    fullName,
    localObjectId: localTag.value.objectId,
    localTargetId: localTag.value.targetId,
    ...(remoteTag.value === null
      ? {}
      : {
          remoteObjectId: remoteTag.value.objectId,
          remoteTargetId: remoteTag.value.targetId
        }),
    status: remoteTag.value === null ? "create" : "equal"
  });
}

function staleRemoteTag(message: string): Result<never> {
  return err({ kind: "repo", code: "remote_tag_changed", message });
}

/** Revalidate and apply one reviewed tag action with an exact remote lease. */
export async function applyRemoteTagPlan(
  git: GitExec,
  cwd: string,
  plan: RemoteTagPlan
): Promise<Result<RemoteTagResult>> {
  const valid = await validTagName(git, cwd, plan.tagName);
  if (!valid.ok) return valid;
  if (plan.fullName !== `refs/tags/${valid.value}`) {
    return err({
      kind: "repo",
      code: "invalid_tag_plan",
      message: "Tag review no longer matches its ref"
    });
  }
  const remote = await checkedRemoteName(git, cwd, plan.remote);
  if (!remote.ok) return remote;
  const pushUrl = await remotePushUrl(git, cwd, plan.remote);
  if (!pushUrl.ok) return pushUrl;
  if (pushUrl.value !== plan.pushUrl) {
    return staleRemoteTag(
      "The remote push endpoint changed after review. Refresh and review the action again."
    );
  }
  const currentRemote = await remoteTagSnapshot(
    git,
    cwd,
    plan.pushUrl,
    plan.fullName
  );
  if (!currentRemote.ok) return currentRemote;
  if (currentRemote.value?.objectId !== plan.remoteObjectId) {
    return staleRemoteTag(
      "The remote tag changed after review. Refresh and review the action again."
    );
  }

  if (plan.action === "push") {
    if (plan.localObjectId === undefined) {
      return err({
        kind: "repo",
        code: "invalid_tag_plan",
        message: "Push review has no local object"
      });
    }
    const currentLocal = await tagByName(git, cwd, plan.tagName);
    if (!currentLocal.ok) return currentLocal;
    if (currentLocal.value?.objectId !== plan.localObjectId) {
      return err({
        kind: "repo",
        code: "local_tag_changed",
        message: "The local tag changed after review. Refresh and review the push again."
      });
    }
    if (plan.status === "equal") {
      return ok({
        action: "push",
        remote: plan.remote,
        tagName: plan.tagName,
        outcome: "up_to_date"
      });
    }
    if (plan.status !== "create" || plan.remoteObjectId !== undefined) {
      return err({ kind: "repo", code: "invalid_tag_plan", message: "Unsafe remote tag push plan" });
    }
    const args = [
      "push",
      "--no-follow-tags",
      `--force-with-lease=${plan.fullName}:`,
      "--",
      plan.pushUrl,
      `${plan.localObjectId}:${plan.fullName}`
    ];
    const pushed = await git(args, cwd);
    if (!pushed.ok) return pushed;
    if (pushed.value.exitCode !== 0) {
      return staleRemoteTag(
        pushed.value.stderr.trim() ||
          "The remote rejected the tag push because it changed after review."
      );
    }
    return ok({
      action: "push",
      remote: plan.remote,
      tagName: plan.tagName,
      outcome: "pushed"
    });
  }

  if (plan.action !== "delete" || plan.remoteObjectId === undefined) {
    return err({ kind: "repo", code: "invalid_tag_plan", message: "Unsafe remote tag deletion plan" });
  }
  const args = [
    "push",
    "--no-follow-tags",
    `--force-with-lease=${plan.fullName}:${plan.remoteObjectId}`,
    "--",
    plan.pushUrl,
    `:${plan.fullName}`
  ];
  const deleted = await git(args, cwd);
  if (!deleted.ok) return deleted;
  if (deleted.value.exitCode !== 0) {
    return staleRemoteTag(
      deleted.value.stderr.trim() ||
        "The remote rejected the tag deletion because it changed after review."
    );
  }
  return ok({
    action: "delete",
    remote: plan.remote,
    tagName: plan.tagName,
    outcome: "deleted"
  });
}

function parseSkipFetchAllMap(stdout: string): {
  resolved: Map<string, boolean>;
  ambiguous: Set<string>;
} {
  const resolved = new Map<string, boolean>();
  const ambiguous = new Set<string>();
  const prefix = "remote.";
  const suffix = ".skipfetchall";
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const newline = record.indexOf("\n");
    const key = newline < 0 ? record : record.slice(0, newline);
    const value = newline < 0 ? null : record.slice(newline + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const name = key.slice(prefix.length, -suffix.length);
    if (name === "") continue;
    const parsed = parseGitBoolean(value);
    if (parsed === null) {
      resolved.delete(name);
      ambiguous.add(name);
    } else {
      ambiguous.delete(name);
      resolved.set(name, parsed);
    }
  }
  return { resolved, ambiguous };
}

/**
 * Resolve a loose dangling `refs/remotes/<name>/HEAD` symref directly from disk
 * (zero Git spawns) when `for-each-ref` omitted it because its target ref does
 * not exist yet or was pruned.
 */
async function readLooseSymbolicRefTarget(
  commonDir: string,
  refName: string
): Promise<string | null> {
  let current = refName;
  const seen = new Set<string>();
  for (let depth = 0; depth < 8; depth++) {
    if (seen.has(current)) return null;
    seen.add(current);
    const segments = current.split("/");
    if (segments.some((part) => part === "" || part === "." || part === "..")) return null;
    let raw: string;
    try {
      raw = await readFile(join(commonDir, ...segments), "utf8");
    } catch {
      return depth === 0 ? null : current;
    }
    const line = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (!line.startsWith("ref:")) {
      return depth === 0 ? null : current;
    }
    const next = line.slice(4).trim();
    if (next === "") return null;
    current = next;
  }
  return null;
}

function buildRemoteSummary(
  name: string,
  urlsByRemote: ReadonlyMap<string, { fetch?: string; push: string[] }>,
  skipFetchAllByRemote: ReadonlyMap<string, boolean>,
  symbolicHeadByRef: ReadonlyMap<string, string>,
  branches: RepoRefRow[],
  localNames: ReadonlySet<string>
): RemoteSummary {
  const entry = urlsByRemote.get(name);
  const fetchUrl = entry?.fetch ?? "";
  const pushUrls = entry?.push ?? [];
  const prefix = `refs/remotes/${name}/`;
  const symbolicHead = symbolicHeadByRef.get(`${prefix}HEAD`) ?? "";
  return {
    name,
    fetchUrl,
    pushUrl: pushUrls[0] ?? fetchUrl,
    ...(pushUrls.length > 1 ? { pushUrls } : {}),
    ...(symbolicHead.startsWith(prefix)
      ? { defaultBranch: symbolicHead.slice(prefix.length) }
      : {}),
    skipFetchAll: skipFetchAllByRemote.get(name) === true,
    previewBranches: previewRemoteBranches(branches, prefix, localNames),
    branchCount: branches.length
  };
}

/**
 * Which six of a remote's branches the sidebar disclosure is worth spending on.
 *
 * `rows` arrives newest-first, so the preview used to be a plain prefix — and
 * on any repository whose trunk is also checked out locally, one of those six
 * rows went to a branch the Branches section immediately above already lists,
 * *with more information on it* (the local row says ahead/behind; the remote
 * row cannot). Ranking branches with no local counterpart first spends the
 * scarce rows on branches the reader cannot already see.
 *
 * This is a ranked sample, not a filter: nothing is dropped, `branchCount`
 * still counts the whole remote, and the disclosure's footer still offers all
 * of them. `BranchSwitcher` already hides a remote whose local head exists, so
 * this also brings the three branch lists into agreement about the redundancy.
 *
 * One pass, two buckets, each capped at the preview size — NOT a sort. Sorting
 * to keep six of a fetched fork network's refs (openclaw: 4,466) copies the
 * whole array and runs the comparator ~107,000 times, each call slicing two
 * fresh substrings, and `repo:refs` is called on every expansion, switch and
 * fetch. Appending in arrival order keeps committer date ordering each bucket
 * exactly as a stable sort did.
 */
export function previewRemoteBranches(
  branches: readonly RepoRefRow[],
  prefix: string,
  localNames: ReadonlySet<string>
): RemoteBranchSummary[] {
  const fresh: RepoRefRow[] = [];
  const shadowed: RepoRefRow[] = [];
  for (const row of branches) {
    if (fresh.length >= REMOTE_BRANCH_PREVIEW) break;
    const bucket = localNames.has(row.fullName.slice(prefix.length))
      ? shadowed
      : fresh;
    // A shadowed row is only ever a filler, so stop collecting them once there
    // are enough to fill a preview that finds no unshadowed branch at all.
    if (bucket === shadowed && shadowed.length >= REMOTE_BRANCH_PREVIEW) continue;
    bucket.push(row);
  }
  return [...fresh, ...shadowed]
    .slice(0, REMOTE_BRANCH_PREVIEW)
    .map((row) => remoteBranchOf(row, prefix));
}

/** Shape one `for-each-ref` row as a remote branch, given its remote's prefix. */
function remoteBranchOf(row: RepoRefRow, prefix: string): RemoteBranchSummary {
  return {
    name: row.fullName.slice(prefix.length),
    qualifiedName: row.shortName,
    fullName: row.fullName,
    head: row.head,
    ...(row.lastCommitAt === "" ? {} : { lastCommitAt: row.lastCommitAt }),
    ...(row.subject === "" ? {} : { subject: row.subject })
  };
}

/**
 * Repository-wide local branch relationships and fetched remote snapshots.
 * Uses constant O(1) Git invocations regardless of remote or branch count:
 * `git remote`, `git remote -v`, one `for-each-ref` with `%(symref)`, one
 * `config --null --get-regexp` for `skipFetchAll`, and one bounded tag page.
 */
export async function listRepoRefs(
  git: GitExec,
  cwd: string,
  checkedOutByBranch: ReadonlyMap<string, string[]> = new Map()
): Promise<Result<RepoRefs>> {
  const [names, verboseRemotes, skipFetchAllRaw, raw, tagPage] = await Promise.all([
    listRemoteNames(git, cwd),
    git(["remote", "-v"], cwd, NO_OPTIONAL_LOCKS),
    git(
      ["config", "--null", "--get-regexp", "^(remote\\..*\\.(skipfetchall|fetch)|branch\\..*\\.(remote|merge))$"],
      cwd,
      NO_OPTIONAL_LOCKS
    ),
    git(
      [
        "for-each-ref",
        "--sort=-committerdate",
        `--format=${REPO_REFS_WITH_SYMREF_FORMAT}`,
        "refs/heads",
        "refs/remotes"
      ],
      cwd,
      NO_OPTIONAL_LOCKS
    ),
    listTagPage(git, cwd, { limit: TAG_PREVIEW })
  ]);
  if (!names.ok) return names;
  if (!verboseRemotes.ok) return verboseRemotes;
  if (!skipFetchAllRaw.ok) return skipFetchAllRaw;
  if (!raw.ok) return raw;
  if (!tagPage.ok) return tagPage;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;
  const rows = parseRepoRefRows(checked.value.stdout, { withSymref: true });
  const symbolicHeadByRef = new Map<string, string>();
  for (const row of rows) {
    if (row.symref !== undefined && row.symref !== "") {
      symbolicHeadByRef.set(row.fullName, row.symref);
    }
  }
  const missingHeadRemotes = names.value.filter(
    (name) => !symbolicHeadByRef.has(`refs/remotes/${name}/HEAD`)
  );
  if (missingHeadRemotes.length > 0) {
    const commonDir = await checkoutCommonGitDir(cwd);
    if (commonDir !== null) {
      await Promise.all(
        missingHeadRemotes.map(async (name) => {
          const headRef = `refs/remotes/${name}/HEAD`;
          const target = await readLooseSymbolicRefTarget(commonDir, headRef);
          if (target !== null) symbolicHeadByRef.set(headRef, target);
        })
      );
    }
  }
  const urlsByRemote =
    verboseRemotes.value.exitCode === 0
      ? parseRemoteVerbose(verboseRemotes.value.stdout)
      : new Map<string, { fetch?: string; push: string[] }>();
  const skipParsed =
    skipFetchAllRaw.value.exitCode === 0
      ? parseSkipFetchAllMap(skipFetchAllRaw.value.stdout)
      : { resolved: new Map<string, boolean>(), ambiguous: new Set<string>() };
  const skipFetchAllByRemote = skipParsed.resolved;
  const watches = watchMappings(skipFetchAllRaw.value.exitCode === 0 ? skipFetchAllRaw.value.stdout : "");
  if (skipParsed.ambiguous.size > 0) {
    const exactBools = await Promise.all(
      [...skipParsed.ambiguous].map(async (name) => {
        const probe = await git(
          ["config", "--bool", "--get", `remote.${name}.skipFetchAll`],
          cwd,
          NO_OPTIONAL_LOCKS
        );
        return { name, probe };
      })
    );
    for (const { name, probe } of exactBools) {
      if (!probe.ok) return probe;
      skipFetchAllByRemote.set(
        name,
        probe.value.exitCode === 0 && probe.value.stdout.trim() === "true"
      );
    }
  }
  const branches: LocalBranchSummary[] = [];
  const longestFirstRemotes = [...names.value].sort((a, b) => b.length - a.length);
  const remoteRowsByName = new Map<string, RepoRefRow[]>(
    names.value.map((name) => [name, []])
  );
  for (const row of rows) {
    if (row.fullName.startsWith("refs/heads/")) {
      const status = trackingStatus(row.upstream, row.track);
      branches.push({
        name: row.shortName,
        fullName: row.fullName,
        head: row.head,
        ...(row.upstream === "" ? {} : { upstream: row.upstream, watchSource: watches.local(row.fullName.slice("refs/heads/".length)) }),
        ...status,
        checkedOutWorktreeIds: checkedOutByBranch.get(row.shortName) ?? [],
        ...(row.lastCommitAt === "" ? {} : { lastCommitAt: row.lastCommitAt }),
        ...(row.subject === "" ? {} : { subject: row.subject })
      });
    } else if (row.fullName.startsWith("refs/remotes/")) {
      // Bucket once in O(B) instead of scanning all rows per remote in O(R * B).
      // Exclude only the ref that IS the remote's symbolic HEAD, not `feature/HEAD`.
      const rest = row.fullName.slice("refs/remotes/".length);
      const owner = longestFirstRemotes.find((name) => rest.startsWith(`${name}/`));
      if (owner !== undefined && row.fullName !== `refs/remotes/${owner}/HEAD`) {
        remoteRowsByName.get(owner)?.push(row);
      }
    }
  }
  const localNames = new Set(branches.map((branch) => branch.name));
  const remotes = names.value.map((name) =>
    buildRemoteSummary(
      name,
      urlsByRemote,
      skipFetchAllByRemote,
      symbolicHeadByRef,
      remoteRowsByName.get(name) ?? [],
      localNames
    )
  );
  for (const remote of remotes) {
    for (const row of remote.previewBranches) row.watchSource = watches.tracking(row.fullName);
  }
  return ok({
    branches,
    previewTags: tagPage.value.rows,
    tagCount: tagPage.value.total,
    remotes
  });
}

/**
 * Remote-tracking refs carry no upstream of their own, so `%(upstream:track)`
 * is always empty for them — and asking for it anyway costs about 0.1s across
 * a fetched fork network's thousands of refs. This is `REPO_REFS_FORMAT` minus
 * the two fields that only mean something for `refs/heads`.
 */
const REMOTE_BRANCH_FORMAT = [
  "%(refname)",
  "%(refname:short)",
  "%(objectname)",
  "%(committerdate:iso8601-strict)",
  "%(contents:subject)"
].join("%09");

/**
 * Split a remote-tracking ref into its remote and its branch name.
 *
 * This cannot be done by finding the first slash: `git remote add team/fork`
 * is accepted, and produces `refs/remotes/team/fork/main` — which that rule
 * reads as remote "team", branch "fork/main". Only the configured remote names
 * disambiguate it, so match against them, longest first (a repository can hold
 * both `team` and `team/fork`).
 */
function splitRemoteRef(
  fullName: string,
  remotesLongestFirst: readonly string[]
): { remote: string; name: string } | null {
  for (const remote of remotesLongestFirst) {
    const prefix = `refs/remotes/${remote}/`;
    if (fullName.startsWith(prefix)) {
      return { remote, name: fullName.slice(prefix.length) };
    }
  }
  return null;
}

export type RemoteBranchPageOptions = {
  /** Restrict to one remote; omitted searches every remote. */
  remote?: string;
  query?: string;
  offset?: number;
  limit?: number;
  /**
   * Open change requests by the remote that listed them, then head branch. A
   * row whose head one of them is carries it as `pr`, and the query matches
   * that PR's number and title as well as the ref — `106` finds #106's
   * branch, first.
   */
  remotePrs?: ReadonlyMap<string, ReadonlyMap<string, OpenChangeRequest>>;
};

/**
 * One page of remote-tracking branches, newest commit first.
 *
 * The whole listing is read and filtered here in main — `for-each-ref` has no
 * substring filter, and `--count` applies before sorting is useful to us — but
 * only the requested slice is returned, so the response stays page-sized no
 * matter how many refs the repository has fetched.
 */
export async function listRemoteBranchPage(
  git: GitExec,
  cwd: string,
  options: RemoteBranchPageOptions = {}
): Promise<Result<RemoteBranchPage>> {
  const {
    remote,
    query = "",
    offset = 0,
    limit = REMOTE_BRANCH_PAGE_SIZE,
    remotePrs
  } = options;
  // The configured remotes are both the guard on `remote` and what makes the
  // ref split exact — a name the repository does not have cannot reach argv,
  // so `--sort=…` and friends are rejected without a pattern to maintain.
  const names = await listRemoteNames(git, cwd);
  if (!names.ok) return names;
  if (remote !== undefined && !names.value.includes(remote)) {
    return err({
      kind: "repo",
      code: "invalid_remote",
      message: `Not a configured remote: ${remote}`
    });
  }
  const scoped = remote === undefined ? names.value : [remote];
  const longestFirst = [...scoped].sort((a, b) => b.length - a.length);
  const pattern = remote === undefined ? "refs/remotes" : `refs/remotes/${remote}`;
  const raw = await git(
    [
      "for-each-ref",
      "--sort=-committerdate",
      `--format=${REMOTE_BRANCH_FORMAT}`,
      pattern
    ],
    cwd
  );
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, ["for-each-ref"]);
  if (!checked.ok) return checked;

  const needle = query.trim().toLowerCase();
  const matches: RemoteBranchSummary[] = [];
  for (const line of checked.value.stdout.split("\n")) {
    if (line.trim() === "") continue;
    const fields = line.split("\t");
    const [fullName = "", shortName = "", head = "", lastCommitAt = ""] = fields;
    if (fullName === "" || shortName === "" || head === "") continue;
    const split = splitRemoteRef(fullName, longestFirst);
    if (split === null) continue;
    const name = split.name;
    // The remote's symbolic HEAD is a pointer, not a branch anyone can check
    // out. Only the ref directly at `<remote>/HEAD` is that pointer — a branch
    // genuinely named `feature/HEAD` is a branch, and stays listed.
    if (name === "HEAD") continue;
    // GitHub's merge-group branches are the queue's scratch space, not work.
    if (isMergeQueueBranchName(name)) continue;
    const subject = fields.slice(4).join("\t");
    const pr = remotePrs?.get(split.remote)?.get(name);
    if (
      needle !== "" &&
      !`${shortName} ${subject}`.toLowerCase().includes(needle) &&
      (pr === undefined || changeRequestMatch(pr, query) === null)
    ) {
      continue;
    }
    matches.push({
      name,
      qualifiedName: shortName,
      fullName,
      head,
      ...(lastCommitAt === "" ? {} : { lastCommitAt }),
      ...(subject === "" ? {} : { subject }),
      ...(pr === undefined ? {} : { pr })
    });
  }
  // The branch whose change request the query names outright leads; the
  // rest keep their newest-commit order.
  const number = changeRequestNumberQuery(query);
  if (number !== null) {
    const named = (row: RemoteBranchSummary): number =>
      row.pr?.number === number ? 0 : 1;
    matches.sort((left, right) => named(left) - named(right));
  }

  const start = Math.max(0, offset);
  const size = Math.min(Math.max(1, limit), REMOTE_BRANCH_PAGE_MAX);
  const rows = matches.slice(start, start + size);
  if (rows.length) {
    const watches = await readWatchMappings(git, cwd);
    for (const row of rows) row.watchSource = watches.tracking(row.fullName);
  }
  return ok({ rows, total: matches.length });
}

/**
 * Git translates its refusals, and the files a checkout would overwrite are
 * only listed inside one of them. Forcing C makes the headers below stable
 * tokens rather than a guess about the user's locale (the same reasoning as
 * `worktree-reclaim.ts`'s dry run). Paths are printed as raw bytes either way.
 */
const PARSEABLE_SWITCH = {
  env: { LC_ALL: "C", LANGUAGE: "C", LANG: "C" }
};

/** "error: Your local changes to the following files would be overwritten by
 *  checkout:" and its untracked twins ("…untracked working tree files would be
 *  overwritten / removed by checkout:"). Each is followed by one TAB-indented
 *  path per line. */
const WOULD_CLOBBER_HEADER = /would be (?:overwritten|removed) by \w+:\s*$/;

/**
 * The paths a refused checkout named, in Git's order, from every list in the
 * message — a switch can refuse over tracked and untracked files at once and
 * prints one list for each.
 */
export function parseSwitchOverwritePaths(stderr: string): string[] {
  const paths: string[] = [];
  let listing = false;
  for (const line of stderr.split(/\r?\n/)) {
    if (WOULD_CLOBBER_HEADER.test(line)) {
      listing = true;
      continue;
    }
    if (listing && line.startsWith("\t") && line.length > 1) {
      paths.push(line.slice(1));
      continue;
    }
    listing = false;
  }
  return [...new Set(paths)];
}

/**
 * Check out `branch` in this worktree. `git switch` DWIMs a bare remote name
 * (e.g. "main" when only origin/main exists) into a new tracking branch, so
 * callers pass the short local name even for remote-only branches.
 *
 * A plain switch brings modified and untracked files along when `branch` does
 * not touch them, and refuses — atomically, before touching anything — when
 * one would be overwritten. That refusal is `switch_would_overwrite`, carrying
 * the files Git named in `paths`, so the caller can ask what to do about
 * exactly those.
 */
/**
 * The tracking ref to name when `git switch <branch>` would have to create the
 * branch and cannot choose a remote: a fork cloned with `-b topic` beside its
 * upstream. `undefined` leaves the choice to Git, wherever it can make one.
 *
 * It follows Git's own rule, so it never overrides an answer Git has: only
 * remotes whose refspec maps the branch count, and `checkout.defaultRemote`
 * decides between them. `origin` wins what is left.
 */
export async function ambiguousBranchTrackingRef(
  git: GitExec,
  cwd: string,
  branch: string
): Promise<string | undefined> {
  const source = `refs/heads/${branch}`;
  const local = await git(["rev-parse", "--verify", "--quiet", source], cwd);
  if (!local.ok || local.value.exitCode === 0) return undefined;
  const config = await readScopedConfigurationResult(git, cwd);
  if (!config.ok || config.value === null) return undefined;
  const { values } = config.value;
  const mapped: Array<{ remote: string; ref: string }> = [];
  for (const [key, specs] of values) {
    const remote = /^remote\.(.+)\.fetch$/s.exec(key)?.[1];
    if (remote === undefined) continue;
    const ref = mappedTrackingRefs(source, specs.filter((spec) => spec !== null))[0];
    if (ref !== undefined) mapped.push({ remote, ref });
  }
  if (mapped.length < 2) return undefined;
  // One answer per input line, and no limit on how many remotes fit in argv.
  const found = await git(["cat-file", "--batch-check"], cwd, {
    input: `${mapped.map(({ ref }) => ref).join("\n")}\n`
  });
  if (!found.ok || found.value.exitCode !== 0) return undefined;
  const answers = found.value.stdout.split("\n");
  const copies = mapped.filter((_, index) => /^[0-9a-f]{40,64} /.test(answers[index] ?? ""));
  const preferred = values.get("checkout.defaultremote")?.at(-1);
  if (copies.length < 2 || copies.some(({ remote }) => remote === preferred)) return undefined;
  return (copies.find(({ remote }) => remote === "origin") ?? copies[0]!).ref;
}

export async function switchBranch(
  git: GitExec,
  cwd: string,
  branch: string,
  trackingRef?: string
): Promise<Result<void>> {
  let args: string[];
  if (trackingRef !== undefined) {
    if (!trackingRef.startsWith("refs/remotes/") || trackingRef.startsWith("-")) {
      return err({
        kind: "validation",
        code: "invalid_branch",
        message: "Use a remote-tracking ref under refs/remotes/."
      });
    }
    const valid = await git(["check-ref-format", trackingRef], cwd);
    if (!valid.ok) return valid;
    if (valid.value.exitCode !== 0) {
      return err({
        kind: "validation",
        code: "invalid_branch",
        message: `"${trackingRef}" is not a valid remote-tracking ref.`
      });
    }
    args = ["switch", "-c", branch, "--track", trackingRef];
  } else {
    args = ["switch", branch];
  }
  const raw = await git(args, cwd, PARSEABLE_SWITCH);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    const stderr = raw.value.stderr;
    const message = stderr.trim();
    const paths = parseSwitchOverwritePaths(stderr);
    const code = /already used by worktree|already checked out/i.test(message)
      ? "checked_out_elsewhere"
      : paths.length > 0 ||
          /overwritten by checkout|local changes|would be overwritten/i.test(message)
        ? "switch_would_overwrite"
        : "switch_failed";
    return err({
      kind: "repo",
      code,
      message: message !== "" ? message : "Could not switch branch",
      ...(code === "switch_would_overwrite" ? { paths } : {})
    });
  }
  return ok(undefined);
}

/**
 * The stash entry `sha` currently sits at, as a selector `git stash` accepts.
 *
 * A stash is a reflog: positions shift when anything else pushes or drops one,
 * and a terminal in the same checkout is outside `WorktreeOperationQueue`. So
 * every touch AFTER the entry is made resolves it by commit identity rather
 * than by position — the same rule the repository's agent guidance gives humans
 * and the one PwrGit's multi-stash work (#150) applies to every stash action.
 *
 * What this does NOT cover is the capture itself: the sha comes from
 * `rev-parse refs/stash` immediately after our own `stash push`, which is a
 * positional read of the top of the stack. A stash pushed from a terminal in
 * that sub-millisecond window would hand us their commit. Closing it properly
 * means `stash create` + `stash store`, which does not clean the worktree and
 * so trades this race for a riskier hand-rolled reset — not obviously a better
 * deal. Stated rather than papered over.
 *
 * `null` means the entry is gone. `"ambiguous"` means the same commit appears
 * more than once in the reflog — identical content under two occurrences, which
 * `apply` could serve but `pop` and `drop` cannot, because reflog occurrences
 * carry no immutable identity. Both are refusals, not guesses.
 */
async function stashSelectorFor(
  git: GitExec,
  cwd: string,
  sha: string
): Promise<Result<string | null | "ambiguous">> {
  const args = ["stash", "list", "--format=%H %gd"];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  const matches = checked.value.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${sha} `))
    .map((line) => line.slice(sha.length + 1).trim())
    .filter((selector) => selector !== "");
  if (matches.length === 0) return ok(null);
  if (matches.length > 1) return ok("ambiguous");
  return ok(matches[0] ?? null);
}

/** Paths the stash holds as UNTRACKED files, which is what `reset --hard` will
 *  not clean up after a conflicted reapply. `^3` is the untracked-files parent
 *  `stash push -u` writes; a stash made without untracked work has none. */
async function stashUntrackedPaths(
  git: GitExec,
  cwd: string,
  sha: string
): Promise<Result<string[]>> {
  const probe = await git(["rev-parse", "--verify", "--quiet", `${sha}^3`], cwd);
  if (!probe.ok) return probe;
  if (probe.value.exitCode !== 0) return ok([]);
  const args = ["ls-tree", "-r", "--name-only", "-z", `${sha}^3`];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  return ok(checked.value.stdout.split("\0").filter((path) => path !== ""));
}

/**
 * Reapply the stash at `sha` into the current checkout, staged/unstaged split
 * and all, and drop it.
 *
 * `--index` restores what was staged as staged. When git rejects that *before
 * touching the tree* — it refuses rather than guess how to stage a conflict —
 * a plain reapply is retried, which is the same two-step `pullFastForward`
 * uses. The retry is gated on the tree still being clean so a partial apply is
 * never layered over.
 */
async function reapplyStash(
  git: GitExec,
  cwd: string,
  sha: string
): Promise<Result<{ reapplied: boolean; detail: string }>> {
  const selector = await stashSelectorFor(git, cwd, sha);
  if (!selector.ok) return selector;
  if (selector.value === null) {
    return ok({ reapplied: false, detail: "The saved changes are no longer in the stash." });
  }
  if (selector.value === "ambiguous") {
    return ok({
      reapplied: false,
      detail:
        "The saved changes appear more than once in the stash, so PwrGit cannot tell which entry to restore."
    });
  }

  let pop = await git(["stash", "pop", "--index", selector.value], cwd);
  if (!pop.ok) return pop;
  if (pop.value.exitCode !== 0) {
    const statusArgs = ["status", "--porcelain"];
    const statusRaw = await git(statusArgs, cwd);
    if (!statusRaw.ok) return statusRaw;
    const status = requireExit0(statusRaw.value, statusArgs);
    if (!status.ok) return status;
    if (status.value.stdout.trim() === "") {
      // The selector may have shifted if --index dropped nothing; re-resolve.
      const again = await stashSelectorFor(git, cwd, sha);
      if (!again.ok) return again;
      if (typeof again.value === "string" && again.value !== "ambiguous") {
        pop = await git(["stash", "pop", again.value], cwd);
        if (!pop.ok) return pop;
      }
    }
  }
  if (pop.value.exitCode === 0) return ok({ reapplied: true, detail: "" });
  return ok({
    reapplied: false,
    detail: `${pop.value.stderr}\n${pop.value.stdout}`.trim()
  });
}

/** `git clean -fd` over an explicit, chunked pathset — never repository-wide.
 *  Files created concurrently by something else must survive a rollback. */
async function cleanPaths(
  git: GitExec,
  cwd: string,
  paths: readonly string[]
): Promise<Result<void>> {
  const prefix = ["--literal-pathspecs", "clean", "-fd", "--"];
  let args = [...prefix];
  let length = args.join(" ").length;
  const flush = async (): Promise<Result<void>> => {
    if (args.length === prefix.length) return ok(undefined);
    const raw = await git(args, cwd);
    args = [...prefix];
    length = args.join(" ").length;
    if (!raw.ok) return raw;
    const checked = requireExit0(raw.value, ["clean"]);
    return checked.ok ? ok(undefined) : checked;
  };
  for (const path of paths) {
    if (args.length > prefix.length && length + path.length + 1 > 24_000) {
      const flushed = await flush();
      if (!flushed.ok) return flushed;
    }
    args.push(path);
    length += path.length + 1;
  }
  return flush();
}

/** What the checkout was sitting on before a carrying switch, so a rollback has
 *  somewhere to put it back. A detached HEAD is named by its commit. */
async function currentCheckoutRef(
  git: GitExec,
  cwd: string
): Promise<Result<string>> {
  const symbolic = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd);
  if (!symbolic.ok) return symbolic;
  if (symbolic.value.exitCode === 0) {
    const name = symbolic.value.stdout.trim();
    if (name !== "") return ok(name);
  }
  const args = ["rev-parse", "--verify", "HEAD"];
  const raw = await git(args, cwd);
  if (!raw.ok) return raw;
  const checked = requireExit0(raw.value, args);
  if (!checked.ok) return checked;
  return ok(checked.value.stdout.trim());
}

/**
 * Check out `branch`, bringing the checkout's uncommitted work with it — and
 * putting everything back if that work cannot land there.
 *
 * A plain `git switch` carries non-conflicting changes and refuses outright the
 * moment one of them would be overwritten, which is where it leaves the user:
 * a wall of git text, still on the old branch, with nothing attempted. Saving
 * the work first and restoring it after lands in cases a plain switch refuses,
 * and turns the remaining failures into something reversible.
 *
 * The contract this owes its callers is exactly two outcomes. Either the work
 * is on `branch`, or the checkout is back where it started with the work
 * untouched — never a tree full of conflict markers on a branch the user did
 * not mean to be standing on. `carry_rollback_failed` is the one case that
 * breaks it, and it says so rather than pretending: the work is still in the
 * stash, and the message names it.
 */
export async function switchBranchCarryingChanges(
  git: GitExec,
  cwd: string,
  branch: string,
  trackingRef?: string
): Promise<Result<{ carried: boolean }>> {
  const origin = await currentCheckoutRef(git, cwd);
  if (!origin.ok) return origin;

  const stashArgs = [
    "stash",
    "push",
    "--include-untracked",
    "-m",
    `pwrgit: carrying changes to ${branch}`
  ];
  const stashRaw = await git(stashArgs, cwd);
  if (!stashRaw.ok) return stashRaw;
  const stash = requireExit0(stashRaw.value, stashArgs);
  if (!stash.ok) return stash;
  // The tree went clean between the caller's probe and this operation. There is
  // nothing to carry, and `carried: false` is what stops the UI claiming there
  // was.
  if (/no local changes to save/i.test(stash.value.stdout)) {
    const plain = await switchBranch(git, cwd, branch, trackingRef);
    return plain.ok ? ok({ carried: false }) : plain;
  }

  const shaArgs = ["rev-parse", "--verify", "refs/stash"];
  const shaRaw = await git(shaArgs, cwd);
  if (!shaRaw.ok) return shaRaw;
  const shaResult = requireExit0(shaRaw.value, shaArgs);
  if (!shaResult.ok) return shaResult;
  const sha = shaResult.value.stdout.trim();

  /** Put the work back where it came from, on the branch it came from. */
  const rollback = async (): Promise<string | null> => {
    const reset = await git(["reset", "--hard", "HEAD"], cwd);
    if (!reset.ok || reset.value.exitCode !== 0) {
      return "the destination could not be cleared";
    }
    // Only the rollback path needs this, and a conflicted reapply KEEPS the
    // entry, so `^3` is still resolvable here — reading it lazily saves two
    // process spawns on every successful carry.
    const untracked = await stashUntrackedPaths(git, cwd, sha);
    if (!untracked.ok) return "the saved changes could not be inspected";
    const cleaned = await cleanPaths(git, cwd, untracked.value);
    if (!cleaned.ok) return "the files it restored could not be cleaned up";
    // `checkout`, not `switch`: `origin` is a raw commit when the checkout was
    // detached, and `git switch` refuses one without `--detach` — it exits 128
    // with "a branch is expected, got commit". That turned every rollback from
    // a detached HEAD into a broken promise, stranding the work in the stash on
    // a branch the reader never chose. `checkout --force` takes both a branch
    // name and a commit.
    const back = await git(["checkout", "--force", origin.value], cwd);
    if (!back.ok || back.value.exitCode !== 0) {
      return `the checkout could not be moved back to ${origin.value}`;
    }
    if (trackingRef !== undefined) {
      await git(["branch", "-D", "--", branch], cwd);
    }
    const restored = await reapplyStash(git, cwd, sha);
    if (!restored.ok) return "the saved changes could not be restored";
    return restored.value.reapplied ? null : restored.value.detail;
  };

  const switched = await switchBranch(git, cwd, branch, trackingRef);
  if (!switched.ok) {
    // Nothing has moved except the stash, and we are still on `origin`, so the
    // repair is just the reapply — and the ORIGINAL refusal is what the caller
    // needs to see, including `checked_out_elsewhere`, which is not an error at
    // all upstream.
    const restored = await reapplyStash(git, cwd, sha);
    if (restored.ok && restored.value.reapplied) return switched;
    return err({
      kind: "repo",
      code: "carry_rollback_failed",
      message: `${switched.error.message}\n\nYour changes were saved to the stash first and could not be restored: ${
        restored.ok ? restored.value.detail : restored.error.message
      } They are kept in the stash as "pwrgit: carrying changes to ${branch}".`
    });
  }

  const reapplied = await reapplyStash(git, cwd, sha);
  if (reapplied.ok && reapplied.value.reapplied) return ok({ carried: true });

  const detail = reapplied.ok ? reapplied.value.detail : reapplied.error.message;
  const failure = await rollback();
  if (failure === null) {
    return err({
      kind: "repo",
      code: "carry_conflicts",
      message: `Your changes conflict with ${branch}, so they could not be brought over. You are still on ${origin.value} and your changes are untouched.`,
      ...(detail === "" ? {} : { cause: detail })
    });
  }
  return err({
    kind: "repo",
    code: "carry_rollback_failed",
    message: `Your changes could not be brought over to ${branch}, and PwrGit could not put the checkout back: ${failure}. Your work is kept in the stash as "pwrgit: carrying changes to ${branch}".`
  });
}

/** `refs/stash`'s commit, or null when the stack is empty. */
async function stashTip(
  git: GitExec,
  cwd: string
): Promise<Result<string | null>> {
  const raw = await git(["rev-parse", "--verify", "--quiet", "refs/stash"], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) return ok(null);
  const sha = raw.value.stdout.trim();
  return ok(sha === "" ? null : sha);
}

/**
 * Check out `branch`, leaving the checkout's uncommitted work behind on the
 * branch it was made on — stashed as `pwrgitLeftOnStashMessage(<that branch>)`,
 * which is what coming back to it looks for to offer the work back.
 *
 * Same promise as `switchBranchCarryingChanges`, from the other side: either
 * the checkout is on `branch` with the work in the stash, or it is where it
 * started with the work back in the tree. A switch that fails after the stash
 * reapplies it by commit identity, never a bare `stash pop`, and reports Git's
 * original refusal (`checked_out_elsewhere` is a navigation upstream, not a
 * failure). `leave_rollback_failed` is the one case that breaks the promise,
 * and it names the stash entry the work is in.
 */
export async function switchBranchLeavingChanges(
  git: GitExec,
  cwd: string,
  branch: string,
  trackingRef?: string
): Promise<Result<{ left: boolean }>> {
  // The branch being left, or a short commit for a detached checkout: there
  // is no branch to come back to then, but the entry still says where the
  // work came from.
  const here = await currentCheckoutRef(git, cwd);
  if (!here.ok) return here;
  const message = pwrgitLeftOnStashMessage(
    /^[0-9a-f]{40,64}$/.test(here.value) ? here.value.slice(0, 12) : here.value
  );

  // Compared before and after rather than reading Git's "No local changes to
  // save", which is translated.
  const before = await stashTip(git, cwd);
  if (!before.ok) return before;
  const stashArgs = ["stash", "push", "--include-untracked", "-m", message];
  const stashRaw = await git(stashArgs, cwd);
  if (!stashRaw.ok) return stashRaw;
  const stashed = requireExit0(stashRaw.value, stashArgs);
  if (!stashed.ok) return stashed;
  const after = await stashTip(git, cwd);
  if (!after.ok) return after;
  const sha = after.value;
  if (sha === null || sha === before.value) {
    // The tree went clean between the caller's probe and this operation.
    // `left: false` is what stops the UI claiming it stashed something.
    const plain = await switchBranch(git, cwd, branch, trackingRef);
    return plain.ok ? ok({ left: false }) : plain;
  }

  const switched = await switchBranch(git, cwd, branch, trackingRef);
  if (switched.ok) return ok({ left: true });

  // Nothing moved except the stash, and the checkout is still where it was, so
  // the repair is the reapply.
  const restored = await reapplyStash(git, cwd, sha);
  if (restored.ok && restored.value.reapplied) return switched;
  return err({
    kind: "repo",
    code: "leave_rollback_failed",
    message: `${switched.error.message}\n\nYour changes were saved to the stash first and could not be restored: ${
      restored.ok ? restored.value.detail : restored.error.message
    } They are kept in the stash as "${message}".`
  });
}

async function checkedDestinationBranch(
  git: GitExec,
  cwd: string,
  branch: string
): Promise<Result<void>> {
  const raw = await git(["check-ref-format", `refs/heads/${branch}`], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 0) return ok(undefined);
  return err({
    kind: "remote",
    code: "invalid_branch",
    message: `\"${branch}\" is not a valid remote branch name.`
  });
}

async function resolveCommit(
  git: GitExec,
  cwd: string,
  ref: string
): Promise<Result<string>> {
  if (
    !ref.startsWith("refs/heads/") &&
    !ref.startsWith("refs/remotes/")
  ) {
    return err({
      kind: "remote",
      code: "invalid_source",
      message: "The push source must be a local or fetched remote branch."
    });
  }
  const raw = await git(["rev-parse", "--verify", `${ref}^{commit}`], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 0) return ok(raw.value.stdout.trim());
  return err({
    kind: "remote",
    code: "source_missing",
    message: "The selected source branch no longer exists. Refresh and try again."
  });
}

async function remotePushUrl(
  git: GitExec,
  cwd: string,
  remote: string
): Promise<Result<string>> {
  const raw = await git(["remote", "get-url", "--push", remote], cwd);
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    return err({
      kind: "remote",
      code: "inspect_failed",
      message:
        raw.value.stderr.trim() || `Could not resolve the push URL for ${remote}.`
    });
  }
  const url = raw.value.stdout.trim();
  return url === ""
    ? err({
        kind: "remote",
        code: "inspect_failed",
        message: `Could not resolve the push URL for ${remote}.`
      })
    : ok(url);
}

async function remoteHead(
  git: GitExec,
  cwd: string,
  pushUrl: string,
  branch: string
): Promise<Result<string | undefined>> {
  const raw = await git(
    ["ls-remote", "--heads", pushUrl, `refs/heads/${branch}`],
    cwd
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    return err({
      kind: "remote",
      code: "inspect_failed",
      message: raw.value.stderr.trim() || "Could not inspect the push endpoint."
    });
  }
  const head = raw.value.stdout.trim().split(/\s+/)[0];
  return ok(head === "" || head === undefined ? undefined : head);
}

async function ensureCommitObject(
  git: GitExec,
  cwd: string,
  pushUrl: string,
  branch: string,
  head: string
): Promise<Result<void>> {
  const have = await git(["cat-file", "-e", `${head}^{commit}`], cwd);
  if (!have.ok) return have;
  if (have.value.exitCode === 0) return ok(undefined);
  const args = ["fetch", "--progress", pushUrl, `refs/heads/${branch}`];
  const fetched = await git(args, cwd);
  if (!fetched.ok) return fetched;
  const checked = withCollapsedProgress(requireExit0(fetched.value, args));
  return checked.ok ? ok(undefined) : checked;
}

async function pushRelation(
  git: GitExec,
  cwd: string,
  sourceHead: string,
  destinationHead: string | undefined
): Promise<Result<PushRefPlan["relation"]>> {
  if (destinationHead === undefined) return ok("create");
  if (sourceHead === destinationHead) return ok("equal");
  const canFastForward = await git(
    ["merge-base", "--is-ancestor", destinationHead, sourceHead],
    cwd
  );
  if (!canFastForward.ok) return canFastForward;
  if (canFastForward.value.exitCode === 0) return ok("fast_forward");
  const destinationAhead = await git(
    ["merge-base", "--is-ancestor", sourceHead, destinationHead],
    cwd
  );
  if (!destinationAhead.ok) return destinationAhead;
  return ok(
    destinationAhead.value.exitCode === 0 ? "destination_ahead" : "diverged"
  );
}

function sourceRemote(
  sourceRef: string,
  remoteNames: string[]
): string | undefined {
  return remoteNames
    .slice()
    .sort((a, b) => b.length - a.length)
    .find((name) => sourceRef.startsWith(`refs/remotes/${name}/`));
}

/**
 * A ref as the push review names it — "main", "origin/main".
 *
 * Exported because the status card wants the same short name the dialog shows:
 * an activity titled "Fetch · PwrGit · refs/heads/main" is the one
 * place a user would see the long form, and it would be the only one.
 */
export function pushRefLabel(ref: string): string {
  return ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\//, "");
}

/**
 * Refresh all endpoints involved in a proposed push and return an exact,
 * reviewable relationship snapshot for each destination.
 */
export async function planPushRefs(
  git: GitExec,
  cwd: string,
  sourceRef: string,
  destinations: { remote: string; branch: string }[]
): Promise<Result<PushRefPlan[]>> {
  if (destinations.length === 0) {
    return err({
      kind: "remote",
      code: "no_destination",
      message: "Choose at least one destination remote."
    });
  }
  const names = await listRemoteNames(git, cwd);
  if (!names.ok) return names;
  const known = new Set(names.value);
  for (const destination of destinations) {
    if (!known.has(destination.remote)) {
      return err({
        kind: "remote",
        code: "remote_missing",
        message: `Remote \"${destination.remote}\" no longer exists.`
      });
    }
    const valid = await checkedDestinationBranch(
      git,
      cwd,
      destination.branch
    );
    if (!valid.ok) return valid;
  }

  const refreshNames = new Set(destinations.map((d) => d.remote));
  const sourceRemoteName = sourceRemote(sourceRef, names.value);
  if (sourceRemoteName !== undefined) refreshNames.add(sourceRemoteName);
  for (const remote of refreshNames) {
    // `--progress`, like every other tracked network command: the activity
    // registry reads silence as evidence that a transfer is wedged, and a
    // fetch that was never obliged to emit would make that reading a lie.
    const fetched = await fetchNamedRemote(git, cwd, remote, true);
    if (!fetched.ok) return withCollapsedProgress(fetched);
  }

  const source = await resolveCommit(git, cwd, sourceRef);
  if (!source.ok) return source;
  const sourceLabel = pushRefLabel(sourceRef);
  const plans: PushRefPlan[] = [];
  const seen = new Set<string>();
  for (const destination of destinations) {
    const key = `${destination.remote}\0${destination.branch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pushUrl = await remotePushUrl(git, cwd, destination.remote);
    if (!pushUrl.ok) return pushUrl;
    const destinationHead = await remoteHead(
      git,
      cwd,
      pushUrl.value,
      destination.branch
    );
    if (!destinationHead.ok) return destinationHead;
    if (destinationHead.value !== undefined) {
      const have = await ensureCommitObject(
        git,
        cwd,
        pushUrl.value,
        destination.branch,
        destinationHead.value
      );
      if (!have.ok) return have;
    }
    const relation = await pushRelation(
      git,
      cwd,
      source.value,
      destinationHead.value
    );
    if (!relation.ok) return relation;
    plans.push({
      sourceRef,
      sourceLabel,
      sourceHead: source.value,
      destinationRemote: destination.remote,
      destinationBranch: destination.branch,
      ...(destinationHead.value === undefined
        ? {}
        : { destinationHead: destinationHead.value }),
      relation: relation.value
    });
  }
  return ok(plans);
}

/**
 * Git's own words as a terminal would have shown them.
 *
 * `--progress` is forced on every network command the push review runs, for
 * the activity registry's sake — silence during a transfer is the only thing
 * that tells a wedged one from a slow one. Git writes that meter with CR, so
 * the raw stderr carries every repaint of "Receiving objects" as ordinary
 * text, on ONE newline-delimited line. The review dialog shows
 * `message.split("\n")[0]`, so left alone the reason a fetch died is displaced
 * by a wall of its own progress. The last segment of each CR run is the state
 * that line settled on, and it is the only one worth reading.
 */
function collapseProgress(stderr: string): string {
  return stderr
    .split("\n")
    .map((line) => line.split("\r").filter((part) => part !== "").at(-1) ?? "")
    .join("\n")
    .trim();
}

/** The same error, with Git's CR-rewritten progress collapsed out of it. */
function withCollapsedProgress<T>(result: Result<T>): Result<T> {
  if (result.ok) return result;
  return err({ ...result.error, message: collapseProgress(result.error.message) });
}

/** Execute reviewed pushes with a lease and a fresh ancestry check per target. */
export async function pushPlannedRefs(
  git: GitExec,
  cwd: string,
  plans: PushRefPlan[]
): Promise<Result<PushRefResult[]>> {
  const results: PushRefResult[] = [];
  const refreshed = new Set<string>();
  for (const plan of plans) {
    const base = {
      destinationRemote: plan.destinationRemote,
      destinationBranch: plan.destinationBranch
    };
    // Failing to READ the ref and finding it MOVED are different answers, and
    // folding them together sends the wrong one. Cancel is the standing case:
    // stopping the push kills Git, `resolveCommit` fails for every remaining
    // destination, and each one used to report that the branch had changed
    // underneath the user — telling them to re-review something they
    // themselves stopped.
    const source = await resolveCommit(git, cwd, plan.sourceRef);
    if (!source.ok) {
      results.push({ ...base, outcome: "failed", message: source.error.message });
      continue;
    }
    if (source.value !== plan.sourceHead) {
      results.push({
        ...base,
        outcome: "failed",
        message: "The source branch changed after review. Refresh the plan."
      });
      continue;
    }
    const pushUrl = await remotePushUrl(git, cwd, plan.destinationRemote);
    if (!pushUrl.ok) {
      results.push({
        ...base,
        outcome: "failed",
        message: pushUrl.error.message
      });
      continue;
    }
    const actual = await remoteHead(
      git,
      cwd,
      pushUrl.value,
      plan.destinationBranch
    );
    if (!actual.ok) {
      results.push({ ...base, outcome: "failed", message: actual.error.message });
      continue;
    }
    if (actual.value !== plan.destinationHead) {
      results.push({
        ...base,
        outcome: "failed",
        message: "The destination changed after review. Refresh the plan."
      });
      continue;
    }
    if (actual.value !== undefined) {
      const have = await ensureCommitObject(
        git,
        cwd,
        pushUrl.value,
        plan.destinationBranch,
        actual.value
      );
      if (!have.ok) {
        results.push({ ...base, outcome: "failed", message: have.error.message });
        continue;
      }
    }
    const relation = await pushRelation(git, cwd, plan.sourceHead, actual.value);
    if (!relation.ok) {
      results.push({
        ...base,
        outcome: "failed",
        message: relation.error.message
      });
      continue;
    }
    if (relation.value === "equal") {
      results.push({ ...base, outcome: "up_to_date" });
      continue;
    }
    if (relation.value !== "create" && relation.value !== "fast_forward") {
      results.push({
        ...base,
        outcome: "failed",
        message:
          relation.value === "destination_ahead"
            ? "The destination contains commits missing from the source."
            : "The source and destination have diverged."
      });
      continue;
    }
    const expected = actual.value ?? "";
    const destinationRef = `refs/heads/${plan.destinationBranch}`;
    const raw = await git(
      [
        "push",
        "--progress",
        `--force-with-lease=${destinationRef}:${expected}`,
        pushUrl.value,
        `${plan.sourceHead}:${destinationRef}`
      ],
      cwd
    );
    if (!raw.ok || raw.value.exitCode !== 0) {
      results.push({
        ...base,
        outcome: "failed",
        message:
          raw.ok
            ? collapseProgress(raw.value.stderr) || "Push failed."
            : raw.error.message
      });
      continue;
    }
    results.push({ ...base, outcome: "pushed" });
    refreshed.add(plan.destinationRemote);
  }
  for (const remote of refreshed) {
    await fetchNamedRemote(git, cwd, remote, true);
  }
  return ok(results);
}

/**
 * Whether a failed push was refused because the account may not write there —
 * as opposed to any of the other reasons a push is refused.
 *
 * Both forges say it in two spellings, one per transport: GitHub's `Permission
 * to owner/repo denied to user` over SSH and a bare HTTP 403 over HTTPS,
 * GitLab's `You are not allowed to push code to this project` over both.
 *
 * A protected branch is deliberately excluded, and is the reason this is a
 * function rather than one alternation. It reads almost identically on GitLab
 * ("not allowed to push code to protected branches") and means the opposite
 * thing about access: the account can push, just not to that branch — and
 * answering it with an offer to fork would send someone who is already a
 * maintainer off to make a copy of their own repository.
 */
export function pushWasDenied(stderr: string): boolean {
  if (/protected branch/i.test(stderr)) return false;
  return /permission to .+ denied|not allowed to push code|returned error: 403|\b403 forbidden\b/i.test(
    stderr
  );
}

/**
 * The first line of a failed push's message: the reason, in a sentence.
 *
 * The renderer shows `message.split("\n")[0]` as the headline, and Git's own
 * first line is almost never the reason. For a rejected push it is
 * `To github.com:owner/repo.git` — the destination, which the user already
 * knew, standing in front of the one thing they did not. Measured in the real
 * app: the card read "Push failed — To /private/var/…/svc.git" while the
 * sentence that explained it sat collapsed in Git's output below.
 *
 * The one case with an unambiguous remedy gets it said plainly. Everything
 * else gets Git's first line that says WHY — a server's explicit error first,
 * wherever it sits, then the first line that is not a destination, a hint or
 * progress. Not "the first `fatal:` line": Git's `fatal:` is usually a wrapper
 * around the cause it printed just before it, so ranking it first headlined an
 * HTTPS denial as "unable to access … 403" instead of "Permission to … denied",
 * and an SSH key failure as "Could not read from remote repository".
 */
function pushFailureHeadline(code: string, stderr: string): string {
  if (code === "rejected" && /fetch first|non-fast-forward/i.test(stderr)) {
    return "The remote has newer commits. Pull, then push again.";
  }
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return (
    lines.find((line) => /^remote: (error|fatal)\b/i.test(line)) ??
    lines.find((line) => !PUSH_NOISE.test(line)) ??
    "Push failed."
  );
}

/** Lines of push stderr that say where or how far, never why. */
const PUSH_NOISE =
  /^(To |hint:|remote:$|(remote: )?(Enumerating|Counting|Delta compression|Compressing|Writing|Resolving|Total)\b)/;

const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Push one exact object to one remote branch, leased on the tip the caller
 * reviewed — the reset dialog bringing a fork's `origin/main` along to the
 * commit `main` was just reset to.
 *
 * The object, not the local branch: what was reviewed is what goes, even if
 * `main` has moved in the moment since. The lease is explicit rather than
 * Git's default, which trusts the remote-tracking ref — a background fetch
 * between review and push would otherwise quietly re-arm it against a tip
 * nobody looked at. Pushing to the remote by name also updates its
 * remote-tracking ref. A caller using a verified URL refreshes it explicitly.
 */
export async function pushBranchWithLease(
  git: GitExec,
  cwd: string,
  request: { remote: string; branch: string; head: string; expectedHead: string },
  verifiedUrl?: string
): Promise<Result<void>> {
  if (
    !FULL_OBJECT_ID.test(request.head) ||
    !FULL_OBJECT_ID.test(request.expectedHead)
  ) {
    return err({
      kind: "remote",
      code: "invalid_push_plan",
      message: "The push names a commit PwrGit did not resolve."
    });
  }
  if (verifiedUrl === undefined) {
    const remote = await checkedRemoteName(git, cwd, request.remote);
    if (!remote.ok) return remote;
  }
  const destination = `refs/heads/${request.branch}`;
  const format = await git(["check-ref-format", destination], cwd);
  if (!format.ok) return format;
  if (format.value.exitCode !== 0) {
    return err({
      kind: "remote",
      code: "invalid_push_plan",
      message: `Not a branch name: ${request.branch}`
    });
  }
  const raw = await git(
    [
      "push",
      "--progress",
      `--force-with-lease=${destination}:${request.expectedHead}`,
      "--",
      verifiedUrl ?? request.remote,
      `${request.head}:${destination}`
    ],
    cwd
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode === 0) return ok(undefined);
  const stderr = collapseProgress(raw.value.stderr);
  if (/\bstale info\b/i.test(stderr)) {
    return err({
      kind: "remote",
      code: "push_lease_stale",
      message: `${request.remote}/${request.branch} moved after the review, so the lease stopped the push.`,
      ...(stderr === "" ? {} : { detail: stderr })
    });
  }
  const code = pushWasDenied(stderr) ? "push_denied" : "push_failed";
  return err({
    kind: "remote",
    code,
    ...(stderr === ""
      ? { message: "Push failed." }
      : { message: pushFailureHeadline(code, stderr), detail: stderr })
  });
}

/**
 * Push the current branch to its upstream — or, with `publish`, create it on a
 * remote and track it from now on.
 *
 * `publish` exists because a bare `git push` on a branch with no upstream is a
 * dead end: Git refuses and prints the `--set-upstream` command for the user to
 * go and run in a terminal. It is that command — `-u <remote> HEAD`, the
 * branch under its own name, which is the only name a later plain push will
 * accept under Git's default `push.default=simple`.
 */
export async function pushRemote(
  git: GitExec,
  cwd: string,
  forceProgress = false,
  publish?: PushPublishTarget
): Promise<Result<void>> {
  if (publish !== undefined) {
    // Checked here rather than left to Git, whose "does not appear to be a git
    // repository" for a vanished remote reads as a network failure.
    const names = await listRemoteNames(git, cwd);
    if (!names.ok) return names;
    if (!names.value.includes(publish.remote)) {
      return err({
        kind: "remote",
        code: "remote_missing",
        message: `Remote "${publish.remote}" no longer exists.`
      });
    }
  }
  const raw = await git(
    [
      "push",
      ...(forceProgress ? ["--progress"] : []),
      ...(publish === undefined
        ? []
        : // `--` because a remote name is data: `git remote add -- -x` is
          // accepted, and without it Git reads that name as an option.
          ["--set-upstream", "--", publish.remote, "HEAD"])
    ],
    cwd
  );
  if (!raw.ok) return raw;
  if (raw.value.exitCode !== 0) {
    const stderr = collapseProgress(raw.value.stderr);
    // Before `rejected`: a denial carries no "rejected" line today, but the
    // two are asked in the order of how specific they are, not how likely.
    const code = pushWasDenied(stderr)
      ? "push_denied"
      : /non-fast-forward|rejected/i.test(stderr)
        ? "rejected"
        : /no upstream|has no upstream/i.test(stderr)
          ? "no_upstream"
          : "push_failed";
    return err({
      kind: "remote",
      code,
      // The reason as the message, Git's own words as the detail: the card's
      // headline and the fork prompt read the one, and the evidence block,
      // Copy and the log read the other — so neither quotes PwrGit's sentence
      // as something Git said.
      ...(stderr === ""
        ? { message: "Push failed." }
        : { message: pushFailureHeadline(code, stderr), detail: stderr })
    });
  }
  return ok(undefined);
}

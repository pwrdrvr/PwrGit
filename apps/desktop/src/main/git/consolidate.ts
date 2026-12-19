import { createHash } from "node:crypto";
import { cp, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  err,
  ok,
  parseForgeRemote,
  mirrorRefusal,
  type RemoteEndpoint,
  planBranchActions,
  remoteNameForHost,
  type BranchKinship,
  type CheckoutRelation,
  type ConsolidationBlocker,
  type ConsolidationPlan,
  type ConsolidationRemote,
  type ConsolidationResult,
  type ConsolidationWorktree,
  type ForgeHostMap,
  type PwrGitError,
  type Result
} from "@pwrgit/shared";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";
import { listRemoteEndpoints } from "./git-service";
import { readRootCommit } from "./repo-roots";

/**
 * Folding one checkout of a project into another (`consolidation.ts` in
 * @pwrgit/shared has the model and the branch rules).
 *
 * Order is the safety argument. Everything up to moving the worktrees only
 * ADDS to the kept checkout: remotes, branches under names that were free,
 * fast-forwards, stashes, tags that were missing. Worktrees move next, one at a
 * time, each checked before the next. The outgoing folder goes to the Trash
 * last, and only when every worktree arrived. A failure part-way leaves the
 * outgoing checkout whole on disk, minus the worktrees already moved.
 */

export type ConsolidationSide = { repoId: string; name: string; path: string; worktrees: number };

type Out = { code: number; stdout: string };

const NAMESPACE = "refs/pwrgit-consolidate";

/** Files in a worktree's Git folder that mean an operation is half done. */
const IN_PROGRESS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "sequencer"
];

async function run(git: GitExec, args: string[], cwd: string, input?: string): Promise<Result<Out>> {
  const raw = await git(args, cwd, {
    ...NO_OPTIONAL_LOCKS,
    ...(input === undefined ? {} : { input })
  });
  if (!raw.ok) return raw;
  return ok({ code: raw.value.exitCode, stdout: raw.value.stdout });
}

async function must(git: GitExec, args: string[], cwd: string, input?: string): Promise<Result<string>> {
  const out = await run(git, args, cwd, input);
  if (!out.ok) return out;
  if (out.value.code !== 0) {
    return err({
      kind: "git",
      code: "git_failed",
      message: `git ${args.slice(0, 3).join(" ")} failed in ${cwd}`
    });
  }
  return ok(out.value.stdout);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** `child` is `parent` or inside it. */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function commonDir(git: GitExec, path: string): Promise<Result<string>> {
  const out = await must(git, ["rev-parse", "--path-format=absolute", "--git-common-dir"], path);
  return out.ok ? ok(await canonical(out.value.trim())) : out;
}

async function hasCommit(git: GitExec, cwd: string, sha: string): Promise<boolean> {
  const out = await run(git, ["cat-file", "-e", `${sha}^{commit}`], cwd);
  return out.ok && out.value.code === 0;
}

async function isAncestor(git: GitExec, cwd: string, a: string, b: string): Promise<boolean> {
  const out = await run(git, ["merge-base", "--is-ancestor", a, b], cwd);
  return out.ok && out.value.code === 0;
}

async function count(git: GitExec, cwd: string, range: string): Promise<number | null> {
  const out = await run(git, ["rev-list", "--count", range], cwd);
  return out.ok && out.value.code === 0 ? Number.parseInt(out.value.stdout.trim(), 10) || 0 : null;
}

/** `name → sha` for every ref under `prefix`, short names stripped of it. */
async function refMap(git: GitExec, cwd: string, prefix: string): Promise<Result<Map<string, string>>> {
  const out = await must(git, ["for-each-ref", "--format=%(refname)%00%(objectname)", prefix], cwd);
  const map = new Map<string, string>();
  if (!out.ok) return out;
  for (const line of out.value.split("\n")) {
    const [ref, sha] = line.split("\0");
    if (ref === undefined || sha === undefined || !ref.startsWith(`${prefix}/`)) continue;
    map.set(ref.slice(prefix.length + 1), sha);
  }
  return ok(map);
}

/** The checkout's default branch and its tip: origin's HEAD when known, else
 *  `main` or `master`. Local tip first, then origin's. */
export async function defaultBranchTip(
  git: GitExec,
  cwd: string
): Promise<{ name: string; sha: string } | null> {
  const head = await run(git, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], cwd);
  const names = head.ok && head.value.code === 0 && head.value.stdout.trim().startsWith("origin/")
    ? [head.value.stdout.trim().slice("origin/".length)]
    : ["main", "master"];
  for (const name of names) {
    for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
      const out = await run(git, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
      if (out.ok && out.value.code === 0) return { name, sha: out.value.stdout.trim() };
    }
  }
  return null;
}

/**
 * How `kept`'s default branch relates to `other`'s, read in whichever
 * repository holds both tips, with commit counts when they can be had.
 */
export async function checkoutRelation(
  git: GitExec,
  kept: string,
  other: string,
  /** The stored roots already matched (the project card): skip the walk. */
  rootsMatched = false
): Promise<{ relation: CheckoutRelation; counts: { keptAhead: number; outgoingAhead: number } | null }> {
  if (!rootsMatched) {
    const [rootA, rootB] = await Promise.all([readRootCommit(git, kept), readRootCommit(git, other)]);
    if (rootA === undefined || rootB === undefined || rootA === "" || rootA !== rootB) {
      return { relation: "unrelated", counts: null };
    }
  }
  const [a, b] = await Promise.all([defaultBranchTip(git, kept), defaultBranchTip(git, other)]);
  if (a === null || b === null) return { relation: "diverged", counts: null };
  if (a.sha === b.sha) return { relation: "identical", counts: { keptAhead: 0, outgoingAhead: 0 } };
  const keptHasB = await hasCommit(git, kept, b.sha);
  if (keptHasB && (await isAncestor(git, kept, b.sha, a.sha))) {
    const ahead = await count(git, kept, `${b.sha}..${a.sha}`);
    return { relation: "contains", counts: ahead === null ? null : { keptAhead: ahead, outgoingAhead: 0 } };
  }
  const otherHasA = await hasCommit(git, other, a.sha);
  if (otherHasA && (await isAncestor(git, other, a.sha, b.sha))) {
    const ahead = await count(git, other, `${a.sha}..${b.sha}`);
    return { relation: "contained", counts: ahead === null ? null : { keptAhead: 0, outgoingAhead: ahead } };
  }
  const where = keptHasB ? kept : otherHasA ? other : null;
  if (where === null) return { relation: "diverged", counts: null };
  const [keptAhead, outgoingAhead] = await Promise.all([
    count(git, where, `${b.sha}..${a.sha}`),
    count(git, where, `${a.sha}..${b.sha}`)
  ]);
  return {
    relation: "diverged",
    counts: keptAhead === null || outgoingAhead === null ? null : { keptAhead, outgoingAhead }
  };
}

type ListedWorktree = { path: string; head: string; branch: string | null; prunable: boolean };

async function listWorktreeEntries(git: GitExec, cwd: string): Promise<Result<ListedWorktree[]>> {
  const out = await must(git, ["worktree", "list", "--porcelain"], cwd);
  if (!out.ok) return out;
  const entries: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const line of out.value.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), head: "", branch: null, prunable: false };
      entries.push(current);
    } else if (current !== null && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current !== null && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length);
    } else if (current !== null && line.startsWith("prunable")) {
      current.prunable = true;
    }
  }
  return entries.length ? ok(entries) : err(failure("Git returned no worktrees."));
}

async function inProgress(gitDir: string): Promise<boolean> {
  for (const name of IN_PROGRESS) if (await exists(join(gitDir, name))) return true;
  return false;
}

function sameUrl(a: string, b: string, hosts: ForgeHostMap): boolean {
  const pa = parseForgeRemote(a, hosts);
  const pb = parseForgeRemote(b, hosts);
  if (pa !== null && pb !== null) {
    return pa.hostname === pb.hostname && pa.nameWithOwner.toLowerCase() === pb.nameWithOwner.toLowerCase();
  }
  const bare = (url: string) => url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  return bare(a) === bare(b);
}

async function countFiles(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).length;
  } catch {
    return 0;
  }
}

async function localEmail(git: GitExec, cwd: string): Promise<string | null> {
  const out = await run(git, ["config", "--local", "--get", "user.email"], cwd);
  return out.ok && out.value.code === 0 ? out.value.stdout.trim() || null : null;
}

type PlanDetail = {
  stashes: Array<{ sha: string; message: string }>;
  endpoints: RemoteEndpoint[];
  plan: ConsolidationPlan;
  keptCommon: string;
  outgoingCommon: string;
  /** Tags the kept checkout lacks. */
  tags: string[];
  /** Outgoing linked worktrees that move: their Git folder. */
  adminDirs: Map<string, string>;
  /** Outgoing remote → its default branch, for a remote that gets added. */
  remoteHeads: Map<string, string>;
};

/** What folding `outgoing` into `kept` would do. Reads only. */
export async function planConsolidation(
  git: GitExec,
  kept: ConsolidationSide,
  outgoing: ConsolidationSide,
  hosts: ForgeHostMap = {},
  authorize?: ConsolidationDeps["authorize"]
): Promise<Result<PlanDetail>> {
  const blockers: ConsolidationBlocker[] = [];
  const [keptCommon, outgoingCommon] = await Promise.all([commonDir(git, kept.path), commonDir(git, outgoing.path)]);
  if (!keptCommon.ok) return keptCommon;
  if (!outgoingCommon.ok) return outgoingCommon;
  if (keptCommon.value === outgoingCommon.value) {
    return err({ kind: "validation", code: "same_repository", message: "These are the same repository." });
  }
  const [keptPath, outgoingPath] = await Promise.all([canonical(kept.path), canonical(outgoing.path)]);
  if (within(outgoingPath, keptPath) || within(keptPath, outgoingPath)) {
    blockers.push({
      code: "nested_checkout",
      message: "One checkout is inside the other, so the outgoing folder cannot go to the Trash on its own.",
      path: outgoing.path
    });
  }
  const bare = await must(git, ["rev-parse", "--is-bare-repository"], outgoing.path);
  if (!bare.ok) return bare;
  if (bare.value.trim() === "true") {
    blockers.push({ code: "bare", message: `${outgoing.path} is a bare repository.` });
  }

  const { relation, counts } = await checkoutRelation(git, kept.path, outgoing.path);
  if (relation === "unrelated") {
    blockers.push({ code: "unrelated", message: "These checkouts share no history." });
  }

  // ---- remotes
  const [keptRemotes, outRemotes] = await Promise.all([
    listRemoteEndpoints(git, kept.path),
    listRemoteEndpoints(git, outgoing.path)
  ]);
  if (!keptRemotes.ok) return keptRemotes;
  if (!outRemotes.ok) return outRemotes;
  const taken = new Set(keptRemotes.value.map((remote) => remote.name));
  const remotes: ConsolidationRemote[] = [];
  const remoteHeads = new Map<string, string>();
  // `origin` first, so it is the one to keep a short name when names clash.
  const ordered = [...outRemotes.value].sort((a, b) => Number(b.name === "origin") - Number(a.name === "origin"));
  for (const remote of ordered) {
    const match = keptRemotes.value.find((entry) => sameUrl(entry.fetchUrl, remote.fetchUrl, hosts));
    if (match !== undefined) {
      remotes.push({ name: remote.name, as: match.name, fetchUrl: remote.fetchUrl, kind: "exists" });
      continue;
    }
    const as = taken.has(remote.name) ? remoteNameForHost(remote.fetchUrl, taken, hosts) : remote.name;
    taken.add(as);
    remotes.push({
      name: remote.name, as, fetchUrl: remote.fetchUrl, kind: "add",
      pushUrls: remote.pushUrls ?? [remote.pushUrl]
    });
    const head = await run(git, ["symbolic-ref", "--quiet", `refs/remotes/${remote.name}/HEAD`], outgoing.path);
    const target = head.ok && head.value.code === 0 ? head.value.stdout.trim() : "";
    if (target.startsWith(`refs/remotes/${remote.name}/`)) {
      remoteHeads.set(remote.name, target.slice(`refs/remotes/${remote.name}/`.length));
    }
  }
  const outgoingOrigin = remotes.find((remote) => remote.name === "origin");
  const candidate = outRemotes.value.find(remote => remote.name === "origin");
  const mirrorCandidate = outgoingOrigin?.kind === "add" && candidate && outgoingOrigin.as !== "origin"
    && mirrorRefusal(outgoingOrigin.as, [...keptRemotes.value, { ...candidate, name: outgoingOrigin.as }], "origin", hosts) === null
    ? outgoingOrigin.as
    : undefined;
  const label = mirrorCandidate ?? basename(outgoing.path).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");

  // ---- worktrees
  const [keptTreesRead, outTreesRead] = await Promise.all([
    listWorktreeEntries(git, kept.path),
    listWorktreeEntries(git, outgoing.path)
  ]);
  if (!keptTreesRead.ok) return keptTreesRead;
  if (!outTreesRead.ok) return outTreesRead;
  const keptTrees = keptTreesRead.value;
  const outTrees = outTreesRead.value;
  // Git can know about linked worktrees that the index has not seen yet.
  // Check the live paths before touching any linked directory.
  await authorize?.([...keptTrees, ...outTrees].filter(tree => !tree.prunable).map(tree => tree.path), []);
  const outMain = outTrees[0];
  const moving = outTrees.slice(1).filter((entry) => !entry.prunable);
  const adminDirs = new Map<string, string>();
  for (const entry of moving) {
    const gitDir = await must(git, ["rev-parse", "--path-format=absolute", "--git-dir"], entry.path);
    if (!gitDir.ok) return gitDir;
    adminDirs.set(entry.path, gitDir.value.trim());
    if (within(outgoingPath, await canonical(entry.path))) {
      blockers.push({
        code: "nested_worktree",
        message: `${entry.path} lives inside the folder that would go to the Trash. Move it out first.`,
        path: entry.path
      });
    }
    if (await inProgress(gitDir.value.trim())) {
      blockers.push({
        code: "operation_in_progress",
        message: `A rebase, merge or other operation is in progress in ${entry.path}. Finish or abort it first.`,
        path: entry.path
      });
    }
    const unmerged = await must(git, ["ls-files", "--unmerged"], entry.path);
    if (!unmerged.ok) return unmerged;
    if (unmerged.value.trim() !== "") {
      blockers.push({
        code: "unmerged_index",
        message: `${entry.path} has unresolved conflicts.`,
        path: entry.path
      });
    }
  }

  // ---- the outgoing checkout itself
  if (outMain !== undefined) {
    if (outMain.branch === null && outMain.head !== "") {
      blockers.push({
        code: "detached_primary",
        message: "The outgoing checkout has a detached HEAD. Create and switch to a branch at this commit before consolidating.",
        path: outgoing.path
      });
    }
    if (await inProgress(outgoingCommon.value)) {
      blockers.push({
        code: "operation_in_progress",
        message: `A rebase, merge or other operation is in progress in ${outgoing.path}. Finish or abort it first.`,
        path: outgoing.path
      });
    }
    const status = await run(git, ["status", "--porcelain=v1", "--untracked-files=normal"], outgoing.path);
    if (!status.ok || status.value.code !== 0 || status.value.stdout.trim() !== "") {
      blockers.push({
        code: "dirty_checkout",
        message: `${outgoing.path} has uncommitted or untracked changes. Commit or stash them there first: stashes come along.`,
        path: outgoing.path
      });
    }
  }
  if (await exists(join(outgoingCommon.value, "modules")) || await exists(join(outgoing.path, ".gitmodules"))) {
    blockers.push({ code: "submodules", message: "Checkouts with submodules are not consolidated yet." });
  }
  const shallow = await must(git, ["rev-parse", "--is-shallow-repository"], outgoing.path);
  if (!shallow.ok) return shallow;
  if (shallow.value.trim() === "true") {
    blockers.push({ code: "shallow", message: `${outgoing.path} has only recent history. Fetch its full history first.` });
  }

  // ---- branches
  const [keptHeadsRead, outHeadsRead] = await Promise.all([
    refMap(git, kept.path, "refs/heads"),
    refMap(git, outgoing.path, "refs/heads")
  ]);
  if (!keptHeadsRead.ok) return keptHeadsRead;
  if (!outHeadsRead.ok) return outHeadsRead;
  const keptHeads = keptHeadsRead.value;
  const outHeads = outHeadsRead.value;
  const kin = new Map<string, BranchKinship>();
  for (const [name, sha] of outHeads) {
    const keptSha = keptHeads.get(name);
    if (keptSha === undefined || keptSha === sha) continue;
    if ((await hasCommit(git, kept.path, sha)) && (await isAncestor(git, kept.path, sha, keptSha))) {
      kin.set(name, "outgoing_in_kept");
    } else if ((await hasCommit(git, outgoing.path, keptSha)) && (await isAncestor(git, outgoing.path, keptSha, sha))) {
      kin.set(name, "kept_in_outgoing");
    } else {
      kin.set(name, "diverged");
    }
  }
  const branches = planBranchActions({
    outgoing: [...outHeads].map(([name, sha]) => ({ name, sha })),
    kept: keptHeads,
    kinship: (name) => kin.get(name) ?? "diverged",
    checkedOutInKept: new Set(keptTrees.flatMap((entry) => (entry.branch === null ? [] : [entry.branch]))),
    heldByMoving: new Set(moving.flatMap((entry) => (entry.branch === null ? [] : [entry.branch]))),
    label
  });
  const worktrees: ConsolidationWorktree[] = moving.map((entry) => {
    const action = entry.branch === null ? undefined : branches.find((item) => item.name === entry.branch);
    return {
      path: entry.path,
      id: basename(adminDirs.get(entry.path) ?? entry.path),
      branch: entry.branch,
      head: entry.head,
      ...(action?.kind === "rename" ? { renamedTo: action.to } : {})
    };
  });

  // ---- tags, stashes, LFS, identity
  const [keptTagsRead, outTagsRead] = await Promise.all([
    refMap(git, kept.path, "refs/tags"),
    refMap(git, outgoing.path, "refs/tags")
  ]);
  if (!keptTagsRead.ok) return keptTagsRead;
  if (!outTagsRead.ok) return outTagsRead;
  const keptTags = keptTagsRead.value;
  const outTags = outTagsRead.value;
  const tags = [...outTags.keys()].filter((name) => !keptTags.has(name));
  const stashList = await must(git, ["stash", "list", "--format=%H%x00%gs"], outgoing.path);
  if (!stashList.ok) return stashList;
  const stashes = stashList.value.split("\n").filter(Boolean).map(line => {
    const [sha, message] = line.split("\0");
    return { sha: sha!, message: message ?? "" };
  });
  const lfsObjects = await countFiles(join(outgoingCommon.value, "lfs", "objects"));
  const [keptEmail, outEmail] = await Promise.all([localEmail(git, kept.path), localEmail(git, outgoing.path)]);

  const body: Omit<ConsolidationPlan, "token"> = {
    kept,
    outgoing,
    relation,
    counts,
    remotes,
    branches,
    tags: tags.length,
    stashes: stashes.length,
    worktrees,
    lfsObjects,
    ...(keptEmail !== outEmail && outEmail !== null ? { identity: { kept: keptEmail, outgoing: outEmail } } : {}),
    ...(mirrorCandidate === undefined ? {} : { mirrorCandidate }),
    blockers
  };
  // Counts are enough for display. Replacements with the same count must
  // still invalidate a review before anything moves.
  const token = createHash("sha256").update(JSON.stringify([
    body, outMain?.head, outMain?.branch, keptRemotes.value, outRemotes.value, [...remoteHeads],
    tags.map(name => [name, outTags.get(name)]), stashes.map(stash => stash.sha)
  ])).digest("hex").slice(0, 32);
  return ok({
    stashes,
    endpoints: outRemotes.value,
    plan: { token, ...body },
    keptCommon: keptCommon.value,
    outgoingCommon: outgoingCommon.value,
    tags,
    adminDirs,
    remoteHeads
  });
}

export type ConsolidationDeps = {
  authorize?: ((paths: string[], urls: string[]) => Promise<void>) | undefined;
  trash: (path: string) => Promise<void>;
  /** Declare a mirror (`setMirrorRemote`); called only when asked. */
  setMirror?: (remote: string) => void;
  hosts?: ForgeHostMap;
};

function failure(message: string, cause?: PwrGitError): PwrGitError {
  return { kind: "git", code: "consolidation_failed", message: cause === undefined ? message : `${message} ${cause.message}` };
}

/** Move a folder, copying when the two sides are on different volumes. */
async function moveDir(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EXDEV") throw cause;
    await cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true, force: true });
  }
}

/**
 * Run the plan `token` names. Re-plans first: a checkout that changed since
 * the dialog read it is refused, not consolidated on stale facts.
 */
export async function consolidate(
  git: GitExec,
  kept: ConsolidationSide,
  outgoing: ConsolidationSide,
  token: string,
  options: { mirror: boolean },
  deps: ConsolidationDeps
): Promise<Result<ConsolidationResult>> {
  const planned = await planConsolidation(git, kept, outgoing, deps.hosts ?? {}, deps.authorize);
  if (!planned.ok) return planned;
  const { plan, keptCommon, outgoingCommon, tags, adminDirs, remoteHeads } = planned.value;
  if (plan.token !== token) {
    return err({
      kind: "validation",
      code: "consolidation_stale",
      message: "One of the checkouts changed since the plan was made. Review the new plan."
    });
  }
  if (plan.blockers.length > 0) {
    return err({ kind: "validation", code: "consolidation_blocked", message: plan.blockers[0]!.message });
  }

  // 1. Remotes.
  const added: string[] = [];
  const endpoints = planned.value.endpoints;
  if (deps.authorize) {
    if (options.mirror && !plan.mirrorCandidate) {
      return err({ kind: "validation", code: "mirror_unavailable", message: "No eligible mirror." });
    }
    const adding = new Set(plan.remotes.filter(r => r.kind === "add").map(r => r.name));
    await deps.authorize(plan.worktrees.map(w => w.path), endpoints.filter(r => adding.has(r.name))
      .flatMap(r => [r.fetchUrl, ...(r.pushUrls ?? [r.pushUrl])]));
  }
  for (const remote of plan.remotes.filter((entry) => entry.kind === "add")) {
    const addedRemote = await must(git, ["remote", "add", remote.as, remote.fetchUrl], kept.path);
    if (!addedRemote.ok) return err(failure(`Could not add remote ${remote.as}.`, addedRemote.error));
    added.push(remote.as);
    const endpoint = endpoints.find((entry) => entry.name === remote.name);
    const pushUrls = endpoint?.pushUrls ?? (endpoint === undefined ? [] : [endpoint.pushUrl]);
    if (pushUrls.some((url) => url !== remote.fetchUrl)) {
      for (const url of pushUrls) {
        const set = await must(git, ["remote", "set-url", "--add", "--push", remote.as, url], kept.path);
        if (!set.ok) return err(failure(`Could not set ${remote.as}'s push URL.`, set.error));
      }
    }
  }

  // 2. Name what only the outgoing repository holds, so one fetch carries it:
  //    each moving worktree's staged state (a tree; refs may name any object),
  //    a detached worktree's commit, and every stash.
  await clearNamespace(git, outgoing.path);
  await clearNamespace(git, kept.path);
  const outRefs: string[] = [];
  for (const worktree of plan.worktrees) {
    const tree = await must(git, ["write-tree"], worktree.path);
    if (!tree.ok) return err(failure(`Could not read the staged changes in ${worktree.path}.`, tree.error));
    outRefs.push(`update ${NAMESPACE}/index/${worktree.id} ${tree.value.trim()}`);
    if (worktree.branch === null && worktree.head !== "") {
      outRefs.push(`update ${NAMESPACE}/head/${worktree.id} ${worktree.head}`);
    }
  }
  const { stashes } = planned.value;
  stashes.forEach((stash, index) => outRefs.push(`update ${NAMESPACE}/stash/${index} ${stash.sha}`));
  if (outRefs.length > 0) {
    const wrote = await must(git, ["update-ref", "--stdin"], outgoing.path, `${outRefs.join("\n")}\n`);
    if (!wrote.ok) return err(failure("Could not mark the outgoing checkout's work for the move.", wrote.error));
  }

  try {
    // 3. One local fetch. Never forced, never prunes, no tags but the missing
    //    ones named one by one: nothing in the kept checkout is rewritten.
    const specs = [
      `refs/heads/*:${NAMESPACE}/heads/*`,
      `${NAMESPACE}/*:${NAMESPACE}/in/*`,
      ...plan.remotes
        .filter((remote) => remote.kind === "add")
        .flatMap((remote) => [
          `refs/remotes/${remote.name}/*:refs/remotes/${remote.as}/*`,
          `^refs/remotes/${remote.name}/HEAD`
        ])
    ];
    const fetchArgs = ["fetch", "--no-tags", "--no-prune", "--no-write-fetch-head", "--no-recurse-submodules", "--quiet", outgoing.path];
    const fetched = await must(git, [...fetchArgs, ...specs], kept.path);
    if (!fetched.ok) return err(failure("Could not copy the outgoing checkout's history.", fetched.error));
    for (let i = 0; i < tags.length; i += 200) {
      const chunk = tags.slice(i, i + 200).map((tag) => `refs/tags/${tag}:refs/tags/${tag}`);
      const tagFetch = await must(git, [...fetchArgs, ...chunk], kept.path);
      if (!tagFetch.ok) return err(failure("Could not copy tags.", tagFetch.error));
    }
    for (const [remote, branch] of remoteHeads) {
      const as = plan.remotes.find((entry) => entry.name === remote)?.as;
      if (as === undefined) continue;
      await run(git, ["symbolic-ref", `refs/remotes/${as}/HEAD`, `refs/remotes/${as}/${branch}`], kept.path);
    }

    // 4. Branches, in one transaction: create only where free, move only
    //    from the tip the plan read.
    const updates = plan.branches.flatMap((action) =>
      action.kind === "create"
        ? [`create refs/heads/${action.name} ${action.sha}`]
        : action.kind === "fast_forward"
          ? [`update refs/heads/${action.name} ${action.sha} ${action.from}`]
          : action.kind === "rename"
            ? [`create refs/heads/${action.to} ${action.sha}`]
            : []
    );
    if (updates.length > 0) {
      const moved = await must(git, ["update-ref", "--stdin"], kept.path, `start\n${updates.join("\n")}\nprepare\ncommit\n`);
      if (!moved.ok) return err(failure("Could not bring the branches over.", moved.error));
    }
    const remoteAs = new Map(plan.remotes.map((remote) => [remote.name, remote.as]));
    for (const action of plan.branches) {
      if (action.kind !== "create" && action.kind !== "rename") continue;
      const target = action.kind === "rename" ? action.to : action.name;
      const remote = await run(git, ["config", "--get", `branch.${action.name}.remote`], outgoing.path);
      const merge = await run(git, ["config", "--get", `branch.${action.name}.merge`], outgoing.path);
      const remoteName = remote.ok && remote.value.code === 0 ? remote.value.stdout.trim() : "";
      const mergeRef = merge.ok && merge.value.code === 0 ? merge.value.stdout.trim() : "";
      const mapped = remoteAs.get(remoteName);
      if (mapped === undefined || mergeRef === "") continue;
      await run(git, ["config", `branch.${target}.remote`, mapped], kept.path);
      await run(git, ["config", `branch.${target}.merge`, mergeRef], kept.path);
    }

    // 5. Stashes, oldest first, so the newest is stash@{0} here too.
    for (const stash of [...stashes].reverse()) {
      const stored = await must(git, ["stash", "store", "-m", stash.message, stash.sha], kept.path);
      if (!stored.ok) return err(failure("Could not bring a stash over.", stored.error));
    }

    // 6. Git LFS objects the kept checkout lacks.
    const lfs = join(outgoingCommon, "lfs", "objects");
    if (await exists(lfs)) {
      await cp(lfs, join(keptCommon, "lfs", "objects"), { recursive: true, force: false, errorOnExist: false });
    }

    // 7. Worktrees. Each one's Git folder moves under the kept repository;
    //    its files stay where they are.
    const worktreesDir = join(keptCommon, "worktrees");
    await mkdir(worktreesDir, { recursive: true });
    let movedTrees = 0;
    for (const worktree of plan.worktrees) {
      const from = adminDirs.get(worktree.path);
      if (from === undefined) continue;
      let id = worktree.id;
      for (let n = 2; await exists(join(worktreesDir, id)); n += 1) id = `${worktree.id}-${n}`;
      const to = join(worktreesDir, id);
      await moveDir(from, to);
      await writeFile(join(to, "commondir"), "../..\n");
      if (worktree.renamedTo !== undefined) {
        await writeFile(join(to, "HEAD"), `ref: refs/heads/${worktree.renamedTo}\n`);
      }
      await rewriteInPlace(join(worktree.path, ".git"), `gitdir: ${to.replaceAll("\\", "/")}\n`);
      await run(git, ["worktree", "repair", worktree.path], kept.path);
      const arrived = await commonDir(git, worktree.path);
      if (!arrived.ok || arrived.value !== keptCommon) {
        return err(failure(`${worktree.path} did not move cleanly; ${movedTrees} worktree(s) moved before it. The outgoing checkout was left in place.`));
      }
      movedTrees += 1;
    }

    // 8. The outgoing folder, to the Trash.
    let trashed = false;
    try {
      await deps.trash(outgoing.path);
      trashed = true;
    } catch {
      trashed = false;
    }

    let mirror: string | undefined;
    if (options.mirror && plan.mirrorCandidate !== undefined && added.includes(plan.mirrorCandidate)) {
      deps.setMirror?.(plan.mirrorCandidate);
      mirror = plan.mirrorCandidate;
    }
    return ok({
      keptRepoId: kept.repoId,
      addedRemotes: added,
      createdBranches: plan.branches.filter((action) => action.kind === "create").length,
      fastForwarded: plan.branches.filter((action) => action.kind === "fast_forward").length,
      renamed: plan.branches.flatMap((action) => (action.kind === "rename" ? [{ from: action.name, to: action.to }] : [])),
      stashes: stashes.length,
      worktrees: movedTrees,
      trashed,
      ...(mirror === undefined ? {} : { mirror })
    });
  } finally {
    await clearNamespace(git, kept.path);
    if (await exists(outgoing.path)) await clearNamespace(git, outgoing.path);
  }
}

/** Drop every ref under the consolidation namespace. */
async function clearNamespace(git: GitExec, cwd: string): Promise<void> {
  const refs = await run(git, ["for-each-ref", "--format=delete %(refname)", NAMESPACE], cwd);
  if (!refs.ok || refs.value.code !== 0 || refs.value.stdout.trim() === "") return;
  await run(git, ["update-ref", "--stdin"], cwd, refs.value.stdout);
}

/**
 * Overwrite a file that already exists without recreating it. Git for Windows
 * marks a linked worktree's `.git` file hidden, and Windows refuses to open a
 * hidden file with CREATE_ALWAYS (`writeFile`'s "w"), so that fails with EPERM.
 * "r+" opens the existing file, which a hidden attribute does not block.
 */
async function rewriteInPlace(path: string, content: string): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.truncate(0);
    await handle.write(content, 0, "utf8");
  } finally {
    await handle.close();
  }
}

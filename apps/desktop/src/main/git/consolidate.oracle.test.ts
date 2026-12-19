import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { consolidate, planConsolidation, type ConsolidationSide } from "./consolidate";
import type { GitExec } from "./dugite";
import { createSystemGit } from "./test-support/system-git";

// Rule (design/Project Card, Mirrors and Consolidation - UX Review.dc.html,
// turn 5): consolidating loses nothing and moves nothing it should not.
// The oracle reads both checkouts with plain Git before and after, and knows
// nothing of the plan:
// - every outgoing branch tip is a kept branch tip, or inside the kept branch
//   of the same name;
// - a kept branch only moves forward, and never one a kept worktree holds;
// - every moved worktree keeps its HEAD, staged changes and working files,
//   now belonging to the kept repository, and no branch is checked out twice;
// - every stash arrives, in order;
// - the outgoing folder leaves its place, and no scratch ref stays behind.

const systemGit = createSystemGit();
const roots: string[] = [];
let template = "";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function configure(repo: string): void {
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.test");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "gc.auto", "0");
  git(repo, "config", "commit.gpgsign", "false");
}

function commit(repo: string, file: string, text: string): string {
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-qm", `${file}: ${text.trim()}`);
  return git(repo, "rev-parse", "HEAD");
}

beforeAll(() => {
  template = realpathSync(mkdtempSync(join(tmpdir(), "pwrgit-consolidate-template-")));
  git(template, "init", "-q", "-b", "main");
  configure(template);
  commit(template, "a.txt", "one\n");
  commit(template, "a.txt", "two\n");
  commit(template, "a.txt", "three\n");
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
afterAll(() => rmSync(template, { recursive: true, force: true }));

type BranchMode = "new" | "same" | "behind" | "ahead" | "diverged";
type Scenario = {
  outgoingMain: "behind" | "same";
  branches: Array<{ name: string; mode: BranchMode }>;
  worktrees: Array<{ branch: string | null; staged: boolean; unstaged: boolean; untracked: boolean }>;
  keptHolds: string | null;
  stashes: number;
};

const NAMES = ["topic", "fix/ci", "spike"];

const scenario: fc.Arbitrary<Scenario> = fc.record({
  outgoingMain: fc.constantFrom("behind" as const, "same" as const),
  branches: fc.uniqueArray(
    fc.record({ name: fc.constantFrom(...NAMES), mode: fc.constantFrom<BranchMode>("new", "same", "behind", "ahead", "diverged") }),
    { selector: (branch) => branch.name, maxLength: 3 }
  ),
  // Worktrees mostly sit on the branches the scenario made, where the rules bite.
  worktrees: fc.array(
    fc.record({
      branch: fc.option(fc.constantFrom(...NAMES), { nil: null, freq: 4 }),
      staged: fc.boolean(),
      unstaged: fc.boolean(),
      untracked: fc.boolean()
    }),
    { maxLength: 2 }
  ),
  keptHolds: fc.option(fc.constantFrom(...NAMES), { nil: null }),
  stashes: fc.integer({ min: 0, max: 2 })
});

type Built = {
  kept: ConsolidationSide;
  outgoing: ConsolidationSide;
  trashDir: string;
  keptWorktreePaths: string[];
  outgoingWorktreePaths: string[];
};

function build(s: Scenario): Built {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pwrgit-consolidate-")));
  roots.push(root);
  const keptPath = join(root, "kept");
  const outPath = join(root, "outgoing");
  // autocrlf is set for the checkout itself: Git for Windows' system config
  // turns it on, so a clone would write CRLF files that the local
  // `core.autocrlf false` set afterwards reads as modified.
  execFileSync("git", ["-c", "core.autocrlf=false", "clone", "-q", template, keptPath]);
  execFileSync("git", ["-c", "core.autocrlf=false", "clone", "-q", template, outPath]);
  for (const repo of [keptPath, outPath]) configure(repo);
  git(keptPath, "remote", "set-url", "origin", "git@github.com:acme/project.git");
  git(outPath, "remote", "set-url", "origin", "git@gitlab.com:acme/project.git");
  // The kept checkout moves on; the outgoing one stays behind or keeps up.
  commit(keptPath, "a.txt", "four\n");
  if (s.outgoingMain === "same") {
    git(outPath, "fetch", "-q", keptPath, "main");
    git(outPath, "merge", "-q", "--ff-only", "FETCH_HEAD");
  }

  const base = git(keptPath, "rev-parse", "main~1");
  for (const branch of s.branches) {
    const file = `${branch.name.replace("/", "-")}.txt`;
    if (branch.mode !== "new") {
      git(keptPath, "branch", branch.name, base);
    }
    if (branch.mode === "new") {
      git(outPath, "branch", branch.name, "main");
    } else if (branch.mode === "same" || branch.mode === "behind") {
      if (branch.mode === "behind") {
        git(keptPath, "switch", "-q", branch.name);
        commit(keptPath, file, "kept ahead\n");
        git(keptPath, "switch", "-q", "main");
      }
      git(outPath, "branch", branch.name, base);
    } else {
      git(outPath, "switch", "-q", "-c", branch.name, base);
      commit(outPath, file, "outgoing work\n");
      git(outPath, "switch", "-q", "main");
      if (branch.mode === "diverged") {
        git(keptPath, "switch", "-q", branch.name);
        commit(keptPath, file, "kept work\n");
        git(keptPath, "switch", "-q", "main");
      }
    }
  }

  const keptWorktreePaths: string[] = [];
  if (s.keptHolds !== null) {
    const path = join(root, "kept-wt");
    if (git(keptPath, "branch", "--list", s.keptHolds) === "") git(keptPath, "branch", s.keptHolds, "main");
    git(keptPath, "worktree", "add", "-q", path, s.keptHolds);
    keptWorktreePaths.push(path);
  }

  const outgoingWorktreePaths: string[] = [];
  const used = new Set<string>(["main"]);
  s.worktrees.forEach((spec, index) => {
    const path = join(root, `out-wt-${index}`);
    if (spec.branch === null || used.has(spec.branch)) {
      git(outPath, "worktree", "add", "-q", "--detach", path, "main");
    } else {
      used.add(spec.branch);
      if (git(outPath, "branch", "--list", spec.branch) === "") git(outPath, "branch", spec.branch, "main");
      git(outPath, "worktree", "add", "-q", path, spec.branch);
    }
    configure(path);
    if (spec.staged) {
      writeFileSync(join(path, "staged.txt"), `staged ${index}\n`);
      git(path, "add", "staged.txt");
    }
    if (spec.unstaged) writeFileSync(join(path, "a.txt"), `edited ${index}\n`);
    if (spec.untracked) writeFileSync(join(path, "scratch.txt"), "untracked\n");
    outgoingWorktreePaths.push(path);
  });

  for (let i = 0; i < s.stashes; i += 1) {
    writeFileSync(join(outPath, "a.txt"), `stash ${i}\n`);
    git(outPath, "stash", "push", "-q", "-m", `stash ${i}`);
  }
  const trashDir = join(root, "trash");
  mkdirSync(trashDir);
  return {
    kept: { repoId: "kept", name: "project", path: keptPath, worktrees: 1 + keptWorktreePaths.length },
    outgoing: { repoId: "outgoing", name: "project", path: outPath, worktrees: 1 + outgoingWorktreePaths.length },
    trashDir,
    keptWorktreePaths,
    outgoingWorktreePaths
  };
}

function heads(repo: string): Map<string, string> {
  const out = git(repo, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads");
  return new Map(out.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
}

function ancestor(repo: string, a: string, b: string): boolean {
  try {
    git(repo, "merge-base", "--is-ancestor", a, b);
    return true;
  } catch {
    return false;
  }
}

function snapshot(path: string) {
  return {
    head: git(path, "rev-parse", "HEAD"),
    branch: git(path, "branch", "--show-current"),
    status: git(path, "status", "--porcelain=v1", "--untracked-files=all"),
    staged: git(path, "diff", "--cached"),
    unstaged: git(path, "diff")
  };
}

it("consolidation keeps every branch, stash and worktree, and moves no kept branch backwards", async () => {
  await fc.assert(fc.asyncProperty(scenario, async (s) => {
    const built = build(s);
    const { kept, outgoing } = built;
    const keptBefore = heads(kept.path);
    const outBefore = heads(outgoing.path);
    const keptHeld = new Set(built.keptWorktreePaths.map((path) => git(path, "branch", "--show-current")));
    const trees = new Map(built.outgoingWorktreePaths.map((path) => [path, snapshot(path)]));
    const stashes = git(outgoing.path, "stash", "list", "--format=%H").split("\n").filter(Boolean);

    const planned = await planConsolidation(systemGit, kept, outgoing);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.value.plan.blockers).toEqual([]);
    let n = 0;
    const result = await consolidate(systemGit, kept, outgoing, planned.value.plan.token, { mirror: false }, {
      trash: async (path) => {
        n += 1;
        renameSync(path, join(built.trashDir, `${n}`));
      }
    });
    expect(result.ok, result.ok ? "" : result.error.message).toBe(true);

    const keptAfter = heads(kept.path);
    // Nothing lost.
    const tips = new Set(keptAfter.values());
    for (const [name, sha] of outBefore) {
      const same = keptAfter.get(name);
      expect(tips.has(sha) || (same !== undefined && ancestor(kept.path, sha, same))).toBe(true);
    }
    // Kept branches only move forward, never under a kept worktree.
    for (const [name, sha] of keptBefore) {
      const now = keptAfter.get(name);
      expect(now).toBeDefined();
      if (now !== sha) {
        expect(ancestor(kept.path, sha, now!)).toBe(true);
        expect(keptHeld.has(name)).toBe(false);
      }
    }
    // Worktrees arrive whole.
    const common = realpathSync(git(kept.path, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const checkedOut: string[] = [];
    for (const [path, before] of trees) {
      expect(realpathSync(git(path, "rev-parse", "--path-format=absolute", "--git-common-dir"))).toBe(common);
      const after = snapshot(path);
      expect(after.head).toBe(before.head);
      expect(after.status).toBe(before.status);
      expect(after.staged).toBe(before.staged);
      expect(after.unstaged).toBe(before.unstaged);
      if (after.branch !== "") checkedOut.push(after.branch);
    }
    for (const path of built.keptWorktreePaths) checkedOut.push(git(path, "branch", "--show-current"));
    checkedOut.push(git(kept.path, "branch", "--show-current"));
    expect(new Set(checkedOut).size).toBe(checkedOut.length);
    git(kept.path, "worktree", "list");
    // Stashes, in order.
    const keptStashes = git(kept.path, "stash", "list", "--format=%H").split("\n").filter(Boolean);
    expect(keptStashes.slice(0, stashes.length)).toEqual(stashes);
    // The outgoing folder is gone, its remote is here, and nothing is left over.
    expect(existsSync(outgoing.path)).toBe(false);
    expect(git(kept.path, "remote", "get-url", "gitlab")).toBe("git@gitlab.com:acme/project.git");
    expect(git(kept.path, "rev-parse", "--verify", "refs/remotes/gitlab/main")).not.toBe("");
    expect(git(kept.path, "for-each-ref", "refs/pwrgit-consolidate")).toBe("");
  }), {
    numRuns: process.platform === "win32" ? 6 : 15,
    // The cases one rule each exists for, always run: a moving worktree on a
    // branch the kept checkout has moved past; the same branch checked out on
    // both sides; a kept branch a kept worktree holds, behind the outgoing one.
    examples: [
      [{ outgoingMain: "behind", branches: [{ name: "topic", mode: "behind" }], worktrees: [{ branch: "topic", staged: true, unstaged: true, untracked: true }], keptHolds: null, stashes: 1 }],
      [{ outgoingMain: "same", branches: [{ name: "topic", mode: "same" }], worktrees: [{ branch: "topic", staged: false, unstaged: true, untracked: false }], keptHolds: "topic", stashes: 0 }],
      [{ outgoingMain: "behind", branches: [{ name: "spike", mode: "ahead" }, { name: "fix/ci", mode: "diverged" }], worktrees: [{ branch: "fix/ci", staged: true, unstaged: false, untracked: false }, { branch: null, staged: true, unstaged: false, untracked: true }], keptHolds: "spike", stashes: 2 }]
    ]
  });
}, 240_000);

it("refuses a stale plan and a dirty outgoing checkout, and changes nothing", async () => {
  const built = build({ outgoingMain: "behind", branches: [], worktrees: [], keptHolds: null, stashes: 0 });
  const planned = await planConsolidation(systemGit, built.kept, built.outgoing);
  expect(planned.ok).toBe(true);
  if (!planned.ok) return;
  expect(planned.value.plan.relation).toBe("contains");
  expect(planned.value.plan.mirrorCandidate).toBe("gitlab");
  git(built.outgoing.path, "branch", "late", "main");
  const trash = async () => {
    throw new Error("must not trash");
  };
  const stale = await consolidate(systemGit, built.kept, built.outgoing, planned.value.plan.token, { mirror: false }, { trash });
  expect(stale.ok ? "ok" : stale.error.code).toBe("consolidation_stale");

  writeFileSync(join(built.outgoing.path, "a.txt"), "dirty\n");
  const dirty = await planConsolidation(systemGit, built.kept, built.outgoing);
  expect(dirty.ok && dirty.value.plan.blockers.map((b) => b.code)).toEqual(["dirty_checkout"]);
  const refused = await consolidate(systemGit, built.kept, built.outgoing, dirty.ok ? dirty.value.plan.token : "", { mirror: false }, { trash });
  expect(refused.ok ? "ok" : refused.error.code).toBe("consolidation_blocked");
  expect(git(built.kept.path, "remote")).toBe("origin");
  expect(existsSync(built.outgoing.path)).toBe(true);
});

it.each(["worktree list", "refs/heads", "refs/tags", "stash list", "--is-shallow-repository", "--is-bare-repository"])(
  "refuses an incomplete consolidation inventory when Git fails reading %s", async operation => {
    const { kept, outgoing } = build({ outgoingMain: "behind", branches: [], worktrees: [], keptHolds: null, stashes: 1 });
    const plan = await planConsolidation(systemGit, kept, outgoing);
    if (!plan.ok) throw new Error(plan.error.message);
    let failed = false;
    let trashed = false;
    const faultyGit: GitExec = async (args, cwd, options) => {
      const matches = operation.startsWith("refs/")
        ? args[0] === "for-each-ref" && args.includes(operation)
        : args.join(" ").includes(operation);
      if (cwd === outgoing.path && matches) {
        failed = true;
        return { ok: true, value: { exitCode: 128, stdout: "", stderr: "simulated read failure" } };
      }
      return systemGit(args, cwd, options);
    };
    const reviewed = await planConsolidation(faultyGit, kept, outgoing);
    const result = await consolidate(faultyGit, kept, outgoing, plan.value.plan.token,
      { mirror: false }, { trash: async () => { trashed = true; } });
    expect(failed).toBe(true);
    expect(reviewed.ok).toBe(false);
    expect(result.ok).toBe(false);
    expect(trashed).toBe(false);
    expect(git(kept.path, "remote")).toBe("origin");
  }
);

it.each(["tag", "stash"])("rejects replacing a %s between review and apply even when counts agree", async kind => {
  const { kept, outgoing } = build({ outgoingMain: "behind", branches: [], worktrees: [], keptHolds: null, stashes: 1 });
  git(outgoing.path, "tag", "reviewed");
  const plan = await planConsolidation(systemGit, kept, outgoing);
  if (!plan.ok) throw new Error(plan.error.message);
  if (kind === "tag") git(outgoing.path, "tag", "-f", "reviewed", "HEAD~1");
  else {
    git(outgoing.path, "stash", "drop");
    writeFileSync(join(outgoing.path, "a.txt"), "replacement\n");
    git(outgoing.path, "stash", "push", "-qm", "replacement");
  }
  let trashed = false;
  const result = await consolidate(systemGit, kept, outgoing, plan.value.plan.token, { mirror: false },
    { trash: async () => { trashed = true; } });
  expect(result.ok ? "applied" : result.error.code).toBe("consolidation_stale");
  expect(trashed).toBe(false);
  expect(git(kept.path, "remote")).toBe("origin");
});

it("never trashes the only copy of a detached primary commit", async () => {
  const { kept, outgoing } = build({ outgoingMain: "behind", branches: [], worktrees: [], keptHolds: null, stashes: 0 });
  const original = await planConsolidation(systemGit, kept, outgoing);
  if (!original.ok) throw new Error(original.error.message);
  git(outgoing.path, "switch", "--detach");
  const tip = commit(outgoing.path, "detached.txt", "only here");
  expect(git(outgoing.path, "branch", "--contains", tip, "--format=%(refname)")).not.toContain("refs/heads/");
  const detached = await planConsolidation(systemGit, kept, outgoing);
  if (!detached.ok) throw new Error(detached.error.message);
  expect(detached.value.plan.blockers).toMatchObject([{ code: "detached_primary" }]);
  const next = commit(outgoing.path, "detached.txt", "newer");
  const advanced = await planConsolidation(systemGit, kept, outgoing);
  if (!advanced.ok) throw new Error(advanced.error.message);
  expect(advanced.value.plan.token).not.toBe(detached.value.plan.token);
  for (const review of [original, detached, advanced]) {
    const result = await consolidate(systemGit, kept, outgoing, review.value.plan.token, { mirror: false },
      { trash: async () => { throw new Error("must not trash"); } });
    expect(result.ok ? "applied" : result.error.code).toBe(review === advanced ? "consolidation_blocked" : "consolidation_stale");
    expect(git(outgoing.path, "rev-parse", "HEAD")).toBe(next);
    expect(git(kept.path, "remote")).toBe("origin");
  }
});

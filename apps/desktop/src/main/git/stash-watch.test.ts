import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitProcessInvocation, type GitExec } from "./dugite";
import { createSystemGit } from "./test-support/system-git";
import { createStashAnnouncer, StashWatch } from "./stash-watch";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

const systemGit = createSystemGit();

function git(repo: string, args: string[]): string {
  const invocation = gitProcessInvocation(args, repo);
  return execFileSync("git", invocation.args, {
    cwd: invocation.processCwd, encoding: "utf8"
  }).trim();
}

describe("StashWatch (system git)", () => {
  let root: string;
  let repo: string;
  let linked: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pwrgit-stash-watch-"));
    repo = join(root, "repo");
    linked = join(root, "linked");
    mkdirSync(repo);
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.name", "PwrGit Test"]);
    git(repo, ["config", "user.email", "pwrgit@example.com"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repo, "tracked.txt"), "baseline\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "baseline"]);
    git(repo, ["worktree", "add", "-b", "other", linked]);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("sees a CLI-created stash made in another linked worktree", async () => {
    const watch = new StashWatch(systemGit);
    await expect(watch.hasChanged("repo-1", repo)).resolves.toBe(true);
    await expect(watch.hasChanged("repo-1", repo)).resolves.toBe(false);

    writeFileSync(join(linked, "tracked.txt"), "from linked worktree\n");
    git(linked, ["stash", "push", "-m", "CLI after launch"]);

    await expect(watch.hasChanged("repo-1", repo)).resolves.toBe(true);
    await expect(watch.hasChanged("repo-1", linked)).resolves.toBe(false);
  });

  it("announces the current Git stack when focus returns during an older read", async () => {
    let markSampled!: () => void;
    const sampled = new Promise<void>((resolve) => { markSampled = resolve; });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const reads: string[] = [];
    const readGit: GitExec = async (...args) => {
      const result = await systemGit(...args);
      reads.push(args[1]);
      if (reads.length === 2) {
        markSampled();
        await hold;
      }
      return result;
    };
    const watch = new StashWatch(readGit);
    await expect(watch.hasChanged("repo-1", repo)).resolves.toBe(true);

    const queue = new WorktreeOperationQueue();
    const runs: Promise<unknown>[] = [];
    const announcements: string[] = [];
    const errors: unknown[] = [];
    const refresh = createStashAnnouncer({
      watch,
      repoOf: (id) => ({ repoId: "repo-1", path: id === "main" ? repo : linked }),
      run: (repoId, operation) => {
        const run = queue.runRepository(repoId, operation);
        runs.push(run);
        return run;
      },
      announce: () => announcements.push(git(repo, ["stash", "list", "--format=%H"])),
      onError: (error) => errors.push(error)
    });

    refresh("main");
    await sampled;
    try {
      writeFileSync(join(linked, "late.txt"), "from linked worktree\n");
      git(linked, ["stash", "push", "--include-untracked", "-m", "CLI after launch"]);
      refresh("main");
      refresh("linked");
    } finally {
      release();
    }

    // Let the first read's promise handlers enqueue the follow-up, then let
    // the follow-up announce. Neither turn depends on how fast Git starts.
    await Promise.all(runs);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Promise.all(runs);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(announcements).toEqual([git(repo, ["rev-parse", "refs/stash"])]);
    expect(errors).toEqual([]);
    expect(reads).toEqual([repo, repo, linked]);
  });

  it("fingerprints the complete stack so a non-top drop is visible", async () => {
    writeFileSync(join(repo, "tracked.txt"), "older\n");
    git(repo, ["stash", "push", "-m", "older"]);
    writeFileSync(join(repo, "tracked.txt"), "newer\n");
    git(repo, ["stash", "push", "-m", "newer"]);
    const tip = git(repo, ["rev-parse", "refs/stash"]);
    const watch = new StashWatch(systemGit);
    await watch.hasChanged("repo-1", repo);

    git(linked, ["stash", "drop", "stash@{1}"]);

    expect(git(repo, ["rev-parse", "refs/stash"])).toBe(tip);
    await expect(watch.hasChanged("repo-1", repo)).resolves.toBe(true);
  });
});

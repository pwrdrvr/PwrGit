import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BulkSyncProgress, err, ok } from "@pwrgit/shared";
import { BULK_WORKTREE_CONCURRENCY, bulkSyncRepositories, type BulkSyncRepoInput } from "./bulk-sync";
import type { GitExec } from "./dugite";
import { createSystemGit } from "./test-support/system-git";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "Never",
  GIT_AUTHOR_NAME: "PwrGit Test",
  GIT_AUTHOR_EMAIL: "test@pwrgit.dev",
  GIT_COMMITTER_NAME: "PwrGit Test",
  GIT_COMMITTER_EMAIL: "test@pwrgit.dev"
};

const systemGit: GitExec = createSystemGit({ env: GIT_ENV });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8"
  }).trim();
}

function gitMayFail(cwd: string, ...args: string[]): number {
  return spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).status ?? 1;
}

type TrackedRepo = {
  input: BulkSyncRepoInput;
  remote: string;
  base: string;
};

let root: string;
let sequence = 0;

function trackedRepo(name: string): TrackedRepo {
  const id = `${name}-${sequence++}`;
  const remote = join(root, `${id}.git`);
  const path = join(root, id);
  git(root, "init", "--bare", "--initial-branch=main", remote);
  mkdirSync(path);
  git(path, "init", "-b", "main");
  git(path, "config", "core.autocrlf", "false");
  writeFileSync(join(path, "shared.txt"), "base\n");
  git(path, "add", "-A");
  git(path, "commit", "-m", "initial");
  git(path, "remote", "add", "origin", remote);
  git(path, "push", "-u", "origin", "main");
  const base = git(path, "rev-parse", "HEAD");
  return {
    remote,
    base,
    input: {
      id,
      name,
      path,
      worktrees: [{ id: `${id}-main`, branch: "main", path }]
    }
  };
}

function leaveMainBehind(repo: TrackedRepo, file = "upstream.txt"): string {
  writeFileSync(join(repo.input.path, file), "upstream\n");
  git(repo.input.path, "add", "-A");
  git(repo.input.path, "commit", "-m", `advance ${file}`);
  const upstream = git(repo.input.path, "rev-parse", "HEAD");
  git(repo.input.path, "push", "origin", "main");
  git(repo.input.path, "reset", "--hard", repo.base);
  git(
    repo.input.path,
    "update-ref",
    "refs/remotes/origin/main",
    repo.base
  );
  return upstream;
}

function peerAdvance(remote: string, branch: string, file: string): string {
  const peer = join(root, `peer-${sequence++}`);
  git(root, "clone", remote, peer);
  git(peer, "config", "core.autocrlf", "false");
  if (branch !== "main") git(peer, "switch", branch);
  writeFileSync(join(peer, file), `${branch}\n`);
  git(peer, "add", "-A");
  git(peer, "commit", "-m", `advance ${branch}`);
  const head = git(peer, "rev-parse", "HEAD");
  git(peer, "push", "origin", branch);
  return head;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-bulk-sync-")));
  sequence = 0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("bulk repository synchronization", () => {
  it("finishes a cancelled checkout stalled in a smudge filter before releasing its worktree", async () => {
    const repo = trackedRepo("cancel-smudge");
    writeFileSync(join(repo.input.path, ".gitattributes"), "z.filtered filter=pause\n");
    writeFileSync(join(repo.input.path, "z.filtered"), "base\n");
    git(repo.input.path, "add", "-A");
    git(repo.input.path, "commit", "-m", "add filtered file");
    git(repo.input.path, "push", "origin", "main");
    const before = git(repo.input.path, "rev-parse", "HEAD");
    writeFileSync(join(repo.input.path, "shared.txt"), "updated\n");
    writeFileSync(join(repo.input.path, "z.filtered"), "updated filtered\n");
    git(repo.input.path, "add", "-A");
    git(repo.input.path, "commit", "-m", "advance both files");
    git(repo.input.path, "push", "origin", "main");
    const target = git(repo.input.path, "rev-parse", "HEAD");
    git(repo.input.path, "reset", "--hard", before);

    const script = join(root, "pause-smudge.cjs");
    const releasePath = join(root, "release-smudge");
    writeFileSync(script, `
      const fs = require('node:fs');
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { input += chunk; });
      process.stdin.on('end', () => {
        process.stderr.write('PWRGIT_TEST_SMUDGE_PAUSED\\n');
        const timer = setInterval(() => {
          if (!fs.existsSync(process.argv[2])) return;
          clearInterval(timer);
          process.stdout.end(input);
        }, 10);
      });
    `);
    const quoted = (path: string): string => `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
    git(repo.input.path, "config", "filter.pause.smudge", `${quoted(process.execPath)} ${quoted(script)} ${quoted(releasePath)}`);
    git(repo.input.path, "config", "filter.pause.clean", `${quoted(process.execPath)} -e 'process.stdin.pipe(process.stdout)'`);
    git(repo.input.path, "config", "filter.pause.required", "true");

    let entered!: () => void;
    const paused = new Promise<void>((resolve) => { entered = resolve; });
    let stderr = "";
    const observed: GitExec = (args, cwd, options) => systemGit(args, cwd, args[0] !== "merge" ? options : {
      ...options,
      onStderr: (chunk) => {
        options?.onStderr?.(chunk);
        stderr += chunk;
        if (stderr.includes("PWRGIT_TEST_SMUDGE_PAUSED")) entered();
      }
    });
    const controller = new AbortController();
    const queue = new WorktreeOperationQueue();
    let lockHeld = false;
    let finished = false;
    const operation = bulkSyncRepositories(observed, [repo.input], {
      operationId: "cancel-smudge", mode: "soft-pull", signal: controller.signal,
      runWorktree: (id, operation) => queue.run(id, async () => {
        lockHeld = true;
        try { return await operation(); } finally { lockHeld = false; }
      })
    }).then((summary) => { finished = true; return summary; });
    try {
      await Promise.race([paused, operation.then((summary) => {
        throw new Error(`Bulk sync finished before reaching the paused checkout: ${JSON.stringify(summary.results)}`);
      })]);
      // Git is actually mid-checkout, with files changing before HEAD moves.
      expect(git(repo.input.path, "rev-parse", "HEAD")).toBe(before);
      expect(existsSync(join(repo.input.path, ".git", "index.lock"))).toBe(true);
      controller.abort();
      expect(lockHeld).toBe(true);
      expect(finished).toBe(false);
      writeFileSync(releasePath, "continue\n");
      const summary = await operation;
      // Git is the oracle: HEAD, index and working tree must agree, and the
      // lock must be gone before another worktree operation is permitted.
      expect(git(repo.input.path, "rev-parse", "HEAD")).toBe(target);
      expect(git(repo.input.path, "status", "--porcelain")).toBe("");
      expect(readFileSync(join(repo.input.path, "shared.txt"), "utf8")).toBe("updated\n");
      expect(readFileSync(join(repo.input.path, "z.filtered"), "utf8")).toBe("updated filtered\n");
      expect(existsSync(join(repo.input.path, ".git", "index.lock"))).toBe(false);
      expect(summary.results[0]?.worktrees[0]?.outcome).toBe("updated");
      expect(summary.counts.worktrees.failed).toBe(0);
      expect(lockHeld).toBe(false);
    } finally {
      writeFileSync(releasePath, "continue\n");
      await operation;
    }
  });

  it("fetches a shared repository once and fast-forwards each safe worktree", async () => {
    const repo = trackedRepo("shared-worktrees");
    git(repo.input.path, "branch", "release");
    git(repo.input.path, "push", "-u", "origin", "release");
    const releasePath = join(root, "release-worktree");
    git(repo.input.path, "worktree", "add", releasePath, "release");
    repo.input.worktrees.push({
      id: `${repo.input.id}-release`,
      branch: "release",
      path: releasePath
    });

    const mainHead = peerAdvance(repo.remote, "main", "main-upstream.txt");
    const releaseHead = peerAdvance(
      repo.remote,
      "release",
      "release-upstream.txt"
    );
    git(repo.input.path, "update-ref", "refs/remotes/origin/main", repo.base);
    git(repo.input.path, "update-ref", "refs/remotes/origin/release", repo.base);

    const progress: BulkSyncProgress[] = [];
    let fetches = 0;
    let fetchArgs: string[] | undefined;
    const countedGit: GitExec = (args, cwd, options) => {
      if (args[0] === "fetch") {
        fetches += 1;
        fetchArgs = args;
      }
      return systemGit(args, cwd, options);
    };
    const summary = await bulkSyncRepositories(countedGit, [repo.input], {
      operationId: "shared-success",
      mode: "soft-pull",
      onProgress: (event) => progress.push(event)
    });

    const firstResult = progress.findIndex((event) => event.worktreeResult !== undefined);
    expect(firstResult).toBeGreaterThan(0);
    expect(progress.slice(0, firstResult).some((event) => event.phase === "repo_completed")).toBe(false);
    expect(progress.slice(0, firstResult).find((event) => event.remoteResult)?.remoteResult).toEqual({
      remote: "origin", outcome: "fetched"
    });
    expect(progress.filter((event) => event.worktreeResult)).toHaveLength(2);
    expect(progress.map((event) => event.detail)).toContain("main: Fast-forwarding…");
    expect(fetches).toBe(1);
    expect(fetchArgs).toEqual([
      "fetch", "--atomic", "--no-prune", "--no-prune-tags",
      "--no-write-fetch-head", "--no-tags", "--refmap=", "--stdin", "--progress", "origin"
    ]);
    expect(summary.counts.worktrees.updated).toBe(2);
    expect(summary.results[0]?.outcome).toBe("success");
    expect(git(repo.input.path, "rev-parse", "HEAD")).toBe(mainHead);
    expect(git(releasePath, "rev-parse", "HEAD")).toBe(releaseHead);
  });

  it(
    "skips dirty, conflicted, detached, untracked, diverged, and in-progress worktrees without moving them",
    async () => {
      const dirty = trackedRepo("dirty");
      leaveMainBehind(dirty);
      writeFileSync(join(dirty.input.path, "local.txt"), "do not touch\n");

      const detached = trackedRepo("detached");
      leaveMainBehind(detached);
      git(detached.input.path, "switch", "--detach", detached.base);

      const noUpstream = trackedRepo("no-upstream");
      git(noUpstream.input.path, "branch", "--unset-upstream");

      const diverged = trackedRepo("diverged");
      leaveMainBehind(diverged);
      writeFileSync(join(diverged.input.path, "local-only.txt"), "local\n");
      git(diverged.input.path, "add", "-A");
      git(diverged.input.path, "commit", "-m", "local-only");

      const ahead = trackedRepo("ahead");
      writeFileSync(join(ahead.input.path, "local-ahead.txt"), "local\n");
      git(ahead.input.path, "add", "-A");
      git(ahead.input.path, "commit", "-m", "local ahead");

      const conflicted = trackedRepo("conflicted");
      git(conflicted.input.path, "switch", "-c", "other");
      writeFileSync(join(conflicted.input.path, "shared.txt"), "theirs\n");
      git(conflicted.input.path, "add", "-A");
      git(conflicted.input.path, "commit", "-m", "theirs");
      const conflictingCommit = git(conflicted.input.path, "rev-parse", "HEAD");
      git(conflicted.input.path, "switch", "main");
      writeFileSync(join(conflicted.input.path, "shared.txt"), "ours\n");
      git(conflicted.input.path, "commit", "-am", "ours");
      expect(gitMayFail(conflicted.input.path, "cherry-pick", conflictingCommit)).not.toBe(0);

      const inProgress = trackedRepo("in-progress");
      git(inProgress.input.path, "switch", "-c", "side");
      writeFileSync(join(inProgress.input.path, "side.txt"), "side\n");
      git(inProgress.input.path, "add", "-A");
      git(inProgress.input.path, "commit", "-m", "side");
      git(inProgress.input.path, "switch", "main");
      git(inProgress.input.path, "merge", "--no-commit", "--no-ff", "side");

      const inputs = [
        dirty.input,
        detached.input,
        noUpstream.input,
        diverged.input,
        ahead.input,
        conflicted.input,
        inProgress.input
      ];
      const beforeHeads = new Map(
        inputs.map((input) => [
          input.id,
          git(input.path, "rev-parse", "HEAD")
        ])
      );
      const beforeDirtyStatus = git(dirty.input.path, "status", "--porcelain");

      const summary = await bulkSyncRepositories(systemGit, inputs, {
        operationId: "safety-skips",
        mode: "soft-pull",
        concurrency: 3
      });
      const reason = (name: string) =>
        summary.results
          .find((result) => result.name === name)
          ?.worktrees[0]?.reason;

      expect(reason("dirty")).toBe("dirty");
      expect(reason("detached")).toBe("detached_head");
      expect(reason("no-upstream")).toBe("no_upstream");
      expect(reason("diverged")).toBe("diverged");
      expect(reason("ahead")).toBe("ahead");
      expect(reason("conflicted")).toBe("conflicts");
      expect(reason("in-progress")).toBe("in_progress");
      for (const input of inputs) {
        expect(git(input.path, "rev-parse", "HEAD")).toBe(beforeHeads.get(input.id));
      }
      expect(git(dirty.input.path, "status", "--porcelain")).toBe(
        beforeDirtyStatus
      );
      expect(git(inProgress.input.path, "rev-parse", "--verify", "MERGE_HEAD"))
        .not.toBe("");
    },
    60_000
  );

  it("reports a dirty worktree with nothing to pull as up to date, not skipped", async () => {
    const current = trackedRepo("dirty-current");
    writeFileSync(join(current.input.path, "scratch.txt"), "work in progress\n");
    const before = git(current.input.path, "status", "--porcelain");

    const summary = await bulkSyncRepositories(systemGit, [current.input], {
      operationId: "dirty-current",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.worktrees[0]?.outcome).toBe("up_to_date");
    expect(summary.results[0]?.outcome).toBe("success");
    expect(git(current.input.path, "status", "--porcelain")).toBe(before);
  });

  it("does not hold a repository back for worktrees with nothing to pull", async () => {
    // Main is current; the others are the shapes agent worktrees leave:
    // detached, no upstream, an upstream deleted on the remote, and ahead.
    const repo = trackedRepo("agent-worktrees");
    const add = (name: string, ...args: string[]) => {
      const path = join(root, `${repo.input.id}-${name}`);
      git(repo.input.path, "worktree", "add", ...args, path);
      repo.input.worktrees.push({ id: `${repo.input.id}-${name}`, branch: name, path });
      return path;
    };
    add("detached", "--detach");
    add("local", "-b", "local");
    const gone = add("gone", "-b", "gone");
    git(gone, "push", "-u", "origin", "gone");
    git(repo.input.path, "push", "origin", "--delete", "gone");
    const ahead = add("ahead", "-b", "ahead");
    git(ahead, "push", "-u", "origin", "ahead");
    writeFileSync(join(ahead, "ahead.txt"), "local\n");
    git(ahead, "add", "-A");
    git(ahead, "commit", "-m", "ahead");

    const summary = await bulkSyncRepositories(systemGit, [repo.input], {
      operationId: "agent-worktrees",
      mode: "soft-pull"
    });

    const result = summary.results[0]!;
    expect(result.worktrees.map((worktree) => worktree.reason)).toEqual([
      undefined,
      "detached_head",
      "no_upstream",
      "no_upstream",
      "ahead"
    ]);
    expect(result.outcome).toBe("success");
    expect(summary.counts.worktrees).toMatchObject({ nothingToPull: 4, skipped: 0 });
  });

  it("keeps a failed fetch failed when the other worktrees have nothing to pull", async () => {
    const repo = trackedRepo("fetch-fails");
    const detached = join(root, `${repo.input.id}-detached`);
    git(repo.input.path, "worktree", "add", "--detach", detached);
    repo.input.worktrees.push({ id: `${repo.input.id}-detached`, branch: "", path: detached });
    rmSync(repo.remote, { recursive: true, force: true });

    const summary = await bulkSyncRepositories(systemGit, [repo.input], {
      operationId: "fetch-fails",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.outcome).toBe("failed");
  });

  it("skips a worktree with a bisect in progress", async () => {
    const repo = trackedRepo("bisecting");
    leaveMainBehind(repo);
    git(repo.input.path, "bisect", "start");

    const summary = await bulkSyncRepositories(systemGit, [repo.input], {
      operationId: "bisecting",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.worktrees[0]?.reason).toBe("in_progress");
    expect(git(repo.input.path, "rev-parse", "HEAD")).toBe(repo.base);
  });

  it("calls a repository with only detached worktrees a success, not skipped", async () => {
    const repo = trackedRepo("all-detached");
    git(repo.input.path, "switch", "--detach");

    const summary = await bulkSyncRepositories(systemGit, [repo.input], {
      operationId: "all-detached",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.worktrees[0]?.reason).toBe("detached_head");
    expect(summary.results[0]?.outcome).toBe("success");
  });

  it("ignores AUTO_MERGE and REBASE_HEAD left behind by a finished merge or rebase", async () => {
    const repo = trackedRepo("leftovers");
    const upstream = leaveMainBehind(repo);
    const gitDir = join(repo.input.path, ".git");
    writeFileSync(join(gitDir, "AUTO_MERGE"), `${repo.base}\n`);
    writeFileSync(join(gitDir, "REBASE_HEAD"), `${repo.base}\n`);

    const summary = await bulkSyncRepositories(systemGit, [repo.input], {
      operationId: "leftovers",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.worktrees[0]?.outcome).toBe("updated");
    expect(git(repo.input.path, "rev-parse", "HEAD")).toBe(upstream);
  });

  it("still skips a worktree mid-rebase", async () => {
    const repo = trackedRepo("mid-rebase");
    leaveMainBehind(repo);
    git(repo.input.path, "switch", "-c", "topic");
    writeFileSync(join(repo.input.path, "shared.txt"), "topic\n");
    git(repo.input.path, "commit", "-am", "topic");
    git(repo.input.path, "switch", "main");
    writeFileSync(join(repo.input.path, "shared.txt"), "main\n");
    git(repo.input.path, "commit", "-am", "main");
    git(repo.input.path, "switch", "topic");
    expect(gitMayFail(repo.input.path, "rebase", "main")).not.toBe(0);
    // Stage the resolution so only the rebase directory marks the operation.
    writeFileSync(join(repo.input.path, "shared.txt"), "resolved\n");
    git(repo.input.path, "add", "shared.txt");
    repo.input.worktrees[0]!.branch = "topic";

    const summary = await bulkSyncRepositories(systemGit, [repo.input], {
      operationId: "mid-rebase",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.worktrees[0]?.reason).toBe("in_progress");
  });

  it("does not confuse branches or tags named like operation pseudo-refs with active operations", async () => {
    const branchNamedLikeRef = trackedRepo("pseudo-branch");
    const branchUpstream = leaveMainBehind(branchNamedLikeRef);
    git(branchNamedLikeRef.input.path, "branch", "MERGE_HEAD");

    const tagNamedLikeRef = trackedRepo("pseudo-tag");
    const tagUpstream = leaveMainBehind(tagNamedLikeRef);
    git(tagNamedLikeRef.input.path, "tag", "REBASE_HEAD");

    const summary = await bulkSyncRepositories(
      systemGit,
      [branchNamedLikeRef.input, tagNamedLikeRef.input],
      { operationId: "pseudo-ref-names", mode: "soft-pull" }
    );

    expect(summary.results.map((result) => result.worktrees[0]?.outcome)).toEqual([
      "updated",
      "updated"
    ]);
    expect(git(branchNamedLikeRef.input.path, "rev-parse", "HEAD")).toBe(
      branchUpstream
    );
    expect(git(tagNamedLikeRef.input.path, "rev-parse", "HEAD")).toBe(
      tagUpstream
    );
  });

  it("refuses a fast-forward that would overwrite an ignored local file", async () => {
    const repo = trackedRepo("ignored-collision");
    writeFileSync(join(repo.input.path, ".gitignore"), "ignored-local.txt\n");
    git(repo.input.path, "add", ".gitignore");
    git(repo.input.path, "commit", "-m", "ignore generated file");
    git(repo.input.path, "push", "origin", "main");
    repo.base = git(repo.input.path, "rev-parse", "HEAD");

    writeFileSync(join(repo.input.path, "ignored-local.txt"), "upstream\n");
    git(repo.input.path, "add", "-f", "ignored-local.txt");
    git(repo.input.path, "commit", "-m", "add generated file upstream");
    git(repo.input.path, "push", "origin", "main");
    git(repo.input.path, "reset", "--hard", repo.base);
    git(
      repo.input.path,
      "update-ref",
      "refs/remotes/origin/main",
      repo.base
    );
    writeFileSync(join(repo.input.path, "ignored-local.txt"), "local work\n");
    expect(
      git(
        repo.input.path,
        "status",
        "--porcelain=v2",
        "--untracked-files=all"
      )
    ).toBe("");

    const summary = await bulkSyncRepositories(systemGit, [repo.input], {
      operationId: "ignored-collision",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.worktrees[0]).toMatchObject({
      outcome: "failed",
      reason: "merge_failed",
      beforeHead: repo.base
    });
    expect(git(repo.input.path, "rev-parse", "HEAD")).toBe(repo.base);
    expect(readFileSync(join(repo.input.path, "ignored-local.txt"), "utf8")).toBe(
      "local work\n"
    );
  });

  it("recovers a GitLab fork after SSH failure and pulls only the tracked remote", async () => {
    const repo = trackedRepo("fork");
    const cwd = repo.input.path;
    const parent = join(root, "parent.git");
    git(root, "clone", "--bare", repo.remote, parent);
    const originTip = peerAdvance(repo.remote, "main", "fork.txt");
    const parentTip = peerAdvance(parent, "main", "parent.txt");
    // Exercise GitLab remote configuration with local bare repositories for transport.
    for (const [name, path] of [["origin", repo.remote], ["upstream", parent]] as const) {
      const url = `git@gitlab.com:${name}/example.git`;
      git(cwd, "config", `url.${path}.insteadOf`, url);
      git(cwd, "remote", name === "origin" ? "set-url" : "add", name, url);
    }
    const offline: GitExec = (args, path, options) => args[0] === "fetch"
      ? Promise.resolve(ok({ exitCode: 128, stdout: "", stderr: "riser: invalid SSH identification" }))
      : systemGit(args, path, options);
    const failed = await bulkSyncRepositories(offline, [repo.input], { operationId: "offline", mode: "soft-pull" });
    expect(git(cwd, "rev-parse", "HEAD")).toBe(repo.base);
    expect(failed.results[0]?.remotes).toEqual(["origin", "upstream"].map(remote =>
      expect.objectContaining({ remote, outcome: "failed", message: expect.stringContaining("Riser") })
    ));

    const retry = await bulkSyncRepositories(systemGit, [repo.input], { operationId: "retry", mode: "soft-pull" });
    expect(retry.results[0]?.outcome).toBe("success");
    expect(git(cwd, "rev-parse", "refs/remotes/upstream/main")).toBe(parentTip);
    expect(git(cwd, "rev-parse", "refs/remotes/origin/main")).toBe(originTip);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(originTip);
  });

  it("isolates remote failures, identifies auth, and keeps fetching other remotes", async () => {
    const partial = trackedRepo("partial");
    leaveMainBehind(partial);
    git(partial.input.path, "remote", "add", "broken", join(root, "missing.git"));
    const brokenWorktree = join(root, "partial-broken");
    git(partial.input.path, "worktree", "add", "-b", "broken-wt", brokenWorktree);
    git(brokenWorktree, "config", "branch.broken-wt.remote", "broken");
    git(brokenWorktree, "config", "branch.broken-wt.merge", "refs/heads/main");
    partial.input.worktrees.push({
      id: `${partial.input.id}-broken`,
      branch: "broken-wt",
      path: brokenWorktree
    });
    git(
      partial.input.path,
      "remote",
      "add",
      "ignored",
      join(root, "also-missing.git")
    );
    git(partial.input.path, "config", "remote.ignored.skipFetchAll", "true");

    const auth = trackedRepo("auth");
    leaveMainBehind(auth);
    const unsafe = trackedRepo("unsafe");
    leaveMainBehind(unsafe);

    const intercepted: GitExec = (args, cwd, options) => {
      if (args[0] === "fetch" && cwd === auth.input.path) {
        return Promise.resolve(
          ok({
            stdout: "",
            stderr: "fatal: Authentication failed for remote",
            exitCode: 128
          })
        );
      }
      if (args[0] === "status" && cwd === unsafe.input.path) {
        return Promise.resolve(
          err({ kind: "git", code: "spawn_failed", message: "status unavailable" })
        );
      }
      return systemGit(args, cwd, options);
    };

    const summary = await bulkSyncRepositories(
      intercepted,
      [partial.input, auth.input, unsafe.input],
      { operationId: "failures", mode: "soft-pull" }
    );
    const partialResult = summary.results.find((result) => result.name === "partial")!;
    expect(partialResult.remotes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ remote: "origin", outcome: "fetched" }),
        expect.objectContaining({ remote: "broken", outcome: "failed" }),
        expect.objectContaining({
          remote: "ignored",
          outcome: "skipped",
          reason: "skip_fetch_all"
        })
      ])
    );
    expect(partialResult.worktrees[0]?.outcome).toBe("updated");
    expect(partialResult.outcome).toBe("partial");
    expect(
      summary.results.find((result) => result.name === "auth")?.worktrees[0]
    ).toMatchObject({ outcome: "skipped", reason: "authentication" });
    expect(
      summary.results.find((result) => result.name === "unsafe")?.worktrees[0]
    ).toMatchObject({ outcome: "failed", reason: "unsafe_state" });
  });

  it("bounds checkout concurrency, streams completion, and cancels queued checkouts in input order", async () => {
    const controller = new AbortController();
    const releases: (() => void)[] = [];
    const gates = Array.from({ length: 8 }, () => new Promise<void>((resolve) => {
      releases.push(resolve);
    }));
    const started: number[] = [];
    const completed: string[] = [];
    let active = 0;
    let peak = 0;
    const fakeGit: GitExec = async (args, cwd) => {
      if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
      if (args[0] === "remote") return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
      if (args[0] === "config") return ok({ stdout: "", stderr: "", exitCode: 1 });
      if (args[0] === "fetch") return ok({ stdout: "", stderr: "", exitCode: 0 });
      if (args[0] === "status") {
        const id = Number(cwd.slice(cwd.lastIndexOf("-") + 1));
        started.push(id);
        peak = Math.max(peak, ++active);
        await gates[id];
        active -= 1;
        return err({ kind: "git", code: "probe_failed", message: "Fixture status refused" });
      }
      throw new Error(`unexpected git command: ${args[0]}`);
    };
    const worktrees = Array.from({ length: 8 }, (_, i) => ({
      id: `wt-${i}`, branch: `feature-${i}`, path: join(root, `wt-${i}`)
    }));
    const result = bulkSyncRepositories(fakeGit, [{ id: "repo", name: "repo", path: root, worktrees }], {
      operationId: "bounded-worktrees", mode: "soft-pull", signal: controller.signal,
      onProgress: (event) => {
        if (event.worktreeResult !== undefined) completed.push(event.worktreeResult.worktreeId);
      },
      onRepoCompleted: () => { expect(active).toBe(0); }
    });
    await vi.waitFor(() => expect(started).toHaveLength(BULK_WORKTREE_CONCURRENCY));
    releases[3]!();
    await vi.waitFor(() => expect(started).toHaveLength(BULK_WORKTREE_CONCURRENCY + 1));
    expect(completed[0]).toBe("wt-3");
    controller.abort();
    releases.forEach((release) => release());
    const summary = await result;
    expect(peak).toBe(BULK_WORKTREE_CONCURRENCY);
    expect(started).toHaveLength(BULK_WORKTREE_CONCURRENCY + 1);
    expect(summary.results[0]!.worktrees.map((wt) => wt.worktreeId)).toEqual(worktrees.map((wt) => wt.id));
    expect(summary.results[0]!.worktrees.slice(5).every((wt) => wt.outcome === "cancelled")).toBe(true);
  });

  it("caps repository concurrency and returns legible cancellation results", async () => {
    const controller = new AbortController();
    let activeFetches = 0;
    let maxActiveFetches = 0;
    let announceStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      announceStarted = resolve;
    });
    const fakeGit: GitExec = async (args, _cwd, options) => {
      if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
      if (args[0] === "remote") {
        return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
      }
      if (args[0] === "config") {
        return ok({ stdout: "", stderr: "", exitCode: 1 });
      }
      if (args[0] === "fetch") {
        activeFetches += 1;
        maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
        if (activeFetches === 2) announceStarted();
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), {
            once: true
          })
        );
        activeFetches -= 1;
        return err({ kind: "git", code: "aborted", message: "cancelled" });
      }
      throw new Error(`unexpected git command: ${args.join(" ")}`);
    };
    const repos: BulkSyncRepoInput[] = Array.from({ length: 7 }, (_, index) => ({
      id: `repo-${index}`,
      name: `repo-${index}`,
      path: `/repo-${index}`,
      worktrees: []
    }));
    const operation = bulkSyncRepositories(fakeGit, repos, {
      operationId: "cancel",
      mode: "fetch",
      concurrency: 2,
      signal: controller.signal
    });
    await started;
    controller.abort();
    const summary = await operation;

    expect(maxActiveFetches).toBe(2);
    expect(summary.cancelled).toBe(true);
    expect(summary.counts.repos.cancelled).toBe(7);
    expect(summary.results).toHaveLength(7);
    expect(summary.results.every((result) => result.outcome === "cancelled")).toBe(
      true
    );
  });

  it("rechecks cancellation after the final safety inspection and before merge", async () => {
    const controller = new AbortController();
    const head = "1".repeat(40);
    const upstream = "2".repeat(40);
    let ancestryChecks = 0;
    let mergeCalls = 0;
    const fakeGit: GitExec = async (args) => {
      if (args[0] === "remote") {
        return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
      }
      if (args[0] === "fetch") {
        return ok({ stdout: "", stderr: "", exitCode: 0 });
      }
      if (args[0] === "status") {
        return ok({ stdout: "", stderr: "", exitCode: 0 });
      }
      if (args[0] === "config") {
        const isBranchRemote = args.includes("branch.main.remote");
        return ok({
          stdout: isBranchRemote ? "origin\n" : "",
          stderr: "",
          exitCode: isBranchRemote ? 0 : 1
        });
      }
      if (args[0] === "rev-parse") {
        if (args.includes("--git-path")) {
          // No operation state file exists.
          const paths = args.filter((_, i) => args[i - 1] === "--git-path");
          return ok({
            stdout: [...paths.map((path) => `/nonexistent/${path}`), head, "refs/heads/main", ""].join("\n"),
            stderr: "",
            exitCode: 0
          });
        }
        const target = args.at(-1);
        if (target === "@{u}") {
          return ok({ stdout: `${upstream}\n`, stderr: "", exitCode: 0 });
        }
        if (args.includes("--abbrev-ref")) {
          return ok({ stdout: "origin/main\n", stderr: "", exitCode: 0 });
        }
        return ok({ stdout: "", stderr: "", exitCode: 1 });
      }
      if (args[0] === "merge-base") {
        ancestryChecks += 1;
        if (ancestryChecks === 2) controller.abort();
        return ok({ stdout: "", stderr: "", exitCode: 0 });
      }
      if (args[0] === "merge") {
        mergeCalls += 1;
        return ok({ stdout: "", stderr: "", exitCode: 0 });
      }
      throw new Error(`unexpected git command: ${args.join(" ")}`);
    };
    const repo: BulkSyncRepoInput = {
      id: "cancel-race",
      name: "cancel-race",
      path: "/cancel-race",
      worktrees: [
        { id: "cancel-race-main", branch: "main", path: "/cancel-race" }
      ]
    };

    const summary = await bulkSyncRepositories(fakeGit, [repo], {
      operationId: "cancel-before-merge",
      mode: "soft-pull",
      signal: controller.signal
    });

    expect(ancestryChecks).toBe(2);
    expect(mergeCalls).toBe(0);
    expect(summary.results[0]?.worktrees[0]).toMatchObject({
      outcome: "cancelled",
      reason: "cancelled"
    });
  });

  it("reports a repository lock wait before starting any Git commands", async () => {
    let unlock!: () => void;
    const lock = new Promise<void>((resolve) => { unlock = resolve; });
    let announceWait!: () => void;
    const waiting = new Promise<void>((resolve) => { announceWait = resolve; });
    const progress: BulkSyncProgress[] = [];
    let commands = 0;
    const fakeGit: GitExec = async () => {
      commands += 1;
      return ok({ stdout: "", stderr: "", exitCode: 0 });
    };
    const run = bulkSyncRepositories(fakeGit, [{
      id: "locked", name: "locked", path: "/locked", worktrees: []
    }], {
      operationId: "lock-wait", mode: "fetch",
      onProgress: (event) => progress.push(event),
      runRepository: async (_id, operation) => {
        announceWait();
        await lock;
        return operation();
      }
    });
    await waiting;
    try {
      expect(commands).toBe(0);
      expect(progress.at(-1)).toMatchObject({
        phase: "repo_progress", repoId: "locked", completedRepos: 0,
        detail: "Waiting for another repository operation…"
      });
    } finally {
      unlock();
      await run;
    }
    expect(commands).toBe(1);
    expect(progress.at(-1)?.phase).toBe("repo_completed");
  });

  it("emits monotonic completion counts while repository maintenance overlaps", async () => {
    let announceFirstMaintenance!: () => void;
    const firstMaintenanceStarted = new Promise<void>((resolve) => {
      announceFirstMaintenance = resolve;
    });
    let releaseFirstMaintenance!: () => void;
    const firstMaintenanceReleased = new Promise<void>((resolve) => {
      releaseFirstMaintenance = resolve;
    });
    const fakeGit: GitExec = async (args, cwd) => {
      if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
      if (args[0] === "remote") {
        return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
      }
      if (args[0] === "config") {
        return ok({ stdout: "", stderr: "", exitCode: 1 });
      }
      if (args[0] === "fetch") {
        if (cwd === "/repo-1") await firstMaintenanceStarted;
        return ok({ stdout: "", stderr: "", exitCode: 0 });
      }
      throw new Error(`unexpected git command: ${args.join(" ")}`);
    };
    const repos: BulkSyncRepoInput[] = [0, 1].map((index) => ({
      id: `repo-${index}`,
      name: `repo-${index}`,
      path: `/repo-${index}`,
      worktrees: []
    }));
    const completionCounts: number[] = [];

    await bulkSyncRepositories(fakeGit, repos, {
      operationId: "monotonic-progress",
      mode: "fetch",
      concurrency: 2,
      onProgress: (progress) => {
        if (progress.phase === "repo_completed") {
          completionCounts.push(progress.completedRepos);
        }
      },
      onRepoCompleted: async (repo) => {
        if (repo.id === "repo-0") {
          announceFirstMaintenance();
          await firstMaintenanceReleased;
        } else {
          releaseFirstMaintenance();
        }
      }
    });

    expect(completionCounts).toEqual([1, 2]);
  });
});

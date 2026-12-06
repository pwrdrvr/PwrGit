import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ok, type WorktreeState } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { checkRemoteTips } from "./auto-remote-check";
import { bulkSyncRepositories, type BulkSyncRepoInput } from "./bulk-sync";
import {
  canConfigVaryAcrossWorktrees,
  readScopedConfiguration
} from "./checkout-config-variance";
import type { GitExec } from "./dugite";
import { listRepoRefs } from "./git-service";
import { RepoIndexer } from "./repo-indexer";
import { createSystemGit } from "./test-support/system-git";
import { VisibleWorktreeRefresher } from "./visible-refresh";
import { readColdAuthoredTips, stillColdAuthoredTip } from "./worktree-authored-sweep";
import {
  createWorktreeRefresher,
  registerWorktreeHandlers,
  type WorktreeRefresher
} from "./worktree-handlers";
import { WorktreeStateService } from "./worktree-state";
import { PrService } from "../github/pr-service";

vi.mock("../ipc", () => ({
  registerIpc: vi.fn(),
  emitEvent: vi.fn()
}));

const directories: string[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  directories.push(dir);
  return dir;
}

function makeGitEnv(globalConfigPath: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: globalConfigPath,
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Storm Test",
    GIT_AUTHOR_EMAIL: "storm@example.test",
    GIT_COMMITTER_NAME: "Storm Test",
    GIT_COMMITTER_EMAIL: "storm@example.test"
  };
}

function runGitSync(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(),
    env,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"]
  }).trim();
}

function buildFleetFixture(worktreeCount: number, globalConfigContent = "") {
  const root = tempDir("pwrgit-storm-fleet-");
  const globalConfig = join(root, "gitconfig");
  writeFileSync(globalConfig, globalConfigContent);
  const env = makeGitEnv(globalConfig);
  const systemGit = createSystemGit({ env });
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const exec: GitExec = (args, cwd, options) => {
    calls.push({ args: [...args], cwd });
    return systemGit(args, cwd, options);
  };

  const remote = join(root, "remote.git");
  const publisher = join(root, "publisher");
  const primary = join(root, "scan-root", "repo");
  mkdirSync(join(root, "scan-root"), { recursive: true });
  runGitSync(root, env, "init", "--bare", "-b", "main", remote);
  runGitSync(root, env, "clone", remote, publisher);
  runGitSync(publisher, env, "config", "core.autocrlf", "false");
  writeFileSync(join(publisher, "file.txt"), "base\n");
  runGitSync(publisher, env, "add", ".");
  runGitSync(publisher, env, "commit", "-m", "base");
  runGitSync(publisher, env, "push", "-u", "origin", "main");
  runGitSync(root, env, "clone", remote, primary);
  runGitSync(primary, env, "config", "core.autocrlf", "false");

  const worktrees: Array<{ id: string; branch: string; path: string }> = [
    { id: "wt-main", branch: "main", path: primary }
  ];
  for (let i = 1; i <= worktreeCount; i++) {
    const branch = `topic-${i}`;
    const wtPath = join(root, "scan-root", `repo-wt-${i}`);
    runGitSync(primary, env, "worktree", "add", "--track", "-b", branch, wtPath, "origin/main");
    worktrees.push({ id: `wt-${i}`, branch, path: wtPath });
  }

  return { root, globalConfig, env, calls, exec, remote, publisher, primary, worktrees };
}

afterAll(() => {
  for (const dir of directories) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Git spawn storm & cache-bypass regression oracles", () => {
  it("bulk-sync avoids per-worktree config/for-each-ref fanout when includeIf only sets identity keys", async () => {
    const f = buildFleetFixture(6);
    const identityInclude = join(f.root, "identity.gitconfig");
    writeFileSync(identityInclude, "[user]\n\tname = Work\n\temail = work@example.test\n");
    const rootSlash = f.root.replaceAll("\\", "/");
    writeFileSync(
      f.globalConfig,
      `[includeIf "gitdir:${rootSlash}/"]\n\tpath = ${identityInclude.replaceAll("\\", "/")}\n`
    );

    const input: BulkSyncRepoInput = {
      id: "repo-1",
      name: "repo",
      path: f.primary,
      worktrees: f.worktrees
    };
    const result = await bulkSyncRepositories(f.exec, [input], {
      operationId: "storm-check",
      mode: "soft-pull"
    });
    expect(result.counts.worktrees.upToDate).toBe(7);
    // Only the primary repo snapshot should call `git config` — never once per linked worktree.
    expect(f.calls.filter((c) => c.args[0] === "config")).toHaveLength(1);
    // And readLinkedCheckoutTracking must NOT spawn per-worktree `for-each-ref`.
    const linkedPaths = new Set(f.worktrees.slice(1).map((w) => w.path));
    expect(
      f.calls.filter((c) => c.args[0] === "for-each-ref" && linkedPaths.has(c.cwd))
    ).toHaveLength(0);
  });

  it("auto-remote-check batches repo-level tracking across linked worktrees even with identity-only includeIf", async () => {
    const f = buildFleetFixture(6);
    const identityInclude = join(f.root, "identity.gitconfig");
    writeFileSync(identityInclude, "[user]\n\temail = work@example.test\n");
    const rootSlash = f.root.replaceAll("\\", "/");
    writeFileSync(
      f.globalConfig,
      `[includeIf "gitdir:${rootSlash}/"]\n\tpath = ${identityInclude.replaceAll("\\", "/")}\n`
    );

    const answers = await checkRemoteTips(
      f.exec,
      f.worktrees,
      null,
      (run) => run(),
      () => undefined
    );
    expect([...answers.values()]).toEqual(f.worktrees.map(() => ok("checked")));
    // Must not spawn `remote -v` or `for-each-ref` once per worktree.
    expect(f.calls.filter((c) => c.args[0] === "remote")).toHaveLength(1);
    expect(f.calls.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(1);
  });

  it("rescanProfile deduplicates linked worktrees sharing a commonDir before spawning Git", async () => {
    const f = buildFleetFixture(6);
    const db = openDatabase(":memory:");
    try {
      const profiles = new ProfileService(db);
      const profile = profiles.create({
        name: "Fleet",
        email: "fleet@example.test",
        roots: [join(f.root, "scan-root")]
      });
      const indexer = new RepoIndexer(db, f.exec);
      const repos = await indexer.rescanProfile(profile);
      expect(repos).toHaveLength(1);
      expect(repos[0]?.worktrees).toHaveLength(7);
      // 1 primary + 6 linked worktrees under scan-root must probe Git for the repo ONCE, not 7 times.
      expect(f.calls.filter((c) => c.args[0] === "worktree")).toHaveLength(1);
      expect(f.calls.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(1);
      expect(f.calls.filter((c) => c.args[0] === "remote")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("VisibleWorktreeRefresher does not treat viewport scrolling as a repository ref move", async () => {
    const f = buildFleetFixture(4);
    const db = openDatabase(":memory:");
    try {
      let clock = 1_000_000;
      const cache = new Map<string, WorktreeState>();
      const computed: string[] = [];
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', ?)").run(f.primary);
      for (const wt of f.worktrees) {
        db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES (?, 'r1', ?, ?)").run(
          wt.id,
          wt.branch,
          wt.path
        );
        cache.set(wt.id, {
          worktreeId: wt.id,
          branch: wt.branch,
          head: "abc",
          hasUpstream: true,
          ahead: 0,
          behind: 0,
          dirty: 0,
          behindDefault: 0,
          defaultBranch: "main",
          mergedIntoDefault: false,
          divergedFromDefault: false,
          isDefaultBranch: wt.branch === "main",
          updatedAt: new Date(clock).toISOString()
        });
      }
      const refresher = new VisibleWorktreeRefresher({
        db,
        state: {
          getCached: (id) => cache.get(id) ?? null,
          compute: async (id) => {
            computed.push(id);
            return cache.get(id) ?? null;
          }
        },
        emit: {
          worktreeChanged: () => undefined,
          graphChanged: () => undefined,
          repoChanged: () => undefined
        },
        isFocused: () => true,
        now: () => clock
      });

      // Initial visible window: first 3 worktrees.
      refresher.report(1, f.worktrees.slice(0, 3).map((w) => w.id));
      await refresher.tick();
      expect(computed).toEqual([]);

      // User scrolls down by 1 row (no Git refs changed on disk).
      clock += 5_000;
      refresher.report(1, f.worktrees.slice(1, 4).map((w) => w.id));
      await refresher.tick();
      expect(computed).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("WorktreeStateService does not thrash default-branch resolution on an unborn repo", async () => {
    const root = tempDir("pwrgit-unborn-");
    const globalConfig = join(root, "gitconfig");
    writeFileSync(globalConfig, "");
    const env = makeGitEnv(globalConfig);
    const repoPath = join(root, "unborn");
    mkdirSync(repoPath, { recursive: true });
    runGitSync(repoPath, env, "init", "-b", "main");

    const systemGit = createSystemGit({ env });
    const calls: string[][] = [];
    const exec: GitExec = (args, cwd, options) => {
      calls.push([...args]);
      return systemGit(args, cwd, options);
    };
    const db = openDatabase(":memory:");
    try {
      const state = new WorktreeStateService(db, exec);
      const first = await state.resolveDefaultBranch("r-unborn", repoPath);
      expect(first).toEqual({ ref: "main", name: "main" });
      calls.length = 0;

      // Second call while still unborn must validate cheaply (<= 2 spawns, not 5-spawn full fallback).
      const second = await state.resolveDefaultBranch("r-unborn", repoPath);
      expect(second).toEqual({ ref: "main", name: "main" });
      expect(calls.length).toBeLessThanOrEqual(2);
    } finally {
      db.close();
    }
  });

  it("stillColdAuthoredTip does not bypass cold-tip batching when refs/replace is an empty directory", async () => {
    const f = buildFleetFixture(4);
    // Backdate HEAD commit by 60 days so tips are cold.
    const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const oldEnv = { ...f.env, GIT_AUTHOR_DATE: oldDate, GIT_COMMITTER_DATE: oldDate };
    runGitSync(f.primary, oldEnv, "commit", "--allow-empty", "-m", "old");
    for (const wt of f.worktrees.slice(1)) {
      runGitSync(wt.path, oldEnv, "commit", "--allow-empty", "-m", "old");
    }
    // Create an empty refs/replace directory (no replacement refs inside).
    mkdirSync(join(f.primary, ".git", "refs", "replace"), { recursive: true });

    const branches = new Set(f.worktrees.map((w) => `refs/heads/${w.branch}`));
    const snapshot = await readColdAuthoredTips(
      f.exec,
      f.primary,
      branches,
      Date.now() - 14 * 24 * 60 * 60 * 1000
    );
    expect(snapshot).not.toBeNull();
    expect(await stillColdAuthoredTip(f.primary, snapshot)).toBe(true);
  });

  it("PrService.refreshRepo skips git for-each-ref when all requested branches are already fresh", async () => {
    const db = openDatabase(":memory:");
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', '/tmp/repo')").run();
      db.prepare(
        `INSERT INTO branch_pr (repo_id, branch, number, url, title, state, is_draft, fetched_at)
         VALUES ('r1', 'main', NULL, NULL, NULL, NULL, 0, ?)`
      ).run(new Date().toISOString());
      const gitCalls: string[][] = [];
      const fakeGit: GitExec = async (args) => {
        gitCalls.push([...args]);
        return ok({ stdout: "", stderr: "", exitCode: 0 });
      };
      const prService = new PrService(db, fakeGit);
      await prService.refreshRepo("r1", { branches: ["main"] });
      expect(gitCalls).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("live Git oracle: editing a conditional includeIf target file or nested include immediately flips variance and preserves tracking", async () => {
    const f = buildFleetFixture(2);
    // Create a second remote branch 'topic-alt' on publisher so we can observe
    // tracking switching via an edited conditional include target file.
    runGitSync(f.publisher, f.env, "checkout", "-b", "topic-alt");
    writeFileSync(join(f.publisher, "file.txt"), "alt-branch\n");
    runGitSync(f.publisher, f.env, "commit", "-am", "alt commit");
    runGitSync(f.publisher, f.env, "push", "origin", "topic-alt");
    const altHead = runGitSync(f.publisher, f.env, "rev-parse", "HEAD");
    runGitSync(f.primary, f.env, "fetch", "origin");

    // Create an untracked linked worktree `topic-edit`.
    const wtEdit = join(f.root, "scan-root", "repo-wt-edit");
    runGitSync(f.primary, f.env, "worktree", "add", "--no-track", "-b", "topic-edit", wtEdit, "origin/main");

    // Start with an identity-only includeIf targeting only `onbranch:topic-edit`
    // (does NOT match primary on `main`!).
    const nestedFile = join(f.root, "nested-extra.gitconfig");
    const targetFile = join(f.root, "cond-target.gitconfig");
    writeFileSync(nestedFile, "[user]\n\tname = Nested Identity\n");
    writeFileSync(
      targetFile,
      `[user]\n\temail = cond@example.test\n[include]\n\tpath = nested-extra.gitconfig\n`
    );
    writeFileSync(
      f.globalConfig,
      `[includeIf "onbranch:topic-edit"]\n\tpath = ${targetFile.replaceAll("\\", "/")}\n`
    );

    const beforeConfig = await readScopedConfiguration(f.exec, f.primary);
    expect(beforeConfig).not.toBeNull();
    expect(await canConfigVaryAcrossWorktrees(beforeConfig!, f.primary)).toBe(false);

    // Edit the nested include file to add branch tracking for topic-edit!
    writeFileSync(
      nestedFile,
      `[user]\n\tname = Nested Identity\n[branch "topic-edit"]\n\tremote = origin\n\tmerge = refs/heads/topic-alt\n`
    );

    const afterNestedEdit = await readScopedConfiguration(f.exec, f.primary);
    expect(afterNestedEdit).not.toBeNull();
    expect(await canConfigVaryAcrossWorktrees(afterNestedEdit!, f.primary)).toBe(true);

    // Both bulk-sync and auto-remote-check must now honor topic-edit's live
    // conditional tracking and fast-forward it to altHead!
    const input: BulkSyncRepoInput = {
      id: "repo-edit",
      name: "repo",
      path: f.primary,
      worktrees: [
        { id: "wt-main", branch: "main", path: f.primary },
        { id: "wt-edit", branch: "topic-edit", path: wtEdit }
      ]
    };
    const syncResult = await bulkSyncRepositories(f.exec, [input], {
      operationId: "cond-edit",
      mode: "soft-pull"
    });
    expect(syncResult.results[0]?.worktrees[1]).toMatchObject({
      outcome: "updated",
      afterHead: altHead
    });
    expect(runGitSync(wtEdit, f.env, "rev-parse", "HEAD")).toBe(altHead);

    // Verify auto-remote-check also sees a new commit pushed to topic-alt.
    writeFileSync(join(f.publisher, "file.txt"), "alt-branch-2\n");
    runGitSync(f.publisher, f.env, "commit", "-am", "alt commit 2");
    runGitSync(f.publisher, f.env, "push", "origin", "topic-alt");
    const altHead2 = runGitSync(f.publisher, f.env, "rev-parse", "HEAD");

    const tips = await checkRemoteTips(
      f.exec,
      [
        { id: "wt-main", path: f.primary, branch: "main" },
        { id: "wt-edit", path: wtEdit, branch: "topic-edit" }
      ],
      null,
      (run) => run(),
      () => undefined
    );
    expect(tips.get("wt-edit")).toEqual(ok("checked"));
    expect(runGitSync(wtEdit, f.env, "rev-parse", "refs/remotes/origin/topic-alt")).toBe(altHead2);
  });

  it("worktree:getState with refresh:false reads SQLite without triggering a duplicate refresh, and refreshRepoWorktrees coalesces overlaps", async () => {
    const db = openDatabase(":memory:");
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', '/tmp/r1')").run();
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES ('wt1', 'r1', 'main', '/tmp/r1', 1)").run();

      const refreshWorktree = vi.fn(async () => undefined);
      const refreshRepoWorktrees = vi.fn(async () => undefined);
      const cachedSnapshot: WorktreeState = {
        worktreeId: "wt1",
        branch: "main",
        head: "abc1234",
        hasUpstream: true,
        ahead: 0,
        behind: 0,
        dirty: 0,
        behindDefault: 0,
        defaultBranch: "main",
        mergedIntoDefault: false,
        divergedFromDefault: false,
        isDefaultBranch: true,
        updatedAt: new Date().toISOString()
      };
      const bus = new CommandBus();
      registerWorktreeHandlers(
        bus,
        { getCached: () => cachedSnapshot } as unknown as WorktreeStateService,
        db,
        { refreshWorktree, refreshRepoWorktrees } satisfies WorktreeRefresher,
        vi.fn(),
        () => undefined
      );

      // Reading after worktree:changed passes refresh:false -> zero background refresh.
      const resNoRefresh = await bus.dispatch("worktree:getState", { worktreeId: "wt1", refresh: false });
      expect(resNoRefresh).toEqual(ok(cachedSnapshot));
      expect(refreshWorktree).not.toHaveBeenCalled();

      // Default call keeps background refresh for backwards compatibility.
      const resDefault = await bus.dispatch("worktree:getState", { worktreeId: "wt1" });
      expect(resDefault).toEqual(ok(cachedSnapshot));
      expect(refreshWorktree).toHaveBeenCalledTimes(1);

      // Overlapping createWorktreeRefresher.refreshRepoWorktrees calls collapse N concurrent
      // late callers into one trailing pass while guaranteeing mid-flight mutations (including
      // newly added worktree rows) are observed before late callers resolve.
      let releaseFirstPass!: () => void;
      const firstPassGate = new Promise<void>((resolve) => {
        releaseFirstPass = resolve;
      });
      const seenRowIdsPerPass: string[][] = [];
      let latestHead = "abc1234";
      const refreshMany = vi.fn(async (rows: Array<{ id: string; branch: string }>) => {
        seenRowIdsPerPass.push(rows.map((r) => r.id));
        if (seenRowIdsPerPass.length === 1) {
          await firstPassGate;
        }
      });
      const coalescingRefresher = createWorktreeRefresher(
        {
          getCached: (id: string) => ({ ...cachedSnapshot, worktreeId: id, head: latestHead }),
          refreshMany
        } as unknown as WorktreeStateService,
        db
      );
      const first = coalescingRefresher.refreshRepoWorktrees("r1");
      // Mutation happens mid-flight during pass 1: a new worktree row is added and HEAD moves.
      db.prepare(
        "INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES ('wt2', 'r1', 'feat', '/tmp/r1-wt2', 0)"
      ).run();
      latestHead = "def5678";
      // 5 concurrent post-mutation callers all attach to ONE trailing pass.
      const lateCallers = Array.from({ length: 5 }, () => coalescingRefresher.refreshRepoWorktrees("r1"));
      releaseFirstPass();
      await Promise.all([first, ...lateCallers]);
      expect(refreshMany).toHaveBeenCalledTimes(2);
      expect(seenRowIdsPerPass[0]).toEqual(["wt1"]);
      expect(seenRowIdsPerPass[1]).toEqual(["wt1", "wt2"]);
    } finally {
      db.close();
    }
  });

  it("checkRemoteTips keeps shared batching when one worktree is deleted and short-circuits on open circuit breaker", async () => {
    const f = buildFleetFixture(6);
    const missingPath = join(f.root, "scan-root", "deleted-worktree");
    const checked = [
      ...f.worktrees,
      { id: "wt-deleted", path: missingPath, branch: "gone" }
    ];
    f.calls.length = 0;

    const tips = await checkRemoteTips(
      f.exec,
      checked,
      null,
      (run) => run(),
      () => undefined
    );
    // Healthy 6 siblings still use the shared batch (<= 10 spawns total, not 6*3 + deleted).
    expect(f.calls.length).toBeLessThanOrEqual(10);
    for (const wt of f.worktrees) {
      expect(tips.get(wt.id)?.ok).toBe(true);
    }
    expect(tips.get("wt-deleted")?.ok).toBe(false);

    // When the circuit breaker is open, checkRemoteTips aborts cleanly in 1 failed attempt
    // instead of retrying per worktree across all N worktrees.
    let openCalls = 0;
    const openGit: GitExec = async () => {
      openCalls++;
      return {
        ok: false,
        error: {
          kind: "git",
          code: "git_launch_circuit_open",
          message: "circuit open"
        }
      };
    };
    const abortedTips = await checkRemoteTips(
      openGit,
      f.worktrees,
      null,
      (run) => run(),
      () => undefined
    );
    expect(openCalls).toBe(1);
    for (const wt of f.worktrees) {
      const answer = abortedTips.get(wt.id);
      expect(answer?.ok).toBe(false);
      if (answer !== undefined && !answer.ok) {
        expect(answer.error.code).toBe("git_launch_circuit_open");
      }
    }

    // If the circuit opens later (during `ls-remote` or `rev-parse` across multiple
    // worktrees/remotes), checkRemoteTips must short-circuit immediately instead of
    // iterating over remaining remotes/targets.
    const secondRemote = join(f.root, "remote2.git");
    runGitSync(f.root, f.env, "init", "--bare", "-b", "main", secondRemote);
    runGitSync(f.primary, f.env, "remote", "add", "mirror", secondRemote);
    let lsRemoteAttempts = 0;
    const stopOnLsRemote: GitExec = (args, cwd, options) => {
      if (args[0] === "ls-remote") {
        lsRemoteAttempts++;
        return Promise.resolve({
          ok: false,
          error: { kind: "git", code: "git_launch_circuit_open", message: "circuit open" }
        });
      }
      return f.exec(args, cwd, options);
    };
    const lsStopped = await checkRemoteTips(
      stopOnLsRemote,
      f.worktrees,
      null,
      (run) => run(),
      () => undefined
    );
    expect(lsRemoteAttempts).toBe(1);
    for (const wt of f.worktrees) {
      const answer = lsStopped.get(wt.id);
      expect(answer?.ok).toBe(false);
      if (answer !== undefined && !answer.ok) {
        expect(answer.error.code).toBe("git_launch_circuit_open");
      }
    }

    let revParseAttempts = 0;
    const stopOnRevParse: GitExec = (args, cwd, options) => {
      if (args[0] === "rev-parse") {
        revParseAttempts++;
        return Promise.resolve({
          ok: false,
          error: { kind: "git", code: "aborted", message: "aborted" }
        });
      }
      return f.exec(args, cwd, options);
    };
    const revStopped = await checkRemoteTips(
      stopOnRevParse,
      f.worktrees,
      null,
      (run) => run(),
      () => undefined
    );
    expect(revParseAttempts).toBe(1);
    for (const wt of f.worktrees) {
      const answer = revStopped.get(wt.id);
      expect(answer?.ok).toBe(false);
      if (answer !== undefined && !answer.ok) {
        expect(answer.error.code).toBe("aborted");
      }
    }
  });

  it("property: any subset of visible worktrees scrolling never triggers false compute on untouched checkouts", async () => {
    const f = buildFleetFixture(3);
    const db = openDatabase(":memory:");
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', ?)").run(f.primary);
      for (const wt of f.worktrees) {
        db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES (?, 'r1', ?, ?)").run(
          wt.id,
          wt.branch,
          wt.path
        );
      }
      const allIds = f.worktrees.map((w) => w.id);
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.subarray(allIds, { minLength: 1 }), { minLength: 2, maxLength: 6 }),
          async (viewports) => {
            let clock = 1_000_000;
            const cache = new Map<string, WorktreeState>(
              f.worktrees.map((wt) => [
                wt.id,
                {
                  worktreeId: wt.id,
                  branch: wt.branch,
                  head: "abc",
                  hasUpstream: true,
                  ahead: 0,
                  behind: 0,
                  dirty: 0,
                  behindDefault: 0,
                  defaultBranch: "main",
                  mergedIntoDefault: false,
                  divergedFromDefault: false,
                  isDefaultBranch: wt.branch === "main",
                  updatedAt: new Date(clock).toISOString()
                }
              ])
            );
            const computed: string[] = [];
            const refresher = new VisibleWorktreeRefresher({
              db,
              state: {
                getCached: (id) => cache.get(id) ?? null,
                compute: async (id) => {
                  computed.push(id);
                  return cache.get(id) ?? null;
                }
              },
              emit: {
                worktreeChanged: () => undefined,
                graphChanged: () => undefined,
                repoChanged: () => undefined
              },
              isFocused: () => true,
              now: () => clock
            });
            for (const visible of viewports) {
              refresher.report(1, visible);
              await refresher.tick();
              clock += 1_000; // Well within VISIBLE_STALE_MS (30s)
            }
            expect(computed).toEqual([]);
          }
        ),
        { numRuns: 20 }
      );
    } finally {
      db.close();
    }
  });

  it("listRepoRefs runs in O(1) Git spawns across many remotes and matches per-remote Git oracle", async () => {
    const f = buildFleetFixture(2);
    f.calls.length = 0;
    const baselineRefs = await listRepoRefs(f.exec, f.primary, new Map([["main", ["wt-0"]]]));
    expect(baselineRefs.ok).toBe(true);
    const singleRemoteSpawns = f.calls.length;

    const originUrl = runGitSync(f.primary, f.env, "remote", "get-url", "origin");
    const extraRemotes = [
      "upstream",
      "MyRemote",
      "team.fork",
      "team/fork",
      "mirror-1",
      "mirror-2",
      "mirror-3",
      "mirror-4",
      "mirror-5",
      "mirror-6",
      "mirror-7"
    ];
    for (const name of extraRemotes) {
      runGitSync(f.primary, f.env, "remote", "add", name, originUrl);
    }
    // Exercise multiple push URLs, skipFetchAll true/false, insteadOf, and symbolic HEAD.
    runGitSync(f.primary, f.env, "remote", "set-url", "--add", "--push", "MyRemote", originUrl);
    runGitSync(
      f.primary,
      f.env,
      "remote",
      "set-url",
      "--add",
      "--push",
      "MyRemote",
      "https://mirror.example.test/org/repo.git"
    );
    runGitSync(f.primary, f.env, "config", "remote.team.fork.skipFetchAll", "true");
    runGitSync(f.primary, f.env, "config", "remote.team/fork.skipFetchAll", "false");
    runGitSync(f.primary, f.env, "config", "remote.MyRemote.skipFetchAll", "yes");
    runGitSync(f.primary, f.env, "fetch", "MyRemote");
    runGitSync(
      f.primary,
      f.env,
      "symbolic-ref",
      "refs/remotes/MyRemote/HEAD",
      "refs/remotes/MyRemote/main"
    );

    f.calls.length = 0;
    const refs = await listRepoRefs(f.exec, f.primary, new Map([["main", ["wt-0"]]]));
    expect(refs.ok).toBe(true);
    if (!refs.ok) return;

    // 12 remotes used to spawn 4 + 4 * 12 = 52 Git processes; now strictly O(1)
    // (identical spawn count for 1 remote vs 12 remotes, <= 6 total).
    expect(refs.value.remotes).toHaveLength(1 + extraRemotes.length);
    expect(f.calls.length).toBe(singleRemoteSpawns);
    expect(f.calls.length).toBeLessThanOrEqual(6);

    // Differential oracle: compare every remote summary field against direct per-remote Git commands.
    for (const summary of refs.value.remotes) {
      const expectedFetch = runGitSync(f.primary, f.env, "remote", "get-url", summary.name);
      const expectedPushLines = runGitSync(
        f.primary,
        f.env,
        "remote",
        "get-url",
        "--push",
        "--all",
        "--",
        summary.name
      )
        .split(/\r?\n/)
        .filter(Boolean);
      let expectedSymref = "";
      try {
        expectedSymref = runGitSync(
          f.primary,
          f.env,
          "symbolic-ref",
          "--quiet",
          `refs/remotes/${summary.name}/HEAD`
        );
      } catch {
        expectedSymref = "";
      }
      let expectedSkip = false;
      try {
        expectedSkip =
          runGitSync(
            f.primary,
            f.env,
            "config",
            "--bool",
            "--get",
            `remote.${summary.name}.skipFetchAll`
          ) === "true";
      } catch {
        expectedSkip = false;
      }
      expect(summary.fetchUrl).toBe(expectedFetch);
      expect(summary.pushUrl).toBe(expectedPushLines[0] ?? expectedFetch);
      expect(summary.pushUrls).toEqual(
        expectedPushLines.length > 1 ? expectedPushLines : undefined
      );
      const headPrefix = `refs/remotes/${summary.name}/`;
      expect(summary.defaultBranch).toBe(
        expectedSymref.startsWith(headPrefix)
          ? expectedSymref.slice(headPrefix.length)
          : undefined
      );
      expect(summary.skipFetchAll).toBe(expectedSkip);
    }
  });
});

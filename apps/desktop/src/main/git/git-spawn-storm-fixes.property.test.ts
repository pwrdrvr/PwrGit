import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { err, ok, type WorktreeState } from "@pwrgit/shared";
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
import { createForkSourceProbe } from "./fork-source-probe";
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
    // Must not spawn `remote -v` or `for-each-ref` once per worktree, and must
    // batch local tracking ref OID reads instead of per-target `rev-parse`.
    expect(f.calls.filter((c) => c.args[0] === "remote")).toHaveLength(1);
    expect(f.calls.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(2);
    expect(f.calls.filter((c) => c.args[0] === "rev-parse")).toHaveLength(0);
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

  it("rechecks a dependent when an independent status read predates the fast-forward", async () => {
    const f = buildFleetFixture(1);
    const child = f.worktrees[1]!;
    runGitSync(child.path, f.env, "branch", "--set-upstream-to=main");
    const db = openDatabase(":memory:");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r', 'p', 'repo', ?)").run(f.primary);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES (?, 'r', ?, ?)")
        .run(child.id, child.branch, child.path);
      let ready!: () => void;
      const statusRead = new Promise<void>(resolve => { ready = resolve; });
      let statuses = 0;
      const state = new WorktreeStateService(db, async (args, cwd, options) => {
        const result = await f.exec(args, cwd, options);
        if (args[0] === "status" && ++statuses === 1) {
          ready();
          await gate;
        }
        return result;
      });
      const refresher = createWorktreeRefresher(state, db);
      const watcher = refresher.refreshWorktree(child.id);
      await statusRead;
      runGitSync(f.publisher, f.env, "commit", "--allow-empty", "-m", "advance");
      runGitSync(f.primary, f.env, "pull", "--ff-only", f.publisher, "main");
      const refresh = refresher.refreshWorktrees!("r", [child]);
      release();
      await Promise.all([watcher, refresh]);
      const behind = Number(runGitSync(child.path, f.env, "rev-list", "--count", "HEAD..@{u}"));
      expect(behind).toBe(1);
      expect(state.getCached(child.id)?.behind).toBe(behind);
      expect(statuses).toBe(2);
    } finally {
      release();
      db.close();
    }
  });

  it.each(["full", "scoped", "mixed"])("coalesces dependent refreshes after a pending pass (%s)", async (scenario) => {
    const db = openDatabase(":memory:");
    try {
      db.exec(`
        INSERT INTO profiles (id, name, email) VALUES ('p', 'P', 'p@example.test');
        INSERT INTO repos (id, profile_id, name, path) VALUES ('r', 'p', 'repo', '/repo');
        INSERT INTO worktrees (id, repo_id, branch, path) VALUES
          ('w', 'r', 'topic', '/repo/w'), ('x', 'r', 'x', '/repo/x'), ('y', 'r', 'y', '/repo/y');
      `);
      const rows = [{ id: "w", branch: "topic" }];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let behind = 0;
      const observed: { behind: number; ids: string[] }[] = [];
      const refresher = createWorktreeRefresher({
        getCached: () => null,
        refreshMany: async (batch: typeof rows) => {
          observed.push({ behind, ids: batch.map(r => r.id).sort() });
          if (observed.length === 1) await gate;
        }
      } as unknown as WorktreeStateService, db);
      const scoped = () => refresher.refreshWorktrees!("r", rows);
      const first = scenario === "full" ? refresher.refreshRepoWorktrees("r") : scoped();
      behind++;
      const late = Array.from({ length: 5 }, scoped);
      if (scenario === "mixed") late.push(Promise.resolve(refresher.refreshRepoWorktrees("r")));
      late.push(refresher.refreshWorktrees!("r", [{ id: "x", branch: "x" }]));
      const beforeRelease = [...observed];
      release();
      await Promise.all([first, ...late]);
      expect(beforeRelease).toEqual([{ behind: 0, ids: scenario === "full" ? ["w", "x", "y"] : ["w"] }]);
      expect(observed).toEqual([...beforeRelease, {
        behind: 1, ids: scenario === "mixed" ? ["w", "x", "y"] : ["w", "x"]
      }]);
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

    let localOidCheckAttempts = 0;
    let revParseAttempts = 0;
    const stopOnLocalOids: GitExec = (args, cwd, options) => {
      if (args[0] === "for-each-ref" && args.includes("--format=%(refname)%00%(objectname)")) {
        localOidCheckAttempts++;
        return Promise.resolve({
          ok: false,
          error: { kind: "git", code: "aborted", message: "aborted" }
        });
      }
      if (args[0] === "rev-parse") {
        revParseAttempts++;
      }
      return f.exec(args, cwd, options);
    };
    const revStopped = await checkRemoteTips(
      stopOnLocalOids,
      f.worktrees,
      null,
      (run) => run(),
      () => undefined
    );
    expect(localOidCheckAttempts).toBe(1);
    expect(revParseAttempts).toBe(0);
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

  it("listRepoRefs preserves numeric skipFetchAll booleans, dangling remote HEAD symrefs, and propagates remote -v / config launch errors", async () => {
    const f = buildFleetFixture(0);
    runGitSync(f.primary, f.env, "remote", "add", "num-true", "https://example.test/num-true.git");
    runGitSync(f.primary, f.env, "config", "remote.num-true.skipFetchAll", "2");
    runGitSync(f.primary, f.env, "remote", "add", "num-kilo", "https://example.test/num-kilo.git");
    runGitSync(f.primary, f.env, "config", "remote.num-kilo.skipFetchAll", "1k");
    runGitSync(f.primary, f.env, "remote", "add", "num-zero", "https://example.test/num-zero.git");
    runGitSync(f.primary, f.env, "config", "remote.num-zero.skipFetchAll", "00");
    runGitSync(f.primary, f.env, "remote", "add", "dangling", "https://example.test/dangling.git");
    runGitSync(
      f.primary,
      f.env,
      "symbolic-ref",
      "refs/remotes/dangling/HEAD",
      "refs/remotes/dangling/trunk"
    );

    const refs = await listRepoRefs(f.exec, f.primary);
    expect(refs.ok).toBe(true);
    if (!refs.ok) return;
    const byName = new Map(refs.value.remotes.map((r) => [r.name, r]));
    expect(byName.get("num-true")?.skipFetchAll).toBe(true);
    expect(byName.get("num-kilo")?.skipFetchAll).toBe(true);
    expect(byName.get("num-zero")?.skipFetchAll).toBe(false);
    expect(byName.get("dangling")?.defaultBranch).toBe("trunk");

    // Fault injection: if `remote -v` or `config --get-regexp` fails to launch (e.g., circuit breaker),
    // listRepoRefs must return err(...) instead of silently returning remotes with empty URLs.
    for (const failOn of ["remote-v", "config"] as const) {
      const faultyGit: GitExec = async (args, cwd, options) => {
        if (failOn === "remote-v" && args[0] === "remote" && args[1] === "-v") {
          return err({ kind: "git", code: "git_launch_circuit_open", message: "circuit open" });
        }
        if (failOn === "config" && args[0] === "config") {
          return err({ kind: "git", code: "git_launch_circuit_open", message: "circuit open" });
        }
        return f.exec(args, cwd, options);
      };
      const failed = await listRepoRefs(faultyGit, f.primary);
      expect(failed.ok).toBe(false);
    }
  });

  it("unborn default-branch cache does not evict when descendant refs like main/v1 exist", async () => {
    const root = tempDir("pwrgit-unborn-descendant-");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const env = makeGitEnv(join(root, "gitconfig"));
    writeFileSync(join(root, "gitconfig"), "");
    runGitSync(repo, env, "init", "-b", "develop");
    runGitSync(repo, env, "config", "core.autocrlf", "false");
    runGitSync(repo, env, "checkout", "--orphan", "main/v1");
    runGitSync(repo, env, "commit", "--allow-empty", "-m", "descendant");
    runGitSync(repo, env, "checkout", "--orphan", "develop");

    const sysGit = createSystemGit();
    const calls: string[][] = [];
    const countingGit: GitExec = async (args, cwd, options) => {
      calls.push(args);
      return sysGit(args, cwd, { ...options, env: { ...env, ...options?.env } });
    };

    const db = openDatabase(join(root, "db.sqlite"));
    try {
      const state = new WorktreeStateService(db, countingGit);
      expect(await state.resolveDefaultBranch("r-unborn", repo)).toEqual({
        ref: "develop",
        name: "develop"
      });
      calls.length = 0;
      expect(await state.resolveDefaultBranch("r-unborn", repo)).toEqual({
        ref: "develop",
        name: "develop"
      });
      // Must stay on the 2-spawn fast path (for-each-ref + symbolic-ref), never evicting into the 5-spawn fallback.
      expect(calls.length).toBeLessThanOrEqual(2);
    } finally {
      db.close();
    }
  });

  it("VisibleWorktreeRefresher refreshes sibling worktrees when HEAD moves in a visible checkout, while index-only staging stays local", async () => {
    const f = buildFleetFixture(2);
    const db = openDatabase(join(f.root, "db.sqlite"));
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', ?)").run(f.primary);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES ('w0', 'r1', 'main', ?, 1)").run(f.primary);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES ('w1', 'r1', 'topic-1', ?, 0)").run(f.worktrees[1]!.path);

      let nowMs = 100_000;
      const computed: string[] = [];
      const cached = new Map<string, WorktreeState>();
      const refresher = new VisibleWorktreeRefresher({
        db,
        state: {
          getCached: (id) => cached.get(id) ?? null,
          compute: async (id) => {
            computed.push(id);
            const st: WorktreeState = {
              worktreeId: id,
              branch: id === "w0" ? "main" : "topic-1",
              head: `head-${nowMs}`,
              hasUpstream: false,
              ahead: 0,
              behind: 0,
              dirty: 0,
              behindDefault: 0,
              defaultBranch: "main",
              mergedIntoDefault: false,
              divergedFromDefault: false,
              isDefaultBranch: id === "w0",
              updatedAt: new Date(nowMs).toISOString()
            };
            cached.set(id, st);
            return st;
          }
        },
        emit: { worktreeChanged: vi.fn(), graphChanged: vi.fn(), repoChanged: vi.fn() },
        isFocused: () => true,
        now: () => nowMs
      });

      refresher.report(1, ["w0", "w1"]);
      await refresher.tick();
      computed.length = 0;

      // 1. Index-only staging in w0 refreshes only w0, not sibling w1.
      nowMs += 2_000;
      writeFileSync(join(f.primary, "staged.txt"), "staged\n");
      runGitSync(f.primary, f.env, "add", "staged.txt");
      await refresher.tick();
      expect(computed).toEqual(["w0"]);
      computed.length = 0;

      // 2. Committing on main (HEAD / logs/HEAD moves in w0) refreshes sibling w1 too on the very next tick.
      nowMs += 2_000;
      runGitSync(f.primary, f.env, "commit", "-m", "advance main");
      await refresher.tick();
      expect(new Set(computed)).toEqual(new Set(["w0", "w1"]));
    } finally {
      db.close();
    }
  });

  it("checkRemoteTips scales O(R) on unchanged untracked fleets and batches moved tips into one fetch per remote", async () => {
    const f = buildFleetFixture(12);
    // Unset upstream on topic-1..12 so they exercise untracked counterpart checks across R=4 remotes.
    for (let i = 1; i <= 12; i++) {
      runGitSync(f.primary, f.env, "branch", "--unset-upstream", `topic-${i}`);
    }
    for (let r = 1; r <= 3; r++) {
      const bare = join(f.root, `extra-${r}.git`);
      runGitSync(f.root, f.env, "init", "--bare", bare);
      runGitSync(f.primary, f.env, "remote", "add", `r${r}`, bare);
      runGitSync(f.primary, f.env, "push", `r${r}`, "main");
    }
    f.calls.length = 0;
    await checkRemoteTips(f.exec, f.worktrees, null, (fn) => fn(), () => undefined);
    const revParseCount = f.calls.filter((c) => c.args[0] === "rev-parse").length;
    // Previously spawned W * R = 12 * 4 + 1 = 49 rev-parse processes; now batched via for-each-ref (0 rev-parse).
    expect(revParseCount).toBe(0);
    expect(f.calls.length).toBeLessThanOrEqual(16);

    // Moved tips: push 6 branches from a separate clone, verify 1 batched git fetch (not 6).
    const movedWorktrees = [];
    for (let i = 1; i <= 6; i++) {
      const wt = f.worktrees[i]!;
      runGitSync(wt.path, f.env, "push", "-u", "origin", wt.branch);
      runGitSync(f.publisher, f.env, "fetch", "origin", wt.branch);
      runGitSync(f.publisher, f.env, "checkout", "-B", wt.branch, `origin/${wt.branch}`);
      writeFileSync(join(f.publisher, `m-${i}.txt`), `${i}\n`);
      runGitSync(f.publisher, f.env, "add", ".");
      runGitSync(f.publisher, f.env, "commit", "-m", `advance ${i}`);
      runGitSync(f.publisher, f.env, "push", "origin", wt.branch);
      movedWorktrees.push(wt);
    }
    f.calls.length = 0;
    let fetched = 0;
    const answers = await checkRemoteTips(f.exec, movedWorktrees, null, (fn) => fn(), () => {
      fetched += 1;
    });
    expect(fetched).toBeGreaterThanOrEqual(1);
    for (const w of movedWorktrees) {
      expect(answers.get(w.id)).toEqual(ok("checked"));
      const expected = runGitSync(f.publisher, f.env, "rev-parse", `refs/heads/${w.branch}`);
      const actual = runGitSync(f.primary, f.env, "rev-parse", `refs/remotes/origin/${w.branch}`);
      expect(actual).toBe(expected);
    }
    const fetchCalls = f.calls.filter((c) => c.args[0] === "fetch").length;
    expect(fetchCalls).toBe(1);
  });

  it("fork-source-probe deduplicates cold remote reads and avoids O(W * R) probe fanout in refreshMany", async () => {
    const f = buildFleetFixture(7);
    const upstreamBare = join(f.root, "upstream.git");
    runGitSync(f.root, f.env, "init", "--bare", upstreamBare);
    runGitSync(f.primary, f.env, "remote", "add", "upstream", upstreamBare);
    runGitSync(f.primary, f.env, "push", "upstream", "main");
    runGitSync(f.primary, f.env, "fetch", "upstream");
    for (let r = 0; r < 4; r++) {
      const peerBare = join(f.root, `peer-${r}.git`);
      runGitSync(f.root, f.env, "init", "--bare", peerBare);
      runGitSync(f.primary, f.env, "remote", "add", `peer-${r}`, peerBare);
      runGitSync(f.primary, f.env, "push", `peer-${r}`, "main");
    }

    const db = openDatabase(join(f.root, "db.sqlite"));
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', ?)").run(f.primary);
      const rows = f.worktrees.map((w, i) => {
        db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, 'r1', ?, ?, ?)")
          .run(w.id, w.branch, w.path, i === 0 ? 1 : 0);
        return { id: w.id, branch: w.branch };
      });

      const state = new WorktreeStateService(db, f.exec);
      state.setForkSourceProbe(createForkSourceProbe(f.exec, () => null));
      f.calls.length = 0;
      await state.refreshMany(rows);

      // Cold endpointsOf + per-worktree resolveForkStatus previously spawned 16+ `git remote -v`
      // and ~146 total spawns for 8 worktrees. Now 1 `git remote -v` and < 85 total spawns.
      const remoteCalls = f.calls.filter((c) => c.args[0] === "remote").length;
      expect(remoteCalls).toBe(1);
      expect(f.calls.length).toBeLessThan(85);
      // Primary on main still detects upstream/main fork source accurately.
      expect(state.getCached("wt-main")?.source).toEqual({
        remote: "upstream",
        label: "upstream/main",
        ahead: 0,
        behind: 0
      });
    } finally {
      db.close();
    }
  });

  it("RepoIndexer.listRepos executes O(1) SQLite queries regardless of repo count and PrService.upsert reads only requested branches", async () => {
    const root = tempDir("pwrgit-sqlite-scaling-");
    const db = openDatabase(join(root, "db.sqlite"));
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      for (let i = 0; i < 40; i++) {
        db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, 'p1', ?, ?)")
          .run(`r-${i}`, `repo-${i}`, join(root, `r-${i}`));
        db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, ?, 'main', ?, 1)")
          .run(`w-${i}`, `r-${i}`, join(root, `r-${i}`));
      }
      const indexer = new RepoIndexer(db, async () => ok({ exitCode: 0, stdout: "", stderr: "" }));
      let prepareCount = 0;
      const origPrepare = db.prepare.bind(db);
      (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
        prepareCount += 1;
        return origPrepare(sql);
      }) as typeof db.prepare;
      const listed = indexer.listRepos("p1");
      expect(listed).toHaveLength(40);
      // Previously 2*40 + 2 = 82 prepares; now constant O(1) (4 queries).
      expect(prepareCount).toBeLessThanOrEqual(5);

      // PrService.upsert must only read the branches being upserted, not all B rows of the repo.
      const old = new Date(Date.now() - 120_000).toISOString();
      const ins = origPrepare(
        "INSERT INTO branch_pr (repo_id, branch, number, url, title, state, is_draft, fetched_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)"
      );
      for (let i = 0; i < 120; i++) {
        ins.run("r-0", `b-${i}`, i + 1, `https://example.test/${i}`, `PR ${i}`, "OPEN", old);
      }
      let branchPrRowsRead = 0;
      (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes("FROM branch_pr")) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            const res = origAll(...args);
            branchPrRowsRead += res.length;
            return res;
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof db.prepare;
      const prService = new PrService(
        db,
        async (args) => {
          if (args[0] === "for-each-ref") {
            return ok({
              exitCode: 0,
              stdout: "b-0\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0origin\0refs/heads/b-0\n",
              stderr: ""
            });
          }
          if (args[0] === "remote" && args[1] === "get-url") {
            return ok({
              exitCode: 0,
              stdout: "https://github.com/org/repo.git\n",
              stderr: ""
            });
          }
          if (args[0] === "remote") {
            return ok({
              exitCode: 0,
              stdout: "origin\thttps://github.com/org/repo.git (fetch)\n",
              stderr: ""
            });
          }
          return ok({ exitCode: 0, stdout: "", stderr: "" });
        },
        {
          resolveForge: () => ({
            provider: {
              kind: "github",
              getToken: async () => "test-token",
              fetchPrsForBranches: async () =>
                new Map([
                  [
                    "b-0",
                    {
                      number: 1,
                      url: "https://example.test/0",
                      title: "PR 0 updated",
                      state: "open",
                      isDraft: false
                    }
                  ]
                ]),
              fetchPrsForCommits: async () => new Map(),
              fetchPrsByNumbers: async () => new Map(),
              fetchOpenPrs: async () => ({ items: [], truncated: false })
            },
            repo: { kind: "github", host: "github.com", path: "org/repo" }
          })
        }
      );
      await prService.refreshRepo("r-0", { branches: ["b-0"], trigger: "user", force: true });
      // Previously read all 120 rows; now reads only the 1 targeted branch row.
      expect(branchPrRowsRead).toBe(1);
    } finally {
      db.close();
    }
  });

  it.each([2, 4, 8])("bulkSyncRepositories mode=fetch keeps non-network config/URL spawns O(1) across %i remotes", async (count) => {
    const f = buildFleetFixture(0);
    for (let r = 1; r < count; r++) {
      const bare = join(f.root, `remote-${r}.git`);
      runGitSync(f.root, f.env, "init", "--bare", "-b", "main", bare);
      runGitSync(f.primary, f.env, "remote", "add", `r${r}`, bare);
      runGitSync(f.primary, f.env, "push", `r${r}`, "main");
    }
    f.calls.length = 0;
    const summary = await bulkSyncRepositories(
      f.exec,
      [{ id: "r1", name: "repo", path: f.primary, worktrees: [{ id: "wt-main", branch: "main", path: f.primary }] }],
      { operationId: "op-fetch", mode: "fetch" }
    );
    expect(summary.results[0]?.remotes).toHaveLength(count);
    const configAndRemoteCalls = f.calls.filter(
      (c) => c.args[0] === "config" || c.args[0] === "remote"
    ).length;
    // Every remote advertises a default branch. Updating its HEAD alias
    // must reuse the scoped config even on a case-folding ref store.
    expect(f.calls.filter(c => c.args[0] === "fetch")).toHaveLength(count);
    expect(summary.results[0]?.remotes.every(remote => remote.outcome === "fetched")).toBe(true);
    expect(configAndRemoteCalls).toBeLessThanOrEqual(4);
  });

  it("createWorktreeRefresher.refreshWorktrees batches events once and repo:computeState handles trailing-pass rejections without unhandledRejection", async () => {
    const { emitEvent } = await import("../ipc");
    const emitMock = vi.mocked(emitEvent);
    emitMock.mockClear();

    const root = tempDir("pwrgit-refresher-batch-");
    const db = openDatabase(join(root, "db.sqlite"));
    try {
      db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.test')").run();
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'repo', ?)").run(root);
      const batchRows: Array<{ id: string; branch: string }> = [];
      for (let i = 0; i < 8; i++) {
        db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, 'r1', ?, ?, ?)")
          .run(`w-${i}`, `b-${i}`, join(root, `w-${i}`), i === 0 ? 1 : 0);
        batchRows.push({ id: `w-${i}`, branch: `b-${i}` });
      }

      let pass = 0;
      const cache = new Map<string, WorktreeState>();
      const fakeState = {
        getCached: (id: string) => cache.get(id) ?? null,
        compute: vi.fn(async () => null),
        refreshMany: vi.fn(async (rows: Array<{ id: string; branch: string }>) => {
          pass += 1;
          for (const row of rows) {
            cache.set(row.id, {
              worktreeId: row.id,
              branch: row.branch,
              head: `head-${pass}`,
              hasUpstream: false,
              ahead: 0,
              behind: 0,
              dirty: 0,
              behindDefault: 0,
              defaultBranch: "main",
              mergedIntoDefault: false,
              divergedFromDefault: false,
              isDefaultBranch: false,
              updatedAt: new Date().toISOString()
            });
          }
        })
      } as unknown as WorktreeStateService;

      const refresher = createWorktreeRefresher(fakeState, db);
      await refresher.refreshWorktrees!("r1", batchRows);

      const repoChanged = emitMock.mock.calls.filter(([name]) => name === "repo:changed");
      const graphChanged = emitMock.mock.calls.filter(([name]) => name === "graph:changed");
      const wtChanged = emitMock.mock.calls.filter(([name]) => name === "worktree:changed");
      // 8 moved worktrees emit 8 worktree:changed events, but ONLY 1 repo:changed and 1 graph:changed.
      expect(wtChanged).toHaveLength(8);
      expect(repoChanged).toHaveLength(1);
      expect(graphChanged).toHaveLength(1);

      // Fire-and-forget overlapping repo:computeState where trailing pass rejects must not cause unhandledRejection.
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      let callCount = 0;
      const failingState = {
        getCached: () => null,
        compute: vi.fn(async () => null),
        refreshMany: vi.fn(async () => {
          callCount += 1;
          if (callCount === 1) {
            await firstGate;
            return;
          }
          throw new Error("db closed during shutdown");
        })
      } as unknown as WorktreeStateService;
      const failingRefresher = createWorktreeRefresher(failingState, db);
      const bus = new CommandBus();
      registerWorktreeHandlers(
        bus,
        failingState,
        db,
        failingRefresher,
        async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
        () => undefined
      );

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      try {
        await bus.dispatch("repo:computeState", { repoId: "r1" });
        await bus.dispatch("repo:computeState", { repoId: "r1" });
        releaseFirst();
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    } finally {
      db.close();
    }
  });
});

import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { ok } from "@pwrgit/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../command-bus";
import { openDatabase, type DB } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { bulkSyncRepositories, type BulkSyncRepoInput } from "./bulk-sync";
import { registerBulkSyncHandlers } from "./bulk-sync-handlers";
import { AUTO_FETCH_COOLDOWN_MS, AutoFetchCoordinator } from "./auto-fetch-coordinator";
import { execGit, type GitExec } from "./dugite";
import { REMOTE_VISIBLE_INTERVAL_MS, RemoteTipChecker } from "./remote-tip-checker";
import { createSystemGit } from "./test-support/system-git";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));
vi.mock("./dugite", async (importOriginal) => ({
  ...await importOriginal<typeof import("./dugite")>(),
  execGit: vi.fn()
}));

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "Never",
  GIT_AUTHOR_NAME: "Dedup Sync Test",
  GIT_AUTHOR_EMAIL: "dedup@example.test",
  GIT_COMMITTER_NAME: "Dedup Sync Test",
  GIT_COMMITTER_EMAIL: "dedup@example.test"
};
const systemGit = createSystemGit({ env: gitEnv });
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(),
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();

const scheduled = {
  withAutomaticSync: async (_repo: BulkSyncRepoInput, work: () => Promise<void>) => work()
};

const isNetworkCommand = (args: readonly string[]): boolean =>
  args[0] === "fetch" || args[0] === "ls-remote";

function networkTargetRemote(args: readonly string[]): string {
  const dashDash = args.indexOf("--");
  if (dashDash !== -1 && args[dashDash + 1] !== undefined) {
    return args[dashDash + 1]!;
  }
  for (let i = args.length - 1; i >= 1; i -= 1) {
    const token = args[i]!;
    if (!token.startsWith("-") && !token.startsWith("refs/") && token !== "HEAD") {
      return token;
    }
  }
  return "unknown";
}

function remoteUrlFor(cwd: string, remote: string): string {
  try {
    return git(cwd, "remote", "get-url", remote);
  } catch {
    return remote;
  }
}

describe("auto-fetch deduplication invariants (real Git oracle)", () => {
  let root: string;
  let seq = 0;

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-fetch-dedup-")));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function seedBareCommit(bareDir: string, branch: string, message: string, parent?: string): string {
    const emptyTree = execFileSync("git", ["-C", bareDir, "mktree"], {
      cwd: tmpdir(),
      env: gitEnv,
      encoding: "utf8",
      input: "",
      stdio: ["pipe", "pipe", "pipe"]
    }).trim();
    const commit = git(
      bareDir,
      "commit-tree",
      emptyTree,
      ...(parent === undefined ? [] : ["-p", parent]),
      "-m",
      message
    );
    git(bareDir, "update-ref", `refs/heads/${branch}`, commit);
    return commit;
  }

  function createRepoFixture(opts: {
    goneBranches: number;
    advanceMain: boolean;
    customForkDefault?: boolean;
    duplicateRemoteUrl?: boolean;
    duplicateWorktreeRepoEntry?: boolean;
  }) {
    const dir = join(root, `repo-${seq++}`);
    const originBare = join(dir, "origin.git");
    const local = join(dir, "local");

    const defaultBranch = opts.customForkDefault ? "pwrdrvr" : "main";
    git(root, "init", "--bare", "-b", defaultBranch, originBare);
    const base = seedBareCommit(originBare, defaultBranch, "base");

    const goneNames: string[] = [];
    for (let i = 0; i < opts.goneBranches; i += 1) {
      const name = `feat/gone-${i}`;
      goneNames.push(name);
      git(originBare, "update-ref", `refs/heads/${name}`, base);
    }

    git(dir, "clone", originBare, local);
    git(local, "config", "core.autocrlf", "false");

    const worktrees: BulkSyncRepoInput["worktrees"] = [
      { id: `${dir}-primary`, branch: defaultBranch, path: local }
    ];
    for (let i = 0; i < goneNames.length; i += 1) {
      const name = goneNames[i]!;
      const wtPath = join(dir, `wt-gone-${i}`);
      git(local, "worktree", "add", "--track", "-b", name, wtPath, `origin/${name}`);
      worktrees.push({ id: `${dir}-gone-${i}`, branch: name, path: wtPath });
      // Remote branch was deleted on origin and pruned locally — classic [upstream: gone].
      git(originBare, "update-ref", "-d", `refs/heads/${name}`);
      git(local, "update-ref", "-d", `refs/remotes/origin/${name}`);
    }

    let upstreamBare: string | undefined;
    let expectedUpstreamMain: string | undefined;
    if (opts.customForkDefault) {
      upstreamBare = join(dir, "upstream.git");
      git(root, "init", "--bare", "-b", "main", upstreamBare);
      const u1 = seedBareCommit(upstreamBare, "main", "upstream base");
      git(local, "remote", "add", "upstream", upstreamBare);
      git(local, "fetch", "upstream");
      git(local, "remote", "set-head", "upstream", "main");
      expectedUpstreamMain = seedBareCommit(upstreamBare, "main", "upstream advance", u1);
    }

    if (opts.duplicateRemoteUrl) {
      git(local, "remote", "add", "mirror", originBare);
      git(local, "fetch", "mirror");
      const mirrorWt = join(dir, "wt-mirror");
      git(local, "worktree", "add", "--track", "-b", "mirror-track", mirrorWt, `mirror/${defaultBranch}`);
      worktrees.push({ id: `${dir}-mirror`, branch: "mirror-track", path: mirrorWt });
    }

    let expectedMain = base;
    if (opts.advanceMain) {
      expectedMain = seedBareCommit(originBare, defaultBranch, "advance", base);
    }

    const repos: BulkSyncRepoInput[] = [
      { id: `${dir}-repo`, name: "repo", path: local, worktrees }
    ];
    if (opts.duplicateWorktreeRepoEntry) {
      const extraWt = join(dir, "wt-dup-entry");
      git(local, "worktree", "add", "-b", "dup-branch", extraWt, base);
      repos.push({
        id: `${dir}-repo-dup`,
        name: "repo-dup",
        path: extraWt,
        worktrees: [{ id: `${dir}-dup-wt`, branch: "dup-branch", path: extraWt }]
      });
    }

    return {
      dir,
      local,
      originBare,
      upstreamBare,
      defaultBranch,
      expectedMain,
      expectedUpstreamMain,
      repos
    };
  }

  function countNetworkCalls() {
    const callsByUrl = new Map<string, string[][]>();
    const observed: GitExec = (args, cwd, options) => {
      if (isNetworkCommand(args)) {
        const remote = networkTargetRemote(args);
        const url = remoteUrlFor(cwd, remote);
        const list = callsByUrl.get(url) ?? [];
        list.push([...args]);
        callsByUrl.set(url, list);
      }
      return systemGit(args, cwd, options);
    };
    return { observed, callsByUrl };
  }

  it("never exceeds 1 network call per remote URL for repos with [gone] worktrees (unchanged and moved)", async () => {
    for (const advanceMain of [false, true]) {
      const f = createRepoFixture({ goneBranches: 2, advanceMain });
      const { observed, callsByUrl } = countNetworkCalls();

      const summary = await bulkSyncRepositories(observed, f.repos, {
        ...scheduled,
        operationId: `gone-${String(advanceMain)}`,
        mode: "soft-pull"
      });

      expect(summary.results[0]?.outcome).toBe("success");
      expect(git(f.local, "rev-parse", `refs/remotes/origin/${f.defaultBranch}`)).toBe(f.expectedMain);
      expect(git(f.local, "rev-parse", "HEAD")).toBe(f.expectedMain);
      // Rule: a single-remote repo with [gone] worktrees makes at most 1 network call.
      expect(callsByUrl.get(f.originBare) ?? []).toHaveLength(1);
    }
  });

  it("never exceeds 1 network call to upstream on a fork whose default branch differs from upstream", async () => {
    const f = createRepoFixture({
      goneBranches: 0,
      advanceMain: false,
      customForkDefault: true
    });
    const { observed, callsByUrl } = countNetworkCalls();

    const summary = await bulkSyncRepositories(observed, f.repos, {
      ...scheduled,
      operationId: "fork-default-mismatch",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.outcome).toBe("success");
    expect(git(f.local, "rev-parse", "refs/remotes/upstream/main")).toBe(f.expectedUpstreamMain);
    expect(callsByUrl.get(f.originBare) ?? []).toHaveLength(1);
    expect(callsByUrl.get(f.upstreamBare!) ?? []).toHaveLength(1);
  });

  it("fetches at most once when duplicate repo entries share a git-common-dir", async () => {
    const f = createRepoFixture({
      goneBranches: 0,
      advanceMain: true,
      duplicateWorktreeRepoEntry: true
    });
    const { observed, callsByUrl } = countNetworkCalls();

    const summary = await bulkSyncRepositories(observed, f.repos, {
      ...scheduled,
      operationId: "dup-common-dir",
      mode: "soft-pull"
    });

    expect(summary.results).toHaveLength(2);
    expect(git(f.local, "rev-parse", "refs/remotes/origin/main")).toBe(f.expectedMain);
    expect(callsByUrl.get(f.originBare) ?? []).toHaveLength(1);
  });

  it("coalesces multiple standard remotes sharing the exact same fetch URL into 1 network call", async () => {
    const f = createRepoFixture({
      goneBranches: 0,
      advanceMain: true,
      duplicateRemoteUrl: true
    });
    const { observed, callsByUrl } = countNetworkCalls();

    const summary = await bulkSyncRepositories(observed, f.repos, {
      ...scheduled,
      operationId: "dup-remote-url",
      mode: "soft-pull"
    });

    expect(summary.results[0]?.outcome).toBe("success");
    expect(git(f.local, "rev-parse", "refs/remotes/origin/main")).toBe(f.expectedMain);
    expect(git(f.local, "rev-parse", "refs/remotes/mirror/main")).toBe(f.expectedMain);
    expect(callsByUrl.get(f.originBare) ?? []).toHaveLength(1);
  });

  it("skips no-op retry fetch on first-time branch deletion and makes 1 call on the following cycle", async () => {
    const f = createRepoFixture({ goneBranches: 0, advanceMain: false });
    const dir = f.dir;
    // Create a tracked worktree whose remote branch is alive now, then delete it on origin (first-time deletion).
    git(f.originBare, "update-ref", "refs/heads/feat/just-deleted", f.expectedMain);
    git(f.local, "fetch", "origin", "feat/just-deleted");
    const wtPath = join(dir, "wt-just-deleted");
    git(f.local, "worktree", "add", "--track", "-b", "feat/just-deleted", wtPath, "origin/feat/just-deleted");
    f.repos[0]!.worktrees.push({ id: `${dir}-jd`, branch: "feat/just-deleted", path: wtPath });
    git(f.originBare, "update-ref", "-d", "refs/heads/feat/just-deleted");

    const run1 = countNetworkCalls();
    const s1 = await bulkSyncRepositories(run1.observed, f.repos, {
      ...scheduled,
      operationId: "first-delete-1",
      mode: "soft-pull"
    });
    expect(s1.results[0]?.outcome).toBe("success");
    expect(git(f.local, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/feat/just-deleted")).toBe("");
    // Run 1 hits fetch (missing ref) + ls-remote, and skips redundant 3rd fetch since main is unchanged.
    expect(run1.callsByUrl.get(f.originBare) ?? []).toHaveLength(2);

    // Run 2 (next 15-min cycle): gone branch is omitted; 1 single clean fetch.
    const run2 = countNetworkCalls();
    const s2 = await bulkSyncRepositories(run2.observed, f.repos, {
      ...scheduled,
      operationId: "first-delete-2",
      mode: "soft-pull"
    });
    expect(s2.results[0]?.outcome).toBe("success");
    expect(run2.callsByUrl.get(f.originBare) ?? []).toHaveLength(1);
  });

  it("property: arbitrary combinations of gone worktrees, fork defaults, duplicate URLs, and shared common dirs make at most 1 network call per URL", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          goneBranches: fc.integer({ min: 0, max: 2 }),
          advanceMain: fc.boolean(),
          customForkDefault: fc.boolean(),
          duplicateRemoteUrl: fc.boolean(),
          duplicateWorktreeRepoEntry: fc.boolean(),
          mode: fc.constantFrom("fetch" as const, "soft-pull" as const)
        }),
        async (shape) => {
          const f = createRepoFixture(shape);
          const { observed, callsByUrl } = countNetworkCalls();

          const summary = await bulkSyncRepositories(observed, f.repos, {
            ...scheduled,
            operationId: `prop-${seq}`,
            mode: shape.mode
          });

          expect(summary.results).toHaveLength(f.repos.length);
          expect(git(f.local, "rev-parse", `refs/remotes/origin/${f.defaultBranch}`)).toBe(f.expectedMain);
          if (shape.customForkDefault) {
            expect(git(f.local, "rev-parse", "refs/remotes/upstream/main")).toBe(f.expectedUpstreamMain);
          }
          if (shape.duplicateRemoteUrl) {
            expect(git(f.local, "rev-parse", `refs/remotes/mirror/${f.defaultBranch}`)).toBe(f.expectedMain);
          }
          for (const [url, calls] of callsByUrl) {
            expect(
              calls.length,
              `URL ${url} received ${calls.length} network calls: ${JSON.stringify(calls)}`
            ).toBeLessThanOrEqual(1);
          }
        }
      ),
      { numRuns: process.platform === "win32" ? 6 : 10 }
    );
  });
});

describe("multi-window and staggered-timer deduplication model (remote:bulkSync)", () => {
  const dbs: DB[] = [];

  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
    vi.clearAllMocks();
  });

  function setupTwoProfileFixture() {
    const db = openDatabase(":memory:");
    dbs.push(db);
    const profiles = new ProfileService(db);
    const p1 = profiles.create({ name: "Window 1", email: "w1@example.test", roots: [] }).id;
    const p2 = profiles.create({ name: "Window 2", email: "w2@example.test", roots: [] }).id;
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
      .run("r1", p1, "PwrGit", "/repos/PwrGit");
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
      .run("r2", p2, "PwrGit-alt", "/repos/PwrGit-alt");
    return { db, p1, p2 };
  }

  it("does not re-fetch the same repository when staggered automatic ticks fire seconds apart, while manual fetch always runs", async () => {
    const { db, p1 } = setupTwoProfileFixture();
    let fetchCount = 0;
    vi.mocked(execGit).mockImplementation(async (args) => {
      if (args.includes("--show-ref-format")) return ok({ exitCode: 128, stdout: "", stderr: "" });
      if (args[0] === "remote") return ok({ exitCode: 0, stdout: "origin\n", stderr: "" });
      if (args[0] === "config") return ok({ exitCode: 0, stdout: "false\n", stderr: "" });
      if (args[0] === "for-each-ref") return ok({ exitCode: 0, stdout: "", stderr: "" });
      if (args[0] === "fetch") {
        fetchCount += 1;
        return ok({ exitCode: 0, stdout: "", stderr: "" });
      }
      return ok({ exitCode: 0, stdout: "", stderr: "" });
    });

    const bus = new CommandBus();
    registerBulkSyncHandlers(
      bus,
      db,
      { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() },
      new WorktreeOperationQueue()
    );

    // First automatic tick fetches the repository once.
    const auto1 = await bus.dispatch("remote:bulkSync", {
      profileId: p1,
      operationId: "auto-tick-1",
      mode: "fetch",
      automatic: true
    });
    expect(auto1.ok).toBe(true);
    expect(fetchCount).toBe(1);

    // Second automatic tick arrives right after (e.g., second window / reload):
    // must NOT hit the network again within the cooldown window.
    const auto2 = await bus.dispatch("remote:bulkSync", {
      profileId: p1,
      operationId: "auto-tick-2",
      mode: "fetch",
      automatic: true
    });
    expect(auto2.ok).toBe(true);
    expect(fetchCount).toBe(1);

    // Explicit user-initiated Fetch MUST always hit the network immediately.
    const manual = await bus.dispatch("remote:bulkSync", {
      profileId: p1,
      operationId: "manual-click-1",
      mode: "fetch"
    });
    expect(manual.ok).toBe(true);
    expect(fetchCount).toBe(2);

    // An automatic tick right after the manual Fetch must NOT re-fetch again.
    const auto3 = await bus.dispatch("remote:bulkSync", {
      profileId: p1,
      operationId: "auto-tick-3",
      mode: "fetch",
      automatic: true
    });
    expect(auto3.ok).toBe(true);
    expect(fetchCount).toBe(2);
  });

  it("property: any sequence of automatic and manual bulk syncs within one burst fetches each repo at most once automatically and always runs manual fetches", async () => {
    const commandArb = fc.array(
      fc.record({
        automatic: fc.boolean(),
        mode: fc.constantFrom("fetch" as const, "soft-pull" as const)
      }),
      { minLength: 2, maxLength: 8 }
    );

    await fc.assert(
      fc.asyncProperty(commandArb, async (commands) => {
        const { db, p1 } = setupTwoProfileFixture();
        let fetchCount = 0;
        vi.mocked(execGit).mockImplementation(async (args) => {
          if (args.includes("--show-ref-format")) return ok({ exitCode: 128, stdout: "", stderr: "" });
          if (args[0] === "remote") return ok({ exitCode: 0, stdout: "origin\n", stderr: "" });
          if (args[0] === "config") return ok({ exitCode: 0, stdout: "false\n", stderr: "" });
          if (args[0] === "for-each-ref") return ok({ exitCode: 0, stdout: "", stderr: "" });
          if (args[0] === "fetch") {
            fetchCount += 1;
            return ok({ exitCode: 0, stdout: "", stderr: "" });
          }
          return ok({ exitCode: 0, stdout: "", stderr: "" });
        });

        const bus = new CommandBus();
        registerBulkSyncHandlers(
          bus,
          db,
          { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() },
          new WorktreeOperationQueue()
        );

        let expectedFetches = 0;
        let fetchedInBurst = false;
        for (let i = 0; i < commands.length; i += 1) {
          const cmd = commands[i]!;
          const result = await bus.dispatch("remote:bulkSync", {
            profileId: p1,
            operationId: `cmd-${i}`,
            mode: cmd.mode,
            ...(cmd.automatic ? { automatic: true } : {})
          });
          expect(result.ok).toBe(true);
          if (!cmd.automatic) {
            expectedFetches += 1;
            fetchedInBurst = true;
          } else if (!fetchedInBurst) {
            expectedFetches += 1;
            fetchedInBurst = true;
          }
          expect(fetchCount).toBe(expectedFetches);
        }
      }),
      { numRuns: 30 }
    );
  });

  it("coalesces concurrent overlapping automatic syncs across two profiles sharing a physical git-common-dir and respects cooldown expiry", async () => {
    const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-cross-profile-")));
    try {
      const bare = join(tempRoot, "origin.git");
      const pub = join(tempRoot, "pub");
      const primary = join(tempRoot, "primary");
      const linked = join(tempRoot, "linked");
      git(tempRoot, "init", "--bare", "-b", "main", bare);
      git(tempRoot, "clone", bare, pub);
      git(pub, "config", "core.autocrlf", "false");
      writeFileSync(join(pub, "a.txt"), "1\n");
      git(pub, "add", ".");
      git(pub, "commit", "-m", "init");
      git(pub, "push", "-u", "origin", "main");
      git(tempRoot, "clone", bare, primary);
      git(primary, "worktree", "add", "-b", "side", linked);

      const db = openDatabase(":memory:");
      dbs.push(db);
      const profiles = new ProfileService(db);
      const p1 = profiles.create({ name: "P1", email: "p1@example.test", roots: [] }).id;
      const p2 = profiles.create({ name: "P2", email: "p2@example.test", roots: [] }).id;
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
        .run("r-p1", p1, "Repo", primary);
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
        .run("r-p2", p2, "RepoLinked", linked);

      let now = 1_000_000;
      const coordinator = new AutoFetchCoordinator({ now: () => now });
      let fetchStarts = 0;
      let releaseFirstFetch!: () => void;
      const firstFetchGate = new Promise<void>((resolveGate) => {
        releaseFirstFetch = resolveGate;
      });

      vi.mocked(execGit).mockImplementation(async (args, cwd, options) => {
        if (args[0] === "fetch") {
          fetchStarts += 1;
          if (fetchStarts === 1) await firstFetchGate;
        }
        return systemGit(args, cwd, options);
      });

      const bus = new CommandBus();
      registerBulkSyncHandlers(
        bus,
        db,
        { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() },
        new WorktreeOperationQueue(),
        undefined,
        undefined,
        undefined,
        undefined,
        coordinator
      );

      // Fire two overlapping automatic syncs from two different profiles sharing git-common-dir.
      const run1 = bus.dispatch("remote:bulkSync", {
        profileId: p1,
        operationId: "overlap-1",
        mode: "fetch",
        automatic: true
      });
      await vi.waitFor(() => expect(fetchStarts).toBe(1));
      const run2 = bus.dispatch("remote:bulkSync", {
        profileId: p2,
        operationId: "overlap-2",
        mode: "fetch",
        automatic: true
      });
      releaseFirstFetch();
      const [res1, res2] = await Promise.all([run1, run2]);
      expect(res1.ok).toBe(true);
      expect(res2.ok).toBe(true);
      // Both profiles shared one canonical git-common-dir -> exactly 1 fetch.
      expect(fetchStarts).toBe(1);

      // After the cooldown elapses (e.g. next 1-minute cadence tick), automatic sync fetches again.
      now += AUTO_FETCH_COOLDOWN_MS + 1;
      const res3 = await bus.dispatch("remote:bulkSync", {
        profileId: p2,
        operationId: "after-cooldown",
        mode: "fetch",
        automatic: true
      });
      expect(res3.ok).toBe(true);
      expect(fetchStarts).toBe(2);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("suppresses immediate RemoteTipChecker ambient polls after bulk sync while keeping direct hover/selection checks immediate", async () => {
    let now = 10_000;
    const checked: string[] = [];
    const tipChecker = new RemoteTipChecker({
      isFocused: () => true,
      now: () => now,
      repositoryFor: () => "r1",
      check: async (ids) => {
        checked.push(...ids);
        return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
      }
    });
    try {
      tipChecker.noteRepositoryChecked("r1");
      // Viewport reports visible worktree and periodic ticks run right after bulk sync.
      tipChecker.report(1, ["wt-1"]);
      tipChecker.tick();
      expect(checked).toEqual([]);

      // Direct user selection still bypasses repository freshness immediately.
      const direct = await tipChecker.request("wt-1", "selected").result;
      expect(direct).toEqual(ok({ status: "checked" }));
      expect(checked).toEqual(["wt-1"]);

      // After the visible interval passes, ambient tick checks normally again.
      now += REMOTE_VISIBLE_INTERVAL_MS + 1;
      tipChecker.tick();
      await vi.waitFor(() => expect(checked).toEqual(["wt-1", "wt-1"]));
    } finally {
      tipChecker.stop();
    }
  });
});

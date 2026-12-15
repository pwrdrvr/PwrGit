import { execFileSync } from "node:child_process";
import {
  existsSync,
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
import {
  AUTO_FETCH_COOLDOWN_MS,
  AutoFetchCoordinator,
  KNOWN_ABSENT_REF_TTL_MS,
  resolveCanonicalRepoKey
} from "./auto-fetch-coordinator";
import { execGit, type GitExec } from "./dugite";
import {
  REMOTE_AMBIENT_BUCKET_CAPACITY,
  REMOTE_CHECK_BACKOFF_STEPS_MS,
  REMOTE_SELECTED_FRESH_MS,
  REMOTE_VISIBLE_DEBOUNCE_MS,
  REMOTE_VISIBLE_INTERVAL_MS,
  RemoteTipChecker
} from "./remote-tip-checker";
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

  it("never substitutes another remote's tip when only a secondary URL matches", async () => {
    const f = createRepoFixture({ goneBranches: 0, advanceMain: true, duplicateRemoteUrl: true });
    const other = join(f.dir, "other.git");
    git(f.dir, "clone", "--bare", f.originBare, other);
    const otherHead = seedBareCommit(other, "main", "mirror only", f.expectedMain);
    git(f.local, "remote", "set-url", "mirror", other);
    git(f.local, "remote", "set-url", "--add", "mirror", f.originBare);
    expect(git(f.local, "remote", "get-url", "mirror")).toBe(other);
    const { observed, callsByUrl } = countNetworkCalls();
    await bulkSyncRepositories(observed, f.repos, { operationId: "different-first", mode: "soft-pull" });
    expect(git(f.local, "rev-parse", "refs/remotes/mirror/main")).toBe(otherHead);
    expect(git(f.local, "rev-parse", "mirror-track")).toBe(otherHead);
    expect(git(f.local, "rev-parse", "main")).toBe(f.expectedMain);
    expect(callsByUrl.get(other)).toHaveLength(1);
  });

  it("does not roll back a newer mirror fetch between review and the local mirror update", async () => {
    const f = createRepoFixture({ goneBranches: 0, advanceMain: true, duplicateRemoteUrl: true });
    const newer = git(f.originBare, "commit-tree", "main^{tree}", "-p", "main", "-m", "concurrent advance");
    let raced = false;
    const interleave: GitExec = (args, cwd, options) => {
      if (!raced && args[0] === "update-ref" && String(options?.input).includes("refs/remotes/mirror/main")) {
        raced = true;
        git(f.originBare, "update-ref", "refs/heads/main", newer);
        git(f.local, "fetch", "mirror");
      }
      return systemGit(args, cwd, options);
    };
    await bulkSyncRepositories(interleave, f.repos, { operationId: "mirror-race", mode: "soft-pull" });
    expect(raced).toBe(true);
    expect(git(f.local, "rev-parse", "refs/remotes/mirror/main")).toBe(newer);
    expect(git(f.local, "rev-parse", "mirror-track")).toBe(newer);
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

  const mockConfig = (args: readonly string[]) => ok({ exitCode: 0, stdout: args.includes("--show-scope")
    ? "local\0file:config\0remote.origin.url\n/server\0local\0file:config\0remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0"
    : "false\n", stderr: "" });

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
    db.exec("INSERT INTO tracked_branches VALUES ('r1', 'origin', 'main')");
    return { db, p1, p2 };
  }

  it("does not re-fetch the same repository when staggered automatic ticks fire seconds apart, while manual fetch always runs", async () => {
    const { db, p1 } = setupTwoProfileFixture();
    let fetchCount = 0;
    vi.mocked(execGit).mockImplementation(async (args) => {
      if (args.includes("--show-ref-format")) return ok({ exitCode: 128, stdout: "", stderr: "" });
      if (args[0] === "remote") return ok({ exitCode: 0, stdout: "origin\n", stderr: "" });
      if (args[0] === "symbolic-ref") return ok({ exitCode: 1, stdout: "", stderr: "" });
      if (args[0] === "config") return mockConfig(args);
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
          if (args[0] === "symbolic-ref") return ok({ exitCode: 1, stdout: "", stderr: "" });
          if (args[0] === "config") return mockConfig(args);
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
      git(primary, "worktree", "add", "--track", "-b", "side", linked, "origin/main");

      const db = openDatabase(":memory:");
      dbs.push(db);
      const profiles = new ProfileService(db);
      const p1 = profiles.create({ name: "P1", email: "p1@example.test", roots: [] }).id;
      const p2 = profiles.create({ name: "P2", email: "p2@example.test", roots: [] }).id;
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
        .run("r-p1", p1, "Repo", primary);
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
        .run("r-p2", p2, "RepoLinked", linked);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, ?, ?, ?, 1)")
        .run("wt-p1", "r-p1", "main", primary);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, ?, ?, ?, 1)")
        .run("wt-p2", "r-p2", "side", linked);
      db.exec("INSERT INTO tracked_branches VALUES ('r-p1', 'origin', 'main'), ('r-p2', 'origin', 'main')");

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

  it("preserves leader fetch failures and case-folding collision guards on coalesced and cooldown soft-pull", async () => {
    const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-coalesce-safety-")));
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
      const base = git(pub, "rev-parse", "HEAD");
      git(pub, "push", "-u", "origin", "main");
      git(tempRoot, "clone", bare, primary);
      git(primary, "worktree", "add", "--track", "-b", "side", linked, "origin/main");

      // Advance origin/main and update primary's remote-tracking ref without moving HEAD,
      // then fail the leader fetch: coalesced soft-pull must NOT fast-forward or claim up_to_date.
      writeFileSync(join(pub, "a.txt"), "2\n");
      git(pub, "add", ".");
      git(pub, "commit", "-m", "advance");
      git(pub, "push", "origin", "main");
      git(primary, "fetch", "origin");

      let releaseLeader!: () => void;
      const leaderGate = new Promise<void>((resolveGate) => {
        releaseLeader = resolveGate;
      });
      let fetchCalls = 0;
      const failingGit: GitExec = async (args, cwd, options) => {
        if (args[0] === "fetch") {
          fetchCalls += 1;
          if (fetchCalls === 1) await leaderGate;
          return ok({ exitCode: 128, stdout: "", stderr: "fatal: unable to access remote" });
        }
        return systemGit(args, cwd, options);
      };

      const coordinator = new AutoFetchCoordinator();
      const run1 = bulkSyncRepositories(
        failingGit,
        [{ id: "r1", name: "Repo", path: primary, worktrees: [{ id: "wt1", branch: "main", path: primary }] }],
        { ...scheduled, operationId: "fail-leader", mode: "soft-pull", fetchCoordinator: coordinator }
      );
      await vi.waitFor(() => expect(fetchCalls).toBe(1));
      const run2 = bulkSyncRepositories(
        failingGit,
        [{ id: "r2", name: "RepoLinked", path: linked, worktrees: [{ id: "wt2", branch: "side", path: linked }] }],
        { ...scheduled, operationId: "fail-coalesced", mode: "soft-pull", fetchCoordinator: coordinator }
      );
      releaseLeader();
      const [s1, s2] = await Promise.all([run1, run2]);

      expect(fetchCalls).toBe(1);
      expect(s1.results[0]?.remotes[0]?.outcome).toBe("failed");
      expect(s2.results[0]?.remotes[0]?.outcome).toBe("failed");
      expect(s2.results[0]?.worktrees[0]).toMatchObject({
        outcome: "skipped",
        reason: "fetch_failed"
      });
      // Linked checkout must NOT have fast-forwarded against stale/unverified refs.
      expect(git(linked, "rev-parse", "HEAD")).toBe(base);

      // Case-folding collision guard: if the filesystem folds ref case, a coalesced
      // soft-pull must still block the colliding branch with `ref_case_collision`.
      writeFileSync(join(tempRoot, "CaseProbe"), "");
      if (existsSync(join(tempRoot, "caseprobe"))) {
        const cDir = join(tempRoot, "case-repo");
        const cBare = join(cDir, "origin.git");
        const cPub = join(cDir, "pub");
        const cLocal = join(cDir, "local");
        git(tempRoot, "init", "--bare", "-b", "main", cBare);
        git(cDir, "clone", cBare, cPub);
        git(cPub, "config", "core.autocrlf", "false");
        git(cPub, "commit", "--allow-empty", "-m", "base");
        const cBase = git(cPub, "rev-parse", "HEAD");
        git(cPub, "push", "-u", "origin", "main");
        git(cPub, "branch", "team/feature", cBase);
        git(cPub, "push", "origin", "team/feature");
        git(cDir, "-c", "init.defaultRefFormat=files", "clone", cBare, cLocal);
        git(cLocal, "update-ref", "-d", "refs/remotes/origin/team/feature");
        git(cLocal, "update-ref", "refs/remotes/origin/Team/other", cBase);
        const featWt = join(cDir, "feat-wt");
        git(cLocal, "worktree", "add", "-b", "feat", featWt, cBase);
        git(featWt, "config", "branch.feat.remote", "origin");
        git(featWt, "config", "branch.feat.merge", "refs/heads/team/feature");

        let releaseCaseLeader!: () => void;
        const caseGate = new Promise<void>((resolveGate) => {
          releaseCaseLeader = resolveGate;
        });
        let caseFetches = 0;
        const gatedGit: GitExec = async (args, cwd, options) => {
          if (args[0] === "fetch") {
            caseFetches += 1;
            if (caseFetches === 1) await caseGate;
          }
          return systemGit(args, cwd, options);
        };
        const caseCoord = new AutoFetchCoordinator();
        const cRun1 = bulkSyncRepositories(
          gatedGit,
          [{
            id: "c1", name: "Case", path: cLocal,
            worktrees: [
              { id: "c-wt1", branch: "main", path: cLocal },
              { id: "c-wt2", branch: "feat", path: featWt }
            ]
          }],
          { operationId: "case-leader", mode: "soft-pull", fetchCoordinator: caseCoord }
        );
        await vi.waitFor(() => expect(caseFetches).toBe(1));
        const cRun2 = bulkSyncRepositories(
          gatedGit,
          [{
            id: "c2", name: "CaseSibling", path: featWt,
            worktrees: [{ id: "c-wt2-dup", branch: "feat", path: featWt }]
          }],
          { ...scheduled, operationId: "case-coalesced", mode: "soft-pull", fetchCoordinator: caseCoord }
        );
        releaseCaseLeader();
        const [cs1, cs2] = await Promise.all([cRun1, cRun2]);
        expect(caseFetches).toBe(1);
        expect(cs1.results[0]?.remotes[0]?.heldBackBranches).toEqual(["team/feature"]);
        expect(cs2.results[0]?.remotes[0]?.heldBackBranches).toEqual(["team/feature"]);
        expect(cs2.results[0]?.worktrees[0]).toMatchObject({
          outcome: "skipped",
          reason: "ref_case_collision"
        });
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("refreshes DB, branch index, identity, and RemoteTipChecker for coalesced and cooldown sibling profiles", async () => {
    const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-sibling-refresh-")));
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
      git(primary, "worktree", "add", "--track", "-b", "side", linked, "origin/main");

      // Push a new commit to origin so the leader observes refsChanged === true.
      writeFileSync(join(pub, "a.txt"), "2\n");
      git(pub, "add", ".");
      git(pub, "commit", "-m", "new commit");
      git(pub, "push", "origin", "main");

      const db = openDatabase(":memory:");
      dbs.push(db);
      const profiles = new ProfileService(db);
      const p1 = profiles.create({ name: "P1", email: "p1@example.test", roots: [] }).id;
      const p2 = profiles.create({ name: "P2", email: "p2@example.test", roots: [] }).id;
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
        .run("r-p1", p1, "Repo", primary);
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
        .run("r-p2", p2, "RepoLinked", linked);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, ?, ?, ?, 1)")
        .run("wt-p1", "r-p1", "main", primary);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, ?, ?, ?, 1)")
        .run("wt-p2", "r-p2", "side", linked);
      db.exec("INSERT INTO tracked_branches VALUES ('r-p1', 'origin', 'main'), ('r-p2', 'origin', 'main')");

      let now = 1_000_000;
      const coordinator = new AutoFetchCoordinator({ now: () => now });
      const canonical = resolveCanonicalRepoKey(primary);
      const tipChecked: string[] = [];
      const tipChecker = new RemoteTipChecker({
        isFocused: () => true,
        now: () => now,
        keyFor: (id) => (id === "wt-p1" ? `${id}\0main` : `${id}\0side`),
        repositoryFor: (id) => (id === "wt-p1" ? "r-p1" : "r-p2"),
        resolveRepository: (repo) =>
          repo === "r-p1" || repo === "r-p2" ? canonical : repo,
        isExternalSyncActive: (key) => coordinator.isFetchInFlight(key),
        check: async (ids) => {
          tipChecked.push(...ids);
          return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
        }
      });
      // Mark the canonical repo as interacted so the test specifically proves bulk-sync
      // freshness (not untouched-repo gating) suppresses immediate ambient polls.
      tipChecker.noteUserInteraction("r-p1");

      const refreshIdentity = vi.fn();
      const refreshRepoRemoteBranches = vi.fn().mockResolvedValue(ok(undefined));
      const refreshRepoWorktrees = vi.fn().mockResolvedValue(undefined);
      let fetchStarts = 0;
      vi.mocked(execGit).mockImplementation(async (args, cwd, options) => {
        if (args[0] === "fetch") fetchStarts += 1;
        return systemGit(args, cwd, options);
      });

      const bus = new CommandBus();
      registerBulkSyncHandlers(
        bus,
        db,
        { refreshWorktree: vi.fn(), refreshRepoWorktrees },
        new WorktreeOperationQueue(),
        { refreshRepoRemoteBranches },
        refreshIdentity,
        undefined,
        undefined,
        coordinator,
        tipChecker
      );

      try {
        // Profile 1 fetches new commits -> leader refreshes r-p1.
        const res1 = await bus.dispatch("remote:bulkSync", {
          profileId: p1,
          operationId: "leader-new-commits",
          mode: "fetch",
          automatic: true
        });
        expect(res1.ok).toBe(true);
        expect(fetchStarts).toBe(1);
        expect(refreshIdentity).toHaveBeenCalledWith("r-p1");
        expect(refreshRepoRemoteBranches).toHaveBeenCalledWith("r-p1");
        expect(refreshRepoWorktrees).toHaveBeenCalledWith("r-p1");

        // Profile 2 hits cooldown right after -> 0 extra fetches, YET r-p2 STILL
        // refreshes its SQLite branch index, worktrees, and identity because the
        // shared `.git` ref generation advanced!
        const res2 = await bus.dispatch("remote:bulkSync", {
          profileId: p2,
          operationId: "sibling-cooldown",
          mode: "fetch",
          automatic: true
        });
        expect(res2.ok).toBe(true);
        expect(fetchStarts).toBe(1);
        expect(refreshIdentity).toHaveBeenCalledWith("r-p2");
        expect(refreshRepoRemoteBranches).toHaveBeenCalledWith("r-p2");
        expect(refreshRepoWorktrees).toHaveBeenCalledWith("r-p2");

        // Real bulk-sync wiring suppressed RemoteTipChecker ambient polls for BOTH
        // leader (r-p1) and coalesced/cooldown sibling (r-p2), AND immediate selection
        // skips redundant SSH because bulk sync just synced wt-p2's branch.
        tipChecker.report(1, ["wt-p1", "wt-p2"]);
        tipChecker.tick();
        expect(await tipChecker.request("wt-p2", "selected").result).toEqual(ok({ status: "checked" }));
        expect(tipChecked).toEqual([]);

        // Once the selected freshness window passes, direct selection checks wt-p2.
        now += REMOTE_SELECTED_FRESH_MS + 1;
        const direct = await tipChecker.request("wt-p2", "selected").result;
        expect(direct).toEqual(ok({ status: "checked" }));
        expect(tipChecked).toEqual(["wt-p2"]);

        // Once the ambient interval passes, ambient polling resumes for the canonical batch.
        now += REMOTE_VISIBLE_INTERVAL_MS + 1;
        tipChecker.tick();
        await vi.waitFor(() => expect(tipChecked).toEqual(["wt-p2", "wt-p1", "wt-p2"]));
      } finally {
        tipChecker.stop();
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("wires AutoFetchCoordinator.isFetchInFlight and onRepoSyncStart -> noteSyncStarted without burning tokens, and refuses freshness on partial failures", async () => {
    const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-sync-yield-wire-")));
    try {
      const originBare = join(tempRoot, "origin.git");
      const upstreamBare = join(tempRoot, "upstream.git");
      const pub = join(tempRoot, "pub");
      const local = join(tempRoot, "local");
      git(tempRoot, "init", "--bare", "-b", "main", originBare);
      git(tempRoot, "init", "--bare", "-b", "main", upstreamBare);
      git(tempRoot, "clone", originBare, pub);
      git(pub, "config", "core.autocrlf", "false");
      writeFileSync(join(pub, "a.txt"), "1\n");
      git(pub, "add", ".");
      git(pub, "commit", "-m", "init");
      git(pub, "push", "-u", "origin", "main");
      git(pub, "remote", "add", "upstream", upstreamBare);
      git(pub, "push", "upstream", "main");
      git(tempRoot, "clone", originBare, local);
      git(local, "remote", "add", "upstream", upstreamBare);
      git(local, "fetch", "upstream");

      const db = openDatabase(":memory:");
      dbs.push(db);
      const profiles = new ProfileService(db);
      const profileId = profiles.create({ name: "Main", email: "m@example.test", roots: [] }).id;
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
        .run("r-main", profileId, "Local", local);
      db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES (?, ?, ?, ?, 1)")
        .run("wt-main", "r-main", "main", local);
      db.exec("INSERT INTO tracked_branches VALUES ('r-main', 'origin', 'main'), ('r-main', 'upstream', 'main')");

      let now = 1_000_000;
      const canonical = resolveCanonicalRepoKey(local);
      const coordinator = new AutoFetchCoordinator({ now: () => now });
      const checked: string[] = [];
      const tipChecker = new RemoteTipChecker({
        isFocused: () => true,
        now: () => now,
        keyFor: (id) => `${id}\0main`,
        repositoryFor: (id) => (id === "wt-main" ? "r-main" : `repo-${id}`),
        resolveRepository: (repo) => (repo === "r-main" ? canonical : repo),
        isExternalSyncActive: (key) => coordinator.isFetchInFlight(key),
        check: async (ids) => {
          checked.push(...ids);
          return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
        }
      });

      let fetchStartedResolve!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { fetchStartedResolve = resolve; });
      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
      let failUpstream = true;

      vi.mocked(execGit).mockImplementation(async (args, cwd, options) => {
        if (args[0] === "fetch") {
          const remote = networkTargetRemote(args);
          if (remote === "origin") {
            fetchStartedResolve();
            await fetchGate;
          }
          if (remote === "upstream" && failUpstream) {
            return ok({ exitCode: 128, stdout: "", stderr: "fatal: transient upstream outage" });
          }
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
        coordinator,
        tipChecker
      );

      try {
        // Queue a debouncing ambient check on r-main before bulk sync starts.
        tipChecker.noteUserInteraction("repo-other-1");
        tipChecker.noteUserInteraction("repo-other-2");
        tipChecker.noteUserInteraction("repo-other-3");
        tipChecker.noteUserInteraction("r-main");
        const debouncing = tipChecker.request("wt-main", "periodic");

        const syncPromise = bus.dispatch("remote:bulkSync", {
          profileId,
          operationId: "in-flight-yield",
          mode: "fetch",
          automatic: true
        });
        await fetchStarted;

        // 1. onRepoSyncStart -> noteSyncStarted cancelled the debouncing ambient check.
        expect(await debouncing.result).toEqual(ok({ status: "superseded" }));
        // 2. AutoFetchCoordinator.isFetchInFlight is true while bulk fetch runs.
        expect(coordinator.isFetchInFlight(canonical)).toBe(true);
        // 3. Ambient tick yields for wt-main WITHOUT burning any of the 3 ambient tokens,
        //    so all 3 other interacted repos run in this burst.
        tipChecker.report(1, ["wt-main", "other-1", "other-2", "other-3"]);
        tipChecker.tick();
        await vi.waitFor(() =>
          expect(checked).toHaveLength(REMOTE_AMBIENT_BUCKET_CAPACITY),
          { timeout: REMOTE_VISIBLE_DEBOUNCE_MS + 2_000 }
        );
        expect(checked).not.toContain("wt-main");

        // Let bulk sync finish with partial failure (origin ok, upstream failed).
        releaseFetch();
        const res = await syncPromise;
        expect(res.ok).toBe(true);
        expect(coordinator.isFetchInFlight(canonical)).toBe(false);

        // 4. Because upstream failed, bulk-sync-handlers must NOT mark wt-main fresh:
        //    selecting wt-main immediately probes the remote instead of falsely returning checked.
        checked.length = 0;
        expect(await tipChecker.request("wt-main", "selected").result).toEqual(ok({ status: "checked" }));
        expect(checked).toEqual(["wt-main"]);

        // 5. Clean unchanged leader + coalesced sibling does not double-advance backoff.
        failUpstream = false;
        now += REMOTE_SELECTED_FRESH_MS + 1;
        coordinator.clearCooldown(local);
        const cleanLeader = await bus.dispatch("remote:bulkSync", {
          profileId,
          operationId: "clean-leader",
          mode: "fetch",
          automatic: true
        });
        expect(cleanLeader.ok).toBe(true);
        now += 10_000;
        const cleanCooldown = await bus.dispatch("remote:bulkSync", {
          profileId,
          operationId: "clean-cooldown",
          mode: "fetch",
          automatic: true
        });
        expect(cleanCooldown.ok).toBe(true);

        // Backoff is at step 1 (5m from cleanLeader, NOT step 2 / 15m).
        checked.length = 0;
        now += REMOTE_CHECK_BACKOFF_STEPS_MS[1] - 10_000 + 1;
        tipChecker.report(1, ["wt-main"]);
        tipChecker.tick();
        await vi.waitFor(() => expect(checked).toEqual(["wt-main"]), {
          timeout: REMOTE_VISIBLE_DEBOUNCE_MS + 2_000
        });
      } finally {
        releaseFetch?.();
        tipChecker.stop();
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("tracks cooldown per remote so partial failures and single-remote manual fetches never suppress unfetched remotes", async () => {
    const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-per-remote-cooldown-")));
    try {
      const originBare = join(tempRoot, "origin.git");
      const upstreamBare = join(tempRoot, "upstream.git");
      const pub = join(tempRoot, "pub");
      const local = join(tempRoot, "local");
      git(tempRoot, "init", "--bare", "-b", "main", originBare);
      git(tempRoot, "init", "--bare", "-b", "main", upstreamBare);
      git(tempRoot, "clone", originBare, pub);
      git(pub, "config", "core.autocrlf", "false");
      writeFileSync(join(pub, "a.txt"), "1\n");
      git(pub, "add", ".");
      git(pub, "commit", "-m", "init");
      git(pub, "push", "-u", "origin", "main");
      git(pub, "remote", "add", "upstream", upstreamBare);
      git(pub, "push", "upstream", "main");
      git(tempRoot, "clone", originBare, local);
      git(local, "remote", "add", "upstream", upstreamBare);
      git(local, "fetch", "upstream");

      let now = 1_000_000;
      const coordinator = new AutoFetchCoordinator({ now: () => now });
      let failUpstream = true;
      const fetchedRemotes: string[] = [];
      const gitMock: GitExec = async (args, cwd, options) => {
        if (args[0] === "fetch") {
          const remote = networkTargetRemote(args);
          fetchedRemotes.push(remote);
          if (remote === "upstream" && failUpstream) {
            return ok({ exitCode: 128, stdout: "", stderr: "fatal: transient upstream outage" });
          }
        }
        return systemGit(args, cwd, options);
      };

      const repoInput: BulkSyncRepoInput = {
        id: "multi",
        name: "multi",
        path: local,
        worktrees: [{ id: "wt", branch: "main", path: local }]
      };

      // 1. Automatic run: origin succeeds, upstream fails.
      const s1 = await bulkSyncRepositories(gitMock, [repoInput], {
        ...scheduled,
        operationId: "partial-1",
        mode: "fetch",
        fetchCoordinator: coordinator
      });
      expect(s1.results[0]?.remotes.find((r) => r.remote === "origin")?.outcome).toBe("fetched");
      expect(s1.results[0]?.remotes.find((r) => r.remote === "upstream")?.outcome).toBe("failed");
      expect(fetchedRemotes).toEqual(["origin", "upstream"]);

      // 2. Immediate retry within cooldown: origin is skipped (fresh), upstream IS retried!
      fetchedRemotes.length = 0;
      failUpstream = false;
      const s2 = await bulkSyncRepositories(gitMock, [repoInput], {
        ...scheduled,
        operationId: "partial-2",
        mode: "fetch",
        fetchCoordinator: coordinator
      });
      expect(s2.results[0]?.remotes.find((r) => r.remote === "origin")?.reason).toBe("unchanged");
      expect(s2.results[0]?.remotes.find((r) => r.remote === "upstream")?.outcome).toBe("fetched");
      expect(fetchedRemotes).toEqual(["upstream"]);

      // 3. After cooldown expires, single-remote manual fetch of `origin` ONLY suppresses `origin`,
      //    never `upstream`.
      now += AUTO_FETCH_COOLDOWN_MS + 1;
      coordinator.recordManualFetch(local, { remoteNames: ["origin"], clearKnownAbsent: true });
      fetchedRemotes.length = 0;
      await bulkSyncRepositories(gitMock, [repoInput], {
        ...scheduled,
        operationId: "after-single-manual",
        mode: "fetch",
        fetchCoordinator: coordinator
      });
      expect(fetchedRemotes).toEqual(["upstream"]);

      // 4. Full manual fetch (`allRemotes: true`) suppresses both remotes within cooldown.
      now += AUTO_FETCH_COOLDOWN_MS + 1;
      coordinator.recordManualFetch(local, { allRemotes: true, clearKnownAbsent: true });
      fetchedRemotes.length = 0;
      await bulkSyncRepositories(gitMock, [repoInput], {
        ...scheduled,
        operationId: "after-all-manual",
        mode: "fetch",
        fetchCoordinator: coordinator
      });
      expect(fetchedRemotes).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("caches confirmed-absent targets across shared coordinator runs and invalidates on URL change, TTL, manual fetch, and resumeAutomaticSync", async () => {
    const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-absent-cache-")));
    try {
      const bare = join(tempRoot, "origin.git");
      const pub = join(tempRoot, "pub");
      const local = join(tempRoot, "local");
      git(tempRoot, "init", "--bare", "-b", "main", bare);
      git(tempRoot, "clone", bare, pub);
      git(pub, "config", "core.autocrlf", "false");
      writeFileSync(join(pub, "a.txt"), "1\n");
      git(pub, "add", ".");
      git(pub, "commit", "-m", "init");
      git(pub, "push", "-u", "origin", "main");
      git(tempRoot, "clone", bare, local);
      // Configure a tracking ref that does NOT exist on origin, in manual soft-pull
      // (where `skipGoneUpstreams` is false, so `knownAbsent` alone skips it on run 2).
      const wtPath = join(tempRoot, "wt-missing");
      git(local, "worktree", "add", "-b", "ghost", wtPath);
      git(wtPath, "config", "branch.ghost.remote", "origin");
      git(wtPath, "config", "branch.ghost.merge", "refs/heads/never-existed");

      let now = 5_000_000;
      const coordinator = new AutoFetchCoordinator({ now: () => now });
      const calls: string[] = [];
      const observed: GitExec = (args, cwd, options) => {
        if (isNetworkCommand(args)) calls.push(args[0]!);
        return systemGit(args, cwd, options);
      };
      const repoInput: BulkSyncRepoInput = {
        id: "r-absent",
        name: "absent",
        path: local,
        worktrees: [
          { id: "w1", branch: "main", path: local },
          { id: "w2", branch: "ghost", path: wtPath }
        ]
      };

      // Manual soft-pull #1: discovers `refs/heads/never-existed` is absent via ls-remote and caches it.
      await bulkSyncRepositories(observed, [repoInput], {
        operationId: "absent-1",
        mode: "soft-pull",
        fetchCoordinator: coordinator
      });
      expect(calls).toEqual(["fetch", "ls-remote"]);

      // Manual soft-pull #2: `knownAbsent` omits `refs/heads/never-existed` -> 1 clean fetch, 0 ls-remote.
      calls.length = 0;
      await bulkSyncRepositories(observed, [repoInput], {
        operationId: "absent-2",
        mode: "soft-pull",
        fetchCoordinator: coordinator
      });
      expect(calls).toEqual(["fetch"]);

      // Clearing knownAbsent (e.g. after manual full Fetch or Push) re-probes it.
      coordinator.clearKnownAbsent(local);
      calls.length = 0;
      await bulkSyncRepositories(observed, [repoInput], {
        operationId: "absent-after-clear",
        mode: "soft-pull",
        fetchCoordinator: coordinator
      });
      expect(calls).toEqual(["fetch", "ls-remote"]);

      // TTL expiry also invalidates the absent entry.
      now += KNOWN_ABSENT_REF_TTL_MS + 1;
      calls.length = 0;
      await bulkSyncRepositories(observed, [repoInput], {
        operationId: "absent-after-ttl",
        mode: "soft-pull",
        fetchCoordinator: coordinator
      });
      expect(calls).toEqual(["fetch", "ls-remote"]);

      // Changing the remote URL also invalidates the cached absent entry.
      const bare2 = join(tempRoot, "origin2.git");
      git(tempRoot, "clone", "--bare", bare, bare2);
      git(local, "remote", "set-url", "origin", bare2);
      calls.length = 0;
      await bulkSyncRepositories(observed, [repoInput], {
        operationId: "absent-after-url-change",
        mode: "soft-pull",
        fetchCoordinator: coordinator
      });
      expect(calls).toEqual(["fetch", "ls-remote"]);

      // `remote:resumeAutomaticSync` clears cooldown so an immediate automatic sync runs.
      now += AUTO_FETCH_COOLDOWN_MS + 1;
      const db = openDatabase(":memory:");
      dbs.push(db);
      const profiles = new ProfileService(db);
      const p1 = profiles.create({ name: "Resume", email: "r@example.test", roots: [] }).id;
      db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r-res', ?, 'local', ?)")
        .run(p1, local);
      db.exec("INSERT INTO tracked_branches VALUES ('r-res', 'origin', 'main')");
      let busFetches = 0;
      vi.mocked(execGit).mockImplementation(async (args, cwd, options) => {
        if (args[0] === "fetch") busFetches += 1;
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
      await bus.dispatch("remote:bulkSync", {
        profileId: p1,
        operationId: "before-pause",
        mode: "fetch",
        automatic: true
      });
      expect(busFetches).toBe(1);
      await bus.dispatch("remote:pauseAutomaticSync", { profileId: p1, repoId: "r-res" });
      await bus.dispatch("remote:resumeAutomaticSync", { profileId: p1, repoId: "r-res" });
      await bus.dispatch("remote:bulkSync", {
        profileId: p1,
        operationId: "after-resume",
        mode: "fetch",
        automatic: true
      });
      expect(busFetches).toBe(2);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

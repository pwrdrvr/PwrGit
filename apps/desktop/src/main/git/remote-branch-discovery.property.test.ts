import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isMergeQueueBranchName } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { openDatabase } from "../persistence/db";
import { createSystemGit } from "./test-support/system-git";
import {
  ADVERTISED_BRANCH_CACHE_TTL_MS,
  AdvertisedBranchCache,
  discoverRemoteBranches,
  fetchSingleRemoteBranch,
  resolveTrackingDestination,
  selectUnfetchedAdvertisedBranches
} from "./remote-branch-discovery";
import { standardFetchMapping } from "./bulk-fetch-collisions";
import { switchBranch } from "./git-service";
import { registerRemoteHandlers } from "./remote-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { AutoFetchCoordinator } from "./auto-fetch-coordinator";
import type { GitExec } from "./dugite";

vi.mock("../ipc", () => ({
  emitEvent: vi.fn()
}));

const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "Never",
  GIT_AUTHOR_NAME: "Discovery Test",
  GIT_AUTHOR_EMAIL: "discovery@example.test",
  GIT_COMMITTER_NAME: "Discovery Test",
  GIT_COMMITTER_EMAIL: "discovery@example.test"
};
const systemGit = createSystemGit({ env });
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();

const oid = (hex: string): string => hex.padEnd(40, "a").slice(0, 40);

const branchNameArb = fc
  .array(
    fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}$/),
    { minLength: 1, maxLength: 3 }
  )
  .map((parts) => parts.join("/"));

describe("selectUnfetchedAdvertisedBranches (properties)", () => {
  it("returns exactly the unfetched, mapped, non-merge-queue remote heads matching query", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(branchNameArb, { minLength: 0, maxLength: 15 }),
        fc.uniqueArray(branchNameArb, { minLength: 0, maxLength: 15 }),
        fc.constantFrom("", "codex", "m5", "main", "feature", "a"),
        fc.integer({ min: 1, max: 20 }),
        (remoteBranches, localOnlySubset, query, limit) => {
          const remote = {
            name: "origin",
            fetchSpecs: [standardFetchMapping("origin")],
            standardMapping: true
          };
          const heads = new Map<string, string>();
          remoteBranches.forEach((branch, index) => {
            heads.set(`refs/heads/${branch}`, oid(index.toString(16)));
          });
          // Add a GitHub merge-queue branch that must always be excluded.
          heads.set("refs/heads/gh-readonly-queue/main/pr-1-abc", oid("f"));
          const fetchedSet = new Set(
            localOnlySubset.map((branch) => `refs/remotes/origin/${branch}`)
          );

          const result = selectUnfetchedAdvertisedBranches({
            remotes: [{ remote, heads }],
            localTrackingRefs: fetchedSet,
            query,
            limit
          });

          const expectedAll = remoteBranches
            .filter(
              (name) =>
                !isMergeQueueBranchName(name) &&
                !fetchedSet.has(`refs/remotes/origin/${name}`)
            )
            .sort((a, b) => a.localeCompare(b));
          const needle = query.trim().toLowerCase();
          const expectedMatching =
            needle === ""
              ? expectedAll
              : expectedAll.filter((name) =>
                  `origin/${name}`.toLowerCase().includes(needle)
                );

          expect(result.unfetchedTotal).toBe(expectedAll.length);
          expect(result.total).toBe(expectedMatching.length);
          expect(result.rows.map((row) => row.name)).toEqual(
            expectedMatching.slice(0, limit)
          );
          for (const row of result.rows) {
            expect(row.trackingRef).toBe(`refs/remotes/origin/${row.name}`);
            expect(fetchedSet.has(row.trackingRef!)).toBe(false);
          }
        }
      )
    );
  });

  it("honors custom positive and negative fetch refspecs", () => {
    const remote = {
      name: "origin",
      fetchSpecs: [
        "+refs/heads/codex/*:refs/remotes/origin/codex/*",
        "^refs/heads/codex/private/*"
      ],
      standardMapping: false
    };
    expect(resolveTrackingDestination(remote, "codex/m5-navigation-traffic")).toBe(
      "refs/remotes/origin/codex/m5-navigation-traffic"
    );
    expect(resolveTrackingDestination(remote, "codex/private/secret")).toBeUndefined();
    expect(resolveTrackingDestination(remote, "main")).toBeUndefined();
  });
});

describe("remote branch discovery & single-branch fetch (real-Git oracle)", () => {
  let rootDir: string;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "pwrgit-discovery-oracle-"));
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function createBareAndClones(name: string) {
    const base = join(rootDir, name);
    const bare = join(base, "origin.git");
    const publisher = join(base, "publisher");
    const local = join(base, "local");
    execFileSync("git", ["init", "--bare", bare], { env, stdio: "ignore" });
    execFileSync("git", ["clone", bare, publisher], { env, stdio: "ignore" });
    git(publisher, "checkout", "-b", "main");
    writeFileSync(join(publisher, "README.md"), "initial\n");
    git(publisher, "add", "README.md");
    git(publisher, "commit", "-m", "initial");
    git(publisher, "push", "-u", "origin", "main");
    git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
    execFileSync("git", ["clone", bare, local], { env, stdio: "ignore" });
    return { bare, publisher, local };
  }

  function pushNewBranch(publisher: string, branch: string, content: string): string {
    git(publisher, "checkout", "-B", branch, "main");
    writeFileSync(join(publisher, `${branch.replace(/\//g, "_")}.txt`), content);
    git(publisher, "add", ".");
    git(publisher, "commit", "-m", `add ${branch}`);
    const sha = git(publisher, "rev-parse", "HEAD");
    git(publisher, "push", "origin", `HEAD:refs/heads/${branch}`);
    return sha;
  }

  it("discovers newly pushed origin/codex/m5-navigation-traffic without downloading objects and fetches only that branch", async () => {
    const { publisher, local } = createBareAndClones("pwragent-repro");
    const targetSha = pushNewBranch(
      publisher,
      "codex/m5-navigation-traffic",
      "navigation traffic fix\n"
    );
    const unrelatedSha = pushNewBranch(
      publisher,
      "codex/other-heavy-branch",
      "unrelated branch content\n"
    );

    // Precondition: local clone has only origin/main, not the newly pushed branches.
    const beforeRefs = git(local, "for-each-ref", "--format=%(refname)", "refs/remotes").split("\n");
    expect(beforeRefs).not.toContain("refs/remotes/origin/codex/m5-navigation-traffic");
    expect(beforeRefs).not.toContain("refs/remotes/origin/codex/other-heavy-branch");

    // 1. Discover with query: finds codex/m5-navigation-traffic with zero local ref mutations or object transfers.
    const discovered = await discoverRemoteBranches(systemGit, local, {
      query: "m5-navigation"
    });
    expect(discovered.ok).toBe(true);
    if (!discovered.ok) return;
    expect(discovered.value.remotesChecked).toEqual(["origin"]);
    expect(discovered.value.unfetchedTotal).toBe(2);
    expect(discovered.value.total).toBe(1);
    expect(discovered.value.rows).toEqual([
      {
        remote: "origin",
        name: "codex/m5-navigation-traffic",
        qualifiedName: "origin/codex/m5-navigation-traffic",
        sourceRef: "refs/heads/codex/m5-navigation-traffic",
        head: targetSha,
        trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic"
      }
    ]);
    // Proof that discovery transferred zero objects and wrote zero refs:
    expect(
      await systemGit(["cat-file", "-e", targetSha], local)
    ).toMatchObject({ ok: true, value: { exitCode: 1 } });
    expect(git(local, "for-each-ref", "--format=%(refname)", "refs/remotes").split("\n")).toEqual(
      beforeRefs
    );

    // 2. Single-branch fetch: fetches ONLY codex/m5-navigation-traffic, leaving unrelated branch unfetched.
    const fetched = await fetchSingleRemoteBranch(systemGit, local, {
      remote: "origin",
      branch: "codex/m5-navigation-traffic"
    });
    expect(fetched).toEqual({
      ok: true,
      value: {
        remote: "origin",
        branch: "codex/m5-navigation-traffic",
        trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic"
      }
    });
    expect(
      git(local, "rev-parse", "refs/remotes/origin/codex/m5-navigation-traffic")
    ).toBe(targetSha);
    // Unrelated branch MUST remain unfetched (sync resource budget preserved).
    expect(
      await systemGit(
        ["show-ref", "--verify", "--quiet", "refs/remotes/origin/codex/other-heavy-branch"],
        local
      )
    ).toMatchObject({ ok: true, value: { exitCode: 1 } });
    expect(
      await systemGit(["cat-file", "-e", unrelatedSha], local)
    ).toMatchObject({ ok: true, value: { exitCode: 1 } });

    // 3. Re-discovering no longer reports codex/m5-navigation-traffic as unfetched.
    const after = await discoverRemoteBranches(systemGit, local);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.value.rows.map((r) => r.name)).toEqual(["codex/other-heavy-branch"]);
  });

  it("skips skipFetchAll remotes by default unless explicitly requested", async () => {
    const { base, local, publisher } = (() => {
      const setup = createBareAndClones("skip-fetch-all");
      return { ...setup, base: join(rootDir, "skip-fetch-all") };
    })();
    const archiveBare = join(base, "archive.git");
    execFileSync("git", ["clone", "--bare", join(base, "origin.git"), archiveBare], {
      env,
      stdio: "ignore"
    });
    git(local, "remote", "add", "archive", archiveBare);
    git(local, "config", "remote.archive.skipFetchAll", "true");
    pushNewBranch(publisher, "feature/on-origin", "origin\n");
    git(publisher, "remote", "add", "archive", archiveBare);
    git(publisher, "push", "archive", "HEAD:refs/heads/feature/on-archive");

    const all = await discoverRemoteBranches(systemGit, local);
    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.value.remotesChecked).toEqual(["origin"]);
    expect(all.value.rows.map((r) => r.qualifiedName)).toEqual(["origin/feature/on-origin"]);

    const explicit = await discoverRemoteBranches(systemGit, local, { remote: "archive" });
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    expect(explicit.value.remotesChecked).toEqual(["archive"]);
    expect(explicit.value.rows.some((r) => r.name === "feature/on-archive")).toBe(true);
  });

  it("returns branch_not_found when single-branch fetch targets an absent remote branch", async () => {
    const { local } = createBareAndClones("missing-branch");
    const fetched = await fetchSingleRemoteBranch(systemGit, local, {
      remote: "origin",
      branch: "does-not-exist"
    });
    expect(fetched.ok).toBe(false);
    if (fetched.ok) return;
    expect(fetched.error.code).toBe("branch_not_found");
  });

  it("agrees with real Git ls-remote minus local refs across generated branch sets", async () => {
    const { publisher, local } = createBareAndClones("prop-real-git");
    let seq = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.stringMatching(/^[a-z0-9]{2,8}$/),
          { minLength: 1, maxLength: 4 }
        ),
        async (names) => {
          seq += 1;
          const pushed = names.map((n) => `gen-${seq}/${n}`);
          for (const branch of pushed) {
            pushNewBranch(publisher, branch, `gen ${seq} ${branch}\n`);
          }
          // Oracle: real Git ls-remote --heads minus local refs/remotes/origin/*.
          const rawRemote = git(local, "ls-remote", "--heads", "--refs", "origin");
          const advertised = new Set(
            rawRemote
              .split("\n")
              .filter(Boolean)
              .map((line) => line.split("\t")[1]!.slice("refs/heads/".length))
          );
          const localSet = new Set(
            git(local, "for-each-ref", "--format=%(refname)", "refs/remotes/origin")
              .split("\n")
              .filter(Boolean)
              .map((ref) => ref.slice("refs/remotes/origin/".length))
              .filter((name) => name !== "HEAD")
          );
          const expectedUnfetched = [...advertised]
            .filter((name) => !localSet.has(name))
            .sort((a, b) => a.localeCompare(b));

          const discovered = await discoverRemoteBranches(systemGit, local);
          expect(discovered.ok).toBe(true);
          if (!discovered.ok) return;
          expect(discovered.value.rows.map((r) => r.name)).toEqual(expectedUnfetched);

          // Fetch only the first newly pushed branch and verify only it lands.
          const pick = pushed[0]!;
          const fetched = await fetchSingleRemoteBranch(systemGit, local, {
            remote: "origin",
            branch: pick
          });
          expect(fetched.ok).toBe(true);
          const localAfter = new Set(
            git(local, "for-each-ref", "--format=%(refname)", "refs/remotes/origin")
              .split("\n")
              .filter(Boolean)
              .map((ref) => ref.slice("refs/remotes/origin/".length))
          );
          expect(localAfter.has(pick)).toBe(true);
          for (const other of pushed.slice(1)) {
            expect(localAfter.has(other)).toBe(false);
          }
        }
      ),
      { numRuns: 5 }
    );
  });

  it("wires remote:discoverBranches and remote:fetchBranch (with watch) through handlers and respects profile isolation", async () => {
    const { publisher, local } = createBareAndClones("handler-wiring");
    pushNewBranch(publisher, "codex/m5-navigation-traffic", "handler test\n");
    const db = openDatabase(":memory:");
    const bus = new CommandBus();
    const refreshRepoRemoteBranches = vi.fn().mockResolvedValue({ ok: true, value: undefined });
    const refreshRepoWorktrees = vi.fn().mockResolvedValue(undefined);
    const refreshWorktrees = vi.fn().mockResolvedValue(undefined);
    const coordinator = new AutoFetchCoordinator();
    const recordManualFetch = vi.spyOn(coordinator, "recordManualFetch");

    // Two profiles in the database to verify profile scoping of tracked_branches/events.
    db.prepare("INSERT INTO profiles (id, name, email) VALUES (?, ?, ?)").run(
      "profile-a",
      "A",
      "a@example.test"
    );
    db.prepare("INSERT INTO profiles (id, name, email) VALUES (?, ?, ?)").run(
      "profile-b",
      "B",
      "b@example.test"
    );
    db.prepare(
      "INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)"
    ).run("repo-a", "profile-a", "PwrAgent", local);
    db.prepare(
      "INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)"
    ).run("repo-b", "profile-b", "Other", "/tmp/other");

    registerRemoteHandlers(
      bus,
      db,
      {
        refreshWorktree: vi.fn(),
        refreshWorktrees,
        refreshRepoWorktrees,
        defaultRef: vi.fn().mockResolvedValue("main")
      } as unknown as Parameters<typeof registerRemoteHandlers>[2],
      new WorktreeOperationQueue(),
      { refreshRepoRemoteBranches } as unknown as Parameters<typeof registerRemoteHandlers>[4],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      coordinator
    );

    const missingRepo = await bus.dispatch("remote:discoverBranches", {
      repoId: "no-such-repo"
    });
    expect(missingRepo.ok).toBe(false);

    // cachedOnly before any live discovery returns empty immediately without spawning Git.
    const coldCache = await bus.dispatch("remote:discoverBranches", {
      repoId: "repo-a",
      query: "m5-navigation",
      cachedOnly: true
    });
    expect(coldCache).toEqual({
      ok: true,
      value: {
        rows: [],
        total: 0,
        unfetchedTotal: 0,
        remotesChecked: [],
        failures: [],
        fromCache: false
      }
    });

    // Live discovery populates the per-repo name-only cache.
    const discovered = await bus.dispatch("remote:discoverBranches", {
      repoId: "repo-a",
      query: "m5-navigation"
    });
    expect(discovered.ok).toBe(true);
    if (!discovered.ok) return;
    expect(discovered.value.fromCache).toBe(false);
    expect(discovered.value.rows.map((r) => r.name)).toEqual([
      "codex/m5-navigation-traffic"
    ]);

    // Subsequent cachedOnly lookup hits the in-memory name-only cache with no Git spawn.
    const warmCache = await bus.dispatch("remote:discoverBranches", {
      repoId: "repo-a",
      query: "navigation",
      cachedOnly: true
    });
    expect(warmCache.ok).toBe(true);
    if (!warmCache.ok) return;
    expect(warmCache.value.fromCache).toBe(true);
    expect(warmCache.value.rows.map((r) => r.name)).toEqual([
      "codex/m5-navigation-traffic"
    ]);

    const fetched = await bus.dispatch("remote:fetchBranch", {
      repoId: "repo-a",
      remote: "origin",
      branch: "codex/m5-navigation-traffic",
      watch: true
    });
    expect(fetched).toEqual({
      ok: true,
      value: {
        remote: "origin",
        branch: "codex/m5-navigation-traffic",
        trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic",
        watched: true
      }
    });
    expect(refreshRepoRemoteBranches).toHaveBeenCalledWith("repo-a");
    // No checkout tracks codex/m5-navigation-traffic: O(1) — zero full-repo worktree scans.
    expect(refreshRepoWorktrees).not.toHaveBeenCalled();
    expect(refreshWorktrees).not.toHaveBeenCalled();
    expect(recordManualFetch).toHaveBeenCalledWith(
      local,
      expect.objectContaining({ repoId: "repo-a", clearKnownAbsent: true })
    );
    // Fetching removes the branch from the in-memory unfetched cache immediately.
    const postFetchCache = await bus.dispatch("remote:discoverBranches", {
      repoId: "repo-a",
      query: "m5-navigation",
      cachedOnly: true
    });
    expect(postFetchCache.ok && postFetchCache.value.rows).toEqual([]);

    // When a checkout DOES hold a newly fetched branch, only that matching checkout refreshes.
    pushNewBranch(publisher, "feat/checked-out", "matching worktree\n");
    db.prepare(
      "INSERT INTO worktrees (id, repo_id, branch, path, missing) VALUES (?, ?, ?, ?, 0)"
    ).run("wt-match", "repo-a", "feat/checked-out", "/tmp/wt-match");
    const fetchedMatching = await bus.dispatch("remote:fetchBranch", {
      repoId: "repo-a",
      remote: "origin",
      branch: "feat/checked-out"
    });
    expect(fetchedMatching.ok).toBe(true);
    expect(refreshRepoWorktrees).not.toHaveBeenCalled();
    expect(refreshWorktrees).toHaveBeenCalledWith("repo-a", [
      { id: "wt-match", branch: "feat/checked-out", path: "/tmp/wt-match" }
    ]);

    // Watch recorded ONLY for repo-a, never leaking to profile-b / repo-b.
    const watchesA = db
      .prepare("SELECT remote, branch FROM tracked_branches WHERE repo_id = ?")
      .all("repo-a");
    const watchesB = db
      .prepare("SELECT remote, branch FROM tracked_branches WHERE repo_id = ?")
      .all("repo-b");
    expect(watchesA).toEqual([{ remote: "origin", branch: "codex/m5-navigation-traffic" }]);
    expect(watchesB).toEqual([]);
    db.close();
  });

  it("AdvertisedBranchCache enforces TTL expiry, LRU cap, markFetched, and invalidation", () => {
    let clock = 10_000;
    const cache = new AdvertisedBranchCache({
      now: () => clock,
      ttlMs: ADVERTISED_BRANCH_CACHE_TTL_MS,
      maxEntries: 2
    });
    cache.put("repo-1", undefined, {
      rows: [
        {
          remote: "origin",
          name: "feat/alpha",
          qualifiedName: "origin/feat/alpha",
          sourceRef: "refs/heads/feat/alpha",
          trackingRef: "refs/remotes/origin/feat/alpha",
          head: "a".repeat(40)
        },
        {
          remote: "origin",
          name: "feat/beta",
          qualifiedName: "origin/feat/beta",
          sourceRef: "refs/heads/feat/beta",
          trackingRef: "refs/remotes/origin/feat/beta",
          head: "b".repeat(40)
        }
      ],
      remotesChecked: ["origin"],
      failures: []
    });
    const hit = cache.get("repo-1", { query: "alpha" });
    expect(hit?.fromCache).toBe(true);
    expect(hit?.rows.map((r) => r.name)).toEqual(["feat/alpha"]);
    expect(hit?.unfetchedTotal).toBe(2);

    cache.markFetched("repo-1", "origin", "feat/alpha");
    expect(cache.get("repo-1", { query: "alpha" })?.rows).toEqual([]);
    expect(cache.get("repo-1")?.rows.map((r) => r.name)).toEqual(["feat/beta"]);

    // LRU cap evicts the oldest repo entry when capacity (2) is exceeded.
    cache.put("repo-2", undefined, { rows: [], remotesChecked: ["origin"], failures: [] });
    cache.put("repo-3", undefined, { rows: [], remotesChecked: ["origin"], failures: [] });
    expect(cache.get("repo-1")).toBeNull();
    expect(cache.get("repo-2")).not.toBeNull();
    expect(cache.get("repo-3")).not.toBeNull();

    // TTL expiry drops stale entries.
    clock += ADVERTISED_BRANCH_CACHE_TTL_MS + 1;
    expect(cache.get("repo-2")).toBeNull();

    // Explicit invalidation clears every scope for that repository.
    cache.put("repo-4", undefined, { rows: [], remotesChecked: ["origin"], failures: [] });
    cache.put("repo-4", "origin", { rows: [], remotesChecked: ["origin"], failures: [] });
    cache.invalidate("repo-4");
    expect(cache.get("repo-4")).toBeNull();
    expect(cache.get("repo-4", { remote: "origin" })).toBeNull();
  });

  it("AdvertisedBranchCache expires on backward clock jump and serves single-remote lookups from an all-remotes cache entry", () => {
    let clock = 50_000;
    const cache = new AdvertisedBranchCache({
      now: () => clock,
      ttlMs: ADVERTISED_BRANCH_CACHE_TTL_MS,
      maxEntries: 8
    });
    cache.put("repo-1", undefined, {
      rows: [
        {
          remote: "origin",
          name: "feat/a",
          qualifiedName: "origin/feat/a",
          sourceRef: "refs/heads/feat/a",
          trackingRef: "refs/remotes/origin/feat/a",
          head: "a".repeat(40)
        },
        {
          remote: "upstream",
          name: "feat/b",
          qualifiedName: "upstream/feat/b",
          sourceRef: "refs/heads/feat/b",
          trackingRef: "refs/remotes/upstream/feat/b",
          head: "b".repeat(40)
        }
      ],
      remotesChecked: ["origin", "upstream"],
      failures: []
    });

    // Single-remote lookup reuses the cached all-remotes snapshot without re-running ls-remote.
    const originOnly = cache.get("repo-1", { remote: "origin" });
    expect(originOnly).not.toBeNull();
    expect(originOnly?.fromCache).toBe(true);
    expect(originOnly?.rows.map((r) => r.qualifiedName)).toEqual(["origin/feat/a"]);
    expect(originOnly?.remotesChecked).toEqual(["origin"]);

    // Backward clock jump must expire the entry rather than leaving it immortal.
    clock -= 10_000;
    expect(cache.get("repo-1")).toBeNull();
  });

  it("AdvertisedBranchCache matches a reference model across arbitrary put/get/markFetched/invalidate/clock-fault sequences", () => {
    const repoArb = fc.constantFrom("r1", "r2", "r3", "r4");
    const remoteArb = fc.constantFrom("origin", "upstream");
    const branchArb = fc.constantFrom("feat/a", "feat/b", "fix/c");
    const opArb = fc.oneof(
      fc.record({
        kind: fc.constant("put" as const),
        repo: repoArb,
        scopeRemote: fc.option(remoteArb, { nil: undefined }),
        branches: fc.array(fc.record({ remote: remoteArb, name: branchArb }), { maxLength: 4 })
      }),
      fc.record({
        kind: fc.constant("get" as const),
        repo: repoArb,
        remote: fc.option(remoteArb, { nil: undefined }),
        exclude: fc.array(fc.record({ remote: remoteArb, name: branchArb }), { maxLength: 2 })
      }),
      fc.record({
        kind: fc.constant("markFetched" as const),
        repo: repoArb,
        remote: remoteArb,
        name: branchArb
      }),
      fc.record({ kind: fc.constant("invalidate" as const), repo: repoArb }),
      fc.record({ kind: fc.constant("tick" as const), delta: fc.integer({ min: -50, max: 150 }) })
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 5, maxLength: 40 }), (ops) => {
        let clock = 1_000;
        const ttl = 100;
        const maxEntries = 3;
        const cache = new AdvertisedBranchCache({ now: () => clock, ttlMs: ttl, maxEntries });
        type RefEntry = {
          repoId: string;
          cachedAt: number;
          rows: Array<{ remote: string; name: string; trackingRef: string }>;
          remotesChecked: string[];
        };
        const model = new Map<string, RefEntry>();
        const keyOf = (repo: string, remote?: string) => `${repo}\0${remote ?? "*"}`;
        const readFreshModel = (key: string): RefEntry | null => {
          const entry = model.get(key);
          if (!entry) return null;
          const elapsed = clock - entry.cachedAt;
          if (elapsed < 0 || elapsed >= ttl) {
            model.delete(key);
            return null;
          }
          model.delete(key);
          model.set(key, entry);
          return entry;
        };

        for (const op of ops) {
          if (op.kind === "tick") {
            clock += op.delta;
            continue;
          }
          if (op.kind === "invalidate") {
            cache.invalidate(op.repo);
            for (const [k, v] of model) if (v.repoId === op.repo) model.delete(k);
            continue;
          }
          if (op.kind === "markFetched") {
            cache.markFetched(op.repo, op.remote, op.name);
            for (const v of model.values()) {
              if (v.repoId !== op.repo) continue;
              v.rows = v.rows.filter((r) => !(r.remote === op.remote && r.name === op.name));
            }
            continue;
          }
          if (op.kind === "put") {
            const remotesChecked = op.scopeRemote ? [op.scopeRemote] : ["origin", "upstream"];
            const filtered = op.branches
              .filter((b) => remotesChecked.includes(b.remote))
              .map((b) => ({
                remote: b.remote,
                name: b.name,
                qualifiedName: `${b.remote}/${b.name}`,
                sourceRef: `refs/heads/${b.name}`,
                trackingRef: `refs/remotes/${b.remote}/${b.name}`,
                head: "a".repeat(40)
              }));
            cache.put(op.repo, op.scopeRemote, { rows: filtered, remotesChecked, failures: [] });
            const key = keyOf(op.repo, op.scopeRemote);
            model.delete(key);
            model.set(key, {
              repoId: op.repo,
              cachedAt: clock,
              rows: filtered.map((r) => ({ remote: r.remote, name: r.name, trackingRef: r.trackingRef })),
              remotesChecked
            });
            while (model.size > maxEntries) {
              const oldest = model.keys().next().value;
              if (oldest === undefined) break;
              model.delete(oldest);
            }
            continue;
          }
          const excludeSet = new Set(op.exclude.map((e) => `refs/remotes/${e.remote}/${e.name}`));
          const actual = cache.get(op.repo, {
            ...(op.remote === undefined ? {} : { remote: op.remote }),
            excludeTrackingRefs: excludeSet
          });
          const exact = readFreshModel(keyOf(op.repo, op.remote));
          let expectedRows: string[] | null = null;
          if (exact !== null) {
            expectedRows = exact.rows
              .filter((r) => !excludeSet.has(r.trackingRef))
              .map((r) => `${r.remote}/${r.name}`);
          } else if (op.remote !== undefined) {
            const all = readFreshModel(keyOf(op.repo, undefined));
            if (all !== null && all.remotesChecked.includes(op.remote)) {
              expectedRows = all.rows
                .filter((r) => r.remote === op.remote && !excludeSet.has(r.trackingRef))
                .map((r) => `${r.remote}/${r.name}`);
            }
          }
          if (expectedRows === null) {
            expect(actual).toBeNull();
          } else {
            expect(actual?.rows.map((r) => r.qualifiedName)).toEqual(expectedRows);
          }
        }
      }),
      { numRuns: 100 }
    );
  });

  it("cachedOnly discovery excludes branches already fetched into remote_branches by other sync paths and refreshes all worktrees when defaultRef is a full tracking ref", async () => {
    const { publisher, local } = createBareAndClones("cache-coherence");
    pushNewBranch(publisher, "feat/external-sync", "external sync\n");
    pushNewBranch(publisher, "feat/still-unfetched", "still unfetched\n");
    const db = openDatabase(":memory:");
    const bus = new CommandBus();
    const refreshRepoRemoteBranches = vi.fn().mockResolvedValue({ ok: true, value: undefined });
    const refreshRepoWorktrees = vi.fn().mockResolvedValue(undefined);
    const refreshWorktrees = vi.fn().mockResolvedValue(undefined);

    db.prepare("INSERT INTO profiles (id, name, email) VALUES (?, ?, ?)").run("p1", "P1", "p1@example.test");
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)").run("repo-1", "p1", "App", local);
    // Simulate an 80-worktree repository to verify O(1) vs full-repo refresh behavior.
    const insertWt = db.prepare(
      "INSERT INTO worktrees (id, repo_id, branch, path, missing) VALUES (?, ?, ?, ?, 0)"
    );
    for (let i = 0; i < 80; i++) {
      insertWt.run(`wt-${i}`, "repo-1", `work/branch-${i}`, `/tmp/wt-${i}`);
    }

    registerRemoteHandlers(
      bus,
      db,
      {
        refreshWorktree: vi.fn(),
        refreshWorktrees,
        refreshRepoWorktrees,
        defaultRef: vi.fn().mockResolvedValue("refs/remotes/origin/main")
      } as unknown as Parameters<typeof registerRemoteHandlers>[2],
      new WorktreeOperationQueue(),
      { refreshRepoRemoteBranches } as unknown as Parameters<typeof registerRemoteHandlers>[4]
    );

    // Populate the in-memory discovery cache via live check.
    const live = await bus.dispatch("remote:discoverBranches", { repoId: "repo-1" });
    expect(live.ok).toBe(true);
    if (!live.ok) return;
    expect(live.value.rows.map((r) => r.name)).toEqual([
      "feat/external-sync",
      "feat/still-unfetched"
    ]);

    // Another path (bulk sync / Pull / watcher) fetches feat/external-sync into remote_branches.
    db.prepare(
      "INSERT INTO remote_branches (id, repo_id, name, full_name, remote_name) VALUES (?, ?, ?, ?, ?)"
    ).run(
      "rb-1",
      "repo-1",
      "feat/external-sync",
      "refs/remotes/origin/feat/external-sync",
      "origin"
    );

    // cachedOnly MUST filter out feat/external-sync without needing another ls-remote.
    const cached = await bus.dispatch("remote:discoverBranches", {
      repoId: "repo-1",
      cachedOnly: true
    });
    expect(cached.ok).toBe(true);
    if (!cached.ok) return;
    expect(cached.value.fromCache).toBe(true);
    expect(cached.value.rows.map((r) => r.name)).toEqual(["feat/still-unfetched"]);

    // Fetching a non-default branch with no matching checkout does ZERO worktree scans even with 80 worktrees.
    const fetchedFeature = await bus.dispatch("remote:fetchBranch", {
      repoId: "repo-1",
      remote: "origin",
      branch: "feat/still-unfetched"
    });
    expect(fetchedFeature.ok).toBe(true);
    expect(refreshRepoWorktrees).not.toHaveBeenCalled();
    expect(refreshWorktrees).not.toHaveBeenCalled();

    // Fetching the default branch when defaultRef is full `refs/remotes/origin/main` DOES refresh all worktrees.
    const fetchedDefault = await bus.dispatch("remote:fetchBranch", {
      repoId: "repo-1",
      remote: "origin",
      branch: "main"
    });
    expect(fetchedDefault.ok).toBe(true);
    expect(refreshRepoWorktrees).toHaveBeenCalledWith("repo-1");
    db.close();
  });

  it("scales discoverRemoteBranches with O(remotes) Git spawns across 100, 300, and 600 advertised branches", async () => {
    for (const branchCount of [100, 300, 600]) {
      let gitCalls = 0;
      const lines = Array.from({ length: branchCount }, (_, i) =>
        `${String(i).padStart(40, "a")}\trefs/heads/feature/branch-${String(i).padStart(4, "0")}`
      ).join("\n");
      const fakeGit: GitExec = async (args) => {
        gitCalls++;
        if (args[0] === "remote" && args[1] === "-v") {
          return {
            ok: true,
            value: {
              stdout: "origin\thttps://example.test/org/repo.git (fetch)\norigin\thttps://example.test/org/repo.git (push)\n",
              stderr: "",
              exitCode: 0
            }
          };
        }
        if (args[0] === "config" && args.includes("--list")) {
          return {
            ok: true,
            value: {
              stdout: "local\0file:.git/config\0remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0",
              stderr: "",
              exitCode: 0
            }
          };
        }
        if (args[0] === "for-each-ref") {
          return { ok: true, value: { stdout: "refs/remotes/origin/main\n", stderr: "", exitCode: 0 } };
        }
        if (args[0] === "ls-remote") {
          return { ok: true, value: { stdout: `${lines}\n`, stderr: "", exitCode: 0 } };
        }
        return { ok: true, value: { stdout: "", stderr: "", exitCode: 0 } };
      };
      const result = await discoverRemoteBranches(fakeGit, "/fake/repo", {
        query: "branch-005",
        limit: 20,
        includeAllUnfetched: true
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Constant 4 Git spawns (remote -v, config --list, for-each-ref, ls-remote) regardless of branch count.
      expect(gitCalls).toBe(4);
      expect(result.value.unfetchedTotal).toBe(branchCount);
      expect(result.value.allUnfetched).toHaveLength(branchCount);
      expect(result.value.rows.length).toBeGreaterThan(0);
    }
  });

  it("invalidates discovery cache after bounded remote:fetch even when the fetched branch has a local namesake", async () => {
    const { publisher, local } = createBareAndClones("local-namesake-cache");
    // Local branch `feat/namesake` exists locally (so RepoIndexer omits it from `remote_branches`),
    // while `origin/feat/namesake` is newly pushed and not yet fetched.
    git(local, "branch", "feat/namesake");
    pushNewBranch(publisher, "feat/namesake", "remote namesake commit\n");

    const db = openDatabase(":memory:");
    const bus = new CommandBus();
    db.prepare("INSERT INTO profiles (id, name, email) VALUES (?, ?, ?)").run("p1", "P1", "p1@example.test");
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)").run("repo-1", "p1", "App", local);
    db.prepare(
      "INSERT INTO worktrees (id, repo_id, branch, path, missing) VALUES (?, ?, ?, ?, 0)"
    ).run("wt-1", "repo-1", "main", local);
    db.prepare(
      "INSERT INTO tracked_branches (repo_id, remote, branch) VALUES (?, ?, ?)"
    ).run("repo-1", "origin", "feat/namesake");

    registerRemoteHandlers(
      bus,
      db,
      {
        refreshWorktree: vi.fn(),
        refreshWorktrees: vi.fn().mockResolvedValue(undefined),
        refreshRepoWorktrees: vi.fn().mockResolvedValue(undefined)
      } as unknown as Parameters<typeof registerRemoteHandlers>[2],
      new WorktreeOperationQueue(),
      { refreshRepoRemoteBranches: vi.fn().mockResolvedValue({ ok: true, value: undefined }) } as unknown as Parameters<typeof registerRemoteHandlers>[4]
    );

    const live = await bus.dispatch("remote:discoverBranches", { repoId: "repo-1" });
    expect(live.ok && live.value.rows.map((r) => r.name)).toContain("feat/namesake");

    // Bounded header fetch pulls watched `origin/feat/namesake`, while `remote_branches`
    // intentionally stays empty because local branch `feat/namesake` exists.
    const fetched = await bus.dispatch("remote:fetch", {
      worktreeId: "wt-1",
      activeBranches: true
    });
    expect(fetched.ok).toBe(true);

    // Discovery cache must be invalidated so `cachedOnly` does NOT still report `feat/namesake` as unfetched.
    const cached = await bus.dispatch("remote:discoverBranches", {
      repoId: "repo-1",
      cachedOnly: true
    });
    expect(cached.ok).toBe(true);
    if (cached.ok) {
      expect(cached.value.rows.map((r) => r.name)).not.toContain("feat/namesake");
    }
    db.close();
  });

  it("switchBranch with explicit trackingRef resolves multi-remote ambiguity and refuses clobbering an existing local namesake", async () => {
    const dir = mkdtempSync(join(rootDir, "switch-tracking-ref-"));
    const originBare = join(dir, "origin.git");
    const upstreamBare = join(dir, "upstream.git");
    const pubOrigin = join(dir, "pub-origin");
    const pubUpstream = join(dir, "pub-upstream");
    const local = join(dir, "local");

    git(dir, "init", "--bare", "-b", "main", originBare);
    git(dir, "clone", originBare, pubOrigin);
    writeFileSync(join(pubOrigin, "README.md"), "base\n");
    git(pubOrigin, "add", "README.md");
    git(pubOrigin, "commit", "-m", "initial");
    git(pubOrigin, "push", "-u", "origin", "main");

    git(dir, "clone", "--bare", originBare, upstreamBare);
    git(dir, "clone", upstreamBare, pubUpstream);

    // Both remotes advertise `shared-topic` at DIFFERENT commits!
    const originCommit = pushNewBranch(pubOrigin, "shared-topic", "origin side\n");
    const upstreamCommit = pushNewBranch(pubUpstream, "shared-topic", "upstream side\n");
    expect(originCommit).not.toBe(upstreamCommit);

    git(dir, "clone", originBare, local);
    git(local, "remote", "add", "upstream", upstreamBare);
    git(local, "fetch", "upstream");

    // Switching with explicit trackingRef creates local `shared-topic` at upstream's commit
    // tracking upstream, instead of failing with multi-remote DWIM ambiguity.
    const switched = await (switchBranch as (
      g: GitExec,
      cwd: string,
      branch: string,
      trackingRef?: string
    ) => ReturnType<typeof switchBranch>)(
      systemGit,
      local,
      "shared-topic",
      "refs/remotes/upstream/shared-topic"
    );
    expect(switched.ok).toBe(true);
    expect(git(local, "rev-parse", "HEAD")).toBe(upstreamCommit);
    expect(git(local, "config", "--get", "branch.shared-topic.remote")).toBe("upstream");

    // Once local `shared-topic` exists, calling with origin's trackingRef MUST refuse
    // rather than silently switching to the existing upstream-tracking local branch.
    git(local, "switch", "main");
    const conflict = await (switchBranch as (
      g: GitExec,
      cwd: string,
      branch: string,
      trackingRef?: string
    ) => ReturnType<typeof switchBranch>)(
      systemGit,
      local,
      "shared-topic",
      "refs/remotes/origin/shared-topic"
    );
    expect(conflict.ok).toBe(false);
    expect(git(local, "branch", "--show-current")).toBe("main");
  });
});

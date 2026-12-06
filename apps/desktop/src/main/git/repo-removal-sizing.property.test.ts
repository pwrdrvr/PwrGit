import { execFileSync } from "node:child_process";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type DB } from "../persistence/db";
import { CommandBus } from "../command-bus";
import { ProfileService } from "../profiles/profile-service";
import type { GitExec } from "./dugite";
import { RepoIndexer } from "./repo-indexer";
import { executeRepoRemoval, reviewRepoRemoval } from "./repo-removal";
import { registerRepoRemovalHandlers, trashIntoDirectory } from "./repo-removal-handlers";
import { createSystemGit } from "./test-support/system-git";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

const sizeWorkerEntry = new URL("../util/prune-size-worker.ts", import.meta.url);

const systemGit: GitExec = createSystemGit();
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const gitPath = (...parts: string[]): string =>
  join(...parts).replaceAll("\\", "/");

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function commit(dir: string, file: string, body: string, message: string): void {
  writeFileSync(join(dir, file), body);
  git(dir, ["add", file]);
  git(dir, ["commit", "-q", "-m", message]);
}

/** Independent synchronous filesystem oracle: apparent bytes, hard-link dedup,
 *  symlink boundary, and exact excluded directory roots. */
function oracleDirectorySize(
  root: string,
  excludePaths: readonly string[] = []
): { bytes: number; entries: number } {
  const excluded = new Set(excludePaths.map((p) => resolve(p)));
  const seenLinks = new Set<string>();
  const stack = [resolve(root)];
  let bytes = 0;
  let entries = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, dirent.name);
      if (dirent.isDirectory() && excluded.has(child)) continue;
      entries += 1;
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        stack.push(child);
      } else if (dirent.isFile()) {
        const stats = lstatSync(child);
        if (stats.nlink > 1) {
          const key = `${stats.dev}:${stats.ino}`;
          if (seenLinks.has(key)) continue;
          seenLinks.add(key);
        }
        bytes += stats.size;
      }
    }
  }
  return { bytes, entries };
}

async function createRepoFixture(
  setup: (f: { repo: string; root: string }) => void
): Promise<{ root: string; repo: string; db: DB; indexer: RepoIndexer; repoId: string }> {
  const root = gitPath(realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-removal-size-"))));
  roots.push(root);
  const origin = gitPath(root, "origin.git");
  const repo = gitPath(root, "app");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@t.com"]);
  git(repo, ["config", "user.name", "Tester"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(repo, ".gitignore"), ".worktrees/\nnode_modules/\n");
  git(repo, ["add", ".gitignore"]);
  commit(repo, "a.txt", "baseline\n", "baseline");
  git(repo, ["remote", "add", "origin", origin]);
  git(repo, ["push", "-q", "-u", "origin", "main"]);
  setup({ repo, root });

  const db = openDatabase(":memory:");
  const profileId = new ProfileService(db).create({ name: "Work", email: "t@t.com" }).id;
  const indexer = new RepoIndexer(db, systemGit);
  const added = await indexer.indexRepoAt(profileId, repo);
  if (!added.ok) throw new Error(added.error.message);
  await indexer.refreshRepoWorktrees(added.value.id);
  return { root, repo, db, indexer, repoId: added.value.id };
}

describe("repo removal sizing invariants", () => {
  it("executeRepoRemoval revalidates Git state without running redundant filesystem sizing", async () => {
    const f = await createRepoFixture(({ repo, root }) => {
      const wt = gitPath(root, "wt-1");
      git(repo, ["worktree", "add", "-q", "-b", "feat/one", wt]);
      commit(wt, "one.txt", "1\n", "one");
      git(wt, ["push", "-q", "-u", "origin", "feat/one"]);
    });

    const measure = vi.fn(async () => ({
      bytes: 123,
      entries: 1,
      partial: false,
      inaccessible: 0,
      hardLinks: 0
    }));
    const trash = trashIntoDirectory(join(f.root, "trash"));

    // Dirtying a checkout after review must still trigger review_changed even without sizing.
    writeFileSync(join(f.root, "wt-1", "late.txt"), "dirty\n");
    const refused = await executeRepoRemoval(
      {
        db: f.db,
        git: systemGit,
        measure,
        trash,
        lockForRemoval: async () => () => {},
        runWorktree: (_id, op) => op(),
        runRepository: (_id, op) => op(),
        refreshRepo: async (id) => {
          await f.indexer.refreshRepoWorktrees(id);
        },
        deleteRepo: (id) => f.indexer.deleteRepo(id)
      },
      { repoId: f.repoId, decisions: { checkouts: {}, branches: {} } }
    );
    expect(!refused.ok && refused.error.code).toBe("review_changed");
    expect(measure).toHaveBeenCalledTimes(0);

    // Cleaning up and executing removal must also skip redundant sizing.
    rmSync(join(f.root, "wt-1", "late.txt"));
    const removed = await executeRepoRemoval(
      {
        db: f.db,
        git: systemGit,
        measure,
        trash,
        lockForRemoval: async () => () => {},
        runWorktree: (_id, op) => op(),
        runRepository: (_id, op) => op(),
        refreshRepo: async (id) => {
          await f.indexer.refreshRepoWorktrees(id);
        },
        deleteRepo: (id) => f.indexer.deleteRepo(id)
      },
      { repoId: f.repoId, decisions: { checkouts: {}, branches: {} } }
    );
    expect(removed.ok && removed.value.outcome).toBe("removed");
    expect(measure).toHaveBeenCalledTimes(0);
  });

  it("reviewRepoRemoval matches per-checkout filesystem oracle when nested worktrees share hard links or hold large subtrees", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 2 }),
        fc.array(fc.integer({ min: 10, max: 300 }), { minLength: 1, maxLength: 6 }),
        fc.array(fc.integer({ min: 10, max: 300 }), { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        async (nestedCount, primarySizes, nestedSizes, shareHardLink) => {
          const nestedPaths: string[] = [];
          const f = await createRepoFixture(({ repo, root }) => {
            const outside = join(root, "outside");
            mkdirSync(outside, { recursive: true });
            const sharedBlob = join(outside, "store-blob.js");
            writeFileSync(sharedBlob, "s".repeat(777));

            const mainNm = join(repo, "node_modules");
            mkdirSync(mainNm, { recursive: true });
            primarySizes.forEach((size, index) => {
              writeFileSync(join(mainNm, `p-${index}.js`), "p".repeat(size));
            });
            if (shareHardLink) {
              linkSync(sharedBlob, join(mainNm, "shared.js"));
            }
            symlinkSync(outside, join(mainNm, "outside-link"), "dir");

            for (let i = 0; i < nestedCount; i += 1) {
              const nested = gitPath(repo, ".worktrees", `agent-${i}`);
              git(repo, ["worktree", "add", "-q", "-b", `agent/${i}`, nested]);
              git(nested, ["push", "-q", "-u", "origin", `agent/${i}`]);
              const nm = join(nested, "node_modules");
              mkdirSync(nm, { recursive: true });
              nestedSizes.forEach((size, index) => {
                writeFileSync(join(nm, `n-${index}.js`), "n".repeat(size));
              });
              if (shareHardLink) {
                linkSync(sharedBlob, join(nm, "shared.js"));
              }
              nestedPaths.push(nested);
            }
          });

          const reviewed = await reviewRepoRemoval(
            { db: f.db, git: systemGit, sizeWorkerModule: sizeWorkerEntry },
            f.repoId
          );
          expect(reviewed.ok).toBe(true);
          if (!reviewed.ok) return;

          const primary = reviewed.value.checkouts.find((c) => c.isPrimary)!;
          const expectedPrimary = oracleDirectorySize(f.repo, nestedPaths);
          expect(primary.bytes).toBe(expectedPrimary.bytes);
          expect(primary.bytesPartial).toBe(false);

          for (const nested of nestedPaths) {
            const row = reviewed.value.checkouts.find((c) => c.path === nested)!;
            expect(row.bytes).toBe(oracleDirectorySize(nested).bytes);
            expect(row.bytesPartial).toBe(false);
          }
        }
      ),
      { numRuns: 5 }
    );
  });

  it("pinned counterexample: nested worktree hard link and entry cap do not corrupt primary size", async () => {
    let nestedPath = "";
    const f = await createRepoFixture(({ repo, root }) => {
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });
      const blob = join(outside, "blob.js");
      writeFileSync(blob, "s".repeat(777));

      const mainNm = join(repo, "node_modules");
      mkdirSync(mainNm, { recursive: true });
      writeFileSync(join(mainNm, "p-0.js"), "p".repeat(10));
      linkSync(blob, join(mainNm, "shared.js"));

      nestedPath = gitPath(repo, ".worktrees", "agent-0");
      git(repo, ["worktree", "add", "-q", "-b", "agent/0", nestedPath]);
      git(nestedPath, ["push", "-q", "-u", "origin", "agent/0"]);
      const nestedNm = join(nestedPath, "node_modules");
      mkdirSync(nestedNm, { recursive: true });
      // Put enough files in nested so primary + nested exceeds primary's own cap.
      for (let i = 0; i < 40; i += 1) {
        writeFileSync(join(nestedNm, `n-${i}.js`), "n".repeat(10));
      }
      linkSync(blob, join(nestedNm, "shared.js"));
    });

    const expectedPrimary = oracleDirectorySize(f.repo, [nestedPath]);
    const cap = expectedPrimary.entries + 2;
    const reviewed = await reviewRepoRemoval(
      {
        db: f.db,
        git: systemGit,
        sizeWorkerModule: sizeWorkerEntry,
        sizeEntryCap: cap
      },
      f.repoId
    );
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) return;

    const primary = reviewed.value.checkouts.find((c) => c.isPrimary)!;
    const nested = reviewed.value.checkouts.find((c) => c.path === nestedPath)!;
    expect(primary.bytes).toBe(expectedPrimary.bytes);
    expect(primary.bytesPartial).toBe(false);
    expect(nested.bytes).toBe(oracleDirectorySize(nestedPath).bytes);
  });

  it("cancels an in-flight repo:removalReview via repo:cancelRemovalReview and releaseWebContents", async () => {
    const f = await createRepoFixture(({ repo, root }) => {
      const wt = gitPath(root, "wt-1");
      git(repo, ["worktree", "add", "-q", "-b", "feat/one", wt]);
      commit(wt, "one.txt", "1\n", "one");
      git(wt, ["push", "-q", "-u", "origin", "feat/one"]);
    });

    let releaseGate!: () => void;
    let enteredStatus!: () => void;
    const statusEntered = new Promise<void>((resolvePromise) => {
      enteredStatus = resolvePromise;
    });
    const seenSignals = new Map<string, AbortSignal | undefined>();
    const gatedGit: GitExec = async (args, cwd, options) => {
      seenSignals.set(args[0] ?? "", options?.signal);
      if (args[0] === "status") {
        enteredStatus();
        await new Promise<void>((resolvePromise) => {
          releaseGate = resolvePromise;
          options?.signal?.addEventListener("abort", () => resolvePromise(), { once: true });
        });
        if (options?.signal?.aborted) {
          return {
            ok: false,
            error: { kind: "git", code: "aborted", message: "aborted" }
          };
        }
      }
      return systemGit(args, cwd, options);
    };

    const bus = new CommandBus();
    const handlers = registerRepoRemovalHandlers(bus, {
      db: f.db,
      git: gatedGit,
      indexer: f.indexer,
      state: { lockForRemoval: async () => () => {} },
      operations: new WorktreeOperationQueue(),
      trash: trashIntoDirectory(join(f.root, "trash")),
      sizeWorkerModule: sizeWorkerEntry
    });

    const pending = bus.dispatch(
      "repo:removalReview",
      { repoId: f.repoId, operationId: " rev-1 " },
      { webContentsId: 7 }
    );
    await statusEntered;

    // Both `worktree list` and `stash list` receive the review AbortSignal.
    expect(seenSignals.get("worktree")).toBeDefined();
    expect(seenSignals.get("stash")).toBeDefined();

    // A different window cannot cancel this review.
    const foreign = await bus.dispatch(
      "repo:cancelRemovalReview",
      { operationId: "rev-1" },
      { webContentsId: 99 }
    );
    expect(foreign.ok && foreign.value.cancelled).toBe(false);

    // The owning window cancels it cleanly, trimming whitespace consistently.
    const cancelled = await bus.dispatch(
      "repo:cancelRemovalReview",
      { operationId: "  rev-1  " },
      { webContentsId: 7 }
    );
    expect(cancelled.ok && cancelled.value.cancelled).toBe(true);
    const result = await pending;
    expect(!result.ok && result.error.code).toBe("aborted");

    // Closing the owning window cancels an active review too.
    let enteredSecond!: () => void;
    const secondEntered = new Promise<void>((resolvePromise) => {
      enteredSecond = resolvePromise;
    });
    enteredStatus = enteredSecond;
    const second = bus.dispatch(
      "repo:removalReview",
      { repoId: f.repoId, operationId: "rev-2" },
      { webContentsId: 11 }
    );
    await secondEntered;
    handlers.releaseWebContents(11);
    const secondResult = await second;
    expect(!secondResult.ok && secondResult.error.code).toBe("aborted");
    releaseGate?.();
  });

  it("excludes worktrees nested in ..-prefixed directories and linked worktrees nested inside other linked worktrees", async () => {
    let outerPath = "";
    let innerPath = "";
    const f = await createRepoFixture(({ repo, root }) => {
      writeFileSync(join(repo, ".gitignore"), "..worktrees/\n.worktrees/\nnode_modules/\n");
      git(repo, ["add", ".gitignore"]);
      git(repo, ["commit", "-q", "-m", "ignore ..worktrees"]);
      git(repo, ["push", "-q", "origin", "main"]);

      // Nested under a `..`-prefixed directory name, plus a linked worktree
      // nested inside that linked worktree.
      outerPath = gitPath(repo, "..worktrees", "outer");
      git(repo, ["worktree", "add", "-q", "-b", "feat/outer", outerPath]);
      git(outerPath, ["push", "-q", "-u", "origin", "feat/outer"]);
      writeFileSync(join(outerPath, "outer-big.bin"), "x".repeat(4000));

      innerPath = gitPath(outerPath, ".worktrees", "inner");
      git(repo, ["worktree", "add", "-q", "-b", "feat/inner", innerPath]);
      git(innerPath, ["push", "-q", "-u", "origin", "feat/inner"]);
      writeFileSync(join(innerPath, "inner-big.bin"), "y".repeat(6000));

      const store = join(root, "shared-store.bin");
      writeFileSync(store, "z".repeat(999));
      linkSync(store, join(repo, "shared.bin"));
      linkSync(store, join(outerPath, "shared.bin"));
      linkSync(store, join(innerPath, "shared.bin"));
    });

    const reviewed = await reviewRepoRemoval(
      { db: f.db, git: systemGit, sizeWorkerModule: sizeWorkerEntry },
      f.repoId
    );
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) return;

    const primaryRow = reviewed.value.checkouts.find((c) => c.path === f.repo)!;
    const outerRow = reviewed.value.checkouts.find((c) => c.path === outerPath)!;
    const innerRow = reviewed.value.checkouts.find((c) => c.path === innerPath)!;
    expect(primaryRow.bytes).toBe(oracleDirectorySize(f.repo, [outerPath, innerPath]).bytes);
    expect(outerRow.bytes).toBe(oracleDirectorySize(outerPath, [innerPath]).bytes);
    expect(innerRow.bytes).toBe(oracleDirectorySize(innerPath).bytes);

    // Custom `measure` fallback without `excludePaths` subtracts direct children only.
    const rawSizes = new Map<string, number>([
      [f.repo, 20_000],
      [outerPath, 10_000],
      [innerPath, 6_000]
    ]);
    const customReviewed = await reviewRepoRemoval(
      {
        db: f.db,
        git: systemGit,
        measure: async (path) => ({
          bytes: rawSizes.get(path) ?? 0,
          entries: 1,
          partial: false,
          inaccessible: 0,
          hardLinks: 0
        })
      },
      f.repoId
    );
    expect(customReviewed.ok).toBe(true);
    if (!customReviewed.ok) return;
    expect(customReviewed.value.checkouts.find((c) => c.path === f.repo)?.bytes).toBe(10_000);
    expect(customReviewed.value.checkouts.find((c) => c.path === outerPath)?.bytes).toBe(4_000);
    expect(customReviewed.value.checkouts.find((c) => c.path === innerPath)?.bytes).toBe(6_000);
  });

  it("supersedes prior in-flight repo:removalReview calls from the same window even with distinct operationIds", async () => {
    const f = await createRepoFixture(() => {});
    const gates: Array<() => void> = [];
    const statusEntered: Array<() => void> = [];
    const nextStatus = (): Promise<void> =>
      new Promise((resolvePromise) => statusEntered.push(resolvePromise));

    const slowGit: GitExec = async (args, cwd, options) => {
      if (args[0] === "status") {
        statusEntered.shift()?.();
        await new Promise<void>((resolvePromise) => {
          gates.push(resolvePromise);
          options?.signal?.addEventListener("abort", () => resolvePromise(), { once: true });
        });
        if (options?.signal?.aborted) {
          return {
            ok: false,
            error: { kind: "git", code: "aborted", message: "aborted" }
          };
        }
      }
      return systemGit(args, cwd, options);
    };

    const bus = new CommandBus();
    registerRepoRemovalHandlers(bus, {
      db: f.db,
      git: slowGit,
      indexer: f.indexer,
      state: { lockForRemoval: async () => () => {} },
      operations: new WorktreeOperationQueue(),
      trash: trashIntoDirectory(join(f.root, "trash")),
      sizeWorkerModule: sizeWorkerEntry
    });

    const wait1 = nextStatus();
    const r1 = bus.dispatch(
      "repo:removalReview",
      { repoId: f.repoId, operationId: "op-1" },
      { webContentsId: 42 }
    );
    await wait1;

    const wait2 = nextStatus();
    const r2 = bus.dispatch(
      "repo:removalReview",
      { repoId: f.repoId, operationId: "op-2" },
      { webContentsId: 42 }
    );
    await wait2;

    const wait3 = nextStatus();
    const r3 = bus.dispatch(
      "repo:removalReview",
      { repoId: f.repoId, operationId: "op-3" },
      { webContentsId: 42 }
    );
    await wait3;

    for (const release of gates) release();
    const [res1, res2, res3] = await Promise.all([r1, r2, r3]);
    expect(!res1.ok && res1.error.code).toBe("aborted");
    expect(!res2.ok && res2.error.code).toBe("aborted");
    expect(res3.ok).toBe(true);
  });
});

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import {
  LARGE_CHECKOUT_INDEX_ENTRIES,
  canonicalizeConeDirectories,
  isPathInCone
} from "@pwrgit/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { GitExec } from "./dugite";
import { CheckoutCostTracker, readGitIndexHeader } from "./checkout-cost";
import {
  applySparseCheckout,
  inspectSparseCheckout,
  listSparseDirectories,
  planSparseCheckout,
  type SparseWorktreeTarget
} from "./sparse-checkout";
import { createSystemGit } from "./test-support/system-git";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function runFixtureGit(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input })
  });
}

function initRepo(
  root: string,
  files: Record<string, string>
): string {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  runFixtureGit(repo, ["init", "-q", "-b", "main"]);
  runFixtureGit(repo, ["config", "user.name", "Test"]);
  runFixtureGit(repo, ["config", "user.email", "test@example.org"]);
  runFixtureGit(repo, ["config", "commit.gpgSign", "false"]);
  runFixtureGit(repo, ["config", "core.autocrlf", "false"]);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(repo, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  runFixtureGit(repo, ["add", "."]);
  runFixtureGit(repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

const SAMPLE_TREE_FILES: Record<string, string> = {
  "README.md": "root readme\n",
  ".gitignore": "*.ign\n.env\nnode_modules/\nbuild/\n",
  "manifests/root-note.txt": "ancestor file\n",
  "manifests/p/p-note.txt": "p ancestor file\n",
  "manifests/p/PwrDrvr/pkg.yaml": "pwrdrvr\n",
  "manifests/p/Other/pkg.yaml": "other\n",
  "manifests/m/Mozilla/pkg.yaml": "mozilla\n",
  "packages/core/index.ts": "export const core = 1;\n",
  "packages/ui/button.tsx": "export const ui = 1;\n",
  "tools/lint/check.mjs": "export const lint = 1;\n"
};

const ALL_CONES = [
  "manifests",
  "manifests/p",
  "manifests/p/PwrDrvr",
  "manifests/p/Other",
  "manifests/m/Mozilla",
  "packages",
  "packages/core",
  "packages/ui",
  "tools/lint"
] as const;

const ALL_TRACKED_FILES = Object.keys(SAMPLE_TREE_FILES);

function targetOf(
  id: string,
  path: string,
  branch: string,
  isPrimary: boolean,
  siblingWorktreePaths: string[]
): SparseWorktreeTarget {
  return { id, path, branch, isPrimary, siblingWorktreePaths };
}

describe("sparse-checkout Git oracle, model, and scaling tests", () => {
  it("differential oracle: pure isPathInCone matches real Git sparse-checkout check-rules for every cone selection", async () => {
    const root = makeTempDir("pg-sparse-diff-");
    const repo = initRepo(root, SAMPLE_TREE_FILES);
    const git = createSystemGit();
    const target = targetOf("wt-main", repo, "main", true, []);

    await fc.assert(
      fc.asyncProperty(
        fc.subarray([...ALL_CONES], { minLength: 0, maxLength: 5 }),
        async (picked) => {
          const canonical = canonicalizeConeDirectories(picked);
          expect(canonical.ok).toBe(true);
          if (!canonical.ok) return;

          const plan = await planSparseCheckout(git, target, {
            kind: "set_cones",
            directories: picked
          });
          expect(plan.ok).toBe(true);
          if (!plan.ok) return;

          const applied = await applySparseCheckout(git, target, {
            worktreeId: target.id,
            action: { kind: "set_cones", directories: picked },
            expectedFingerprint: plan.value.fingerprint,
            allowIgnoredRemoval: true
          });
          expect(applied.ok).toBe(true);
          if (!applied.ok) return;

          const gitMatched = new Set(
            runFixtureGit(
              repo,
              ["sparse-checkout", "check-rules"],
              `${ALL_TRACKED_FILES.join("\n")}\n`
            )
              .split(/\r?\n/)
              .filter((line) => line.length > 0)
          );

          for (const relPath of ALL_TRACKED_FILES) {
            expect(isPathInCone(relPath, canonical.cones)).toBe(
              gitMatched.has(relPath)
            );
            // Filesystem oracle: checked-out tracked files match the cone rule.
            expect(existsSync(join(repo, relPath))).toBe(gitMatched.has(relPath));
          }

          // Inspect agrees with Git's sparse-checkout list.
          expect(applied.value.status.mode).toBe("cone");
          expect(applied.value.status.cones).toEqual(canonical.cones);
        }
      ),
      { numRuns: 15 }
    );
  });

  it("model: worktree-scoped cone mutations and restores never leak across primary and linked worktrees", async () => {
    const root = makeTempDir("pg-sparse-model-");
    const primary = initRepo(root, SAMPLE_TREE_FILES);
    const linked = join(root, "wt-feature");
    runFixtureGit(primary, ["worktree", "add", "-q", "-b", "feature", linked]);
    runFixtureGit(linked, ["config", "core.autocrlf", "false"]);

    const git = createSystemGit();
    const primaryTarget = targetOf("wt-primary", primary, "main", true, [linked]);
    const linkedTarget = targetOf("wt-linked", linked, "feature", false, [primary]);

    type WtState = { mode: "full" | "cone"; cones: string[] };
    const model: Record<"primary" | "linked", WtState> = {
      primary: { mode: "full", cones: [] },
      linked: { mode: "full", cones: [] }
    };

    const verifyAgainstOracle = async () => {
      for (const [key, tgt] of [
        ["primary", primaryTarget],
        ["linked", linkedTarget]
      ] as const) {
        const inspected = await inspectSparseCheckout(git, tgt);
        expect(inspected.ok).toBe(true);
        if (!inspected.ok) return;
        expect(inspected.value.mode).toBe(model[key].mode);
        expect(inspected.value.cones).toEqual(model[key].cones);

        for (const relPath of ALL_TRACKED_FILES) {
          const shouldExist =
            model[key].mode === "full" ||
            isPathInCone(relPath, model[key].cones);
          expect(existsSync(join(tgt.path, relPath))).toBe(shouldExist);
        }
      }
    };

    const opArb = fc.oneof(
      fc.record({
        kind: fc.constant("set" as const),
        who: fc.constantFrom("primary" as const, "linked" as const),
        cones: fc.subarray(["manifests/p/PwrDrvr", "packages/core", "tools/lint"], {
          minLength: 0,
          maxLength: 3
        })
      }),
      fc.record({
        kind: fc.constant("disable" as const),
        who: fc.constantFrom("primary" as const, "linked" as const)
      })
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 2, maxLength: 6 }),
        async (ops) => {
          // Reset both worktrees cleanly before each run.
          for (const [key, tgt] of [
            ["primary", primaryTarget],
            ["linked", linkedTarget]
          ] as const) {
            const p = await planSparseCheckout(git, tgt, { kind: "disable" });
            if (p.ok && !p.value.isNoOp) {
              await applySparseCheckout(git, tgt, {
                worktreeId: tgt.id,
                action: { kind: "disable" },
                expectedFingerprint: p.value.fingerprint
              });
            }
            model[key] = { mode: "full", cones: [] };
          }

          for (const op of ops) {
            const tgt = op.who === "primary" ? primaryTarget : linkedTarget;
            const action =
              op.kind === "disable"
                ? ({ kind: "disable" } as const)
                : ({ kind: "set_cones", directories: op.cones } as const);

            const planned = await planSparseCheckout(git, tgt, action);
            expect(planned.ok).toBe(true);
            if (!planned.ok) return;

            const applied = await applySparseCheckout(git, tgt, {
              worktreeId: tgt.id,
              action,
              expectedFingerprint: planned.value.fingerprint,
              allowIgnoredRemoval: true
            });
            expect(applied.ok).toBe(true);
            if (!applied.ok) return;

            if (op.kind === "disable") {
              model[op.who] = { mode: "full", cones: [] };
            } else {
              const canon = canonicalizeConeDirectories(op.cones);
              model[op.who] = {
                mode: "cone",
                cones: canon.ok ? canon.cones : []
              };
            }
            await verifyAgainstOracle();
          }
        }
      ),
      { numRuns: 8 }
    );
  });

  it("oracle: detects and gates Git's permanent deletion of ignored files inside dropped tracked directories", async () => {
    const root = makeTempDir("pg-sparse-ignored-");
    const repo = initRepo(root, SAMPLE_TREE_FILES);
    const git = createSystemGit();
    const target = targetOf("wt-main", repo, "main", true, []);

    // Ignored files inside tracked directory `packages/ui` (will be deleted by Git!)
    writeFileSync(join(repo, "packages/ui/.env"), "SECRET=keep-me\n", "utf8");
    mkdirSync(join(repo, "packages/ui/node_modules/pkg"), { recursive: true });
    writeFileSync(
      join(repo, "packages/ui/node_modules/pkg/index.js"),
      "module.exports = 1;\n",
      "utf8"
    );
    // Ignored file inside untracked-only top directory (Git preserves this!)
    mkdirSync(join(repo, "local_cache"), { recursive: true });
    writeFileSync(join(repo, "local_cache/data.ign"), "cache\n", "utf8");

    const action = {
      kind: "set_cones" as const,
      directories: ["manifests/p/PwrDrvr"]
    };
    const plan = await planSparseCheckout(git, target, action);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    expect(plan.value.requiresIgnoredRemovalConfirm).toBe(true);
    expect(plan.value.ignoredRisk.willDeleteIgnored).toBe(true);
    expect(plan.value.ignoredRisk.samplePaths).toContain("packages/ui/.env");
    expect(plan.value.ignoredRisk.samplePaths).not.toContain("local_cache/data.ign");

    // Refuses without explicit allowIgnoredRemoval opt-in and leaves .env intact.
    const refused = await applySparseCheckout(git, target, {
      worktreeId: target.id,
      action,
      expectedFingerprint: plan.value.fingerprint
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("ignored_removal_confirmation_required");
    }
    expect(existsSync(join(repo, "packages/ui/.env"))).toBe(true);

    // Succeeds with explicit opt-in and matches Git's actual filesystem oracle.
    const applied = await applySparseCheckout(git, target, {
      worktreeId: target.id,
      action,
      expectedFingerprint: plan.value.fingerprint,
      allowIgnoredRemoval: true
    });
    expect(applied.ok).toBe(true);
    expect(existsSync(join(repo, "packages/ui/.env"))).toBe(false);
    expect(existsSync(join(repo, "packages/ui/node_modules/pkg/index.js"))).toBe(false);
    expect(existsSync(join(repo, "local_cache/data.ign"))).toBe(true);
  });

  it("oracle: preserves legacy non-cone definitions without silent conversion (including hand-edited files and shared config)", async () => {
    const root = makeTempDir("pg-sparse-legacy-");
    const primary = initRepo(root, SAMPLE_TREE_FILES);
    // Legacy shared local config (pre-worktreeConfig) with non-cone patterns.
    runFixtureGit(primary, ["config", "core.sparseCheckout", "true"]);
    runFixtureGit(primary, ["config", "core.sparseCheckoutCone", "false"]);
    mkdirSync(join(primary, ".git/info"), { recursive: true });
    writeFileSync(
      join(primary, ".git/info/sparse-checkout"),
      "*.md\npackages/core/*\n",
      "utf8"
    );
    runFixtureGit(primary, ["read-tree", "-mu", "HEAD"]);

    const linked = join(root, "wt-linked");
    runFixtureGit(primary, ["worktree", "add", "-q", "-b", "side", linked]);
    const git = createSystemGit();
    const primaryTarget = targetOf("wt-primary", primary, "main", true, [linked]);
    const linkedTarget = targetOf("wt-linked", linked, "side", false, [primary]);

    const inspected = await inspectSparseCheckout(git, linkedTarget);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    expect(inspected.value.mode).toBe("non_cone");
    expect(inspected.value.legacyPatterns).toEqual(["*.md", "packages/core/*"]);

    // Attempting to apply cone mode without explicit conversion opt-in MUST refuse.
    const coneAction = {
      kind: "set_cones" as const,
      directories: ["manifests/p/PwrDrvr"]
    };
    const plan = await planSparseCheckout(git, linkedTarget, coneAction);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.value.requiresLegacyConversionConfirm).toBe(true);

    const refused = await applySparseCheckout(git, linkedTarget, {
      worktreeId: linkedTarget.id,
      action: coneAction,
      expectedFingerprint: plan.value.fingerprint,
      allowIgnoredRemoval: true
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("legacy_non_cone_confirmation_required");
    }

    // With explicit conversion opt-in, linked worktree converts while primary keeps legacy rules!
    const converted = await applySparseCheckout(git, linkedTarget, {
      worktreeId: linkedTarget.id,
      action: coneAction,
      expectedFingerprint: plan.value.fingerprint,
      allowLegacyNonConeConversion: true,
      allowIgnoredRemoval: true
    });
    expect(converted.ok).toBe(true);
    if (!converted.ok) return;
    expect(converted.value.status.mode).toBe("cone");
    expect(converted.value.status.cones).toEqual(["manifests/p/PwrDrvr"]);
    expect(converted.value.status.worktreeConfigEnabled).toBe(true);

    const primaryAfter = await inspectSparseCheckout(git, primaryTarget);
    expect(primaryAfter.ok).toBe(true);
    if (!primaryAfter.ok) return;
    expect(primaryAfter.value.mode).toBe("non_cone");
    expect(primaryAfter.value.legacyPatterns).toEqual(["*.md", "packages/core/*"]);

    // Also verify hand-edited non-cone patterns even when core.sparseCheckoutCone=true.
    const sparseFile = runFixtureGit(linked, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "info/sparse-checkout"
    ]).trim();
    writeFileSync(sparseFile, "*.yaml\n!manifests/m/*\n", "utf8");
    const handEdited = await inspectSparseCheckout(git, linkedTarget);
    expect(handEdited.ok).toBe(true);
    if (!handEdited.ok) return;
    expect(handEdited.value.mode).toBe("non_cone");

    // Restoring full checkout works cleanly from non-cone mode.
    const disablePlan = await planSparseCheckout(git, linkedTarget, {
      kind: "disable"
    });
    expect(disablePlan.ok).toBe(true);
    if (!disablePlan.ok) return;
    const restored = await applySparseCheckout(git, linkedTarget, {
      worktreeId: linkedTarget.id,
      action: { kind: "disable" },
      expectedFingerprint: disablePlan.value.fingerprint
    });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.status.mode).toBe("full");
    expect(existsSync(join(linked, "tools/lint/check.mjs"))).toBe(true);
  });

  it("oracle: protects staged changes, unstaged deletions, unmerged conflicts, and preserves unstaged edits and untracked files", async () => {
    const root = makeTempDir("pg-sparse-dirty-");
    const repo = initRepo(root, SAMPLE_TREE_FILES);
    const git = createSystemGit();
    const target = targetOf("wt-main", repo, "main", true, []);
    const action = {
      kind: "set_cones" as const,
      directories: ["manifests/p/PwrDrvr"]
    };

    // 1. Staged modification outside cone -> blocked.
    writeFileSync(join(repo, "packages/core/index.ts"), "export const core = 2;\n");
    runFixtureGit(repo, ["add", "packages/core/index.ts"]);
    const stagedPlan = await planSparseCheckout(git, target, action);
    expect(stagedPlan.ok).toBe(true);
    if (!stagedPlan.ok) return;
    expect(stagedPlan.value.blockers.map((b) => b.code)).toContain(
      "staged_outside_cone"
    );
    const stagedApply = await applySparseCheckout(git, target, {
      worktreeId: target.id,
      action,
      expectedFingerprint: stagedPlan.value.fingerprint
    });
    expect(stagedApply.ok).toBe(false);
    runFixtureGit(repo, ["reset", "-q", "HEAD", "packages/core/index.ts"]);
    runFixtureGit(repo, ["checkout", "--", "packages/core/index.ts"]);

    // 2. Unstaged deletion outside cone -> blocked (prevents silent skip-worktree wipe).
    unlinkSync(join(repo, "tools/lint/check.mjs"));
    const delPlan = await planSparseCheckout(git, target, action);
    expect(delPlan.ok).toBe(true);
    if (!delPlan.ok) return;
    expect(delPlan.value.blockers.map((b) => b.code)).toContain(
      "unstaged_deletion_outside_cone"
    );
    runFixtureGit(repo, ["checkout", "--", "tools/lint/check.mjs"]);

    // 3. Unstaged modification + untracked file outside cone -> warned, allowed, and PRESERVED on disk.
    writeFileSync(join(repo, "packages/ui/button.tsx"), "local edit\n");
    writeFileSync(join(repo, "tools/lint/notes.txt"), "local untracked\n");
    const warnPlan = await planSparseCheckout(git, target, action);
    expect(warnPlan.ok).toBe(true);
    if (!warnPlan.ok) return;
    expect(warnPlan.value.blockers).toEqual([]);
    expect(warnPlan.value.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["dirty_outside_cone", "untracked_outside_cone"])
    );

    // 4. Mutate before apply -> fingerprint mismatch fails with `plan_stale`.
    writeFileSync(join(repo, "tools/lint/second.txt"), "new file\n");
    const staleApply = await applySparseCheckout(git, target, {
      worktreeId: target.id,
      action,
      expectedFingerprint: warnPlan.value.fingerprint
    });
    expect(staleApply.ok).toBe(false);
    if (!staleApply.ok) expect(staleApply.error.code).toBe("plan_stale");

    // Re-plan and apply: both local files survive!
    const freshPlan = await planSparseCheckout(git, target, action);
    expect(freshPlan.ok).toBe(true);
    if (!freshPlan.ok) return;
    const applied = await applySparseCheckout(git, target, {
      worktreeId: target.id,
      action,
      expectedFingerprint: freshPlan.value.fingerprint
    });
    expect(applied.ok).toBe(true);
    expect(readFileSync(join(repo, "packages/ui/button.tsx"), "utf8")).toBe(
      "local edit\n"
    );
    expect(readFileSync(join(repo, "tools/lint/notes.txt"), "utf8")).toBe(
      "local untracked\n"
    );

    // 5. Merge conflict blocks sparse-checkout changes.
    runFixtureGit(repo, ["checkout", "--", "packages/ui/button.tsx"]);
    rmSync(join(repo, "tools/lint/notes.txt"));
    rmSync(join(repo, "tools/lint/second.txt"));
    runFixtureGit(repo, ["sparse-checkout", "disable"]);
    runFixtureGit(repo, ["checkout", "-q", "-b", "branch-a"]);
    writeFileSync(join(repo, "packages/core/index.ts"), "branch-a\n");
    runFixtureGit(repo, ["commit", "-q", "-am", "a"]);
    runFixtureGit(repo, ["checkout", "-q", "main"]);
    writeFileSync(join(repo, "packages/core/index.ts"), "main-edit\n");
    runFixtureGit(repo, ["commit", "-q", "-am", "main"]);
    try {
      runFixtureGit(repo, ["merge", "branch-a"]);
    } catch {
      // Expected merge conflict.
    }
    const conflictPlan = await planSparseCheckout(git, target, action);
    expect(conflictPlan.ok).toBe(true);
    if (!conflictPlan.ok) return;
    expect(conflictPlan.value.blockers.map((b) => b.code)).toContain(
      "unmerged_paths"
    );
  });

  it("oracle: handles unborn HEAD repositories and lazy directory listing cleanly", async () => {
    const root = makeTempDir("pg-sparse-unborn-");
    const unborn = join(root, "unborn");
    mkdirSync(unborn);
    runFixtureGit(unborn, ["init", "-q", "-b", "main"]);
    const git = createSystemGit();
    const target = targetOf("wt-unborn", unborn, "main", true, []);

    const inspected = await inspectSparseCheckout(git, target);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    expect(inspected.value.head).toBeNull();
    expect(inspected.value.mode).toBe("full");

    const dirs = await listSparseDirectories(git, target.id, target.path);
    expect(dirs.ok).toBe(true);
    if (!dirs.ok) return;
    expect(dirs.value.entries).toEqual([]);
  });

  it("scaling probe: inspect, index header, and single-level dir listing stay O(1) Git spawns as repository tree grows n -> 2n -> 4n", async () => {
    const counts: Array<{
      n: number;
      inspectSpawns: number;
      listRootSpawns: number;
      listNestedSpawns: number;
      indexEntries: number | null;
    }> = [];

    for (const n of [4, 8, 16]) {
      const root = makeTempDir(`pg-sparse-scale-${n}-`);
      const files: Record<string, string> = { "README.md": "root\n" };
      for (let i = 0; i < n; i += 1) {
        files[`dir-${String(i).padStart(2, "0")}/sub-a/f1.txt`] = "a\n";
        files[`dir-${String(i).padStart(2, "0")}/sub-b/f2.txt`] = "b\n";
      }
      const repo = initRepo(root, files);
      const baseGit = createSystemGit();
      let spawns = 0;
      const countingGit: GitExec = (args, cwd, opts) => {
        spawns += 1;
        return baseGit(args, cwd, opts);
      };
      const target = targetOf(`wt-${n}`, repo, "main", true, []);

      // Index header costs 0 Git spawns and reports exact entry count!
      const header = readGitIndexHeader(repo);
      expect(spawns).toBe(0);
      expect(header?.entries).toBe(1 + n * 2);

      // Inspect costs constant O(1) Git spawns (independent of n).
      spawns = 0;
      const inspected = await inspectSparseCheckout(countingGit, target, {
        sparseIndexSupported: true
      });
      expect(inspected.ok).toBe(true);
      const inspectSpawns = spawns;

      // Root listing costs constant O(1) Git spawns (2: rev-parse HEAD + ls-tree -d).
      spawns = 0;
      const rootDirs = await listSparseDirectories(countingGit, target.id, repo);
      expect(rootDirs.ok).toBe(true);
      if (rootDirs.ok) expect(rootDirs.value.entries.length).toBe(n);
      const listRootSpawns = spawns;

      // Expanding one subdirectory costs constant O(1) Git spawns.
      spawns = 0;
      const subDirs = await listSparseDirectories(countingGit, target.id, repo, {
        parentDir: "dir-00"
      });
      expect(subDirs.ok).toBe(true);
      if (subDirs.ok) {
        expect(subDirs.value.entries.map((e) => e.path)).toEqual([
          "dir-00/sub-a",
          "dir-00/sub-b"
        ]);
      }
      const listNestedSpawns = spawns;

      counts.push({
        n,
        inspectSpawns,
        listRootSpawns,
        listNestedSpawns,
        indexEntries: header?.entries ?? null
      });
    }

    // Spawn counts must be completely flat across n, 2n, 4n.
    expect(new Set(counts.map((c) => c.inspectSpawns)).size).toBe(1);
    expect(new Set(counts.map((c) => c.listRootSpawns)).size).toBe(1);
    expect(new Set(counts.map((c) => c.listNestedSpawns)).size).toBe(1);
    expect(counts[0]!.inspectSpawns).toBeLessThanOrEqual(3);
    expect(counts[0]!.listRootSpawns).toBe(2);
    expect(counts[0]!.listNestedSpawns).toBe(2);
  });

  it("scaling guard: large full checkouts skip full --ignored scans while still requiring ignored-removal confirmation", async () => {
    const root = makeTempDir("pg-sparse-large-guard-");
    const repo = initRepo(root, SAMPLE_TREE_FILES);
    const baseGit = createSystemGit();
    const observedArgs: string[][] = [];
    const spyingGit: GitExec = (args, cwd, opts) => {
      observedArgs.push(args);
      return baseGit(args, cwd, opts);
    };

    // Simulate a Winget-sized checkout cost via CheckoutCostTracker override.
    const tracker = new CheckoutCostTracker();
    tracker.assess = () => ({
      indexEntries: LARGE_CHECKOUT_INDEX_ENTRIES + 10_000,
      indexBytes: 98 * 1024 * 1024,
      lastStatusDurationMs: 13_440,
      level: "large",
      reasons: ["index_entries", "index_bytes", "slow_status"]
    });

    const target = targetOf("wt-winget", repo, "main", true, []);
    const plan = await planSparseCheckout(
      spyingGit,
      target,
      { kind: "set_cones", directories: ["manifests/p/PwrDrvr"] },
      { costTracker: tracker, sparseIndexSupported: true }
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    // Must NOT have spawned `--ignored=matching` on a huge full checkout.
    expect(
      observedArgs.some((args) => args.some((a) => a.startsWith("--ignored")))
    ).toBe(false);
    // Yet still warns and requires explicit ignored-removal confirmation!
    expect(plan.value.requiresIgnoredRemovalConfirm).toBe(true);
    expect(plan.value.ignoredRisk.willDeleteIgnored).toBe(true);
    expect(plan.value.ignoredRisk.detectionSkippedReason).toBeTruthy();
  });
});

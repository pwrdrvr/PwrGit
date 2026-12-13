import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBudgetThreadEnv,
  DEFAULT_LOCAL_CPU_BUDGET,
  hasCliFlag,
  isCiEnvironment,
  resolveLocalCpuBudget,
  THREAD_POOL_ENV_KEYS,
} from "./local-cpu-budget.mjs";
import {
  GIB,
  getToolResourcePolicy,
  resourceCommand,
  resourceEnvironment,
} from "./tool-resource-policy.mjs";

/**
 * Rule: outside CI, local repository commands run through `resource-run.mjs`
 * resolve their CPU budget from `PWRAGENT_CPU_BUDGET` → active grant in
 * `<pwragentRoot>/runtime/machine-cpu-budgets/*.json` → 4-CPU local fallback
 * (clamped to host CPUs), populate unset thread-pool env vars, and cap Vitest
 * and Oxlint parallelism without overriding explicit caller flags/env or
 * low-memory (< 16 GiB) single-worker limits. In CI, commands stay uncapped.
 *
 * Pre-fix failure mode: `tool-resource-policy.mjs` only constrained when
 * `effectiveMemory < 16 GiB`, so high-RAM workstations left Vitest, Oxlint,
 * TS7 (`GOMAXPROCS`), Rolldown, Tokio, Rayon, and Cargo (`build:native`)
 * completely uncapped even when a PwrAgent CPU checkout was active.
 */

const RESOURCE_RUN_SCRIPT = fileURLToPath(new URL("./resource-run.mjs", import.meta.url));
const ALL_BUDGET_ENV_KEYS = [...THREAD_POOL_ENV_KEYS, "UV_THREADPOOL_SIZE"];
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeBudgetSnapshot(pwragentRoot, profile, grants, capacity = 18) {
  const dir = path.join(pwragentRoot, "runtime", "machine-cpu-budgets");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${profile}.json`),
    JSON.stringify({
      version: 1,
      instanceId: `inst-${profile}`,
      profile,
      capacity,
      updatedAt: 1_000,
      grants,
    }),
    "utf8",
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("local CPU budget resolution", () => {
  it("resolves every active worktree grant to its exact units and ignores unrelated, expired, or CI runs", () => {
    const dirSegmentArb = fc.stringMatching(/^[a-z0-9]{2,8}$/);
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 32 }),
      fc.integer({ min: 1, max: 32 }),
      dirSegmentArb,
      dirSegmentArb,
      dirSegmentArb,
      fc.integer({ min: 100, max: 100_000 }),
      (targetUnits, otherUnits, targetName, otherName, subName, now) => {
        fc.pre(targetName !== otherName);
        const root = makeTempDir("pwrgit-budget-prop-");
        const worktrees = path.join(root, "worktrees");
        const targetWorktree = path.join(worktrees, targetName);
        const nestedDir = path.join(targetWorktree, subName);
        const otherWorktree = path.join(worktrees, otherName);
        mkdirSync(nestedDir, { recursive: true });
        mkdirSync(otherWorktree, { recursive: true });

        writeBudgetSnapshot(root, "default", [
          {
            allocationId: "alloc-target",
            units: targetUnits,
            deadlineAt: now + 60_000,
            backend: "claude",
            threadId: "t-target",
            directories: [targetWorktree],
          },
          {
            allocationId: "alloc-other",
            units: otherUnits,
            deadlineAt: now + 60_000,
            backend: "codex",
            threadId: "t-other",
            directories: [otherWorktree],
          },
          {
            allocationId: "alloc-expired",
            units: 1,
            deadlineAt: now,
            backend: "claude",
            threadId: "t-expired",
            directories: [targetWorktree],
          },
        ]);

        const env = { PWRAGENT_HOME: root };
        const expectedDefault = Math.min(DEFAULT_LOCAL_CPU_BUDGET, Math.max(1, os.availableParallelism()));
        expect(resolveLocalCpuBudget({ cwd: targetWorktree, env, now })?.units).toBe(targetUnits);
        expect(resolveLocalCpuBudget({ cwd: nestedDir, env, now })?.units).toBe(targetUnits);
        expect(resolveLocalCpuBudget({ cwd: otherWorktree, env, now })?.units).toBe(otherUnits);
        expect(resolveLocalCpuBudget({ cwd: worktrees, env, now })).toEqual({ units: expectedDefault, source: "default" });
        expect(resolveLocalCpuBudget({ cwd: worktrees, env, now, fallback: null })).toBeUndefined();
        expect(resolveLocalCpuBudget({ cwd: targetWorktree, env: { ...env, CI: "true" }, now })).toBeUndefined();
        expect(resolveLocalCpuBudget({ cwd: targetWorktree, env: { ...env, CI: "false", GITHUB_ACTIONS: "true" }, now })).toBeUndefined();
      },
    ), { numRuns: 40 });
  });

  it("prefers deepest matching directory, uses minimum on same-directory overlap, and isolates thread identity", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 16 }),
      fc.integer({ min: 1, max: 16 }),
      fc.integer({ min: 1, max: 16 }),
      (parentUnits, childUnitsA, childUnitsB) => {
        const root = makeTempDir("pwrgit-budget-depth-");
        const parentDir = path.join(root, "repo");
        const childDir = path.join(parentDir, "sub");
        mkdirSync(childDir, { recursive: true });
        const now = 5_000;

        writeBudgetSnapshot(root, "default", [
          {
            allocationId: "alloc-parent",
            units: parentUnits,
            deadlineAt: now + 10_000,
            backend: "codex",
            threadId: "t-parent",
            directories: [parentDir],
          },
          {
            allocationId: "alloc-child-a",
            units: childUnitsA,
            deadlineAt: now + 10_000,
            backend: "claude",
            threadId: "t-a",
            directories: [childDir],
          },
          {
            allocationId: "alloc-child-b",
            units: childUnitsB,
            deadlineAt: now + 10_000,
            backend: "claude",
            threadId: "t-b",
            directories: [childDir],
          },
        ]);

        const baseEnv = { PWRAGENT_HOME: root };
        const resolvedOverlap = resolveLocalCpuBudget({ cwd: childDir, env: baseEnv, now });
        expect(resolvedOverlap?.units).toBe(Math.min(childUnitsA, childUnitsB));
        expect(resolvedOverlap?.source).toBe("directory-checkout");
        expect(resolvedOverlap?.allocationId).toBe(
          childUnitsB < childUnitsA ? "alloc-child-b" : "alloc-child-a",
        );

        // Matching thread ID + optional backend selects the caller's own grant.
        expect(resolveLocalCpuBudget({
          cwd: childDir,
          env: { ...baseEnv, PWRAGENT_BACKEND: "claude", PWRAGENT_THREAD_ID: "t-a" },
          now,
        })).toMatchObject({ units: childUnitsA, source: "thread-checkout", allocationId: "alloc-child-a" });
        expect(resolveLocalCpuBudget({
          cwd: childDir,
          env: { ...baseEnv, PWRAGENT_THREAD_ID: "t-b" },
          now,
        })).toMatchObject({ units: childUnitsB, source: "thread-checkout", allocationId: "alloc-child-b" });

        // Mismatched backend or unreserved thread must never inherit another thread's directory grant.
        expect(resolveLocalCpuBudget({
          cwd: childDir,
          env: { ...baseEnv, PWRAGENT_BACKEND: "codex", PWRAGENT_THREAD_ID: "t-a" },
          now,
          fallback: null,
        })).toBeUndefined();
        expect(resolveLocalCpuBudget({
          cwd: childDir,
          env: { ...baseEnv, PWRAGENT_BACKEND: "claude", PWRAGENT_THREAD_ID: "t-unreserved" },
          now,
          fallback: null,
        })).toBeUndefined();
      },
    ), { numRuns: 40 });
  });

  it("matches subdirectories beginning with '..' while rejecting sibling prefix matches on POSIX and Windows", () => {
    const root = makeTempDir("pwrgit-budget-dotdot-");
    const worktree = path.join(root, "wt");
    const dotdotSubdir = path.join(worktree, "..cache", "nested");
    const siblingPrefixDir = path.join(root, "wt-other");
    mkdirSync(dotdotSubdir, { recursive: true });
    mkdirSync(siblingPrefixDir, { recursive: true });
    const now = 5_000;

    writeBudgetSnapshot(root, "default", [
      {
        allocationId: "alloc-dotdot",
        units: 6,
        deadlineAt: now + 10_000,
        backend: "codex",
        threadId: "t-dotdot",
        directories: [worktree],
      },
      {
        allocationId: "alloc-win",
        units: 5,
        deadlineAt: now + 10_000,
        backend: "codex",
        threadId: "t-win",
        directories: ["C:\\Users\\Dev\\Worktrees\\Repo"],
      },
    ]);

    const env = { PWRAGENT_HOME: root };
    expect(resolveLocalCpuBudget({ cwd: dotdotSubdir, env, now, fallback: null })?.units).toBe(6);
    expect(resolveLocalCpuBudget({ cwd: siblingPrefixDir, env, now, fallback: null })).toBeUndefined();
    expect(resolveLocalCpuBudget({
      cwd: "c:\\users\\dev\\worktrees\\repo\\..cache\\sub",
      env,
      now,
      platform: "win32",
      fallback: null,
    })?.units).toBe(5);
    expect(resolveLocalCpuBudget({
      cwd: "c:\\users\\dev\\worktrees\\repo-other",
      env,
      now,
      platform: "win32",
      fallback: null,
    })).toBeUndefined();
    expect(resolveLocalCpuBudget({
      cwd: "d:\\users\\dev\\worktrees\\repo",
      env,
      now,
      platform: "win32",
      fallback: null,
    })).toBeUndefined();
  });

  it("honors PWRAGENT_CPU_BUDGET over grants, clamps fallback to host CPUs, and ignores invalid values", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 64 }),
      fc.integer({ min: 1, max: 64 }),
      fc.integer({ min: 1, max: 16 }),
      (envUnits, hostCpus, fallback) => {
        const emptyBudgetDir = path.join(os.tmpdir(), "nonexistent-pwrgit-budget-dir");
        expect(resolveLocalCpuBudget({
          env: { PWRAGENT_CPU_BUDGET: String(envUnits) },
          budgetDir: emptyBudgetDir,
          hostCpus,
          fallback,
        })).toEqual({ units: envUnits, source: "env" });

        expect(resolveLocalCpuBudget({
          env: { PWRAGENT_CPU_BUDGET: "0" },
          budgetDir: emptyBudgetDir,
          hostCpus,
          fallback,
        })).toEqual({ units: Math.min(fallback, hostCpus), source: "default" });

        expect(resolveLocalCpuBudget({
          env: { PWRAGENT_CPU_BUDGET: "not-a-number" },
          budgetDir: emptyBudgetDir,
          hostCpus,
          fallback,
        })).toEqual({ units: Math.min(fallback, hostCpus), source: "default" });
      },
    ));
  });

  it("populates all unset thread-pool env vars while preserving explicit overrides", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 32 }),
      fc.subarray(ALL_BUDGET_ENV_KEYS),
      (units, overriddenKeys) => {
        const baseEnv = {};
        for (const key of overriddenKeys) {
          baseEnv[key] = "99";
        }
        const overrides = buildBudgetThreadEnv(units, baseEnv);
        for (const key of overriddenKeys) {
          expect(overrides[key]).toBeUndefined();
        }
        for (const key of THREAD_POOL_ENV_KEYS) {
          if (!overriddenKeys.includes(key)) {
            expect(overrides[key]).toBe(String(units));
          }
        }
        if (!overriddenKeys.includes("UV_THREADPOOL_SIZE")) {
          expect(overrides.UV_THREADPOOL_SIZE).toBe(String(Math.min(4, units)));
        }
      },
    ));
  });

  it("caps Vitest and Oxlint on high-RAM hosts without overriding explicit flags, low-RAM limits, or CI", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 16 }),
      (units) => {
        const highPolicy = getToolResourcePolicy({
          hostMemory: 64 * GIB,
          constrainedMemory: 0,
          cgroupLimits: [],
          env: { PWRAGENT_CPU_BUDGET: String(units) },
          budgetDir: path.join(os.tmpdir(), "nonexistent-pwrgit-budget-dir"),
        });
        expect(highPolicy.constrained).toBe(false);
        expect(highPolicy.cpuBudget).toEqual({ units, source: "env" });

        // Vitest gets --maxWorkers=N (before --), unless explicitly overridden.
        expect(resourceCommand("vitest", ["run"], highPolicy)).toEqual(["run", `--maxWorkers=${units}`]);
        expect(resourceCommand("vitest", ["run", "--", "foo.test.ts"], highPolicy)).toEqual([
          "run", `--maxWorkers=${units}`, "--", "foo.test.ts",
        ]);
        const explicitVitest = ["run", "--maxWorkers=2"];
        expect(resourceCommand("vitest", explicitVitest, highPolicy)).toBe(explicitVitest);
        expect(resourceCommand("vitest", ["run"], highPolicy, 2048, { VITEST_MAX_WORKERS: "7" })).toEqual([
          "run", "--maxWorkers=7",
        ]);

        // Oxlint gets --threads=N (before --), respecting explicit CLI or OXLINT_THREADS.
        expect(resourceCommand("oxlint", [], highPolicy)).toEqual([`--threads=${units}`]);
        expect(resourceCommand("oxlint", ["--", "scripts/foo.mjs"], highPolicy)).toEqual([
          `--threads=${units}`, "--", "scripts/foo.mjs",
        ]);
        const explicitOxlint = ["--threads", "2"];
        expect(resourceCommand("oxlint", explicitOxlint, highPolicy)).toBe(explicitOxlint);
        expect(resourceCommand("oxlint", [], highPolicy, 2048, { OXLINT_THREADS: "3" })).toEqual([
          "--threads=3",
        ]);

        // Low-RAM (< 16 GiB) still forces Vitest to single-worker mode even when cpuBudget > 1.
        const lowPolicy = getToolResourcePolicy({
          hostMemory: 8 * GIB,
          constrainedMemory: 0,
          cgroupLimits: [],
          env: { PWRAGENT_CPU_BUDGET: String(units) },
          budgetDir: path.join(os.tmpdir(), "nonexistent-pwrgit-budget-dir"),
        });
        expect(lowPolicy.constrained).toBe(true);
        expect(resourceCommand("vitest", ["run"], lowPolicy)).toEqual([
          "run", "--maxWorkers=1", "--no-file-parallelism", "--maxConcurrency=1",
        ]);
        expect(resourceCommand("oxlint", [], lowPolicy)).toEqual([`--threads=${units}`]);

        // CI never caps env or argv.
        const ciEnv = { CI: "true", PWRAGENT_CPU_BUDGET: String(units) };
        const ciPolicy = getToolResourcePolicy({
          hostMemory: 64 * GIB,
          constrainedMemory: 0,
          cgroupLimits: [],
          env: ciEnv,
        });
        expect(ciPolicy.cpuBudget).toBeUndefined();
        expect(resourceEnvironment("vitest", ["run"], ciEnv, ciPolicy)).toBe(ciEnv);
        const ciArgs = ["run"];
        expect(resourceCommand("vitest", ciArgs, ciPolicy)).toBe(ciArgs);
      },
    ));
  });

  it("detects CLI flags before '--' and recognizes CI flags consistently", () => {
    expect(hasCliFlag(["--maxWorkers=4"], ["--maxWorkers"])).toBe(true);
    expect(hasCliFlag(["--max-workers", "4"], ["--maxWorkers", "--max-workers"])).toBe(true);
    expect(hasCliFlag(["--", "--maxWorkers=4"], ["--maxWorkers"])).toBe(false);
    expect(hasCliFlag(["--threads", "2"], ["--threads"])).toBe(true);
    expect(hasCliFlag(["--", "--threads=2"], ["--threads"])).toBe(false);

    expect(isCiEnvironment({})).toBe(false);
    expect(isCiEnvironment({ CI: "false" })).toBe(false);
    expect(isCiEnvironment({ CI: "0" })).toBe(false);
    expect(isCiEnvironment({ CI: "true" })).toBe(true);
    expect(isCiEnvironment({ CI: "1" })).toBe(true);
    expect(isCiEnvironment({ CI: "false", GITHUB_ACTIONS: "true" })).toBe(true);
  });
});

describe("resource-run local CPU budget subprocess oracle", () => {
  it("propagates active grant, fallback, overrides, and CI bypass to spawned commands", () => {
    const pwragentRoot = makeTempDir("pwrgit-budget-oracle-home-");
    const worktree = makeTempDir("pwrgit-budget-oracle-wt-");
    const emptyHome = makeTempDir("pwrgit-budget-oracle-empty-");
    writeBudgetSnapshot(pwragentRoot, "default", [
      {
        allocationId: "alloc-oracle",
        units: 6,
        deadlineAt: Date.now() + 300_000,
        backend: "claude",
        threadId: "thread-oracle",
        directories: [worktree],
      },
    ]);

    const probe = (extraEnv = {}) => {
      const env = { ...process.env };
      delete env.CI;
      delete env.GITHUB_ACTIONS;
      delete env.PWRAGENT_CPU_BUDGET;
      delete env.PWRAGENT_THREAD_ID;
      delete env.PWRAGENT_BACKEND;
      delete env.PWRAGENT_TOOL_RESOURCE_OWNER;
      for (const key of ALL_BUDGET_ENV_KEYS) delete env[key];
      Object.assign(env, { PWRAGENT_HOME: pwragentRoot, ...extraEnv });

      const result = spawnSync(
        process.execPath,
        [
          RESOURCE_RUN_SCRIPT,
          process.execPath,
          "-e",
          `console.log(JSON.stringify(${JSON.stringify(ALL_BUDGET_ENV_KEYS)}.reduce((acc, k) => { acc[k] = process.env[k] ?? null; return acc; }, {})))`,
        ],
        { cwd: worktree, env, encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout.trim());
    };

    const expectedAll = (units) => ({
      CARGO_BUILD_JOBS: String(units),
      RUST_TEST_THREADS: String(units),
      RAYON_NUM_THREADS: String(units),
      TOKIO_WORKER_THREADS: String(units),
      ROLLDOWN_WORKER_THREADS: String(units),
      GOMAXPROCS: String(units),
      OXLINT_THREADS: String(units),
      UV_THREADPOOL_SIZE: String(Math.min(4, units)),
    });
    const expectedDefault = Math.min(DEFAULT_LOCAL_CPU_BUDGET, Math.max(1, os.availableParallelism()));

    // Active directory grant (6 CPUs).
    expect(probe()).toEqual(expectedAll(6));

    // Explicit thread match (6 CPUs).
    expect(probe({ PWRAGENT_THREAD_ID: "thread-oracle", PWRAGENT_BACKEND: "claude" })).toEqual(expectedAll(6));

    // Unreserved thread falls back to default (4 CPUs), never borrowing another thread's grant.
    expect(probe({ PWRAGENT_THREAD_ID: "thread-other", PWRAGENT_BACKEND: "claude" })).toEqual(expectedAll(expectedDefault));

    // No grant file falls back to default (4 CPUs).
    expect(probe({ PWRAGENT_HOME: emptyHome })).toEqual(expectedAll(expectedDefault));

    // Explicit PWRAGENT_CPU_BUDGET overrides grant, and explicit per-tool vars win over budget.
    expect(probe({ PWRAGENT_CPU_BUDGET: "3", CARGO_BUILD_JOBS: "2", OXLINT_THREADS: "1" })).toEqual({
      ...expectedAll(3),
      CARGO_BUILD_JOBS: "2",
      OXLINT_THREADS: "1",
    });

    // CI leaves every thread-pool env var untouched (null).
    const allNull = Object.fromEntries(ALL_BUDGET_ENV_KEYS.map((key) => [key, null]));
    expect(probe({ CI: "true" })).toEqual(allNull);
    expect(probe({ CI: "false", GITHUB_ACTIONS: "true" })).toEqual(allNull);
  });
});

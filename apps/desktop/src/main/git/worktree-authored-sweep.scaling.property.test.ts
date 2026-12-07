import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { RECENT_MS } from "@pwrgit/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import type { GitExec } from "./dugite";
import { collectWatchedConfigFiles, readScopedConfiguration } from "./checkout-config-variance";
import { RepoIndexer } from "./repo-indexer";
import { createSystemGit } from "./test-support/system-git";
import { WorktreeStateService } from "./worktree-state";

const MY_EMAIL = "mine@example.test";
const OTHER_EMAIL = "theirs@example.test";
const BASE_NOW = Date.parse("2026-12-06T18:00:00.000Z");
const INTERVAL_MS = 15 * 60_000;

type GitStartCounts = {
  total: number;
  log: number;
  config: number;
  forEachRef: number;
  nonZeroExit: number;
};

function createFixture(prefix: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const globalConfig = join(root, "global.gitconfig");
  writeFileSync(globalConfig, `[user]\n\tname = Me\n\temail = ${MY_EMAIL}\n`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1"
  };
  const db = openDatabase(":memory:");
  const baseGit = createSystemGit({ env });
  const indexer = new RepoIndexer(db, baseGit);
  const profiles = new ProfileService(db);

  const runGit = (dir: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string =>
    execFileSync("git", ["-C", dir, "-c", `core.hooksPath=${join(root, "no-hooks")}`, ...args], {
      cwd: tmpdir(),
      encoding: "utf8",
      env: { ...env, ...extraEnv }
    }).trim();

  const commit = (
    dir: string,
    msg: string,
    committerIso: string,
    authorIso = committerIso,
    authorEmail = MY_EMAIL
  ): string => {
    runGit(dir, ["-c", "commit.gpgSign=false", "commit", "-q", "--allow-empty", "-m", msg], {
      GIT_AUTHOR_NAME: "Author",
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_AUTHOR_DATE: authorIso,
      GIT_COMMITTER_NAME: "Committer",
      GIT_COMMITTER_EMAIL: authorEmail,
      GIT_COMMITTER_DATE: committerIso
    });
    return runGit(dir, ["rev-parse", "HEAD"]);
  };

  const seedRepo = async (profileId: string, repoPath: string) => {
    const indexed = await indexer.indexRepoAt(profileId, repoPath);
    if (!indexed.ok) throw new Error(indexed.error.message);
    for (const w of indexed.value.worktrees) {
      db.prepare(
        `INSERT INTO worktree_state (
          worktree_id, branch, head, has_upstream, ahead, behind, dirty, behind_default,
          default_branch, merged_into_default, is_default_branch, updated_at
        ) VALUES (?, ?, '', 0, 0, 0, 0, 0, 'main', 0, 0, 'startup')`
      ).run(w.id, w.branch);
    }
    return indexed.value;
  };

  const oracle = async (checkoutPath: string, sinceMs: number): Promise<string | undefined> => {
    const since = new Date(sinceMs).toISOString();
    const log = await baseGit(
      ["log", `--since=${since}`, "--max-count=2000", "--format=%ae%x09%aI", "HEAD"],
      checkoutPath
    );
    if (!log.ok || log.value.exitCode !== 0) return undefined;
    const rows = log.value.stdout.split("\n").filter((r) => r !== "");
    if (rows.length === 0) return undefined;
    const email = await baseGit(["config", "--get", "user.email"], checkoutPath);
    if (!email.ok || email.value.exitCode !== 0) return undefined;
    const me = email.value.stdout.trim().toLowerCase();
    if (me === "") return undefined;
    for (const row of rows) {
      const [author, at] = row.split("\t");
      if (author?.trim().toLowerCase() !== me || at === undefined) continue;
      const authoredAt = Date.parse(at.trim());
      if (Number.isFinite(authoredAt) && authoredAt >= sinceMs) return at.trim();
    }
    return undefined;
  };

  const cleanup = () => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, globalConfig, env, db, baseGit, profiles, runGit, commit, seedRepo, oracle, cleanup };
}

function countingGit(baseGit: GitExec): { git: GitExec; counts: GitStartCounts; reset: () => void } {
  const counts: GitStartCounts = { total: 0, log: 0, config: 0, forEachRef: 0, nonZeroExit: 0 };
  const reset = () => {
    counts.total = 0;
    counts.log = 0;
    counts.config = 0;
    counts.forEachRef = 0;
    counts.nonZeroExit = 0;
  };
  const git: GitExec = async (args, cwd, options) => {
    counts.total += 1;
    if (args[0] === "log") counts.log += 1;
    else if (args[0] === "config") counts.config += 1;
    else if (args[0] === "for-each-ref") counts.forEachRef += 1;
    const res = await baseGit(args, cwd, options);
    if (!res.ok || res.value.exitCode !== 0) counts.nonZeroExit += 1;
    return res;
  };
  return { git, counts, reset };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sweepAuthored recurring work & real-Git oracle", () => {
  it("eliminates whole-cycle Git starts on repeated unchanged 15-minute sweeps across all cohorts", async () => {
    const f = createFixture("pwrgit-sweep-unchanged-");
    let nowMs = BASE_NOW;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const oldIso = new Date(BASE_NOW - RECENT_MS - 86_400_000).toISOString();
    const recentIso = new Date(BASE_NOW - 3_600_000).toISOString();

    try {
      const p1 = f.profiles.create({ name: "Work", email: MY_EMAIL });
      const p2 = f.profiles.create({ name: "Personal", email: MY_EMAIL });

      // Cohort 1: Singles (unborn, cold loose, cold packed, warm mine, warm theirs)
      const unbornPath = join(f.root, "single-unborn");
      f.runGit(f.root, ["init", "-q", "-b", "main", unbornPath]);
      const unbornRepo = await f.seedRepo(p1.id, unbornPath);

      const coldSinglePath = join(f.root, "single-cold");
      f.runGit(f.root, ["init", "-q", "-b", "main", coldSinglePath]);
      f.commit(coldSinglePath, "old", oldIso);
      const coldSingleRepo = await f.seedRepo(p1.id, coldSinglePath);

      const coldPackedPath = join(f.root, "single-cold-packed");
      f.runGit(f.root, ["init", "-q", "-b", "main", coldPackedPath]);
      f.commit(coldPackedPath, "old packed", oldIso);
      f.runGit(coldPackedPath, ["pack-refs", "--all"]);
      await f.seedRepo(p2.id, coldPackedPath);

      const warmMinePath = join(f.root, "single-warm-mine");
      f.runGit(f.root, ["init", "-q", "-b", "main", warmMinePath]);
      f.commit(warmMinePath, "recent mine", recentIso);
      await f.seedRepo(p1.id, warmMinePath);

      const warmTheirsPath = join(f.root, "single-warm-theirs");
      f.runGit(f.root, ["init", "-q", "-b", "main", warmTheirsPath]);
      f.commit(warmTheirsPath, "old mine", oldIso);
      f.commit(warmTheirsPath, "recent theirs", recentIso, recentIso, OTHER_EMAIL);
      await f.seedRepo(p2.id, warmTheirsPath);

      // Cohort 2: Small family (3 checkouts, below cold-tip batch threshold of 4)
      const smallFamPath = join(f.root, "small-fam");
      f.runGit(f.root, ["init", "-q", "-b", "main", smallFamPath]);
      const smallCold = f.commit(smallFamPath, "old", oldIso);
      const smallWarm = f.commit(smallFamPath, "recent", recentIso);
      f.runGit(smallFamPath, ["worktree", "add", "-q", "-b", "s-cold", join(f.root, "small-fam-1"), smallCold]);
      f.runGit(smallFamPath, ["worktree", "add", "-q", "-b", "s-warm", join(f.root, "small-fam-2"), smallWarm]);
      await f.seedRepo(p1.id, smallFamPath);

      // Cohort 3: Many-worktree family (10 checkouts: attached cold, attached warm sharing OID, detached cold/warm, packed)
      const bigFamPath = join(f.root, "big-fam");
      f.runGit(f.root, ["init", "-q", "-b", "main", bigFamPath]);
      const bigCold = f.commit(bigFamPath, "old", oldIso);
      const bigWarm = f.commit(bigFamPath, "recent", recentIso);
      for (let i = 1; i <= 3; i++) {
        f.runGit(bigFamPath, ["worktree", "add", "-q", "-b", `cold-${i}`, join(f.root, `big-cold-${i}`), bigCold]);
      }
      for (let i = 1; i <= 3; i++) {
        f.runGit(bigFamPath, ["worktree", "add", "-q", "-b", `warm-${i}`, join(f.root, `big-warm-${i}`), bigWarm]);
      }
      f.runGit(bigFamPath, ["worktree", "add", "-q", "--detach", join(f.root, "big-det-cold"), bigCold]);
      f.runGit(bigFamPath, ["worktree", "add", "-q", "--detach", join(f.root, "big-det-warm"), bigWarm]);
      f.runGit(bigFamPath, ["worktree", "add", "-q", "--detach", join(f.root, "big-det-warm-2"), bigWarm]);
      f.runGit(bigFamPath, ["pack-refs", "--all"]);
      await f.seedRepo(p1.id, bigFamPath);

      const allWorktrees = f.db
        .prepare("SELECT id, path FROM worktrees WHERE missing = 0 ORDER BY id")
        .all() as Array<{ id: string; path: string }>;
      expect(allWorktrees.length).toBe(18);

      const { git, counts, reset } = countingGit(f.baseGit);
      const state = new WorktreeStateService(f.db, git);

      const assertMatchesOracle = async (sinceMs: number) => {
        const expected = await Promise.all(allWorktrees.map((w) => f.oracle(w.path, sinceMs)));
        const actual = allWorktrees.map((w) => state.getCached(w.id)?.lastAuthoredAt);
        expect(actual).toEqual(expected);
      };

      // Sweep 1 (cold): unborn repo does not run failing git log; shared warm OIDs & repo config collapse.
      reset();
      await state.sweepAuthored();
      expect(counts.nonZeroExit).toBe(0);
      await assertMatchesOracle(nowMs - RECENT_MS);

      // Sweep 2 (+15 min, unchanged): zero Git spawns across all 18 checkouts!
      nowMs += INTERVAL_MS;
      reset();
      const moved2 = await state.sweepAuthored();
      expect(moved2.size).toBe(0);
      expect(counts.total).toBe(0);
      await assertMatchesOracle(nowMs - RECENT_MS);

      // Sweep 3 (+30 min, unchanged): still zero Git spawns!
      nowMs += INTERVAL_MS;
      reset();
      const moved3 = await state.sweepAuthored();
      expect(moved3.size).toBe(0);
      expect(counts.total).toBe(0);
      await assertMatchesOracle(nowMs - RECENT_MS);

      // Sweep 4 (+45 min): first commit on unborn repo + external commit on cold single repo.
      // Only those 2 changed repos should spawn Git, and both must be detected and reported.
      nowMs += INTERVAL_MS;
      const commitIso = new Date(nowMs - 10_000).toISOString();
      f.commit(unbornPath, "first commit", commitIso);
      f.commit(coldSinglePath, "new work", commitIso);
      reset();
      const moved4 = await state.sweepAuthored();
      expect(moved4.get(p1.id)?.sort()).toEqual([coldSingleRepo.id, unbornRepo.id].sort());
      // 2 changed repos: at most 2 git log + 2 git config = 4 spawns (out of 18 checkouts).
      expect(counts.total).toBeLessThanOrEqual(4);
      expect(counts.nonZeroExit).toBe(0);
      await assertMatchesOracle(nowMs - RECENT_MS);
    } finally {
      f.cleanup();
    }
  });

  it("preserves exact Git oracle across identity variance, amended timestamps, moving cutoff, replacements, grafts, and races", async () => {
    const f = createFixture("pwrgit-sweep-oracle-");
    let nowMs = BASE_NOW;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    try {
      const profile = f.profiles.create({ name: "P", email: MY_EMAIL });
      const repoPath = join(f.root, "repo");
      f.runGit(f.root, ["init", "-q", "-b", "main", repoPath]);
      const oldIso = new Date(BASE_NOW - RECENT_MS - 86_400_000).toISOString();
      // Near-cutoff commit: inside the window at BASE_NOW, expires after +20 min!
      const expiringIso = new Date(BASE_NOW - RECENT_MS + 10 * 60_000).toISOString();
      const freshIso = new Date(BASE_NOW - 5 * 60_000).toISOString();

      const oldTip = f.commit(repoPath, "old", oldIso);
      const expiringTip = f.commit(repoPath, "expiring mine", expiringIso);
      // Rebased/amended commit: fresh committer date, expired author date
      f.runGit(repoPath, ["checkout", "-q", "-b", "rebased", oldTip]);
      const rebasedTip = f.commit(repoPath, "rebased old work", freshIso, oldIso, MY_EMAIL);
      // Fresh commit by me on main
      f.runGit(repoPath, ["checkout", "-q", "main"]);
      const freshTip = f.commit(repoPath, "fresh mine", freshIso);

      // Linked worktrees:
      // 1. onbranch includeIf target
      const onBranchPath = join(f.root, "wt-onbranch");
      f.runGit(repoPath, ["worktree", "add", "-q", "-b", "special", onBranchPath, freshTip]);
      const condFile = join(f.root, "cond-onbranch.gitconfig");
      f.runGit(repoPath, ["config", "includeIf.onbranch:special.path", condFile]);

      // 2. worktreeConfig override
      const wtCfgPath = join(f.root, "wt-config");
      f.runGit(repoPath, ["worktree", "add", "-q", "-b", "wtcfg", wtCfgPath, freshTip]);

      // 3. expiring tip checkout
      const expPath = join(f.root, "wt-expiring");
      f.runGit(repoPath, ["worktree", "add", "-q", "-b", "expiring", expPath, expiringTip]);

      // 4. rebased tip checkout
      const rebPath = join(f.root, "wt-rebased");
      f.runGit(repoPath, ["worktree", "add", "-q", "--detach", rebPath, rebasedTip]);

      // 5. unborn repo
      const unbornPath = join(f.root, "unborn");
      f.runGit(f.root, ["init", "-q", "-b", "main", unbornPath]);

      const mainIndexed = await f.seedRepo(profile.id, repoPath);
      const unbornIndexed = await f.seedRepo(profile.id, unbornPath);
      const allWorktrees = [...mainIndexed.worktrees, ...unbornIndexed.worktrees];

      const { git, counts, reset } = countingGit(f.baseGit);
      const state = new WorktreeStateService(f.db, git);

      const verify = async () => {
        const moved = await state.sweepAuthored();
        const expected = await Promise.all(allWorktrees.map((w) => f.oracle(w.path, nowMs - RECENT_MS)));
        const actual = allWorktrees.map((w) => state.getCached(w.id)?.lastAuthoredAt);
        expect(actual).toEqual(expected);
        return moved;
      };

      // Step 1: initial sweep (condFile does not exist yet!)
      await verify();

      // Step 2: create the previously-missing includeIf.onbranch file with another email (HEAD unchanged!)
      writeFileSync(condFile, `[user]\n\temail = ${OTHER_EMAIL}\n`);
      const movedCond = await verify();
      expect(movedCond.get(profile.id)).toEqual([mainIndexed.id]);

      // Step 3: edit includeIf file IN-PLACE back to MY_EMAIL (same length test!)
      writeFileSync(condFile, `[user]\n\temail = ${MY_EMAIL}  \n`);
      await verify();

      // Step 4: enable extensions.worktreeConfig and set per-worktree email
      f.runGit(repoPath, ["config", "extensions.worktreeConfig", "true"]);
      f.runGit(wtCfgPath, ["config", "--worktree", "user.email", OTHER_EMAIL]);
      await verify();

      // Step 5: advance fake time past expiringTip's 7-day cutoff (+20 min) without touching Git!
      nowMs += 20 * 60_000;
      const expRow = mainIndexed.worktrees.find((w) => resolve(w.path) === resolve(expPath))!;
      expect(state.getCached(expRow.id)?.lastAuthoredAt).toBeDefined();
      const movedExp = await verify();
      expect(state.getCached(expRow.id)?.lastAuthoredAt).toBeUndefined();
      expect(movedExp.get(profile.id)).toEqual([mainIndexed.id]);

      // Step 6: clock rollback (-25 min) brings expiringTip back into window!
      nowMs -= 25 * 60_000;
      await verify();
      expect(state.getCached(expRow.id)?.lastAuthoredAt).toBeDefined();

      // Step 7: switch branch on onBranchPath to same commit OID (changes onbranch: match without moving OID!)
      writeFileSync(condFile, `[user]\n\temail = ${OTHER_EMAIL}\n`);
      await verify();
      f.runGit(onBranchPath, ["checkout", "-q", "-b", "non-special", freshTip]);
      await verify();

      // Step 8: replacement ref changes an old tip into a fresh tip (loose and packed)
      f.runGit(rebPath, ["checkout", "-q", "--detach", oldTip]);
      await verify();
      f.runGit(repoPath, ["replace", "-f", oldTip, freshTip]);
      await verify();
      f.runGit(repoPath, ["pack-refs", "--all"]);
      await verify();
      f.runGit(repoPath, ["replace", "-d", oldTip]);
      await verify();

      // Step 9: unborn repo gets its first commit AND is immediately packed
      f.commit(unbornPath, "initial packed", freshIso);
      f.runGit(unbornPath, ["pack-refs", "--all"]);
      const movedUnborn = await verify();
      expect(movedUnborn.get(profile.id)).toContain(unbornIndexed.id);

      // Step 9b: .mailmap must not hide raw %ae matching raw user.email
      writeFileSync(join(unbornPath, ".mailmap"), `Alias <alias@example.test> <${MY_EMAIL}>\n`);
      f.runGit(unbornPath, ["add", ".mailmap"]);
      f.runGit(unbornPath, ["-c", "commit.gpgSign=false", "commit", "-q", "-m", "add mailmap"], {
        GIT_AUTHOR_NAME: "Other",
        GIT_AUTHOR_EMAIL: OTHER_EMAIL,
        GIT_AUTHOR_DATE: freshIso,
        GIT_COMMITTER_NAME: "Other",
        GIT_COMMITTER_EMAIL: OTHER_EMAIL,
        GIT_COMMITTER_DATE: freshIso
      });
      await verify();

      // Step 9c: info/grafts forces fallback without poisoning the verified cache
      const graftsPath = join(unbornPath, ".git", "info", "grafts");
      writeFileSync(graftsPath, `${f.runGit(unbornPath, ["rev-parse", "HEAD"])}\n`);
      await verify();
      rmSync(graftsPath);
      await verify();

      // Step 9d: special Git env (GIT_NAMESPACE) fails closed and still matches oracle
      const prevNs = process.env["GIT_NAMESPACE"];
      process.env["GIT_NAMESPACE"] = "custom-ns";
      try {
        await verify();
      } finally {
        if (prevNs === undefined) delete process.env["GIT_NAMESPACE"];
        else process.env["GIT_NAMESPACE"] = prevNs;
      }

      // Step 10: advance past expiringTip's cutoff, then an unchanged sweep uses zero Git starts!
      nowMs = BASE_NOW + 30 * 60_000;
      await verify();
      nowMs += INTERVAL_MS;
      reset();
      const movedQuiet = await verify();
      expect(movedQuiet.size).toBe(0);
      expect(counts.total).toBe(0);

      // Step 11: concurrent DB updated_at race prevents stale overwrite & false notification
      const targetRow = unbornIndexed.worktrees[0]!;
      f.runGit(unbornPath, ["config", "user.email", OTHER_EMAIL]);
      const racingState = new WorktreeStateService(f.db, async (args, cwd, options) => {
        const res = await f.baseGit(args, cwd, options);
        if (resolve(cwd) === resolve(unbornPath) && args[0] === "log") {
          f.db
            .prepare("UPDATE worktree_state SET updated_at = 'newer-compute', last_authored_at = '2026-12-06T17:59:00Z' WHERE worktree_id = ?")
            .run(targetRow.id);
        }
        return res;
      });
      const raceMoved = await racingState.sweepAuthored();
      expect(raceMoved.get(profile.id) ?? []).not.toContain(unbornIndexed.id);
      expect(racingState.getCached(targetRow.id)?.lastAuthoredAt).toBe("2026-12-06T17:59:00Z");
    } finally {
      f.cleanup();
    }
  });

  it("property: random sequences of commits, identity edits, branch switches, packs, and 15m ticks match real Git", async () => {
    const f = createFixture("pwrgit-sweep-prop-");
    let nowMs = BASE_NOW;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const oldIso = new Date(BASE_NOW - RECENT_MS - 86_400_000).toISOString();
    const recentIso = new Date(BASE_NOW - 3_600_000).toISOString();

    try {
      const profile = f.profiles.create({ name: "Prop", email: MY_EMAIL });
      const repoPath = join(f.root, "prop-repo");
      f.runGit(f.root, ["init", "-q", "-b", "main", repoPath]);
      const oldTip = f.commit(repoPath, "old", oldIso);
      const warmTip = f.commit(repoPath, "warm", recentIso);
      const wt1 = join(f.root, "prop-wt1");
      const wt2 = join(f.root, "prop-wt2");
      f.runGit(repoPath, ["worktree", "add", "-q", "-b", "b1", wt1, oldTip]);
      f.runGit(repoPath, ["worktree", "add", "-q", "--detach", wt2, warmTip]);
      f.runGit(repoPath, ["config", "extensions.worktreeConfig", "true"]);
      const indexed = await f.seedRepo(profile.id, repoPath);

      const { git } = countingGit(f.baseGit);
      const state = new WorktreeStateService(f.db, git);

      const opArb = fc.oneof(
        fc.constant({ kind: "tick" as const }),
        fc.record({
          kind: fc.constant("reset" as const),
          wtIdx: fc.integer({ min: 0, max: 2 }),
          toWarm: fc.boolean()
        }),
        fc.record({
          kind: fc.constant("email" as const),
          wtIdx: fc.integer({ min: 0, max: 2 }),
          mine: fc.boolean()
        }),
        fc.constant({ kind: "pack" as const }),
        fc.record({
          kind: fc.constant("replace" as const),
          on: fc.boolean()
        })
      );

      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 5 }), async (ops) => {
          for (const op of ops) {
            if (op.kind === "tick") {
              nowMs += INTERVAL_MS;
            } else if (op.kind === "reset") {
              const target = indexed.worktrees[op.wtIdx]!;
              const tip = op.toWarm ? warmTip : oldTip;
              if (resolve(target.path) === resolve(wt2)) {
                f.runGit(target.path, ["checkout", "-q", "--detach", tip]);
              } else {
                f.runGit(target.path, ["reset", "-q", "--hard", tip]);
              }
            } else if (op.kind === "email") {
              const target = indexed.worktrees[op.wtIdx]!;
              f.runGit(target.path, ["config", "--worktree", "user.email", op.mine ? MY_EMAIL : OTHER_EMAIL]);
            } else if (op.kind === "pack") {
              f.runGit(repoPath, ["pack-refs", "--all"]);
            } else if (op.kind === "replace") {
              if (op.on) f.runGit(repoPath, ["replace", "-f", oldTip, warmTip]);
              else if (f.runGit(repoPath, ["replace", "--list"]) !== "") {
                f.runGit(repoPath, ["replace", "-d", oldTip]);
              }
            }

            const prior = new Map(indexed.worktrees.map((w) => [w.id, state.getCached(w.id)?.lastAuthoredAt]));
            const moved = await state.sweepAuthored();
            const expected = await Promise.all(
              indexed.worktrees.map((w) => f.oracle(w.path, nowMs - RECENT_MS))
            );
            expect(indexed.worktrees.map((w) => state.getCached(w.id)?.lastAuthoredAt)).toEqual(expected);
            const anyChanged = indexed.worktrees.some((w, i) => prior.get(w.id) !== expected[i]);
            expect([...moved]).toEqual(anyChanged ? [[profile.id, [indexed.id]]] : []);
          }
        }),
        { numRuns: 6 }
      );
    } finally {
      f.cleanup();
    }
  });

  it("does not leak moved-HEAD log across pendingLogs siblings, concurrent onbranch switch, post-config include edit, or -c checkout.reflink=true", async () => {
    const f = createFixture("pwrgit-sweep-review-regressions-");
    let nowMs = BASE_NOW;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const oldIso = new Date(BASE_NOW - RECENT_MS - 86_400_000).toISOString();
    const freshIso = new Date(BASE_NOW - 60_000).toISOString();

    try {
      const profile = f.profiles.create({ name: "Regressions", email: MY_EMAIL });

      // 1. Sibling pendingLogs isolation when initiating worktree HEAD moves during `git log`.
      const sibRepoPath = join(f.root, "sib-repo");
      f.runGit(f.root, ["init", "-q", "-b", "main", sibRepoPath]);
      const oldTip = f.commit(sibRepoPath, "old", oldIso);
      const sibWtPath = join(f.root, "sib-wt");
      f.runGit(sibRepoPath, ["worktree", "add", "-q", "-b", "sibling", sibWtPath, oldTip]);
      const sibIndexed = await f.seedRepo(profile.id, sibRepoPath);
      const sibMain = sibIndexed.worktrees.find((w) => w.branch === "main")!;
      const sibOther = sibIndexed.worktrees.find((w) => w.branch === "sibling")!;

      let movedOnce = false;
      const sibState = new WorktreeStateService(f.db, async (args, cwd, options) => {
        if (!movedOnce && args[0] === "log") {
          movedOnce = true;
          // Pause briefly so the sibling worktree joins `pendingLogs`, then move
          // the initiating worktree's HEAD before executing `git log`.
          await new Promise((r) => setTimeout(r, 25));
          f.commit(cwd, "concurrent fresh commit", freshIso);
        }
        return f.baseGit(args, cwd, options);
      });
      await sibState.sweepAuthored();
      expect(sibState.getCached(sibMain.id)?.lastAuthoredAt).toBe(
        await f.oracle(sibMain.path, nowMs - RECENT_MS)
      );
      expect(sibState.getCached(sibOther.id)?.lastAuthoredAt).toBe(
        await f.oracle(sibOther.path, nowMs - RECENT_MS)
      );

      // 2. Concurrent branch switch before/during `git config` must not poison `checkoutEmailFacts`.
      const onBranchRepo = join(f.root, "onbranch-race");
      f.runGit(f.root, ["init", "-q", "-b", "main", onBranchRepo]);
      const freshTip = f.commit(onBranchRepo, "fresh mine", freshIso);
      f.runGit(onBranchRepo, ["branch", "special", freshTip]);
      const onBranchCfg = join(f.root, "special.gitconfig");
      writeFileSync(onBranchCfg, `[user]\n\temail = ${OTHER_EMAIL}\n`);
      f.runGit(onBranchRepo, ["config", "includeIf.onbranch:special.path", onBranchCfg]);
      const onBranchIndexed = await f.seedRepo(profile.id, onBranchRepo);
      const onBranchRow = onBranchIndexed.worktrees[0]!;

      let switchedDuringConfig = false;
      const onBranchState = new WorktreeStateService(f.db, async (args, cwd, options) => {
        if (!switchedDuringConfig && resolve(cwd) === resolve(onBranchRepo) && args[0] === "config") {
          switchedDuringConfig = true;
          // Switch to `special` (same OID) right before `git config` executes.
          f.runGit(onBranchRepo, ["checkout", "-q", "special"]);
        }
        return f.baseGit(args, cwd, options);
      });
      await onBranchState.sweepAuthored();
      expect(switchedDuringConfig).toBe(true);
      // Switch back to `main`: must NOT reuse `special`'s OTHER_EMAIL cached under refs/heads/main.
      f.runGit(onBranchRepo, ["checkout", "-q", "main"]);
      await onBranchState.sweepAuthored();
      expect(onBranchState.getCached(onBranchRow.id)?.lastAuthoredAt).toBe(
        await f.oracle(onBranchRepo, nowMs - RECENT_MS)
      );
      expect(onBranchState.getCached(onBranchRow.id)?.lastAuthoredAt).toBeDefined();

      // 3. Post-config TOCTOU edit to an included file must not poison `EmailFact` cache.
      const incRepo = join(f.root, "inc-toctou");
      f.runGit(f.root, ["init", "-q", "-b", "main", incRepo]);
      f.commit(incRepo, "fresh mine", freshIso);
      const incFile = join(f.root, "included.gitconfig");
      writeFileSync(incFile, `[user]\n\temail = ${MY_EMAIL}\n`);
      f.runGit(incRepo, ["config", "include.path", incFile]);
      const incIndexed = await f.seedRepo(profile.id, incRepo);
      const incRow = incIndexed.worktrees[0]!;

      let mutatedAfterConfig = false;
      const incState = new WorktreeStateService(f.db, async (args, cwd, options) => {
        const res = await f.baseGit(args, cwd, options);
        if (!mutatedAfterConfig && resolve(cwd) === resolve(incRepo) && args[0] === "config") {
          mutatedAfterConfig = true;
          writeFileSync(incFile, `[user]\n\temail = ${OTHER_EMAIL}\n`);
        }
        return res;
      });
      await incState.sweepAuthored();
      expect(mutatedAfterConfig).toBe(true);
      await incState.sweepAuthored();
      expect(incState.getCached(incRow.id)?.lastAuthoredAt).toBeUndefined();

      // 4. Unrelated `-c checkout.reflink=true` (dugite's installed-Git flag) must not disable EmailFact caching,
      //    while `-c user.email=...` still fails closed.
      const reflinkRepo = join(f.root, "reflink-repo");
      f.runGit(f.root, ["init", "-q", "-b", "main", reflinkRepo]);
      f.commit(reflinkRepo, "fresh mine", freshIso);
      const reflinkIndexed = await f.seedRepo(profile.id, reflinkRepo);
      const reflinkRow = reflinkIndexed.worktrees[0]!;

      const reflinkBaseGit: GitExec = (args, cwd, options) =>
        f.baseGit(["-c", "checkout.reflink=true", ...args], cwd, options);
      const { git: countedReflinkGit, counts, reset } = countingGit(reflinkBaseGit);
      const reflinkDb = openDatabase(":memory:");
      try {
        const p = new ProfileService(reflinkDb).create({ name: "Reflink", email: MY_EMAIL });
        const idx = await new RepoIndexer(reflinkDb, reflinkBaseGit).indexRepoAt(p.id, reflinkRepo);
        if (!idx.ok) throw new Error(idx.error.message);
        for (const w of idx.value.worktrees) {
          reflinkDb.prepare(
            `INSERT INTO worktree_state (
              worktree_id, branch, head, has_upstream, ahead, behind, dirty, behind_default,
              default_branch, merged_into_default, is_default_branch, updated_at
            ) VALUES (?, ?, '', 0, 0, 0, 0, 0, 'main', 0, 0, 'startup')`
          ).run(w.id, w.branch);
        }
        const reflinkState = new WorktreeStateService(reflinkDb, countedReflinkGit);
        await reflinkState.sweepAuthored();
        expect(reflinkState.getCached(idx.value.worktrees[0]!.id)?.lastAuthoredAt).toBeDefined();

        nowMs += INTERVAL_MS;
        reset();
        await reflinkState.sweepAuthored();
        expect(counts.total).toBe(0);
      } finally {
        reflinkDb.close();
      }

      // Direct unit check on collectWatchedConfigFiles: `-c user.email=...` still fails closed.
      const overrideCfg = await readScopedConfiguration(
        (args, cwd, options) => f.baseGit(["-c", `user.email=${OTHER_EMAIL}`, ...args], cwd, options),
        reflinkRow.path
      );
      expect(overrideCfg).not.toBeNull();
      expect(
        await collectWatchedConfigFiles(overrideCfg!, reflinkRow.path, {
          isRelevantKey: (section, key) => section === "user" && key === "email"
        })
      ).toBeNull();

      // 5. LogFact miss when an older commit ages off `minCommitterSec` with an uncacheable
      //    email override (`-c user.email=...`) must not invoke `git config` redundantly (<= 1 spawn).
      const missRepo = join(f.root, "log-miss-email-once");
      f.runGit(f.root, ["init", "-q", "-b", "main", missRepo]);
      // Older commit inside window at BASE_NOW, ages off after +20m; newer commit by me + other on top.
      const agingIso = new Date(BASE_NOW - RECENT_MS + 10 * 60_000).toISOString();
      const midMineIso = new Date(BASE_NOW - 2 * 3_600_000).toISOString();
      const topOtherIso = new Date(BASE_NOW - 60_000).toISOString();
      f.commit(missRepo, "aging base", agingIso, agingIso, OTHER_EMAIL);
      f.commit(missRepo, "my work", midMineIso, midMineIso, MY_EMAIL);
      f.commit(missRepo, "top other", topOtherIso, topOtherIso, OTHER_EMAIL);
      const missDb = openDatabase(":memory:");
      try {
        const p = new ProfileService(missDb).create({ name: "Miss", email: MY_EMAIL });
        const idx = await new RepoIndexer(missDb, f.baseGit).indexRepoAt(p.id, missRepo);
        if (!idx.ok) throw new Error(idx.error.message);
        for (const w of idx.value.worktrees) {
          missDb.prepare(
            `INSERT INTO worktree_state (
              worktree_id, branch, head, has_upstream, ahead, behind, dirty, behind_default,
              default_branch, merged_into_default, is_default_branch, updated_at
            ) VALUES (?, ?, '', 0, 0, 0, 0, 0, 'main', 0, 0, 'startup')`
          ).run(w.id, w.branch);
        }
        const uncacheableBase: GitExec = (args, cwd, options) =>
          f.baseGit(["-c", `user.email=${MY_EMAIL}`, ...args], cwd, options);
        const { git: missGit, counts: missCounts, reset: resetMiss } = countingGit(uncacheableBase);
        const missState = new WorktreeStateService(missDb, missGit);
        nowMs = BASE_NOW;
        await missState.sweepAuthored();
        expect(missState.getCached(idx.value.worktrees[0]!.id)?.lastAuthoredAt).toBeDefined();

        // Advance +20m: aging base crosses minCommitterSec (non-HEAD match misses LogFact).
        nowMs = BASE_NOW + 20 * 60_000;
        resetMiss();
        await missState.sweepAuthored();
        expect(missCounts.log).toBe(1);
        expect(missCounts.config).toBe(1);
        expect(missState.getCached(idx.value.worktrees[0]!.id)?.lastAuthoredAt).toBe(
          await f.oracle(missRepo, nowMs - RECENT_MS)
        );
      } finally {
        missDb.close();
      }

      // 6. Cached empty `refs/replace`, `.git/shallow`, `hasconfig:remote.*.url`, and symlinked include retargeting.
      const edgeRepo = join(f.root, "edge-invalidation");
      f.runGit(f.root, ["init", "-q", "-b", "main", edgeRepo]);
      const eOld = f.commit(edgeRepo, "old", oldIso, oldIso, MY_EMAIL);
      const eMid = f.commit(edgeRepo, "fresh mine", freshIso, freshIso, MY_EMAIL);
      const eTop = f.commit(edgeRepo, "fresh other", freshIso, freshIso, OTHER_EMAIL);
      mkdirSync(join(edgeRepo, ".git", "refs", "replace"), { recursive: true });
      const hasCfgInc = join(f.root, "hascfg.gitconfig");
      writeFileSync(hasCfgInc, `[user]\n\temail = ${OTHER_EMAIL}\n`);
      f.runGit(edgeRepo, ["config", "includeIf.hasconfig:remote.*.url:https://corp.test/**.path", hasCfgInc]);
      const edgeIndexed = await f.seedRepo(profile.id, edgeRepo);
      const edgeRow = edgeIndexed.worktrees[0]!;
      const edgeState = new WorktreeStateService(f.db, f.baseGit);

      await edgeState.sweepAuthored();
      expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBe(
        await f.oracle(edgeRepo, nowMs - RECENT_MS)
      );

      // Adding a shallow boundary hides eMid behind eTop -> lastAuthoredAt becomes undefined.
      writeFileSync(join(edgeRepo, ".git", "shallow"), `${eTop}\n`);
      await edgeState.sweepAuthored();
      expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBeUndefined();
      // Removing shallow restores visibility of eMid.
      rmSync(join(edgeRepo, ".git", "shallow"));
      await edgeState.sweepAuthored();
      expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBe(
        await f.oracle(edgeRepo, nowMs - RECENT_MS)
      );

      // Adding a replacement ref into a previously-empty `refs/replace` directory invalidates immediately.
      f.runGit(edgeRepo, ["reset", "-q", "--hard", eOld]);
      await edgeState.sweepAuthored();
      expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBeUndefined();
      f.runGit(edgeRepo, ["replace", "-f", eOld, eMid]);
      await edgeState.sweepAuthored();
      expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBe(
        await f.oracle(edgeRepo, nowMs - RECENT_MS)
      );
      f.runGit(edgeRepo, ["replace", "-d", eOld]);
      f.runGit(edgeRepo, ["reset", "-q", "--hard", eMid]);

      // Adding a remote matching `includeIf.hasconfig:remote.*.url` updates identity.
      f.runGit(edgeRepo, ["remote", "add", "origin", "https://corp.test/org/repo.git"]);
      await edgeState.sweepAuthored();
      expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBeUndefined();
      f.runGit(edgeRepo, ["remote", "remove", "origin"]);
      await edgeState.sweepAuthored();
      expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBeDefined();

      // Symlinked include file retargeting (POSIX).
      if (process.platform !== "win32") {
        const t1 = join(f.root, "sym-inc-1.cfg");
        const t2 = join(f.root, "sym-inc-2.cfg");
        const sym = join(f.root, "sym-inc.cfg");
        writeFileSync(t1, `[user]\n\temail = ${MY_EMAIL}\n`);
        writeFileSync(t2, `[user]\n\temail = ${OTHER_EMAIL}\n`);
        symlinkSync(t1, sym);
        f.runGit(edgeRepo, ["config", "include.path", sym]);
        await edgeState.sweepAuthored();
        expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBeDefined();
        unlinkSync(sym);
        symlinkSync(t2, sym);
        await edgeState.sweepAuthored();
        expect(edgeState.getCached(edgeRow.id)?.lastAuthoredAt).toBeUndefined();
      }
    } finally {
      f.cleanup();
    }
  });
});

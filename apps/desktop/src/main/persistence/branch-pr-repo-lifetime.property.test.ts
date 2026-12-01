import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import { RepoIndexer } from "../git/repo-indexer";
import { createSystemGit } from "../git/test-support/system-git";
import { ProfileService } from "../profiles/profile-service";
import { openDatabase, type DB } from "./db";

const migrations = join(__dirname, "migrations");
const lastShipped = "0050_fork_sync_remotes.sql"; // v0.67.1
const oldTitle = "Replace obsolete gasket";

type ScannedRepo = { profileId: string; repoId: string; root: string };
type CacheRow = { repo_id: string; branch: string; number: number | null; title: string | null };
type PruneWhen = "before upgrade" | "after upgrade";

let container: string;
let git: ReturnType<typeof createSystemGit>;
let legacyDb: string;
let legacyMigrations: string;
let removed: ScannedRepo;
let kept: ScannedRepo;

async function scanNewRepo(db: DB, name: string): Promise<ScannedRepo> {
  const root = join(container, name);
  const path = join(root, "engine");
  mkdirSync(path, { recursive: true });
  for (const args of [
    ["init", "--initial-branch=main"],
    ["-c", "user.name=Tester", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "-m", "Initial commit"],
    ...Array.from({ length: 5 }, (_, index) => ["branch", `topic-${index + 1}`])
  ]) {
    const result = await git(args, path);
    if (!result.ok) throw new Error(`git ${args[0]}: ${result.error.message}`);
    expect(result.value.exitCode, `git ${args[0]}: ${result.value.stderr}`).toBe(0);
  }
  const profile = new ProfileService(db).create({ name, email: "t@example.com", roots: [root] });
  const [repo] = await new RepoIndexer(db, git).rescanProfile(profile);
  if (repo === undefined) throw new Error(`Expected a scanned repository for ${name}`);
  return { profileId: profile.id, repoId: repo.id, root };
}

beforeAll(async () => {
  container = mkdtempSync(join(tmpdir(), "pwrgit-branch-pr-lifetime-"));
  const globalConfig = join(container, "gitconfig");
  writeFileSync(globalConfig, "");
  git = createSystemGit({
    env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" }
  });
  legacyDb = join(container, "legacy.db");
  legacyMigrations = join(container, "migrations");
  mkdirSync(legacyMigrations);
  for (const file of readdirSync(migrations)) {
    if (file <= lastShipped) cpSync(join(migrations, file), join(legacyMigrations, file));
  }
  const db = openDatabase(legacyDb, legacyMigrations);
  try {
    removed = await scanNewRepo(db, "First profile");
    kept = await scanNewRepo(db, "Second profile");
  } finally {
    db.close();
  }
});

afterAll(() => rmSync(container, { recursive: true, force: true }));

function readCache(db: DB): CacheRow[] {
  return db.prepare<[], CacheRow>(
    "SELECT repo_id, branch, number, title FROM branch_pr ORDER BY repo_id, branch"
  ).all();
}

async function rescan(db: DB, repo: ScannedRepo, roots: string[]): Promise<string[]> {
  const profile = new ProfileService(db).setRoots(repo.profileId, roots);
  if (profile === null) throw new Error("Expected a saved profile");
  return (await new RepoIndexer(db, git).rescanProfile(profile)).map(({ id }) => id);
}

async function replay(
  pruneWhen: PruneWhen,
  numbers: (number | null)[],
  observeAfterRestart?: (db: DB) => Promise<void>
) {
  const run = mkdtempSync(join(container, "replay-"));
  const path = join(run, "app.db");
  cpSync(legacyDb, path);
  let db = openDatabase(path, legacyMigrations);
  try {
    // Seed persisted forge answers, including the negative cache. Both
    // profiles can own the same branch name and PR number independently.
    const keptRow = { repo_id: kept.repoId, branch: "main", number: 42, title: "Calibrate sensor" };
    const removedRows = numbers.map((number, index): CacheRow => ({
      repo_id: removed.repoId,
      branch: index === 0 ? "main" : `topic-${index}`,
      number,
      title: number === null ? null : oldTitle
    }));
    const cache = [keptRow, ...removedRows];
    const insert = db.prepare(`INSERT INTO branch_pr (repo_id, branch, number, title, forge, state)
      VALUES (@repo_id, @branch, @number, @title,
        CASE WHEN @number IS NOT NULL THEN 'github' END,
        CASE WHEN @number IS NOT NULL THEN 'merged' END)`);
    for (const row of cache) insert.run(row);

    // A PR lookup belongs to the repository that was indexed at the time.
    // Once that repository leaves the index, reusing its ID starts a new cache.
    const model = new Set([kept.repoId, removed.repoId]);
    if (pruneWhen === "after upgrade") {
      db.close();
      db = openDatabase(path);
      expect(new Set(readCache(db))).toEqual(new Set(cache));
    }
    expect(await rescan(db, removed, [])).toEqual([]);
    model.delete(removed.repoId);
    if (pruneWhen === "before upgrade") {
      db.close();
      db = openDatabase(path);
    }

    const expected = cache.filter(({ repo_id }) => model.has(repo_id));
    const afterPruneAndUpgrade = readCache(db);
    db.close();
    db = openDatabase(path);
    const afterRestart = readCache(db);

    const indexer = new RepoIndexer(db, git);
    const unaffected = indexer.searchAll("sensor", { profileId: kept.profileId, allProfiles: false });
    expect(unaffected.map((hit) => hit.pr?.number)).toEqual([keptRow.number]);
    await observeAfterRestart?.(db);
    return { afterPruneAndUpgrade, afterRestart, expected };
  } finally {
    if (db.open) db.close();
    rmSync(run, { recursive: true, force: true });
  }
}

it("keeps cached branch PRs only for repositories that survived pruning and startup", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom<PruneWhen>("before upgrade", "after upgrade"),
    fc.array(fc.option(fc.integer({ min: 1, max: 80 }), { nil: null }), { minLength: 1, maxLength: 6 }),
    async (pruneWhen, numbers) => {
      const { afterPruneAndUpgrade, afterRestart, expected } = await replay(pruneWhen, numbers);
      expect(afterPruneAndUpgrade).toEqual(expected);
      expect(afterRestart).toEqual(expected);
    }
  ), { numRuns: 50 });
});

it("removes a legacy lookup with no PR when the repository was already pruned", async () => {
  const { afterPruneAndUpgrade, afterRestart, expected } = await replay("before upgrade", [null]);
  expect(afterPruneAndUpgrade).toEqual(expected);
  expect(afterRestart).toEqual(expected);
});

it("does not search by the old PR title when a pruned checkout is rediscovered", async () => {
  await replay("after upgrade", [42], async (db) => {
    expect(await rescan(db, removed, [removed.root])).toEqual([removed.repoId]);
    const rediscovered = new RepoIndexer(db, git).searchAll("gasket", {
      profileId: removed.profileId, allProfiles: false
    });
    expect(rediscovered).toEqual([]);
  });
});

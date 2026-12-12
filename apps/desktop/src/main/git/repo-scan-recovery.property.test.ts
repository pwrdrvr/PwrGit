import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { RepoIndexer } from "./repo-indexer";
import { createSystemGit } from "./test-support/system-git";

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-scan-recovery-")));
  const [a, b, c, sibling] = ["a", "b", "c", "sibling"].map((name) => {
    execFileSync("git", ["-C", root, "init", "-q", "-b", "main", name]);
    return join(root, name);
  }) as [string, string, string, string];
  const db = openDatabase(":memory:");
  const profiles = new ProfileService(db);
  const mine = profiles.create({ name: "Mine", email: "mine@example.test", roots: [a, b, c] });
  const other = profiles.create({ name: "Other", email: "other@example.test", roots: [sibling] });
  return {
    a, b, c, mine, other, db, profiles,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

it.each(["primary", "linked"] as const)(
  "retains a pinned %s checkout through partial Git failure while pruning removed roots",
  async (kind) => {
    const { a, b, mine, other, db, profiles, close } = fixture();
    const indexer = new RepoIndexer(db, createSystemGit());
    try {
      await indexer.rescanProfile(other);
      let path = b;
      if (kind === "linked") {
        path = join(b, "..", "linked");
        execFileSync("git", ["-C", b, "-c", "user.name=Test", "-c", "user.email=test@example.test",
          "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "root"]);
        execFileSync("git", ["-C", b, "worktree", "add", "-q", "--detach", path]);
      }
      const initial = await indexer.rescanProfile(mine);
      const id = initial.find((repo) => repo.name === "b")!.id;
      indexer.setRepoPinned(id, true);
      indexer.setRepoOrder(mine.id, [id]);
      const current = profiles.setRoots(mine.id, [a, path])!;
      // The walk still sees .git, but Git cannot list this checkout.
      const head = kind === "linked" ? join(path, ".git") : join(path, ".git", "HEAD");
      renameSync(head, head + ".saved");
      if (kind === "linked") writeFileSync(head, "gitdir: missing\n");
      const partial = await indexer.rescanProfile(current);
      expect(await indexer.unscannedRepoDirs(current)).toEqual([path]);
      if (kind === "linked") rmSync(head);
      renameSync(head + ".saved", head);
      const recovered = await indexer.rescanProfile(current);
      expect(recovered.find((repo) => repo.id === id)).toMatchObject({ pinned: true, order: 0 });
      expect(partial.map((repo) => repo.name).sort()).toEqual(["a", "b"]);
      expect(indexer.listRepos(other.id).map((repo) => repo.name)).toEqual(["sibling"]);
      expect(await indexer.unscannedRepoDirs(current)).toEqual([]);
    } finally {
      close();
    }
  }
);

async function replayRootChange(block: "probe" | "write") {
  const { a, b, mine, other, db, profiles, close } = fixture();
  const git = createSystemGit();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let held = false;
  const hold = async () => {
    if (held) return;
    held = true;
    started();
    await gate;
  };
  const indexer = new RepoIndexer(db, async (...args) => {
    const result = await git(...args);
    if (block === "probe" && args[0][0] === "worktree") await hold();
    return result;
  }, { yieldToEventLoop: async () => { if (block === "write") await hold(); } });
  const older = indexer.rescanProfile(profiles.setRoots(mine.id, [a])!);
  try {
    await ready;
    const current = profiles.setRoots(mine.id, [b])!;
    const [added] = await indexer.rescanProfile(current);
    indexer.setRepoPinned(added!.id, true);
    await indexer.rescanProfile(other);
    release();
    await older;
    expect(indexer.listRepos(mine.id).map((repo) => [repo.name, repo.pinned])).toEqual([["b", true]]);
    expect(await indexer.unscannedRepoDirs(current)).toEqual([]);
    expect(indexer.listRepos(other.id).map((repo) => repo.name)).toEqual(["sibling"]);
  } finally {
    release();
    await Promise.allSettled([older]);
    close();
  }
}

it.each(["probe", "write"] as const)("keeps the latest roots when a startup scan resumes after a %s", replayRootChange);

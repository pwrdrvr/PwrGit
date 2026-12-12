import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { CommandBus } from "../command-bus";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { registerRepoHandlers } from "./repo-handlers";
import { createRootDiscovery } from "./root-discovery";
import { RepoIndexer } from "./repo-indexer";
import { createSystemGit } from "./test-support/system-git";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));

function gate() {
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  return {
    ready,
    release,
    async hold() {
      if (held) return;
      held = true;
      started();
      await wait;
    }
  };
}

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
  const { hold, ready, release } = gate();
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

it.each(["during", "after"] as const)(
  "ignores a discovery walk of removed roots that returns %s the replacement scan",
  async (when) => {
    const { a, b, mine, other, db, profiles, close } = fixture();
    const walk = gate();
    const probe = gate();
    const git = createSystemGit();
    const probes: string[] = [];
    const indexer = new RepoIndexer(db, async (...args) => {
      if (args[0][0] === "worktree") {
        probes.push(args[1]);
        if (args[1] === b) await probe.hold();
      }
      return git(...args);
    });
    const scans: Promise<unknown>[] = [];
    const discovery = createRootDiscovery({
      profiles: () => profiles.list(),
      indexer: {
        shouldRescanProfile: () => false,
        async unscannedRepoDirs(profile) {
          const dirs = await indexer.unscannedRepoDirs(profile);
          await walk.hold();
          return dirs;
        }
      },
      rescan(profile) {
        scans.push(indexer.rescanProfile(profile));
        return true;
      }
    });
    try {
      await indexer.rescanProfile(other);
      probes.length = 0;
      profiles.setRoots(mine.id, [a]);
      const look = discovery.check(mine.id);
      await walk.ready;
      const current = profiles.setRoots(mine.id, [b])!;
      const replacement = indexer.rescanProfile(current);
      scans.push(replacement);
      await probe.ready;
      if (when === "after") {
        probe.release();
        await replacement;
      }
      walk.release();
      await look;
      probe.release();
      await Promise.all(scans);
      expect(indexer.listRepos(mine.id).map((repo) => repo.name)).toEqual(["b"]);
      expect(probes).toEqual([b]);
      expect(await indexer.unscannedRepoDirs(current)).toEqual([]);
      expect(indexer.listRepos(other.id).map((repo) => repo.name)).toEqual(["sibling"]);
    } finally {
      walk.release();
      probe.release();
      await Promise.allSettled(scans);
      close();
    }
  }
);

async function replayManualRescan(replacements: number) {
  const { a, mine, other, db, profiles, close } = fixture();
  const probes = Array.from({ length: replacements + 1 }, gate);
  const git = createSystemGit();
  let started = 0;
  const indexer = new RepoIndexer(db, async (...args) => {
    const result = await git(...args);
    if (args[0][0] === "worktree" && args[1] === a) {
      await probes[started++]!.hold();
    }
    return result;
  });
  const bus = new CommandBus();
  registerRepoHandlers(bus, indexer, profiles, {
    refreshWorktree: async () => {},
    refreshRepoWorktrees: async () => {}
  });
  const pending: Promise<unknown>[] = [];
  try {
    await indexer.rescanProfile(other);
    const profile = profiles.setRoots(mine.id, [a])!;
    let settled = false;
    const manual = bus.dispatch("profile:rescan", { profileId: mine.id })
      .finally(() => { settled = true; });
    pending.push(manual);
    await probes[0]!.ready;
    for (const probe of probes.slice(1, -1)) {
      pending.push(indexer.rescanProfile(profile));
      await probe.ready;
    }
    const winner = indexer.rescanProfile(profile);
    pending.push(winner);
    const last = probes.at(-1)!;
    await last.ready;
    for (const probe of probes.slice(0, -1)) probe.release();
    await setImmediate();
    const early = settled;
    last.release();
    const repos = await winner;
    expect(repos.map((repo) => repo.name)).toEqual(["a"]);
    expect(await manual).toEqual({ ok: true, value: { repos, added: repos } });
    expect(early).toBe(false);
    expect(started).toBe(replacements + 1);
  } finally {
    for (const probe of probes) probe.release();
    await Promise.allSettled(pending);
    close();
  }
}

it.each([1, 2])("reports all additions when a manual rescan is superseded %i time(s)", replayManualRescan);

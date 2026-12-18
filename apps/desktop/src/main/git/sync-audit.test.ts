import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ok } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { logMain } from "../logs";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { registerBulkSyncHandlers } from "./bulk-sync-handlers";
import { registerRemoteHandlers } from "./remote-handlers";
import { RemoteTipChecker } from "./remote-tip-checker";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { execGit } from "./dugite";
import { installSyncAudit } from "./sync-audit";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));

function fixture() {
  const db = openDatabase(":memory:");
  let profileId = "";
  const profiles = new ProfileService(db);
  const root = mkdtempSync(join(tmpdir(), "pwrgit-audit-"));
  const primary = join(root, "primary");
  const linked = join(root, "linked");
  const other = join(root, "other");
  for (const [id, path] of [["one", primary], ["two", other]] as const) {
    const profile = profiles.create({ name: id, email: id + "@example.com", roots: [] });
    if (id === "one") profileId = profile.id;
    db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, 'same', ?)")
      .run(id, profile.id, path);
  }
  db.prepare("INSERT INTO worktrees (id, repo_id, branch, path) VALUES ('wt', 'one', 'main', ?)")
    .run(linked);
  const pause = db.prepare(`INSERT INTO automatic_sync_pauses
    (repo_id, paused_at_ms, source, mode, cpu_ms, command)
    VALUES ('one', 1000, ?, 'soft-pull', 15020, 'fetch')`);
  pause.run("cpu");
  const uninstall = installSyncAudit(db);
  return {
    db, root, primary, linked, other, pause, profileId,
    close() {
      uninstall();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

async function setup(args: string[], cwd: string) {
  expect(await execGit(args, cwd)).toMatchObject({ ok: true, value: { exitCode: 0 } });
}

async function initSource(f: ReturnType<typeof fixture>) {
  await setup(["init", "-b", "main", f.other], f.root);
  await setup(["-c", "user.email=t@example.com", "-c", "user.name=test",
    "commit", "--allow-empty", "--no-gpg-sign", "-m", "base"], f.other);
}

const lines = () => vi.mocked(logMain).mock.calls.map(([, , text]) => String(text))
  .filter(text => text.startsWith("sync paused:"));

afterEach(() => { vi.clearAllMocks(); });

describe("paused repository sync audit", () => {
  it.each(["origin", "upstream"])("separates successful transfers from a failed %s in the Fetch log", async failed => {
    const f = fixture();
    const bus = new CommandBus();
    const { tipChecker } = registerRemoteHandlers(bus, f.db, {
      refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn()
    }, new WorktreeOperationQueue());
    try {
      await initSource(f);
      await setup(["init", "-b", "main", f.linked], f.root);
      const fetched = failed === "origin" ? "upstream" : "origin";
      for (const remote of ["origin", "upstream"]) {
        await setup(["remote", "add", remote, remote === failed ? join(f.root, "missing") : f.other], f.linked);
        f.db.prepare("INSERT INTO tracked_branches VALUES ('one', ?, 'main')").run(remote);
      }
      const result = await bus.dispatch("remote:fetch", { worktreeId: "wt", activeBranches: true });
      expect(result.ok).toBe(false);
      const refs = await execGit(["for-each-ref", "--format=%(refname)", "refs/remotes"], f.linked);
      expect(refs.ok && refs.value.stdout.trim()).toBe(`refs/remotes/${fetched}/main`);
      expect(logMain).toHaveBeenCalledWith("warn", "remote",
        expect.stringContaining(`scope=active fetched=${fetched} failed=${failed} `));
    } finally {
      tipChecker.stop();
      f.close();
    }
  });

  it("keeps manual Pull and bulk fetches distinct from skipped ticks and resumed work", async () => {
    const f = fixture();
    const bus = new CommandBus();
    const queue = new WorktreeOperationQueue();
    const refresher = { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() };
    const { tipChecker } = registerRemoteHandlers(bus, f.db, refresher, queue);
    registerBulkSyncHandlers(bus, f.db, refresher, queue);
    try {
      await initSource(f);
      await setup(["clone", f.other, f.primary], f.root);
      await setup(["clone", f.other, f.linked], f.root);
      const bulk = { operationId: "test", profileId: f.profileId, mode: "fetch" as const };
      await bus.dispatch("remote:bulkSync", { ...bulk, automatic: true });
      expect(lines()).toEqual([]);
      await bus.dispatch("remote:bulkSync", bulk);
      expect(lines().filter(line => line.includes("git fetch started"))).toEqual([
        expect.stringContaining("trigger=manual:bulk-fetch:all paused=cpu")
      ]);
      vi.mocked(logMain).mockClear();
      f.db.prepare("DELETE FROM automatic_sync_pauses").run();
      f.pause.run("manual");
      const pull = () => bus.dispatch("remote:pull", { worktreeId: "wt" });
      expect(await pull()).toMatchObject({ ok: true, value: { fastForwarded: false } });
      expect(lines().filter(line => line.includes("started"))).toEqual([
        expect.stringContaining("git fetch started trigger=remote:pull paused=manual"),
        expect.stringContaining("git merge --ff-only started trigger=remote:pull paused=manual")
      ]);
      expect(logMain).toHaveBeenCalledWith("info", "remote",
        expect.stringContaining("already up to date (manual trigger=remote:pull paused=manual"));
      await bus.dispatch("remote:resumeAutomaticSync", { profileId: f.profileId, repoId: "one" });
      vi.mocked(logMain).mockClear();
      expect((await pull()).ok).toBe(true);
      expect(lines()).toEqual([]);
      expect(logMain).toHaveBeenCalledWith("info", "remote",
        expect.stringContaining("already up to date (manual trigger=remote:pull "));
    } finally {
      tipChecker.stop();
      f.close();
    }
  });

  it("attributes a selected tip fetch without inventing a fetch on hover", async () => {
    const f = fixture();
    const checker = new RemoteTipChecker({
      isFocused: () => true,
      check: async () => {
        await execGit(["fetch", "--all"], f.primary);
        return new Map([["wt", ok({ status: "checked" as const })]]);
      }
    });
    try {
      await execGit(["init", f.primary], f.root);
      await checker.request("wt", "hover").result;
      expect(lines()).toEqual([]);
      await checker.request("wt", "selected").result;
      expect(lines()).toEqual([
        expect.stringContaining("git fetch started trigger=tip-check:selected paused=cpu"),
        expect.stringContaining("git fetch exit=0 trigger=tip-check:selected paused=cpu")
      ]);
    } finally {
      checker.stop();
      f.close();
    }
  });

  it("attributes overlapping fetches to the initiating command and the actual checkout", async () => {
    const f = fixture();
    try {
      for (const path of [f.primary, f.linked, f.other]) {
        expect(await execGit(["init", "--quiet", path], f.root)).toMatchObject({ ok: true, value: { exitCode: 0 } });
      }
      const bus = new CommandBus();
      bus.register("remote:pull", async () => {
        await execGit(["-c", "user.name=omit-me", "fetch", "--all"], f.linked);
        return ok({ fastForwarded: false, stashed: false, reappliedWithConflicts: false });
      });
      bus.register("remote:fetchRepo", async () => {
        await execGit(["fetch", "./missing"], f.primary);
        return ok(null);
      });
      await Promise.all([
        bus.dispatch("remote:pull", { worktreeId: "wt" }),
        bus.dispatch("remote:fetchRepo", { repoId: "one" }),
        execGit(["fetch", "--all"], f.other),
        execGit(["status"], f.primary)
      ]);
      expect(lines()).toHaveLength(4);
      for (const [command, cwd, exit] of [
        ["remote:pull", f.linked, "exit=0"],
        ["remote:fetchRepo", f.primary, "exit=128"]
      ] as const) {
        const matches = lines().filter(line => line.includes(`trigger=${command} `));
        expect(matches).toHaveLength(2);
        expect(matches[0]).toContain("git fetch started");
        expect(matches[1]).toContain(exit);
        for (const line of matches) {
          expect(line).toContain("paused=cpu");
          expect(line).toContain(cwd);
          expect(line).not.toMatch(/omit-me|missing/);
        }
      }
    } finally { f.close(); }
  });
});

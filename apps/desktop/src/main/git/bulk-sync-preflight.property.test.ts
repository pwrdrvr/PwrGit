import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bulkSyncRepositories, type BulkSyncRepoInput } from "./bulk-sync";
import { readBulkSyncRefs } from "./bulk-sync-preflight";
import { execGit, type GitExec } from "./dugite";
import { createSystemGit } from "./test-support/system-git";
import { PULL_STALL_TIMEOUT_MS } from "./pull-watchdog";
import { CommandBus } from "../command-bus";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { registerBulkSyncHandlers } from "./bulk-sync-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { tagAutoChecksFor } from "./tag-auto-check";
import { err, ok } from "@pwrgit/shared";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));
vi.mock("./dugite", async (original) => ({
  ...await original<typeof import("./dugite")>(), execGit: vi.fn()
}));

const env = {
  ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Sync Test", GIT_AUTHOR_EMAIL: "sync@example.test",
  GIT_COMMITTER_NAME: "Sync Test", GIT_COMMITTER_EMAIL: "sync@example.test"
};
const systemGit = createSystemGit({ env });
let template: string;
const directories: string[] = [];
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(), env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"]
  }).trim();
}
beforeAll(() => {
  template = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-sync-template-")));
  git(template, "init", "--bare", "-b", "main", "remote.git");
  git(template, "clone", "remote.git", "publisher");
  const publisher = join(template, "publisher");
  git(publisher, "config", "core.autocrlf", "false");
  writeFileSync(join(publisher, "file.txt"), "base\n");
  git(publisher, "add", ".");
  git(publisher, "commit", "-m", "base");
  git(publisher, "push", "-u", "origin", "main");
  git(template, "clone", "remote.git", "local");
  git(join(template, "local"), "config", "core.autocrlf", "false");
});
afterAll(() => {
  for (const directory of [...directories, template]) rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-sync-preflight-")));
  directories.push(root);
  cpSync(template, root, { recursive: true });
  const path = join(root, "local");
  const publisher = join(root, "publisher");
  for (const cwd of [path, publisher]) git(cwd, "remote", "set-url", "origin", join(root, "remote.git"));
  const input: BulkSyncRepoInput = {
    id: root, name: "local", path,
    worktrees: [{ id: `${root}-main`, branch: "main", path }]
  };
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const exec: GitExec = (args, cwd, options) => {
    calls.push({ args: [...args], cwd });
    return systemGit(args, cwd, options);
  };
  const run = () => bulkSyncRepositories(exec, [input], { operationId: "check", mode: "soft-pull" });
  const advance = (branch = "main") => {
    git(publisher, "switch", branch);
    writeFileSync(join(publisher, "file.txt"), `${branch}-${git(publisher, "rev-parse", "HEAD")}\n`);
    git(publisher, "commit", "-am", "advance");
    git(publisher, "push", "origin", branch);
    return git(publisher, "rev-parse", "HEAD");
  };
  const foldsRefCase = existsSync(join(path, ".git", "REFS"));
  return { root, path, publisher, input, calls, exec, run, advance, foldsRefCase };
}

const scheduled = { withAutomaticSync: async (_repo: BulkSyncRepoInput, work: () => Promise<void>) => work() };

describe("scheduled bulk sync, with real Git", () => {
  it("limits dependency records to checkout owners and symbolic aliases", async () => {
    const f = fixture();
    const child = join(f.root, "child");
    git(f.path, "worktree", "add", "--track", "-b", "child", child, "main");
    git(f.path, "symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main");
    const tip = git(f.path, "rev-parse", "HEAD");
    const names = Array.from({ length: 16 }, (_, i) =>
      ["heads", "tags", "remotes/origin"].map(prefix => `create refs/${prefix}/idle-${i} ${tip}\n`).join(""));
    execFileSync("git", ["-C", f.path, "update-ref", "--stdin"], {
      cwd: tmpdir(), env, input: names.join("")
    });
    git(f.path, "pack-refs", "--all");
    let records = 0;
    const snapshot = await readBulkSyncRefs(async (args, cwd, options) => {
      const result = await f.exec(args, cwd, options);
      if (result.ok) records += result.value.stdout.split(/\r?\n/).filter(Boolean).length;
      return result;
    }, f.path, "dependencies");
    expect(snapshot?.checkouts.get(child)?.upstream).toBe("refs/heads/main");
    expect(snapshot?.refs.get("refs/remotes/origin/alias")?.symbolic).toBe("refs/heads/main");
    expect(f.calls).toHaveLength(1);
    const aliases = git(f.path, "for-each-ref", "--format=%(symref)").split(/\r?\n/).filter(Boolean);
    expect(records).toBe(2 + aliases.length);
  });

  it("bounds idle checkout probes across linked worktrees and packed refs", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), async (count, packed) => {
      const f = fixture();
      for (let index = 1; index < count; index++) {
        const branch = `topic-${index}`;
        const path = join(f.root, branch);
        git(f.path, "worktree", "add", "--track", "-b", branch, path, "origin/main");
        if (index % 2) git(path, "commit", "--allow-empty", "-m", "local work");
        f.input.worktrees.push({ id: path, branch, path });
      }
      if (packed) git(f.path, "pack-refs", "--all");
      const result = await bulkSyncRepositories(f.exec, [f.input], { ...scheduled, operationId: "timer", mode: "soft-pull" });
      expect(result.results[0]?.refsChanged).toBe(false);
      for (const worktree of result.results[0]!.worktrees) {
        const [ahead, behind] = git(worktree.path, "rev-list", "--left-right", "--count", "HEAD...@{u}").split(/\s+/).map(Number);
        expect(behind).toBe(0);
        expect(worktree.outcome === "up_to_date" ? "equal" : worktree.reason).toBe(ahead === 0 ? "equal" : "ahead");
      }
      expect(f.calls.filter((call) => call.args[0] === "status")).toEqual([]);
      expect(f.calls.filter((call) => call.args[0] === "ls-files")).toHaveLength(count);
      expect(f.calls).toHaveLength(5 + Number(f.foldsRefCase) + 3 * count);
    }), { numRuns: 4, examples: [[1, false], [4, true]] });
  });

  it.each(["tracked", "source", "sync"] as const)("settles a current %s pull without scanning tracked files", async (mode) => {
    const f = fixture();
    if (mode !== "tracked") {
      git(f.path, "remote", "add", "upstream", join(f.root, "remote.git"));
      f.input.forkSync = { mode, parent: null, remoteIdentities: [], forkSyncPrefs: new Map(), hosts: {} };
    }
    writeFileSync(join(f.path, "file.txt"), "local work\n");
    git(f.path, "add", "file.txt");
    const before = git(f.path, "rev-parse", "HEAD");
    const result = await bulkSyncRepositories(f.exec, [f.input], { ...scheduled, operationId: "timer", mode: "soft-pull" });
    expect(result.results[0]?.worktrees[0]).toMatchObject({
      outcome: "up_to_date", beforeHead: before, afterHead: before,
      ...(mode === "tracked" ? {} : { forkSource: "upstream/main" })
    });
    expect(git(f.path, "diff", "--cached", "--name-only")).toBe("file.txt");
    expect(f.calls.filter((call) => call.args[0] === "status")).toEqual([]);
    expect(f.calls.filter((call) => call.args[0] === "ls-files")).toHaveLength(1);
  });

  it("uses the already identified ordinary files store on bounded Pull", async () => {
    const f = fixture();
    f.input.selection = { tracked: [{ remote: "origin", branch: "main" }], activity: new Map() };
    const result = await f.run();
    expect(result.counts.worktrees.upToDate).toBe(1);
    expect(f.calls.filter(c => c.args.includes("--show-ref-format"))).toHaveLength(0);
    expect(f.calls.some(c => c.args.includes("--ignore-case"))).toBe(f.foldsRefCase);
  });

  it.each([false, true])("bounds current fork Pull probes and preserves the push summary (automatic=%s)", async (automatic) => {
    const f = fixture();
    git(f.root, "clone", "--bare", "remote.git", "upstream.git");
    git(f.path, "remote", "add", "upstream", join(f.root, "upstream.git"));
    f.input.forkSync = { mode: "sync", parent: null, remoteIdentities: [], forkSyncPrefs: new Map(), hosts: {} };
    f.input.selection = { tracked: [{ remote: "origin", branch: "main" }], activity: new Map([[f.path, { at: Date.now(), mergedHead: null }]]) };
    const result = await bulkSyncRepositories(f.exec, [f.input], {
      ...(automatic ? scheduled : {}), operationId: "equal", mode: "soft-pull"
    });
    const head = git(f.path, "rev-parse", "HEAD");
    expect(git(f.path, "rev-parse", "upstream/main")).toBe(head);
    expect(git(f.path, "rev-parse", "@{u}")).toBe(head);
    expect(result.results[0]?.worktrees[0]).toMatchObject({
      outcome: "up_to_date", beforeHead: head, afterHead: head, forkSource: "upstream/main",
      forkPushes: [{ outcome: "up_to_date", remote: "origin", branch: "main" }]
    });
    expect(f.calls.filter(c => c.args[0] === "fetch")).toHaveLength(2);
    expect(f.calls.length).toBeLessThanOrEqual(12);
    expect(f.calls.filter(c => ["push", "merge", "rev-list"].includes(c.args[0]!))).toEqual([]);
  });

  it.each([
    "remote base", "local base", "worktree config", "folded local", "folded worktree",
    "changed while queued", "sibling commit", "failed dependency read", "failed base read", "symbolic alias"
  ])(
    "refreshes only dependents of a local fast-forward (%s)", async (scenario) => {
    const f = fixture();
    const db = openDatabase(":memory:");
    try {
      const id = new ProfileService(db).create({ name: "test", email: "test@example.org", roots: [] }).id;
      db.prepare("INSERT INTO repos (id, profile_id, path, name) VALUES ('r', ?, ?, 'local')").run(id, f.path);
      const add = db.prepare("INSERT INTO worktrees (id, repo_id, path, branch, is_primary) VALUES (?, 'r', ?, ?, ?)");
      add.run("main", f.path, "main", 1);
      for (const branch of ["dependent", "other"]) {
        const path = join(f.root, branch);
        git(f.path, "worktree", "add", "--track", "-b", branch, path, branch === "dependent" ? "main" : "origin/main");
        add.run(branch, path, branch, 0);
      }
      const other = join(f.root, "other");
      if (scenario === "symbolic alias") {
        git(f.path, "symbolic-ref", "refs/heads/alias", f.foldsRefCase ? "refs/heads/MAIN" : "refs/heads/main");
      }
      if (scenario === "folded local") {
        git(other, "config", "branch.other.remote", ".");
        git(other, "config", "branch.other.merge", "refs/heads/MAIN");
      }
      if (scenario === "worktree config" || scenario === "folded worktree") {
        git(f.path, "config", "extensions.worktreeConfig", "true");
        git(other, "config", "--worktree", "branch.other.remote", ".");
        git(f.path, "config", "--unset", "branch.other.merge");
        git(other, "config", "--worktree", "branch.other.merge", scenario === "folded worktree" ? "refs/heads/MAIN" : "refs/heads/main");
      }
      db.prepare("INSERT INTO app_meta(key,value) VALUES (?,?)").run(`profile:${id}:navigation`, JSON.stringify({ selectedWorktreeId: "main", visits: {} }));
      tagAutoChecksFor(db).afterSyncWhen(() => false);
      const tip = f.advance();
      git(f.path, "fetch", "origin");
      let postMergeReads = 0;
      vi.mocked(execGit).mockImplementation(async (args, cwd, options) => {
        if (cwd === f.path && args[0] === "for-each-ref" && f.calls.some(c => c.args[0] === "merge")) {
          postMergeReads++;
          if (scenario === "failed dependency read") return err({ kind: "git", code: "spawn_failed", message: "unavailable" });
        }
        return f.exec(args, cwd, options);
      });
      const queue = new WorktreeOperationQueue();
      const bus = new CommandBus();
      const refreshed: string[] = [];
      let full = false;
      registerBulkSyncHandlers(bus, db, {
        refreshWorktree: vi.fn(),
        defaultRef: async () => {
          if (scenario === "failed base read") throw new Error("base unavailable");
          return scenario === "local base" ? "main" : "origin/main";
        },
        refreshRepoWorktrees: () => { full = true; refreshed.push("main", "dependent", "other"); },
        refreshWorktrees: async (_, rows) => { refreshed.push(...rows.map(r => r.id)); }
      }, queue);
      if (scenario === "changed while queued" || scenario === "sibling commit") {
        const run = queue.run.bind(queue);
        queue.run = (key, operation) => {
          // Another operation owns main while the sibling changes.
          const change = run(key, async () => {
            if (scenario === "sibling commit") git(other, "commit", "--allow-empty", "-m", "advance");
            else git(other, "branch", "--set-upstream-to=main");
          });
          const pull = run(key, operation);
          return Promise.all([change, pull]).then(([, result]) => result);
        };
      }
      const result = await bus.dispatch("remote:bulkSync", { profileId: id, repoIds: ["r"], mode: "soft-pull", operationId: "local" });
      expect(result.ok && result.value.counts.worktrees.updated).toBe(1);
      expect(git(f.path, "rev-parse", "HEAD")).toBe(tip);
      expect(git(join(f.root, "dependent"), "rev-parse", "@{u}")).toBe(tip);
      if (scenario === "changed while queued" || (scenario.startsWith("folded") && f.foldsRefCase)) {
        expect(git(other, "rev-parse", "@{u}")).toBe(tip);
      }
      expect(refreshed.sort()).toEqual(scenario === "remote base"
        ? ["dependent", "main"] : ["dependent", "main", "other"]);
      expect(full).toBe(["local base", "symbolic alias", "sibling commit", "failed dependency read", "failed base read"].includes(scenario));
      expect(postMergeReads).toBe(1);
    } finally {
      db.close();
    }
  });

  it("settles an ahead-only fork without scanning tracked files", async () => {
    const f = fixture();
    git(f.path, "remote", "add", "upstream", join(f.root, "remote.git"));
    f.input.forkSync = { mode: "sync", parent: null, remoteIdentities: [], forkSyncPrefs: new Map(), hosts: {} };
    git(f.path, "commit", "--allow-empty", "-m", "local work");
    const before = git(f.path, "rev-parse", "HEAD");
    const result = await bulkSyncRepositories(f.exec, [f.input], { ...scheduled, operationId: "timer", mode: "soft-pull" });
    expect(result.results[0]?.worktrees[0]?.reason).toBe("ahead");
    expect(git(f.path, "rev-parse", "HEAD")).toBe(before);
    expect(f.calls.some((call) => ["status", "merge", "push"].includes(call.args[0]!))).toBe(false);
  });

  it("keeps a maintenance opportunity on its own cadence through scheduled fetches", async () => {
    const f = fixture();
    // Disable detaching so the trace and temporary files settle together.
    git(f.path, "config", "maintenance.auto", "true");
    git(f.path, "config", "maintenance.autoDetach", "false");
    const db = openDatabase(":memory:");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1);
    try {
      const bus = new CommandBus();
      const profileId = new ProfileService(db).create({ name: "mine", email: "mine@example.test", roots: [] }).id;
      db.prepare("INSERT INTO repos (id, profile_id, path, name) VALUES (?, ?, ?, 'local')").run(f.input.id, profileId, f.path);
      db.prepare("INSERT INTO tracked_branches VALUES (?, 'origin', 'main')").run(f.input.id);
      tagAutoChecksFor(db).afterSyncWhen(() => false);
      let trace: string;
      vi.mocked(execGit).mockImplementation((args, cwd, options) =>
        f.exec(args, cwd, { ...options, env: { ...options?.env, GIT_TRACE2_EVENT: trace } }));
      registerBulkSyncHandlers(bus, db, { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() }, new WorktreeOperationQueue());
      const run = async (operationId: string, automatic: boolean) => {
        trace = join(f.root, `${operationId}.jsonl`);
        const result = await bus.dispatch("remote:bulkSync", { profileId, operationId, mode: "fetch", automatic });
        expect(result.ok && result.value.counts.remotes.fetched).toBe(1);
        const starts = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        return starts.filter((entry) => entry.event === "child_start" && entry.argv?.includes("maintenance")).length;
      };
      expect(await run("first", true)).toBe(1);
      git(f.publisher, "tag", "between-checks");
      git(f.publisher, "push", "origin", "refs/tags/between-checks");
      // Advance past the automatic fetch dedup cooldown (45s), still well under the 1h maintenance cadence.
      clock.mockReturnValue(60_001);
      expect(await run("next", true)).toBe(0);
      expect(git(f.path, "tag", "-l", "between-checks")).toBe("");
      expect(await run("manual", false)).toBe(1);
      expect(git(f.path, "rev-parse", "refs/tags/between-checks")).toBe(git(f.publisher, "rev-parse", "HEAD"));
      clock.mockReturnValue(3_600_001);
      expect(await run("due", true)).toBe(1);
    } finally {
      clock.mockRestore();
      db.close();
    }
  });

  it("sees a merge in progress even when HEAD and upstream still agree", async () => {
    const f = fixture();
    const before = git(f.path, "rev-parse", "HEAD");
    git(f.path, "switch", "-c", "side");
    git(f.path, "commit", "--allow-empty", "-m", "side commit");
    git(f.path, "switch", "main");
    git(f.path, "merge", "--no-ff", "--no-commit", "side");
    expect(git(f.path, "ls-files", "--unmerged")).toBe("");
    const result = await bulkSyncRepositories(f.exec, [f.input], { ...scheduled, operationId: "timer", mode: "soft-pull" });
    expect(result.results[0]?.worktrees[0]?.reason).toBe("in_progress");
    expect(git(f.path, "rev-parse", "HEAD")).toBe(before);
    expect(git(f.path, "rev-parse", "--verify", "MERGE_HEAD")).toBe(git(f.path, "rev-parse", "side"));
    expect(f.calls.some((call) => call.args[0] === "status")).toBe(false);
  });

  it("reads matching linked checkout routes once before a bounded fetch", async () => {
    const f = fixture();
    const path = join(f.root, "linked");
    git(f.path, "worktree", "add", "--track", "-b", "topic", path, "origin/main");
    git(f.path, "config", "extensions.worktreeConfig", "true");
    git(path, "config", "--worktree", "user.name", "Other");
    f.input.worktrees.push({ id: "topic", branch: "topic", path });
    f.input.selection = { tracked: [], activity: new Map([[path, { at: Date.now(), mergedHead: null }]]) };
    const result = await f.run();
    expect(result.counts.worktrees.upToDate).toBe(1);
    const firstFetch = f.calls.findIndex(c => c.args[0] === "fetch");
    expect(firstFetch).toBeGreaterThan(0);
    expect(f.calls.slice(0, firstFetch).filter(c => c.cwd === path)).toHaveLength(1);
    git(path, "config", "--worktree", "branch.topic.merge", "refs/heads/ambiguous");
    expect((await f.run()).results[0]!.worktrees).toEqual([]);
  });

  it("rechecks an equal fork whose source changed while waiting for the checkout lock", async () => {
    const f = fixture();
    git(f.root, "clone", "--bare", "remote.git", "fork.git");
    git(f.path, "remote", "set-url", "origin", join(f.root, "fork.git"));
    git(f.path, "remote", "add", "upstream", join(f.root, "remote.git"));
    f.input.forkSync = { mode: "source", parent: null, remoteIdentities: [], forkSyncPrefs: new Map(), hosts: {} };
    let tip = "";
    const result = await bulkSyncRepositories(f.exec, [f.input], {
      operationId: "fork-race", mode: "soft-pull",
      runWorktree: async (_id, work) => {
        tip = f.advance();
        git(f.path, "fetch", "upstream");
        return work();
      }
    });
    expect(result.counts.worktrees.updated).toBe(1);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(tip);
    expect(f.calls.filter(c => c.args[0] === "merge")).toHaveLength(1);
  });

  it("reads live linked-worktree tracking after the repository snapshot", async () => {
    const f = fixture();
    const path = join(f.root, "topic");
    git(f.path, "worktree", "add", "--no-track", "-b", "topic", path, "origin/main");
    git(f.path, "config", "extensions.worktreeConfig", "true");
    git(path, "config", "--worktree", "branch.topic.remote", "origin");
    git(path, "config", "--worktree", "branch.topic.merge", "refs/heads/main");
    git(f.publisher, "branch", "moved");
    git(f.publisher, "push", "origin", "moved");
    const target = f.advance("moved");
    f.input.worktrees.push({ id: "topic", branch: "topic", path });
    const result = await bulkSyncRepositories(f.exec, [f.input], {
      ...scheduled, operationId: "timer", mode: "soft-pull", fetchScope: "full",
      runWorktree: async (id, operation) => {
        if (id === "topic") git(path, "config", "--worktree", "branch.topic.merge", "refs/heads/moved");
        return operation();
      }
    });
    expect(result.results[0]?.worktrees[1]).toMatchObject({ outcome: "updated", afterHead: target });
    expect(git(path, "rev-parse", "HEAD")).toBe(target);
    expect(f.calls.filter((call) => call.args[0] === "status").map((call) => call.cwd)).toEqual([path, path]);
  });

  it("keeps full safety checks when a fork-aware scheduled pull can fast-forward", async () => {
    const f = fixture();
    // The second remote sees the publisher's new tip while origin stays put.
    git(f.root, "clone", "--bare", "remote.git", "fork.git");
    git(f.path, "remote", "set-url", "origin", join(f.root, "fork.git"));
    git(f.path, "remote", "add", "upstream", join(f.root, "remote.git"));
    f.input.forkSync = { mode: "source", parent: null, remoteIdentities: [], forkSyncPrefs: new Map(), hosts: {} };
    const before = git(f.path, "rev-parse", "HEAD");
    const target = f.advance();
    const untracked = join(f.path, "untracked.txt");
    writeFileSync(untracked, "keep me\n");
    const run = () => bulkSyncRepositories(f.exec, [f.input], { ...scheduled, operationId: "timer", mode: "soft-pull" });
    expect((await run()).results[0]?.worktrees[0]).toMatchObject({ reason: "dirty", forkSource: "upstream/main" });
    expect(git(f.path, "rev-parse", "HEAD")).toBe(before);
    rmSync(untracked);
    f.calls.length = 0;
    expect((await run()).results[0]?.worktrees[0]).toMatchObject({ outcome: "updated", afterHead: target });
    expect(f.calls.filter((call) => call.args[0] === "status" && call.args.includes("--untracked-files=all"))).toHaveLength(2);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
  });
});

describe("bulk pull remote preflight, with Git as the oracle", () => {
  it.each(["network", "worktree-lock"])("revalidates a same-branch reset during %s before reporting current", async (phase) => {
    const f = fixture();
    git(f.path, "config", "remote.origin.tagOpt", "--no-tags");
    const before = git(f.path, "rev-parse", "HEAD");
    const target = f.advance();
    await f.run();
    let reset = false;
    const resetOnce = () => {
      if (reset) return;
      reset = true;
      git(f.path, "reset", "--hard", before);
    };
    const exec: GitExec = async (args, cwd, options) => {
      if (phase === "network" && ["ls-remote", "fetch"].includes(args[0]!)) resetOnce();
      return f.exec(args, cwd, options);
    };
    const result = await bulkSyncRepositories(exec, [f.input], {
      ...scheduled, operationId: "reset-during-pull", mode: "soft-pull",
      runWorktree: async (_id, operation) => {
        if (phase === "worktree-lock") resetOnce();
        return operation();
      }
    });
    expect(reset).toBe(true);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
    expect(result.counts.worktrees.updated).toBe(1);
  });

  it("revalidates an upstream moved by an external fetch while waiting for the checkout lock", async () => {
    const f = fixture();
    let target = "";
    const result = await bulkSyncRepositories(f.exec, [f.input], {
      ...scheduled, operationId: "upstream-during-pull", mode: "soft-pull",
      runWorktree: async (_id, operation) => {
        target = f.advance();
        await systemGit(["fetch", "origin"], f.path);
        return operation();
      }
    });
    expect(result.counts.worktrees.updated).toBe(1);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
  });

  it("reports conflicted stash-pop index entries even when HEAD matches its upstream", async () => {
    const f = fixture();
    writeFileSync(join(f.path, "file.txt"), "stashed changes\n");
    git(f.path, "stash", "push");
    const target = f.advance();
    await f.run();
    expect(() => git(f.path, "stash", "pop")).toThrow();
    expect(git(f.path, "ls-files", "--unmerged")).not.toBe("");
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"])
      expect(existsSync(join(f.path, ".git", marker))).toBe(false);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
    f.calls.length = 0;
    const result = await bulkSyncRepositories(f.exec, [f.input], { ...scheduled, operationId: "timer", mode: "soft-pull" });
    expect(result.results[0]?.worktrees[0]?.reason).toBe("conflicts");
    expect(result.results[0]?.outcome).toBe("skipped");
    expect(git(f.path, "ls-files", "--unmerged")).not.toBe("");
    expect(f.calls.some((call) => call.args[0] === "status")).toBe(false);
  });

  it.each([false, true])("follows a newly published reachable tag during manual fetch (annotated: %s)", async (annotated) => {
    const f = fixture();
    git(f.publisher, "tag", ...(annotated ? ["-a", "-m", "new release"] : []), "new-release");
    git(f.publisher, "push", "origin", "refs/tags/new-release");
    const result = await bulkSyncRepositories(f.exec, [f.input], { operationId: "manual-tags", mode: "fetch" });
    expect(result.counts.repos.success).toBe(1);
    expect(git(f.path, "for-each-ref", "--format=%(objectname)", "refs/tags/new-release"))
      .toBe(git(f.publisher, "rev-parse", "refs/tags/new-release"));
    expect(f.calls.some((c) => c.args.some((arg) => ["--tags", "--force", "--prune-tags"].includes(arg)))).toBe(false);
  });

  // Rule: one targeted fetch per active remote (zero upfront ls-remote).
  // An unchanged checkout needs one lightweight verification.
  // Six real-Git runs cover generated layouts without multiplying Windows'
  // process-start cost by fast-check's default 100 runs.
  it("bounds unchanged-cycle work to one lightweight verification per checkout", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 5 }), fc.boolean(), fc.boolean(),
      async (siblings, dirty, packed) => {
        const f = fixture();
        for (let i = 0; i < siblings; i++) {
          const path = join(f.root, `topic-${i}`);
          git(f.path, "worktree", "add", "-b", `topic-${i}`, path, "main");
          if (i % 2 === 0) git(path, "branch", "--set-upstream-to", "origin/main");
          if (dirty) writeFileSync(join(path, "loose.txt"), "keep me\n");
          f.input.worktrees.push({ id: path, branch: `topic-${i}`, path });
        }
        if (packed) git(f.path, "pack-refs", "--all");
        const result = await f.run();
        expect(result.counts.repos.success).toBe(1);
        expect(f.calls.filter((c) => c.args[0] === "fetch")).toHaveLength(1);
        const probes = f.calls.filter((c) => c.args[0] === "status");
        expect(probes).toHaveLength(f.input.worktrees.length);
        expect(probes.every((c) => c.args.includes("--branch") && c.args.includes("--untracked-files=no"))).toBe(true);
        expect(f.calls.filter((c) => c.args[0] === "ls-remote")).toHaveLength(0);
        expect(f.calls.length).toBe(f.input.worktrees.length + 5 + Number(f.foldsRefCase));
        expect(result.results[0]?.refsChanged).toBe(false);
        for (const wt of f.input.worktrees) expect(git(wt.path, "rev-parse", "HEAD")).toBe(git(f.publisher, "rev-parse", "HEAD"));
      }
    ), { numRuns: 6 });
  });

  it("retries a dirty checkout after it is cleaned even when remote tips did not change", async () => {
    const f = fixture();
    const target = f.advance();
    writeFileSync(join(f.path, "file.txt"), "local work\n");
    const blocked = await f.run();
    expect(blocked.results[0]?.worktrees[0]?.reason).toBe("dirty");
    git(f.path, "restore", "file.txt");
    f.calls.length = 0;
    const pulled = await f.run();
    expect(pulled.counts.worktrees.updated).toBe(1);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
    expect(f.calls.filter((c) => c.args[0] === "fetch")).toHaveLength(1);
    expect(pulled.results[0]?.refsChanged).toBe(false);
    expect(f.calls.some((c) => c.args[0] === "status")).toBe(true);
  });

  it("reviews live refs once per remote and checks an unchanged checkout once", async () => {
    const f = fixture();
    const result = await f.run();
    expect(result.counts.worktrees.upToDate).toBe(1);
    expect(result.counts.remotes.fetched).toBe(1);
    expect(result.results[0]?.refsChanged).toBe(false);
    expect(f.calls.map((call) => call.args[0])).toEqual(["config", "for-each-ref", "rev-parse", ...(f.foldsRefCase ? ["for-each-ref"] : []), "fetch", "for-each-ref", "status"]);
  });

  it.each([false, true])("checks detached and pruned-upstream siblings without a full pull inspection (scheduled: %s)", async (automatic) => {
    const f = fixture();
    const detached = join(f.root, "detached");
    const gone = join(f.root, "gone");
    git(f.publisher, "push", "origin", "main:gone");
    git(f.path, "fetch", "origin");
    git(f.path, "worktree", "add", "--detach", detached);
    git(f.path, "worktree", "add", "--track", "-b", "gone", gone, "origin/gone");
    git(f.publisher, "push", "origin", "--delete", "gone");
    f.input.worktrees.push(
      { path: detached, id: detached, branch: "" },
      { path: gone, id: gone, branch: "gone" }
    );
    const result = automatic
      ? await bulkSyncRepositories(f.exec, [f.input], { ...scheduled, operationId: "timer", mode: "soft-pull" })
      : await f.run();
    expect(result.results[0]?.worktrees.map((w) => w.reason)).toEqual([
      undefined, "detached_head", "no_upstream"
    ]);
    expect(result.counts.worktrees.updated).toBe(0);
    for (const [path, probes] of [
      [detached, ["ls-files", "rev-parse"]], [gone, ["ls-files", "rev-parse", "for-each-ref", "show-ref"]]
    ] as const) {
      expect(f.calls.filter((c) => c.cwd === path).map((c) => c.args[0])).toEqual(automatic ? probes : ["status"]);
      expect(git(path, "rev-parse", "HEAD")).toBe(git(f.path, "rev-parse", "HEAD"));
    }
  });

  it("skips full fetch via ls-remote when fetchScope is full and ordinary tag following is disabled", async () => {
    const f = fixture();
    git(f.path, "config", "remote.origin.tagOpt", "--no-tags");
    git(f.publisher, "tag", "do-not-follow");
    git(f.publisher, "push", "origin", "refs/tags/do-not-follow");
    const result = await bulkSyncRepositories(f.exec, [f.input], { operationId: "full-no-tags", mode: "soft-pull", fetchScope: "full" });
    expect(result.results[0]?.remotes[0]?.reason).toBe("unchanged");
    expect(result.results[0]?.refsChanged).toBeUndefined();
    expect(f.calls.map((c) => c.args[0])).toEqual(["config", "for-each-ref", "rev-parse", "ls-remote", ...(f.foldsRefCase ? ["for-each-ref"] : []), "status"]);
    expect(git(f.path, "tag", "-l", "do-not-follow")).toBe("");
  });

  it("inspects only the checkout whose upstream moved", async () => {
    const f = fixture();
    git(f.publisher, "branch", "topic");
    git(f.publisher, "push", "origin", "topic");
    git(f.path, "fetch", "origin");
    const path = join(f.root, "topic");
    git(f.path, "worktree", "add", "--track", "-b", "topic", path, "origin/topic");
    f.input.worktrees.push({ id: path, branch: "topic", path });
    const target = f.advance();
    const result = await f.run();
    expect(result.counts.worktrees.updated).toBe(1);
    expect(result.counts.worktrees.upToDate).toBe(1);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
    expect(f.calls.filter((c) => c.args[0] === "status" && c.args.includes("--untracked-files=all")).map((c) => c.cwd)).toEqual([f.path, f.path]);
    expect(f.calls.filter((c) => c.args[0] === "status" && c.args.includes("--untracked-files=no")).map((c) => c.cwd)).toEqual([path]);
    // Both live inspections still read status and operation markers. Each
    // operation-path lookup also resolves branch and HEAD in the same child.
    // One final ref and OID read guards the mutation. The standalone HEAD
    // read verifies the completed merge.
    expect(f.calls.filter((c) => c.args[0] === "branch")).toHaveLength(0);
    expect(f.calls.filter((c) => c.args[0] === "rev-parse" && c.args.includes("--revs-only") && !c.args.includes("--git-path"))).toHaveLength(1);
    expect(f.calls.filter((c) => c.args[0] === "rev-parse" && c.args.at(-1) === "HEAD")).toHaveLength(1);
  });

  it.each(["head", "upstream", "dirt"])("rechecks %s after the first live inspection", async (change) => {
    const f = fixture();
    const before = git(f.path, "rev-parse", "HEAD");
    f.advance();
    git(f.path, "branch", "--track", "replacement", "origin/main");
    git(f.publisher, "push", "origin", "main:other");
    git(f.path, "fetch", "origin", "other");

    let changed = false;
    const exec: GitExec = async (args, cwd, options) => {
      const result = await f.exec(args, cwd, options);
      if (args[0] === "merge-base" && !changed) {
        changed = true;
        if (change === "head") git(f.path, "switch", "replacement");
        if (change === "upstream") git(f.path, "branch", "--set-upstream-to", "origin/other");
        if (change === "dirt") writeFileSync(join(f.path, "untracked.txt"), "keep");
      }
      return result;
    };
    const outcome = await bulkSyncRepositories(exec, [f.input], { operationId: "race", mode: "soft-pull" });
    expect(changed).toBe(true);
    expect(outcome.results[0]?.worktrees[0]?.reason).toBe(change === "dirt" ? "dirty" : "unsafe_state");
    expect(f.calls.some((call) => call.args[0] === "merge")).toBe(false);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(before);
  });

  it("refuses a different checkout of the same commit after the final operation-path probe", async () => {
    const f = fixture();
    const before = git(f.path, "rev-parse", "HEAD");
    git(f.path, "branch", "--track", "replacement", "origin/main");
    f.advance();
    let pathProbes = 0;
    const exec: GitExec = async (args, cwd, options) => {
      const result = await f.exec(args, cwd, options);
      if (args.includes("--git-path") && ++pathProbes === 2) {
        git(f.path, "switch", "replacement");
      }
      return result;
    };
    const result = await bulkSyncRepositories(exec, [f.input], { operationId: "late-switch", mode: "soft-pull" });
    expect(pathProbes).toBe(2);
    expect(git(f.path, "symbolic-ref", "HEAD")).toBe("refs/heads/replacement");
    expect(git(f.path, "rev-parse", "refs/heads/main")).toBe(before);
    expect(git(f.path, "rev-parse", "refs/heads/replacement")).toBe(before);
    expect(result.results[0]?.worktrees[0]).toMatchObject({ outcome: "skipped", reason: "unsafe_state" });
  });

  it("handles an ambiguous HEAD ref through the individual checkout probes", async () => {
    const f = fixture();
    const target = f.advance();
    git(f.path, "update-ref", "refs/tags/HEAD", "HEAD");
    const result = await f.run();
    expect(result.counts.worktrees.updated).toBe(1);
    expect(f.calls.filter((c) => c.args[0] === "branch")).toHaveLength(2);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
  });

  it("reports an unborn branch without attempting a merge", async () => {
    const f = fixture();
    git(f.path, "switch", "--orphan", "unborn");
    const result = await f.run();
    expect(result.results[0]?.worktrees[0]).toMatchObject({ branch: "unborn", reason: "no_head" });
    expect(f.calls.some((call) => call.args[0] === "merge")).toBe(false);
  });

  it("notices an external reset even after an unchanged check", async () => {
    const f = fixture();
    const before = git(f.path, "rev-parse", "HEAD");
    const target = f.advance();
    await f.run();
    git(f.path, "reset", "--hard", before);
    f.calls.length = 0;
    expect((await f.run()).counts.worktrees.updated).toBe(1);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
    expect(f.calls.filter((c) => c.args[0] === "fetch")).toHaveLength(1);
  });

  it("fetches and prunes when the remote deletes a tracked branch", async () => {
    const f = fixture();
    git(f.publisher, "switch", "-c", "topic");
    git(f.publisher, "push", "origin", "topic");
    git(f.path, "fetch", "origin");
    const path = join(f.root, "topic");
    git(f.path, "worktree", "add", "--track", "-b", "topic", path, "origin/topic");
    f.input.worktrees.push({ id: path, branch: "topic", path });
    const before = git(path, "rev-parse", "HEAD");
    git(f.publisher, "push", "origin", "--delete", "topic");
    const result = await f.run();
    expect(result.results[0]?.worktrees[1]?.reason).toBe("no_upstream");
    expect(git(path, "rev-parse", "HEAD")).toBe(before);
    expect(git(f.path, "for-each-ref", "refs/remotes/origin/topic")).toBe("");
    expect(f.calls.filter((c) => c.args[0] === "ls-remote")).toHaveLength(1);
    // Surviving `main` is already at the advertised tip, so no redundant second fetch runs.
    expect(f.calls.filter((c) => c.args[0] === "fetch")).toHaveLength(1);
  });

  it("does not move a branch to a force-pushed, diverged upstream", async () => {
    const f = fixture();
    const original = f.advance();
    await f.run();
    git(f.publisher, "reset", "--hard", "HEAD~1");
    writeFileSync(join(f.publisher, "different.txt"), "rewritten\n");
    git(f.publisher, "add", ".");
    git(f.publisher, "commit", "-m", "different history");
    git(f.publisher, "push", "--force", "origin", "main");
    const result = await f.run();
    expect(result.results[0]?.worktrees[0]?.reason).toBe("diverged");
    expect(git(f.path, "rev-parse", "HEAD")).toBe(original);
    expect(git(f.path, "rev-parse", "origin/main")).toBe(git(f.publisher, "rev-parse", "HEAD"));
  });

  it("keeps custom fetch mappings on Git's ordinary fetch path", async () => {
    const f = fixture();
    git(f.path, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/renamed");
    git(f.path, "config", "branch.main.merge", "refs/heads/main");
    const target = f.advance();
    const result = await f.run();
    expect(result.counts.worktrees.updated).toBe(1);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
    expect(f.calls.some((c) => c.args[0] === "ls-remote")).toBe(false);
  });

  it("respects worktree-specific upstream configuration", async () => {
    const f = fixture();
    git(f.publisher, "branch", "topic");
    git(f.publisher, "push", "origin", "topic");
    git(f.path, "fetch", "origin");
    const path = join(f.root, "topic");
    git(f.path, "worktree", "add", "-b", "topic", path, "main");
    git(f.path, "config", "extensions.worktreeConfig", "true");
    git(path, "config", "--worktree", "branch.topic.remote", "origin");
    git(path, "config", "--worktree", "branch.topic.merge", "refs/heads/topic");
    f.input.worktrees.push({ id: path, branch: "topic", path });
    const target = f.advance("topic");
    const result = await f.run();
    expect(result.results[0]?.worktrees[1]?.outcome).toBe("updated");
    expect(git(path, "rev-parse", "HEAD")).toBe(target);
    expect(f.calls.filter((c) => c.args[0] === "ls-remote")).toHaveLength(0);
  });

  it("observes new tracking configuration without a stale cached answer", async () => {
    const f = fixture();
    await f.run();
    git(f.publisher, "branch", "topic");
    git(f.publisher, "push", "origin", "topic");
    const target = f.advance("topic");
    git(f.path, "config", "branch.main.merge", "refs/heads/topic");
    expect((await f.run()).counts.worktrees.updated).toBe(1);
    expect(git(f.path, "rev-parse", "HEAD")).toBe(target);
  });

  it("keeps identity-only conditional includes on the cheap path", async () => {
    const f = fixture();
    const path = join(f.root, "topic");
    git(f.path, "worktree", "add", "--track", "-b", "topic", path, "origin/main");
    f.input.worktrees.push({ id: path, branch: "topic", path });
    const include = join(f.root, "identity.conf");
    writeFileSync(include, "[user]\n\temail = topic@example.test\n");
    git(f.path, "config", "includeIf.onbranch:topic.path", include);
    git(f.path, "config", "extensions.worktreeConfig", "true");
    const result = await f.run();
    expect(result.counts.worktrees.upToDate).toBe(2);
    expect(f.calls.filter((c) => c.args[0] === "config")).toHaveLength(2);
    expect(f.calls.filter((c) => c.args[0] === "status")).toHaveLength(2);
    expect(f.calls.filter((c) => c.args[0] === "fetch")).toHaveLength(1);
    expect(f.calls).toHaveLength(9 + Number(f.foldsRefCase));
  });

  it("resolves conditional branch tracking in the checkout that owns it", async () => {
    const f = fixture();
    git(f.publisher, "branch", "topic");
    git(f.publisher, "push", "origin", "topic");
    git(f.path, "fetch", "origin");
    const path = join(f.root, "topic");
    git(f.path, "worktree", "add", "-b", "topic", path, "main");
    f.input.worktrees.push({ id: path, branch: "topic", path });
    const include = join(f.root, "tracking.conf");
    writeFileSync(include, '[branch "topic"]\n\tremote = origin\n\tmerge = refs/heads/topic\n');
    git(f.path, "config", "includeIf.onbranch:topic.path", include);
    const target = f.advance("topic");
    const result = await f.run();
    expect(result.results[0]?.worktrees[1]?.outcome).toBe("updated");
    expect(git(path, "rev-parse", "HEAD")).toBe(target);
  });

  it("still fetches explicitly, and honors skipFetchAll during pull", async () => {
    const f = fixture();
    await bulkSyncRepositories((args, cwd, options) => {
      f.calls.push({ args: [...args], cwd });
      return systemGit(args, cwd, options);
    }, [f.input], { operationId: "explicit", mode: "fetch" });
    expect(f.calls.filter((c) => c.args[0] === "fetch")).toHaveLength(1);
    f.calls.length = 0;
    git(f.path, "config", "remote.origin.skipFetchAll", "true");
    const result = await f.run();
    expect(result.results[0]?.remotes[0]?.reason).toBe("skip_fetch_all");
    expect(f.calls.some((c) => ["fetch", "ls-remote", "merge"].includes(c.args[0]!))).toBe(false);
  });

  it("interprets skipFetchAll booleans like Git, including empty and valueless settings", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("", "true", "false", "yes", "no", "2", "-1", null), async (value) => {
      const f = fixture();
      git(f.path, "config", "remote.origin.tagOpt", "--no-tags");
      if (value === null) appendFileSync(join(f.path, ".git", "config"), '\n[remote "origin"]\n\tskipFetchAll\n');
      else git(f.path, "config", "remote.origin.skipFetchAll", value);
      const skip = git(f.path, "config", "--bool", "--get", "remote.origin.skipFetchAll") === "true";
      const result = await f.run();
      expect(result.results[0]?.remotes[0]?.outcome).toBe(skip ? "skipped" : "fetched");
      expect(result.results[0]?.remotes[0]?.reason).toBe(skip ? "skip_fetch_all" : undefined);
      expect(f.calls.some((c) => c.args[0] === "fetch")).toBe(!skip);
    }), { numRuns: 10, examples: [[""], [null], ["2"], ["-1"]] });
  });

  it.each([
    "current", "pending", "tag-only", "manual-fetch", "recent-fetch", "advanced-recent-fetch", "scheduled-fetch", "scheduled-tag-only",
    "scheduled-symbolic", "scheduled-chain", "scheduled-custom", "scheduled-prune", "scheduled-uncertain"
  ])("refreshes family state according to the ref comparison (%s)", async (scenario) => {
    const f = fixture();
    const pending = scenario === "pending";
    const tagOnly = scenario.endsWith("tag-only");
    const automatic = scenario.startsWith("scheduled-");
    const mode = scenario.endsWith("fetch") || automatic ? "fetch" : "soft-pull";
    const uncertain = scenario === "scheduled-uncertain";
    const expectedChange = scenario === "advanced-recent-fetch";
    if (expectedChange) f.advance();
    const fetchedChanges = expectedChange || uncertain || scenario === "manual-fetch";
    if (pending) {
      f.advance();
      writeFileSync(join(f.path, "file.txt"), "local work\n");
      await f.run();
      git(f.path, "restore", "file.txt");
    }
    if (tagOnly) {
      git(f.publisher, "tag", "followed");
      git(f.publisher, "push", "origin", "refs/tags/followed");
    }
    if (["scheduled-symbolic", "scheduled-prune"].includes(scenario)) {
      git(f.publisher, "push", "origin", "main:other");
      git(f.path, "fetch", "origin");
      if (scenario === "scheduled-prune") git(f.publisher, "push", "origin", "--delete", "other");
      else {
        git(f.path, "config", "remote.origin.followRemoteHEAD", "always");
        git(join(f.root, "remote.git"), "symbolic-ref", "HEAD", "refs/heads/other");
      }
    }
    if (scenario === "scheduled-chain") {
      git(f.path, "config", "remote.origin.followRemoteHEAD", "always");
      git(f.path, "symbolic-ref", "refs/remotes/origin/alias", "refs/remotes/origin/main");
      git(f.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/alias");
      // A second mapping must not turn a scheduled sync into a full fetch.
      git(f.path, "config", "--add", "remote.origin.fetch", "^refs/heads/alias");
    }
    if (scenario === "scheduled-custom") {
      git(f.path, "config", "--add", "remote.origin.fetch", "+refs/heads/main:refs/audit/custom");
    }
    const db = openDatabase(":memory:");
    try {
      const profiles = new ProfileService(db);
      const mine = profiles.create({ name: "mine", email: "mine@example.test", roots: [] }).id;
      const theirs = profiles.create({ name: "theirs", email: "theirs@example.test", roots: [] }).id;
      for (const [id, profile, path] of [[f.input.id, mine, f.path], ["other", theirs, "/other"]]) {
        db.prepare("INSERT INTO repos (id, profile_id, path, name) VALUES (?, ?, ?, 'local')").run(id, profile, path);
        db.prepare("INSERT INTO worktrees (id, repo_id, path, branch, is_primary) VALUES (?, ?, ?, 'main', 1)").run(`${id}-main`, id, path);
      }
      db.prepare("INSERT INTO tracked_branches VALUES (?, 'origin', 'main')").run(f.input.id);
      tagAutoChecksFor(db).afterSyncWhen(() => false);
      f.calls.length = 0;
      vi.mocked(execGit).mockImplementation(async (args, cwd, options) => {
        if (uncertain && args[0] === "for-each-ref" && f.calls.some((call) => call.args[0] === "fetch")) {
          return err({ kind: "git", code: "spawn_failed", message: "comparison unavailable" });
        }
        return f.exec(args, cwd, options);
      });
      const refresher = { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() };
      const indexer = { refreshRepoRemoteBranches: vi.fn().mockResolvedValue(ok(undefined)) };
      const identity = vi.fn();
      const bus = new CommandBus();
      registerBulkSyncHandlers(bus, db, refresher, new WorktreeOperationQueue(), indexer, identity);
      const result = await bus.dispatch("remote:bulkSync", {
        profileId: mine, operationId: "profile", mode, automatic,
        ...(scenario === "manual-fetch" ? {} : { repoIds: [f.input.id, "other"] })
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.results.map((repo) => repo.repoId)).toEqual([f.input.id]);
        expect(result.value.counts.worktrees.updated).toBe(Number(pending));
        expect(result.value.results[0]?.refsChanged).toBe(scenario === "manual-fetch" || uncertain ? undefined : expectedChange);
      }
      expect(f.calls.filter((c) => c.args[0] === "fetch")).toHaveLength(1);
      expect(indexer.refreshRepoRemoteBranches.mock.calls).toEqual(fetchedChanges ? [[f.input.id]] : []);
      expect(identity.mock.calls).toEqual(fetchedChanges ? [[f.input.id]] : []);
      expect(refresher.refreshRepoWorktrees.mock.calls).toEqual(pending || fetchedChanges ? [[f.input.id]] : []);
      expect(refresher.refreshWorktree).not.toHaveBeenCalled();
      if (scenario === "scheduled-chain") {
        expect(git(f.path, "symbolic-ref", "--no-recurse", "refs/remotes/origin/HEAD"))
          .toBe("refs/remotes/origin/alias");
      }
      if (scenario === "scheduled-symbolic") {
        // Targeted scheduled fetch defers remote HEAD retargeting to manual Fetch.
        expect(git(f.path, "symbolic-ref", "--no-recurse", "refs/remotes/origin/HEAD"))
          .toBe("refs/remotes/origin/main");
      }
      if (scenario === "scheduled-custom") expect(git(f.path, "for-each-ref", "refs/audit/custom")).toBe("");
      if (scenario === "scheduled-prune") {
        // Targeted scheduled fetch leaves unrelated branch pruning to manual Fetch.
        expect(git(f.path, "for-each-ref", "refs/remotes/origin/other")).not.toBe("");
      }
    } finally { db.close(); }
  });

  it("bounds a silent remote advertisement with the same watchdog as a fetch", async () => {
    const f = fixture();
    git(f.path, "config", "remote.origin.tagOpt", "--no-tags");
    let reached!: () => void;
    const checking = new Promise<void>((resolve) => { reached = resolve; });
    const exec: GitExec = async (args, cwd, options) => {
      if (args[0] !== "ls-remote") return systemGit(args, cwd, options);
      reached();
      return new Promise((resolve) => {
        const aborted = () => resolve({ ok: false as const, error: { kind: "git" as const, code: "aborted", message: "stopped" } });
        if (options?.signal?.aborted) aborted();
        else options?.signal?.addEventListener("abort", aborted, { once: true });
      });
    };
    vi.useFakeTimers();
    const run = bulkSyncRepositories(exec, [f.input], { operationId: "silent", mode: "soft-pull", fetchScope: "full" });
    try {
      await checking;
      await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS + 1);
      const result = await run;
      expect(result.results[0]?.remotes[0]).toMatchObject({ outcome: "failed", reason: "fetch_failed" });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ForgeHostMap, RepoIdentity } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { openDatabase, type DB } from "../persistence/db";
import { execGit } from "./dugite";
import { readMirrorRemotes } from "./fork-sync-remotes";
import { registerRemoteHandlers } from "./remote-handlers";
import type { WorktreeRefresher } from "./worktree-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

// Rule (design/Project Card, Mirrors and Consolidation - UX Review.dc.html,
// turns 2-3): a declared mirror follows the source's default branch the way a
// fork's sibling follows its upstream. The sync that pulls the source pushes
// the mirror too, only by fast-forward, only for the default branch, and never
// to a remote nobody declared. The oracle is each bare repository's own ref.

const urlRewrites: Array<[string, string]> = [];

vi.mock("./dugite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dugite")>();
  return {
    ...actual,
    execGit: vi.fn(async (args: string[], cwd: string, options?: Parameters<typeof actual.execGit>[2]) => {
      const sub = args.find((arg) => !arg.startsWith("-"));
      if ((sub === "fetch" || sub === "push") && urlRewrites.length > 0) {
        const prefix = urlRewrites.flatMap(([localPath, forgeUrl]) => ["-c", `url.${localPath}.insteadOf=${forgeUrl}`]);
        return actual.execGit([...prefix, ...args], cwd, options);
      }
      return actual.execGit(args, cwd, options);
    })
  };
});
vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));

async function gitOk(args: string[], cwd: string): Promise<string> {
  const res = await execGit(args, cwd);
  if (!res.ok || res.value.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.ok ? res.value.stderr : res.error.message}`);
  }
  return res.value.stdout.trim();
}

async function commitFile(cwd: string, name: string, content: string): Promise<string> {
  writeFileSync(join(cwd, name), content);
  await gitOk(["add", name], cwd);
  await gitOk(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", name], cwd);
  return gitOk(["rev-parse", "HEAD"], cwd);
}

describe("mirror remotes ride fork sync (real git + SQLite)", () => {
  const dirs: string[] = [];
  const dbs: DB[] = [];
  afterEach(() => {
    urlRewrites.length = 0;
    for (const db of dbs.splice(0)) db.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function world(options: { fork?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-mirror-"));
    dirs.push(root);
    const originBare = join(root, "origin.git");
    const mirrorBare = join(root, "mirror.git");
    const upstreamBare = join(root, "upstream.git");
    const work = join(root, "work");
    const checkout = join(root, "checkout");
    await gitOk(["init", "--bare", "--initial-branch=main", originBare], root);
    await gitOk(["clone", "-q", originBare, work], root);
    const initial = await commitFile(work, "README.md", "v1\n");
    await gitOk(["push", "-q", "origin", "main"], work);
    await gitOk(["clone", "-q", "--bare", originBare, mirrorBare], root);
    await gitOk(["clone", "-q", "--bare", originBare, upstreamBare], root);
    await gitOk(["clone", "-q", originBare, checkout], root);
    await gitOk(["remote", "add", "gitlab", mirrorBare], checkout);
    urlRewrites.push(
      [originBare, "git@github.com:pwrdrvr/app.git"],
      [mirrorBare, "git@gitlab.com:pwrdrvr/app.git"],
      [upstreamBare, "git@github.com:acme/app.git"]
    );
    await gitOk(["remote", "set-url", "origin", "git@github.com:pwrdrvr/app.git"], checkout);
    await gitOk(["remote", "set-url", "gitlab", "git@gitlab.com:pwrdrvr/app.git"], checkout);
    if (options.fork === true) {
      await gitOk(["remote", "add", "upstream", "git@github.com:acme/app.git"], checkout);
    }
    await gitOk(["fetch", "-q", "--all"], checkout);
    await gitOk(["remote", "set-head", "origin", "main"], checkout);
    await gitOk(["remote", "set-head", "gitlab", "main"], checkout);
    if (options.fork === true) await gitOk(["remote", "set-head", "upstream", "main"], checkout);

    const db = openDatabase(":memory:");
    dbs.push(db);
    db.prepare(`INSERT INTO profiles (id, name, email) VALUES ('p1', 'Dev', 'dev@example.com')`).run();
    db.prepare(`INSERT INTO repos (id, profile_id, name, path, source) VALUES ('repo-1', 'p1', 'app', ?, 'manual')`).run(checkout);
    db.prepare(`INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES ('wt-1', 'repo-1', 'main', ?, 1)`).run(checkout);
    const identity: RepoIdentity = {
      host: "github",
      hostname: "github.com",
      owner: "pwrdrvr",
      name: "app",
      nameWithOwner: "pwrdrvr/app",
      visibility: "public",
      viewerCanPush: true,
      ...(options.fork === true ? { parent: { nameWithOwner: "acme/app", url: "https://github.com/acme/app" } } : {})
    };
    const bus = new CommandBus();
    const refresher: WorktreeRefresher = {
      refreshWorktree: vi.fn(async () => undefined),
      refreshRepoWorktrees: vi.fn(async () => undefined)
    };
    const hosts: ForgeHostMap = {};
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue(), undefined, undefined, () => identity, () => hosts);
    const tip = async (bare: string) => gitOk(["rev-parse", "refs/heads/main"], bare);
    return { root, db, bus, checkout, work, originBare, mirrorBare, upstreamBare, initial, tip };
  }

  const sync = (bus: CommandBus, sourceRef = "refs/remotes/origin/main") =>
    bus.dispatch("remote:syncFork", { worktreeId: "wt-1", branch: "main", sourceRef, push: true });

  it("is never inferred: an undeclared copy on another forge is no destination", async () => {
    const w = await world();
    const status = await w.bus.dispatch("remote:forkStatus", { worktreeId: "wt-1" });
    expect(status.ok && status.value).toBeNull();
  });

  it("pushes origin's main to a declared mirror on Pull, fast-forward only", async () => {
    const w = await world();
    expect(await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "gitlab", mirror: true }))
      .toEqual({ ok: true, value: { remote: "gitlab", mirror: true } });
    expect([...readMirrorRemotes(w.db, "repo-1")]).toEqual(["gitlab"]);

    const next = await commitFile(w.work, "a.txt", "1\n");
    await gitOk(["push", "-q", "origin", "main"], w.work);
    await gitOk(["fetch", "-q", "origin"], w.checkout);

    const status = await w.bus.dispatch("remote:forkStatus", { worktreeId: "wt-1" });
    if (!status.ok || status.value?.source == null) throw new Error("expected a mirror source");
    expect(status.value.source.mirror).toBe(true);
    expect(status.value.source.behind).toBe(1);
    expect(status.value.source.syncTargets?.map((t) => [t.remote, t.mirror, t.tracked, t.pushBack?.adds])).toEqual([
      ["gitlab", true, false, 1]
    ]);

    const synced = await sync(w.bus);
    expect(synced.ok).toBe(true);
    if (!synced.ok) return;
    expect(synced.value.arrived).toBe(1);
    expect(synced.value.push).toEqual({ outcome: "pushed", remote: "gitlab", branch: "main" });
    expect(await gitOk(["rev-parse", "HEAD"], w.checkout)).toBe(next);
    expect(await w.tip(w.mirrorBare)).toBe(next);
    expect(await w.tip(w.originBare)).toBe(next);
  });

  it("never forces a mirror that has commits of its own", async () => {
    const w = await world();
    await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "gitlab", mirror: true });
    const elsewhere = join(w.root, "elsewhere");
    await gitOk(["clone", "-q", w.mirrorBare, elsewhere], w.root);
    const own = await commitFile(elsewhere, "only-on-gitlab.txt", "x\n");
    await gitOk(["push", "-q", "origin", "main"], elsewhere);
    await commitFile(w.work, "a.txt", "1\n");
    await gitOk(["push", "-q", "origin", "main"], w.work);
    await gitOk(["fetch", "-q", "--all"], w.checkout);

    const synced = await sync(w.bus);
    expect(synced.ok && synced.value.push).toEqual({ outcome: "diverged", remote: "gitlab", branch: "main", overwrites: 1 });
    expect(await w.tip(w.mirrorBare)).toBe(own);
  });

  it("follows only the default branch", async () => {
    const w = await world();
    await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "gitlab", mirror: true });
    await gitOk(["switch", "-q", "-c", "feature", "--track", "origin/main"], w.checkout);
    await gitOk(["push", "-q", "origin", "feature:feature"], w.checkout);
    await gitOk(["fetch", "-q", "origin"], w.checkout);
    await gitOk(["branch", "-q", "--set-upstream-to=origin/feature"], w.checkout);
    const status = await w.bus.dispatch("remote:forkStatus", { worktreeId: "wt-1" });
    expect(status.ok && status.value).toBeNull();
  });

  it("rides a fork's own sync as one more destination", async () => {
    const w = await world({ fork: true });
    await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "gitlab", mirror: true });
    const upstreamWork = join(w.root, "upstream-work");
    await gitOk(["clone", "-q", w.upstreamBare, upstreamWork], w.root);
    const tip = await commitFile(upstreamWork, "u.txt", "u\n");
    await gitOk(["push", "-q", "origin", "main"], upstreamWork);
    await gitOk(["fetch", "-q", "--all"], w.checkout);

    const synced = await sync(w.bus, "refs/remotes/upstream/main");
    expect(synced.ok && synced.value.pushes).toEqual([
      { outcome: "pushed", remote: "origin", branch: "main" },
      { outcome: "pushed", remote: "gitlab", branch: "main" }
    ]);
    expect(await w.tip(w.originBare)).toBe(tip);
    expect(await w.tip(w.mirrorBare)).toBe(tip);
  });

  it("refuses origin itself and an alias of origin, and forgets a mirror on request", async () => {
    const w = await world();
    const self = await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "origin", mirror: true });
    expect(self.ok ? "ok" : self.error.code).toBe("mirror_is_source");
    await gitOk(["remote", "add", "alias", "https://github.com/pwrdrvr/app.git"], w.checkout);
    const alias = await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "alias", mirror: true });
    expect(alias.ok ? "ok" : alias.error.code).toBe("mirror_same_repository");
    await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "gitlab", mirror: true });
    await w.bus.dispatch("remote:setMirror", { repoId: "repo-1", remote: "gitlab", mirror: false });
    expect(readMirrorRemotes(w.db, "repo-1").size).toBe(0);
  });
});

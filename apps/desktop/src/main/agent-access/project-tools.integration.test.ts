import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPwrGitMcpServer, FixedMcpAuthorizer, fullAccessAuthorization } from "@pwrgit/mcp-server";
import { expect, it, vi } from "vitest";
import { markRetryableTestBody } from "../../../../../scripts/ci/vitest-test-body.ts";
import { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { registerConsolidationHandlers } from "../git/consolidation-handlers";
import { registerRemoteHandlers } from "../git/remote-handlers";
import { RepoIndexer } from "../git/repo-indexer";
import { setForkSyncRemotePref, writeRemoteIdentity } from "../git/fork-sync-remotes";
import { duplicateProjects, indexDuplicateRelations } from "../git/duplicate-index";
import { WorktreeOperationQueue } from "../git/worktree-operation-queue";
import { createSystemGit } from "../git/test-support/system-git";
import { createAppBackend } from "./app-backend";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));
vi.mock("../git/dugite", async importOriginal => ({
  ...await importOriginal<typeof import("../git/dugite")>(),
  execGit: (...args: Parameters<ReturnType<typeof createSystemGit>>) => createSystemGit()(...args)
}));

it.each([4, 8, 16])("discovers %i indexed copies in one query, excluding other profiles and restricted roots", async count => {
  const db = openDatabase(":memory:");
  try {
    for (const profile of ["one", "two"]) {
      db.prepare("INSERT INTO profiles(id,name,email) VALUES (?,?,'')").run(profile, profile);
      for (let i = 0; i < count; i++) {
        const id = profile + i;
        db.prepare("INSERT INTO repos(id,profile_id,name,path,root_commit) VALUES (?,?,?,?,?)")
          .run(id, profile, id, "/" + id, i === 0 ? "singleton" : "shared");
      }
    }
    const prepare = vi.spyOn(db, "prepare");
    for (const profile of ["one", "two"]) {
      prepare.mockClear();
      const result = await duplicateProjects(db, profile, async path => path !== "/" + profile + "1");
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
      expect(result[0]!.checkouts.map(c => c.repoId).sort()).toEqual(
        Array.from({ length: count - 2 }, (_, i) => profile + (i + 2)).sort());
    }
  } finally { db.close(); }
});

// Git-heavy fixture and operations exceeded 20s on a loaded Windows runner.
it("MCP uses live Git for plans, changes nothing on stale or blocked attempts, and applies reviewed changes", async ({ onTestFinished, task }) => {
  markRetryableTestBody(task);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pwrgit-project-")));
  // Git for Windows can briefly retain handles after a command exits.
  // Keep bounded cleanup outside the test body so it cannot mask an assertion.
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const a = join(root, "a"), b = join(root, "b");
  const db = openDatabase(":memory:");
  const exec = vi.fn(createSystemGit());
  const git = async (path: string, ...args: string[]) => {
    const r = await exec(args, path);
    if (!r.ok || r.value.exitCode) throw new Error(r.ok ? r.value.stderr : r.error.message);
    return r.value.stdout.trim();
  };
  const bus = new CommandBus();
  const indexer = new RepoIndexer(db, exec);
  const profiles = new ProfileService(db);
  const operations = new WorktreeOperationQueue();
  const trash = vi.fn(async (path: string) => renameSync(path, join(root, "trash")));
  registerConsolidationHandlers(bus, { db, git: exec, indexer, operations, trash });
  registerRemoteHandlers(bus, db, { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() }, operations);
  const auth = fullAccessAuthorization();
  const server = await createPwrGitMcpServer({ appBackend: createAppBackend(db, profiles, indexer, bus, () => null),
    authorizer: new FixedMcpAuthorizer(auth) });
  const client = new Client({ name: "projects", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, args: Record<string, unknown>, error = false) => {
    const r = await client.callTool({ name: "pwrgit_app_" + name, arguments: args });
    expect(JSON.stringify(r)).not.toMatch(/private@|secret|confidential/);
    expect(Boolean(r.isError), JSON.stringify(r.content)).toBe(error);
    return r.structuredContent as Record<string, unknown>;
  };
  try {
    await server.mcp.connect(right);
    await client.connect(left);
    await git(root, "init", "-q", "-b", "main", a);
    const commit = () => git(a, "-c", "user.name=Test", "-c", "user.email=private@example.org",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "confidential");
    await commit();
    const base = await git(a, "rev-parse", "HEAD");
    await git(root, "clone", "-q", a, b);
    await commit();
    await git(b, "config", "user.email", "private@example.org");
    const origin = "https://github.com/team/project.git";
    await git(a, "remote", "add", "origin", origin);
    await git(b, "remote", "set-url", "origin", "https://gitlab.com/team/project.git");
    const profileId = profiles.create({ name: "Test", email: "" }).id;
    // Git for Windows reports paths with different separators than Node.
    // Exercise an alternate spelling everywhere and let the real indexer
    // choose the same primary path and IDs it will see during refresh.
    const index = async (path: string) => {
      const result = await indexer.indexRepoAt(profileId, path + sep);
      if (!result.ok) throw new Error(result.error.message);
      db.prepare("UPDATE repos SET root_commit = ? WHERE id = ?").run(base, result.value.id);
      return result.value.id;
    };
    const repoId = await index(a);
    const outgoingRepoId = await index(b);
    await indexDuplicateRelations(db, exec, profileId);
    expect(await call("duplicate_checkouts", { profileId })).toMatchObject({
      projects: [{ preferredKeeper: repoId, checkouts: expect.arrayContaining([
        expect.objectContaining({ repoId, worktrees: 1, relation: "contains" }),
        expect.objectContaining({ repoId: outgoingRepoId, relation: "contained" })
      ]) }]
    });
    const pair = { keptRepoId: repoId, outgoingRepoId };
    const plan = () => call("consolidation_plan", pair);
    const snapshot = async () => Promise.all([a, b].flatMap(path => [
      git(path, "show-ref"), git(path, "remote", "-v"), git(path, "status", "--porcelain")
    ]));
    // Git knows this new linked worktree, but SQLite has not indexed it yet.
    auth.repositoryRoots = [a, b];
    const beforeLink = await plan();
    const outside = join(root, "outside");
    await git(b, "worktree", "add", "--detach", outside, "HEAD");
    for (const action of ["consolidate", "consolidation_plan"]) {
      exec.mockClear();
      await call(action, action === "consolidate" ? { ...pair, token: beforeLink.token } : pair, true);
      expect.soft(exec.mock.calls.filter(([, cwd]) => cwd === outside), action).toEqual([]);
      expect(trash).not.toHaveBeenCalled();
    }
    await git(b, "worktree", "remove", outside);
    auth.repositoryRoots = null;
    const stale = await plan();
    await git(b, "branch", "late");
    const refuse = async (token: unknown) => {
      const before = await snapshot();
      await call("consolidate", { ...pair, token }, true);
      expect(await snapshot()).toEqual(before);
      expect(trash).not.toHaveBeenCalled();
    };
    await refuse(stale.token);
    writeFileSync(join(b, "dirty"), "work");
    const blocked = await plan();
    expect(blocked.blockers).toMatchObject([{ code: "dirty_checkout" }]);
    await refuse(blocked.token);
    rmSync(join(b, "dirty"));
    const beforePushChange = await plan();
    await git(b, "remote", "set-url", "--push", "origin", "https://github.com/team/another");
    await refuse(beforePushChange.token);
    await git(b, "remote", "set-url", "--push", "origin", "https://secret@github.com/team/another");
    expect((await plan()).blockers).toMatchObject([{ code: "unsupported_remote_url" }]);
    await git(b, "config", "--unset-all", "remote.origin.pushurl");
    expect(emitEvent).toHaveBeenCalledWith("repo:changed", { profileId, repoIds: [repoId, outgoingRepoId] });
    vi.mocked(emitEvent).mockClear();
    indexer.setRepoPinned(outgoingRepoId, true);
    const ready = await plan();
    expect(await call("consolidate", { ...pair, token: ready.token, mirror: true })).toMatchObject({ trashed: true, mirror: "gitlab" });
    expect(existsSync(b)).toBe(false);
    expect(await git(a, "rev-parse", "late")).toBe(base);
    expect(indexer.getRepo(repoId)?.pinned).toBe(true);
    expect.soft(emitEvent).toHaveBeenCalledWith("repo:changed", { profileId });

    const config = { repoId, remote: "gitlab" };
    const remotes = async () => (await call("remotes", { repoId })).remotes;
    expect(await remotes()).toContainEqual(expect.objectContaining({ role: "mirror", mirrorState: { kind: "unfetched" } }));
    await git(a, "update-ref", "refs/remotes/origin/main", "HEAD");
    await git(a, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(await remotes()).toContainEqual(expect.objectContaining({ mirrorState: { kind: "behind", behind: 1 } }));
    await git(a, "update-ref", "refs/remotes/gitlab/main", "HEAD");
    expect(await remotes()).toContainEqual(expect.objectContaining({ mirrorState: { kind: "in_sync" } }));
    await git(a, "remote", "set-url", "--push", "gitlab", origin);
    expect.soft(await remotes()).toContainEqual(expect.objectContaining({
      name: "gitlab", role: "mirror", forkSyncEligible: false, forkSyncEnabled: false
    }));
    await git(a, "config", "--unset-all", "remote.gitlab.pushurl");
    await git(a, "remote", "add", "other", "https://gitlab.com/team/project.git");
    setForkSyncRemotePref(db, repoId, "other", false);
    expect.soft(await remotes()).toContainEqual(expect.objectContaining({
      name: "gitlab", forkSyncEligible: true, forkSyncEnabled: false
    }));
    await git(a, "remote", "remove", "other");
    writeRemoteIdentity(db, repoId, { hostname: "gitlab.com", nameWithOwner: "team/project", parent: "other/project" });
    await call("remote_set_mirror", { ...config, mirror: false });
    expect(await remotes()).toContainEqual(expect.objectContaining({ name: "gitlab", role: "fork" }));
    await call("remote_set_mirror", { ...config, mirror: true });
    await call("remote_set_fork_sync", { ...config, enabled: false });
    await call("remote_set_tag_visibility", { ...config, mode: "hide" });
    expect(await remotes()).toContainEqual(expect.objectContaining({ name: "gitlab", forkSyncEnabled: false, tagMode: "hide" }));
    const alias = { repoId, name: "alias", fetchUrl: origin };
    await call("remote_add", alias);
    for (const remote of ["origin", "alias"]) await call("remote_set_mirror", { repoId, remote, mirror: true }, true);
    await call("remote_update", { ...alias, originalName: "alias", fetchUrl: "https://github.com/me/project", pushUrl: origin });
    await call("remote_set_mirror", { repoId, remote: "alias", mirror: true }, true);
    expect(await remotes()).toContainEqual(expect.objectContaining({ name: "alias", pushDiffers: true }));
    await git(a, "remote", "set-url", "alias", "https://secret@github.com/me/project");
    expect(await remotes()).toContainEqual(expect.objectContaining({ name: "alias", fetchUrl: null }));
    await call("remote_remove", { repoId, remote: "alias" });
    expect(await git(a, "remote")).not.toContain("alias");

    const nested = { repoId, remote: "team/fork" };
    const url = "https://github.com/team/fork.git";
    await git(a, "remote", "add", nested.remote, url);
    await call("remote_update", { repoId, originalName: nested.remote, name: nested.remote, fetchUrl: url });
    await call("remote_set_mirror", { ...nested, mirror: true });
    await call("remote_set_fork_sync", { ...nested, enabled: false });
    await call("remote_set_tag_visibility", { ...nested, mode: "hide" });
    expect(await remotes()).toContainEqual(expect.objectContaining({
      name: nested.remote, role: "mirror", forkSyncEnabled: false, tagMode: "hide"
    }));
    await call("remote_remove", nested);
    expect(await git(a, "remote")).not.toContain(nested.remote);
  } finally {
    await client.close();
    await server.mcp.close();
    db.close();
  }
}, process.platform === "win32" ? 30_000 : undefined);

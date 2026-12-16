import { cpSync, realpathSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../ipc";
import { CommandBus } from "../command-bus";
import { openDatabase, type DB } from "../persistence/db";
import type { SettingsService } from "../settings/settings-service";
import { registerBranchHandlers } from "./branch-handlers";
import { registerGraphHandlers } from "./graph-handlers";
import { registerRemoteHandlers } from "./remote-handlers";
import type { RepoIndexer } from "./repo-indexer";
import { registerTagHandlers } from "./tag-handlers";
import { createSystemGit } from "./test-support/system-git";
import type { WorktreeRefresher } from "./worktree-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";
import { WorktreeStateService } from "./worktree-state";
import { readTagVisibility } from "./tag-visibility";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));

/*
 * A fork that moved on from its source, through the real handlers, with git
 * as the oracle (design: Upstream Tags After Moving On). The source tags its
 * own release on a commit the fork carries too, and the fork tags the same
 * commit itself, so hiding has to swap the lineage chip, not just drop it.
 *
 *   upstream.git  base ── v1.5.0 (annotated, the source's release)
 *   origin.git    base ── mine;  v0.2.0 on base, v0.27.1 on mine
 *   local         clone of origin, `upstream` added, all three tags here
 */

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const systemGit = createSystemGit({ env });
let template: string;
const runs: string[] = [];

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    cwd: tmpdir(), env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"]
  }).trim();
}

function setup(repo: string): void {
  git(repo, "config", "user.name", "Tag Fixture");
  git(repo, "config", "user.email", "tags@example.test");
  git(repo, "config", "gc.auto", "0");
  git(repo, "config", "core.autocrlf", "false");
}

beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "pwrgit-hidden-tags-"));
  git(template, "init", "-q", "--bare", "-b", "main", "upstream.git");
  git(template, "clone", "-q", "upstream.git", "maintainer");
  const maintainer = join(template, "maintainer");
  setup(maintainer);
  writeFileSync(join(maintainer, "README.md"), "base\n");
  git(maintainer, "add", ".");
  git(maintainer, "commit", "-qm", "base");
  git(maintainer, "tag", "-a", "-m", "release 1.5.0", "v1.5.0");
  git(maintainer, "push", "-q", "origin", "main", "--tags");
  // The fork: the source's history, none of its tags.
  git(template, "clone", "-q", "--bare", "upstream.git", "origin.git");
  git(join(template, "origin.git"), "tag", "-d", "v1.5.0");
  git(template, "clone", "-q", "--no-tags", "origin.git", "local");
  const local = join(template, "local");
  setup(local);
  git(local, "tag", "v0.2.0");
  writeFileSync(join(local, "README.md"), "mine\n");
  git(local, "commit", "-qam", "mine");
  git(local, "tag", "v0.27.1");
  git(local, "push", "-q", "origin", "main", "v0.2.0", "v0.27.1");
  git(local, "remote", "add", "upstream", join(template, "upstream.git"));
  // What a default-tagOpt fetch of upstream does here: its tag arrives.
  git(local, "fetch", "-q", "upstream", "refs/tags/*:refs/tags/*", "+refs/heads/*:refs/remotes/upstream/*");
});

afterAll(() => {
  for (const root of [template, ...runs]) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

type Real = { refresher: WorktreeRefresher; bus: CommandBus; db: DB; local: string };

function start(index?: Pick<RepoIndexer, "refreshRepoRemoteBranches">): Real {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-hidden-tags-run-")));
  runs.push(root);
  cpSync(template, root, { recursive: true });
  const local = join(root, "local");
  git(local, "remote", "set-url", "origin", join(root, "origin.git"));
  git(local, "remote", "set-url", "upstream", join(root, "upstream.git"));
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.com')").run();
  db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p2', 'Other', 'other@example.com')").run();
  db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('repo-1', 'p1', 'PwrDisk', ?)").run(local);
  // Another profile's copy of the same fork: its setting is its own.
  const other = join(root, "other");
  cpSync(local, other, { recursive: true });
  db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('repo-2', 'p2', 'PwrDisk', ?)").run(other);
  db.prepare("INSERT INTO worktrees (id, repo_id, branch, path, is_primary) VALUES ('wt-1', 'repo-1', 'main', ?, 1)").run(local);
  const bus = new CommandBus();
  const refresher = { refreshWorktree: vi.fn(async () => undefined), refreshRepoWorktrees: vi.fn() } satisfies WorktreeRefresher;
  const operations = new WorktreeOperationQueue();
  registerRemoteHandlers(bus, db, refresher, operations, index);
  registerTagHandlers(bus, db);
  const indexer = { pinnedBranchNames: () => new Set<string>() } as unknown as RepoIndexer;
  const settings = { get: () => ({ worktreeRoot: root }) } as unknown as SettingsService;
  registerBranchHandlers(bus, db, indexer, refresher, operations, settings);
  registerGraphHandlers(bus, db, new WorktreeStateService(db, systemGit));
  return { bus, db, local, refresher };
}

async function must<T>(result: Promise<{ ok: true; value: T } | { ok: false; error: { message: string } }>): Promise<T> {
  const settled = await result;
  if (!settled.ok) throw new Error(settled.error.message);
  return settled.value;
}

async function list(real: Real, repoId: string, remote: string): Promise<void> {
  await must(real.bus.dispatch("tag:refreshRemote", { repoId, mode: "explicit", remote }));
}

async function sidebar(real: Real, repoId = "repo-1") {
  return must(real.bus.dispatch("repo:refs", { repoId }));
}

async function chipAt(real: Real, rev: string): Promise<string | undefined> {
  const graph = await must(real.bus.dispatch("graph:lanes", { worktreeId: "wt-1", scope: "all", force: true }));
  return graph.tags?.[git(real.local, "rev-parse", `${rev}^{commit}`)]?.name;
}

const tagOpt = (real: Real): string => {
  try {
    return git(real.local, "config", "--get", "remote.upstream.tagOpt");
  } catch {
    return "";
  }
};

describe("watch identity through the real remote handlers", () => {
  it("maps both kinds of row to the configured source and back to the tracking destination", async () => {
    const real = start();
    const repoId = "repo-1";
    const source = { remote: "origin", branch: "main" };
    const trackingRef = "refs/remotes/origin/stable";
    git(real.local, "config", "remote.origin.fetch", `+refs/heads/main:${trackingRef}`);
    git(real.local, "fetch", "origin");
    expect(git(real.local, "rev-parse", "--symbolic-full-name", "@{u}")).toBe(trackingRef);
    const listing = await sidebar(real);
    expect.soft(listing.branches.find(row => row.name === "main")?.watchSource).toEqual(source);
    const page = await must(real.bus.dispatch("repo:remoteBranches", { repoId }));
    expect.soft(page.rows.find(row => row.fullName === trackingRef)?.watchSource).toEqual(source);
    expect.soft(page.rows.find(row => row.qualifiedName === "origin/main")?.watchSource).toBeNull();
    await must(real.bus.dispatch("repo:setBranchTracking", { repoId, ...source, tracked: true }));
    expect(await must(real.bus.dispatch("repo:trackedBranches", { repoId, includeTrackingRefs: true })))
      .toEqual([{ ...source, trackingRef }]);
  });

  it("announces successful transfers even when a second selected remote fails", async () => {
    const refreshRepoRemoteBranches = vi.fn(async () => ({ ok: true as const, value: undefined }));
    const real = start({ refreshRepoRemoteBranches });
    git(real.local, "remote", "set-url", "upstream", join(real.local, "missing.git"));
    real.db.exec("INSERT INTO tracked_branches VALUES ('repo-1','upstream','main')");
    git(real.local, "update-ref", "-d", "refs/remotes/origin/main");
    vi.mocked(emitEvent).mockClear();
    const result = await real.bus.dispatch("remote:fetch", { worktreeId: "wt-1", activeBranches: true });
    expect(result.ok).toBe(false);
    expect(git(real.local, "rev-parse", "origin/main")).toBe(git(real.local, "rev-parse", "main"));
    expect(refreshRepoRemoteBranches).toHaveBeenCalledExactlyOnceWith("repo-1");
    expect(emitEvent).toHaveBeenCalledWith("repo:changed", { repoIds: ["repo-1"], profileId: "p1" });
    expect(emitEvent).toHaveBeenCalledWith("graph:changed", { repoId: "repo-1" });
    expect(real.refresher.refreshWorktree).toHaveBeenCalledWith("wt-1");
  });

  it("watches follow a rename but never follow a replacement or removed remote across profiles", async () => {
    const real = start();
    const repoId = "repo-1";
    real.db.exec("INSERT INTO tracked_branches VALUES ('repo-1','origin','main'),('repo-2','origin','main'),('repo-1','upstream','topic')");
    const watches = (repoId: string) => must(real.bus.dispatch("repo:trackedBranches", { repoId }));
    const fetchUrl = git(real.local, "remote", "get-url", "origin");
    vi.mocked(emitEvent).mockClear();
    await must(real.bus.dispatch("remote:update", { repoId, originalName: "origin", name: "fork", fetchUrl }));
    expect.soft(await watches(repoId)).toContainEqual({ remote: "fork", branch: "main" });
    expect.soft(emitEvent).toHaveBeenCalledWith("repo:trackedBranchesChanged", { repoId, profileId: "p1" });
    await must(real.bus.dispatch("remote:update", { repoId, originalName: "fork", name: "fork", fetchUrl: fetchUrl + ".new" }));
    await must(real.bus.dispatch("remote:remove", { repoId, remote: "upstream" }));
    expect(await watches(repoId)).toEqual([]);
    expect(await watches("repo-2")).toEqual([{ remote: "origin", branch: "main" }]);
    expect(emitEvent).toHaveBeenCalledWith("repo:changed", { profileId: "p1", repoIds: [repoId] });
  });
});

describe("a hidden remote's tags", () => {
  it("leave the sidebar, the lineage and the Tags tab's All once the fork moved on", async () => {
    const real = start();
    await list(real, "repo-1", "origin");
    await list(real, "repo-1", "upstream");

    const before = await sidebar(real);
    expect(before.tagCount).toBe(3);
    expect(before.hiddenTags).toBeUndefined();
    expect(await chipAt(real, "v1.5.0")).toBe("v1.5.0");

    expect(await must(real.bus.dispatch("remote:noteMovedOn", { repoId: "repo-1", remote: "upstream", movedOn: true })))
      .toEqual({ changed: true });

    const after = await sidebar(real);
    expect(after.tagCount).toBe(2);
    expect(after.previewTags.map((tag) => tag.name).sort()).toEqual(["v0.2.0", "v0.27.1"]);
    expect(after.hiddenTags).toEqual({ count: 1, remotes: ["upstream"] });
    expect(after.remotes.find((remote) => remote.name === "upstream")?.tagVisibility)
      .toEqual({ mode: "hide", auto: true, tagOptSetByPwrGit: false });
    // Hide writes no Git config.
    expect(tagOpt(real)).toBe("");
    // The base commit keeps the fork's own tag on its chip.
    expect(await chipAt(real, "v1.5.0")).toBe("v0.2.0");

    const all = await must(real.bus.dispatch("repo:tagStatus", { repoId: "repo-1", limit: 100 }));
    expect(all.rows.map((row) => row.name).sort()).toEqual(["v0.2.0", "v0.27.1"]);
    expect(all.counts).toMatchObject({ all: 2, hidden: 1, localOnly: 0 });
    expect(all.source.hidden).toEqual([{ remote: "upstream", mode: "hide", auto: true }]);
    const hidden = await must(real.bus.dispatch("repo:tagStatus", { repoId: "repo-1", filter: "hidden", limit: 100 }));
    expect(hidden.rows.map((row) => [row.name, row.hiddenBy])).toEqual([["v1.5.0", "upstream"]]);
    expect(hidden.total).toBe(1);

    // The other profile's repository hides nothing: the setting is per repository.
    await list(real, "repo-2", "origin");
    await list(real, "repo-2", "upstream");
    expect((await sidebar(real, "repo-2")).tagCount).toBe(3);

    // The answer changing back ends a hide it made.
    expect(await must(real.bus.dispatch("remote:noteMovedOn", { repoId: "repo-1", remote: "upstream", movedOn: false })))
      .toEqual({ changed: true });
    expect((await sidebar(real)).tagCount).toBe(3);
    expect(await chipAt(real, "v1.5.0")).toBe("v1.5.0");
  });

  it("hides nothing while the published remote has never been listed", async () => {
    const real = start();
    await list(real, "repo-1", "upstream");
    await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "hide" }));
    const refs = await sidebar(real);
    expect(refs.tagCount).toBe(3);
    expect(refs.hiddenTags).toBeUndefined();
  });

  it("Don't fetch writes tagOpt, and leaving it unsets only a value PwrGit wrote", async () => {
    const real = start();
    await list(real, "repo-1", "origin");
    await list(real, "repo-1", "upstream");

    expect(await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "skip" })))
      .toEqual({ mode: "skip", auto: false, tagOptSetByPwrGit: true });
    expect(tagOpt(real)).toBe("--no-tags");
    const skipped = await sidebar(real);
    expect(skipped.hiddenTags).toEqual({ count: 1, remotes: ["upstream"] });
    expect(skipped.remotes.find((remote) => remote.name === "upstream")?.tagOpt).toBe("no-tags");
    // A picked setting outlives the moved-on answer, both ways.
    expect(await must(real.bus.dispatch("remote:noteMovedOn", { repoId: "repo-1", remote: "upstream", movedOn: false })))
      .toEqual({ changed: false });

    await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "hide" }));
    expect(tagOpt(real)).toBe("");
    await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "show" }));
    expect((await sidebar(real)).tagCount).toBe(3);

    // Set by hand first: PwrGit never removes it.
    git(real.local, "config", "remote.upstream.tagOpt", "--no-tags");
    expect(await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "skip" })))
      .toEqual({ mode: "skip", auto: false, tagOptSetByPwrGit: false });
    await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "show" }));
    expect(tagOpt(real)).toBe("--no-tags");
  });

  // Review of #740: the setting is keyed by remote name, and Edit renames.
  it("follows a rename of the same repository, and leaves with another one", async () => {
    const real = start();
    git(real.local, "remote", "set-url", "upstream", "https://github.com/acme-labs/disktree.git");
    await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "skip" }));
    expect(tagOpt(real)).toBe("--no-tags");

    await must(real.bus.dispatch("remote:update", {
      repoId: "repo-1", originalName: "upstream", name: "source", fetchUrl: "https://github.com/acme-labs/disktree.git"
    }));
    expect(git(real.local, "config", "--get", "remote.source.tagOpt")).toBe("--no-tags");
    expect([...readTagVisibility(real.db, "repo-1")]).toEqual([
      ["source", { mode: "skip", auto: false, tagOptSetByPwrGit: true }]
    ]);

    // Another repository behind the name: neither the setting nor the tagOpt
    // PwrGit wrote for the old one applies to it.
    await must(real.bus.dispatch("remote:update", {
      repoId: "repo-1", originalName: "source", name: "source", fetchUrl: "https://github.com/someone/else.git"
    }));
    expect(readTagVisibility(real.db, "repo-1").size).toBe(0);
    expect(() => git(real.local, "config", "--get", "remote.source.tagOpt")).toThrow();
  });

  // Review of #740: the published remote's tags are never hidden, and a
  // setting it carried from before stays undoable.
  it("never hides the published remote's tags, and only lets it go back to Show", async () => {
    const real = start();
    await list(real, "repo-1", "origin");
    await list(real, "repo-1", "upstream");
    const refused = await real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "origin", mode: "skip" });
    expect(refused.ok).toBe(false);
    expect(readTagVisibility(real.db, "repo-1").size).toBe(0);

    // upstream was set to Hide, then picked as the published remote.
    await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "hide" }));
    await must(real.bus.dispatch("tag:setPrimaryRemote", { repoId: "repo-1", remote: "upstream" }));
    const status = await must(real.bus.dispatch("repo:tagStatus", { repoId: "repo-1", limit: 100 }));
    expect(status.source.hidden).toEqual([]);
    expect(status.counts.hidden).toBe(0);
    expect((await sidebar(real)).hiddenTags).toBeUndefined();
    expect(await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "show" })))
      .toEqual({ mode: "show", auto: false, tagOptSetByPwrGit: false });
  });

  // Review of #740: each answer reads Git config before it writes, so two
  // quick answers could land in the wrong order.
  it("applies one repository's moved-on answers in the order they were given", async () => {
    const real = start();
    for (const answers of [[true, false, true], [false, true, false, true, false]]) {
      const results = await Promise.all(
        answers.map((movedOn) => real.bus.dispatch("remote:noteMovedOn", { repoId: "repo-1", remote: "upstream", movedOn }))
      );
      expect(results.every((result) => result.ok)).toBe(true);
      expect(readTagVisibility(real.db, "repo-1").has("upstream")).toBe(answers.at(-1));
    }
  });

  // Review of #740: rows the widened preview brings in carry their moved mark.
  it("marks a tag that moved on the publisher when hiding brings it into the preview", async () => {
    const real = start();
    // Older releases of the fork's own, dated so the source's v1.5.0 is
    // among the newest six and v0.1.2 is the seventh.
    for (const [index, name] of ["v0.1.1", "v0.1.2", "v0.1.3", "v0.1.4", "v0.1.5"].entries()) {
      execFileSync("git", ["-C", real.local, "tag", "-a", "-m", name, name, "HEAD~1"], {
        cwd: tmpdir(), env: { ...env, GIT_COMMITTER_DATE: `2001-01-0${index + 1}T00:00:00Z` }
      });
    }
    git(real.local, "push", "-q", "origin", "v0.1.1", "v0.1.2", "v0.1.3", "v0.1.4", "v0.1.5");
    // Re-cut here after publishing: origin's v0.1.2 is another object.
    execFileSync("git", ["-C", real.local, "tag", "-f", "-a", "-m", "re-cut", "v0.1.2", "HEAD~1"], {
      cwd: tmpdir(), env: { ...env, GIT_COMMITTER_DATE: "2001-01-02T00:00:00Z" }, stdio: "pipe"
    });
    await list(real, "repo-1", "origin");
    await list(real, "repo-1", "upstream");
    expect((await sidebar(real)).previewTags.map((tag) => tag.name)).not.toContain("v0.1.2");

    await must(real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "upstream", mode: "hide" }));
    const refs = await sidebar(real);
    expect(refs.previewTags.map((tag) => tag.name)).toContain("v0.1.2");
    expect(refs.previewTags.map((tag) => tag.name)).not.toContain("v1.5.0");
    expect(Object.keys(refs.tagMoves ?? {})).toEqual(["v0.1.2"]);
  });

  it("refuses a remote that is not configured", async () => {
    const real = start();
    const refused = await real.bus.dispatch("remote:setTagVisibility", { repoId: "repo-1", remote: "nope", mode: "hide" });
    expect(refused.ok).toBe(false);
    const moved = await real.bus.dispatch("remote:noteMovedOn", { repoId: "repo-1", remote: "nope", movedOn: true });
    expect(moved.ok).toBe(false);
  });
});

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ok, type CloneProgress } from "@pwrgit/shared";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import {
  cloneDestinations,
  CloneService,
  createCloneProgressParser,
  normalizeRepositoryPath,
  parseCloneProgressLine,
  resolveLocalClonePath,
  sanitizeCloneStderr
} from "./clone-service";
import { ForgeRepoRegistry } from "../forge/repo-provider";
import { ForgeStatusService } from "../forge/status";
import { GitHubRepoProvider } from "../forge/github/repo-provider";
import { GitLabRepoProvider } from "../forge/gitlab/repo-provider";
import type { GitExec, GitExecOptions } from "./dugite";
import { RepoIndexer } from "./repo-indexer";
import { createSystemGit } from "./test-support/system-git";

const systemGit: GitExec = createSystemGit();

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

/** A `gh` stand-in that answers the handful of calls GitHubRepoProvider makes.
 *  Tests override only the parts they care about; everything else responds
 *  the way a signed-in CLI would, so a test never fails on an unrelated call. */
function fakeGh(
  overrides: {
    login?: string;
    orgs?: string[];
    search?: (args: string[]) => unknown[];
    view?: (nameWithOwner: string) => unknown;
    onCall?: (args: string[]) => void;
  } = {}
): (args: string[]) => Promise<string> {
  return async (args: string[]) => {
    overrides.onCall?.(args);
    if (args[0] === "--version") return "gh version 2.92.0";
    if (args[0] === "api" && args[1] === "user") {
      return JSON.stringify({ login: overrides.login ?? "huntharo" });
    }
    if (args[0] === "api" && args[1] === "user/orgs") {
      return JSON.stringify((overrides.orgs ?? []).map((login) => ({ login })));
    }
    if (args[0] === "api" && args[1]?.startsWith("repos/")) {
      const nameWithOwner = args[1].slice("repos/".length);
      return JSON.stringify(
        overrides.view?.(nameWithOwner) ?? {
          full_name: nameWithOwner,
          name: nameWithOwner.slice(nameWithOwner.lastIndexOf("/") + 1),
          visibility: "public",
          ssh_url: `git@github.com:${nameWithOwner}.git`,
          html_url: `https://github.com/${nameWithOwner}`
        }
      );
    }
    if (args[0] === "search" && args[1] === "repos") {
      return JSON.stringify(overrides.search?.(args) ?? []);
    }
    return "";
  };
}

/** The `repo_identity` row the background refresh writes at launch. Written
 *  directly rather than through `IdentityService` because what is under test
 *  is that the clone dialog reads this table instead of spawning `git remote`
 *  per repository — how the row got there is that service's own suite. */
function storeIdentity(
  db: ReturnType<typeof openDatabase>,
  repoId: string,
  identity: { owner: string; name: string; parent?: string; hostname?: string }
): void {
  db.prepare(
    `INSERT INTO repo_identity
       (repo_id, host, hostname, owner, name, visibility, parent_slug)
     VALUES (?, 'github', ?, ?, ?, 'public', ?)`
  ).run(
    repoId,
    identity.hostname ?? "github.com",
    identity.owner,
    identity.name,
    identity.parent ?? null
  );
}

/** A `GitExec` that records every invocation and runs nothing. Any call at all
 *  is the failure the test is looking for. */
function countingGit(calls: string[][]): GitExec {
  return async (args) => {
    calls.push([...args]);
    return ok({ stdout: "", stderr: "", exitCode: 0 });
  };
}

/** Forge availability with no subprocesses: GitHub usable, GitLab absent.
 *  Without this the service falls back to the real probes and the suite starts
 *  depending on whether the machine running it has `gh`/`glab` signed in. */
function fakeForgeStatus(): ForgeStatusService {
  return new ForgeStatusService({
    probes: [
      {
        kind: "github",
        cli: "gh",
        installed: async () => true,
        loggedIn: async () => true
      },
      {
        kind: "gitlab",
        cli: "glab",
        installed: async () => false,
        loggedIn: async () => false
      }
    ]
  });
}

/** A registry holding only GitHub, backed by the given runner. GitLab is
 *  registered with a runner that reports "not installed", which is what a
 *  machine without `glab` looks like. */
function githubOnly(gh: (args: string[]) => Promise<string>): ForgeRepoRegistry {
  const registry = new ForgeRepoRegistry();
  registry.register(new GitHubRepoProvider(gh));
  registry.register(
    new GitLabRepoProvider(async () => {
      throw new Error("spawn glab ENOENT");
    })
  );
  return registry;
}

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", "main");
  git(path, "config", "user.email", "test@pwrgit.com");
  git(path, "config", "user.name", "PwrGit Test");
  writeFileSync(join(path, "README.md"), "# test\n");
  git(path, "add", ".");
  git(path, "commit", "-m", "initial");
}

const temporaryPaths: string[] = [];
function temporaryRoot(): string {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-clone-")));
  temporaryPaths.push(path);
  return path;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of temporaryPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("clone source metadata", () => {
  it("normalizes a repository path, including a GitLab subgroup", () => {
    expect(normalizeRepositoryPath(" pwrdrvr/PwrGit.git ")).toBe(
      "pwrdrvr/PwrGit"
    );
    expect(normalizeRepositoryPath("acme/platform/team/api")).toBe(
      "acme/platform/team/api"
    );
    expect(normalizeRepositoryPath("not-a-full-name")).toBeNull();
    // A path segment that could be read as a flag or an option must not
    // survive: it is interpolated into a git remote URL.
    expect(normalizeRepositoryPath("--upload-pack=evil/x")).toBeNull();
    expect(normalizeRepositoryPath("a/../../etc/passwd")).toBeNull();
  });

  it("expands a home-relative local source without treating it as a forge slug", () => {
    expect(resolveLocalClonePath("~/pwrdrvr/test-repo", "/Users/example")).toBe(
      resolve("/Users/example", "pwrdrvr", "test-repo")
    );
    expect(resolveLocalClonePath("pwrdrvr/test-repo", "/Users/example")).toBeNull();
  });
});

describe("clone progress", () => {
  it("parses transfer totals and rates from Git progress", () => {
    expect(
      parseCloneProgressLine(
        "Receiving objects:  42% (420/1000), 12.34 MiB | 3.10 MiB/s"
      )
    ).toEqual({
      phase: "receiving",
      percent: 42,
      completedObjects: 420,
      totalObjects: 1000,
      bytesReceived: "12.34 MiB",
      transferRate: "3.10 MiB/s"
    });
  });

  it("reassembles chunked carriage-return progress", () => {
    const updates: CloneProgress[] = [];
    const parse = createCloneProgressParser((progress) =>
      updates.push(progress)
    );
    parse("remote: Counting objects: 50% (5/");
    parse("10)\rReceiving objects: 100% (10/10), 2.00 KiB | 2.00 MiB/s\r");
    expect(updates).toEqual([
      {
        phase: "counting",
        percent: 50,
        completedObjects: 5,
        totalObjects: 10
      },
      {
        phase: "receiving",
        percent: 100,
        completedObjects: 10,
        totalObjects: 10,
        bytesReceived: "2.00 KiB",
        transferRate: "2.00 MiB/s"
      }
    ]);
  });

  it("removes progress records from clone failures", () => {
    expect(
      sanitizeCloneStderr(
        "Cloning into 'repo'...\n" +
          "remote: Enumerating objects: 10, done.\n" +
          "remote: Counting objects: 50% (5/10)\r" +
          "Receiving objects: 90% (9/10), 1.00 MiB | 2.00 MiB/s\r" +
          "remote: Repository not found.\n" +
          "fatal: Could not read from remote repository.\n"
      )
    ).toBe(
      "remote: Repository not found.\nfatal: Could not read from remote repository."
    );
  });
});

describe("clone destinations", () => {
  it("detects nested prefix folders at every depth and promotes an MRU", async () => {
    const root = temporaryRoot();
    const repoPath = join(root, "search", "services", "existing");
    initRepo(repoPath);
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const indexed = await indexer.indexRepoAt(profile.id, repoPath);
    expect(indexed.ok).toBe(true);

    const initial = cloneDestinations(db, profile, indexer.listRepos(profile.id));
    expect(initial.map((destination) => destination.path)).toEqual(
      expect.arrayContaining([
        root,
        join(root, "search"),
        join(root, "search", "services")
      ])
    );

    db.prepare(
      `INSERT INTO clone_destinations (profile_id, path, last_used_at)
       VALUES (?, ?, ?)`
    ).run(profile.id, join(root, "search", "services"), "2026-08-04 12:00:00");
    const withRecent = cloneDestinations(
      db,
      profile,
      indexer.listRepos(profile.id)
    );
    expect(withRecent[0]).toMatchObject({
      path: join(root, "search", "services"),
      relativePath: join("search", "services"),
      lastUsedAt: "2026-08-04 12:00:00"
    });

    const missingRecent = join(root, "removed");
    db.prepare(
      `INSERT INTO clone_destinations (profile_id, path, last_used_at)
       VALUES (?, ?, ?)`
    ).run(profile.id, missingRecent, "2026-08-05 12:00:00");
    const priority = cloneDestinations(db, profile, []);
    expect(priority.map((destination) => destination.path)).toEqual([
      join(root, "search", "services"),
      root
    ]);
    expect(priority).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: join(root, "search") })
      ])
    );
  });
});

describe("CloneService", () => {
  it("opens on stored identities alone — no forge call, no git subprocess", async () => {
    const root = temporaryRoot();
    const existingPath = join(root, "services", "existing");
    initRepo(existingPath);

    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      org: "pwrdrvr",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const indexed = await indexer.indexRepoAt(profile.id, existingPath);
    expect(indexed.ok).toBe(true);
    if (!indexed.ok) return;
    // The identity the background refresh writes at launch. `huntharo` is
    // reached only through the fork parent, which is how the remote scan this
    // replaced saw it — through the same checkout's `upstream`.
    storeIdentity(db, indexed.value.id, {
      owner: "pwrdrvr",
      name: "existing",
      parent: "huntharo/existing"
    });

    const gh = vi.fn(fakeGh());
    const gitCalls: string[][] = [];
    const service = new CloneService(
      db,
      countingGit(gitCalls),
      indexer,
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    const result = await service.catalog(profile.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.owners.map((owner) => owner.login).sort()).toEqual([
      "huntharo",
      "pwrdrvr"
    ]);
    // The point of the whole change: opening a dialog asks the forge nothing
    // and spawns no git. The version this replaced ran `git remote -v` in
    // every indexed repository and then `gh repo list` once per owner.
    expect(gh).not.toHaveBeenCalled();
    expect(gitCalls).toEqual([]);
  });

  it("searches once for every scoped owner, and marks local checkouts", async () => {
    const root = temporaryRoot();
    const existingPath = join(root, "services", "existing");
    initRepo(existingPath);

    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      org: "pwrdrvr",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const indexed = await indexer.indexRepoAt(profile.id, existingPath);
    expect(indexed.ok).toBe(true);
    if (!indexed.ok) return;
    storeIdentity(db, indexed.value.id, {
      owner: "pwrdrvr",
      name: "existing"
    });

    const calls: string[][] = [];
    const gh = vi.fn(
      fakeGh({
        onCall: (args) => calls.push(args),
        search: () => [
          {
            name: "existing",
            fullName: "pwrdrvr/existing",
            visibility: "public",
            url: "https://github.com/pwrdrvr/existing",
            updatedAt: "2026-08-01T12:00:00Z"
          }
        ]
      })
    );
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    const result = await service.searchSources(profile.id, "existing");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.repositories[0]?.localPaths).toEqual([realpathSync(existingPath)]);
    // One search, not one listing per owner. The profile org duplicates
    // `pwrdrvr`, which is deduped rather than passed twice.
    const searches = calls.filter(
      (args) => args[0] === "search" && args[1] === "repos"
    );
    expect(searches).toHaveLength(1);
    expect(searches[0]).toContain("existing");
    expect(
      searches[0]?.filter((arg) => arg.startsWith("--owner="))
    ).toEqual(["--owner=pwrdrvr"]);
  });

  it.each([1, 2, 4])("searches each enabled, signed-in instance once with %i enterprise hosts", async (count) => {
    const instances = Array.from({ length: count }, (_, i) => `code-${i}.example`);
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({ name: "Studio", email: "dev@example.org", roots: [] });
    const indexer = new RepoIndexer(db, systemGit);
    const scans = vi.spyOn(indexer, "listRepos");
    const calls: string[] = [];
    const provider = (hostname: string) => new GitHubRepoProvider(async (args, options) => {
      expect(args.slice(0, 2)).toEqual(["search", "repos"]);
      expect(args).toContain("--owner=paper");
      calls.push(options?.env?.["GH_HOST"] ?? "github.com");
      return JSON.stringify([{ fullName: "paper/kite", name: "kite", visibility: "private" }]);
    }, hostname);
    const registry = new ForgeRepoRegistry();
    registry.register(provider("github.com"), provider);
    const status = new ForgeStatusService({
      probes: [{ kind: "github", cli: "gh", installed: async () => true,
        loggedIn: async (host) => host !== "signed-out.example" }],
      hosts: () => [...instances, "disabled.example", "signed-out.example"].map((host) => ({
        kind: "github", host, enabled: host !== "disabled.example"
      }))
    });
    const service = new CloneService(db, systemGit, indexer, profiles, registry, status);
    const search = await service.searchSources(profile.id, "paper/kite", "all");
    expect(calls.sort()).toEqual(instances);
    expect(search.ok && search.value.repositories.map((row) => row.hostname).sort()).toEqual(instances);
    expect(scans).toHaveBeenCalledTimes(1);

    calls.length = 0;
    await service.searchSources(profile.id, "paper/ki", "github", instances[0]);
    expect(calls).toEqual([instances[0]]);
    db.close();
  });

  it("finds a readable exact slug when search omits it and another instance is offline", async () => {
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({ name: "Studio", email: "dev@example.org", roots: [] });
    const registry = new ForgeRepoRegistry();
    const build = (hostname: string) => new GitHubRepoProvider(async (args) => {
      if (hostname !== "archive.example") throw new Error("network unavailable");
      if (args[0] === "search") return "[]";
      expect(args).toContain("repos/paper/kite");
      return JSON.stringify({ full_name: "paper/kite", name: "kite", visibility: "private" });
    }, hostname);
    registry.register(build("github.com"), build);
    const statuses = new ForgeStatusService({
      probes: [{ kind: "github", cli: "gh", installed: async () => true, loggedIn: async () => true }],
      hosts: () => ["github.com", "archive.example"].map((host) => ({ kind: "github", host, enabled: true }))
    });
    const service = new CloneService(db, systemGit, new RepoIndexer(db, systemGit), profiles, registry, statuses);
    const result = await service.searchSources(profile.id, "paper/kite", "all");
    expect(result).toMatchObject({ ok: true, value: {
      repositories: [{ nameWithOwner: "paper/kite", hostname: "archive.example" }],
      // The instance that failed is named beside the other's row.
      skipped: [{ host: "github", hostname: "github.com", code: "search_failed" }]
    } });
    db.close();
  });

  it("does not attach an Enterprise checkout to the SaaS repo of the same slug", async () => {
    // `acme/api` on `ghe.acme.example` and `acme/api` on github.com are
    // different repositories that happen to share a slug. The local-checkout
    // index used to be keyed on the forge KIND, which merged them — the dialog
    // marked the github.com result "already cloned" and its tooltip named the
    // Enterprise checkout's path. Unreachable while a self-managed origin
    // classified as `other`; host enumeration is what makes it reachable.
    const root = temporaryRoot();
    const enterprisePath = join(root, "work", "api");
    initRepo(enterprisePath);

    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const indexed = await indexer.indexRepoAt(profile.id, enterprisePath);
    expect(indexed.ok).toBe(true);
    if (!indexed.ok) return;
    storeIdentity(db, indexed.value.id, {
      owner: "acme",
      name: "api",
      hostname: "ghe.acme.example"
    });

    const gh = vi.fn(
      fakeGh({
        search: () => [
          {
            name: "api",
            fullName: "acme/api",
            visibility: "public",
            url: "https://github.com/acme/api",
            updatedAt: "2026-08-01T12:00:00Z"
          }
        ]
      })
    );
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    const result = await service.searchSources(profile.id, "acme/api");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.repositories[0]?.hostname).toBe("github.com");
    expect(result.value.repositories[0]?.localPaths).toEqual([]);
  });

  it("reads the repo list once per search, not once per thing it needs", async () => {
    const root = temporaryRoot();
    const existingPath = join(root, "services", "existing");
    initRepo(existingPath);

    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const indexed = await indexer.indexRepoAt(profile.id, existingPath);
    expect(indexed.ok).toBe(true);
    if (!indexed.ok) return;
    storeIdentity(db, indexed.value.id, { owner: "pwrdrvr", name: "existing" });

    // `listRepos` is two queries plus an ownership pass over every worktree,
    // and a bare term needs the same state twice — for the owners to scope to
    // and for the checkouts to mark. Once, not twice, on every keystroke.
    const listRepos = vi.spyOn(indexer, "listRepos");
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(fakeGh()),
      fakeForgeStatus()
    );

    expect((await service.searchSources(profile.id, "existing")).ok).toBe(true);
    expect(listRepos).toHaveBeenCalledTimes(1);
  });

  it("scopes to the owner an owner/prefix names, and searches the rest", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const calls: string[][] = [];
    const gh = vi.fn(fakeGh({ onCall: (args) => calls.push(args) }));
    const service = new CloneService(
      db,
      systemGit,
      new RepoIndexer(db, systemGit),
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    // A half-typed slug is the case the exact check alone cannot serve: it
    // would 404. Scoping the search to the owner is what makes it useful.
    expect((await service.searchSources(profile.id, "pwrdrvr/micro")).ok).toBe(
      true
    );
    const searched = calls.find((args) => args[0] === "search");
    expect(searched).toContain("micro");
    expect(searched).toContain("--owner=pwrdrvr");
  });

  it("asks nothing when the box is empty", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const calls: string[][] = [];
    const gh = vi.fn(fakeGh({ onCall: (args) => calls.push(args) }));
    const service = new CloneService(
      db,
      systemGit,
      new RepoIndexer(db, systemGit),
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    expect(await service.searchSources(profile.id, "   ")).toEqual({
      ok: true,
      value: { repositories: [], skipped: [] }
    });
    expect(calls.some((args) => args[0] === "search")).toBe(false);
  });

  it("reports both forges, so a dialog can say which CLI is missing", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const service = new CloneService(
      db,
      systemGit,
      new RepoIndexer(db, systemGit),
      profiles,
      githubOnly(fakeGh()),
      fakeForgeStatus()
    );

    const result = await service.catalog(profile.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      result.value.forges.map(({ kind, cli, installed, loggedIn }) => ({
        kind,
        cli,
        installed,
        loggedIn
      }))
    ).toEqual([
      { kind: "github", cli: "gh", installed: true, loggedIn: true },
      { kind: "gitlab", cli: "glab", installed: false, loggedIn: false }
    ]);
    // The catalog's owners are whose repositories to offer — from local
    // remotes and the profile org. Fork targets are a different question and
    // have their own command (`repo:forkTargets`), so a profile with no repos
    // and no org lists nobody here.
    expect(result.value.owners).toEqual([]);
  });

  it("checks an exact owner/name that is outside the known owner catalogs", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const calls: string[][] = [];
    const gh = vi.fn(
      fakeGh({
        onCall: (args) => calls.push(args),
        view: (nameWithOwner) => ({
          full_name: nameWithOwner,
          name: "x-code-clone",
          description: "Exact lookup",
          visibility: "private",
          fork: true,
          parent: {
            full_name: "upstream/x-code-clone",
            html_url: "https://github.com/upstream/x-code-clone"
          },
          source: {
            full_name: "root/x-code-clone",
            html_url: "https://github.com/root/x-code-clone"
          },
          ssh_url: "git@github.com:huntharo/x-code-clone.git",
          html_url: "https://github.com/huntharo/x-code-clone",
          updated_at: "2026-08-04T12:00:00Z"
        })
      })
    );
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    const result = await service.checkSource(
      profile.id,
      "huntharo/x-code-clone"
    );

    // Visibility and fork lineage both come back from the one REST read —
    // `source` is the only GitHub response that carries the network root.
    expect(result).toMatchObject({
      ok: true,
      value: {
        nameWithOwner: "huntharo/x-code-clone",
        visibility: "private",
        host: "github",
        hostname: "github.com",
        parent: { nameWithOwner: "upstream/x-code-clone" },
        root: { nameWithOwner: "root/x-code-clone" }
      }
    });
    expect(calls).toContainEqual(["api", "repos/huntharo/x-code-clone"]);
  });

  it("does not record a root that merely repeats the parent", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const service = new CloneService(
      db,
      systemGit,
      new RepoIndexer(db, systemGit),
      profiles,
      githubOnly(
        fakeGh({
          view: (nameWithOwner) => ({
            full_name: nameWithOwner,
            name: "react",
            visibility: "public",
            fork: true,
            parent: { full_name: "facebook/react" },
            source: { full_name: "facebook/react" }
          })
        })
      ),
      fakeForgeStatus()
    );

    const result = await service.checkSource(profile.id, "huntharo/react");

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    // A fork of a source repo has parent === source. Recording `root` there
    // would make every ordinary fork look like it had an ambiguous upstream.
    expect(result.value.parent?.nameWithOwner).toBe("facebook/react");
    expect(result.value.root).toBeUndefined();
  });

  it("maps expired GitHub CLI authentication during lookup", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const gh = vi.fn(async (args: string[]) => {
      if (args[0] === "--version") return "gh version 2.92.0";
      if (args[0] === "api" && args[1] === "user") {
        return JSON.stringify({ login: "huntharo" });
      }
      if (args[0] === "api" && args[1] === "user/orgs") return "[]";
      const failure = new Error("HTTP 401: Bad credentials") as Error & {
        stderr?: string;
      };
      failure.stderr =
        "GH_TOKEN=github_pat_secretShouldNotLeak run gh auth login";
      throw failure;
    });
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    const result = await service.checkSource(profile.id, "huntharo/private");

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "remote",
        code: "forge_login_required",
        message:
          "GitHub authentication is required. Run gh auth login and verify your Git/SSH credentials, then try again."
      }
    });
    expect(JSON.stringify(result)).not.toContain("secretShouldNotLeak");
  });

  it("explains that a GitHub 404 can be a typo or missing private-repo access", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Work",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const service = new CloneService(
      db,
      systemGit,
      new RepoIndexer(db, systemGit),
      profiles,
      githubOnly(async (args: string[]) => {
        if (args[0] === "--version") return "gh version 2.92.0";
        if (args[0] === "api" && args[1] === "user") {
          return JSON.stringify({ login: "huntharo" });
        }
        if (args[0] === "api" && args[1] === "user/orgs") return "[]";
        throw new Error("gh: Not Found (HTTP 404)");
      }),
      fakeForgeStatus()
    );

    const result = await service.checkSource(
      profile.id,
      "acme/private-rpeo"
    );

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "remote",
        code: "repository_not_found",
        message:
          "GitHub has no acme/private-rpeo that your gh account can see. Check the spelling, or run gh auth status."
      }
    });
  });

  it("does not misreport a network failure as a missing repository", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const service = new CloneService(
      db,
      systemGit,
      new RepoIndexer(db, systemGit),
      profiles,
      githubOnly(async (args: string[]) => {
        if (args[0] === "--version") return "gh version 2.92.0";
        if (args[0] === "api" && args[1] === "user") {
          return JSON.stringify({ login: "huntharo" });
        }
        if (args[0] === "api" && args[1] === "user/orgs") return "[]";
        throw new Error("dial tcp: network is unreachable");
      }),
      fakeForgeStatus()
    );

    const result = await service.checkSource(profile.id, "acme/private-repo");

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "remote",
        code: "lookup_failed",
        message:
          "Couldn't look up acme/private-repo. dial tcp: network is unreachable"
      }
    });
  });

  it("surfaces authentication expiry from a search rather than an empty list", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      org: "pwrdrvr",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(async (args: string[]) => {
        if (args[0] === "--version") return "gh version 2.92.0";
        if (args[0] === "api" && args[1] === "user") {
          return JSON.stringify({ login: "huntharo" });
        }
        if (args[0] === "api" && args[1] === "user/orgs") return "[]";
        throw new Error("not logged into any GitHub hosts; run gh auth login");
      }),
      fakeForgeStatus()
    );

    const result = await service.searchSources(profile.id, "anything");

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "forge_login_required",
        message:
          "GitHub authentication is required. Run gh auth login and verify your Git/SSH credentials, then try again."
      }
    });
  });

  it("clones with SSH, indexes the checkout, and records the chosen prefix", async () => {
    const root = temporaryRoot();
    const services = join(root, "services");
    mkdirSync(services, { recursive: true });
    const source = join(root, "source");
    initRepo(source);

    const cloneCalls: string[][] = [];
    const cloneOptions: GitExecOptions[] = [];
    const cloneGit: GitExec = async (args, cwd, options) => {
      if (args[0] === "clone") {
        cloneCalls.push(args);
        if (options !== undefined) cloneOptions.push(options);
        const destination = args.at(-1);
        if (destination === undefined) throw new Error("missing destination");
        return systemGit(["clone", "--", source, destination], cwd, options);
      }
      return systemGit(args, cwd, options);
    };
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, cloneGit);
    const service = new CloneService(
      db,
      cloneGit,
      indexer,
      profiles,
      githubOnly(fakeGh()),
      fakeForgeStatus()
    );

    const result = await service.clone({
      profileId: profile.id,
      nameWithOwner: "pwrdrvr/new-service",
      protocol: "ssh",
      parentPath: services
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.path).toBe(join(services, "new-service"));
    expect(cloneCalls).toEqual([
      [
        "clone",
        "--progress",
        "--",
        "git@github.com:pwrdrvr/new-service.git",
        join(services, "new-service")
      ]
    ]);
    expect(cloneOptions[0]?.env).toEqual({ LC_ALL: "C", LANG: "C" });
    expect(
      db
        .prepare(
          "SELECT path FROM clone_destinations WHERE profile_id = ?"
        )
        .get(profile.id)
    ).toEqual({ path: services });
  });

  it("only the transfer that claimed a destination can clean it up", async () => {
    const parentPath = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({ name: "Local", email: "test@example.com", roots: [parentPath] });
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let transfers = 0;
    const git: GitExec = async () => {
      transfers++;
      if (transfers === 1) {
        enter();
        await released;
      }
      return ok({ stdout: "", stderr: "fixture transfer failure", exitCode: 1 });
    };
    const service = new CloneService(db, git, new RepoIndexer(db, git), profiles, githubOnly(fakeGh()), fakeForgeStatus());
    const request = { profileId: profile.id, parentPath, nameWithOwner: "team/widget", protocol: "https" as const };
    const first = service.clone(request);
    try {
      await entered;
      expect(await service.clone(request)).toMatchObject({ ok: false, error: { code: "destination_exists" } });
      expect(transfers).toBe(1);
    } finally {
      release();
      await first;
      db.close();
    }
    expect(existsSync(join(parentPath, "widget"))).toBe(false);
  });

  it("removes a partial destination after a failed clone", async () => {
    const root = temporaryRoot();
    const sources = temporaryRoot();
    const source = join(sources, "partial-source");
    initRepo(source);
    const destination = join(root, "partial-source");
    const failingGit: GitExec = async (args, cwd, options) => {
      if (args[0] !== "clone") return systemGit(args, cwd, options);
      mkdirSync(destination, { recursive: true });
      writeFileSync(join(destination, "partial.pack"), "incomplete\n");
      return ok({
        stdout: "",
        stderr: "fatal: fixture transfer failed",
        exitCode: 128
      });
    };
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Local",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, failingGit);
    const service = new CloneService(
      db,
      failingGit,
      indexer,
      profiles,
      githubOnly(fakeGh()),
      fakeForgeStatus()
    );

    const result = await service.clone({
      profileId: profile.id,
      nameWithOwner: source,
      sourcePath: source,
      protocol: "ssh",
      parentPath: root
    });

    expect(result).toMatchObject({ ok: false, error: { code: "exit_128" } });
    expect(existsSync(destination)).toBe(false);
    db.close();
  });

  it("validates and clones a local repository whose HEAD is unborn", async () => {
    const root = temporaryRoot();
    const sources = temporaryRoot();
    const source = join(sources, "test-repo");
    mkdirSync(source);
    git(source, "init", "-b", "main");

    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Local",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(fakeGh()),
      fakeForgeStatus()
    );

    const checked = await service.checkLocalSource(profile.id, source);
    expect(checked).toMatchObject({
      ok: true,
      value: {
        name: "test-repo",
        nameWithOwner: realpathSync(source),
        host: "other",
        localPath: realpathSync(source)
      }
    });

    const result = await service.clone({
      profileId: profile.id,
      nameWithOwner: realpathSync(source),
      sourcePath: realpathSync(source),
      protocol: "ssh",
      parentPath: root
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        name: "test-repo",
        path: join(root, "test-repo"),
        worktrees: [{ branch: "main" }]
      }
    });
    db.close();
  });

  it("uses GitHub CLI when that clone method is selected", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexedRepo = {
      id: "checked-repo",
      name: "x-code-clone",
      path: join(root, "x-code-clone"),
      profileId: profile.id,
      pinned: false,
      worktrees: []
    };
    const indexer = {
      listRepos: vi.fn(() => []),
      indexRepoAt: vi.fn(async () => ok(indexedRepo))
    } as unknown as RepoIndexer;
    const gh = vi.fn(fakeGh());
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    const result = await service.clone({
      profileId: profile.id,
      nameWithOwner: "huntharo/x-code-clone",
      protocol: "cli",
      parentPath: root
    });

    expect(result).toEqual(ok(indexedRepo));
    expect(gh).toHaveBeenCalledWith(
      [
        "repo",
        "clone",
        "huntharo/x-code-clone",
        join(root, "x-code-clone"),
        "--",
        "--progress"
      ],
      {
        timeoutMs: 10 * 60_000,
        onStderr: expect.any(Function),
        env: { LC_ALL: "C", LANG: "C" }
      }
    );
  });

  describe("cloning a fork keeps its original as upstream", () => {
    /** `riverbend/sparkline` forks `lumen-co/sparkline`, which forks
     *  `octo-labs/sparkline`. Only the view of the fork carries lineage. */
    const forkView = (nameWithOwner: string): unknown =>
      nameWithOwner === "riverbend/sparkline"
        ? {
            full_name: "riverbend/sparkline",
            name: "sparkline",
            visibility: "public",
            parent: { full_name: "lumen-co/sparkline" },
            source: { full_name: "octo-labs/sparkline" }
          }
        : undefined;

    /** A real clone from a local source, then `origin` re-pointed at the URL
     *  the requested protocol would have written — the remote the service
     *  copies its upstream's shape from. */
    function setup(failRemoteAdd = false): {
      root: string;
      git: GitExec;
      calls: string[][];
      service: (gh?: (args: string[]) => Promise<string>) => CloneService;
      profileId: string;
    } {
      const root = temporaryRoot();
      const source = join(root, "source");
      initRepo(source);
      const calls: string[][] = [];
      const cloneGit: GitExec = async (args, cwd, options) => {
        calls.push([...args]);
        if (failRemoteAdd && args[0] === "remote" && args[1] === "add") {
          return ok({ stdout: "", stderr: "error: could not lock config file .git/config", exitCode: 255 });
        }
        if (args[0] === "clone") {
          const destination = args.at(-1)!;
          const url = args.at(-2)!;
          const cloned = await systemGit(["clone", "--", source, destination], cwd, options);
          git(destination, "remote", "set-url", "origin", url);
          return cloned;
        }
        return systemGit(args, cwd, options);
      };
      const db = openDatabase(":memory:");
      const profiles = new ProfileService(db);
      const profile = profiles.create({
        name: "Personal",
        email: "test@pwrgit.com",
        roots: [root]
      });
      const indexer = new RepoIndexer(db, cloneGit);
      return {
        root,
        git: cloneGit,
        calls,
        profileId: profile.id,
        service: (gh = fakeGh({ view: forkView })) =>
          new CloneService(db, cloneGit, indexer, profiles, githubOnly(gh), fakeForgeStatus())
      };
    }

    function remoteUrl(path: string, name: string): string {
      return execFileSync("git", ["remote", "get-url", name], {
        cwd: path,
        encoding: "utf8"
      }).trim();
    }

    it("adds the chosen original after the transfer, in origin's protocol", async () => {
      const { root, service, profileId } = setup();
      const phases: CloneProgress["phase"][] = [];

      const result = await service().clone(
        {
          profileId,
          nameWithOwner: "riverbend/sparkline",
          protocol: "ssh",
          parentPath: root,
          upstream: "octo-labs/sparkline"
        },
        (progress) => phases.push(progress.phase)
      );

      expect(result.ok).toBe(true);
      const checkout = join(root, "sparkline");
      expect(remoteUrl(checkout, "upstream")).toBe("git@github.com:octo-labs/sparkline.git");
      // After the transfer, before the index — so the sidebar's first read of
      // the new repository already sees both remotes.
      expect(phases.indexOf("adding_upstream")).toBeGreaterThan(-1);
      expect(phases.indexOf("adding_upstream")).toBeLessThan(phases.indexOf("indexing"));
    });

    it("keeps and indexes the checkout when only the remote fails, and says so", async () => {
      const { root, service, profileId } = setup(true);

      const result = await service().clone({
        profileId,
        nameWithOwner: "riverbend/sparkline",
        protocol: "ssh",
        parentPath: root,
        upstream: "octo-labs/sparkline"
      });

      // A success: the handler announces it, refreshes identity, and the
      // dialog can show the checkout instead of retrying into its folder.
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.path).toBe(join(root, "sparkline"));
      expect(result.value.upstreamFailure).toMatch(
        /^Cloned to .*sparkline, but couldn't add octo-labs\/sparkline as a remote: .*could not lock config file.*\. Add it from Refs → Remotes\.$/
      );
    });

    it("refuses a repository the source was not forked from, before transferring anything", async () => {
      const { root, service, profileId, calls } = setup();

      const result = await service().clone({
        profileId,
        nameWithOwner: "riverbend/sparkline",
        protocol: "ssh",
        parentPath: root,
        upstream: "mallory/sparkline"
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain("mallory/sparkline is not one of");
      expect(calls.filter((args) => args[0] === "clone")).toEqual([]);
      expect(existsSync(join(root, "sparkline"))).toBe(false);
    });

    it("keeps the upstream gh repo clone added instead of adding a second", async () => {
      const { root, service, profileId } = setup();
      const source = join(root, "source");
      const base = fakeGh({ view: forkView });
      // What `gh repo clone` does for a fork: HTTPS origin, and the parent
      // as `upstream`.
      const gh = async (args: string[]): Promise<string> => {
        if (args[0] === "repo" && args[1] === "clone") {
          const destination = args[3]!;
          execFileSync("git", ["clone", "--", source, destination], { stdio: "ignore" });
          git(destination, "remote", "set-url", "origin", "https://github.com/riverbend/sparkline.git");
          git(destination, "remote", "add", "upstream", "https://github.com/lumen-co/sparkline.git");
          return "";
        }
        return base(args);
      };

      const result = await service(gh).clone({
        profileId,
        nameWithOwner: "riverbend/sparkline",
        protocol: "cli",
        parentPath: root,
        upstream: "lumen-co/sparkline"
      });

      expect(result.ok).toBe(true);
      const checkout = join(root, "sparkline");
      expect(
        execFileSync("git", ["remote"], { cwd: checkout, encoding: "utf8" }).trim().split("\n")
      ).toEqual(["origin", "upstream"]);
      expect(remoteUrl(checkout, "upstream")).toBe("https://github.com/lumen-co/sparkline.git");
    });
  });

  it("points a CLI clone at the remote's own instance, not the SaaS one", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const indexedRepo = {
      id: "self-managed-repo",
      name: "app",
      path: join(root, "app"),
      profileId: profile.id,
      pinned: false,
      worktrees: []
    };
    const indexer = {
      listRepos: vi.fn(() => []),
      indexRepoAt: vi.fn(async () => ok(indexedRepo))
    } as unknown as RepoIndexer;
    // Registered with a factory, as index.ts does — without one the registry
    // cannot reach a self-managed host at all.
    // Params spelled out: an inferred zero-arg spy makes `calls[0][1]` a
    // type error and the env assertion unwritable.
    const glab = vi.fn(async (_args: string[], _options?: unknown) => "");
    const registry = new ForgeRepoRegistry();
    registry.register(new GitHubRepoProvider(fakeGh()));
    registry.register(
      new GitLabRepoProvider(glab),
      (hostname) => new GitLabRepoProvider(glab, hostname)
    );
    // Signed in to the self-managed instance and NOT to gitlab.com — the
    // machine the whole per-host gate exists for. `runClone` asks
    // `forgeBlockAt` about the instance it resolved, so the shared
    // `fakeForgeStatus` (glab not installed) would refuse before spawning and
    // the assertion below would pass for the wrong reason.
    const forgeStatus = new ForgeStatusService({
      probes: [
        {
          kind: "github",
          cli: "gh",
          installed: async () => true,
          loggedIn: async () => true
        },
        {
          kind: "gitlab",
          cli: "glab",
          installed: async () => true,
          loggedIn: async (host) => host === "gitlab.corp.example"
        }
      ],
      hosts: () => [
        { kind: "gitlab", host: "gitlab.corp.example", enabled: true },
        { kind: "gitlab", host: "gitlab.com", enabled: true }
      ]
    });
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      registry,
      forgeStatus
    );

    await service.clone({
      profileId: profile.id,
      nameWithOwner: "group/app",
      protocol: "cli",
      parentPath: root,
      host: "gitlab",
      hostname: "gitlab.corp.example"
    });

    // Picking the provider by kind alone cloned a same-named STRANGER's
    // project from gitlab.com. `glab repo clone` takes no --hostname, so
    // GITLAB_HOST is what proves the instance was carried through.
    expect(glab).toHaveBeenCalledTimes(1);
    expect(glab.mock.calls[0]?.[1]).toMatchObject({
      env: expect.objectContaining({ GITLAB_HOST: "gitlab.corp.example" })
    });
    db.close();
  });

  it("returns direct clone failures without progress records", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const gitExec = vi.fn<GitExec>(async () =>
      ok({
        stdout: "",
        stderr:
          "Cloning into 'missing'...\n" +
          "Receiving objects: 50% (5/10), 1.00 MiB | 2.00 MiB/s\r" +
          "remote: Repository not found.\n" +
          "fatal: Could not read from remote repository.\n",
        exitCode: 128
      })
    );
    const indexer = {
      listRepos: vi.fn(() => []),
      indexRepoAt: vi.fn()
    } as unknown as RepoIndexer;
    const service = new CloneService(
      db,
      gitExec,
      indexer,
      profiles,
      githubOnly(fakeGh()),
      fakeForgeStatus()
    );

    const result = await service.clone({
      profileId: profile.id,
      nameWithOwner: "huntharo/missing",
      protocol: "ssh",
      parentPath: root
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "exit_128",
        message:
          "remote: Repository not found.\nfatal: Could not read from remote repository."
      }
    });
    expect(gitExec).toHaveBeenCalledWith(
      expect.any(Array),
      root,
      expect.objectContaining({ env: { LC_ALL: "C", LANG: "C" } })
    );
    expect(indexer.indexRepoAt).not.toHaveBeenCalled();
  });

  it("maps GitHub CLI clone authentication without leaking credentials", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const secret = "gho_secretShouldNotLeak";
    const gh = vi.fn(async () => {
      const failure = new Error("clone failed") as Error & { stderr?: string };
      failure.stderr = `fatal: could not read Username for 'https://github.com': terminal prompts disabled ${secret}`;
      throw failure;
    });
    const indexer = {
      listRepos: vi.fn(() => []),
      indexRepoAt: vi.fn()
    } as unknown as RepoIndexer;
    const service = new CloneService(
      db,
      systemGit,
      indexer,
      profiles,
      githubOnly(gh),
      fakeForgeStatus()
    );

    const result = await service.clone({
      profileId: profile.id,
      nameWithOwner: "huntharo/private",
      protocol: "cli",
      parentPath: root
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "remote",
        code: "forge_login_required",
        message:
          "GitHub authentication is required. Run gh auth login and verify your Git/SSH credentials, then try again."
      }
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(indexer.indexRepoAt).not.toHaveBeenCalled();
  });

  it("rejects destinations outside registered roots before running git", async () => {
    const root = temporaryRoot();
    const outside = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "PwrDrvr",
      email: "test@pwrgit.com",
      roots: [root]
    });
    const gitExec = vi.fn<GitExec>(systemGit);
    const indexer = new RepoIndexer(db, gitExec);
    const service = new CloneService(
      db,
      gitExec,
      indexer,
      profiles,
      githubOnly(fakeGh()),
      fakeForgeStatus()
    );

    const result = await service.clone({
      profileId: profile.id,
      nameWithOwner: "pwrdrvr/nope",
      protocol: "https",
      parentPath: outside
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "destination_outside_roots" }
    });
    expect(gitExec).not.toHaveBeenCalled();
  });
});

// design/Clone Results You Can Tell Apart - UX Review.dc.html, turn 5.
describe("search rows carry where you have forked them", () => {
  const rows = [
    { name: "Telegram-iOS", fullName: "TelegramMessenger/Telegram-iOS", visibility: "public", url: "https://github.com/TelegramMessenger/Telegram-iOS" },
    { name: "telegram-ios", fullName: "dracula/telegram-ios", visibility: "public", url: "https://github.com/dracula/telegram-ios" }
  ];

  function service(graphql: (args: string[]) => Promise<string>) {
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({ name: "P", email: "p@example.com", roots: [temporaryRoot()] });
    const base = fakeGh({ search: () => rows });
    const gh = vi.fn(async (args: string[]) =>
      args[0] === "api" && args[1] === "graphql" ? graphql(args) : base(args)
    );
    return {
      gh,
      profile,
      clones: new CloneService(db, systemGit, new RepoIndexer(db, systemGit), profiles, githubOnly(gh), fakeForgeStatus())
    };
  }

  it("answers the rows and their forks together, in one forge request", async () => {
    const { gh, profile, clones } = service(async () => JSON.stringify({
      data: {
        r0: { forks: { nodes: [{ nameWithOwner: "octodev/Telegram-iOS" }] } },
        r1: { forks: { nodes: [] } }
      }
    }));
    const result = await clones.searchSources(profile.id, "telegram-ios", "github", undefined, { viewerForks: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.repositories.map((row) => row.viewerForks)).toEqual([
      [{ nameWithOwner: "octodev/Telegram-iOS", url: "https://github.com/octodev/Telegram-iOS" }],
      []
    ]);
    const graphqlCalls = () => gh.mock.calls.filter(([args]) => args[1] === "graphql");
    expect(graphqlCalls()).toHaveLength(1);
    // Retyping the same query asks the forge for rows, not forks again.
    await clones.searchSources(profile.id, "telegram-ios", "github", undefined, { viewerForks: true });
    expect(graphqlCalls()).toHaveLength(1);
    // A new fork is a reason to ask again.
    clones.invalidateViewerForks();
    await clones.searchSources(profile.id, "telegram-ios", "github", undefined, { viewerForks: true });
    expect(graphqlCalls()).toHaveLength(2);
  });

  it("returns the rows, unmarked, when the forks lookup fails", async () => {
    const { profile, clones } = service(async () => {
      throw Object.assign(new Error("HTTP 502"), { stdout: "" });
    });
    const result = await clones.searchSources(profile.id, "telegram-ios", "github", undefined, { viewerForks: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.repositories).toHaveLength(2);
    for (const row of result.value.repositories) expect(row).not.toHaveProperty("viewerForks");
  });

  // Fork… searches the same way and draws no fork chips: its rows must not
  // wait up to the lookup's budget for an answer nobody shows.
  it("searches without asking about forks unless the caller draws them", async () => {
    const { gh, profile, clones } = service(async () => JSON.stringify({ data: { r0: { forks: { nodes: [] } } } }));
    const result = await clones.searchSources(profile.id, "telegram-ios");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.repositories).toHaveLength(2);
    for (const row of result.value.repositories) expect(row).not.toHaveProperty("viewerForks");
    expect(gh.mock.calls.filter(([args]) => args[1] === "graphql")).toHaveLength(0);
  });

  // The lineage lookup gates the Clone button, and a clone's upstream check
  // runs mid-clone: neither reads the forks, so neither may wait on them.
  it("asks about forks only when the caller will draw them", async () => {
    const { gh, profile, clones } = service(async () => JSON.stringify({ data: { r0: { forks: { nodes: [] } } } }));
    const result = await clones.checkSource(profile.id, "TelegramMessenger/Telegram-iOS");
    expect(result.ok).toBe(true);
    expect(result.ok && result.value).not.toHaveProperty("viewerForks");
    expect(gh.mock.calls.filter(([args]) => args[1] === "graphql")).toHaveLength(0);
  });

  it("marks the exact-name check's row too", async () => {
    const { profile, clones } = service(async () => JSON.stringify({
      data: { r0: { forks: { nodes: [{ nameWithOwner: "acme/Telegram-iOS" }] } } }
    }));
    const result = await clones.checkSource(profile.id, "TelegramMessenger/Telegram-iOS", "github", undefined, {
      viewerForks: true
    });
    expect(result.ok && result.value.viewerForks).toEqual([
      { nameWithOwner: "acme/Telegram-iOS", url: "https://github.com/acme/Telegram-iOS" }
    ]);
  });
});

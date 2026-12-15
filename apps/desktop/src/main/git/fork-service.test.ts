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
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CloneRepository } from "@pwrgit/shared";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { ForgeRepoRegistry } from "../forge/repo-provider";
import { GitHubRepoProvider } from "../forge/github/repo-provider";
import { GitLabRepoProvider } from "../forge/gitlab/repo-provider";
import { CloneService } from "./clone-service";
import {
  ForkService,
  isForkOf,
  upstreamChoicesFor,
  UPSTREAM_REMOTE
} from "./fork-service";
import type { GitExec } from "./dugite";
import { RepoIndexer } from "./repo-indexer";
import { ForgeStatusService } from "../forge/status";
import { createSystemGit } from "./test-support/system-git";

const systemGit: GitExec = createSystemGit();

/** Forge availability with no subprocesses. Without this the services fall
 *  back to the real probes and the suite starts depending on whether the
 *  machine running it has `gh`/`glab` installed and signed in — which is
 *  exactly how these passed locally and failed on CI. */
function fakeForgeStatus(gitlabUsable = false): ForgeStatusService {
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
        installed: async () => gitlabUsable,
        loggedIn: async () => gitlabUsable
      }
    ]
  });
}

const created: string[] = [];
function temporaryRoot(): string {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-fork-")));
  created.push(path);
  return path;
}
afterEach(() => {
  while (created.length > 0) {
    rmSync(created.pop()!, { recursive: true, force: true });
  }
});

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: path, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "t@pwrgit.com"], {
    cwd: path,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "T"], {
    cwd: path,
    stdio: "ignore"
  });
  writeFileSync(join(path, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: path, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: path, stdio: "ignore" });
}

const repo = (over: Partial<CloneRepository> = {}): CloneRepository => ({
  name: "react",
  owner: "facebook",
  nameWithOwner: "facebook/react",
  visibility: "public",
  host: "github",
  hostname: "github.com",
  sshUrl: "git@github.com:facebook/react.git",
  httpsUrl: "https://github.com/facebook/react.git",
  localPaths: [],
  ...over
});

describe("upstreamChoicesFor", () => {
  it("offers only the source when it is not a fork", () => {
    // One choice is not a question; the dialog must not ask one.
    expect(upstreamChoicesFor(repo())).toEqual([
      {
        nameWithOwner: "facebook/react",
        url: "https://github.com/facebook/react"
      }
    ]);
  });

  it("puts the network root first when the source is a fork of a fork", () => {
    const choices = upstreamChoicesFor(
      repo({
        nameWithOwner: "someone/react",
        owner: "someone",
        parent: { nameWithOwner: "gaearon/react", url: "" },
        root: { nameWithOwner: "facebook/react", url: "" }
      })
    );
    expect(choices.map((choice) => choice.nameWithOwner)).toEqual([
      "facebook/react",
      "gaearon/react",
      "someone/react"
    ]);
  });

  it("deduplicates when the parent is the root", () => {
    const choices = upstreamChoicesFor(
      repo({
        nameWithOwner: "gaearon/react",
        owner: "gaearon",
        parent: { nameWithOwner: "facebook/react", url: "" }
      })
    );
    expect(choices.map((choice) => choice.nameWithOwner)).toEqual([
      "facebook/react",
      "gaearon/react"
    ]);
  });
});

describe("isForkOf", () => {
  const source = repo();

  it("recognizes a direct fork", () => {
    expect(
      isForkOf(
        repo({
          nameWithOwner: "huntharo/react",
          parent: { nameWithOwner: "facebook/react", url: "" }
        }),
        source
      )
    ).toBe(true);
  });

  it("recognizes a fork that shares the source's root", () => {
    // Forking a fork puts the new repo under the picked repo but leaves the
    // root pointing at the original.
    expect(
      isForkOf(
        repo({
          nameWithOwner: "huntharo/react",
          parent: { nameWithOwner: "gaearon/react", url: "" },
          root: { nameWithOwner: "facebook/react", url: "" }
        }),
        repo({
          nameWithOwner: "gaearon/react",
          parent: { nameWithOwner: "facebook/react", url: "" }
        })
      )
    ).toBe(true);
  });

  it("does not mistake an unrelated namesake for your fork", () => {
    // This is the one that matters: offering "clone your fork" for a
    // stranger's same-named repo would check out the wrong code.
    expect(isForkOf(repo({ nameWithOwner: "huntharo/react" }), source)).toBe(
      false
    );
  });
});

/** A `gh` stand-in covering the calls the fork path makes. */
function fakeGh(
  repos: Record<string, unknown>,
  onCall?: (args: string[]) => void
) {
  return async (args: string[]) => {
    onCall?.(args);
    if (args[0] === "--version") return "gh version 2.92.0";
    if (args.join(" ") === "api user") return '{"login":"huntharo"}';
    if (args[1] === "user/orgs") return '[{"login":"pwr-family"}]';
    if (args[1]?.startsWith("repos/")) {
      const slug = args[1].slice("repos/".length);
      const found = repos[slug];
      if (found === undefined) throw new Error(`404 Not Found: ${slug}`);
      return JSON.stringify(found);
    }
    return "";
  };
}

/** The whole service graph one spec needs. `registry` and `status` are
 *  parameters rather than a second copy of this function: the Enterprise specs
 *  below need their own spying registry and a usable-GitLab status, and two
 *  builders drifted the moment a constructor gained an argument. */
function services(
  registry?: ForgeRepoRegistry,
  status: ForgeStatusService = fakeForgeStatus()
): {
  root: string;
  forks: ForkService;
  profileId: string;
  parentPath: string;
  gh: ReturnType<typeof vi.fn>;
} {
  const root = temporaryRoot();
  const parentPath = join(root, "forks");
  mkdirSync(parentPath, { recursive: true });
  const db = openDatabase(":memory:");
  const profiles = new ProfileService(db);
  const profile = profiles.create({
    name: "Personal",
    email: "t@pwrgit.com",
    roots: [root]
  });
  const indexer = new RepoIndexer(db, systemGit);
  const gh = vi.fn(
    fakeGh({
      "facebook/react": {
        full_name: "facebook/react",
        name: "react",
        visibility: "public"
      },
      // The fork `provider.fork()` reads back after creating it.
      "huntharo/react": {
        full_name: "huntharo/react",
        name: "react",
        visibility: "public",
        fork: true,
        parent: { full_name: "facebook/react" }
      }
    })
  );
  const forges = registry ?? new ForgeRepoRegistry();
  if (registry === undefined) forges.register(new GitHubRepoProvider(gh));
  const clones = new CloneService(db, systemGit, indexer, profiles, forges, status);
  return {
    root,
    parentPath,
    profileId: profile.id,
    gh,
    forks: new ForkService(systemGit, indexer, profiles, forges, clones, status)
  };
}

describe("ForkService.preflight", () => {
  it("answers the target and upstream before anything is created", async () => {
    const { forks, profileId } = services();
    const result = await forks.preflight({
      profileId,
      source: "facebook/react",
      host: "github"
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        target: { owner: "huntharo", nameWithOwner: "huntharo/react" },
        upstreamChoices: [{ nameWithOwner: "facebook/react" }]
      }
    });
  });

  it("blocks forking a repository into the account that owns it", async () => {
    const { forks, profileId } = services();
    const result = await forks.preflight({
      profileId,
      source: "facebook/react",
      host: "github",
      targetOwner: "facebook"
    });
    expect(result).toMatchObject({
      ok: true,
      value: { blocked: { code: "self_owned" } }
    });
  });

  it("reports a missing CLI as blocked, not as a lookup failure", async () => {
    const { forks, profileId } = services();
    const result = await forks.preflight({
      profileId,
      source: "acme/api",
      host: "gitlab"
    });
    expect(result).toMatchObject({
      ok: true,
      value: { blocked: { code: "unsupported_host" } }
    });
  });

  it("recognizes an existing fork of the source", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "t@pwrgit.com",
      roots: [root]
    });
    const registry = new ForgeRepoRegistry();
    registry.register(
      new GitHubRepoProvider(
        fakeGh({
          "facebook/react": { full_name: "facebook/react", visibility: "public" },
          "huntharo/react": {
            full_name: "huntharo/react",
            visibility: "public",
            fork: true,
            parent: { full_name: "facebook/react" }
          }
        })
      )
    );
    const indexer = new RepoIndexer(db, systemGit);
    const forks = new ForkService(
      systemGit,
      indexer,
      profiles,
      registry,
      new CloneService(db, systemGit, indexer, profiles, registry, fakeForgeStatus()),
      fakeForgeStatus()
    );

    const result = await forks.preflight({
      profileId: profile.id,
      source: "facebook/react",
      host: "github"
    });

    expect(result).toMatchObject({
      ok: true,
      value: { existing: { nameWithOwner: "huntharo/react" } }
    });
  });

  it("does not claim a prefix-sharing checkout as the fork's location", async () => {
    const root = temporaryRoot();
    // `huntharo/react` is a substring of `huntharo/react-native`; matching the
    // remote URL by substring would point "Reveal checkout" at this repo.
    const decoy = join(root, "react-native");
    initRepo(decoy);
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:huntharo/react-native.git"],
      { cwd: decoy, stdio: "ignore" }
    );
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "t@pwrgit.com",
      roots: [root]
    });
    const indexer = new RepoIndexer(db, systemGit);
    await indexer.indexRepoAt(profile.id, decoy);
    const registry = new ForgeRepoRegistry();
    registry.register(
      new GitHubRepoProvider(
        fakeGh({
          "facebook/react": { full_name: "facebook/react", visibility: "public" },
          "huntharo/react": {
            full_name: "huntharo/react",
            visibility: "public",
            fork: true,
            parent: { full_name: "facebook/react" }
          }
        })
      )
    );
    const forks = new ForkService(
      systemGit,
      indexer,
      profiles,
      registry,
      new CloneService(db, systemGit, indexer, profiles, registry, fakeForgeStatus()),
      fakeForgeStatus()
    );

    const result = await forks.preflight({
      profileId: profile.id,
      source: "facebook/react",
      host: "github"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.existing?.nameWithOwner).toBe("huntharo/react");
    expect(result.value.existing?.localPaths).toEqual([]);
  });

  it("checks the fork name the user actually typed", async () => {
    const probed: string[] = [];
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "t@pwrgit.com",
      roots: [root]
    });
    const registry = new ForgeRepoRegistry();
    registry.register(
      new GitHubRepoProvider(
        fakeGh(
          {
            "facebook/react": {
              full_name: "facebook/react",
              name: "react",
              visibility: "public"
            },
            // The user's pre-existing fork, under the DEFAULT name.
            "huntharo/react": {
              full_name: "huntharo/react",
              visibility: "public",
              fork: true,
              parent: { full_name: "facebook/react" }
            }
          },
          (args) => {
            if (args[1]?.startsWith("repos/")) {
              probed.push(args[1].slice("repos/".length));
            }
          }
        )
      )
    );
    const indexer = new RepoIndexer(db, systemGit);
    const forks = new ForkService(
      systemGit,
      indexer,
      profiles,
      registry,
      new CloneService(db, systemGit, indexer, profiles, registry, fakeForgeStatus()),
      fakeForgeStatus()
    );

    const result = await forks.preflight({
      profileId: profile.id,
      source: "facebook/react",
      host: "github",
      targetName: "react-fork"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.target.nameWithOwner).toBe("huntharo/react-fork");
    // The existing `huntharo/react` is NOT this fork: reporting it would make
    // the dialog offer to reveal/clone a repository the user did not ask for.
    expect(result.value.existing).toBeUndefined();
    expect(probed).toContain("huntharo/react-fork");
    expect(probed).not.toContain("huntharo/react");
  });

  it("refuses a name taken by an unrelated repository", async () => {
    const root = temporaryRoot();
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "t@pwrgit.com",
      roots: [root]
    });
    const registry = new ForgeRepoRegistry();
    registry.register(
      new GitHubRepoProvider(
        fakeGh({
          "facebook/react": { full_name: "facebook/react", visibility: "public" },
          // Same name, not a fork of it — cloning this would be wrong code.
          "huntharo/react": { full_name: "huntharo/react", visibility: "public" }
        })
      )
    );
    const indexer = new RepoIndexer(db, systemGit);
    const forks = new ForkService(
      systemGit,
      indexer,
      profiles,
      registry,
      new CloneService(db, systemGit, indexer, profiles, registry, fakeForgeStatus()),
      fakeForgeStatus()
    );

    const result = await forks.preflight({
      profileId: profile.id,
      source: "facebook/react",
      host: "github"
    });

    expect(result).toMatchObject({
      ok: true,
      value: { blocked: { code: "forking_disabled" } }
    });
    // Not offered as "your fork" — that would check out a stranger's code.
    expect(result.ok && result.value.existing).toBeUndefined();
  });
});

describe("ForkService.fork", () => {
  it("forks, clones, wires upstream, and indexes the checkout", async () => {
    const root = temporaryRoot();
    const parentPath = join(root, "forks");
    mkdirSync(parentPath, { recursive: true });
    const origin = join(root, "origin");
    initRepo(origin);

    // The clone is redirected at a real local repository so the whole path —
    // including `git remote add upstream` on the result — actually runs.
    const forkGit: GitExec = async (args, cwd, options) => {
      if (args[0] === "clone") {
        return systemGit(["clone", "--", origin, args.at(-1)!], cwd, options);
      }
      return systemGit(args, cwd, options);
    };

    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "t@pwrgit.com",
      roots: [root]
    });
    const registry = new ForgeRepoRegistry();
    registry.register(
      new GitHubRepoProvider(
        fakeGh({
          "facebook/react": { full_name: "facebook/react", visibility: "public" },
          "huntharo/react": {
            full_name: "huntharo/react",
            name: "react",
            visibility: "public",
            fork: true,
            parent: { full_name: "facebook/react" },
            ssh_url: "git@github.com:huntharo/react.git"
          }
        })
      )
    );
    const indexer = new RepoIndexer(db, forkGit);
    const forks = new ForkService(
      forkGit,
      indexer,
      profiles,
      registry,
      new CloneService(db, forkGit, indexer, profiles, registry, fakeForgeStatus()),
      fakeForgeStatus()
    );

    const phases: string[] = [];
    const result = await forks.fork(
      {
        profileId: profile.id,
        source: "facebook/react",
        host: "github",
        hostname: "github.com",
        targetOwner: "huntharo",
        targetOwnerKind: "user",
        targetName: "react",
        protocol: "ssh",
        parentPath,
        defaultBranchOnly: false,
        upstream: "facebook/react"
      },
      (progress) => phases.push(progress.phase)
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Assert the shape, not a path rebuilt with node:path: git normalises
    // separators, so on Windows the indexed path comes back with forward
    // slashes while `join` produces backslashes. Drive the rest off the
    // indexer's own answer.
    const checkout = result.value.path;
    expect(basename(checkout)).toBe("react");
    expect(checkout.replaceAll("\\", "/")).toContain("/forks/react");
    // `upstream` points at the original; `origin` stays the fork.
    const remotes = await systemGit(["remote", "-v"], checkout);
    expect(remotes.ok && remotes.value.stdout).toContain(
      `${UPSTREAM_REMOTE}\tgit@github.com:facebook/react.git`
    );
    expect(phases).toContain("creating");
    expect(phases).toContain("adding_upstream");
    expect(phases.at(-1)).toBe("indexing");
  });

  it("keeps the upstream gh repo clone adds for a fork, rather than failing on it", async () => {
    const root = temporaryRoot();
    const parentPath = join(root, "forks");
    mkdirSync(parentPath, { recursive: true });
    const origin = join(root, "origin");
    initRepo(origin);

    const repos = {
      "facebook/react": { full_name: "facebook/react", visibility: "public" },
      "huntharo/react": {
        full_name: "huntharo/react",
        name: "react",
        visibility: "public",
        fork: true,
        parent: { full_name: "facebook/react" }
      }
    };
    const base = fakeGh(repos);
    // `gh repo clone` of a fork writes `upstream` itself. A bare
    // `git remote add upstream` afterwards exited 3 and failed the fork.
    const gh = async (args: string[]): Promise<string> => {
      if (args[0] === "repo" && args[1] === "clone") {
        const destination = args[3]!;
        execFileSync("git", ["clone", "--", origin, destination], { stdio: "ignore" });
        for (const remote of [
          ["set-url", "origin", "https://github.com/huntharo/react.git"],
          ["add", "upstream", "https://github.com/facebook/react.git"]
        ]) {
          execFileSync("git", ["remote", ...remote], { cwd: destination, stdio: "ignore" });
        }
        return "";
      }
      return base(args);
    };
    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const profile = profiles.create({
      name: "Personal",
      email: "t@pwrgit.com",
      roots: [root]
    });
    const registry = new ForgeRepoRegistry();
    registry.register(new GitHubRepoProvider(gh));
    const indexer = new RepoIndexer(db, systemGit);
    const forks = new ForkService(
      systemGit,
      indexer,
      profiles,
      registry,
      new CloneService(db, systemGit, indexer, profiles, registry, fakeForgeStatus()),
      fakeForgeStatus()
    );

    const result = await forks.fork({
      profileId: profile.id,
      source: "facebook/react",
      host: "github",
      hostname: "github.com",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      protocol: "cli",
      parentPath,
      defaultBranchOnly: false,
      upstream: "facebook/react"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const remotes = execFileSync("git", ["remote"], {
      cwd: result.value.path,
      encoding: "utf8"
    });
    expect(remotes.trim().split("\n")).toEqual(["origin", UPSTREAM_REMOTE]);
  });

  it("says the fork succeeded when only the checkout failed", async () => {
    const { forks, profileId, parentPath } = services();
    // A destination that already exists fails before git runs.
    mkdirSync(join(parentPath, "react"));
    const result = await forks.fork({
      profileId,
      source: "facebook/react",
      host: "github",
      hostname: "github.com",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      protocol: "ssh",
      parentPath,
      defaultBranchOnly: false,
      upstream: null
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "destination_exists" }
    });
  });

  it("preserves a created GitLab fork when its import wait is canceled", async () => {
    const root = temporaryRoot();
    const parentPath = join(root, "forks");
    mkdirSync(parentPath, { recursive: true });
    const profile = {
      id: "profile-id",
      name: "Personal",
      email: "t@pwrgit.com",
      mono: "P",
      roots: [root]
    };
    const profiles = {
      get: vi.fn((profileId: string) =>
        profileId === profile.id ? profile : null
      )
    } as unknown as ProfileService;
    const registry = new ForgeRepoRegistry();
    registry.register(
      new GitLabRepoProvider(async (args) => {
        if (args[1] !== "--method") {
          throw new Error("GitLab was polled after cancellation");
        }
        return JSON.stringify({
          path: "billing-api",
          path_with_namespace: "huntharo/billing-api",
          web_url: "https://gitlab.com/huntharo/billing-api",
          visibility: "private",
          import_status: "scheduled",
          forked_from_project: {
            path_with_namespace: "acme/platform/billing-api"
          }
        });
      })
    );
    const forks = new ForkService(
      systemGit,
      {} as RepoIndexer,
      profiles,
      registry,
      {} as CloneService,
      // `fork` gates on the per-host switch before it writes anything, so this
      // needs a real status reporting a usable GitLab — the point of the spec
      // is what happens AFTER the fork is created, not whether it is allowed.
      fakeForgeStatus(true)
    );
    const controller = new AbortController();

    const result = await forks.fork(
      {
        profileId: profile.id,
        source: "acme/platform/billing-api",
        host: "gitlab",
        hostname: "gitlab.com",
        targetOwner: "huntharo",
        targetOwnerKind: "user",
        targetName: "billing-api",
        protocol: "cli",
        parentPath,
        defaultBranchOnly: false,
        upstream: "acme/platform/billing-api"
      },
      (progress) => {
        if (progress.phase === "awaiting_fork") {
          controller.abort({
            kind: "git",
            code: "aborted",
            message: "Fork canceled."
          });
        }
      },
      controller.signal
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "aborted",
        message:
          "Forked to huntharo/billing-api, but the local checkout was canceled. GitLab may still be finishing the fork."
      }
    });
    expect(existsSync(join(parentPath, "billing-api"))).toBe(false);
  });

  it("refuses a destination outside the profile's roots", async () => {
    const { forks, profileId } = services();
    const outside = temporaryRoot();
    const result = await forks.fork({
      profileId,
      source: "facebook/react",
      host: "github",
      hostname: "github.com",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      protocol: "ssh",
      parentPath: outside,
      defaultBranchOnly: false,
      upstream: null
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "destination_outside_roots" }
    });
  });

  it("refuses an upstream unrelated to what was forked", async () => {
    const { forks, profileId, parentPath } = services();
    const result = await forks.fork({
      profileId,
      source: "facebook/react",
      host: "github",
      hostname: "github.com",
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "react",
      protocol: "ssh",
      parentPath,
      defaultBranchOnly: false,
      // A stale dialog could send this: shape-valid, but not a repository
      // this fork descends from. Wiring it would make `git fetch upstream`
      // pull unrelated history.
      upstream: "someone-else/unrelated"
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "invalid_repository" }
    });
  });

  it("rejects a fork name that could smuggle a path or an option", async () => {
    const { forks, profileId, parentPath } = services();
    for (const targetName of ["../escape", "--upload-pack=evil"]) {
      const result = await forks.fork({
        profileId,
        source: "facebook/react",
        host: "github",
        hostname: "github.com",
        targetOwner: "huntharo",
        targetOwnerKind: "user",
        targetName,
        protocol: "ssh",
        parentPath,
        defaultBranchOnly: false,
        upstream: null
      });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "invalid_repository" }
      });
    }
  });
});

describe("ForkService and the instance a source lives on", () => {
  /** A registry with the per-hostname factory `index.ts` registers, and a spy
   *  on every `--hostname` the CLI is asked for. */
  const spying = () => {
    const hostnames: (string | undefined)[] = [];
    const run =
      (hostname?: string) =>
      async (args: string[]): Promise<string> => {
        hostnames.push(hostname);
        if (args[0] === "--version") return "gh version 2.92.0";
        if (args.includes("/user/orgs")) return JSON.stringify([]);
        if (args.includes("user")) return JSON.stringify({ login: "huntharo" });
        return JSON.stringify({
          full_name: "acme/api",
          name: "api",
          visibility: "private"
        });
      };
    const registry = new ForgeRepoRegistry();
    registry.register(
      new GitHubRepoProvider(run()),
      (hostname) => new GitHubRepoProvider(run(hostname), hostname)
    );
    return { registry, hostnames };
  };

  it("preflights the source against its own instance, not the SaaS one", async () => {
    // Sending only the forge KIND had main resolve the default provider, so an
    // Enterprise source was preflighted — and then forked — against
    // github.com's repository of the same slug.
    const { registry, hostnames } = spying();
    const { forks, profileId } = services(registry);
    await forks.preflight({
      profileId,
      source: "acme/api",
      host: "github",
      hostname: "ghe.acme.example"
    });
    expect(hostnames.length).toBeGreaterThan(0);
    expect(hostnames.every((host) => host === "ghe.acme.example")).toBe(true);
  });

  it("refuses to fork onto a host the user switched off", async () => {
    // `fork` is the one that WRITES — it creates a repository on the forge.
    // `preflight` and `targets` both gate, and the dialog's own `forge_host_off`
    // is a code the clone dialog deliberately swallows, so this cannot be left
    // to the caller.
    const { registry } = spying();
    const { forks, profileId, parentPath } = services(
      registry,
      new ForgeStatusService({
        probes: [
          {
            kind: "github",
            cli: "gh",
            installed: async () => true,
            loggedIn: async () => true
          }
        ],
        hosts: () => [
          { kind: "github", host: "ghe.acme.example", enabled: false }
        ]
      })
    );
    const result = await forks.fork(
      {
        profileId,
        source: "acme/api",
        host: "github",
        hostname: "ghe.acme.example",
        targetOwner: "huntharo",
        targetOwnerKind: "user",
        targetName: "api",
        parentPath,
        protocol: "https",
        upstream: null,
        defaultBranchOnly: false
      },
      () => {}
    );
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error.code).toBe("forge_host_off");
    expect(result.ok === false && result.error.message).toContain(
      "ghe.acme.example"
    );
  });

  it("lists fork targets from the instance the source lives on", async () => {
    const { registry, hostnames } = spying();
    const { forks } = services(registry);
    await forks.targets("github", "ghe.acme.example");
    expect(hostnames.length).toBeGreaterThan(0);
    expect(hostnames).not.toContain(undefined);
  });
});

/**
 * Forking a repository that is already checked out.
 *
 * Everything here runs the real rewire against a real repository; only the
 * forge and the network are stood in for. `fetch` is intercepted rather than
 * allowed through — the fork URLs are real-looking github.com addresses and a
 * suite that reached for one would be asking the network whether these tests
 * pass.
 */
function checkoutServices(options: {
  repos?: Record<string, unknown>;
  /** Commands this spec wants to fail, matched on the joined argv. */
  failing?: string;
} = {}): {
  forks: ForkService;
  profileId: string;
  indexer: RepoIndexer;
  root: string;
  fetched: string[];
  readOriginHead: ReturnType<typeof vi.fn>;
  calls: string[][];
} {
  const root = temporaryRoot();
  const fetched: string[] = [];
  const calls: string[][] = [];
  const readOriginHead = vi.fn(async () => ({
    ok: true as const, value: { stdout: "ref: refs/heads/main\tHEAD\n", stderr: "", exitCode: 0 }
  }));
  const forkGit: GitExec = async (args, cwd, gitOptions) => {
    if (args[0] === "fetch") {
      fetched.push(args[1] ?? "");
      return { ok: true as const, value: { stdout: "", stderr: "", exitCode: 0 } };
    }
    if (options.failing !== undefined && args.join(" ").includes(options.failing)) {
      return {
        ok: true as const,
        value: { stdout: "", stderr: "git said no", exitCode: 1 }
      };
    }
    return systemGit(args, cwd, gitOptions);
  };
  const db = openDatabase(":memory:");
  const profiles = new ProfileService(db);
  const profile = profiles.create({
    name: "Personal",
    email: "t@pwrgit.com",
    roots: [root]
  });
  const indexer = new RepoIndexer(db, forkGit);
  const registry = new ForgeRepoRegistry();
  registry.register(
    new GitHubRepoProvider(
      fakeGh(
        options.repos ?? {
          "desktop/dugite": {
            full_name: "desktop/dugite",
            name: "dugite",
            visibility: "public",
            permissions: { push: false, pull: true }
          },
          "huntharo/dugite": {
            full_name: "huntharo/dugite",
            name: "dugite",
            visibility: "public",
            fork: true,
            parent: { full_name: "desktop/dugite" },
            permissions: { push: true, pull: true }
          }
        }, (args) => calls.push(args)
      )
    )
  );
  const status = fakeForgeStatus();
  return {
    root,
    fetched,
    readOriginHead,
    calls,
    indexer,
    profileId: profile.id,
    forks: new ForkService(
      forkGit,
      indexer,
      profiles,
      registry,
      new CloneService(db, forkGit, indexer, profiles, registry, status),
      status,
      undefined,
      readOriginHead
    )
  };
}

/** An indexed checkout of `origin`, ready to be forked in place. */
async function indexedCheckout(
  indexer: RepoIndexer,
  profileId: string,
  root: string,
  originUrl = "git@github.com:desktop/dugite.git"
): Promise<{ repoId: string; path: string }> {
  const path = join(root, "dugite");
  initRepo(path);
  execFileSync("git", ["remote", "add", "origin", originUrl], {
    cwd: path,
    stdio: "ignore"
  });
  const indexed = await indexer.indexRepoAt(profileId, path);
  if (!indexed.ok) throw new Error(indexed.error.message);
  return { repoId: indexed.value.id, path: indexed.value.path };
}

describe("ForkService.checkoutPreflight", () => {
  it("answers the fork, the origin it reads it from, and the remote name", async () => {
    const { forks, indexer, profileId, root } = checkoutServices();
    const { repoId } = await indexedCheckout(indexer, profileId, root);
    const result = await forks.checkoutPreflight({ profileId, repoId });
    expect(result).toMatchObject({
      ok: true,
      value: {
        fork: { target: { nameWithOwner: "huntharo/dugite" } },
        origin: {
          nameWithOwner: "desktop/dugite",
          url: "git@github.com:desktop/dugite.git"
        },
        protocol: "ssh",
        upstreamRemote: { name: UPSTREAM_REMOTE, existing: false },
        upstreamFor: "desktop/dugite"
      }
    });
  });

  it("reads the protocol off origin rather than defaulting", async () => {
    // A checkout cloned over HTTPS has no key loaded; handing it an SSH remote
    // would break the very push this flow exists to unblock.
    const { forks, indexer, profileId, root } = checkoutServices();
    const { repoId } = await indexedCheckout(
      indexer,
      profileId,
      root,
      "https://github.com/desktop/dugite.git"
    );
    const result = await forks.checkoutPreflight({ profileId, repoId });
    expect(result.ok && result.value.protocol).toBe("https");
  });

  it("refuses a repository from another profile", async () => {
    const { forks, indexer, profileId, root } = checkoutServices();
    const { repoId } = await indexedCheckout(indexer, profileId, root);
    const result = await forks.checkoutPreflight({
      profileId: "some-other-profile",
      repoId
    });
    expect(result).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("reports an origin no forge claims rather than guessing one", async () => {
    const { forks, indexer, profileId, root } = checkoutServices();
    const { repoId } = await indexedCheckout(
      indexer,
      profileId,
      root,
      "git@git.internal.example:team/thing.git"
    );
    const result = await forks.checkoutPreflight({ profileId, repoId });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "unsupported_host" }
    });
  });
});

describe("ForkService.forkCheckout", () => {
  it.each([0, 1, 2, 4])("preserves remotes when tracking changes during creation (%i initial branches)", async (count) => {
    const { forks, indexer, profileId, root, fetched, readOriginHead } = checkoutServices();
    const { repoId, path } = await indexedCheckout(indexer, profileId, root);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("update-ref", "refs/remotes/origin/topic", "HEAD");
    for (let i = 0; i < count; i++) git("branch", "--track", "local-" + i, "origin/main");
    const before = git("remote", "-v");
    const result = await forks.forkCheckout({
      profileId, repoId, targetOwner: "huntharo", targetOwnerKind: "user",
      targetName: "dugite", upstream: "desktop/dugite", defaultBranchOnly: true
    }, ({ phase }) => {
      if (phase === "awaiting_fork") git("branch", "--track", "late", "origin/topic");
    });
    expect(readOriginHead).toHaveBeenCalledTimes(1);
    expect(git("rev-parse", "--abbrev-ref", "late@{upstream}")).toBe("origin/topic");
    expect(git("remote", "-v")).toBe(before);
    expect(fetched).toEqual([]);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "fork_tracking_at_risk", message: expect.stringContaining("huntharo/dugite") }
    });
  });

  // Oracle: pruning against a fork with just main must preserve every
  // local branch's upstream, even when the local and remote names differ.
  it.each([
    ["main", true, true],
    ["topic", true, false],
    ["topic", false, true]
  ] as const)("tracking origin/%s with default-only %s", async (remote, defaultBranchOnly, allowed) => {
    const { forks, indexer, profileId, root, calls, readOriginHead } = checkoutServices();
    const { repoId, path } = await indexedCheckout(indexer, profileId, root);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", path, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    git("update-ref", "refs/remotes/origin/" + remote, "HEAD");
    git("branch", "--track", "local", "origin/" + remote);
    const before = git("remote", "-v");
    const result = await forks.forkCheckout({
      profileId, repoId, targetOwner: "huntharo", targetOwnerKind: "user",
      targetName: "dugite", upstream: "desktop/dugite", defaultBranchOnly
    });
    expect(readOriginHead).toHaveBeenCalledTimes(defaultBranchOnly ? 1 : 0);
    expect(result.ok).toBe(allowed);
    const create = calls.find(([command, sub]) => command === "repo" && sub === "fork");
    if (!allowed) {
      expect(result).toMatchObject({
        ok: false,
        error: { code: "fork_tracking_at_risk" }
      });
      expect(create).toBeUndefined();
      expect(git("remote", "-v")).toBe(before);
      return;
    }
    expect(create?.includes("--default-branch-only")).toBe(defaultBranchOnly);
    const fork = join(root, "fork.git");
    git("init", "--bare", "-b", "main", fork);
    git("push", fork, "HEAD:main", ...(defaultBranchOnly ? [] : ["HEAD:topic"]));
    git("remote", "set-url", "origin", fork);
    git("fetch", "--prune", "origin");
    expect(git("rev-parse", "--abbrev-ref", "local@{upstream}")).toBe("origin/" + remote);
  });

  it("points origin at the fork, keeps the original, and fetches both", async () => {
    const { forks, indexer, profileId, root, fetched } = checkoutServices();
    const { repoId, path } = await indexedCheckout(indexer, profileId, root);

    const phases: string[] = [];
    const result = await forks.forkCheckout(
      {
        profileId,
        repoId,
        targetOwner: "huntharo",
        targetOwnerKind: "user",
        targetName: "dugite",
        upstream: "desktop/dugite"
      },
      (progress) => phases.push(progress.phase)
    );

    expect(result.ok).toBe(true);
    const remotes = await systemGit(["remote", "-v"], path);
    const listing = remotes.ok ? remotes.value.stdout : "";
    expect(listing).toContain("origin\tgit@github.com:huntharo/dugite.git");
    expect(listing).toContain(
      `${UPSTREAM_REMOTE}\tgit@github.com:desktop/dugite.git`
    );
    expect(fetched).toEqual(["origin", UPSTREAM_REMOTE]);
    expect(phases).toContain("creating");
    expect(phases).toContain("repointing_origin");
    expect(phases.at(-1)).toBe("indexing");
  });

  it("leaves the checkout where it was — nothing moves on disk", async () => {
    const { forks, indexer, profileId, root } = checkoutServices();
    const { repoId, path } = await indexedCheckout(indexer, profileId, root);
    const result = await forks.forkCheckout({
      profileId,
      repoId,
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "dugite",
      upstream: "desktop/dugite"
    });
    expect(result.ok && result.value.path).toBe(path);
    expect(existsSync(join(path, "README.md"))).toBe(true);
  });

  it("adds no remote for the original when the user declined one", async () => {
    const { forks, indexer, profileId, root, fetched } = checkoutServices();
    const { repoId, path } = await indexedCheckout(indexer, profileId, root);
    const result = await forks.forkCheckout({
      profileId,
      repoId,
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "dugite",
      upstream: null
    });
    expect(result.ok).toBe(true);
    const remotes = await systemGit(["remote"], path);
    expect(remotes.ok && remotes.value.stdout.trim()).toBe("origin");
    expect(fetched).toEqual(["origin"]);
  });

  it("refuses an upstream the fork did not come from", async () => {
    // The dialog offers only the fork's own lineage; anything else would point
    // `upstream` at a repository this checkout has nothing to do with.
    const { forks, indexer, profileId, root } = checkoutServices();
    const { repoId } = await indexedCheckout(indexer, profileId, root);
    const result = await forks.forkCheckout({
      profileId,
      repoId,
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "dugite",
      upstream: "someone/unrelated"
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "invalid_repository" }
    });
  });

  it("refuses a checkout with no origin before it creates anything", async () => {
    const { forks, indexer, profileId, root } = checkoutServices();
    const { repoId, path } = await indexedCheckout(indexer, profileId, root);
    execFileSync("git", ["remote", "remove", "origin"], {
      cwd: path,
      stdio: "ignore"
    });
    const result = await forks.forkCheckout({
      profileId,
      repoId,
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "dugite",
      upstream: "desktop/dugite"
    });
    expect(result).toMatchObject({ ok: false, error: { code: "no_origin" } });
  });

  it("says the fork was created when the rewire failed", async () => {
    // The fork exists on the forge either way. Reporting only "failed" would
    // leave the user unsure whether a repository was created in their account
    // — and the retry would then read as a second fork.
    const { forks, indexer, profileId, root } = checkoutServices({
      failing: "remote set-url origin"
    });
    const { repoId } = await indexedCheckout(indexer, profileId, root);
    const result = await forks.forkCheckout({
      profileId,
      repoId,
      targetOwner: "huntharo",
      targetOwnerKind: "user",
      targetName: "dugite",
      upstream: "desktop/dugite"
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error.message).toContain(
      "Forked to huntharo/dugite"
    );
    expect(result.ok === false && result.error.message).toContain(
      "remotes were not changed"
    );
  });
});

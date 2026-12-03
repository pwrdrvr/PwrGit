import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
  canonicalForgeHostname,
  searchableForgeInstances
} from "@pwrgit/shared";
import { openDatabase, type DB } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { ForgeRepoRegistry } from "../forge/repo-provider";
import { ForgeStatusService } from "../forge/status";
import { GitHubRepoProvider } from "../forge/github/repo-provider";
import { GitLabRepoProvider } from "../forge/gitlab/repo-provider";
import { CloneService } from "./clone-service";
import { RepoIndexer } from "./repo-indexer";
import { createSystemGit } from "./test-support/system-git";

/**
 * Model-based bug hunt for repository search scoping across GitHub and GitLab
 * (both private/self-hosted instances and public SaaS hosts).
 *
 * Broken promises observed in the field:
 * 1. On a private/self-hosted forge (GHE or self-managed GitLab), a bare-term
 *    search without an `owner/` qualifier must find matching repositories in
 *    ANY accessible org/group on that instance — regardless of which orgs the
 *    profile already has checked out locally or what `profile.org` is set to.
 * 2. On public SaaS (`github.com` / `gitlab.com`), a bare-term search must
 *    still find matching repositories when:
 *      (a) the target repo lives in an org/group the profile has not cloned
 *          yet and none of the profile's known orgs match;
 *      (b) `profile.org` names an org from another forge that 404s on GitLab;
 *      (c) on `gitlab.com` with 2+ local groups, 40+ unrelated public projects
 *          are more recently active than the user's own group's project.
 * 3. An explicit `owner/term` query must remain strictly scoped to `owner`
 *    (never widened to another org).
 *
 * Every profile, host, org, and repository name below is contrived.
 */

const PRIVATE_GH = "github.northwind-labs.net";
const PRIVATE_GL = "gitlab.northwind-labs.net";
const SAAS_GH = "github.com";
const SAAS_GL = "gitlab.com";

const ORGS = ["web", "studio", "ml", "transactions", "commerce", "editorial", "tools", "search-discovery"] as const;
const GL_NAMESPACES = ["web", "studio", "ml", "platform/tools", "search-discovery"] as const;

const systemGit = createSystemGit();
const tempDirs: string[] = [];
let seedTemplateDir: string | null = null;

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Copy one shared initialized git repo template instead of running `git init` per case. */
function makeSeedRepo(root: string, name: string): string {
  if (seedTemplateDir === null) {
    seedTemplateDir = mkdtempSync(join(tmpdir(), "pwrgit-seed-git-"));
    tempDirs.push(seedTemplateDir);
    execFileSync("git", ["init", "-q"], { cwd: seedTemplateDir });
  }
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  cpSync(seedTemplateDir, dir, { recursive: true });
  return dir;
}

function storeIdentity(
  db: DB,
  repoId: string,
  input: { host: "github" | "gitlab"; hostname: string; owner: string; name: string }
): void {
  db.prepare(
    `INSERT INTO repo_identity
       (repo_id, host, hostname, owner, name, visibility)
     VALUES (?, ?, ?, ?, ?, 'private')`
  ).run(repoId, input.host, input.hostname, input.owner, input.name);
}

type FakeRemoteRepo = {
  owner: string;
  name: string;
  visibility: "public" | "private" | "internal";
  /** True when the signed-in user is a direct/group member (models GitLab `membership=true`). */
  member?: boolean;
};

/**
 * Simulated `gh` runner modelling real `gh search repos` owner filtering:
 * `--owner=X` restricts results to repos whose owner matches one of the
 * supplied `--owner` values (case-insensitive). With no `--owner` flags, all
 * repos on that instance are searched.
 */
function makeGhProvider(hostname: string, repos: readonly FakeRemoteRepo[]): GitHubRepoProvider {
  return new GitHubRepoProvider(async (args) => {
    if (args[0] === "search" && args[1] === "repos") {
      const owners = args
        .filter((arg) => arg.startsWith("--owner="))
        .map((arg) => arg.slice("--owner=".length).toLowerCase());
      const dashDash = args.indexOf("--");
      const term = (dashDash >= 0 ? args[dashDash + 1] ?? "" : "").toLowerCase();
      const limitIdx = args.indexOf("--limit");
      const limit = limitIdx >= 0 ? Number(args[limitIdx + 1] ?? "40") : 40;
      const matches = repos
        .filter((repo) => {
          if (owners.length > 0 && !owners.includes(repo.owner.toLowerCase())) return false;
          if (term === "") return true;
          return `${repo.owner}/${repo.name}`.toLowerCase().includes(term);
        })
        .slice(0, limit);
      return JSON.stringify(
        matches.map((repo) => ({
          name: repo.name,
          fullName: `${repo.owner}/${repo.name}`,
          visibility: repo.visibility,
          url: `https://${hostname}/${repo.owner}/${repo.name}`,
          updatedAt: "2026-09-01T12:00:00Z"
        }))
      );
    }
    if (args[0] === "api") {
      const endpoint = args[1] === "--hostname" ? args[3] : args[1];
      if (endpoint?.startsWith("repos/")) {
        const slug = endpoint.slice("repos/".length).toLowerCase();
        const hit = repos.find((repo) => `${repo.owner}/${repo.name}`.toLowerCase() === slug);
        if (hit === undefined) throw new Error("HTTP 404: Not Found");
        return JSON.stringify({
          name: hit.name,
          full_name: `${hit.owner}/${hit.name}`,
          visibility: hit.visibility,
          html_url: `https://${hostname}/${hit.owner}/${hit.name}`,
          ssh_url: `git@${hostname}:${hit.owner}/${hit.name}.git`
        });
      }
    }
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  }, hostname);
}

/**
 * Simulated `glab` runner modelling real GitLab REST API behavior:
 * - `groups/<ns>/projects?include_subgroups=true&...`: 404 when no project
 *   lives under `<ns>` (and not in `knownNamespaces`), otherwise matches
 *   projects under `<ns>` or `<ns>/*`.
 * - `users/<ns>/projects?...`: 404 when not a user namespace.
 * - `projects?membership=true&...`: searches only `member === true` projects.
 * - `projects?...` (no membership): searches all repos in array order, capped
 *   by `per_page` (so 40+ unrelated public projects ahead of the user's own
 *   projects fill the page — exactly what happens on `gitlab.com`).
 */
function makeGlabProvider(
  hostname: string,
  repos: readonly FakeRemoteRepo[],
  knownNamespaces: readonly string[] = []
): GitLabRepoProvider {
  const namespaceSet = new Set(knownNamespaces.map((ns) => ns.toLowerCase()));
  const hasNamespace = (ns: string): boolean => {
    const low = ns.toLowerCase();
    if (namespaceSet.has(low)) return true;
    return repos.some((repo) => {
      const owner = repo.owner.toLowerCase();
      return owner === low || owner.startsWith(`${low}/`);
    });
  };
  const toProject = (repo: FakeRemoteRepo) => ({
    path: repo.name,
    path_with_namespace: `${repo.owner}/${repo.name}`,
    visibility: repo.visibility,
    web_url: `https://${hostname}/${repo.owner}/${repo.name}`,
    ssh_url_to_repo: `git@${hostname}:${repo.owner}/${repo.name}.git`,
    http_url_to_repo: `https://${hostname}/${repo.owner}/${repo.name}.git`,
    last_activity_at: "2026-09-01T12:00:00Z"
  });

  return new GitLabRepoProvider(async (args) => {
    const endpoint = args[0] === "api" ? (args[1] === "--hostname" ? args[3] : args[1]) : undefined;
    if (endpoint === undefined) {
      throw new Error(`Unexpected glab call: ${args.join(" ")}`);
    }
    const [pathPart, queryPart = ""] = endpoint.split("?");
    const params = new URLSearchParams(queryPart);
    const term = (params.get("search") ?? "").toLowerCase();
    const perPage = Number(params.get("per_page") ?? "40");
    const membership = params.get("membership") === "true";

    const groupMatch = /^groups\/(.+)\/projects$/.exec(pathPart!);
    if (groupMatch !== null) {
      const group = decodeURIComponent(groupMatch[1]!).toLowerCase();
      if (!hasNamespace(group)) throw new Error("404 Group Not Found");
      const matches = repos
        .filter((repo) => {
          const owner = repo.owner.toLowerCase();
          if (owner !== group && !owner.startsWith(`${group}/`)) return false;
          return term === "" || `${repo.owner}/${repo.name}`.toLowerCase().includes(term);
        })
        .slice(0, perPage);
      return JSON.stringify(matches.map(toProject));
    }

    const userMatch = /^users\/(.+)\/projects$/.exec(pathPart!);
    if (userMatch !== null) {
      const user = decodeURIComponent(userMatch[1]!).toLowerCase();
      if (!hasNamespace(user)) throw new Error("404 User Not Found");
      const matches = repos
        .filter((repo) => {
          if (repo.owner.toLowerCase() !== user) return false;
          return term === "" || `${repo.owner}/${repo.name}`.toLowerCase().includes(term);
        })
        .slice(0, perPage);
      return JSON.stringify(matches.map(toProject));
    }

    if (pathPart === "projects") {
      const matches = repos
        .filter((repo) => {
          if (membership && repo.member !== true) return false;
          return term === "" || `${repo.owner}/${repo.name}`.toLowerCase().includes(term);
        })
        .slice(0, perPage);
      return JSON.stringify(matches.map(toProject));
    }

    if (pathPart?.startsWith("projects/")) {
      const slug = decodeURIComponent(pathPart.slice("projects/".length)).toLowerCase();
      const hit = repos.find((repo) => `${repo.owner}/${repo.name}`.toLowerCase() === slug);
      if (hit === undefined) throw new Error("404 Project Not Found");
      return JSON.stringify(toProject(hit));
    }

    throw new Error(`Unexpected glab endpoint: ${args[1]}`);
  }, hostname);
}

async function setupProfileWithLocalOwners(
  db: DB,
  profiles: ProfileService,
  indexer: RepoIndexer,
  root: string,
  input: {
    name: string;
    org?: string;
    localRepos: { host: "github" | "gitlab"; hostname: string; owner: string; name: string }[];
  }
) {
  const profile = profiles.create({
    name: input.name,
    email: `dev@${input.name.toLowerCase()}.example`,
    ...(input.org === undefined ? {} : { org: input.org }),
    roots: [root]
  });
  for (let i = 0; i < input.localRepos.length; i++) {
    const local = input.localRepos[i]!;
    const repoPath = makeSeedRepo(root, `${profile.id}-repo-${i}`);
    const indexed = await indexer.indexRepoAt(profile.id, repoPath);
    if (!indexed.ok) throw new Error(indexed.error.message);
    storeIdentity(db, indexed.value.id, local);
  }
  return profile;
}

describe("clone search scoping (model-based bug hunt — GitHub & GitLab)", () => {
  it("private GitHub Enterprise and self-managed GitLab find repos in any org on a bare term, regardless of locally cloned orgs or profile.org", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-search-scope-"));
    tempDirs.push(root);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"github" | "gitlab">("github", "gitlab"),
        fc.subarray([...ORGS.slice(0, 6)], { minLength: 0, maxLength: 6 }),
        fc.option(fc.constantFrom("web", "studio-oss", "unrelated-org"), { nil: undefined }),
        fc.constantFrom<"single" | "all">("single", "all"),
        async (kind, localOrgs, profileOrg, scopeMode) => {
          const hostname = kind === "github" ? PRIVATE_GH : PRIVATE_GL;
          const targetOwner = kind === "github" ? "tools" : "platform/tools";
          const remoteRepos: FakeRemoteRepo[] = [
            { owner: targetOwner, name: "iris", visibility: "internal", member: false },
            { owner: "search-discovery", name: "iris", visibility: "public", member: false },
            ...localOrgs.map((org) => ({
              owner: org,
              name: "portal",
              visibility: "private" as const,
              member: true
            }))
          ];

          const db = openDatabase(":memory:");
          try {
            const profiles = new ProfileService(db);
            const indexer = new RepoIndexer(db, systemGit);
            const runRoot = mkdtempSync(join(root, "case-"));
            const profile = await setupProfileWithLocalOwners(db, profiles, indexer, runRoot, {
              name: "Northwind",
              ...(profileOrg === undefined ? {} : { org: profileOrg }),
              localRepos: localOrgs.map((owner) => ({
                host: kind,
                hostname,
                owner,
                name: "portal"
              }))
            });

            const registry = new ForgeRepoRegistry();
            if (kind === "github") {
              registry.register(
                makeGhProvider(SAAS_GH, []),
                (h) => makeGhProvider(h, h === hostname ? remoteRepos : [])
              );
            } else {
              registry.register(
                makeGlabProvider(SAAS_GL, []),
                (h) => makeGlabProvider(h, h === hostname ? remoteRepos : [])
              );
            }
            const status = new ForgeStatusService({
              probes: [{
                kind,
                cli: kind === "github" ? "gh" : "glab",
                installed: async () => true,
                loggedIn: async () => true
              }],
              hosts: () => [{ kind, host: hostname, enabled: true }]
            });
            const service = new CloneService(db, systemGit, indexer, profiles, registry, status);

            const result = scopeMode === "all"
              ? await service.searchSources(profile.id, "iris", "all")
              : await service.searchSources(profile.id, "iris", kind, hostname);

            expect(result.ok).toBe(true);
            if (!result.ok) return;
            const slugs = result.value.repositories.map((repo) => repo.nameWithOwner);
            expect(slugs).toContain(`${targetOwner}/iris`);
            expect(slugs).toContain("search-discovery/iris");

            // Catalog must not claim a private forge search is restricted to local orgs.
            const catalog = await service.catalog(profile.id);
            expect(catalog.ok).toBe(true);
            if (!catalog.ok) return;
            expect(
              catalog.value.owners.filter((owner) => owner.hostname === hostname)
            ).toEqual([]);
          } finally {
            db.close();
          }
        }
      ),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 40) }
    );
  }, 60_000);

  it("public SaaS (github.com and gitlab.com) falls back when known orgs have no match or 404, and stays scoped on explicit owner/term", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-search-saas-"));
    tempDirs.push(root);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"github" | "gitlab">("github", "gitlab"),
        fc.subarray(["web", "studio", "ml"], { minLength: 0, maxLength: 3 }),
        fc.option(fc.constantFrom("studio-oss", "missing-org"), { nil: undefined }),
        async (kind, localOrgs, profileOrg) => {
          const hostname = kind === "github" ? SAAS_GH : SAAS_GL;
          const targetOwner = kind === "github" ? "tools" : "platform/tools";
          const remoteRepos: FakeRemoteRepo[] = [
            // 45 unrelated recently-active public repos matching "kite" ahead of user's org
            ...Array.from({ length: 45 }, (_, i) => ({
              owner: `stranger-${i}`,
              name: "kite",
              visibility: "public" as const,
              member: false
            })),
            // User's own org has "kite" (member: true), NOT "iris"
            ...localOrgs.map((org) => ({
              owner: org,
              name: "kite",
              visibility: "private" as const,
              member: true
            })),
            // Another org on SaaS has "iris"
            { owner: targetOwner, name: "iris", visibility: "public", member: false }
          ];

          const db = openDatabase(":memory:");
          try {
            const profiles = new ProfileService(db);
            const indexer = new RepoIndexer(db, systemGit);
            const runRoot = mkdtempSync(join(root, "case-"));
            const profile = await setupProfileWithLocalOwners(db, profiles, indexer, runRoot, {
              name: "Studio",
              ...(profileOrg === undefined ? {} : { org: profileOrg }),
              localRepos: localOrgs.map((owner) => ({
                host: kind,
                hostname,
                owner,
                name: "kite"
              }))
            });

            const registry = new ForgeRepoRegistry();
            if (kind === "github") {
              registry.register(makeGhProvider(SAAS_GH, remoteRepos), (h) => makeGhProvider(h, remoteRepos));
            } else {
              registry.register(makeGlabProvider(SAAS_GL, remoteRepos), (h) => makeGlabProvider(h, remoteRepos));
            }
            const status = new ForgeStatusService({
              probes: [{
                kind,
                cli: kind === "github" ? "gh" : "glab",
                installed: async () => true,
                loggedIn: async () => true
              }],
              hosts: () => [{ kind, host: hostname, enabled: true }]
            });
            const service = new CloneService(db, systemGit, indexer, profiles, registry, status);

            // 1. Bare term "iris" is absent from localOrgs/profileOrg -> falls back and finds targetOwner/iris.
            const fallbackResult = await service.searchSources(profile.id, "iris", kind, hostname);
            expect(fallbackResult.ok).toBe(true);
            if (!fallbackResult.ok) return;
            expect(fallbackResult.value.repositories.map((r) => r.nameWithOwner)).toContain(
              `${targetOwner}/iris`
            );

            // 2. When localOrgs is non-empty, bare term "kite" finds the user's own org's kite
            //    even though 45 unrelated public repos are ahead of it on SaaS.
            if (localOrgs.length > 0) {
              const ownedResult = await service.searchSources(profile.id, "kite", kind, hostname);
              expect(ownedResult.ok).toBe(true);
              if (!ownedResult.ok) return;
              const ownedSlugs = ownedResult.value.repositories.map((r) => r.nameWithOwner);
              for (const org of localOrgs) {
                expect(ownedSlugs).toContain(`${org}/kite`);
              }
            }

            // 3. Explicit owner/term stays strictly scoped to that owner (never leaks other orgs).
            const explicitResult = await service.searchSources(profile.id, "web/iris", kind, hostname);
            if (explicitResult.ok) {
              for (const repo of explicitResult.value.repositories) {
                expect(repo.owner.toLowerCase()).toBe("web");
              }
            }
          } finally {
            db.close();
          }
        }
      ),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 30) }
    );
  }, 60_000);

  it("pinned: searching a private GHE with 6 cloned orgs still finds tools/iris without an org qualifier", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-pinned-ghe-"));
    tempDirs.push(root);
    const db = openDatabase(":memory:");
    try {
      const profiles = new ProfileService(db);
      const indexer = new RepoIndexer(db, systemGit);
      const localOrgs = ["web", "studio", "ml", "transactions", "commerce", "editorial"];
      const profile = await setupProfileWithLocalOwners(db, profiles, indexer, root, {
        name: "Northwind",
        localRepos: localOrgs.map((owner) => ({
          host: "github",
          hostname: PRIVATE_GH,
          owner,
          name: "service"
        }))
      });
      const remoteRepos: FakeRemoteRepo[] = [
        { owner: "tools", name: "iris", visibility: "public" },
        { owner: "search-discovery", name: "iris", visibility: "public" },
        { owner: "tools", name: "iris-frontend", visibility: "internal" }
      ];
      const registry = new ForgeRepoRegistry();
      registry.register(
        makeGhProvider(SAAS_GH, []),
        (h) => makeGhProvider(h, h === PRIVATE_GH ? remoteRepos : [])
      );
      const status = new ForgeStatusService({
        probes: [{ kind: "github", cli: "gh", installed: async () => true, loggedIn: async () => true }],
        hosts: () => [{ kind: "github", host: PRIVATE_GH, enabled: true }]
      });
      const service = new CloneService(db, systemGit, indexer, profiles, registry, status);

      const result = await service.searchSources(profile.id, "iris", "github", PRIVATE_GH);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.repositories.map((r) => r.nameWithOwner)).toEqual([
        "tools/iris",
        "search-discovery/iris",
        "tools/iris-frontend"
      ]);
    } finally {
      db.close();
    }
  });

  it("pinned: searching a self-managed GitLab with 2+ cloned groups still finds platform/tools/iris without a group qualifier", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-pinned-gl-"));
    tempDirs.push(root);
    const db = openDatabase(":memory:");
    try {
      const profiles = new ProfileService(db);
      const indexer = new RepoIndexer(db, systemGit);
      const profile = await setupProfileWithLocalOwners(db, profiles, indexer, root, {
        name: "Northwind",
        localRepos: [
          { host: "gitlab", hostname: PRIVATE_GL, owner: "web", name: "portal" },
          { host: "gitlab", hostname: PRIVATE_GL, owner: "studio", name: "api" }
        ]
      });
      const remoteRepos: FakeRemoteRepo[] = [
        { owner: "platform/tools", name: "iris", visibility: "internal" },
        { owner: "search-discovery", name: "iris", visibility: "public" }
      ];
      const registry = new ForgeRepoRegistry();
      registry.register(
        makeGlabProvider(SAAS_GL, []),
        (h) => makeGlabProvider(h, h === PRIVATE_GL ? remoteRepos : [])
      );
      const status = new ForgeStatusService({
        probes: [{ kind: "gitlab", cli: "glab", installed: async () => true, loggedIn: async () => true }],
        hosts: () => [{ kind: "gitlab", host: PRIVATE_GL, enabled: true }]
      });
      const service = new CloneService(db, systemGit, indexer, profiles, registry, status);

      const result = await service.searchSources(profile.id, "iris", "gitlab", PRIVATE_GL);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.repositories.map((r) => r.nameWithOwner)).toEqual([
        "platform/tools/iris",
        "search-discovery/iris"
      ]);
    } finally {
      db.close();
    }
  });

  it("pinned: gitlab.com with 2 local groups finds member projects even when 45 public repos are more recent", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-pinned-gl-saas-"));
    tempDirs.push(root);
    const db = openDatabase(":memory:");
    try {
      const profiles = new ProfileService(db);
      const indexer = new RepoIndexer(db, systemGit);
      const profile = await setupProfileWithLocalOwners(db, profiles, indexer, root, {
        name: "Studio",
        localRepos: [
          { host: "gitlab", hostname: SAAS_GL, owner: "web", name: "kite" },
          { host: "gitlab", hostname: SAAS_GL, owner: "studio", name: "kite" }
        ]
      });
      const remoteRepos: FakeRemoteRepo[] = [
        ...Array.from({ length: 45 }, (_, i) => ({
          owner: `stranger-${i}`,
          name: "kite",
          visibility: "public" as const,
          member: false
        })),
        { owner: "web", name: "kite", visibility: "private", member: true },
        { owner: "studio", name: "kite", visibility: "private", member: true }
      ];
      const registry = new ForgeRepoRegistry();
      registry.register(makeGlabProvider(SAAS_GL, remoteRepos), (h) => makeGlabProvider(h, remoteRepos));
      const status = new ForgeStatusService({
        probes: [{ kind: "gitlab", cli: "glab", installed: async () => true, loggedIn: async () => true }],
        hosts: () => [{ kind: "gitlab", host: SAAS_GL, enabled: true }]
      });
      const service = new CloneService(db, systemGit, indexer, profiles, registry, status);

      const result = await service.searchSources(profile.id, "kite", "gitlab", SAAS_GL);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.repositories.map((r) => r.nameWithOwner).sort()).toEqual([
        "studio/kite",
        "web/kite"
      ]);
    } finally {
      db.close();
    }
  });

  it("per-profile forgeHosts isolates catalog and search across GitHub and GitLab (SaaS and private)", async () => {
    const ALL_HOSTS = [
      { kind: "github" as const, host: SAAS_GH },
      { kind: "github" as const, host: PRIVATE_GH },
      { kind: "gitlab" as const, host: SAAS_GL },
      { kind: "gitlab" as const, host: PRIVATE_GL }
    ];

    await fc.assert(
      fc.asyncProperty(
        fc.record({
          enabled: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
          loggedIn: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
          profileSelection: fc.option(
            fc.subarray(
              [SAAS_GH, PRIVATE_GH, SAAS_GL, PRIVATE_GL, "WWW.GITHUB.NORTHWIND-LABS.NET", "GitLab.Northwind-Labs.Net"],
              { minLength: 0, maxLength: 4 }
            ),
            { nil: undefined }
          )
        }),
        async ({ enabled, loggedIn, profileSelection }) => {
          const db = openDatabase(":memory:");
          try {
            const profiles = new ProfileService(db);
            const profile = profiles.create({
              name: "Northwind",
              email: "dev@northwind-labs.net",
              roots: [],
              ...(profileSelection === undefined ? {} : { forgeHosts: profileSelection })
            });

            const askedHosts: string[] = [];
            const ghProvider = (hostname: string) =>
              new GitHubRepoProvider(async (args) => {
                if (args[0] === "search") {
                  askedHosts.push(`github|${hostname}`);
                  return JSON.stringify([
                    { name: "iris", fullName: "tools/iris", visibility: "private" }
                  ]);
                }
                throw new Error(`Unexpected gh args: ${args.join(" ")}`);
              }, hostname);
            const glabProvider = (hostname: string) =>
              new GitLabRepoProvider(async (args) => {
                if (args[0] === "api") {
                  askedHosts.push(`gitlab|${hostname}`);
                  return JSON.stringify([
                    {
                      path: "iris",
                      path_with_namespace: "platform/tools/iris",
                      visibility: "internal",
                      web_url: `https://${hostname}/platform/tools/iris`
                    }
                  ]);
                }
                throw new Error(`Unexpected glab args: ${args.join(" ")}`);
              }, hostname);

            const registry = new ForgeRepoRegistry();
            registry.register(ghProvider(SAAS_GH), ghProvider);
            registry.register(glabProvider(SAAS_GL), glabProvider);

            const hostStates = ALL_HOSTS.map((entry, idx) => ({
              kind: entry.kind,
              host: entry.host,
              enabled: enabled[idx]!,
              loggedIn: enabled[idx]! && loggedIn[idx]!
            }));
            const stateByKey = new Map(hostStates.map((s) => [`${s.kind}|${s.host}`, s]));
            const status = new ForgeStatusService({
              probes: [
                {
                  kind: "github",
                  cli: "gh",
                  installed: async () => true,
                  loggedIn: async (host) => stateByKey.get(`github|${host ?? SAAS_GH}`)?.loggedIn ?? false
                },
                {
                  kind: "gitlab",
                  cli: "glab",
                  installed: async () => true,
                  loggedIn: async (host) => stateByKey.get(`gitlab|${host ?? SAAS_GL}`)?.loggedIn ?? false
                }
              ],
              hosts: () => hostStates.map(({ kind, host, enabled: on }) => ({ kind, host, enabled: on }))
            });
            const service = new CloneService(db, systemGit, new RepoIndexer(db, systemGit), profiles, registry, status);

            const allowedCanonical =
              profileSelection === undefined
                ? null
                : new Set(
                    profileSelection
                      .map((h) => canonicalForgeHostname(h))
                      .filter((h): h is string => h !== null)
                  );

            // Oracle: exact set of instances that are selected by the profile, enabled, and signed in.
            const expectedSearchable = hostStates
              .filter(
                (entry) =>
                  entry.enabled &&
                  entry.loggedIn &&
                  (allowedCanonical === null || allowedCanonical.has(entry.host))
              )
              .map((entry) => `${entry.kind}|${entry.host}`)
              .sort();

            const catalog = await service.catalog(profile.id);
            expect(catalog.ok).toBe(true);
            if (!catalog.ok) return;
            const catalogSearchable = searchableForgeInstances(catalog.value.forges)
              .map((i) => `${i.host}|${i.hostname}`)
              .sort();
            expect(catalogSearchable).toEqual(expectedSearchable);

            // Catalog must never expose hosts outside the profile's allowlist.
            if (allowedCanonical !== null) {
              for (const forge of catalog.value.forges) {
                for (const row of forge.hosts) {
                  expect(allowedCanonical.has(row.host)).toBe(true);
                }
                if (forge.assumedHost !== undefined) {
                  expect(allowedCanonical.has(forge.assumedHost.host)).toBe(true);
                }
              }
            }

            // All-forges search queries ONLY expectedSearchable.
            const search = await service.searchSources(profile.id, "iris", "all");
            expect(search.ok).toBe(true);
            if (!search.ok) return;
            expect(askedHosts.sort()).toEqual(expectedSearchable);

            // Explicitly asking for an excluded host is refused without spawning any CLI
            // for both searchSources and checkSource.
            if (allowedCanonical !== null) {
              const excluded = ALL_HOSTS.find((entry) => !allowedCanonical.has(entry.host));
              if (excluded !== undefined) {
                askedHosts.length = 0;
                const refusedSearch = await service.searchSources(profile.id, "iris", excluded.kind, excluded.host);
                expect(refusedSearch.ok).toBe(false);
                if (!refusedSearch.ok) expect(refusedSearch.error.code).toBe("forge_host_off");
                const refusedCheck = await service.checkSource(profile.id, "tools/iris", excluded.kind, excluded.host);
                expect(refusedCheck.ok).toBe(false);
                if (!refusedCheck.ok) expect(refusedCheck.error.code).toBe("forge_host_off");
                expect(askedHosts).toEqual([]);
              }
            }
          } finally {
            db.close();
          }
        }
      ),
      { numRuns: Number(process.env["MBT_RUNS"] ?? 50) }
    );
  }, 60_000);

  it("pinned: Studio profile only sees public forges while Northwind profile only sees private GitHub and GitLab and finds iris", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-two-profiles-"));
    tempDirs.push(root);
    const db = openDatabase(":memory:");
    try {
      const profiles = new ProfileService(db);
      const indexer = new RepoIndexer(db, systemGit);

      const studio = profiles.create({
        name: "Studio",
        email: "dev@studio.example",
        roots: [join(root, "studio")],
        forgeHosts: [SAAS_GH, SAAS_GL]
      });
      const northwind = await setupProfileWithLocalOwners(db, profiles, indexer, join(root, "northwind"), {
        name: "Northwind",
        localRepos: [
          { host: "github", hostname: PRIVATE_GH, owner: "web", name: "portal" },
          { host: "github", hostname: PRIVATE_GH, owner: "studio", name: "api" },
          { host: "gitlab", hostname: PRIVATE_GL, owner: "ml", name: "models" }
        ]
      });
      profiles.update({
        profileId: northwind.id,
        forgeHosts: [PRIVATE_GH, PRIVATE_GL]
      });

      const queried: string[] = [];
      const ghMap: Record<string, FakeRemoteRepo[]> = {
        [SAAS_GH]: [{ owner: "oss", name: "iris-public", visibility: "public" }],
        [PRIVATE_GH]: [{ owner: "tools", name: "iris", visibility: "internal" }]
      };
      const glabMap: Record<string, FakeRemoteRepo[]> = {
        [SAAS_GL]: [{ owner: "oss", name: "iris-gl", visibility: "public" }],
        [PRIVATE_GL]: [{ owner: "platform/tools", name: "iris", visibility: "internal" }]
      };

      const wrapGh = (hostname: string) => {
        const inner = makeGhProvider(hostname, ghMap[hostname] ?? []);
        return {
          ...inner,
          host: inner.host,
          hostname: inner.hostname,
          owners: () => inner.owners(),
          viewRepo: (slug: string) => inner.viewRepo(slug),
          searchRepos: (input: Parameters<typeof inner.searchRepos>[0]) => {
            queried.push(`github|${hostname}`);
            return inner.searchRepos(input);
          },
          fork: (input: Parameters<typeof inner.fork>[0]) => inner.fork(input),
          cloneWithCli: (n: string, d: string, o: Parameters<typeof inner.cloneWithCli>[2]) =>
            inner.cloneWithCli(n, d, o),
          isAuthError: (c: unknown) => inner.isAuthError(c),
          isNotFoundError: (c: unknown) => inner.isNotFoundError(c),
          errorMessage: (c: unknown) => inner.errorMessage(c)
        };
      };
      const wrapGlab = (hostname: string) => {
        const inner = makeGlabProvider(hostname, glabMap[hostname] ?? []);
        return {
          ...inner,
          host: inner.host,
          hostname: inner.hostname,
          owners: () => inner.owners(),
          viewRepo: (slug: string) => inner.viewRepo(slug),
          searchRepos: (input: Parameters<typeof inner.searchRepos>[0]) => {
            queried.push(`gitlab|${hostname}`);
            return inner.searchRepos(input);
          },
          fork: (input: Parameters<typeof inner.fork>[0]) => inner.fork(input),
          cloneWithCli: (n: string, d: string, o: Parameters<typeof inner.cloneWithCli>[2]) =>
            inner.cloneWithCli(n, d, o),
          isAuthError: (c: unknown) => inner.isAuthError(c),
          isNotFoundError: (c: unknown) => inner.isNotFoundError(c),
          errorMessage: (c: unknown) => inner.errorMessage(c)
        };
      };

      const registry = new ForgeRepoRegistry();
      registry.register(wrapGh(SAAS_GH), wrapGh);
      registry.register(wrapGlab(SAAS_GL), wrapGlab);

      const status = new ForgeStatusService({
        probes: [
          { kind: "github", cli: "gh", installed: async () => true, loggedIn: async () => true },
          { kind: "gitlab", cli: "glab", installed: async () => true, loggedIn: async () => true }
        ],
        hosts: () => [
          { kind: "github", host: SAAS_GH, enabled: true },
          { kind: "github", host: PRIVATE_GH, enabled: true },
          { kind: "gitlab", host: SAAS_GL, enabled: true },
          { kind: "gitlab", host: PRIVATE_GL, enabled: true }
        ]
      });
      const service = new CloneService(db, systemGit, indexer, profiles, registry, status);

      // Northwind only queries private GitHub & private GitLab, and finds both iris repos without org qualifiers.
      const nwRes = await service.searchSources(northwind.id, "iris", "all");
      expect(nwRes.ok).toBe(true);
      if (!nwRes.ok) return;
      expect(queried.sort()).toEqual([`github|${PRIVATE_GH}`, `gitlab|${PRIVATE_GL}`]);
      expect(nwRes.value.repositories.map((r) => `${r.hostname}:${r.nameWithOwner}`).sort()).toEqual([
        `${PRIVATE_GH}:tools/iris`,
        `${PRIVATE_GL}:platform/tools/iris`
      ]);

      // Studio never queries Northwind's private instances.
      queried.length = 0;
      const stRes = await service.searchSources(studio.id, "iris", "all");
      expect(stRes.ok).toBe(true);
      if (!stRes.ok) return;
      expect(queried.sort()).toEqual([`github|${SAAS_GH}`, `gitlab|${SAAS_GL}`]);
      expect(stRes.value.repositories.map((r) => `${r.hostname}:${r.nameWithOwner}`).sort()).toEqual([
        `${SAAS_GH}:oss/iris-public`,
        `${SAAS_GL}:oss/iris-gl`
      ]);
    } finally {
      db.close();
    }
  });
});

// Keep GL_NAMESPACES referenced if needed in future expansions.
void GL_NAMESPACES;

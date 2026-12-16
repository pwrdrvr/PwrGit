import { existsSync, readdirSync, renameSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err } from "@pwrgit/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPwrGitMcpServer, McpPolicyStore, PolicyFileAuthorizer } from "@pwrgit/mcp-server";
import { expect, it, vi } from "vitest";
import { CommandBus } from "../command-bus";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { ForgeRepoRegistry } from "../forge/repo-provider";
import { ForgeStatusService } from "../forge/status";
import { GitCafeRepoProvider } from "../forge/gitcafe/repo-provider";
import { GitHubRepoProvider } from "../forge/github/repo-provider";
import { GitLabRepoProvider } from "../forge/gitlab/repo-provider";
import { CloneService } from "../git/clone-service";
import { ForkService } from "../git/fork-service";
import { registerCloneHandlers } from "../git/clone-handlers";
import { registerForkHandlers } from "../git/fork-handlers";
import { RepoIndexer } from "../git/repo-indexer";
import type { IdentityService } from "../forge/identity-service";
import { createSystemGit } from "../git/test-support/system-git";
import { fixtureGit, fileUrl, isShallow } from "../git/test-support/shallow-fixture";
import type { GitExec } from "../git/dugite";
import { createAppBackend } from "./app-backend";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));

const cases = [
  { kind: "github", hostname: "anvil.orchid-basin.example", owner: "library", target: "maintainers", protocol: "https" },
  { kind: "gitlab", hostname: "vault.lunar-grove.example", owner: "library/archives/maps", target: "editors/atlases", protocol: "ssh" },
  { kind: "gitcafe", hostname: "lantern.moss-island.example", owner: "library", target: "curators", protocol: "https" }
] as const;

it.each(cases)("clones and forks a private $kind project on $hostname through MCP", async ({ kind, hostname, owner, target, protocol }) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pg-checkouts-")));
  const parentPath = join(root, "checkouts");
  const seed = join(root, "seed");
  mkdirSync(parentPath);
  mkdirSync(seed);
  fixtureGit(seed, "init", "-q", "-b", "main");
  fixtureGit(seed, "-c", "commit.gpgSign=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "seed");
  fixtureGit(seed, "-c", "commit.gpgSign=false", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "tip");
  const repository = owner + "/atlas";
  const fork = target + "/my-atlas";
  const remote = (slug: string) => protocol === "https" ? `https://${hostname}/${slug}.git` : `git@${hostname}:${slug}.git`;
  const systemGit = createSystemGit();
  const git: GitExec = (args, cwd, options) => {
    if (args[0] !== "clone") return systemGit(args, cwd, options);
    const url = args.at(-2)!;
    // Accept only the two intended instance URLs. The transport reads from a
    // local fixture, while Git records the public-facing URL in origin.
    expect([remote(repository), remote(fork)]).toContain(url);
    return systemGit(["-c", `url.${fileUrl(seed)}.insteadOf=${url}`, ...args], cwd, options);
  };
  let writes = 0;
  const registry = new ForgeRepoRegistry();
  const cliParent = join(parentPath, "cli");
  mkdirSync(cliParent);
  const cliClone = async (args: string[]) => {
    const destination = join(cliParent, "atlas");
    expect(args.filter(arg => arg !== "--no-upstream")).toEqual(["repo", "clone", repository, destination, "--", "--progress", "--depth", "1", "--no-single-branch"]);
    const copied = await git(["clone", ...args.slice(args.indexOf("--") + 1), "--", remote(repository), destination], cliParent);
    if (!copied.ok) throw new Error(copied.error.message);
    expect(copied.value.exitCode, copied.value.stderr).toBe(0);
    // gh adds and fetches the parent of a fork unless explicitly disabled.
    // Give that parent an older tip so the Git history oracle sees the fetch.
    if (kind === "github" && !args.includes("--no-upstream")) {
      const parentTip = fixtureGit(seed, "rev-parse", "HEAD~1");
      fixtureGit(destination, "fetch", fileUrl(seed), parentTip + ":refs/remotes/upstream/main");
    }
    return "";
  };
  let defaultOnly = true;
  const gh = async (args: string[], options?: { env?: Record<string, string | undefined> }) => {
    if (args[0] === "repo") {
      expect(options?.env?.GH_HOST).toBe(hostname);
      if (args[1] === "clone") return cliClone(args);
      expect(args).toEqual(["repo", "fork", repository, "--clone=false", "--org", target, "--fork-name", "my-atlas", ...(defaultOnly ? ["--default-branch-only"] : [])]);
      writes++;
      return "";
    }
    expect(args.slice(0, 3)).toEqual(["api", "--hostname", hostname]);
    switch (args[3]) {
      case "user": return JSON.stringify({ login: "reader" });
      case "user/orgs": return JSON.stringify([{ login: target }]);
      case "repos/" + repository: return JSON.stringify({ full_name: repository, private: true });
      case "repos/" + fork:
        if (!writes) throw new Error("404");
        return JSON.stringify({ full_name: fork, private: true, parent: { full_name: repository } });
      default: throw new Error("Unexpected gh command: " + args);
    }
  };
  const glab = async (args: string[], options?: { env?: Record<string, string | undefined> }) => {
    if (args[0] === "repo" && args[1] === "clone") {
      expect(options?.env?.GITLAB_HOST).toBe(hostname);
      return cliClone(args);
    }
    expect(args.slice(0, 3)).toEqual(["api", "--hostname", hostname]);
    if (args.includes("POST")) {
      expect(args.slice(3)).toEqual(["--method", "POST", "projects/" + encodeURIComponent(repository) + "/fork",
        "--field", "namespace_path=" + target, "--field", "name=my-atlas", "--field", "path=my-atlas"]);
      writes++;
      return JSON.stringify({ path_with_namespace: fork, visibility: "private", forked_from_project: { path_with_namespace: repository } });
    }
    const endpoint = args[3];
    if (endpoint === "user") return JSON.stringify({ username: "reader" });
    if (endpoint?.startsWith("groups?")) {
      return JSON.stringify(endpoint.includes("page=2") ? [{ full_path: target }]
        : Array.from({ length: 100 }, (_, index) => ({ full_path: "group-" + index })));
    }
    if (endpoint === "projects/" + encodeURIComponent(repository)) return JSON.stringify({ path_with_namespace: repository, visibility: "private" });
    if (endpoint === "projects/" + encodeURIComponent(fork) && writes > 0) return JSON.stringify({
      path_with_namespace: fork, visibility: "private", forked_from_project: { path_with_namespace: repository }
    });
    throw new Error("404");
  };
  const cafe = async (args: string[]) => {
    expect(args.slice(-2)).toEqual(["--host", `https://${hostname}/api`]);
    const answer = (data: object) => JSON.stringify({ schemaVersion: 1, data });
    if (args[0] === "org") return answer({ items: [{ handle: target, personal: false }], page: { nextCursor: null } });
    if (args[1] === "fork") {
      expect(args.slice(0, -2)).toEqual(["repo", "fork", repository, "--org", target, "--name", "my-atlas", "--json"]);
      writes++;
      return answer({ resource: { name: "my-atlas", state: "ready" } });
    }
    if (args[1] === "view" && args[2] === repository) return answer({ resource: { owner, name: "atlas", visibility: "private" } });
    if (args[1] === "view" && args[2] === fork && writes > 0) return answer({ resource: { owner: target, name: "my-atlas", visibility: "private", parent: { owner, name: "atlas" } } });
    throw new Error("NOT_FOUND");
  };
  registry.register(new GitCafeRepoProvider(cafe), host => new GitCafeRepoProvider(cafe, host));
  registry.register(new GitHubRepoProvider(gh), host => new GitHubRepoProvider(gh, host));
  registry.register(new GitLabRepoProvider(glab), host => new GitLabRepoProvider(glab, host));
  const status = new ForgeStatusService({
    probes: [{ kind, cli: { github: "gh", gitlab: "glab", gitcafe: "cafe" }[kind], installed: async () => true, loggedIn: async host => host === hostname }],
    hosts: () => [{ kind, host: hostname, enabled: true }]
  });
  const db = openDatabase(":memory:");
  const profiles = new ProfileService(db);
  const recoveryParent = join(parentPath, "recovery");
  const indexParent = join(parentPath, "indexing");
  const movingParent = join(parentPath, "moving");
  const cleanupParent = join(parentPath, "cleanup");
  const revokedParent = join(parentPath, "revoked");
  const roots = [parentPath, cliParent, recoveryParent, indexParent, movingParent, cleanupParent, revokedParent];
  const profile = profiles.create({ name: "Archives", email: "tester@example.org", roots });
  const other = profiles.create({ name: "Other", email: "other@example.org", roots: [seed] });
  const indexer = new RepoIndexer(db, git);
  const hosts = () => ({ [hostname]: kind });
  const clones = new CloneService(db, git, indexer, profiles, registry, status, hosts);
  const forks = new ForkService(git, indexer, profiles, registry, clones, status, hosts);
  const bus = new CommandBus();
  registerCloneHandlers(bus, clones);
  const identities = { refresh: vi.fn().mockResolvedValue([]) } as unknown as IdentityService;
  registerForkHandlers(bus, forks, identities, indexer);
  const policy = new McpPolicyStore(join(root, "policy.json"));
  policy.initialize();
  const grant = policy.createNativeSession("Test", "builtin.workspace-manager");
  const appBackend = createAppBackend(db, profiles, indexer, bus, host => host === hostname ? { kind, enabled: true } : null);
  const server = await createPwrGitMcpServer({ appBackend, authorizer: new PolicyFileAuthorizer(policy.filePath, grant.token) });
  const client = new Client({ name: "fixture", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  try {
    await server.mcp.connect(s);
    await client.connect(c);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(["pwrgit_app_clone", "pwrgit_app_fork"]));
    const source = { profileId: profile.id, parentPath, repository, hostname, protocol };
    const call = (name: string, extras: Record<string, unknown>) => client.callTool({ name, arguments: { ...source, ...extras } });
    expect((await call("pwrgit_app_clone", { host: kind === "gitcafe" ? "github" : "gitcafe" })).isError).toBe(true);
    expect((await call("pwrgit_app_fork", { targetOwner: target, profileId: other.id })).isError).toBe(true);
    expect(writes).toBe(0);
    const unregistered = join(parentPath, "unregistered");
    mkdirSync(unregistered);
    for (const name of ["pwrgit_app_clone", "pwrgit_app_fork"]) {
      for (const folder of [unregistered, seed]) {
        const denied = await call(name, { parentPath: folder });
        expect(JSON.stringify(denied.content)).toContain("checkout_root_required");
      }
    }
    expect(writes).toBe(0);
    expect(readdirSync(unregistered)).toEqual([]);
    const unknown = { hostname: "islet.copper-cloud.example", host: kind };
    for (const name of ["pwrgit_app_clone", "pwrgit_app_fork"]) {
      const denied = await call(name, { ...unknown, protocol: "cli" });
      expect(JSON.stringify(denied.content)).toContain("forge_host_off");
      if (kind !== "gitlab") {
        const invalid = await call(name, { repository: "group/nested/atlas" });
        expect(JSON.stringify(invalid.content)).toContain("invalid_repository");
      }
    }
    const cloned = await call("pwrgit_app_clone", { history: { kind: "commits", commits: 1 } });
    expect(cloned.structuredContent, JSON.stringify(cloned.content)).toMatchObject({ profileId: profile.id, path: join(parentPath, "atlas"), hostname, repository });
    expect(isShallow(join(parentPath, "atlas"))).toBe(true);
    expect(fixtureGit(join(parentPath, "atlas"), "remote", "get-url", "origin")).toBe(remote(repository));

    const forked = await call("pwrgit_app_fork", { targetOwner: target, targetName: "my-atlas" });
    expect(forked.structuredContent, JSON.stringify(forked.content)).toMatchObject({ profileId: profile.id, path: expect.any(String), hostname, repository: fork });
    const { path } = forked.structuredContent as { path: string };
    expect(realpathSync.native(path)).toBe(join(parentPath, "my-atlas"));
    expect(writes).toBe(1);
    expect(fixtureGit(path, "remote", "get-url", "origin")).toBe(remote(fork));
    expect(fixtureGit(path, "remote", "get-url", "upstream")).toBe(remote(repository));
    expect(indexer.listRepos(profile.id).map(repo => repo.name).sort()).toEqual(["atlas", "my-atlas"]);
    expect(indexer.listRepos(other.id)).toEqual([]);

    const cli = await call("pwrgit_app_clone", { protocol: "cli", parentPath: cliParent, history: { kind: "commits", commits: 1 } });
    if (kind === "gitcafe") {
      expect(cli.isError).toBe(true);
      expect(JSON.stringify(cli.content)).toContain("shallow_clone_unsupported");
    } else {
      expect(cli.structuredContent, JSON.stringify(cli.content)).toMatchObject({ path: join(cliParent, "atlas"), hostname, repository });
      expect(isShallow(join(cliParent, "atlas"))).toBe(true);
      expect(fixtureGit(join(cliParent, "atlas"), "rev-list", "--all", "--count")).toBe("1");
    }

    mkdirSync(recoveryParent);
    const targetArgs = { targetOwner: target, targetName: "my-atlas", parentPath: recoveryParent };
    const syntheticDiagnostic = "private diagnostic sentinel";
    vi.spyOn(clones, "runClone").mockResolvedValueOnce(err({ kind: "git", code: "exit_128", message: syntheticDiagnostic }));
    defaultOnly = false;
    const failed = await call("pwrgit_app_fork", { ...targetArgs, defaultBranchOnly: false });
    defaultOnly = true;
    expect(JSON.stringify(failed.content)).toContain("exit_128: The remote fork exists");
    expect(JSON.stringify(failed.content)).not.toContain(syntheticDiagnostic);
    expect(existsSync(join(recoveryParent, "my-atlas"))).toBe(false);
    const recovered = await call("pwrgit_app_clone", { repository: fork, upstream: repository, parentPath: recoveryParent });
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    expect(fixtureGit(join(recoveryParent, "my-atlas"), "remote", "get-url", "upstream")).toBe(remote(repository));

    mkdirSync(indexParent);
    vi.spyOn(indexer, "indexRepoAt").mockResolvedValueOnce(err({ kind: "repo", code: "index_failed", message: syntheticDiagnostic }));
    const unindexed = await call("pwrgit_app_fork", { ...targetArgs, parentPath: indexParent });
    expect(JSON.stringify(unindexed.content)).toContain("clone_index_failed: The checkout exists");
    expect(fixtureGit(join(indexParent, "my-atlas"), "remote", "get-url", "upstream")).toBe(remote(repository));

    mkdirSync(movingParent);
    const provider = registry.get(kind, hostname)!;
    const createFork = provider.fork.bind(provider);
    vi.spyOn(provider, "fork").mockImplementationOnce(async input => {
      const created = await createFork(input);
      renameSync(movingParent, movingParent + "-old");
      mkdirSync(movingParent);
      return created;
    });
    const moved = await call("pwrgit_app_fork", { ...targetArgs, parentPath: movingParent });
    expect(JSON.stringify(moved.content)).toContain("destination_changed");
    expect(readdirSync(movingParent)).toEqual([]);

    // A failed transfer can finish after the caller has moved its folder.
    // Cleanup owns only the checkout it created.
    mkdirSync(cleanupParent);
    vi.spyOn(clones, "runClone").mockImplementationOnce(async (_source, destination) => {
      renameSync(destination, destination + "-moved");
      mkdirSync(destination);
      mkdirSync(join(destination, "keep"));
      return err({ kind: "git", code: "exit_1", message: syntheticDiagnostic });
    });
    const replaced = await call("pwrgit_app_fork", { ...targetArgs, parentPath: cleanupParent });
    expect(replaced.isError).toBe(true);
    expect(readdirSync(join(cleanupParent, "my-atlas"))).toEqual(["keep"]);

    mkdirSync(revokedParent);
    const removeRoot = () => profiles.setRoots(profile.id, roots.filter(root => root !== revokedParent));
    const checkSource = clones.checkSource.bind(clones);
    vi.spyOn(clones, "checkSource").mockImplementationOnce(async (...args) => {
      const result = await checkSource(...args);
      removeRoot();
      return result;
    });
    const beforeClone = await call("pwrgit_app_clone", { repository: fork, upstream: repository, parentPath: revokedParent });
    expect(JSON.stringify(beforeClone.content)).toContain("checkout_root_required");
    expect(readdirSync(revokedParent)).toEqual([]);

    profiles.setRoots(profile.id, roots);
    const preflight = forks.preflight.bind(forks);
    const writesBeforeRootRemoval = writes;
    vi.spyOn(forks, "preflight").mockImplementationOnce(async input => {
      const result = await preflight(input);
      removeRoot();
      return result;
    });
    const beforeFork = await call("pwrgit_app_fork", { ...targetArgs, parentPath: revokedParent });
    expect(JSON.stringify(beforeFork.content)).toContain("checkout_root_required");
    expect(writes).toBe(writesBeforeRootRemoval);
    expect(readdirSync(revokedParent)).toEqual([]);

    profiles.setRoots(profile.id, roots);
    vi.spyOn(provider, "fork").mockImplementationOnce(async input => {
      const created = await createFork(input);
      removeRoot();
      return created;
    });
    const afterFork = await call("pwrgit_app_fork", { ...targetArgs, parentPath: revokedParent });
    expect(JSON.stringify(afterFork.content)).toContain("checkout_root_required: The remote fork exists");
    expect(writes).toBe(writesBeforeRootRemoval + 1);
    expect(readdirSync(revokedParent)).toEqual([]);

    const writesBeforeRevocation = writes;
    vi.spyOn(forks, "preflight").mockImplementationOnce(async input => {
      const result = await preflight(input);
      policy.revokeSession(grant.session.id);
      return result;
    });
    const revoked = await call("pwrgit_app_fork", { ...targetArgs, parentPath: movingParent });
    expect(JSON.stringify(revoked.content)).toContain("fork_authorization_changed");
    expect(writes).toBe(writesBeforeRevocation);
  } finally {
    await client.close();
    await server.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

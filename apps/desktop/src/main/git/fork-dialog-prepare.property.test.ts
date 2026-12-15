import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { err, ok, type CloneRepository, type ForgeOwner, type ForkPreflight, type Result } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import type { IdentityService } from "../forge/identity-service";
import { registerForkHandlers } from "./fork-handlers";
import { ForgeRepoRegistry } from "../forge/repo-provider";
import { GitHubRepoProvider } from "../forge/github/repo-provider";
import { ForgeStatusService } from "../forge/status";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { CloneService } from "./clone-service";
import type { GitExec } from "./dugite";
import { ForkService, isForkOf, upstreamChoicesFor } from "./fork-service";
import { RepoIndexer } from "./repo-indexer";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));

const db = openDatabase(":memory:");
afterAll(() => db.close());
const profiles = new ProfileService(db);
const [mine, theirs] = ["mine", "theirs"].map(name => {
  const profile = profiles.create({ name, email: name + "@example.com", roots: [] });
  db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES (?, ?, ?, ?)")
    .run(name, profile.id, "widget", "/checkouts/" + name);
  db.prepare("INSERT INTO repo_identity (repo_id, host, hostname, owner, name, visibility) VALUES (?, ?, ?, ?, ?, ?)")
    .run(name, "github", "github.com", "me", "widget", "public");
  return profile.id;
}) as [string, string];

const source = { host: "github", hostname: "github.com", nameWithOwner: "upstream/widget" } as const;
const request = { profileId: mine, source };
const preflight = { profileId: mine, host: source.host, source: source.nameWithOwner };
const repo = (slug: string, fields: Partial<CloneRepository> = {}): CloneRepository => ({
  name: slug.split("/").at(-1)!, owner: slug.slice(0, slug.lastIndexOf("/")), nameWithOwner: slug,
  host: "github", hostname: "github.com", visibility: "public", localPaths: [], sshUrl: "", httpsUrl: "",
  ...fields
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const state = { installed: true, loggedIn: true, enabled: true, login: "me", now: 0 };
  const status = new ForgeStatusService({
    now: () => state.now,
    probes: [{ kind: "github", cli: "gh", installed: async () => state.installed, loggedIn: async () => state.loggedIn }],
    hosts: () => [{ kind: "github", host: "github.com", enabled: state.enabled }]
  });
  const git: GitExec = async () => ok({
    stdout: "origin\tgit@github.com:upstream/widget.git (fetch)\noriginal\tgit@github.com:root/widget.git (fetch)",
    stderr: "", exitCode: 0
  });
  const registry = new ForgeRepoRegistry();
  const provider = new GitHubRepoProvider(async () => { throw Error("unexpected gh call"); });
  registry.register(provider);
  const owners = vi.spyOn(provider, "owners").mockImplementation(async (): Promise<ForgeOwner[]> => [
    { login: "Upstream", host: "github", kind: "organization" },
    { login: "team", host: "github", kind: "organization" },
    { login: state.login, host: "github", kind: "user" }
  ]);
  const repos = new Map<string, CloneRepository>([[source.nameWithOwner, repo(source.nameWithOwner)]]);
  const view = vi.spyOn(provider, "viewRepo").mockImplementation(async slug => {
    const found = repos.get(slug);
    if (!found) throw Error("404 Not Found: " + slug);
    return { ...found };
  });
  const indexer = new RepoIndexer(db, git);
  const clones = new CloneService(db, git, indexer, profiles, registry, status);
  const forks = new ForkService(git, indexer, profiles, registry, clones, status);
  return { status, state, repos, view, forks, owners, clones, provider, indexer, registry };
}

describe("fork dialog reads", () => {
  it("starts source and target together and reads each slug once for concurrent preflights", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async count => {
      const { forks, status, view } = fixture();
      await status.list();
      const pending = deferred<CloneRepository>();
      view.mockImplementation(slug => slug === source.nameWithOwner ? pending.promise : Promise.resolve(repo(slug)));
      const reads = Array.from({ length: count }, () => forks.preflight({ ...preflight, targetOwner: "me" }));
      await new Promise<void>(resolve => setImmediate(resolve));
      const started = view.mock.calls.map(([slug]) => slug);
      pending.resolve(repo(source.nameWithOwner));
      await Promise.all(reads);
      expect(started.sort()).toEqual(["me/widget", source.nameWithOwner]);
    }), { numRuns: 10 });
  });
});

function value<T>(answer: Result<T>): T {
  if (!answer.ok) throw Error(answer.error.message);
  return answer.value;
}

const forkOfSource = (slug: string) => repo(slug, { parent: { nameWithOwner: source.nameWithOwner, url: "" } });

it("shares forge metadata across two profiles and keeps checkout paths private to each response", async () => {
  const { forks, repos, view } = fixture();
  repos.set("me/widget", forkOfSource("me/widget"));
  const [a, b] = await Promise.all([mine, theirs].map(profileId =>
    forks.prepare({ profileId, source }).then(value)));
  expect(a!.preflight?.existing?.localPaths).toEqual(["/checkouts/mine"]);
  expect(b!.preflight?.existing?.localPaths).toEqual(["/checkouts/theirs"]);
  expect(view.mock.calls.map(([slug]) => slug).sort()).toEqual(["me/widget", source.nameWithOwner]);
  const wrongProfile = value(await forks.prepare({ ...request, profileId: theirs, repoId: "mine" }));
  expect(wrongProfile.preflightError).toBe("That repository is no longer in this profile.");
  expect(wrongProfile.checkoutPreflight).toBeNull();
  expect(wrongProfile.preflight).toBeNull();
  expect(wrongProfile.targetOwner).toBe("me");
});

it("prepares a fork of a fork for the root remote with a single source and target lookup", async () => {
  const { forks, repos, view } = fixture();
  repos.set(source.nameWithOwner, repo(source.nameWithOwner, {
    parent: { nameWithOwner: "middle/widget", url: "" }, root: { nameWithOwner: "root/widget", url: "" }
  }));
  const answer = value(await forks.prepare({ ...request, repoId: "mine" }));
  expect(answer.preflight).toBe(answer.checkoutPreflight?.fork);
  expect(answer.checkoutPreflight).toMatchObject({
    upstreamFor: "root/widget", upstreamRemote: { name: "original", existing: true },
    origin: { nameWithOwner: source.nameWithOwner }, fork: { target: { owner: "me" } }
  });
  expect(view.mock.calls.map(([slug]) => slug).sort()).toEqual(["me/widget", source.nameWithOwner]);
  // Existing callers that do not choose an upstream still plan against origin.
  expect(value(await forks.checkoutPreflight({ profileId: mine, repoId: "mine" })).upstreamFor)
    .toBe(source.nameWithOwner);
});

it("opens without a source on the first usable instance and isolates equal slugs on different servers", async () => {
  const { forks, registry, provider, owners, view, clones } = fixture();
  const enterprise = "forge.example";
  const other = new GitHubRepoProvider(async () => { throw Error("unexpected"); }, enterprise);
  const enterpriseOwners = vi.spyOn(other, "owners").mockResolvedValue([{ host: "github", login: "colleague", kind: "user" }]);
  const enterpriseView = vi.spyOn(other, "viewRepo").mockImplementation(async slug =>
    repo(slug, { hostname: enterprise, visibility: "private" }));
  registry.register(provider, hostname => hostname === enterprise ? other : provider);
  const catalog = value(await clones.catalog(mine));
  const usable = catalog.forges[0]!;
  vi.spyOn(clones, "catalog").mockResolvedValue(ok({ ...catalog, forges: [
    { ...usable, kind: "gitlab", installed: false, loggedIn: false },
    { ...usable, hosts: [{ host: enterprise, enabled: true, loggedIn: true }] }
  ] }));
  expect(value(await forks.prepare({ profileId: mine }))).toMatchObject({
    owners: [{ login: "colleague" }], targetOwner: "colleague", preflight: null, checkoutPreflight: null, preflightError: null
  });
  for (const hostname of [enterprise, "github.com"]) {
    const answer = value(await forks.prepare({ profileId: mine, source: { ...source, hostname } }));
    expect(answer.preflight?.source.hostname).toBe(hostname);
    expect(answer.targetOwner).toBe(hostname === enterprise ? "colleague" : "me");
  }
  expect(enterpriseOwners).toHaveBeenCalledTimes(1);
  expect(owners).toHaveBeenCalledTimes(1);
  expect(enterpriseView).toHaveBeenCalledWith(source.nameWithOwner);
  expect(view).toHaveBeenCalledWith(source.nameWithOwner);
});

it("removes the source owner before choosing an organization and keeps source lookup errors inline", async () => {
  const { forks, owners, repos } = fixture();
  owners.mockResolvedValue([
    { host: "github", login: "UPSTREAM", kind: "user" },
    { host: "gitlab", login: "wrong", kind: "user" },
    { host: "github", login: "right", kind: "organization" }
  ]);
  repos.clear();
  expect(value(await forks.prepare(request))).toMatchObject({
    owners: expect.any(Array), catalog: { forges: expect.any(Array) }, targetOwner: "right",
    preflightError: expect.stringContaining("Couldn't find upstream/widget."), preflight: null
  });
});

it("does not let stale in-flight replies replace a post-sign-in answer", async () => {
  const { forks, status, state, view, owners, clones } = fixture();
  const old = deferred<CloneRepository>();
  view.mockImplementationOnce(() => old.promise);
  const catalog = vi.spyOn(clones, "catalog");
  const before = forks.prepare(request);
  expect(forks.prepare(request)).toBe(before);
  await new Promise<void>(resolve => setImmediate(resolve));
  state.login = "second";
  await status.list({ refreshCredentials: true });
  const after = forks.prepare(request);
  expect(after).not.toBe(before);
  expect(value(await after)).toMatchObject({ targetOwner: "second", preflight: { source: { visibility: "public" } } });
  old.resolve(repo(source.nameWithOwner, { visibility: "private" }));
  expect(value(await before).preflight?.source.visibility).toBe("private");
  expect(forks.prepare(request)).toBe(after);
  expect(value(await forks.prepare(request)).preflight?.source.visibility).toBe("public");
  expect(owners).toHaveBeenCalledTimes(2);
  expect(catalog).toHaveBeenCalledTimes(2);
});

it("matches account and repository state across reads, status changes and fork completions", async () => {
  const operation = fc.constantFrom("prepare", "targets", "preflight", "sign-in", "switch", "fork", "forkCheckout");
  await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 20 }), async steps => {
    const { forks, repos, state, status, view, owners, indexer } = fixture();
    const bus = new CommandBus();
    registerForkHandlers(bus, forks, { refresh: async () => [] } as unknown as IdentityService, indexer);
    vi.spyOn(indexer, "refreshRepoRemoteBranches").mockResolvedValue(ok(undefined));
    let writes = 0;
    // A remote may have been created even if clone or local rewiring then failed.
    async function write() {
      const slug = state.login + "/widget";
      repos.set(slug, forkOfSource(slug));
      return ++writes % 2 === 0 ? ok(indexer.getRepo("mine")!) :
        err({ kind: "remote" as const, code: "failed_after_create", message: "failed after creating fork" });
    }
    vi.spyOn(forks, "fork").mockImplementation(write);
    vi.spyOn(forks, "forkCheckout").mockImplementation(write);
    async function checkPrepared() {
      const prepared = value(await bus.dispatch("repo:forkDialogPrepare", request));
      const target = state.enabled ? state.login : null;
      expect(prepared.targetOwner).toBe(target);
      if (target === null) expect(prepared.preflight?.blocked?.code).toBe("login_required");
      else {
        expect(prepared.preflight?.target.owner).toBe(target);
        expect(prepared.preflight?.existing?.nameWithOwner).toBe(repos.get(target + "/widget")?.nameWithOwner);
      }
    }

    // Every trace starts on a warm preflight (the menu and click may overlap).
    await Promise.all([checkPrepared(), checkPrepared(),
      bus.dispatch("repo:forkTargets", { host: "github" }),
      bus.dispatch("repo:forkPreflight", { ...preflight, targetOwner: "me" })]);
    expect(owners).toHaveBeenCalledTimes(1);
    expect(view.mock.calls.map(([slug]) => slug).sort()).toEqual(["me/widget", source.nameWithOwner]);

    for (const step of steps) {
      if (step === "targets") {
        const targets = value(await bus.dispatch("repo:forkTargets", { host: "github" }));
        expect(targets.find(o => o.kind === "user")?.login).toBe(state.enabled ? state.login : undefined);
      } else if (step === "preflight") {
        const answer = value(await bus.dispatch("repo:forkPreflight", { ...preflight, targetOwner: state.login }));
        expect(answer.existing?.nameWithOwner).toBe(state.enabled ? repos.get(state.login + "/widget")?.nameWithOwner : undefined);
      } else if (step === "sign-in") {
        state.login = state.login === "me" ? "second" : "me";
        await status.list({ refreshCredentials: true });
      } else if (step === "switch") {
        state.enabled = !state.enabled;
        state.now += 6 * 60_000;
        await status.list(); // genuine statusChanged on a normal, expired status probe
      } else if (step === "fork" || step === "forkCheckout") {
        const target = {
          profileId: mine, operationId: step, targetOwner: state.login, targetOwnerKind: "user" as const,
          targetName: "widget", upstream: null
        };
        if (step === "fork") await bus.dispatch("repo:fork", { ...target, ...preflight, hostname: "github.com",
          protocol: "https", parentPath: "/", defaultBranchOnly: false });
        else await bus.dispatch("repo:forkCheckout", { ...target, repoId: "mine" });
      }
      await checkPrepared();
    }
  }), { numRuns: 60 });
});

const scenario = fc.record({
  gate: fc.constantFrom("available", "cli_missing", "signed_out", "host_off"),
  target: fc.constantFrom("missing", "existing", "collision"),
  explicitOwner: fc.constantFrom(undefined, "me", "UpStReAm"),
  explicitName: fc.constantFrom(undefined, "  ", " custom "),
  canonicalName: fc.constantFrom("widget", "renamed"),
  sourceExists: fc.boolean(), canListOwners: fc.boolean()
});

/** Reference implementation of the serial preflight, with the forge tables
 * and login state as its inputs. The canonical source is read before naming
 * the target, just as it was before the speculative target lookup. */
type Scenario = typeof scenario extends fc.Arbitrary<infer Input> ? Input : never;
function serialAnswer(input: Scenario, repos: Map<string, CloneRepository>): Result<ForkPreflight> {
  if (input.gate !== "available") {
    const owner = input.explicitOwner ?? "upstream";
    const metadata = repo(source.nameWithOwner, { host: "other", hostname: "", visibility: "unknown" });
    const message = {
      cli_missing: "Forking on GitHub needs the GitHub CLI.",
      host_off: "github.com is switched off in Settings → Forges.",
      signed_out: "Sign in with the GitHub CLI to fork."
    }[input.gate]!;
    return ok({ source: metadata, target: { owner, name: "widget", nameWithOwner: owner + "/widget" },
      blocked: { code: input.gate === "cli_missing" ? "cli_missing" : "login_required", message }, upstreamChoices: [] });
  }
  const metadata = repos.get(source.nameWithOwner);
  if (!metadata) return err({ kind: "remote", code: "repository_not_found",
    message: "Couldn't find upstream/widget. 404 Not Found: upstream/widget" });
  const owner = input.explicitOwner ?? (input.canListOwners ? "me" : metadata.owner);
  const name = input.explicitName?.trim() || metadata.name;
  const target = { owner, name, nameWithOwner: owner + "/" + name };
  const answer: ForkPreflight = { source: metadata, target, upstreamChoices: upstreamChoicesFor(metadata) };
  if (metadata.owner.toLowerCase() === owner.toLowerCase()) {
    answer.blocked = { code: "self_owned", message: `GitHub does not fork a repository into the account that already owns it. ${metadata.nameWithOwner} is yours — clone it instead.` };
  } else {
    const existing = repos.get(target.nameWithOwner);
    if (existing && isForkOf(existing, metadata)) {
      answer.existing = { ...existing, localPaths: target.nameWithOwner === "me/widget" ? ["/checkouts/mine"] : [] };
    } else if (existing) {
      answer.blocked = { code: "forking_disabled", message: `${target.nameWithOwner} already exists and is not a fork of ${metadata.nameWithOwner}. Rename the fork, or pick another account.` };
    }
  }
  return ok(answer);
}

it("returns the serial preflight's full answer for generated sources, owners, redirects, collisions and CLI gates", async () => {
  await fc.assert(fc.asyncProperty(scenario, async input => {
    const { forks, state, repos, owners, view } = fixture();
    state.installed = input.gate !== "cli_missing";
    state.loggedIn = input.gate !== "signed_out";
    state.enabled = input.gate !== "host_off";
    owners.mockImplementation(async () => {
      if (!input.canListOwners) throw Error("owners unavailable");
      return [{ host: "github", login: "me", kind: "user" }];
    });
    repos.clear();
    const metadata = repo("upstream/" + input.canonicalName);
    if (input.sourceExists) repos.set(source.nameWithOwner, metadata);
    const name = input.explicitName?.trim() || input.canonicalName;
    const slug = "me/" + name;
    if (input.target !== "missing") repos.set(slug, repo(slug, input.target === "existing"
      ? { parent: { nameWithOwner: metadata.nameWithOwner, url: "" } } : {}));
    // The guessed target can exist too, with the opposite classification.
    if (input.canonicalName !== "widget" && !input.explicitName?.trim()) {
      repos.set("me/widget", repo("me/widget", input.target === "existing" ? {} :
        { parent: { nameWithOwner: metadata.nameWithOwner, url: "" } }));
    }
    const actual = await forks.preflight({ ...preflight,
      ...(input.explicitOwner === undefined ? {} : { targetOwner: input.explicitOwner }),
      ...(input.explicitName === undefined ? {} : { targetName: input.explicitName })
    });
    expect(actual).toEqual(serialAnswer(input, repos));
    if (input.gate !== "available") {
      expect(view).not.toHaveBeenCalled();
      expect(owners).not.toHaveBeenCalled();
    }
  }), { numRuns: 150 });
});

it("expires prepared answers, missing targets, metadata and accounts on their own clocks", async () => {
  vi.useFakeTimers();
  try {
    const { forks, owners, repos, view, clones } = fixture();
    const catalog = vi.spyOn(clones, "catalog");
    await forks.prepare(request);
    repos.set("me/widget", forkOfSource("me/widget"));
    vi.advanceTimersByTime(2_999);
    expect(value(await forks.prepare(request)).preflight?.existing).toBeUndefined();
    expect(catalog).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(value(await forks.prepare(request)).preflight?.existing?.nameWithOwner).toBe("me/widget");
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(view.mock.calls.filter(([slug]) => slug === source.nameWithOwner)).toHaveLength(1);
    vi.advanceTimersByTime(42_000);
    await forks.prepare(request);
    expect(view.mock.calls.filter(([slug]) => slug === source.nameWithOwner)).toHaveLength(2);
    expect(owners).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(255_000);
    await forks.prepare(request);
    expect(owners).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("completes a cold prepare in two forge round trips and a prewarmed click in zero", async () => {
  vi.useFakeTimers();
  try {
    const { forks, owners, view } = fixture();
    const roundTrip = () => new Promise<void>(resolve => setTimeout(resolve, 100));
    owners.mockImplementation(async () => {
      await roundTrip();
      return [{ host: "github", login: "me", kind: "user" }];
    });
    view.mockImplementation(async slug => {
      await roundTrip();
      return slug === source.nameWithOwner ? repo(slug) : forkOfSource(slug);
    });
    const menu = forks.prepare({ ...request, repoId: "mine" });
    await vi.advanceTimersByTimeAsync(100);
    expect(view).toHaveBeenCalledWith("me/widget");
    await vi.advanceTimersByTimeAsync(100);
    expect(value(await menu).checkoutPreflight?.fork.existing?.nameWithOwner).toBe("me/widget");
    expect(forks.prepare({ ...request, repoId: "mine" })).toBe(menu);
    expect(view).toHaveBeenCalledTimes(2);
    expect(owners).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("finds only matching fork paths without materializing unrelated repositories or worktrees", async () => {
  const { forks, repos, indexer } = fixture();
  repos.set("me/widget", forkOfSource("Me/Widget"));
  const lists = vi.spyOn(indexer, "listRepos");
  db.exec("SAVEPOINT fork_paths");
  try {
    for (const [id, host, hostname, name] of [
      ["prefix", "github", "github.com", "widget-tools"],
      ["enterprise", "github", "git.example.com", "widget"],
      ["other", "gitlab", "github.com", "widget"],
      ["pinned", "github", "github.com", "widget"]
    ] as const) {
      db.prepare("INSERT INTO repos (id, profile_id, name, path, pinned) VALUES (?, ?, ?, ?, ?)")
        .run(id, mine, name, "/checkouts/" + id, Number(id === "pinned"));
      db.prepare("INSERT INTO repo_identity (repo_id, host, hostname, owner, name, visibility) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, host, hostname, "me", name, "public");
    }
    const paths = async (profileId: string) =>
      value(await forks.preflight({ ...preflight, profileId, targetOwner: "me" })).existing?.localPaths;
    expect(await paths(mine)).toEqual(["/checkouts/pinned", "/checkouts/mine"]);
    expect(await paths(theirs)).toEqual(["/checkouts/theirs"]);
    expect(lists).not.toHaveBeenCalled();
  } finally {
    db.exec("ROLLBACK TO fork_paths; RELEASE fork_paths");
  }
});

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { watchMappings } from "./tracking-refspec";
import { AutoFetchCoordinator } from "./auto-fetch-coordinator";
import { bulkSyncRepositories, fetchButtonBranches, type BulkSyncRepoInput } from "./bulk-sync";
import { foldRefName, type LocalTrackingRef } from "./bulk-fetch-collisions";
import type { BulkSyncRef, BulkSyncRemote, BulkSyncSnapshot } from "./bulk-sync-preflight";
import {
  hasInternalCaseCollision,
  planTargetedRemoteRefs,
  planTargetedReviewedFetch,
  type TargetedRemoteRef
} from "./bulk-targeted-fetch";
import type { GitExec } from "./dugite";
import { pullFastForward, resolveResetTargets } from "./git-service";
import { createSystemGit } from "./test-support/system-git";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "Never",
  GIT_AUTHOR_NAME: "Targeted Sync Test",
  GIT_AUTHOR_EMAIL: "targeted@example.test",
  GIT_COMMITTER_NAME: "Targeted Sync Test",
  GIT_COMMITTER_EMAIL: "targeted@example.test"
};
const systemGit = createSystemGit({ env });
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(),
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();

const oid = (char: string): string => char.repeat(40);
const scheduled = {
  withAutomaticSync: async (_repo: BulkSyncRepoInput, work: () => Promise<void>) => work()
};

function makeSnapshot(input: {
  remotes: BulkSyncRemote[];
  refs?: BulkSyncRef[];
  checkouts?: Array<[string, BulkSyncRef]>;
  checkoutDependent?: boolean;
}): BulkSyncSnapshot {
  const refs = new Map<string, BulkSyncRef>();
  for (const ref of input.refs ?? []) refs.set(ref.name, ref);
  const checkouts = new Map<string, BulkSyncRef>(input.checkouts ?? []);
  return {
    path: "/repo",
    refs,
    checkouts,
    remotes: input.remotes,
    checkoutDependent: input.checkoutDependent ?? false,
    configuration: "[]"
  };
}

describe("planTargetedRemoteRefs properties", () => {
  const remoteNameArb = fc.constantFrom("origin", "upstream", "backup", "coworker", "mirror");
  const branchNameArb = fc.constantFrom(
    "main", "master", "develop", "feat/a", "feat/b", "release/1.0", "bugfix/ci"
  );

  it("plans deduplicated, sorted active refs, skips unreferenced standard remotes, and keeps custom refspecs ordinary", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(remoteNameArb, { minLength: 1, maxLength: 5 }),
        fc.dictionary(
          remoteNameArb,
          fc.record({
            skipFetchAll: fc.boolean(),
            configError: fc.boolean(),
            standardMapping: fc.boolean()
          })
        ),
        fc.array(
          fc.record({
            localBranch: branchNameArb,
            remote: fc.oneof(remoteNameArb, fc.constant(""), fc.constant(".")),
            remoteBranch: branchNameArb
          }),
          { maxLength: 6 }
        ),
        fc.boolean(),
        (remoteNames, remoteFlags, worktrees, hasOriginHead) => {
          const remotes: BulkSyncRemote[] = remoteNames.map((name) => {
            const flags = remoteFlags[name] ?? {
              skipFetchAll: false,
              configError: false,
              standardMapping: true
            };
            return {
              name,
              skipFetchAll: flags.skipFetchAll,
              configError: flags.configError,
              standardMapping: flags.standardMapping,
              noTags: false,
              fetchUrl: `https://example.test/org/${name}.git`,
              pushUrls: []
            };
          });
          const refs: BulkSyncRef[] = [];
          if (hasOriginHead && remoteNames.includes("origin")) {
            refs.push({
              name: "refs/remotes/origin/HEAD",
              oid: oid("a"),
              upstream: "",
              remote: "",
              remoteRef: "",
              track: "",
              path: "",
              symbolic: "refs/remotes/origin/develop"
            });
          }
          const checkouts: Array<[string, BulkSyncRef]> = worktrees.map((wt, index) => {
            const path = `/repo/wt-${index}`;
            const hasRemote = wt.remote !== "" && wt.remote !== ".";
            const ref: BulkSyncRef = {
              name: `refs/heads/${wt.localBranch}-${index}`,
              oid: oid("b"),
              upstream: hasRemote ? `refs/remotes/${wt.remote}/${wt.remoteBranch}` : "",
              remote: wt.remote,
              remoteRef: hasRemote ? `refs/heads/${wt.remoteBranch}` : "",
              track: "=",
              path,
              symbolic: ""
            };
            refs.push(ref);
            return [path, ref];
          });

          const plans = planTargetedRemoteRefs(makeSnapshot({ remotes, refs, checkouts }));

          for (const remote of remotes) {
            if (remote.skipFetchAll || remote.configError) {
              expect(plans.has(remote.name)).toBe(false);
              continue;
            }
            const plan = plans.get(remote.name);
            expect(plan).toBeDefined();
            if (!remote.standardMapping) {
              expect(plan).toEqual({ kind: "ordinary" });
              continue;
            }
            if (plan?.kind === "targeted") {
              const sources = plan.refs.map((r) => r.source);
              expect(new Set(sources).size).toBe(sources.length);
              expect(sources).toEqual([...sources].sort((a, b) => a.localeCompare(b)));
              for (const entry of plan.refs) {
                expect(entry.source.startsWith("refs/heads/")).toBe(true);
                expect(entry.destination).toBe(
                  `refs/remotes/${remote.name}/${entry.source.slice("refs/heads/".length)}`
                );
              }
            }
          }

          // Every active worktree on an eligible standard remote is included.
          for (const wt of worktrees) {
            const remote = remotes.find((r) => r.name === wt.remote);
            if (!remote || remote.skipFetchAll || remote.configError || !remote.standardMapping) continue;
            const plan = plans.get(remote.name);
            expect(plan?.kind).toBe("targeted");
            if (plan?.kind === "targeted") {
              expect(plan.refs.some((r) => r.source === `refs/heads/${wt.remoteBranch}`)).toBe(true);
            }
          }

          // Primary default branch from origin/HEAD is included even when no worktree is on develop.
          const origin = remotes.find((r) => r.name === "origin");
          if (hasOriginHead && origin && !origin.skipFetchAll && !origin.configError && origin.standardMapping) {
            const originPlan = plans.get("origin");
            expect(originPlan?.kind).toBe("targeted");
            if (originPlan?.kind === "targeted") {
              expect(originPlan.refs.some((r) => r.source === "refs/heads/develop")).toBe(true);
            }
          }
        }
      ),
      { numRuns: 150 }
    );
  });

  it("round-trips custom watch sources and rejects exclusions and ambiguous destinations", () => {
    fc.assert(fc.property(branchNameArb, fc.boolean(), fc.boolean(), (branch, excluded, ambiguous) => {
      const remote = "my/fork";
      const key = `remote.${remote}.fetch\n`;
      const destination = `refs/remotes/my/fork/cache/${branch}`;
      const config = [
        `${key}+refs/heads/release/*:refs/remotes/my/fork/cache/*`,
        ...(excluded ? [`${key}^refs/heads/release/${branch}`] : []),
        ...(ambiguous ? [`${key}+refs/heads/dev/${branch}:${destination}`] : [])
      ];
      const mappings = watchMappings(config.join("\0"));
      const release = { remote, branch: "release/" + branch };
      const dev = { remote, branch: "dev/" + branch };
      const possible = [...(excluded ? [] : [release]), ...(ambiguous ? [dev] : [])];
      expect(mappings.tracking(destination)).toEqual(possible.length === 1 ? possible[0] : null);
      expect(mappings.destination(release)).toEqual(excluded ? null : destination);
    }));
  });

  it("plans active upstreams without scanning unrelated refs per remote", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 20 }), fc.boolean(),
      (remoteCount, checkoutCount, missing) => {
        const remotes = Array.from({ length: remoteCount }, (_, i) => ({
          name: `team/${i}`, skipFetchAll: false, configError: false, standardMapping: true,
          noTags: true, fetchUrl: `/server/${i}`, pushUrls: []
        }));
        const snapshot = makeSnapshot({ remotes });
        const ref = (name: string): BulkSyncRef => ({
          name, oid: oid("a"), upstream: "", remote: "", remoteRef: "", track: "", path: "", symbolic: ""
        });
        let visits = 0;
        for (const { name } of remotes) {
          const key = `refs/remotes/${name}/unrelated`;
          snapshot.refs.set(key, { ...ref(key), get name() { visits++; return key; } });
        }
        for (let i = 0; i < checkoutCount; i++) {
          const remote = remotes[i % remoteCount]!.name;
          const upstream = `refs/remotes/${remote}/work-${i}`;
          if (!missing) snapshot.refs.set(upstream, ref(upstream));
          snapshot.checkouts.set(`/repo/${i}`, {
            ...ref(`refs/heads/local-${i}`), remote, upstream, remoteRef: `refs/heads/work-${i}`
          });
        }
        const plans = planTargetedRemoteRefs(snapshot, { skipGoneUpstreams: true });
        const planned = [...plans.values()].flatMap((plan) => plan.kind === "targeted" ? plan.refs : []);
        expect(planned).toHaveLength(missing ? 0 : checkoutCount);
        // A missing destination can require a single collision index. Present
        // upstreams need only exact lookups, regardless of the remote count.
        expect(visits).toBeLessThanOrEqual(missing ? 4 * remoteCount : 0);
      }
    ), { examples: [[1, 1, false], [20, 20, true]] });
  });

  it("rejects unsafe ref names and falls back to ordinary fetch for non-branch upstreams", () => {
    const remotes: BulkSyncRemote[] = [
      {
        name: "origin",
        skipFetchAll: false,
        configError: false,
        standardMapping: true,
        noTags: false,
        fetchUrl: "https://example.test/org/repo.git",
        pushUrls: []
      }
    ];
    const checkouts: Array<[string, BulkSyncRef]> = [
      [
        "/repo",
        {
          name: "refs/heads/main",
          oid: oid("a"),
          upstream: "refs/remotes/origin/--evil",
          remote: "origin",
          remoteRef: "refs/heads/--evil",
          track: "=",
          path: "/repo",
          symbolic: ""
        }
      ]
    ];
    const plans = planTargetedRemoteRefs(makeSnapshot({ remotes, checkouts }));
    expect(plans.get("origin")).toEqual({ kind: "ordinary" });
  });
});

describe("planTargetedReviewedFetch properties", () => {
  const segArb = fc.constantFrom("main", "MAIN", "Main", "team", "Team", "ci", "CI", "feat", "FEAT");
  const branchArb = fc.oneof(segArb, fc.tuple(segArb, segArb).map(([a, b]) => `${a}/${b}`));

  it("never produces case-colliding refspecs or prunes untargeted refs", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(branchArb, { minLength: 1, maxLength: 6 }),
        fc.uniqueArray(branchArb, { maxLength: 8 }),
        fc.uniqueArray(branchArb, { maxLength: 6 }),
        fc.boolean(),
        (targetBranches, localBranches, remoteBranches, withAdvertisement) => {
          const targets: TargetedRemoteRef[] = targetBranches.map((branch) => ({
            source: `refs/heads/${branch}`,
            destination: `refs/remotes/origin/${branch}`
          }));
          const localRefs: LocalTrackingRef[] = localBranches.map((branch, index) => ({
            name: `refs/remotes/origin/${branch}`,
            oid: oid(String((index % 9) + 1)),
            symbolic: branch === "HEAD"
          }));
          const advertised = withAdvertisement
            ? new Map(remoteBranches.map((branch, index) => [`refs/heads/${branch}`, oid(String((index % 9) + 1))]))
            : undefined;

          const reviewed = planTargetedReviewedFetch(targets, localRefs, advertised);

          // 1. No two fetched destinations (or parent directories) case-collide.
          expect(hasInternalCaseCollision(reviewed.safeTargets)).toBe(false);

          // 2. No fetched destination case-collides with a differently-cased local ref.
          for (const target of reviewed.safeTargets) {
            for (const local of localRefs) {
              if (foldRefName(local.name) === foldRefName(target.destination)) {
                expect(local.name).toBe(target.destination);
                expect(local.symbolic).toBe(false);
              }
            }
          }

          // 3. Pruning is suspended on any collision, and ONLY targets missing requested refs.
          if (reviewed.heldBackBranches.length > 0 || !withAdvertisement) {
            expect(reviewed.prune).toEqual([]);
          } else {
            const targetDestinations = new Set(targets.map((t) => t.destination));
            for (const line of reviewed.prune) {
              const [, refName] = line.split(" ");
              expect(targetDestinations.has(refName!)).toBe(true);
              const branch = refName!.slice("refs/remotes/origin/".length);
              expect(advertised!.has(`refs/heads/${branch}`)).toBe(false);
            }
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  it("does not let an absent case-variant target block a surviving target", () => {
    const targets: TargetedRemoteRef[] = [
      { source: "refs/heads/main", destination: "refs/remotes/origin/main" },
      { source: "refs/heads/MAIN", destination: "refs/remotes/origin/MAIN" }
    ];
    expect(hasInternalCaseCollision(targets)).toBe(true);
    const localRefs: LocalTrackingRef[] = [
      { name: "refs/remotes/origin/main", oid: oid("1"), symbolic: false }
    ];
    const advertised = new Map([["refs/heads/main", oid("2")]]);
    const reviewed = planTargetedReviewedFetch(targets, localRefs, advertised);
    expect(reviewed.heldBackBranches).toEqual([]);
    expect(reviewed.refspecs).toEqual([`+${oid("2")}:refs/remotes/origin/main`]);
    expect(reviewed.absentRefs).toEqual(new Set(["refs/remotes/origin/MAIN"]));
    expect(reviewed.prune).toEqual([]);
  });

  it("never holds back case-distinct branches when caseFolding is false", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(branchArb, { minLength: 1, maxLength: 6 }),
        fc.uniqueArray(branchArb, { maxLength: 8 }),
        fc.uniqueArray(branchArb, { maxLength: 6 }),
        (targetBranches, localBranches, remoteBranches) => {
          const targets: TargetedRemoteRef[] = targetBranches.map((branch) => ({
            source: `refs/heads/${branch}`,
            destination: `refs/remotes/origin/${branch}`
          }));
          const localRefs: LocalTrackingRef[] = localBranches.map((branch, index) => ({
            name: `refs/remotes/origin/${branch}`,
            oid: oid(String((index % 9) + 1)),
            symbolic: false
          }));
          const advertised = new Map(
            remoteBranches.map((branch, index) => [`refs/heads/${branch}`, oid(String((index % 9) + 1))])
          );

          const reviewed = planTargetedReviewedFetch(
            targets,
            localRefs,
            advertised,
            undefined,
            { caseFolding: false }
          );

          expect(reviewed.heldBackBranches).toEqual([]);
          const expectedPresent = targets.filter((t) => advertised.has(t.source));
          expect(reviewed.safeTargets).toEqual(expectedPresent);
          const localNames = new Set(localRefs.map((ref) => ref.name));
          const expectedPruned = targets
            .filter((t) => !advertised.has(t.source) && localNames.has(t.destination))
            .map((t) => t.destination);
          expect(reviewed.prune.map((line) => line.split(" ")[1])).toEqual(expectedPruned);
        }
      ),
      { numRuns: 200 }
    );
  });
});

describe("targeted bulk sync, with real Git as the oracle", () => {
  let root: string;
  let seq = 0;
  let caseInsensitive = false;

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "pwrgit-targeted-sync-")));
    writeFileSync(join(root, "CaseProbe"), "");
    caseInsensitive = existsSync(join(root, "caseprobe"));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function createManyBranchRepo(branchCount = 22) {
    const dir = join(root, `repo-${seq++}`);
    const bare = join(dir, "origin.git");
    const publisher = join(dir, "publisher");
    const local = join(dir, "local");

    git(root, "init", "--bare", "-b", "main", bare);
    git(dir, "clone", bare, publisher);
    git(publisher, "config", "core.autocrlf", "false");
    writeFileSync(join(publisher, "file.txt"), "base\n");
    git(publisher, "add", ".");
    git(publisher, "commit", "-m", "base");
    const base = git(publisher, "rev-parse", "HEAD");
    git(publisher, "push", "-u", "origin", "main");

    // Create active branches and clone local before adding noise branches.
    git(publisher, "branch", "active-1");
    git(publisher, "branch", "active-2");
    git(publisher, "push", "origin", "active-1", "active-2");
    git(dir, "clone", bare, local);
    git(local, "config", "core.autocrlf", "false");

    // Put local worktrees ONLY on active-1 and active-2 (no worktree on main!).
    git(local, "switch", "-t", "origin/active-1");
    const wt2 = join(dir, "wt-active-2");
    git(local, "worktree", "add", "--track", "-b", "active-2", wt2, "origin/active-2");

    // Publish 22 unrelated branches + lightweight and annotated tags on origin.
    const commitOn = (parent: string, msg: string) =>
      git(publisher, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", msg);
    const pushSpecs: string[] = [];
    for (let i = 0; i < branchCount; i += 1) {
      const tip = commitOn(base, `noise-${i}`);
      pushSpecs.push(`${tip}:refs/heads/noise/branch-${String(i).padStart(2, "0")}`);
    }
    const newMain = commitOn(base, "advance main");
    const newActive1 = commitOn(base, "advance active-1");
    const newActive2 = commitOn(base, "advance active-2");
    pushSpecs.push(
      `${newMain}:refs/heads/main`,
      `${newActive1}:refs/heads/active-1`,
      `${newActive2}:refs/heads/active-2`
    );
    git(publisher, "push", "origin", ...pushSpecs);
    git(publisher, "tag", "v1.0-light", newMain);
    git(publisher, "tag", "-a", "-m", "release", "v1.0-annot", newActive1);
    git(publisher, "push", "origin", "refs/tags/v1.0-light", "refs/tags/v1.0-annot");

    // Add an unreferenced 2nd remote pointing to a nonexistent repository.
    git(local, "remote", "add", "unused", join(dir, "missing-unused.git"));

    const input: BulkSyncRepoInput = {
      id: dir,
      name: "many-branches",
      path: local,
      worktrees: [
        { id: `${dir}-1`, branch: "active-1", path: local },
        { id: `${dir}-2`, branch: "active-2", path: wt2 }
      ]
    };
    return { dir, bare, publisher, local, wt2, base, newMain, newActive1, newActive2, input };
  }

  it.each(["endpoint", "merge"] as const)("requires an unambiguous matching %s before selection and integration", async (change) => {
    const f = createManyBranchRepo(0);
    git(f.local, "config", "extensions.worktreeConfig", "true");
    f.input.selection = {
      focusedPath: f.local, activity: new Map(),
      tracked: [{ remote: "origin", branch: "active-2" }]
    };
    const signal = new AbortController().signal;
    const before = await fetchButtonBranches(systemGit, f.input, signal);
    if (!before.ok) throw new Error(before.error.message);
    expect(before.value.selected.map(w => w.path)).toContain(f.wt2);
    if (change === "endpoint") {
      const url = git(f.local, "remote", "get-url", "origin");
      git(f.wt2, "config", "--worktree", "url.other.insteadOf", url);
      expect(git(f.wt2, "remote", "get-url", "origin")).not.toBe(url);
    } else {
      git(f.wt2, "config", "--worktree", "branch.active-2.merge", "refs/heads/main");
      expect(git(f.wt2, "config", "--get-all", "branch.active-2.merge").split("\n")).toHaveLength(2);
    }
    await before.value.pullTracked(systemGit, async (_id, work) => work());
    expect.soft(git(f.wt2, "rev-parse", "HEAD")).toBe(f.base);
    const after = await fetchButtonBranches(systemGit, f.input, signal);
    if (!after.ok) throw new Error(after.error.message);
    expect(after.value.selected.map(w => w.path)).not.toContain(f.wt2);
    expect(git(f.local, "rev-parse", "origin/active-2")).toBe(f.newActive2);
  });

  it("local Pull depends on its upstream and cancellation, independent of optional transfer availability", async () => {
    const f = createManyBranchRepo(0);
    git(f.local, "branch", "local-tip", "active-2");
    git(f.local, "fetch", "origin", "main:local-tip");
    git(f.local, "branch", "--set-upstream-to", "local-tip");
    for (const code of ["canceled", "pull_stalled", "pull_timed_out", "fetch_failed"]) {
      const result = await pullFastForward(systemGit, f.local, undefined, {
        fetchSelection: async () => ({ ok: false, error: { kind: "remote", code, message: "Offline" } })
      });
      const optional = code === "fetch_failed";
      expect(result).toMatchObject(optional
        ? { ok: true, value: { trackingWarning: expect.stringMatching(/watch/i) } }
        : { ok: false, error: { code } });
      expect(git(f.local, "rev-parse", "HEAD")).toBe(optional ? f.newMain : f.base);
    }
  });

  it("button batches preserve the original timeout and credential classification", async () => {
    const f = createManyBranchRepo(0);
    f.input.selection = { focusedPath: f.local, activity: new Map(), tracked: [] };
    for (const [code, message] of [
      ["pull_stalled", "Stalled"], ["pull_timed_out", "Timed out"], ["canceled", "Stopped"],
      ["authentication_required", "Authentication required"],
      ["authentication_required", "Git credentials for https://example.invalid not found"]
    ] as const) {
      const controller = new AbortController();
      const reason = { kind: "remote", code, message, cause: { phase: "fetch" } };
      const fail: GitExec = async (args, cwd, options) => {
        if (args[0] !== "fetch") return systemGit(args, cwd, options);
        if (code !== "authentication_required") controller.abort(code === "canceled" ? undefined : reason);
        return { ok: true, value: { exitCode: 1, stdout: "", stderr: message } };
      };
      const result = await fetchButtonBranches(fail, f.input, controller.signal);
      expect.soft(result).toMatchObject({ ok: false, error: code.startsWith("pull_") ? reason : { code } });
    }
  });

  // The remote is the oracle: `ls-remote` answers without the branch, answers
  // with it, or does not answer. Neither Pull path may guess from local refs.
  // One test per answer: a Git process is slow to start on Windows, and all
  // the cases together came near the limit of a single test there.
  it.each(["present", "deleted", "unreachable"] as const)("Pull calls the upstream gone exactly when the remote answers without it (%s)", async (remote) => {
    const f = createManyBranchRepo(0);
    const head = git(f.local, "rev-parse", "HEAD");
    if (remote === "unreachable") git(f.local, "remote", "set-url", "origin", join(f.dir, "gone.git"));
    if (remote === "deleted") git(f.publisher, "push", "origin", "--delete", "active-1");
    const advertised = await systemGit(["ls-remote", "--heads", "origin", "refs/heads/active-1"], f.local);
    const gone = advertised.ok && advertised.value.exitCode === 0 && advertised.value.stdout === "";
    expect(gone).toBe(remote === "deleted");
    for (const local of ["kept", "pruned"] as const) {
      for (const route of ["single", "batch", "batch with a watched branch"] as const) {
        git(f.local, "reset", "--hard", head);
        if (local === "kept") git(f.local, "update-ref", "refs/remotes/origin/active-1", f.base);
        else git(f.local, "update-ref", "-d", "refs/remotes/origin/active-1");
        f.input.selection = {
          focusedPath: f.local, activity: new Map(),
          tracked: route === "batch with a watched branch" ? [{ remote: "origin", branch: "active-2" }] : []
        };
        const pulled = await pullFastForward(systemGit, f.local, undefined, route === "single" ? {} : {
          fetchSelection: async (exec, tracking) => {
            const batch = await fetchButtonBranches(exec, f.input, new AbortController().signal, tracking);
            return batch.ok ? { ok: true, value: undefined } : batch;
          }
        });
        const label = `tracking ref ${local}, ${route}`;
        expect.soft(pulled.ok, label).toBe(remote === "present");
        expect.soft(!pulled.ok && pulled.error.code === "upstream_branch_gone", label).toBe(gone);
        if (!pulled.ok && gone) {
          expect.soft(pulled.error.message, label).toContain("active-1 no longer exists on origin");
        }
        expect.soft(git(f.local, "rev-parse", "HEAD"), label).toBe(remote === "present" ? f.newActive1 : head);
      }
    }
  });

  // `topic` became `topic/part`: Git keeps no ref beside a directory of its
  // name, so the watched branch cannot be fetched until the old ref is pruned.
  it("Pull reports a confirmed absence even when the rest of the batch then fails", async () => {
    const f = createManyBranchRepo(0);
    git(f.publisher, "push", "origin", ":active-1", `${f.newMain}:refs/heads/active-1/part`);
    f.input.selection = {
      focusedPath: f.local, activity: new Map(), tracked: [{ remote: "origin", branch: "active-1/part" }]
    };
    const exits: string[] = [];
    const observe: GitExec = async (args, cwd, options) => {
      const raw = await systemGit(args, cwd, options);
      if (args[0] === "fetch" || args[0] === "ls-remote") exits.push(`${args[0]} ${raw.ok && raw.value.exitCode === 0}`);
      return raw;
    };
    const pulled = await pullFastForward(observe, f.local, undefined, {
      fetchSelection: async (exec, tracking) => {
        const batch = await fetchButtonBranches(exec, f.input, new AbortController().signal, tracking);
        return batch.ok ? { ok: true, value: undefined } : batch;
      }
    });
    expect(exits).toEqual(["fetch false", "ls-remote true", "fetch false"]);
    expect(pulled).toMatchObject({ ok: false, error: { code: "upstream_branch_gone" } });
  });

  it("reuses absence only while the retained tip is unchanged and the branch is unwatched", async () => {
    const f = createManyBranchRepo(0);
    git(f.publisher, "push", "origin", "--delete", "active-2");
    let now = Date.now();
    const fetchCoordinator = new AutoFetchCoordinator({ now: () => now });
    const requests: string[] = [];
    const observe: GitExec = (args, cwd, options) => {
      if (args[0] === "fetch" || args[0] === "ls-remote") requests.push(args[0]);
      return systemGit(args, cwd, options);
    };
    f.input.selection = { activity: new Map([[f.wt2, { at: now, mergedHead: null }]]), tracked: [] };
    const cycle = async () => {
      requests.length = 0;
      now += 60_000;
      await bulkSyncRepositories(observe, [f.input], { ...scheduled, operationId: "absent", mode: "fetch", fetchCoordinator });
      return requests.slice();
    };
    expect(await cycle()).toContain("ls-remote");
    expect(git(f.local, "rev-parse", "origin/active-2")).toBe(f.base);
    expect.soft(await cycle()).toEqual([]);
    git(f.local, "fetch", "origin", "main:refs/remotes/origin/active-2");
    expect(await cycle()).toContain("ls-remote");
    f.input.selection.tracked.push({ remote: "origin", branch: "active-2" });
    expect(await cycle()).toContain("ls-remote");
  });

  it("one button fetch covers a renamed focused branch, an explicit sibling and an unoccupied branch", async () => {
    const f = createManyBranchRepo(2);
    git(f.local, "branch", "-m", "local-name");
    git(f.local, "branch", "offline", f.base);
    git(f.local, "branch", "--set-upstream-to", "origin/main", "offline");
    f.input.selection = {
      focusedPath: f.local, activity: new Map(),
      tracked: [{ remote: "origin", branch: "main" }, { remote: "origin", branch: "active-2" }]
    };
    const fetches: string[] = [];
    const observe: GitExec = (args, cwd, options) => {
      if (args[0] === "fetch") fetches.push(args.at(-1)!);
      return systemGit(args, cwd, options);
    };
    const signal = new AbortController().signal;
    const first = await fetchButtonBranches(observe, f.input, signal);
    expect(first.ok).toBe(true);
    expect(fetches).toEqual(["origin"]);
    expect(git(f.local, "rev-parse", "origin/main")).toBe(f.newMain);
    expect(git(f.local, "rev-parse", "HEAD")).toBe(f.base);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.base);
    writeFileSync(join(f.wt2, "file.txt"), "dirty\n");
    let batch: Awaited<ReturnType<typeof fetchButtonBranches>> | undefined;
    const result = await pullFastForward(observe, f.local, undefined, {
      fetchSelection: async (git, route) => {
        batch = await fetchButtonBranches(git, f.input, signal, route);
        return batch.ok ? { ok: true, value: undefined } : batch;
      }
    });
    expect(result.ok).toBe(true);
    if (!batch?.ok) throw new Error("Missing button fetch");
    const lock = async <T>(_id: string, work: () => Promise<T>) => work();
    expect(await batch.value.pullTracked(systemGit, lock)).toMatchObject([{ outcome: "skipped", reason: "dirty" }]);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.base);
    expect(readFileSync(join(f.wt2, "file.txt"), "utf8")).toBe("dirty\n");
    git(f.wt2, "restore", "file.txt");
    expect(await batch.value.pullTracked(systemGit, lock)).toMatchObject([{ outcome: "updated" }]);
    expect(fetches).toEqual(["origin", "origin"]);
    expect(git(f.local, "rev-parse", "HEAD")).toBe(f.newActive1);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.newActive2);
    expect(git(f.local, "rev-parse", "offline")).toBe(f.base);
    expect(git(f.local, "for-each-ref", "refs/remotes/origin/noise")).toBe("");
  });

  it.each(["button", "scheduled"] as const)("keeps a replacement checkout untouched during %s pull", async mode => {
    const f = createManyBranchRepo(1);
    f.input.selection = { focusedPath: f.local, tracked: [{ remote: "origin", branch: "active-2" }], activity: new Map() };
    git(f.wt2, "branch", "--track", "replacement", "origin/active-2");
    const lock = async <T>(id: string, work: () => Promise<T>) => {
      if (id === f.input.worktrees[1]!.id) git(f.wt2, "switch", "replacement");
      return work();
    };
    const results = async () => {
      if (mode === "button") {
        const batch = await fetchButtonBranches(systemGit, f.input, new AbortController().signal);
        if (!batch.ok) throw new Error(batch.error.message);
        return batch.value.pullTracked(systemGit, lock);
      }
      const summary = await bulkSyncRepositories(systemGit, [f.input], {
        ...scheduled, operationId: "switch", mode: "soft-pull", runWorktree: lock
      });
      return summary.results[0]!.worktrees;
    };
    const rows = await results();
    expect(git(f.wt2, "branch", "--show-current")).toBe("replacement");
    expect(git(f.wt2, "rev-parse", "origin/active-2")).toBe(f.newActive2);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.base);
    expect(rows.find(row => row.worktreeId === f.input.worktrees[1]!.id)).toMatchObject({
      outcome: "skipped", reason: "unsafe_state"
    });
  });

  it("keeps a watch available offline without guessing an upstream for the active branch", async () => {
    const f = createManyBranchRepo(2);
    git(f.local, "branch", "--unset-upstream");
    f.input.selection = { tracked: [{ remote: "origin", branch: "main" }], activity: new Map() };
    const result = await pullFastForward(systemGit, f.local, undefined, {
      fetchSelection: async (git, route) => {
        const batch = await fetchButtonBranches(git, f.input, new AbortController().signal, route);
        return batch.ok ? { ok: true, value: undefined } : batch;
      }
    });
    expect(result).toMatchObject({ ok: false, error: { code: "no_upstream" } });
    expect(git(f.local, "rev-parse", "origin/main")).toBe(f.newMain);
    expect(git(f.local, "rev-parse", "HEAD")).toBe(f.base);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.base);
    expect(git(f.local, "for-each-ref", "refs/remotes/origin/noise")).toBe("");
  });

  it("scheduled sync batches explicitly tracked tips even without a checkout and skips idle worktrees", async () => {
    const f = createManyBranchRepo(2);
    const fetches: string[] = [];
    const observe: GitExec = (args, cwd, options) => {
      if (args[0] === "fetch") fetches.push(String(options?.input));
      return systemGit(args, cwd, options);
    };
    f.input.selection = {
      tracked: [{ remote: "origin", branch: "noise/branch-01" }, { remote: "origin", branch: "active-2" }],
      activity: new Map()
    };
    await bulkSyncRepositories(observe, [f.input], { ...scheduled, operationId: "watch", mode: "soft-pull" });
    expect(fetches).toEqual([
      "+refs/heads/active-2:refs/remotes/origin/active-2\n+refs/heads/noise/branch-01:refs/remotes/origin/noise/branch-01\n"
    ]);
    expect(git(f.local, "rev-parse", "origin/noise/branch-01")).toBe(git(f.bare, "rev-parse", "noise/branch-01"));
    expect(git(f.local, "rev-parse", "origin/main")).toBe(f.base);
    expect(git(f.local, "rev-parse", "origin/active-1")).toBe(f.base);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.newActive2);
  });

  it("fetches only active worktrees and default branch on Try Pull and scheduled fetch, skips unreferenced remotes, and leaves full refresh to manual Fetch", async () => {
    const f = createManyBranchRepo(22);
    const fetchHeadPath = join(f.local, ".git", "FETCH_HEAD");
    writeFileSync(fetchHeadPath, `${f.base}\t\tbranch 'main' of ${f.bare}\n`);
    const fetchHeadBefore = readFileSync(fetchHeadPath, "utf8");
    const calls: string[][] = [];
    const observed: GitExec = (args, cwd, options) => {
      calls.push([...args]);
      return systemGit(args, cwd, options);
    };

    // 1. Scheduled fetch: targeted, zero ls-remote, zero tags, zero noise branches, unused remote skipped cleanly.
    const sched = await bulkSyncRepositories(observed, [f.input], {
      ...scheduled,
      operationId: "sched-fetch",
      mode: "fetch"
    });
    expect(sched.results[0]?.outcome).toBe("success");
    expect(sched.results[0]?.refsChanged).toBe(true);
    expect(sched.results[0]?.remotes).toEqual([
      { remote: "origin", outcome: "fetched" },
      expect.objectContaining({ remote: "unused", outcome: "skipped", reason: "not_targeted" })
    ]);
    expect(calls.filter((c) => c[0] === "ls-remote")).toHaveLength(0);
    expect(calls.some((c) => c.includes("unused") && c[0] === "fetch")).toBe(false);
    expect(calls.some((c) => c.some((a) => ["--tags", "--force", "--prune-tags"].includes(a)))).toBe(false);
    expect(git(f.local, "rev-parse", "refs/remotes/origin/main")).toBe(f.newMain);
    expect(git(f.local, "rev-parse", "refs/remotes/origin/active-1")).toBe(f.newActive1);
    expect(git(f.local, "rev-parse", "refs/remotes/origin/active-2")).toBe(f.newActive2);
    expect(git(f.local, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/noise")).toBe("");
    expect(git(f.local, "tag", "-l")).toBe("");
    expect(readFileSync(join(f.local, ".git", "FETCH_HEAD"), "utf8")).toBe(fetchHeadBefore);

    // Reset tracking refs back to base and run manual Try Pull (`soft-pull`).
    git(f.local, "update-ref", "refs/remotes/origin/main", f.base);
    git(f.local, "update-ref", "refs/remotes/origin/active-1", f.base);
    git(f.local, "update-ref", "refs/remotes/origin/active-2", f.base);
    rmSync(join(f.local, ".git", "FETCH_HEAD"));
    calls.length = 0;

    const pull = await bulkSyncRepositories(observed, [f.input], {
      operationId: "try-pull",
      mode: "soft-pull"
    });
    expect(pull.results[0]?.outcome).toBe("success");
    expect(pull.counts.worktrees.updated).toBe(2);
    expect(calls.filter((c) => c[0] === "fetch")).toHaveLength(1);
    expect(git(f.local, "rev-parse", "HEAD")).toBe(f.newActive1);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.newActive2);
    expect(git(f.local, "rev-parse", "refs/remotes/origin/main")).toBe(f.newMain);
    expect(git(f.local, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/noise")).toBe("");
    expect(git(f.local, "tag", "-l")).toBe("");
    expect(calls.filter((c) => c[0] === "ls-remote")).toHaveLength(0);
    // Targeted pull does not claim a full Reset to Remote fetch.
    expect(await resolveResetTargets(systemGit, f.local)).toMatchObject({
      ok: true,
      value: { lastFetchedAt: null, lastFetchedRemotes: [] }
    });

    // 3. Manual Fetch (`mode: "fetch"`, non-automatic): full remote refresh brings all 22 noise branches and follows reachable tags.
    git(f.local, "remote", "remove", "unused");
    const full = await bulkSyncRepositories(observed, [f.input], {
      operationId: "manual-full-fetch",
      mode: "fetch"
    });
    expect(full.results[0]?.outcome).toBe("success");
    const noiseRefs = git(f.local, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/noise")
      .split("\n")
      .filter(Boolean);
    expect(noiseRefs).toHaveLength(22);
    expect(git(f.local, "tag", "-l").split("\n").sort()).toEqual(["v1.0-annot", "v1.0-light"]);
  });

  it.each([false, true])("does not fetch through a symbolic destination on a case-sensitive store (dangling %s)", async (dangling) => {
    const f = createManyBranchRepo(0);
    const alias = "refs/remotes/origin/active-2";
    const other = "refs/remotes/origin/other";
    if (!dangling) git(f.local, "update-ref", other, f.base);
    git(f.local, "symbolic-ref", alias, other);
    // Force the case-sensitive path even on the default macOS volume.
    const observed: GitExec = (args, cwd, options) =>
      args.includes("--show-ref-format")
        ? Promise.resolve({ ok: true, value: { exitCode: 0, stdout: ".git\nreftable\n.git\n", stderr: "" } })
        : systemGit(args, cwd, options);
    const pull = await bulkSyncRepositories(observed, [f.input], {
      operationId: "symbolic", mode: "soft-pull"
    });
    expect(git(f.local, "for-each-ref", "--format=%(objectname)", other)).toBe(dangling ? "" : f.base);
    expect(git(f.local, "symbolic-ref", alias)).toBe(other);
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.base);
    expect(pull.results[0]?.remotes[0]?.heldBackBranches).toContain("active-2");
    expect(git(f.local, "rev-parse", "HEAD")).toBe(f.newActive1);
  });

  it("prunes only deleted tracked targets during targeted pull and leaves unrelated stale refs to manual Fetch", async () => {
    const f = createManyBranchRepo(2);
    git(f.local, "fetch", "origin");
    const unrelatedRef = "refs/remotes/origin/noise/branch-00";
    expect(git(f.local, "for-each-ref", "--format=%(refname)", unrelatedRef)).toBe(unrelatedRef);

    // Delete both an active tracked branch (active-2) and an unrelated branch (noise/branch-00).
    git(f.publisher, "push", "origin", "--delete", "active-2", "noise/branch-00");

    const listed: string[] = [];
    const observed: GitExec = async (args, cwd, options) => {
      const result = await systemGit(args, cwd, options);
      if (result.ok && args[0] === "ls-remote") listed.push(result.value.stdout);
      return result;
    };
    const pull = await bulkSyncRepositories(observed, [f.input], {
      operationId: "deleted-target",
      mode: "soft-pull"
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toContain("refs/heads/noise/");
    expect(pull.results[0]?.outcome).toBe("success");
    expect(pull.results[0]?.worktrees[0]?.outcome).toBe("updated");
    expect(pull.results[0]?.worktrees[1]?.reason).toBe("no_upstream");
    // Deleted tracked ref is pruned; unrelated stale ref stays until manual Fetch.
    expect(git(f.local, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/active-2")).toBe("");
    expect(git(f.local, "for-each-ref", "--format=%(refname)", unrelatedRef)).toBe(unrelatedRef);

    // Manual Fetch prunes unrelated stale refs.
    git(f.local, "remote", "remove", "unused");
    await bulkSyncRepositories(systemGit, [f.input], {
      operationId: "manual-prune",
      mode: "fetch"
    });
    expect(git(f.local, "for-each-ref", "--format=%(refname)", unrelatedRef)).toBe("");
  });

  it("skips a worktree whose upstream switches to an untargeted branch after fetch", async () => {
    const f = createManyBranchRepo(1);
    git(f.local, "fetch", "origin", "noise/branch-00");
    // Reset active-1 and main tracking refs to base so targeted pull updates them.
    git(f.local, "update-ref", "refs/remotes/origin/active-1", f.base);
    git(f.local, "update-ref", "refs/remotes/origin/main", f.base);

    const summary = await bulkSyncRepositories(systemGit, [f.input], {
      operationId: "switch-untargeted",
      mode: "soft-pull",
      runWorktree: async (id, operation) => {
        if (id === f.input.worktrees[1]!.id) {
          git(f.wt2, "branch", "--set-upstream-to", "origin/noise/branch-00");
        }
        return operation();
      }
    });
    expect(summary.results[0]?.worktrees[0]?.outcome).toBe("updated");
    expect(summary.results[0]?.worktrees[1]).toMatchObject({
      outcome: "skipped",
      reason: "upstream_not_fetched"
    });
    expect(git(f.wt2, "rev-parse", "HEAD")).toBe(f.base);
  });

  it("ignores unrelated server-side case collisions during targeted pull and still blocks parent-directory collisions", async () => {
    if (!caseInsensitive) return;
    const dir = join(root, `case-${seq++}`);
    const bare = join(dir, "origin.git");
    const publisher = join(dir, "publisher");
    const local = join(dir, "local");
    git(root, "init", "--bare", "-b", "main", bare);
    git(dir, "clone", bare, publisher);
    git(publisher, "commit", "--allow-empty", "-m", "base");
    const base = git(publisher, "rev-parse", "HEAD");
    git(publisher, "push", "-u", "origin", "main");
    git(dir, "-c", "init.defaultRefFormat=files", "clone", bare, local);

    const mainNext = git(publisher, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "main next");
    const c1 = git(publisher, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "upper");
    const c2 = git(publisher, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "lower");
    const teamTip = git(publisher, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "team");
    git(
      publisher,
      "push",
      "origin",
      `${mainNext}:refs/heads/main`,
      `${c1}:refs/heads/noise/Collision`,
      `${c2}:refs/heads/noise/temp-lower`,
      `${teamTip}:refs/heads/team/feature`
    );
    git(bare, "pack-refs", "--all");
    const packed = join(bare, "packed-refs");
    writeFileSync(packed, readFileSync(packed, "utf8").replace("refs/heads/noise/temp-lower", "refs/heads/noise/collision"));

    // First: with only main tracked, server-side collision on unrelated noise/* does NOT block targeted pull!
    const input: BulkSyncRepoInput = {
      id: dir,
      name: "case-targeted",
      path: local,
      worktrees: [{ id: `${dir}-main`, branch: "main", path: local }]
    };
    const clean = await bulkSyncRepositories(systemGit, [input], {
      operationId: "unrelated-collision",
      mode: "soft-pull"
    });
    expect(clean.results[0]?.outcome).toBe("success");
    expect(clean.results[0]?.remotes[0]).toEqual({ remote: "origin", outcome: "fetched" });
    expect(git(local, "rev-parse", "HEAD")).toBe(mainNext);

    // Second: local parent-directory collision Team/other blocks targeted worktree tracking team/feature.
    git(local, "update-ref", "refs/remotes/origin/Team/other", base);
    const featWt = join(dir, "feat-wt");
    git(local, "worktree", "add", "-b", "feat", featWt, base);
    git(featWt, "config", "branch.feat.remote", "origin");
    git(featWt, "config", "branch.feat.merge", "refs/heads/team/feature");
    input.worktrees.push({ id: `${dir}-feat`, branch: "feat", path: featWt });

    const blocked = await bulkSyncRepositories(systemGit, [input], {
      operationId: "parent-dir-collision",
      mode: "soft-pull"
    });
    expect(blocked.results[0]?.outcome).toBe("partial");
    expect(blocked.results[0]?.remotes[0]?.heldBackBranches).toEqual(["team/feature"]);
    expect(blocked.results[0]?.worktrees[1]).toMatchObject({
      outcome: "skipped",
      reason: "ref_case_collision"
    });
    expect(git(featWt, "rev-parse", "HEAD")).toBe(base);
  });
});

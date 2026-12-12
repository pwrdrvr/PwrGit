// SSH remote recovery model, oracle, and scaling properties.
//
// Promises checked against Git's own config resolution:
// - Bare push (`inspectSshPushRecovery(git, cwd)`) resolves Git's actual push
//   destination remote (`branch.<name>.pushRemote` -> `remote.pushDefault` ->
//   `branch.<name>.remote`), including triangular fork workflows where the
//   push remote differs from the tracked upstream, without spawning duplicate
//   `branch --show-current` calls.
// - Explicit-remote push (`inspectSshPushRecovery(git, cwd, R)`) depends only
//   on R's fetch URL and `remote.<R>.pushurl`, and every returned recovery
//   passes revalidation in `testSshRemoteRecovery` and `applySshRemoteRecovery`.
// - Bare fetch on an untracked branch or detached HEAD falls back to `origin`,
//   matching Git's default fetch remote.
// - Multi-remote inspection (`inspectSshRemotesRecovery`) scales in O(1) Git
//   spawns regardless of how many remotes a repository has (checked at n=10,
//   2n=20, 4n=40 in a real Git repository).
// - Non-standard HTTPS ports on github.com are never rewritten to SSH.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import { ok, type SshRemoteRecovery } from "@pwrgit/shared";
import type { GitExec, GitOutput } from "./dugite";
import {
  applySshRemoteRecovery,
  githubHttpsToSsh,
  inspectSshPushRecovery,
  inspectSshRemoteRecovery,
  inspectSshRemotesRecovery,
  testSshRemoteRecovery
} from "./ssh-remote-recovery";
import { createSystemGit } from "./test-support/system-git";

type RepoConfig = {
  /** Checked-out branch name, or "" when detached. */
  branch: string;
  /** `branch.<branch>.remote`, or undefined when untracked. */
  trackedRemote: string | undefined;
  /** `branch.<branch>.pushRemote`. */
  pushRemote: string | undefined;
  /** `remote.pushDefault`. */
  pushDefault: string | undefined;
  /** Remote fetch URLs keyed by remote name. */
  remotes: Record<string, { url: string; pushurl?: string | undefined }>;
};

function makeGit(config: RepoConfig): {
  git: GitExec;
  applied: string[][];
  calls: string[][];
} {
  const applied: string[][] = [];
  const calls: string[][] = [];
  const out = (stdout = "", exitCode = 0, stderr = ""): ReturnType<GitExec> =>
    Promise.resolve(ok({ stdout, stderr, exitCode } satisfies GitOutput));
  const val = (v: string | undefined) => (v === undefined ? out("", 1) : out(`${v}\n`));

  const git: GitExec = vi.fn((args) => {
    calls.push([...args]);
    const [cmd, a1, a2, a3] = args;
    if (cmd === "branch" && a1 === "--show-current") {
      return out(config.branch === "" ? "" : `${config.branch}\n`);
    }
    if (cmd === "config" && a1 === "--get") {
      if (a2 === `branch.${config.branch}.remote`) return val(config.trackedRemote);
      if (a2 === `branch.${config.branch}.pushRemote`) return val(config.pushRemote);
      if (a2 === "remote.pushDefault") return val(config.pushDefault);
      return out("", 1);
    }
    if (cmd === "config" && a1 === "--get-all" && a2 !== undefined) {
      const match = /^remote\.(.+)\.pushurl$/.exec(a2);
      if (match !== null) {
        const remote = config.remotes[match[1]!];
        return val(remote?.pushurl);
      }
      return out("", 1);
    }
    if (cmd === "remote" && a1 === "get-url" && a2 !== undefined) {
      const remote = config.remotes[a2];
      if (remote === undefined) return out("", 2, `error: No such remote '${a2}'\n`);
      return out(`${remote.url}\n`);
    }
    if (cmd === "ls-remote") {
      return out("ref: refs/heads/main\tHEAD\n");
    }
    if (cmd === "remote" && a1 === "set-url" && a2 !== undefined && a3 !== undefined) {
      applied.push([...args]);
      return out();
    }
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  });

  return { git, applied, calls };
}

const REMOTE_NAMES = ["origin", "upstream", "fork", "backup"] as const;
const URLS = [
  "https://github.com/huntharo/web-frameworks.git",
  "https://github.com/acme/widget",
  "git@github.com:the-benchmarker/web-frameworks.git",
  "https://token@github.com/huntharo/web-frameworks.git",
  "https://gitlab.com/huntharo/web-frameworks.git"
] as const;

const repoScenario = fc.record({
  branch: fc.constantFrom("master", "feature/fix", ""),
  trackedRemote: fc.option(fc.constantFrom(...REMOTE_NAMES), { nil: undefined }),
  pushRemote: fc.option(fc.constantFrom(...REMOTE_NAMES), { nil: undefined }),
  pushDefault: fc.option(fc.constantFrom(...REMOTE_NAMES), { nil: undefined }),
  targetRemote: fc.constantFrom(...REMOTE_NAMES),
  targetUrl: fc.constantFrom(...URLS),
  targetPushUrl: fc.option(fc.constantFrom(...URLS), { nil: undefined }),
  otherUrl: fc.constantFrom(...URLS)
});

describe("SSH remote recovery properties", () => {
  test("explicit-remote push recovery depends only on the named remote, and passes test + apply", async () => {
    await fc.assert(
      fc.asyncProperty(repoScenario, async (scenario) => {
        const remotes: RepoConfig["remotes"] = {};
        for (const name of REMOTE_NAMES) {
          remotes[name] =
            name === scenario.targetRemote
              ? { url: scenario.targetUrl, pushurl: scenario.targetPushUrl }
              : { url: scenario.otherUrl };
        }
        const config: RepoConfig = {
          branch: scenario.branch,
          trackedRemote: scenario.branch === "" ? undefined : scenario.trackedRemote,
          pushRemote: scenario.pushRemote,
          pushDefault: scenario.pushDefault,
          remotes
        };
        const { git, applied } = makeGit(config);
        const expectedSsh = githubHttpsToSsh(scenario.targetUrl);
        const shouldRecover = expectedSsh !== null && scenario.targetPushUrl === undefined;

        const inspected = await inspectSshPushRecovery(git, "/repo", scenario.targetRemote);
        expect(inspected.ok).toBe(true);
        if (!inspected.ok) return;

        if (!shouldRecover) {
          expect(inspected.value).toBeNull();
          return;
        }

        const expected: SshRemoteRecovery = {
          remote: scenario.targetRemote,
          httpsUrl: scenario.targetUrl,
          sshUrl: expectedSsh,
          pushUrlWillAlsoChange: true
        };
        expect(inspected.value).toEqual(expected);

        const tested = await testSshRemoteRecovery(git, "/repo", expected);
        expect(tested).toEqual(ok(undefined));

        const written = await applySshRemoteRecovery(git, "/repo", expected);
        expect(written).toEqual(ok(undefined));
        expect(applied).toEqual([["remote", "set-url", scenario.targetRemote, expectedSsh]]);

        const tampered = await testSshRemoteRecovery(git, "/repo", {
          ...expected,
          sshUrl: "git@evil.example:attacker/repo.git"
        });
        expect(tampered).toMatchObject({ ok: false, error: { code: "remote_changed" } });
      }),
      { numRuns: 150 }
    );
  });

  test("bare push recovery follows Git's push destination order (including triangular fork pushRemote) without duplicate branch checks", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          branch: fc.constantFrom("master", "feat/x"),
          trackedRemote: fc.option(fc.constantFrom(...REMOTE_NAMES), { nil: undefined }),
          pushRemote: fc.option(fc.constantFrom(...REMOTE_NAMES), { nil: undefined }),
          pushDefault: fc.option(fc.constantFrom(...REMOTE_NAMES), { nil: undefined }),
          originUrl: fc.constantFrom(...URLS),
          upstreamUrl: fc.constantFrom(...URLS),
          forkUrl: fc.constantFrom(...URLS),
          backupUrl: fc.constantFrom(...URLS),
          pushUrlOnDest: fc.boolean()
        }),
        async (s) => {
          const dest = s.pushRemote ?? s.pushDefault ?? s.trackedRemote;
          const remotes: RepoConfig["remotes"] = {
            origin: { url: s.originUrl },
            upstream: { url: s.upstreamUrl },
            fork: { url: s.forkUrl },
            backup: { url: s.backupUrl }
          };
          if (dest !== undefined && s.pushUrlOnDest) {
            remotes[dest]!.pushurl = "https://github.com/custom/push.git";
          }
          const { git, calls } = makeGit({
            branch: s.branch,
            trackedRemote: s.trackedRemote,
            pushRemote: s.pushRemote,
            pushDefault: s.pushDefault,
            remotes
          });

          const inspected = await inspectSshPushRecovery(git, "/repo");
          expect(inspected.ok).toBe(true);
          if (!inspected.ok) return;

          // Scaling invariant S1: never spawn `branch --show-current` more than once.
          const branchCalls = calls.filter(
            (args) => args[0] === "branch" && args[1] === "--show-current"
          );
          expect(branchCalls.length).toBeLessThanOrEqual(1);

          const destEntry = dest === undefined ? undefined : remotes[dest];
          const destSsh = destEntry === undefined ? null : githubHttpsToSsh(destEntry.url);
          if (dest === undefined || destEntry === undefined || destSsh === null || s.pushUrlOnDest) {
            expect(inspected.value).toBeNull();
          } else {
            expect(inspected.value).toEqual({
              remote: dest,
              httpsUrl: destEntry.url,
              sshUrl: destSsh,
              pushUrlWillAlsoChange: true
            });
          }
        }
      ),
      { numRuns: 150 }
    );
  });

  test("bare fetch recovery falls back to origin when detached or untracked", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("", "orphan-branch"),
        fc.constantFrom(...URLS),
        async (branch, originUrl) => {
          const { git } = makeGit({
            branch,
            trackedRemote: undefined,
            pushRemote: undefined,
            pushDefault: undefined,
            remotes: { origin: { url: originUrl } }
          });

          const inspected = await inspectSshRemoteRecovery(git, "/repo");
          expect(inspected.ok).toBe(true);
          if (!inspected.ok) return;

          const expectedSsh = githubHttpsToSsh(originUrl);
          if (expectedSsh === null) {
            expect(inspected.value).toBeNull();
          } else {
            expect(inspected.value).toEqual({
              remote: "origin",
              httpsUrl: originUrl,
              sshUrl: expectedSsh,
              pushUrlWillAlsoChange: true
            });
          }
        }
      ),
      { numRuns: 40 }
    );
  });

  test("githubHttpsToSsh refuses any non-standard port", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65535 }).filter((p) => p !== 443),
        (port) => {
          expect(
            githubHttpsToSsh(`https://github.com:${port}/huntharo/web-frameworks.git`)
          ).toBeNull();
        }
      ),
      { numRuns: 100 }
    );
    expect(githubHttpsToSsh("https://github.com:443/huntharo/web-frameworks.git")).toBe(
      "git@github.com:huntharo/web-frameworks.git"
    );
  });

  test("scaling probe (real git): multi-remote inspection uses O(1) Git spawns across n=10, 2n=20, 4n=40 remotes", async () => {
    const systemGit = createSystemGit();
    const root = mkdtempSync(join(tmpdir(), "pwrgit-ssh-scale-"));
    try {
      const spawnsBySize: number[] = [];
      for (const n of [10, 20, 40]) {
        const repoDir = join(root, `repo-${n}`);
        await systemGit(["init", "-q", repoDir], root);
        const names: string[] = [];
        for (let i = 0; i < n - 1; i += 1) {
          const name = `peer-${i}`;
          names.push(name);
          await systemGit(
            ["remote", "add", name, `git@github.com:acme/peer-${i}.git`],
            repoDir
          );
        }
        // Only the very last remote is GitHub HTTPS — worst case for a linear scan.
        const target = `peer-${n - 1}`;
        names.push(target);
        await systemGit(
          ["remote", "add", target, "https://github.com/huntharo/web-frameworks.git"],
          repoDir
        );

        let spawns = 0;
        const countingGit: GitExec = (args, cwd, options) => {
          spawns += 1;
          return systemGit(args, cwd, options);
        };

        const result = await inspectSshRemotesRecovery(countingGit, repoDir, names, "fetch");
        expect(result).toEqual(
          ok({
            remote: target,
            httpsUrl: "https://github.com/huntharo/web-frameworks.git",
            sshUrl: "git@github.com:huntharo/web-frameworks.git",
            pushUrlWillAlsoChange: true
          })
        );
        spawnsBySize.push(spawns);
      }

      // Strictly O(1): spawn count stays constant (<= 2) as remotes quadruple from 10 to 40.
      expect(spawnsBySize.every((count) => count <= 2)).toBe(true);
      expect(spawnsBySize[2]).toBe(spawnsBySize[0]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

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
// - `testSshRemoteRecovery` honors Git's SSH precedence (`GIT_SSH_COMMAND` ->
//   `core.sshCommand` -> `GIT_SSH` -> `ssh`) and case-sensitive variant rules
//   (`GIT_SSH_VARIANT` -> `ssh.variant` -> `auto`), appends OpenSSH options
//   only when safe, never masks malformed valueless config keys, and uses O(1)
//   Git spawns regardless of remote count (checked at n=10, 2n=20, 4n=40).
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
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
  resolveSshRecoveryEnv,
  SSH_RECOVERY_COMMAND,
  SSH_RECOVERY_OPENSSH_OPTIONS,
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
    if (cmd === "config" && a1 === "--null" && a2 === "--get-regexp") {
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

const SSH_TEST_STRIPPED_ENV_KEYS = new Set([
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "SSH_ASKPASS_REQUIRE"
]);

function cleanSshTestEnv(globalConfigPath: string): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (SSH_TEST_STRIPPED_ENV_KEYS.has(key.toUpperCase())) continue;
    next[key] = value;
  }
  next.GIT_CONFIG_NOSYSTEM = "1";
  next.GIT_CONFIG_GLOBAL = globalConfigPath;
  return next;
}

const toPosixPath = (p: string): string => p.replaceAll("\\", "/");
const quoteSh = (p: string): string => `'${p.replaceAll("'", "'\\''")}'`;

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

        const tested = await testSshRemoteRecovery(git, "/repo", expected, undefined, {});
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

  test("resolveSshRecoveryEnv honors Git SSH precedence, variant rules, and shell safety across arbitrary configs", () => {
    const shellCmds = fc.constantFrom(
      { raw: "", openSshAuto: false, appendSafe: false },
      { raw: "   ", openSshAuto: false, appendSafe: false },
      { raw: "/opt/homebrew/bin/ssh -i ~/.ssh/work", openSshAuto: true, appendSafe: true },
      { raw: "FOO=1 '/Applications/My Tools/ssh' -F /etc/ssh_config", openSshAuto: true, appendSafe: true },
      { raw: "FOO='a b' /usr/bin/ssh -v", openSshAuto: true, appendSafe: true },
      { raw: '"C:\\Program Files\\OpenSSH\\ssh.exe" -v', openSshAuto: true, appendSafe: true },
      { raw: "/Users/dev/.local/bin/riser", openSshAuto: false, appendSafe: true },
      { raw: "sh -c 'exec ssh \"$@\"' _", openSshAuto: false, appendSafe: true },
      { raw: "F'O'O=1 ssh", openSshAuto: false, appendSafe: true },
      { raw: "FOO\\=1 ssh", openSshAuto: false, appendSafe: true },
      { raw: "plink -batch", openSshAuto: false, appendSafe: true },
      { raw: "ssh -i key --", openSshAuto: true, appendSafe: false },
      { raw: "ssh -i key '--'", openSshAuto: true, appendSafe: false },
      { raw: "ssh -i key -- 2>/dev/null", openSshAuto: false, appendSafe: false },
      { raw: "(ssh -i key", openSshAuto: false, appendSafe: false },
      { raw: "ssh -i $(echo foo", openSshAuto: false, appendSafe: false },
      { raw: "ssh <<EOF", openSshAuto: false, appendSafe: false },
      { raw: "{ ssh -i key; }", openSshAuto: false, appendSafe: false },
      { raw: "if true; then ssh; fi", openSshAuto: false, appendSafe: false },
      { raw: "2>/dev/null", openSshAuto: false, appendSafe: false },
      { raw: "ssh -i `echo foo", openSshAuto: false, appendSafe: false },
      { raw: 'ssh -i "`echo foo`"', openSshAuto: false, appendSafe: false },
      { raw: 'ssh -i "unterminated', openSshAuto: true, appendSafe: false },
      { raw: "ssh -i key \\", openSshAuto: true, appendSafe: false },
      { raw: "ssh -i key;", openSshAuto: true, appendSafe: false },
      { raw: "ssh -i key &", openSshAuto: true, appendSafe: false },
      { raw: "ssh\n-i key", openSshAuto: true, appendSafe: false },
      { raw: 'echo "Host key verification failed." >&2; exit 1 #', openSshAuto: false, appendSafe: false },
      { raw: "FOO=1", openSshAuto: false, appendSafe: false }
    );
    const gitSshPaths = fc.constantFrom(
      { raw: "", openSshAuto: false, valid: false },
      { raw: "/usr/bin/ssh", openSshAuto: true, valid: true },
      { raw: "/Applications/My 'Tools'/ssh", openSshAuto: true, valid: true },
      { raw: "/tmp/$HOME/ssh", openSshAuto: true, valid: true },
      { raw: "C:\\Program Files\\OpenSSH\\ssh.exe", openSshAuto: true, valid: true },
      { raw: "C:\\Program Files\\PuTTY\\plink.exe", openSshAuto: false, valid: true },
      { raw: "/Users/dev/.local/bin/riser", openSshAuto: false, valid: true }
    );
    const variants = fc.option(
      fc.constantFrom(
        "auto",
        "AUTO",
        "ssh",
        "simple",
        "SIMPLE",
        "plink",
        "PLINK",
        "putty",
        "tortoiseplink",
        "",
        "custom"
      ),
      { nil: undefined }
    );
    const nonOpenSsh = new Set(["simple", "plink", "putty", "tortoiseplink"]);

    fc.assert(
      fc.property(
        fc.record({
          envCmd: fc.option(shellCmds, { nil: undefined }),
          cfgCmd: fc.option(shellCmds, { nil: undefined }),
          envGitSsh: fc.option(gitSshPaths, { nil: undefined }),
          envVariant: variants,
          cfgVariant: variants
        }),
        (s) => {
          const env: NodeJS.ProcessEnv = {};
          if (s.envCmd !== undefined) env.GIT_SSH_COMMAND = s.envCmd.raw;
          if (s.envGitSsh !== undefined) env.GIT_SSH = s.envGitSsh.raw;
          if (s.envVariant !== undefined) env.GIT_SSH_VARIANT = s.envVariant;

          const result = resolveSshRecoveryEnv({
            env,
            ...(s.cfgCmd !== undefined ? { coreSshCommand: s.cfgCmd.raw } : {}),
            ...(s.cfgVariant !== undefined ? { sshVariant: s.cfgVariant } : {})
          });

          // Non-interactive askpass guard is always present.
          expect(result.SSH_ASKPASS_REQUIRE).toBe("never");

          const effectiveVariant = s.envVariant ?? s.cfgVariant;
          const explicitOpenSsh =
            effectiveVariant !== undefined && effectiveVariant !== "auto"
              ? !nonOpenSsh.has(effectiveVariant)
              : null;

          if (s.envCmd !== undefined) {
            const shouldAppend =
              s.envCmd.appendSafe && (explicitOpenSsh ?? s.envCmd.openSshAuto);
            expect(result.GIT_SSH_COMMAND).toBe(
              shouldAppend ? `${s.envCmd.raw} ${SSH_RECOVERY_OPENSSH_OPTIONS}` : undefined
            );
          } else if (s.cfgCmd !== undefined) {
            const shouldAppend =
              s.cfgCmd.appendSafe && (explicitOpenSsh ?? s.cfgCmd.openSshAuto);
            expect(result.GIT_SSH_COMMAND).toBe(
              shouldAppend ? `${s.cfgCmd.raw} ${SSH_RECOVERY_OPENSSH_OPTIONS}` : undefined
            );
          } else if (s.envGitSsh !== undefined) {
            const shouldAppend =
              s.envGitSsh.valid && (explicitOpenSsh ?? s.envGitSsh.openSshAuto);
            if (!shouldAppend) {
              expect(result.GIT_SSH_COMMAND).toBeUndefined();
            } else {
              const quoted = `'${s.envGitSsh.raw.replaceAll("'", "'\\''")}'`;
              expect(result.GIT_SSH_COMMAND).toBe(`${quoted} ${SSH_RECOVERY_OPENSSH_OPTIONS}`);
            }
          } else {
            const shouldAppend = explicitOpenSsh ?? true;
            expect(result.GIT_SSH_COMMAND).toBe(
              shouldAppend ? SSH_RECOVERY_COMMAND : undefined
            );
          }
        }
      ),
      { numRuns: 300 }
    );
  });

  test("real-git oracle: testSshRemoteRecovery honors core.sshCommand, GIT_SSH_COMMAND, GIT_SSH, and ssh.variant", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-ssh-cmd-oracle-"));
    try {
      const helperPath = join(root, "record-ssh.cjs");
      const altHelperPath = join(root, "record-alt-ssh.cjs");
      const recordPath = join(root, "invocations.jsonl");
      const writeRecorder = (path: string, tag: string): void => {
        writeFileSync(
          path,
          [
            'const fs = require("node:fs");',
            "fs.appendFileSync(",
            `  ${JSON.stringify(recordPath)},`,
            `  JSON.stringify({ tag: ${JSON.stringify(tag)}, argv: process.argv.slice(2), askpassRequire: process.env.SSH_ASKPASS_REQUIRE ?? null }) + "\\n"`,
            ");",
            'process.stderr.write("Permission denied (publickey).\\n");',
            "process.exit(255);"
          ].join("\n"),
          "utf8"
        );
        if (process.platform !== "win32") chmodSync(path, 0o755);
      };
      writeRecorder(helperPath, "core");
      writeRecorder(altHelperPath, "env-cmd");

      const repoDir = join(root, "repo");
      const emptyCfg = join(root, "empty-gitconfig");
      writeFileSync(emptyCfg, "", "utf8");

      const baseEnv = cleanSshTestEnv(emptyCfg);
      const systemGit = createSystemGit({ env: baseEnv });
      await systemGit(["init", "-q", repoDir], root);
      await systemGit(
        ["remote", "add", "origin", "https://github.com/pwrdrvr/PwrGit.git"],
        repoDir
      );

      const inspected = await inspectSshRemoteRecovery(systemGit, repoDir, "origin");
      expect(inspected).toEqual(
        ok({
          remote: "origin",
          httpsUrl: "https://github.com/pwrdrvr/PwrGit.git",
          sshUrl: "git@github.com:pwrdrvr/PwrGit.git",
          pushUrlWillAlsoChange: true
        })
      );
      if (!inspected.ok || inspected.value === null) return;
      const target = inspected.value;

      const coreCommand = `${quoteSh(toPosixPath(process.execPath))} ${quoteSh(toPosixPath(helperPath))}`;
      const envCommand = `${quoteSh(toPosixPath(process.execPath))} ${quoteSh(toPosixPath(altHelperPath))}`;

      const readLastRecord = (): {
        tag: string;
        argv: string[];
        askpassRequire: string | null;
      } => {
        const lines = readFileSync(recordPath, "utf8").trim().split("\n").filter(Boolean);
        return JSON.parse(lines[lines.length - 1]!) as {
          tag: string;
          argv: string[];
          askpassRequire: string | null;
        };
      };

      const expectedOpenSshFlags = [
        "-oBatchMode=yes",
        "-oNumberOfPasswordPrompts=0",
        "-oConnectTimeout=10",
        "-oConnectionAttempts=1"
      ];

      // 1. core.sshCommand + ssh.variant = ssh (e.g., Riser): helper runs WITH OpenSSH options.
      await systemGit(["config", "core.sshCommand", coreCommand], repoDir);
      await systemGit(["config", "ssh.variant", "ssh"], repoDir);
      const r1 = await testSshRemoteRecovery(systemGit, repoDir, target, undefined, baseEnv);
      expect(r1).toMatchObject({ ok: false, error: { code: "ssh_authentication_failed" } });
      expect(readLastRecord()).toMatchObject({
        tag: "core",
        askpassRequire: "never"
      });
      expect(readLastRecord().argv.slice(0, 4)).toEqual(expectedOpenSshFlags);

      // 2. Non-OpenSSH variants and auto on unrecognized binary: helper runs WITHOUT OpenSSH options.
      for (const variant of ["simple", "plink", "tortoiseplink", "auto"] as const) {
        await systemGit(["config", "ssh.variant", variant], repoDir);
        const r = await testSshRemoteRecovery(systemGit, repoDir, target, undefined, baseEnv);
        expect(r).toMatchObject({ ok: false, error: { code: "ssh_authentication_failed" } });
        const rec = readLastRecord();
        expect(rec.tag).toBe("core");
        expect(rec.askpassRequire).toBe("never");
        expect(rec.argv).not.toContain("-oBatchMode=yes");
        if (variant === "tortoiseplink") {
          expect(rec.argv).toContain("-batch");
        }
      }

      // 3. GIT_SSH_COMMAND in env overrides core.sshCommand.
      await systemGit(["config", "ssh.variant", "ssh"], repoDir);
      const envWithCmd: NodeJS.ProcessEnv = {
        ...cleanSshTestEnv(emptyCfg),
        GIT_SSH_COMMAND: envCommand,
        GIT_SSH_VARIANT: "ssh"
      };
      const gitWithCmd = createSystemGit({ env: envWithCmd });
      const r3 = await testSshRemoteRecovery(gitWithCmd, repoDir, target, undefined, envWithCmd);
      expect(r3).toMatchObject({ ok: false, error: { code: "ssh_authentication_failed" } });
      const rec3 = readLastRecord();
      expect(rec3.tag).toBe("env-cmd");
      expect(rec3.argv.slice(0, 4)).toEqual(expectedOpenSshFlags);

      // 4. GIT_SSH with spaces, quotes, and `$` in path (POSIX executable script).
      if (process.platform !== "win32") {
        await systemGit(["config", "--unset-all", "core.sshCommand"], repoDir);
        await systemGit(["config", "--unset-all", "ssh.variant"], repoDir);
        const trickyDir = join(root, "dir with space 'quote' $var");
        mkdirSync(trickyDir, { recursive: true });
        const sshBin = join(trickyDir, "ssh");
        writeFileSync(
          sshBin,
          `#!/bin/sh\nexec ${quoteSh(process.execPath)} ${quoteSh(helperPath)} "$@"\n`,
          "utf8"
        );
        chmodSync(sshBin, 0o755);
        const envWithGitSsh: NodeJS.ProcessEnv = {
          ...cleanSshTestEnv(emptyCfg),
          GIT_SSH: sshBin
        };
        const gitWithSsh = createSystemGit({ env: envWithGitSsh });
        const r4 = await testSshRemoteRecovery(gitWithSsh, repoDir, target, undefined, envWithGitSsh);
        expect(r4).toMatchObject({ ok: false, error: { code: "ssh_authentication_failed" } });
        const rec4 = readLastRecord();
        expect(rec4.tag).toBe("core");
        expect(rec4.argv.slice(0, 4)).toEqual(expectedOpenSshFlags);
      }

      // 5. A malformed valueless local `core.sshCommand` must not be masked by a
      //    valid global `core.sshCommand` via injected GIT_SSH_COMMAND.
      const globalCfg = join(root, "global-with-ssh.gitconfig");
      await systemGit(["config", "--file", globalCfg, "core.sshCommand", coreCommand], root);
      await systemGit(["config", "--file", globalCfg, "ssh.variant", "ssh"], root);
      const brokenRepo = join(root, "broken-repo");
      const brokenEnv = cleanSshTestEnv(globalCfg);
      const brokenGit = createSystemGit({ env: brokenEnv });
      await brokenGit(["init", "-q", brokenRepo], root);
      await brokenGit(
        ["remote", "add", "origin", "https://github.com/pwrdrvr/PwrGit.git"],
        brokenRepo
      );
      appendFileSync(join(brokenRepo, ".git", "config"), "\n[core]\n\tsshCommand\n", "utf8");
      const countBefore = readFileSync(recordPath, "utf8").trim().split("\n").filter(Boolean).length;
      const r5 = await testSshRemoteRecovery(brokenGit, brokenRepo, target, undefined, brokenEnv);
      expect(r5).toMatchObject({ ok: false, error: { code: "ssh_test_failed" } });
      const countAfter = readFileSync(recordPath, "utf8").trim().split("\n").filter(Boolean).length;
      expect(countAfter).toBe(countBefore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("scaling probe (real git): testSshRemoteRecovery uses O(1) Git spawns across n=10, 2n=20, 4n=40 remotes", async () => {
    const root = mkdtempSync(join(tmpdir(), "pwrgit-ssh-test-scale-"));
    try {
      const helperPath = join(root, "fast-ssh.cjs");
      writeFileSync(
        helperPath,
        'process.stderr.write("Permission denied (publickey).\\n");\nprocess.exit(255);\n',
        "utf8"
      );
      if (process.platform !== "win32") chmodSync(helperPath, 0o755);

      const emptyCfg = join(root, "empty-gitconfig");
      writeFileSync(emptyCfg, "", "utf8");
      const baseEnv = cleanSshTestEnv(emptyCfg);
      const coreCommand = `${quoteSh(toPosixPath(process.execPath))} ${quoteSh(toPosixPath(helperPath))}`;

      const target: SshRemoteRecovery = {
        remote: "origin",
        httpsUrl: "https://github.com/pwrdrvr/PwrGit.git",
        sshUrl: "git@github.com:pwrdrvr/PwrGit.git",
        pushUrlWillAlsoChange: true
      };

      const systemGit = createSystemGit({ env: baseEnv });
      const configSpawns: number[] = [];
      const envShortCircuitSpawns: number[] = [];

      for (const n of [10, 20, 40]) {
        const repoDir = join(root, `repo-${n}`);
        await systemGit(["init", "-q", repoDir], root);
        const peerSections = [
          `[remote "origin"]\n\turl = ${target.httpsUrl}\n`
        ];
        for (let i = 1; i < n; i += 1) {
          peerSections.push(
            `[remote "peer-${i}"]\n\turl = git@github.com:acme/peer-${i}.git\n`
          );
        }
        appendFileSync(join(repoDir, ".git", "config"), `\n${peerSections.join("")}`, "utf8");
        await systemGit(["config", "core.sshCommand", coreCommand], repoDir);
        await systemGit(["config", "ssh.variant", "ssh"], repoDir);

        let spawns = 0;
        const countingGit: GitExec = (args, cwd, options) => {
          spawns += 1;
          return systemGit(args, cwd, options);
        };
        const rConfig = await testSshRemoteRecovery(countingGit, repoDir, target, undefined, baseEnv);
        expect(rConfig).toMatchObject({ ok: false, error: { code: "ssh_authentication_failed" } });
        configSpawns.push(spawns);

        spawns = 0;
        const envOverride: NodeJS.ProcessEnv = {
          ...baseEnv,
          GIT_SSH_COMMAND: coreCommand,
          GIT_SSH_VARIANT: "ssh"
        };
        const envGit = createSystemGit({ env: envOverride });
        const countingEnvGit: GitExec = (args, cwd, options) => {
          spawns += 1;
          return envGit(args, cwd, options);
        };
        const rEnv = await testSshRemoteRecovery(countingEnvGit, repoDir, target, undefined, envOverride);
        expect(rEnv).toMatchObject({ ok: false, error: { code: "ssh_authentication_failed" } });
        envShortCircuitSpawns.push(spawns);
      }

      // Strictly O(1) across 4x remote growth:
      // 4 spawns with git config read (get-url, pushurl, config ssh, ls-remote)
      // 3 spawns when GIT_SSH_COMMAND + GIT_SSH_VARIANT short-circuit config read.
      expect(configSpawns).toEqual([4, 4, 4]);
      expect(envShortCircuitSpawns).toEqual([3, 3, 3]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

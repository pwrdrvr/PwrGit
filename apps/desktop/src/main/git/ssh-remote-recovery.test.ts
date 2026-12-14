import { describe, expect, it, vi } from "vitest";
import {
  err,
  ok,
  type PwrGitError,
  type SshRemoteRecovery
} from "@pwrgit/shared";
import type { GitExec, GitOutput } from "./dugite";
import {
  applySshRemoteRecovery,
  githubHttpsToSsh,
  inspectSshPushRecovery,
  inspectSshRemoteRecovery,
  resolveSshRecoveryEnv,
  SSH_RECOVERY_COMMAND,
  SSH_RECOVERY_OPENSSH_OPTIONS,
  testSshRemoteRecovery
} from "./ssh-remote-recovery";

function output(
  stdout = "",
  exitCode = 0,
  stderr = ""
): ReturnType<GitExec> {
  return Promise.resolve(ok({ stdout, stderr, exitCode } satisfies GitOutput));
}

const recovery: SshRemoteRecovery = {
  remote: "origin",
  httpsUrl: "https://github.com/pwrdrvr/PwrAgent.git",
  sshUrl: "git@github.com:pwrdrvr/PwrAgent.git",
  pushUrlWillAlsoChange: true
};

function configuredGit(
  options: {
    explicitPushUrl?: string;
    /** `branch.main.pushRemote`. */
    pushRemote?: string;
    /** `remote.pushDefault`. */
    pushDefault?: string;
    /** `core.sshCommand`. */
    coreSshCommand?: string;
    /** `ssh.variant`. */
    sshVariant?: string;
  } = {}
): GitExec {
  // `git config --get` of an unset key exits 1 with no output.
  const configValue = (value: string | undefined) =>
    value === undefined ? output("", 1) : output(`${value}\n`);
  return vi.fn((args) => {
    const command = args.join(" ");
    if (command === "branch --show-current") return output("main\n");
    if (command === "config --get branch.main.remote") return output("origin\n");
    if (command === "config --get branch.main.pushRemote") {
      return configValue(options.pushRemote);
    }
    if (command === "config --get remote.pushDefault") {
      return configValue(options.pushDefault);
    }
    if (command === "config --null --get-regexp ^(core\\.sshcommand|ssh\\.variant)$") {
      const records: string[] = [];
      if (options.coreSshCommand !== undefined) {
        records.push(`core.sshcommand\n${options.coreSshCommand}\0`);
      }
      if (options.sshVariant !== undefined) {
        records.push(`ssh.variant\n${options.sshVariant}\0`);
      }
      return records.length === 0 ? output("", 1) : output(records.join(""));
    }
    if (command === "remote get-url origin") return output(`${recovery.httpsUrl}\n`);
    if (args[0] === "remote" && args[1] === "get-url") {
      return output("", 2, `error: No such remote '${args[2]}'\n`);
    }
    if (command === "config --get-all remote.origin.pushurl") {
      return options.explicitPushUrl === undefined
        ? output("", 1)
        : output(`${options.explicitPushUrl}\n`);
    }
    if (command === `ls-remote --symref ${recovery.sshUrl} HEAD`) {
      return output("ref: refs/heads/main\tHEAD\n");
    }
    if (command === `remote set-url origin ${recovery.sshUrl}`) return output();
    throw new Error(`unexpected git command: ${command}`);
  });
}

describe("GitHub SSH remote recovery", () => {
  it("converts only credential-free github.com HTTPS repository URLs", () => {
    expect(githubHttpsToSsh("https://github.com/pwrdrvr/PwrAgent.git")).toBe(
      "git@github.com:pwrdrvr/PwrAgent.git"
    );
    expect(githubHttpsToSsh("https://github.com/pwrdrvr/PwrAgent/")).toBe(
      "git@github.com:pwrdrvr/PwrAgent.git"
    );
    expect(githubHttpsToSsh("http://github.com/pwrdrvr/PwrAgent.git")).toBeNull();
    expect(githubHttpsToSsh("https://token@github.com/pwrdrvr/PwrAgent.git")).toBeNull();
    expect(githubHttpsToSsh("https://example.com/pwrdrvr/PwrAgent.git")).toBeNull();
  });

  it("inspects the checked-out branch without contacting a remote", async () => {
    const git = configuredGit();

    await expect(inspectSshRemoteRecovery(git, "/repo")).resolves.toEqual(
      ok(recovery)
    );
    expect(vi.mocked(git).mock.calls.flatMap(([args]) => args)).not.toContain(
      "ls-remote"
    );
  });

  it("offers a failed push the same recovery when the push travels by that URL", async () => {
    await expect(
      inspectSshPushRecovery(configuredGit(), "/repo")
    ).resolves.toEqual(ok(recovery));
    // Naming the upstream remote explicitly is the same route.
    await expect(
      inspectSshPushRecovery(configuredGit({ pushRemote: "origin" }), "/repo")
    ).resolves.toEqual(ok(recovery));
  });

  it("offers a failed push nothing when the change would not reach it", async () => {
    // A separate push URL stays HTTPS after the change.
    await expect(
      inspectSshPushRecovery(
        configuredGit({
          explicitPushUrl: "https://github.com/pwrdrvr/PwrAgent.git"
        }),
        "/repo"
      )
    ).resolves.toEqual(ok(null));
    // A push remote other than the upstream is a different URL altogether.
    await expect(
      inspectSshPushRecovery(configuredGit({ pushRemote: "fork" }), "/repo")
    ).resolves.toEqual(ok(null));
    await expect(
      inspectSshPushRecovery(configuredGit({ pushDefault: "fork" }), "/repo")
    ).resolves.toEqual(ok(null));
    // The branch's own push remote outranks the repository default.
    await expect(
      inspectSshPushRecovery(
        configuredGit({ pushRemote: "origin", pushDefault: "fork" }),
        "/repo"
      )
    ).resolves.toEqual(ok(recovery));
  });

  it("recovers the pushRemote in a triangular fork workflow where branch.remote is SSH", async () => {
    const git: GitExec = vi.fn((args) => {
      const command = args.join(" ");
      if (command === "branch --show-current") return output("master\n");
      if (command === "config --get branch.master.pushRemote") return output("origin\n");
      if (command === "remote get-url origin") return output(`${recovery.httpsUrl}\n`);
      if (command === "config --get-all remote.origin.pushurl") return output("", 1);
      throw new Error(`unexpected git command: ${command}`);
    });

    await expect(inspectSshPushRecovery(git, "/repo")).resolves.toEqual(ok(recovery));
  });

  it("tests SSH with ignored prompts without fetching or changing refs", async () => {
    const git = configuredGit();

    await expect(
      testSshRemoteRecovery(git, "/repo", recovery, undefined, {})
    ).resolves.toEqual(ok(undefined));
    const testCall = vi
      .mocked(git)
      .mock.calls.find(([args]) => args[0] === "ls-remote");
    expect(testCall).toEqual([
      ["ls-remote", "--symref", recovery.sshUrl, "HEAD"],
      "/repo",
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        killSignal: "SIGKILL",
        env: {
          SSH_ASKPASS_REQUIRE: "never",
          GIT_SSH_COMMAND: SSH_RECOVERY_COMMAND
        }
      })
    ]);
    expect(vi.mocked(git).mock.calls.some(([args]) => args[0] === "fetch")).toBe(
      false
    );
  });

  it("honors core.sshCommand with ssh.variant=ssh (e.g. Riser) instead of forcing bare ssh", async () => {
    const git = configuredGit({
      coreSshCommand: "/Users/dev/.local/bin/riser",
      sshVariant: "ssh"
    });

    await expect(
      testSshRemoteRecovery(git, "/repo", recovery, undefined, {})
    ).resolves.toEqual(ok(undefined));
    const testCall = vi
      .mocked(git)
      .mock.calls.find(([args]) => args[0] === "ls-remote");
    expect(testCall?.[2]?.env).toEqual({
      SSH_ASKPASS_REQUIRE: "never",
      GIT_SSH_COMMAND: `/Users/dev/.local/bin/riser ${SSH_RECOVERY_OPENSSH_OPTIONS}`
    });
  });

  it("honors GIT_SSH_COMMAND over core.sshCommand and skips git config when both env vars are set", async () => {
    const git = configuredGit({
      coreSshCommand: "/ignored/core-ssh",
      sshVariant: "simple"
    });

    await expect(
      testSshRemoteRecovery(git, "/repo", recovery, undefined, {
        GIT_SSH_COMMAND: "/custom/riser --profile work",
        GIT_SSH_VARIANT: "ssh"
      })
    ).resolves.toEqual(ok(undefined));
    expect(
      vi.mocked(git).mock.calls.some(
        ([args]) => args[0] === "config" && args[1] === "--null"
      )
    ).toBe(false);
    const testCall = vi
      .mocked(git)
      .mock.calls.find(([args]) => args[0] === "ls-remote");
    expect(testCall?.[2]?.env).toEqual({
      SSH_ASKPASS_REQUIRE: "never",
      GIT_SSH_COMMAND: `/custom/riser --profile work ${SSH_RECOVERY_OPENSSH_OPTIONS}`
    });
  });

  it("resolves OpenSSH, custom wrappers, GIT_SSH, and non-OpenSSH variants safely", () => {
    // Homebrew OpenSSH in core.sshCommand auto-detects as OpenSSH.
    expect(
      resolveSshRecoveryEnv({
        coreSshCommand: "/opt/homebrew/bin/ssh -i ~/.ssh/work"
      })
    ).toEqual({
      SSH_ASKPASS_REQUIRE: "never",
      GIT_SSH_COMMAND: `/opt/homebrew/bin/ssh -i ~/.ssh/work ${SSH_RECOVERY_OPENSSH_OPTIONS}`
    });

    // Windows OpenSSH path inside double quotes auto-detects as OpenSSH.
    expect(
      resolveSshRecoveryEnv({
        coreSshCommand: '"C:\\Program Files\\OpenSSH\\ssh.exe" -i key'
      })
    ).toEqual({
      SSH_ASKPASS_REQUIRE: "never",
      GIT_SSH_COMMAND: `"C:\\Program Files\\OpenSSH\\ssh.exe" -i key ${SSH_RECOVERY_OPENSSH_OPTIONS}`
    });

    // GIT_SSH with spaces and quotes is POSIX-quoted when OpenSSH.
    expect(
      resolveSshRecoveryEnv({
        env: { GIT_SSH: "/Applications/My 'Tools'/ssh" }
      })
    ).toEqual({
      SSH_ASKPASS_REQUIRE: "never",
      GIT_SSH_COMMAND: `'/Applications/My '\\''Tools'\\''/ssh' ${SSH_RECOVERY_OPENSSH_OPTIONS}`
    });

    // PuTTY/plink in GIT_SSH stays untouched (no GIT_SSH_COMMAND override).
    expect(
      resolveSshRecoveryEnv({
        env: { GIT_SSH: "C:\\Program Files\\PuTTY\\plink.exe" }
      })
    ).toEqual({
      SSH_ASKPASS_REQUIRE: "never"
    });

    // Non-OpenSSH variants and unsafe shell syntax leave GIT_SSH_COMMAND unset.
    for (const config of [
      { coreSshCommand: "/Users/dev/.local/bin/riser" },
      { coreSshCommand: "ssh -i key", sshVariant: "simple" },
      { coreSshCommand: "ssh -i key", sshVariant: "plink" },
      { coreSshCommand: "ssh -i key --", sshVariant: "ssh" },
      { coreSshCommand: "ssh -i key '--'", sshVariant: "ssh" },
      { coreSshCommand: "ssh -i key -- 2>/dev/null", sshVariant: "ssh" },
      { coreSshCommand: "(ssh -i key", sshVariant: "ssh" },
      { coreSshCommand: "ssh -i $(echo foo", sshVariant: "ssh" },
      { coreSshCommand: "ssh <<EOF", sshVariant: "ssh" },
      { coreSshCommand: "{ ssh -i key; }", sshVariant: "ssh" },
      { coreSshCommand: "if true; then ssh; fi", sshVariant: "ssh" },
      { coreSshCommand: "2>/dev/null", sshVariant: "ssh" },
      { coreSshCommand: "ssh -i `echo foo", sshVariant: "ssh" },
      { coreSshCommand: 'ssh -i "unterminated', sshVariant: "ssh" },
      { coreSshCommand: "ssh -i key;", sshVariant: "ssh" },
      { coreSshCommand: "ssh\n-i key", sshVariant: "ssh" },
      { env: { GIT_SSH_COMMAND: 'echo "Host key verification failed." >&2; exit 1 #' }, sshVariant: "ssh" },
      { env: { GIT_SSH_COMMAND: "" } }
    ]) {
      expect(resolveSshRecoveryEnv(config)).toEqual({
        SSH_ASKPASS_REQUIRE: "never"
      });
    }

    // Quoted or escaped `=` before ssh is a command name, not an env assignment.
    expect(resolveSshRecoveryEnv({ coreSshCommand: "F'O'O=1 ssh" })).toEqual({
      SSH_ASKPASS_REQUIRE: "never"
    });
    expect(resolveSshRecoveryEnv({ coreSshCommand: "FOO\\=1 ssh" })).toEqual({
      SSH_ASKPASS_REQUIRE: "never"
    });

    // Windows case-insensitive env lookup and duplicate-key clearing.
    expect(
      resolveSshRecoveryEnv({
        env: {
          Git_Ssh_Command: "/Users/dev/.local/bin/riser",
          git_ssh_variant: "ssh",
          ssh_askpass_require: "force"
        },
        caseInsensitiveEnv: true
      })
    ).toEqual({
      SSH_ASKPASS_REQUIRE: "never",
      ssh_askpass_require: undefined,
      GIT_SSH_COMMAND: `/Users/dev/.local/bin/riser ${SSH_RECOVERY_OPENSSH_OPTIONS}`,
      Git_Ssh_Command: undefined
    });
  });

  it("does not mask a valueless local core.sshCommand with a lower-precedence value", async () => {
    const base = configuredGit();
    const git: GitExec = vi.fn((args, cwd, options) => {
      if (args.join(" ") === "config --null --get-regexp ^(core\\.sshcommand|ssh\\.variant)$") {
        return output("core.sshcommand\n/usr/bin/ssh\0ssh.variant\nssh\0core.sshcommand\0");
      }
      return base(args, cwd, options);
    });

    await expect(
      testSshRemoteRecovery(git, "/repo", recovery, undefined, {})
    ).resolves.toEqual(ok(undefined));
    const testCall = vi
      .mocked(git)
      .mock.calls.find(([args]) => args[0] === "ls-remote");
    expect(testCall?.[2]?.env).toEqual({
      SSH_ASKPASS_REQUIRE: "never"
    });
  });

  it("rejects a stale or renderer-modified candidate before network access", async () => {
    const git = configuredGit();

    const result = await testSshRemoteRecovery(git, "/repo", {
      ...recovery,
      sshUrl: "git@example.com:someone/else.git"
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "remote_changed" }
    });
    expect(vi.mocked(git).mock.calls.some(([args]) => args[0] === "ls-remote")).toBe(
      false
    );
  });

  it("bounds a silent SSH probe", async () => {
    vi.useFakeTimers();
    const base = configuredGit();
    const git: GitExec = vi.fn((args, cwd, options) => {
      if (args[0] !== "ls-remote") return base(args, cwd, options);
      return new Promise<Awaited<ReturnType<GitExec>>>((resolve) => {
        options?.signal?.addEventListener(
          "abort",
          () => resolve(err(options.signal?.reason as PwrGitError)),
          { once: true }
        );
      });
    });

    const pending = testSshRemoteRecovery(git, "/repo", recovery, 250, {});
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: "ssh_test_timed_out" }
    });
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("changes only the fetch URL and preserves an explicit push URL", async () => {
    const git = configuredGit({
      explicitPushUrl: "git@github.com:pwrdrvr/PwrAgent-write.git"
    });
    const reviewed = { ...recovery, pushUrlWillAlsoChange: false };

    await expect(
      applySshRemoteRecovery(git, "/repo", reviewed)
    ).resolves.toEqual(ok(undefined));
    expect(git).toHaveBeenCalledWith(
      ["remote", "set-url", "origin", recovery.sshUrl],
      "/repo"
    );
    expect(
      vi.mocked(git).mock.calls.some(
        ([args]) =>
          args.includes("--push") ||
          (args.includes("pushurl") && args.includes("--replace-all"))
      )
    ).toBe(false);
  });
});

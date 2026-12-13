import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PwrGitError } from "@pwrgit/shared";
import {
  activeGitPath,
  configureBundledGitConfig,
  execGit,
  execGitRecords,
  gitExecutionEnvironment,
  gitProcessInvocation,
  noteGitReflinkSupport,
  sanitizeGitLogDetail,
  sanitizeGitOutput,
  useInstalledGit,
  useReflinkCheckout
} from "./dugite";

describe("gitExecutionEnvironment", () => {
  it("disables terminal credentials while preserving caller overlays", () => {
    expect(
      gitExecutionEnvironment({
        GIT_OPTIONAL_LOCKS: "0",
        CUSTOM_SETTING: "kept"
      })
    ).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "Never",
      GIT_OPTIONAL_LOCKS: "0",
      CUSTOM_SETTING: "kept"
    });
  });

  it("does not let caller overrides re-enable credential prompts", () => {
    expect(
      gitExecutionEnvironment({
        GIT_TERMINAL_PROMPT: "1",
        GCM_INTERACTIVE: "Auto"
      })
    ).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "Never"
    });
  });
});

describe("gitProcessInvocation", () => {
  it("uses git -C without inheriting a deletable worktree as native cwd", () => {
    const worktree = join(tmpdir(), "fixture", "worktree");

    expect(gitProcessInvocation(["status", "--short"], worktree)).toEqual({
      args: ["-C", worktree, "status", "--short"],
      processCwd: tmpdir()
    });
  });
});

describe("copy-on-write checkout", () => {
  const worktree = join(tmpdir(), "fixture", "worktree");
  const capable = { checkout: true, reshare: true };
  const systemConfig = (): string => readFileSync(gitExecutionEnvironment().GIT_CONFIG_SYSTEM ?? "", "utf8");

  it("reaches the bundle through PwrGit's system config, off included, and never as -c", () => {
    const directory = mkdtempSync(join(tmpdir(), "pwrgit-gitconfig-"));
    try {
      configureBundledGitConfig(directory);
      noteGitReflinkSupport(activeGitPath(), "git version 2.56.0-dev-pwrgit.2", capable);
      useReflinkCheckout(true);
      expect(systemConfig()).toContain("[checkout]\n\treflink = true\n");
      expect(gitProcessInvocation(["switch", "x"], worktree).args[0]).toBe("-C");
      // Off is written as false: the runtime .2 payload's own config says true.
      useReflinkCheckout(false);
      expect(systemConfig()).toContain("[checkout]\n\treflink = false\n");
      // A Git without support is never told to clone.
      useReflinkCheckout(true);
      noteGitReflinkSupport(activeGitPath(), "git version 2.56.0", { checkout: false, reshare: false });
      expect(systemConfig()).toContain("reflink = false");
    } finally {
      configureBundledGitConfig(null);
      useReflinkCheckout(false);
      noteGitReflinkSupport("/nowhere", null, { checkout: false, reshare: false });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("prefixes -c checkout.reflink=true for an installed Git only while on and capable", () => {
    const installed = join(tmpdir(), "fixture", "bin", "git");
    try {
      useInstalledGit(installed);
      noteGitReflinkSupport(installed, "git version 2.56.0-dev-pwrgit.2", capable);
      useReflinkCheckout(true);
      expect(gitProcessInvocation(["switch", "x"], worktree).args).toEqual([
        "-c", "checkout.reflink=true", "-C", worktree, "switch", "x"
      ]);
      // Off passes nothing: an installed Git's own config decides.
      useReflinkCheckout(false);
      expect(gitProcessInvocation(["switch", "x"], worktree).args[0]).toBe("-C");
      // A probe of some other Git says nothing about the one in use.
      useReflinkCheckout(true);
      noteGitReflinkSupport("/elsewhere/git", "git version 2.56.0-dev-pwrgit.2", capable);
      expect(gitProcessInvocation(["switch", "x"], worktree).args[0]).toBe("-C");
    } finally {
      useInstalledGit(null);
      useReflinkCheckout(false);
      noteGitReflinkSupport("/nowhere", null, { checkout: false, reshare: false });
    }
  });
});

describe("execGit aborts", () => {
  it("preserves the typed abort reason instead of reporting spawn_failed", async () => {
    const timeout: PwrGitError = {
      kind: "remote",
      code: "pull_stalled",
      message: "Pull stopped during fetching after 15m 0s."
    };
    const controller = new AbortController();
    controller.abort(timeout);

    await expect(
      execGit(["status"], "/unused", { signal: controller.signal })
    ).resolves.toEqual({ ok: false, error: timeout });
  });
});

describe("execGitRecords", () => {
  it("discards ordinary records and stops after the bounded match count", async () => {
    const repo = mkdtempSync(join(tmpdir(), "pwrgit-record-stream-"));
    try {
      execFileSync("git", ["-C", repo, "init", "-b", "main"]);
      for (let index = 0; index < 100; index += 1) {
        writeFileSync(join(repo, `ordinary-${index}.txt`), "ordinary\n");
      }
      // Staging the LF fixtures should not warn about Windows checkout conversion.
      execFileSync("git", ["-C", repo, "-c", "core.autocrlf=false", "add", "."]);
      for (const path of ["modules/a", "modules/b"]) {
        execFileSync("git", ["-C", repo, "update-index", "--add", "--cacheinfo", `160000,${"a".repeat(40)},${path}`]);
      }

      const result = await execGitRecords(
        ["ls-files", "--stage", "-z"],
        repo,
        {
          maxRecords: 1,
          maxChars: 64_000,
          matches: (record) => record.startsWith("160000 ")
        }
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.records).toHaveLength(1);
      expect(result.value.records[0]).toMatch(/^160000 /);
      expect(result.value.truncated).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("sanitizeGitLogDetail", () => {
  it("redacts common URL, header, query, and GitHub token credentials", () => {
    const detail = sanitizeGitLogDetail(
      "fatal: https://harold:secret@example.com/repo?token=abc123\n" +
        "Authorization: Bearer secret\n" +
        "ghp_1234567890abcdef"
    );

    expect(detail).toContain("https://[redacted]@example.com/repo");
    expect(detail).toContain("token=[redacted]");
    expect(detail).toContain("Authorization: [redacted]");
    expect(detail).toContain("[redacted credential]");
    expect(detail).not.toContain("secret");
    expect(detail).not.toContain("1234567890abcdef");
  });

  it("preserves line breaks and strips ANSI/CR progress in sanitizeGitOutput while redacting credentials", () => {
    const output = sanitizeGitOutput(
      "Receiving objects: 50%\r\u001b[31mfatal: Authentication failed for 'https://harold@corp.com:p@ss@example.com/repo?token=abc123'\u001b[K\u001b[0m\n" +
        "remote: glpat-1234567890abcdef\n" +
        "Authorization: Bearer topsecretvalue\n" +
        "no such identity: /Users/example/.ssh/id_ed25519: No such file or directory\n" +
        "git@github.com: Permission denied (publickey).\n"
    );

    expect(output).toBe(
      [
        "fatal: Authentication failed for 'https://[redacted]@example.com/repo?token=[redacted]'",
        "remote: [redacted credential]",
        "Authorization: [redacted]",
        "no such identity: /Users/example/.ssh/id_ed25519: No such file or directory",
        "git@github.com: Permission denied (publickey)."
      ].join("\n")
    );
    expect(sanitizeGitOutput("\r\n\u001b[K   \r\n")).toBe("");
  });
});

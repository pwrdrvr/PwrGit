import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "@pwrgit/mcp-server";
import { _resetLogsForTests, readLogSnapshot } from "../logs";
import { withResourceSource } from "../diagnostics/resource-usage";
import { execGit, execGitBinary, execGitRecords } from "./dugite";
import {
  DEFAULT_GIT_LAUNCH_MAX_LAUNCHES,
  formatGitLaunchCircuitLogPayload,
  GitLaunchCircuitBreaker,
  gitLaunchCircuitBreaker,
  isGitLaunchCircuitOpenError,
  sanitizeGitArgsForLog,
  type GitLaunchCircuitLogDetails
} from "./git-launch-circuit-breaker";
import { verifyManagedRuntime } from "./managed/verify-runtime";
import { probeGitRuntime } from "./runtime-status";

afterEach(() => {
  gitLaunchCircuitBreaker.reset();
  _resetLogsForTests();
});

describe("GitLaunchCircuitBreaker", () => {
  it("trips at ceiling, preserves trip window mid-cooldown, rate-limits error logs, and recovers cleanly after cooldown", () => {
    let now = 1_000;
    const logs: GitLaunchCircuitLogDetails[] = [];
    const breaker = new GitLaunchCircuitBreaker({
      maxLaunches: 4,
      windowMs: 2_000,
      cooldownMs: 5_000,
      logIntervalMs: 2_000,
      now: () => now,
      onLog: (d) => logs.push(d)
    });

    // Happy path: 4 launches admitted, 0 logs emitted.
    breaker.admit({ cwd: "/repo/a", args: ["rev-parse", "HEAD"], purpose: "bulk-pull" });
    breaker.admit({ cwd: "/repo/a", args: ["rev-parse", "HEAD"], purpose: "bulk-pull" });
    breaker.admit({ cwd: "/repo/b", args: ["config", "--list"], purpose: "visible-refresh" });
    breaker.admit({ cwd: "/repo/a", args: ["status", "--porcelain"], purpose: "bulk-pull" });
    expect(logs).toHaveLength(0);
    expect(breaker.status()).toEqual({
      open: false,
      retryAfterMs: 0,
      windowLaunches: 4,
      totalTrips: 0,
      suppressedSinceOpen: 0
    });

    // 5th launch inside window trips the breaker.
    function triggerStormCaller(): void {
      breaker.admit({
        cwd: "/repo/storm",
        args: ["-c", "http.extraheader=Authorization: Bearer s3cr3t", "fetch", "https://u:pw@host/r.git"],
        purpose: "remote-check"
      });
    }
    expect(() => triggerStormCaller()).toThrowError(/circuit breaker is open/i);
    expect(logs).toHaveLength(1);
    const openLog = logs[0]!;
    expect(openLog.event).toBe("opened");
    expect(openLog.windowLaunches).toBe(4);
    expect(openLog.launchesPerSecond).toBe(2);
    expect(openLog.totalTrips).toBe(1);
    expect(openLog.suppressedSinceOpen).toBe(1);
    expect(openLog.distinctCwds).toBe(2);
    expect(openLog.topCwds?.[0]).toEqual({ cwd: "/repo/a", count: 3 });
    expect(openLog.startsByPurpose).toEqual({ "bulk-pull": 3, "visible-refresh": 1 });
    expect(openLog.startsByCommand).toEqual({ "rev-parse": 2, config: 1, status: 1 });
    expect(openLog.trigger?.cwd).toBe("/repo/storm");
    expect(openLog.trigger?.command).toBe("fetch");
    expect(openLog.trigger?.args.join(" ")).not.toContain("s3cr3t");
    expect(openLog.trigger?.args.join(" ")).not.toContain("pw");
    expect(openLog.stack?.some((frame) => frame.includes("triggerStormCaller"))).toBe(true);

    // Mid-cooldown: even past windowMs (2,000ms), status() preserves the trip window!
    now += 3_000;
    const midStatus = breaker.status();
    expect(midStatus.open).toBe(true);
    expect(midStatus.windowLaunches).toBe(4);
    expect(midStatus.retryAfterMs).toBe(2_000);

    // Rapid suppressed calls within logIntervalMs do not spam logs; after logIntervalMs, one still-open log fires.
    expect(() => breaker.admit({ cwd: "/repo/storm", args: ["status"], purpose: "remote-check" })).toThrow();
    expect(logs).toHaveLength(2);
    expect(logs[1]!.event).toBe("still-open");
    for (let i = 0; i < 20; i++) {
      now += 10;
      expect(() => breaker.admit({ cwd: "/repo/storm", args: ["status"], purpose: "remote-check" })).toThrow();
    }
    expect(logs).toHaveLength(2); // Rate-limited!
    expect(breaker.status().suppressedSinceOpen).toBe(22);

    // After cooldown expires, breaker closes cleanly, emits recovery log, and admits fresh launches.
    now += 3_000;
    expect(breaker.status()).toEqual({
      open: false,
      retryAfterMs: 0,
      windowLaunches: 0,
      totalTrips: 1,
      suppressedSinceOpen: 0
    });
    expect(logs).toHaveLength(3);
    expect(logs[2]!.event).toBe("closed");
    expect(logs[2]!.suppressedSinceOpen).toBe(22);

    expect(() => breaker.admit({ cwd: "/repo/a", args: ["status"], purpose: "exec-git" })).not.toThrow();
    expect(breaker.status().windowLaunches).toBe(1);
  });

  it("redacts credentials, tokens, sensitive -c keys, and commit bodies while preserving subcommand diagnostics", () => {
    const sanitized = sanitizeGitArgsForLog([
      "-c",
      "http.https://example.com.extraheader=AUTHORIZATION: basic dXNlcjpwYXNz",
      "-cuser.password=topsecret",
      "--config-env=credential.token=MY_TOKEN",
      "-c",
      "core.autocrlf=false",
      "commit",
      "-m",
      "Secret body\nline2",
      "--message=Inline secret",
      "-mTightSecret",
      "https://user:pass123@github.com/org/repo.git?access_token=tok999",
      "ghp_1234567890abcdef"
    ]);
    const text = sanitized.join(" ");
    expect(text).not.toContain("dXNlcjpwYXNz");
    expect(text).not.toContain("topsecret");
    expect(text).not.toContain("MY_TOKEN");
    expect(text).not.toContain("Secret body");
    expect(text).not.toContain("Inline secret");
    expect(text).not.toContain("TightSecret");
    expect(text).not.toContain("pass123");
    expect(text).not.toContain("tok999");
    expect(text).not.toContain("ghp_1234567890abcdef");
    expect(sanitized).toContain("core.autocrlf=false");
    expect(sanitized).toContain("commit");
    expect(sanitized.at(-1)).toBe("...(+1 more)");

    // Also covers `git config` positional values, `@` inside URL passwords,
    // bundled `-am`, attached `-F`, `private_token`/`secret`, and `passphrase`.
    const extraCases = [
      sanitizeGitArgsForLog(["config", "--local", "http.extraHeader", "X-Api-Key: secret123"]),
      sanitizeGitArgsForLog(["config", "set", "--local", "credential.https://corp.test.password", "pass456"]),
      sanitizeGitArgsForLog(["push", "https://user:p@sSw0rd99@github.com/org/repo.git?private_token=gl99&secret=s88"]),
      sanitizeGitArgsForLog(["commit", "-am", "Bundled secret body", "-F/tmp/secret-msg.txt"]),
      sanitizeGitArgsForLog(["-c", "ssh.passphrase=phrase777", "fetch"])
    ];
    const extraJoined = extraCases.flat().join(" ");
    for (const secret of [
      "secret123",
      "pass456",
      "p@sSw0rd99",
      "sSw0rd99",
      "gl99",
      "s88",
      "Bundled secret body",
      "secret-msg.txt",
      "phrase777"
    ]) {
      expect(extraJoined).not.toContain(secret);
    }
    expect(extraCases[0]).toEqual(["config", "--local", "http.extraHeader", "<redacted>"]);
    expect(extraCases[1]).toEqual(["config", "set", "--local", "credential.https://corp.test.password", "<redacted>"]);
    expect(extraCases[2]).toEqual([
      "push",
      "https://<redacted>@github.com/org/repo.git?private_token=<redacted>&secret=<redacted>"
    ]);
    expect(extraCases[3]).toEqual(["commit", "-am", "<redacted>", "-F<redacted>"]);
  });

  it("never allows a throwing log sink to mask GitLaunchCircuitOpenError or break cooldown recovery", () => {
    let now = 1_000;
    const breaker = new GitLaunchCircuitBreaker({
      maxLaunches: 2,
      windowMs: 1_000,
      cooldownMs: 2_000,
      now: () => now,
      onLog: () => {
        throw new Error("logger disk full");
      }
    });
    breaker.admit({ cwd: "/repo/a", args: ["status"] });
    breaker.admit({ cwd: "/repo/a", args: ["status"] });
    let caught: unknown;
    try {
      breaker.admit({ cwd: "/repo/a", args: ["status"] });
    } catch (cause) {
      caught = cause;
    }
    expect(isGitLaunchCircuitOpenError(caught)).toBe(true);
    now += 2_000;
    expect(() => breaker.admit({ cwd: "/repo/a", args: ["status"] })).not.toThrow();
  });

  it("aggregates startsByCommand safely when argv tokens collide with Object.prototype keys", () => {
    const logs: GitLaunchCircuitLogDetails[] = [];
    const breaker = new GitLaunchCircuitBreaker({
      maxLaunches: 4,
      windowMs: 2_000,
      cooldownMs: 5_000,
      now: () => 1_000,
      onLog: (details) => logs.push(details)
    });
    breaker.admit({ cwd: "/repo/a", args: ["toString"] });
    breaker.admit({ cwd: "/repo/a", args: ["constructor"] });
    breaker.admit({ cwd: "/repo/a", args: ["valueOf"] });
    breaker.admit({ cwd: "/repo/a", args: ["__proto__"] });
    expect(() => breaker.admit({ cwd: "/repo/a", args: ["status"] })).toThrow();

    expect(logs).toHaveLength(1);
    const cmds = logs[0]!.startsByCommand!;
    expect(cmds["toString"]).toBe(1);
    expect(cmds["constructor"]).toBe(1);
    expect(cmds["valueOf"]).toBe(1);
    expect(cmds["__proto__"]).toBe(1);
    const payload = formatGitLaunchCircuitLogPayload(logs[0]!);
    expect(payload["startsByCommand"]).toEqual([
      "__proto__:1",
      "constructor:1",
      "toString:1",
      "valueOf:1"
    ]);
  });

  it("keeps formatted structured log payload well under logger field compaction limits", () => {
    const payload = formatGitLaunchCircuitLogPayload({
      event: "opened",
      windowLaunches: 400,
      maxLaunches: 400,
      windowMs: 2_000,
      launchesPerSecond: 200,
      cooldownMs: 5_000,
      retryAfterMs: 5_000,
      totalTrips: 1,
      suppressedSinceOpen: 1,
      distinctCwds: 3,
      startsByPurpose: { "bulk-pull": 300, "remote-check": 100 },
      startsByCommand: { status: 250, "rev-parse": 150 },
      topCwds: [{ cwd: "/repo/a", count: 400 }],
      trigger: { purpose: "bulk-pull", command: "status", cwd: "/repo/a", args: ["status"] },
      stack: ["at stormLoop (/app/main.js:10:5)"]
    });
    expect(Object.keys(payload).length).toBeLessThanOrEqual(14);
  });

  it("blocks execGit, execGitBinary, execGitRecords, standalone MCP runCommand, and runtime probe with zero OS spawns when tripped", async () => {
    // Saturate the shared process-wide breaker to its ceiling without spawning any OS processes.
    for (let i = 0; i < DEFAULT_GIT_LAUNCH_MAX_LAUNCHES; i++) {
      gitLaunchCircuitBreaker.admit({
        cwd: "/repo/busy",
        args: ["rev-parse", "HEAD"],
        purpose: "bulk-pull"
      });
    }

    const temp = mkdtempSync(join(tmpdir(), "pwrgit-breaker-e2e-"));
    try {
      const onProcess = vi.fn();
      async function invokeExecGitDuringStorm() {
        return withResourceSource("remote-check", () =>
          execGit(["status", "--porcelain"], temp, { onProcess })
        );
      }

      const textResult = await invokeExecGitDuringStorm();
      expect(textResult.ok).toBe(false);
      if (!textResult.ok) {
        expect(textResult.error.kind).toBe("git");
        expect(textResult.error.code).toBe("git_launch_circuit_open");
        expect(isGitLaunchCircuitOpenError(textResult.error.cause)).toBe(true);
      }
      expect(onProcess).not.toHaveBeenCalled();

      // Verify structured error log landed in main logs with caller stack & zero duplicate git spawn-failed spam.
      const entries = readLogSnapshot().entries;
      const circuitEntries = entries.filter((e) => e.scope === "git-launch-circuit" && e.level === "error");
      const gitSpawnErrors = entries.filter((e) => e.scope === "git" && e.level === "error");
      expect(circuitEntries).toHaveLength(1);
      expect(circuitEntries[0]!.line).toContain("invokeExecGitDuringStorm");
      expect(circuitEntries[0]!.line).toContain('"purpose":"remote-check"');
      expect(circuitEntries[0]!.line).toContain("/repo/busy");
      expect(gitSpawnErrors).toHaveLength(0);

      // execGitBinary rejects before spawning.
      const binResult = await execGitBinary(["show", "HEAD:README.md"], temp);
      expect(binResult.ok).toBe(false);
      if (!binResult.ok) {
        expect(binResult.error.code).toBe("git_launch_circuit_open");
      }

      // execGitRecords rejects before spawning.
      const recResult = await execGitRecords(["ls-files", "-z"], temp, {
        maxRecords: 10,
        maxChars: 1024,
        matches: () => true
      });
      expect(recResult.ok).toBe(false);
      if (!recResult.ok) {
        expect(recResult.error.code).toBe("git_launch_circuit_open");
      }

      // Standalone MCP runCommand("git", ...) rejects before spawning dugite.exec.
      await expect(
        runCommand("git", ["status"], { cwd: temp })
      ).rejects.toMatchObject({ code: "GIT_LAUNCH_CIRCUIT_OPEN" });

      // runtime-status probe rejects without spawning when circuit is open.
      // Use process.execPath so the executable check succeeds on POSIX and Windows.
      const candidate = await probeGitRuntime(process.execPath, "custom");
      expect(candidate.problem).toBe("no_version");

      // verifyManagedRuntime (with options.run omitted) rejects via the open circuit
      // breaker before spawning bin/git.
      const managedDir = join(temp, "managed-git");
      mkdirSync(join(managedDir, "bin"), { recursive: true });
      const buildMeta = JSON.stringify({
        version: "2.49.0",
        source_revision: "deadbeef",
        primary_sha1: "SHA1_DC",
        architecture: "x64",
        lfs_version: "3.6.0"
      });
      const buildPath = join(managedDir, "pwrgit-build.json");
      writeFileSync(buildPath, buildMeta);
      const buildStat = statSync(buildPath);
      const inventory = JSON.stringify({
        "pwrgit-build.json": {
          sha256: createHash("sha256").update(buildMeta).digest("hex"),
          mode: buildStat.mode & 0o7777
        }
      });
      writeFileSync(join(managedDir, "runtime-files.json"), inventory);
      await expect(
        verifyManagedRuntime(managedDir, {
          key: "linux-x64",
          version: "2.49.0",
          sourceRevision: "deadbeef",
          asset: {
            url: "https://example.test/git.tar.gz",
            sha256: "0".repeat(64),
            inventory_sha256: createHash("sha256").update(inventory).digest("hex")
          }
        })
      ).rejects.toMatchObject({ code: "GIT_LAUNCH_CIRCUIT_OPEN" });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
